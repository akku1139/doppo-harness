import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeFsPath } from "../tools/safety/path-utils.js";
import {
  STAGING_MARKER,
  WorkspaceSync,
  type PendingChange,
  type SyncResult,
} from "./workspace-sync.js";

export interface WorkspaceProject {
  name: string;
  path: string;
  isDefault: boolean;
}

export interface WorkspaceShadowInfo {
  /** True when the agent operates in a staging copy of an external Source. */
  enabled: boolean;
  projectId?: string;
  /** Production folder (never written by the agent directly). */
  sourcePath?: string;
  /** Shadow staging copy the agent actually edits. */
  stagingPath?: string;
}

export interface WorkspaceSnapshot {
  defaultRoot: string;
  /** Agent working root: the staging copy in shadow mode, otherwise the folder. */
  currentPath: string;
  currentName: string;
  projects: WorkspaceProject[];
  shadow: WorkspaceShadowInfo;
}

export function getDefaultWorkspaceRoot(homeDir = os.homedir()): string {
  return path.join(homeDir, "workspace", "doppo-workspace");
}

/**
 * Expands a leading `~` or `~/` / `~\` to `os.homedir()` so workspace paths
 * and config-directory guards interpret tilde notation identically.
 */
export function expandHomePath(rawPath: string, homeDir = os.homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homeDir;
  if (/^~[\\/]/.test(trimmed)) {
    return path.resolve(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(normalizeFsPath(root), normalizeFsPath(target));
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

/**
 * Windows device names are reserved in every directory, with or without an
 * extension (`CON`, `con.txt`, `COM1`, `LPT9.log`, ...). Creating one can target
 * a device instead of a folder, so they are rejected up front.
 */
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function isWindowsReservedName(name: string): boolean {
  const base = name.split(".")[0] ?? name;
  return WINDOWS_RESERVED_NAME.test(base);
}

/** Rejects names that cannot be a portable, plain directory name. */
function validateProjectName(name: string): string | null {
  if (!name) return "プロジェクト名を入力してください";
  if (
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    /[<>:"|?*]/.test(name)
  ) {
    return "プロジェクト名にパス区切り文字や禁止文字は使えません";
  }
  // Hidden/trailing-dot names are ambiguous or invalid on Windows.
  if (name.startsWith(".") || /[. ]$/.test(name)) {
    return "プロジェクト名をドットで始めたり、ドット・空白で終えたりできません";
  }
  if (isWindowsReservedName(name)) {
    return "Windows の予約デバイス名はプロジェクト名に使えません";
  }
  return null;
}

/**
 * Manages the shadow staging root (`~/workspace/doppo-workspace`) and project
 * selection. Selecting an external source folder builds a staging copy under the
 * root and points the agent there; Source is never written directly.
 */
export class WorkspaceManager {
  readonly defaultRoot: string;
  private currentPath: string;
  private sourcePath: string | null = null;
  private sync: WorkspaceSync | null = null;

  constructor(defaultRoot?: string) {
    this.defaultRoot = path.resolve(defaultRoot ?? getDefaultWorkspaceRoot());
    fs.mkdirSync(this.defaultRoot, { recursive: true });
    this.currentPath = this.defaultRoot;
  }

  /**
   * A selected workspace can be deleted outside the harness. Falling back to the
   * default root keeps every caller (tools, memory, snapshot) pointed at a real
   * directory instead of a dead path; an active shadow selection is cleared with
   * it because its staging directory is gone too.
   */
  private ensureCurrentValid(): void {
    let exists = false;
    try {
      exists = fs.statSync(this.currentPath).isDirectory();
    } catch {
      exists = false;
    }
    if (exists) {
      // The current path exists, but an active shadow staging copy must still
      // be OURS: a staging that was emptied/replaced/uninitialized outside the
      // harness must not keep the agent pointed at foreign content.
      if (this.sync && !this.stagingMarkerValid()) {
        console.error(
          "[doppo] active staging workspace failed marker verification; falling back to the default workspace root",
        );
        this.currentPath = this.defaultRoot;
        this.sourcePath = null;
        this.sync = null;
      }
      return;
    }
    try {
      fs.mkdirSync(this.defaultRoot, { recursive: true });
    } catch (err) {
      // Surface the failure: every subsequent caller keeps using the resolved
      // default path, but the user must know the root could not be recreated.
      console.error(
        `[doppo] Failed to recreate default workspace root ${this.defaultRoot}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    this.currentPath = this.defaultRoot;
    this.sourcePath = null;
    this.sync = null;
  }

  /**
   * Verifies the active staging copy's marker file: present, regular, and
   * referencing the same Source directory. Fail closed on any I/O error.
   */
  private stagingMarkerValid(): boolean {
    if (!this.sync) return false;
    const markerPath = path.join(this.sync.stagingDir, STAGING_MARKER);
    try {
      const stat = fs.lstatSync(markerPath);
      if (!stat.isFile() || stat.size > 64 * 1024) return false;
      const parsed: unknown = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return false;
      }
      const sourcePath = (parsed as Record<string, unknown>).sourcePath;
      if (typeof sourcePath !== "string") return false;
      const resolved = path.resolve(sourcePath);
      return (
        resolved === this.sync.sourceDir ||
        normalizeFsPath(resolved) === normalizeFsPath(this.sync.sourceDir)
      );
    } catch {
      return false;
    }
  }

  /** The agent's working root (the staging copy when shadow mode is active). */
  getCurrentPath(): string {
    this.ensureCurrentValid();
    return this.currentPath;
  }

  getCurrentName(): string {
    this.ensureCurrentValid();
    const target = this.sourcePath ?? this.currentPath;
    return path.basename(target) || target;
  }

  getSourcePath(): string | null {
    return this.sourcePath;
  }

  /** The staging directory for the active source, or the default root otherwise. */
  getStagingPath(): string {
    this.ensureCurrentValid();
    return this.sync?.stagingDir ?? this.defaultRoot;
  }

  getSync(): WorkspaceSync | null {
    this.ensureCurrentValid();
    return this.sync;
  }

  isShadow(): boolean {
    this.ensureCurrentValid();
    return this.sync !== null;
  }

  getShadowInfo(): WorkspaceShadowInfo {
    this.ensureCurrentValid();
    if (!this.sync) return { enabled: false };
    return {
      enabled: true,
      projectId: this.sync.projectId,
      sourcePath: this.sync.sourceDir,
      stagingPath: this.sync.stagingDir,
    };
  }

  listProjects(): WorkspaceProject[] {
    const projects: WorkspaceProject[] = [];

    try {
      const entries = fs.readdirSync(this.defaultRoot, { withFileTypes: true });
      const subdirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        // Staging copies carry a marker; they are not user-facing projects.
        .filter((e) => !fs.existsSync(path.join(this.defaultRoot, e.name, STAGING_MARKER)))
        .map((e) => ({
          name: e.name,
          path: path.join(this.defaultRoot, e.name),
          isDefault: false,
        }))
        // Case-insensitive, numeric-aware ordering keeps the list stable across
        // platforms/locales, with an exact tie-break so equal-looking names
        // (e.g. "App" / "app") still have a deterministic order.
        .sort((a, b) => {
          const folded = a.name.localeCompare(b.name, undefined, {
            sensitivity: "base",
            numeric: true,
          });
          return folded !== 0 ? folded : a.name.localeCompare(b.name);
        });
      // The staging root itself (`doppo-workspace`) is an internal directory,
      // not a selectable project; only explicit scratch projects are listed.
      projects.push(...subdirs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        console.warn(
          `[doppo] failed to list workspace projects under ${this.defaultRoot}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return projects;
  }

  getSnapshot(): WorkspaceSnapshot {
    this.ensureCurrentValid();
    return {
      defaultRoot: this.defaultRoot,
      currentPath: this.currentPath,
      currentName: this.getCurrentName(),
      projects: this.listProjects(),
      shadow: this.getShadowInfo(),
    };
  }

  /**
   * Creates a new scratch project directly under the staging root. There is no
   * external Source to protect, so it becomes the working root as-is.
   */
  createProject(
    rawName: string,
  ): { ok: true; snapshot: WorkspaceSnapshot } | { ok: false; error: string } {
    const name = rawName.trim();
    const nameError = validateProjectName(name);
    if (nameError) {
      return { ok: false, error: nameError };
    }

    const target = path.resolve(this.defaultRoot, name);
    if (!isInside(this.defaultRoot, target) || target === this.defaultRoot) {
      return { ok: false, error: "不正なプロジェクト名です" };
    }

    // A pre-existing symlink/junction can make an in-root name resolve outside
    // the workspace. mkdirSync would happily accept it, so reject links and
    // re-check the real path after creation (mirrors selectDirectory's guard).
    try {
      const existing = fs.lstatSync(target);
      if (existing.isSymbolicLink()) {
        return { ok: false, error: "シンボリックリンクはプロジェクトに指定できません" };
      }
    } catch {
      // Does not exist yet: the normal create path below.
    }

    try {
      fs.mkdirSync(target, { recursive: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `プロジェクトの作成に失敗しました: ${msg}` };
    }

    let realDefault: string;
    let realTarget: string;
    try {
      realDefault = fs.realpathSync(this.defaultRoot);
      realTarget = fs.realpathSync(target);
    } catch {
      return { ok: false, error: "プロジェクトの作成に失敗しました" };
    }
    if (!isInside(realDefault, realTarget)) {
      return { ok: false, error: "プロジェクトはワークスペース内に作成してください" };
    }
    this.currentPath = target;
    this.sourcePath = null;
    this.sync = null;
    return { ok: true, snapshot: this.getSnapshot() };
  }

  /**
   * Selects a local directory as the project. An external folder is shadowed:
   * a staging copy is built under the default root and the agent works there.
   * Folders already inside the default root are used directly (scratch mode).
   */
  selectDirectory(
    rawPath: string,
  ): { ok: true; snapshot: WorkspaceSnapshot } | { ok: false; error: string } {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      return { ok: false, error: "フォルダパスを入力してください" };
    }
    // Accept a leading `~` (home) like the settings path overrides do.
    const expanded = expandHomePath(trimmed);
    const resolved = path.resolve(expanded);
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) {
        return { ok: false, error: "指定されたパスはディレクトリではありません" };
      }
    } catch {
      return {
        ok: false,
        error: `ディレクトリが見つかりません: ${resolved}`,
      };
    }

    // Compare real paths so a symlink/junction under the staging root that
    // points outside cannot bypass Shadow mode by looking like a child.
    let defaultReal: string;
    try {
      defaultReal = fs.realpathSync(this.defaultRoot);
    } catch {
      defaultReal = path.resolve(this.defaultRoot);
    }
    let resolvedReal: string;
    try {
      resolvedReal = fs.realpathSync(resolved);
    } catch {
      resolvedReal = path.resolve(resolved);
    }

    // A folder under the staging root is a scratch project: work in place.
    if (isInside(defaultReal, resolvedReal)) {
      this.currentPath = resolved;
      this.sourcePath = null;
      this.sync = null;
      return { ok: true, snapshot: this.getSnapshot() };
    }

    // External Source: build a shadow staging copy and run the agent there.
    const alreadySelected =
      this.sourcePath !== null &&
      normalizeFsPath(this.sourcePath) === normalizeFsPath(resolved) &&
      this.sync !== null &&
      // A staging copy removed, emptied, or replaced outside the harness must
      // be rebuilt, otherwise re-selecting the same Source would trust a dead
      // or foreign staging directory.
      this.stagingMarkerValid();
    if (!alreadySelected) {
      try {
        // Build from the real path: when `resolved` is a link under the staging
        // root pointing outside, the logical path is excluded from the copy.
        this.sync = WorkspaceSync.build(resolvedReal, this.defaultRoot);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `ステージングの作成に失敗しました: ${msg}` };
      }
      this.sourcePath = resolved;
      this.currentPath = this.sync.stagingDir;
    }
    return { ok: true, snapshot: this.getSnapshot() };
  }

  // --- Shadow staging operations (no-ops in scratch mode) ---------------

  getChanges(): PendingChange[] {
    this.ensureCurrentValid();
    return this.sync ? this.sync.getChanges() : [];
  }

  acceptChanges(paths?: readonly string[]): SyncResult {
    this.ensureCurrentValid();
    return this.sync ? this.sync.accept(paths) : { changed: [], conflicts: [] };
  }

  rejectChanges(paths?: readonly string[]): SyncResult {
    this.ensureCurrentValid();
    return this.sync ? this.sync.reject(paths) : { changed: [], conflicts: [] };
  }

  resync(): void {
    this.ensureCurrentValid();
    this.sync?.resync();
  }
}
