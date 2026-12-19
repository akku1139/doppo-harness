import { createRequire } from "node:module";
import path from "node:path";
import type tsTypes from "typescript";

export type SyntaxCheckResult =
  | { ok: true; skipped?: boolean; reason?: string }
  | { ok: false; error: string };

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

const TS_JS_EXTENSION_KIND: Record<string, "TS" | "TSX" | "JS" | "JSX"> = {
  ".ts": "TS",
  ".mts": "TS",
  ".cts": "TS",
  ".tsx": "TSX",
  ".js": "JS",
  ".mjs": "JS",
  ".cjs": "JS",
  ".jsx": "JSX",
};

/**
 * Runs a fast syntax check based on file extension (.json, .ts/.tsx/.js/.jsx).
 * Unsupported extensions — or TS/JS files when the optional `typescript`
 * package is not installed in the runtime — are skipped cleanly.
 */
export function checkSyntax(
  filePath: string,
  content: string,
): SyntaxCheckResult {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === ".json") {
    try {
      JSON.parse(content.replace(/^\uFEFF/, ""));
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `JSON syntax error: ${msg}` };
    }
  }

  const kindKey = TS_JS_EXTENSION_KIND[ext];
  if (kindKey !== undefined) {
    const ts = loadTypeScript();
    if (!ts) {
      return {
        ok: true,
        skipped: true,
        reason: "typescript パッケージが利用できないため TS/JS は未検証",
      };
    }
    const scriptKind = ts.ScriptKind[kindKey];
    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      false,
      scriptKind,
    );
    const diagnostics = (
      sourceFile as tsTypes.SourceFile & {
        parseDiagnostics?: tsTypes.Diagnostic[];
      }
    ).parseDiagnostics;
    if (diagnostics && diagnostics.length > 0) {
      const first = diagnostics[0]!;
      const msg = ts.flattenDiagnosticMessageText(first.messageText, " ");
      const pos =
        first.start !== undefined
          ? sourceFile.getLineAndCharacterOfPosition(first.start)
          : null;
      const loc = pos ? ` (line ${pos.line + 1}, col ${pos.character + 1})` : "";
      return { ok: false, error: `Syntax error${loc}: ${msg}` };
    }
    return { ok: true };
  }

  return {
    ok: true,
    skipped: true,
    reason: `構文チェック未対応の拡張子 (${ext || "拡張子なし"})`,
  };
}
