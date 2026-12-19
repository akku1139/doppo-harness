import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type tsTypes from "typescript";
import { isWithinRoot, normalizeFsPath } from "./path-utils.js";

export interface FileDiagnostic {
  line: number;
  col: number;
  code: number;
  message: string;
  severity: "error" | "warning";
}

type TsModule = typeof tsTypes;

let cachedTs: TsModule | null | undefined;

function loadTypeScript(): TsModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    const req = createRequire(import.meta.url);
    cachedTs = req("typescript") as TsModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);

/**
 * Diagnostics used to re-parse the whole tsconfig project on every single
 * edit (one program per file touched). The three caches below keep the parsed
 * config, the parsed SourceFiles and the last Program alive so repeated edits
 * only re-check what actually changed.
 */
interface ConfigCacheEntry {
  tsconfigPath: string;
  mtimeMs: number;
  rootNames: string[];
  options: tsTypes.CompilerOptions;
}

interface ProgramCacheEntry {
  tsconfigPath: string;
  signature: string;
  program: tsTypes.Program;
}

let configCache: ConfigCacheEntry | null = null;
let programCache: ProgramCacheEntry | null = null;

const sourceFileCache = new Map<
  string,
  { version: string; sourceFile: tsTypes.SourceFile }
>();
const MAX_SOURCE_FILE_CACHE = 6000;

function fileVersion(fileName: string): string {
  try {
    const st = fs.statSync(fileName);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

/** Content fingerprint of every project file; unchanged signature = cached diagnostics. */
function computeSignature(rootNames: readonly string[]): string {
  const hash = crypto.createHash("sha1");
  for (const name of rootNames) {
    hash.update(`${name}:${fileVersion(name)}\n`);
  }
  return hash.digest("hex");
}

/**
 * Compiler host that reuses parsed SourceFiles across programs while their
 * mtime/size are unchanged, so an edit re-parses one file instead of the project.
 */
function createCachingHost(
  ts: TsModule,
  options: tsTypes.CompilerOptions,
): tsTypes.CompilerHost {
  const host = ts.createCompilerHost(options, true);
  const baseGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (
    fileName,
    languageVersionOrOptions,
    onError,
    shouldCreateNewSourceFile,
  ) => {
    if (shouldCreateNewSourceFile) {
      return baseGetSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
    }
    const version = fileVersion(fileName);
    const cached = sourceFileCache.get(fileName);
    if (cached && cached.version === version) return cached.sourceFile;
    const sourceFile = baseGetSourceFile(
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    );
    if (sourceFile) {
      if (sourceFileCache.size >= MAX_SOURCE_FILE_CACHE) {
        sourceFileCache.clear();
      }
      sourceFileCache.set(fileName, { version, sourceFile });
    }
    return sourceFile;
  };
  return host;
}

function findNearestTsConfig(
  filePath: string,
  rootDir: string,
): string | null {
  const root = path.resolve(rootDir);
  let dir = path.resolve(path.dirname(filePath));
  if (!isWithinRoot(root, dir)) return null;
  const normalizedRoot = normalizeFsPath(root);
  while (isWithinRoot(root, dir)) {
    const candidate = path.join(dir, "tsconfig.json");
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep walking
    }
    if (normalizeFsPath(dir) === normalizedRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function loadProjectConfig(
  ts: TsModule,
  tsconfigPath: string,
  options: tsTypes.CompilerOptions,
): { rootNames: string[]; options: tsTypes.CompilerOptions } | null {
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(tsconfigPath).mtimeMs;
  } catch {
    return null;
  }
  if (configCache && configCache.tsconfigPath === tsconfigPath && configCache.mtimeMs === mtimeMs) {
    return { rootNames: configCache.rootNames, options: configCache.options };
  }
  const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readResult.error) return null;
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    path.dirname(tsconfigPath),
    undefined,
    tsconfigPath,
  );
  const merged: tsTypes.CompilerOptions = {
    ...parsed.options,
    ...options,
  };
  const rootNames = [...(parsed.fileNames ?? [])];
  configCache = { tsconfigPath, mtimeMs, rootNames, options: merged };
  return { rootNames, options: merged };
}

export function getTypeScriptDiagnostics(
  filePath: string,
  rootDir: string,
  maxDiagnostics = 5,
): FileDiagnostic[] {
  try {
    const absPath = path.resolve(filePath);
    const ext = path.extname(absPath).toLowerCase();
    if (!TS_EXTENSIONS.has(ext)) return [];

    const tsconfigPath = findNearestTsConfig(absPath, rootDir);
    if (!tsconfigPath) return [];

    const ts = loadTypeScript();
    if (!ts) return [];

    const config = loadProjectConfig(ts, tsconfigPath, {
      noEmit: true,
      skipLibCheck: true,
    });
    if (!config) return [];

    // Copy before pushing: `config.rootNames` is the shared cache entry —
    // mutating it in place would leak this file into every later lookup's
    // program (and its signature) forever.
    const rootNames = [...config.rootNames];
    const options = config.options;
    const normalizedTarget = normalizeFsPath(absPath);
    if (!rootNames.some((name) => normalizeFsPath(name) === normalizedTarget)) {
      rootNames.push(absPath);
    }

    // Unchanged project = cached program = cached diagnostics (no re-check).
    const signature = computeSignature(rootNames);
    let program: tsTypes.Program;
    if (
      programCache &&
      programCache.tsconfigPath === tsconfigPath &&
      programCache.signature === signature
    ) {
      program = programCache.program;
    } else {
      const host = createCachingHost(ts, options);
      program = ts.createProgram({
        rootNames,
        options,
        host,
        ...(programCache ? { oldProgram: programCache.program } : {}),
      });
      programCache = { tsconfigPath, signature, program };
    }

    const sourceFile = program
      .getSourceFiles()
      .find((sf) => normalizeFsPath(sf.fileName) === normalizedTarget);
    if (!sourceFile) return [];

    const raw = [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile),
    ].filter((d) => d.category === ts.DiagnosticCategory.Error);

    const result: FileDiagnostic[] = [];
    for (const diagnostic of raw) {
      if (result.length >= maxDiagnostics) break;
      let line = 1;
      let col = 1;
      if (diagnostic.start !== undefined) {
        const pos = sourceFile.getLineAndCharacterOfPosition(diagnostic.start);
        line = pos.line + 1;
        col = pos.character + 1;
      }
      result.push({
        line,
        col,
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
        severity: "error",
      });
    }
    return result;
  } catch (err) {
    // Never fail silently: a broken type-check pipeline is reported to the model
    // instead of looking like "no errors".
    const msg = err instanceof Error ? err.message : String(err);
    return [
      {
        line: 1,
        col: 1,
        code: 0,
        message: `型診断の実行に失敗しました: ${msg}`,
        severity: "warning",
      },
    ];
  }
}

export function formatDiagnosticsBlock(
  filePath: string,
  rootDir: string,
  diagnostics: readonly FileDiagnostic[],
): string {
  if (diagnostics.length === 0) return "";
  const relPath =
    path
      .relative(path.resolve(rootDir), path.resolve(filePath))
      .split(path.sep)
      .join("/") || path.basename(filePath);
  const lines = [`\n--- type diagnostics (${relPath}) ---`];
  for (const d of diagnostics) {
    lines.push(
      d.severity === "warning" && d.code === 0
        ? `${d.message}`
        : `L${d.line}:${d.col} TS${d.code}: ${d.message}`,
    );
  }
  return lines.join("\n");
}

/** Test hook: drop the program/config/source-file caches. */
export function __resetDiagnosticsCaches(): void {
  configCache = null;
  programCache = null;
  sourceFileCache.clear();
}
