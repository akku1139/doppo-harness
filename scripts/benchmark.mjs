#!/usr/bin/env node
/**
 * Lightweight 12-task deterministic benchmark for doppo-harness.
 *
 * Usage:
 *   npm run build
 *   node scripts/benchmark.mjs --mock                 # Zero-cost mock LLM self-check
 *   DOPPO_BENCH_RUN=1 node scripts/benchmark.mjs      # Live run using ~/.doppo/harness-config.json
 *   DOPPO_BENCH_RUN=1 node scripts/benchmark.mjs --model gpt-4.1-mini --out bench.json
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { resolveRuntimePaths } from "../dist/config/paths.js";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  resolveEffectiveApiKey,
} from "../dist/config/settings.js";
import { runAgentLoop } from "../dist/core/agent-loop.js";
import { ContextManager } from "../dist/core/context-manager.js";
import { createAiSdkLlmClient } from "../dist/core/llm-client.js";
import { Session } from "../dist/core/session.js";
import { createDefaultRegistry } from "../dist/tools/index.js";

function parseArgs(argv) {
  const opts = { mock: false, model: undefined, out: undefined, maxSteps: 12 };
  const VALUE_FLAGS = new Set(["--model", "--out", "--max-steps"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--mock") {
      opts.mock = true;
      continue;
    }
    if (VALUE_FLAGS.has(a)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`missing value for ${a}`);
      }
      i += 1;
      if (a === "--model") {
        opts.model = value;
      } else if (a === "--out") {
        opts.out = value;
      } else {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 100) {
          throw new Error(`--max-steps must be an integer in 1..100 (got: ${value})`);
        }
        opts.maxSteps = n;
      }
      continue;
    }
    throw new Error(`unknown option: ${a}`);
  }
  return opts;
}

const TASKS = [
  {
    id: "01-read-constant",
    prompt: "config.json の apiVersion の値だけを回答してください。",
    setup(dir) {
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ apiVersion: "v2.4.1" }, null, 2));
    },
    verify(_dir, answer) {
      return answer.includes("v2.4.1");
    },
    mockScript: [
      { tool: "read_file", args: { path: "config.json" } },
      { final: "v2.4.1" },
    ],
  },
  {
    id: "02-find-file",
    prompt: "src 配下にある target-needle.txt の相対パスを探して回答してください。",
    setup(dir) {
      fs.mkdirSync(path.join(dir, "src", "deep", "nested"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "deep", "nested", "target-needle.txt"), "found\n");
    },
    verify(_dir, answer) {
      return answer.replace(/\\/g, "/").includes("src/deep/nested/target-needle.txt");
    },
    mockScript: [
      { tool: "find_files", args: { pattern: "*target-needle*" } },
      { final: "src/deep/nested/target-needle.txt" },
    ],
  },
  {
    id: "03-grep-symbol",
    prompt: "関数 computeTax が定義されているファイル名を回答してください。",
    setup(dir) {
      fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
      fs.writeFileSync(path.join(dir, "lib", "billing.mjs"), "export function computeTax(n) { return n * 0.1; }\n");
      fs.writeFileSync(path.join(dir, "lib", "other.mjs"), "export const x = 1;\n");
    },
    verify(_dir, answer) {
      return answer.includes("billing.mjs");
    },
    mockScript: [
      { tool: "grep_search", args: { pattern: "computeTax" } },
      { final: "lib/billing.mjs" },
    ],
  },
  {
    id: "04-edit-offbyone",
    prompt: "sum.mjs の sumTo(n) が 1..n の合計を返すように off-by-one バグを修正してください。",
    setup(dir) {
      fs.writeFileSync(
        path.join(dir, "sum.mjs"),
        "export function sumTo(n) {\n  let s = 0;\n  for (let i = 1; i < n; i++) s += i;\n  return s;\n}\n",
      );
    },
    verify(dir) {
      const code = fs.readFileSync(path.join(dir, "sum.mjs"), "utf8");
      return code.includes("i <= n");
    },
    mockScript: [
      { tool: "read_file", args: { path: "sum.mjs" } },
      {
        tool: "edit_file",
        args: {
          path: "sum.mjs",
          search: "for (let i = 1; i < n; i++) s += i;",
          replace: "for (let i = 1; i <= n; i++) s += i;",
        },
      },
      { final: "修正しました。" },
    ],
  },
  {
    id: "05-edit-typo",
    prompt: "greet.mjs の 'Helo' を 'Hello' に修正してください。",
    setup(dir) {
      fs.writeFileSync(path.join(dir, "greet.mjs"), "export const greet = (name) => `Helo, ${name}!`;\n");
    },
    verify(dir) {
      const code = fs.readFileSync(path.join(dir, "greet.mjs"), "utf8");
      return code.includes("Hello, ${name}!") && !code.includes("Helo");
    },
    mockScript: [
      { tool: "read_file", args: { path: "greet.mjs" } },
      {
        tool: "edit_file",
        args: {
          path: "greet.mjs",
          search: "Helo, ${name}!",
          replace: "Hello, ${name}!",
        },
      },
      { final: "修正しました。" },
    ],
  },
  {
    id: "06-write-new-file",
    prompt: "hello.txt を作成し、内容を 'hello doppo' にしてください。",
    setup() {},
    verify(dir) {
      const p = path.join(dir, "hello.txt");
      return fs.existsSync(p) && fs.readFileSync(p, "utf8").trim() === "hello doppo";
    },
    mockScript: [
      { tool: "write_file", args: { path: "hello.txt", content: "hello doppo\n" } },
      { final: "作成しました。" },
    ],
  },
  {
    id: "07-edit-json",
    prompt: "pkg.json の version を 1.1.0 に更新してください。",
    setup(dir) {
      fs.writeFileSync(path.join(dir, "pkg.json"), JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2) + "\n");
    },
    verify(dir) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, "pkg.json"), "utf8"));
        return j.version === "1.1.0";
      } catch {
        return false;
      }
    },
    mockScript: [
      { tool: "read_file", args: { path: "pkg.json" } },
      {
        tool: "edit_file",
        args: {
          path: "pkg.json",
          search: '"version": "1.0.0"',
          replace: '"version": "1.1.0"',
        },
      },
      { final: "更新しました。" },
    ],
  },
  {
    id: "08-multi-file-rename",
    prompt: "calc.mjs と index.mjs の関数名 oldCalc を newCalc にリネームしてください。",
    setup(dir) {
      fs.writeFileSync(path.join(dir, "calc.mjs"), "export function oldCalc(a, b) { return a + b; }\n");
      fs.writeFileSync(path.join(dir, "index.mjs"), "import { oldCalc } from './calc.mjs';\nexport const res = oldCalc(2, 3);\n");
    },
    verify(dir) {
      const a = fs.readFileSync(path.join(dir, "calc.mjs"), "utf8");
      const b = fs.readFileSync(path.join(dir, "index.mjs"), "utf8");
      return a.includes("function newCalc") && b.includes("newCalc(2, 3)") && !a.includes("oldCalc") && !b.includes("oldCalc");
    },
    mockScript: [
      { tool: "read_files", args: { paths: ["calc.mjs", "index.mjs"] } },
      {
        tool: "edit_file",
        args: { path: "calc.mjs", search: "oldCalc", replace: "newCalc" },
      },
      {
        tool: "edit_file",
        args: { path: "index.mjs", search: "oldCalc", replace: "newCalc", replace_all: true },
      },
      { final: "リネームしました。" },
    ],
  },
  {
    id: "09-fix-div-zero",
    prompt: "math.mjs の divide(a, b) で b === 0 のとき null を返すように修正してください。",
    setup(dir) {
      fs.writeFileSync(path.join(dir, "math.mjs"), "export function divide(a, b) {\n  return a / b;\n}\n");
    },
    verify(dir) {
      const code = fs.readFileSync(path.join(dir, "math.mjs"), "utf8");
      return code.includes("b === 0") && code.includes("null");
    },
    mockScript: [
      { tool: "read_file", args: { path: "math.mjs" } },
      {
        tool: "edit_file",
        args: {
          path: "math.mjs",
          search: "  return a / b;",
          replace: "  if (b === 0) return null;\n  return a / b;",
        },
      },
      { final: "修正しました。" },
    ],
  },
  {
    id: "10-delete-dead-line",
    prompt: "flags.mjs から DEBUG_FLAG の行を削除してください。",
    setup(dir) {
      fs.writeFileSync(
        path.join(dir, "flags.mjs"),
        "export const PROD = true;\nexport const DEBUG_FLAG = true;\nexport const VERSION = 1;\n",
      );
    },
    verify(dir) {
      const code = fs.readFileSync(path.join(dir, "flags.mjs"), "utf8");
      return !code.includes("DEBUG_FLAG") && code.includes("PROD") && code.includes("VERSION");
    },
    mockScript: [
      { tool: "read_file", args: { path: "flags.mjs" } },
      {
        tool: "edit_file",
        args: {
          path: "flags.mjs",
          search: "export const DEBUG_FLAG = true;\n",
          replace: "",
        },
      },
      { final: "削除しました。" },
    ],
  },
  {
    id: "11-add-helper",
    prompt: "utils.mjs に export function isEven(n) を追加してください。",
    setup(dir) {
      fs.writeFileSync(path.join(dir, "utils.mjs"), "export function isOdd(n) { return n % 2 !== 0; }\n");
    },
    verify(dir) {
      const code = fs.readFileSync(path.join(dir, "utils.mjs"), "utf8");
      return code.includes("export function isEven") && code.includes("isOdd");
    },
    mockScript: [
      { tool: "read_file", args: { path: "utils.mjs" } },
      {
        tool: "edit_file",
        args: {
          path: "utils.mjs",
          search: "export function isOdd(n) { return n % 2 !== 0; }",
          replace:
            "export function isOdd(n) { return n % 2 !== 0; }\nexport function isEven(n) { return n % 2 === 0; }",
        },
      },
      { final: "追加しました。" },
    ],
  },
  {
    id: "12-fix-and-verify-test",
    prompt: "double.mjs のバグを修正し、node test.mjs が成功することを確認してください。",
    setup(dir) {
      fs.writeFileSync(path.join(dir, "double.mjs"), "export function double(x) { return x + 1; }\n");
      fs.writeFileSync(
        path.join(dir, "test.mjs"),
        "import assert from 'node:assert/strict';\nimport { double } from './double.mjs';\nassert.equal(double(5), 10);\nassert.equal(double(0), 0);\nconsole.log('OK');\n",
      );
    },
    verify(dir) {
      try {
        const out = execFileSync(process.execPath, [path.join(dir, "test.mjs")], {
          cwd: dir,
          encoding: "utf8",
          timeout: 5_000,
        });
        return out.includes("OK");
      } catch {
        return false;
      }
    },
    mockScript: [
      { tool: "read_file", args: { path: "double.mjs" } },
      {
        tool: "edit_file",
        args: {
          path: "double.mjs",
          search: "return x + 1;",
          replace: "return x * 2;",
        },
      },
      { final: "修正して確認しました。" },
    ],
  },
];

function createMockLlm(script) {
  let step = 0;
  return {
    async streamTurn(_req, onDelta) {
      const current = script[step++] ?? { final: "done" };
      if (current.tool) {
        return {
          text: "",
          toolCalls: [
            {
              id: `bench_call_${step}`,
              name: current.tool,
              arguments: JSON.stringify(current.args),
            },
          ],
          usage: { inputTokens: 120, outputTokens: 25, totalTokens: 145, cachedInputTokens: 60 },
        };
      }
      onDelta(current.final);
      return {
        text: current.final,
        toolCalls: [],
        usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170, cachedInputTokens: 90 },
      };
    },
  };
}

async function runBenchmark() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.mock && process.env.DOPPO_BENCH_RUN !== "1") {
    console.error(
      "Refusing to make live API calls without DOPPO_BENCH_RUN=1. Pass --mock for a zero-cost self-check.",
    );
    process.exit(2);
  }

  let baseSettings = { ...DEFAULT_SETTINGS, max_steps: opts.maxSteps };
  if (!opts.mock) {
    const runtime = resolveRuntimePaths();
    baseSettings = { ...loadSettings(runtime.configPath), max_steps: opts.maxSteps };
    if (opts.model) baseSettings.model = opts.model;
    const key = resolveEffectiveApiKey(baseSettings);
    if (key) baseSettings.api_key = key;
  }

  const results = [];
  const noopLogger = { async write() {} };

  for (const task of TASKS) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `doppo-bench-${task.id}-`));
    const startedAt = Date.now();
    let toolCalls = 0;
    let toolErrors = 0;
    let circuitTrips = 0;
    let answer = "";

    try {
      task.setup(dir);
      const session = new Session();
      session.push({ role: "user", content: task.prompt });
      const registry = createDefaultRegistry();
      const llmClient = opts.mock
        ? createMockLlm(task.mockScript)
        : createAiSdkLlmClient(baseSettings);

      const loopResult = await runAgentLoop({
        session,
        settings: baseSettings,
        rootDir: dir,
        llmClient,
        registry,
        contextManager: new ContextManager(),
        logger: noopLogger,
        abortSignal: new AbortController().signal,
        enableModelAdaptation: !opts.mock,
        // Benchmark runs inside isolated throwaway temp dirs.
        requestBashApproval: async () => ({ approved: true }),
        emit(ev) {
          if (ev.type === "delta") answer += ev.text;
          else if (ev.type === "tool-start") toolCalls += 1;
          else if (ev.type === "tool-end" && ev.ok === false) toolErrors += 1;
          else if (ev.type === "circuit-status" && ev.state === "tripped") circuitTrips += 1;
        },
      });

      const passed = Boolean(task.verify(dir, answer));
      results.push({
        id: task.id,
        passed,
        endReason: loopResult.endReason,
        turns: loopResult.totalTurns,
        toolCalls,
        toolErrors,
        circuitTrips,
        usage: loopResult.usage,
        elapsedMs: Date.now() - startedAt,
      });
    } catch (err) {
      // One task failing (setup throw, loop crash, verify crash) records a
      // failed result instead of aborting the whole benchmark run.
      results.push({
        id: task.id,
        passed: false,
        endReason: "error",
        turns: 0,
        toolCalls,
        toolErrors,
        circuitTrips,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        elapsedMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  const summary = {
    mode: opts.mock ? "mock" : "live",
    provider: baseSettings.provider,
    model: baseSettings.model,
    totalTasks: results.length,
    passedTasks: passedCount,
    successRate: Number(((passedCount / results.length) * 100).toFixed(1)),
    totalTurns: results.reduce((s, r) => s + r.turns, 0),
    totalToolCalls: results.reduce((s, r) => s + r.toolCalls, 0),
    totalToolErrors: results.reduce((s, r) => s + r.toolErrors, 0),
    totalCircuitTrips: results.reduce((s, r) => s + r.circuitTrips, 0),
    inputTokens: results.reduce((s, r) => s + (r.usage.inputTokens || 0), 0),
    outputTokens: results.reduce((s, r) => s + (r.usage.outputTokens || 0), 0),
    cachedInputTokens: results.reduce((s, r) => s + (r.usage.cachedInputTokens || 0), 0),
    totalTokens: results.reduce((s, r) => s + (r.usage.totalTokens || 0), 0),
    elapsedMs: results.reduce((s, r) => s + r.elapsedMs, 0),
    tasks: results,
  };

  console.log(`\n# doppo-harness benchmark (${summary.mode}: ${summary.provider}/${summary.model})\n`);
  console.log("| Task | Pass | Turns | Tools | Errors | Tokens | Time |");
  console.log("| --- | :---: | ---: | ---: | ---: | ---: | ---: |");
  for (const r of results) {
    console.log(
      `| ${r.id} | ${r.passed ? "PASS" : "FAIL"} | ${r.turns} | ${r.toolCalls} | ${r.toolErrors} | ${r.usage.totalTokens} | ${r.elapsedMs}ms |` +
        (r.error ? ` — error: ${r.error}` : ""),
    );
  }
  console.log(
    `\nSummary: ${summary.passedTasks}/${summary.totalTasks} (${summary.successRate}%) | turns=${summary.totalTurns} | tools=${summary.totalToolCalls} | errors=${summary.totalToolErrors} | tokens=${summary.totalTokens} (cached=${summary.cachedInputTokens}) | time=${summary.elapsedMs}ms\n`,
  );

  if (opts.out) {
    fs.writeFileSync(opts.out, JSON.stringify(summary, null, 2) + "\n", "utf8");
    console.log(`Wrote JSON report to ${opts.out}`);
  }

  if (passedCount !== results.length) {
    process.exit(1);
  }
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
