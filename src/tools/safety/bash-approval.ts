import path from "node:path";

export type BashApprovalMode = "always" | "dangerous" | "never";

export interface BashClassification {
  dangerous: boolean;
  reasons: string[];
}

export interface ClassifyBashOptions {
  platform?: NodeJS.Platform;
  extraDirs?: string[];
  doppoHome?: string;
}

type PathApi = typeof path.posix;

const REASON_RECURSIVE_DELETE = "再帰的または強制的な削除コマンドを検出しました";
const REASON_GIT_PUBLISH = "リモート公開や履歴を破壊するGit操作を検出しました";
const REASON_REMOTE_EXEC = "リモートコード実行または難読化されたシェル実行を検出しました";
const REASON_SYSTEM = "ディスク・OS・レジストリ・永続設定の変更を検出しました";

function pushReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) reasons.push(reason);
}

function normalizeCommand(command: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? command.replace(/`/g, "") : command;
}

function hasRecursiveDelete(command: string): boolean {
  return (
    /\brm\s+(?:-[a-z]*r[a-z]*|--recursive)\b/i.test(command) ||
    /\bremove-item\b[^\r\n;&|]*?-recurse\b/i.test(command) ||
    /\bri\s+-[a-z]*r[a-z]*\b/i.test(command) ||
    /\brd\s+\/s\b/i.test(command) ||
    /\brmdir\s+\/s\b/i.test(command) ||
    /\bdel\s+\/s\b/i.test(command)
  );
}

function hasDangerousGit(command: string): boolean {
  return (
    /\bgit\b[^\r\n;&|]*?\bpush\b/i.test(command) ||
    /\bgit\b[^\r\n;&|]*?\breset\b[^\r\n;&|]*?--hard\b/i.test(command) ||
    /\bgit\b[^\r\n;&|]*?\bclean\b[^\r\n;&|]*?(?:\s-[a-z]*f[a-z]*|--force)\b/i.test(command) ||
    /\bgit\b[^\r\n;&|]*?\bconfig\b[^\r\n;&|]*?--global\b/i.test(command) ||
    /\b(?:npm|pnpm|yarn)\b[^\r\n;&|]*?\bpublish\b/i.test(command)
  );
}

function hasRemoteExec(command: string): boolean {
  return (
    /\b(?:curl|wget)\b[^\r\n;&]*\|\s*(?:sh|bash|zsh|pwsh|powershell)\b/i.test(command) ||
    /\b(?:invoke-expression|iex)\b/i.test(command) ||
    /(?:^|\s)-encodedcommand\b/i.test(command) ||
    /(?:^|\s)-enc(?:\s|$)/i.test(command) ||
    /\bstart-process\b[^\r\n;&|]*?-verb\s+runas\b/i.test(command) ||
    /(?:^|[\s;&|(])sudo\b/i.test(command)
  );
}

function hasSystemMutation(command: string): boolean {
  return (
    /\bdd\b[^\r\n;&|]*\bif=/i.test(command) ||
    /\bmkfs(?:\.\w+)?\b/i.test(command) ||
    /\bfdisk\b/i.test(command) ||
    /\bdiskpart\b/i.test(command) ||
    /(?:^|[;&|]\s*)format(?:\s|$)/i.test(command) ||
    /\breg\s+(?:add|delete|import)\b/i.test(command) ||
    /\bset-itemproperty\b[^\r\n;&|]*(?:hklm:|hkcu:)/i.test(command) ||
    /\bsetx\b/i.test(command) ||
    /\bschtasks\b/i.test(command) ||
    /\bcrontab\b/i.test(command) ||
    /\b(?:shutdown|reboot)\b/i.test(command) ||
    /\bchmod\s+(?:-[a-z]+\s+)*777\b/i.test(command) ||
    /\bchown\b/i.test(command)
  );
}

function splitSegments(command: string): string[] {
  return command.split(/\r?\n|&&|\|\||;/g);
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(segment)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return tokens;
}

function stripQuotes(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractRedirectTargets(segment: string): string[] {
  const targets: string[] = [];
  const re = /(?:^|[^<>=])(>>?)\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(segment)) !== null) {
    const target = stripQuotes(match[2] ?? "");
    if (!target || target.startsWith("&")) continue;
    targets.push(target);
  }
  return targets;
}

function extractContentVerbTargets(segment: string): string[] {
  const targets: string[] = [];
  const verbRe = /\b(?:out-file|set-content|add-content)\b/gi;
  let verbMatch: RegExpExecArray | null;
  while ((verbMatch = verbRe.exec(segment)) !== null) {
    const rest = segment.slice(verbMatch.index + verbMatch[0].length);
    const chunk = rest.split("|")[0] ?? "";
    const tokens = tokenize(chunk);
    let found: string | undefined;
    for (let i = 0; i < tokens.length; i++) {
      const lower = tokens[i].toLowerCase();
      if (lower === "-path" || lower === "-filepath" || lower === "-literalpath") {
        found = tokens[i + 1];
        break;
      }
    }
    if (!found) {
      found = tokens.find((token) => !token.startsWith("-"));
    }
    if (found) targets.push(stripQuotes(found));
  }
  return targets;
}

function extractTeeTargets(segment: string): string[] {
  const targets: string[] = [];
  const teeRe = /\btee\b/gi;
  let match: RegExpExecArray | null;
  while ((match = teeRe.exec(segment)) !== null) {
    const rest = segment.slice(match.index + match[0].length);
    const chunk = rest.split("|")[0] ?? "";
    for (const token of tokenize(chunk)) {
      if (token.startsWith("-")) continue;
      targets.push(stripQuotes(token));
    }
  }
  return targets;
}

function extractDestinationTargets(segment: string): string[] {
  const targets: string[] = [];
  const commandRe = /\b(?:cp|mv|copy-item|move-item)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = commandRe.exec(segment)) !== null) {
    const rest = segment.slice(match.index + match[0].length);
    const chunk = rest.split("|")[0] ?? "";
    const tokens = tokenize(chunk);
    let destination: string | undefined;
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].toLowerCase() === "-destination") {
        destination = tokens[i + 1];
        break;
      }
    }
    if (!destination) {
      const positional = tokens.filter((token) => !token.startsWith("-"));
      destination = positional[positional.length - 1];
    }
    if (destination) targets.push(stripQuotes(destination));
  }
  return targets;
}

function makePathTools(platform: NodeJS.Platform): PathApi {
  return platform === "win32" ? path.win32 : path.posix;
}

function isInside(p: PathApi, root: string, target: string): boolean {
  const rel = p.relative(p.resolve(root), p.resolve(target));
  if (rel === "") return true;
  if (p.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${p.sep}`);
}

function isNullSink(target: string): boolean {
  const lower = target.toLowerCase();
  return target === "/dev/null" || lower === "nul" || lower === "$null";
}

interface WriteContext {
  p: PathApi;
  platform: NodeJS.Platform;
  rootDir: string;
  roots: string[];
  doppoHome?: string;
}

function isDoppoWrite(
  raw: string,
  resolved: string | null,
  ctx: WriteContext,
): boolean {
  if (/\$env:DOPPO_HOME|%DOPPO_HOME%|\$\{DOPPO_HOME\}|\$DOPPO_HOME/i.test(raw)) {
    return true;
  }
  if (/(^|[\\/])\.doppo([\\/]|$)/i.test(raw)) return true;
  const rawBase = ctx.p.basename(raw.replace(/[\\/]+$/, ""));
  if (rawBase.toLowerCase() === "harness-config.json") return true;

  if (resolved) {
    if (/(^|[\\/])\.doppo([\\/]|$)/i.test(resolved)) return true;
    if (ctx.p.basename(resolved).toLowerCase() === "harness-config.json") return true;
    if (ctx.doppoHome && isInside(ctx.p, ctx.doppoHome, resolved)) return true;
  }
  return false;
}

function evaluateWriteTarget(rawTarget: string, ctx: WriteContext): string | null {
  const target = stripQuotes(rawTarget.trim());
  if (!target || isNullSink(target)) return null;

  const envExpansion = /\$env:|%[A-Za-z_][A-Za-z0-9_]*%|\$(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA)\b/i.test(
    target,
  );
  const homeRelative = /^~([\\/]|$)/.test(target);
  const unc = /^\\\\/.test(target) || /^\/\//.test(target);
  const absolute = ctx.p.isAbsolute(target);

  const resolved =
    envExpansion || homeRelative || unc
      ? null
      : absolute
        ? ctx.p.resolve(target)
        : ctx.p.resolve(ctx.rootDir, target);

  if (isDoppoWrite(target, resolved, ctx)) {
    return `DOPPO の設定またはホームディレクトリへの書き込みを検出しました: ${target}`;
  }

  if (envExpansion || homeRelative || unc) {
    return `ワークスペース外への書き込みを検出しました: ${target}`;
  }
  if (!resolved) return null;

  if (!ctx.roots.some((root) => isInside(ctx.p, root, resolved))) {
    return `ワークスペース外への書き込みを検出しました: ${target}`;
  }
  return null;
}

export function classifyBashCommand(
  command: string,
  rootDir: string,
  opts: ClassifyBashOptions = {},
): BashClassification {
  const platform = opts.platform ?? process.platform;
  const normalized = normalizeCommand(command, platform);
  const reasons: string[] = [];

  if (hasRecursiveDelete(normalized)) pushReason(reasons, REASON_RECURSIVE_DELETE);
  if (hasDangerousGit(normalized)) pushReason(reasons, REASON_GIT_PUBLISH);
  if (hasRemoteExec(normalized)) pushReason(reasons, REASON_REMOTE_EXEC);
  if (hasSystemMutation(normalized)) pushReason(reasons, REASON_SYSTEM);

  const ctx: WriteContext = {
    p: makePathTools(platform),
    platform,
    rootDir,
    roots: [rootDir, ...(opts.extraDirs ?? [])],
    doppoHome: opts.doppoHome,
  };

  for (const segment of splitSegments(normalized)) {
    const targets = [
      ...extractRedirectTargets(segment),
      ...extractContentVerbTargets(segment),
      ...extractTeeTargets(segment),
      ...extractDestinationTargets(segment),
    ];
    for (const target of targets) {
      const reason = evaluateWriteTarget(target, ctx);
      if (reason) pushReason(reasons, reason);
    }
  }

  return { dangerous: reasons.length > 0, reasons };
}

export function needsBashApproval(
  mode: BashApprovalMode,
  command: string,
  rootDir: string,
  opts: ClassifyBashOptions = {},
): { required: boolean; reasons: string[] } {
  const classification = classifyBashCommand(command, rootDir, opts);
  if (mode === "never") {
    return { required: false, reasons: classification.reasons };
  }
  if (mode === "always") {
    return {
      required: true,
      reasons:
        classification.reasons.length > 0
          ? classification.reasons
          : ["bash 実行の承認が必要です（mode=always）"],
    };
  }
  return { required: classification.dangerous, reasons: classification.reasons };
}
