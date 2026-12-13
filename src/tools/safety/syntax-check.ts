import path from "node:path";
import ts from "typescript";

export type SyntaxCheckResult =
  | { ok: true; skipped?: boolean }
  | { ok: false; error: string };

const TS_JS_EXTENSIONS: Record<string, ts.ScriptKind> = {
  ".ts": ts.ScriptKind.TS,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
  ".jsx": ts.ScriptKind.JSX,
};

/**
 * Runs a fast syntax check based on file extension (.json, .ts/.tsx/.js/.jsx).
 * Unsupported extensions are skipped cleanly.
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

  const scriptKind = TS_JS_EXTENSIONS[ext];
  if (scriptKind !== undefined) {
    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      false,
      scriptKind,
    );
    const diagnostics = (
      sourceFile as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }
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

  return { ok: true, skipped: true };
}
