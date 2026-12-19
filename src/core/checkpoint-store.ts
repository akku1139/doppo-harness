import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isWithinRoot,
  normalizeFsPath,
  resolveSafePath,
} from "../tools/safety/path-utils.js";
import { pruneEmptyDirs } from "./workspace-sync.js";

export interface CheckpointFileEntry {
  /** POSIX path relative to the workspace root. */
  relPath: string;
  /** Whether the file existed before the turn's first snapshot. */
  existed: boolean;
  /**
   * Deepest ancestor DIRECTORY (POSIX path relative to the workspace root,
   * `""` for the root itself) that already existed at snapshot time. Present
   * when `existed` is false so a rollback prune can stop there instead of
   * deleting a directory that pre-existed the turn.
   */
  existingAncestorDir?: string;
  /** Base64-encoded original bytes, present when `existed` is true. */
  contentBase64?: string;
}

export interface CheckpointSummary {
  id: string;
  turn: number;
  label: string;
  createdAt: string;
  files: string[];
}

export type RollbackResult =
  | {
      ok: true;
      restored: string[];
      deleted: string[];
      removedCheckpoints: number;
    }
  | { ok: false; error: string };

export interface CheckpointStoreOptions {
  /** Maximum number of checkpoints kept on the stack (oldest evicted first). */
  maxCheckpoints?: number;
  /** Hard cap on total snapshot bytes held in memory. */
  maxTotalBytes?: number;
  /** Files larger than this are not snapshotted. */
  maxFileBytes?: number;
}

export const DEFAULT_MAX_CHECKPOINTS = 20;
export const DEFAULT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_CHECKPOINT_FILE_BYTES = 2 * 1024 * 1024;

interface InternalCheckpoint {
  id: string;
  turn: number;
  label: string;
  createdAt: string;
  finalized: boolean;
  workspaceKey?: string;
  /** Keyed by normalized absolute path so each file is captured at most once. */
  entries: Map<string, CheckpointFileEntry>;
  bytes: number;
}

function getWorkspaceKey(rootDir: string): string | undefined {
  try {
    const realRoot = fs.realpathSync.native(rootDir);
    const stat = fs.statSync(realRoot, { bigint: true });
    if (stat.isDirectory()) {
      return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${normalizeFsPath(realRoot)}`;
    }
  } catch {
    // A missing or unreadable workspace cannot receive a rollback.
  }
  return undefined;
}

/** Pre-mutation state of one rollback target, used to compensate failures. */
interface PreRollbackSnapshot {
  existed: boolean;
  bytes: Buffer | null;
  mode: number | null;
}

/**
 * True when any path segment from `rootAbs` down to `abs` is a symlink/junction.
 * Writing through such a segment could be redirected, so rollback refuses it.
 * Fail closed: only a definitively missing (`ENOENT`) segment is symlink-free.
 */
function crossesSymlinkSegment(rootAbs: string, abs: string): boolean {
  const rel = path.relative(rootAbs, abs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return true;
  let current = rootAbs;
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }
  return false;
}

/**
 * Deepest ancestor directory of `abs` (inside `rootAbs`) that already exists as
 * a real directory, as a POSIX path relative to `rootAbs` (`""` = root).
 * Directories created by the current turn sit BELOW this boundary, so a
 * rollback prune may remove them but must never climb past it and delete a
 * directory that pre-existed the turn.
 */
function deepestExistingAncestorDir(rootAbs: string, abs: string): string {
  let probe = path.dirname(abs);
  while (isWithinRoot(rootAbs, probe)) {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(probe);
    } catch {
      stat = null;
    }
    if (stat) {
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        return path.relative(rootAbs, probe).split(path.sep).join("/");
      }
      // A non-directory (or symlink) segment sits on the path; treat the
      // boundary as the root (the rollback validation rejects such paths
      // anyway, and the root always existed when the snapshot was taken).
      return "";
    }
    probe = path.dirname(probe);
  }
  return "";
}

/**
 * Verifies that `abs`'s nearest existing ancestor directory is writable so a
 * restore/delete cannot fail halfway through the mutation loop. Missing
 * ancestors are fine (they are created on demand); anything else must throw.
 */
function ensureParentWritable(abs: string): void {
  let parent = path.dirname(abs);
  for (;;) {
    try {
      fs.accessSync(parent, fs.constants.W_OK);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        throw new Error(`parent directory is not writable: ${parent}`);
      }
      const next = path.dirname(parent);
      if (next === parent) {
        throw new Error(`parent directory is not writable: ${parent}`);
      }
      parent = next;
    }
  }
}

/**
 * Atomically writes `data` to `target` via a unique temp file plus rename,
 * preserving the file mode when available. The temp file is removed on failure.
 */
function writeFileAtomicSync(
  target: string,
  data: Buffer,
  mode?: number | null,
): void {
  const dir = path.dirname(target);
  const tmpPath = path.join(
    dir,
    `.${path.basename(target)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, data);
    if (mode !== undefined && mode !== null) {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {
        // Mode bits may be unsupported (e.g. Windows); the bytes still win.
      }
    }
    fs.renameSync(tmpPath, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup; the temp name is unique so leftovers are inert.
    }
    throw err;
  }
}

/**
 * In-memory, turn-level workspace checkpoint stack. Callers snapshot a file
 * right before mutating it; the first snapshot in a turn preserves the true
 * pre-turn bytes, and rolling back replays snapshots in reverse chronological
 * order so multi-turn edits unwind cleanly.
 */
export class CheckpointStore {
  readonly maxCheckpoints: number;
  readonly maxTotalBytes: number;
  readonly maxFileBytes: number;

  private readonly stack: InternalCheckpoint[] = [];
  private readonly byId = new Map<string, InternalCheckpoint>();
  private totalBytes = 0;

  constructor(options: CheckpointStoreOptions = {}) {
    this.maxCheckpoints = Math.max(
      1,
      Math.floor(options.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS),
    );
    this.maxTotalBytes = Math.max(
      0,
      Math.floor(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES),
    );
    this.maxFileBytes = Math.max(
      0,
      Math.floor(options.maxFileBytes ?? MAX_CHECKPOINT_FILE_BYTES),
    );
  }

  /** Total bytes currently retained across all checkpoints. */
  get storedBytes(): number {
    return this.totalBytes;
  }

  /** Number of checkpoints currently on the stack. */
  get size(): number {
    return this.stack.length;
  }

  /**
   * Starts a new turn checkpoint and returns its id. The checkpoint is not
   * listed as final until `finalizeTurn` succeeds.
   */
  beginTurn(turn: number, label?: string): string {
    let id: string;
    do {
      id = `cp_t${turn}_${crypto.randomBytes(4).toString("hex")}`;
    } while (this.byId.has(id));

    const checkpoint: InternalCheckpoint = {
      id,
      turn,
      label: label ?? `Turn ${turn}`,
      createdAt: new Date().toISOString(),
      finalized: false,
      entries: new Map(),
      bytes: 0,
    };
    this.stack.push(checkpoint);
    this.byId.set(id, checkpoint);
    this.trimToMax(id);
    return id;
  }

  /**
   * Records the pre-mutation state of `absOrRelPath` if this checkpoint has not
   * already captured that file. Paths outside `rootDir`, non-file entries
   * (directories/symlinks), and files above `maxFileBytes` are skipped.
   */
  snapshotFileIfNeeded(
    checkpointId: string,
    rootDir: string,
    absOrRelPath: string,
  ): void {
    const checkpoint = this.byId.get(checkpointId);
    if (!checkpoint || checkpoint.finalized) return;

    let abs: string;
    try {
      abs = resolveSafePath(rootDir, absOrRelPath);
    } catch {
      // Outside the workspace root or escapes through a symlink.
      return;
    }

    const rootAbs = path.resolve(rootDir);
    if (!isWithinRoot(rootAbs, abs)) return;
    const rel = path.relative(rootAbs, abs);
    if (
      rel === "" ||
      rel === ".." ||
      rel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(rel)
    ) {
      return;
    }
    const relPath = rel.split(path.sep).join("/");

    const key = normalizeFsPath(abs);
    if (checkpoint.entries.has(key)) return;

    const workspaceKey = getWorkspaceKey(rootAbs);
    if (!workspaceKey || (checkpoint.workspaceKey && checkpoint.workspaceKey !== workspaceKey)) {
      return;
    }

    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
    }

    if (!stat) {
      // Brand-new file: remember that rollback should delete it, plus the
      // deepest ancestor directory that already existed at this moment so a
      // rollback prune never removes a directory that pre-existed the turn.
      checkpoint.workspaceKey = workspaceKey;
      checkpoint.entries.set(key, {
        relPath,
        existed: false,
        existingAncestorDir: deepestExistingAncestorDir(rootAbs, abs),
      });
      return;
    }

    if (stat.isSymbolicLink() || !stat.isFile()) return;
    if (stat.size > this.maxFileBytes) return;

    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      return;
    }
    if (buf.byteLength > this.maxFileBytes) return;
    if (buf.byteLength > this.maxTotalBytes) return;

    this.ensureRoomFor(checkpoint, buf.byteLength);
    if (this.totalBytes + buf.byteLength > this.maxTotalBytes) return;

    checkpoint.workspaceKey = workspaceKey;
    checkpoint.entries.set(key, {
      relPath,
      existed: true,
      contentBase64: buf.toString("base64"),
    });
    checkpoint.bytes += buf.byteLength;
    this.totalBytes += buf.byteLength;
  }

  /** Alias for `snapshotFileIfNeeded` for incremental tool-level capture. */
  recordFileBeforeChange(
    checkpointId: string,
    rootDir: string,
    relPath: string,
  ): void {
    this.snapshotFileIfNeeded(checkpointId, rootDir, relPath);
  }

  /**
   * Marks a checkpoint final. Turns that captured no files are dropped so
   * read-only turns never pollute the rollback stack.
   */
  finalizeTurn(checkpointId: string): CheckpointSummary | null {
    const checkpoint = this.byId.get(checkpointId);
    if (!checkpoint) return null;
    if (checkpoint.entries.size === 0) {
      this.removeCheckpoint(checkpointId);
      return null;
    }
    checkpoint.finalized = true;
    return this.toSummary(checkpoint);
  }

  /**
   * One-shot helper: captures the listed paths into an explicit checkpoint id
   * and finalizes it immediately.
   */
  captureBeforeEdit(
    id: string,
    turn: number,
    label: string,
    rootDir: string,
    relPaths: readonly string[],
  ): CheckpointSummary {
    if (this.byId.has(id)) this.removeCheckpoint(id);

    const checkpoint: InternalCheckpoint = {
      id,
      turn,
      label,
      createdAt: new Date().toISOString(),
      finalized: false,
      entries: new Map(),
      bytes: 0,
    };
    this.stack.push(checkpoint);
    this.byId.set(id, checkpoint);
    this.trimToMax(id);

    for (const relPath of relPaths) {
      this.snapshotFileIfNeeded(id, rootDir, relPath);
    }
    checkpoint.finalized = true;
    return this.toSummary(checkpoint);
  }

  /** Returns checkpoint summaries newest first, optionally for one workspace. */
  list(rootDir?: string): CheckpointSummary[] {
    const workspaceKey = rootDir === undefined ? undefined : getWorkspaceKey(rootDir);
    if (rootDir !== undefined && !workspaceKey) return [];
    const checkpoints = workspaceKey
      ? this.stack.filter((cp) => cp.workspaceKey === workspaceKey)
      : [...this.stack];
    return checkpoints.reverse().map((cp) => this.toSummary(cp));
  }

  /**
   * Rolls back checkpoints in this workspace from the newest down to and
   * including `checkpointId`, then removes those checkpoints from the stack.
   */
  rollbackTo(checkpointId: string, rootDir: string): RollbackResult {
    const target = this.byId.get(checkpointId);
    if (!target) {
      return { ok: false, error: `checkpoint not found: ${checkpointId}` };
    }
    const index = this.stack.indexOf(target);
    if (index < 0) {
      return { ok: false, error: `checkpoint not active: ${checkpointId}` };
    }

    const rootAbs = path.resolve(rootDir);
    const workspaceKey = getWorkspaceKey(rootAbs);
    if (!workspaceKey || target.workspaceKey !== workspaceKey) {
      return { ok: false, error: "checkpoint belongs to a different or unavailable workspace" };
    }
    const toRollback = this.stack.slice(index).filter((cp) => cp.workspaceKey === workspaceKey);

    // Resolve and validate every target before mutating anything so an escape
    // aborts the whole rollback with the workspace untouched.
    const plans: Array<{
      checkpoint: InternalCheckpoint;
      targets: Array<{ entry: CheckpointFileEntry; abs: string }>;
    }> = [];
    try {
      for (const cp of toRollback) {
        const targets: Array<{ entry: CheckpointFileEntry; abs: string }> = [];
        for (const entry of cp.entries.values()) {
          const abs = resolveSafePath(rootAbs, entry.relPath);
          if (!isWithinRoot(rootAbs, abs)) {
            throw new Error(
              `checkpoint path escapes workspace root: ${entry.relPath}`,
            );
          }
          targets.push({ entry, abs });
        }
        plans.push({ checkpoint: cp, targets });
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // Second validation pass plus pre-rollback snapshot capture: no workspace
    // file is touched until every target has passed containment, symlink,
    // directory-target, and parent-writability checks, and every current byte
    // is held in memory so a mid-loop failure can be compensated.
    const snapshots = new Map<string, PreRollbackSnapshot>();
    try {
      for (let i = plans.length - 1; i >= 0; i--) {
        const { targets } = plans[i]!;
        for (const { entry, abs } of targets) {
          const key = normalizeFsPath(abs);
          if (snapshots.has(key)) continue;
          const rel = path.relative(rootAbs, abs).split(path.sep).join("/");
          if (crossesSymlinkSegment(rootAbs, abs)) {
            throw new Error(
              `cannot restore ${rel}: path crosses a symlink/junction`,
            );
          }
          let stat: fs.Stats | null = null;
          try {
            stat = fs.lstatSync(abs);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          if (stat && !stat.isFile()) {
            const kind = stat.isSymbolicLink() ? "symlink" : "directory";
            throw new Error(
              entry.existed
                ? `cannot restore file ${rel}: target is currently a ${kind}`
                : `cannot delete file ${rel}: target is currently a ${kind}`,
            );
          }
          ensureParentWritable(abs);
          if (stat) {
            snapshots.set(key, {
              existed: true,
              bytes: fs.readFileSync(abs),
              mode: stat.mode,
            });
          } else {
            snapshots.set(key, { existed: false, bytes: null, mode: null });
          }
        }
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const actions = new Map<string, "restored" | "deleted">();
    const mutated: string[] = [];
    try {
      // Reverse chronological: newest checkpoint first, so the final state is
      // the pre-state of the oldest rolled-back turn.
      for (let i = plans.length - 1; i >= 0; i--) {
        const { targets } = plans[i]!;
        for (const { entry, abs } of targets) {
          const rel = path.relative(rootAbs, abs).split(path.sep).join("/");
          const snap = snapshots.get(normalizeFsPath(abs));
          if (entry.existed) {
            const data = Buffer.from(entry.contentBase64 ?? "", "base64");
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            writeFileAtomicSync(abs, data, snap?.mode);
            mutated.push(abs);
            actions.set(rel, "restored");
          } else {
            let stat: fs.Stats | null = null;
            try {
              stat = fs.lstatSync(abs);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            }
            if (stat) {
              fs.rmSync(abs, { force: true });
              mutated.push(abs);
            }
            // Prune now-empty directories created by the turn, but stop at
            // the deepest ancestor that already existed before the turn: a
            // pre-existing directory must never be deleted by a rollback.
            const pruneStop =
              entry.existingAncestorDir !== undefined
                ? path.join(
                    rootAbs,
                    ...entry.existingAncestorDir.split("/").filter(Boolean),
                  )
                : rootAbs;
            pruneEmptyDirs(path.dirname(abs), pruneStop);
            actions.set(rel, "deleted");
          }
        }
      }
    } catch (err) {
      // A write/delete failed mid-loop: compensate by restoring every already
      // mutated file to its pre-rollback snapshot (newest mutation first),
      // best-effort. Checkpoints stay intact so the user can retry.
      const compensated = new Set<string>();
      for (let m = mutated.length - 1; m >= 0; m--) {
        const abs = mutated[m]!;
        const key = normalizeFsPath(abs);
        if (compensated.has(key)) continue;
        compensated.add(key);
        const snap = snapshots.get(key);
        try {
          if (snap?.existed && snap.bytes !== null) {
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            writeFileAtomicSync(abs, snap.bytes, snap.mode);
          } else if (snap && !snap.existed) {
            fs.rmSync(abs, { force: true });
          }
        } catch (compErr) {
          console.warn(
            `[doppo] compensating rollback failed for ${abs}: ${compErr instanceof Error ? compErr.message : String(compErr)}`,
          );
        }
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let removedCheckpoints = 0;
    for (const cp of toRollback) {
      if (this.removeCheckpoint(cp.id)) removedCheckpoints++;
    }

    const restored: string[] = [];
    const deleted: string[] = [];
    for (const [rel, action] of actions) {
      if (action === "restored") restored.push(rel);
      else deleted.push(rel);
    }
    return { ok: true, restored, deleted, removedCheckpoints };
  }

  /** Drops every checkpoint and releases all retained snapshot bytes. */
  clear(): void {
    this.stack.length = 0;
    this.byId.clear();
    this.totalBytes = 0;
  }

  private toSummary(checkpoint: InternalCheckpoint): CheckpointSummary {
    return {
      id: checkpoint.id,
      turn: checkpoint.turn,
      label: checkpoint.label,
      createdAt: checkpoint.createdAt,
      files: [...checkpoint.entries.values()].map((entry) => entry.relPath),
    };
  }

  private removeCheckpoint(id: string): boolean {
    const checkpoint = this.byId.get(id);
    if (!checkpoint) return false;
    this.byId.delete(id);
    const index = this.stack.indexOf(checkpoint);
    if (index >= 0) this.stack.splice(index, 1);
    this.totalBytes = Math.max(
      0,
      this.totalBytes - checkpoint.bytes,
    );
    checkpoint.bytes = 0;
    return true;
  }

  private trimToMax(protectedId?: string): void {
    while (this.stack.length > this.maxCheckpoints) {
      const victim =
        this.stack.find((cp) => cp.id !== protectedId) ?? this.stack[0];
      if (!victim) break;
      this.removeCheckpoint(victim.id);
    }
  }

  private ensureRoomFor(
    protectedCheckpoint: InternalCheckpoint,
    neededBytes: number,
  ): void {
    if (neededBytes > this.maxTotalBytes) return;
    while (this.totalBytes + neededBytes > this.maxTotalBytes) {
      const victim = this.stack.find(
        (cp) => cp.id !== protectedCheckpoint.id,
      );
      if (!victim) break;
      this.removeCheckpoint(victim.id);
    }
  }
}
