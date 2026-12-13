import { parsePort } from "./cli.js";
import { createConsoleReporter } from "./observability/console-logger.js";
import { startServer } from "./server/bootstrap.js";

const rootDir = process.cwd();
let port: number;
try {
  port = parsePort(process.env.PORT, 8787);
} catch (err) {
  console.error(`[doppo] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const hostname = "127.0.0.1";
const reporter = createConsoleReporter({ prefix: "doppo" });

const started = await startServer({ rootDir, port, hostname, reporter }).catch(
  (err: unknown) => {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: string }).code
        : undefined;
    const message = err instanceof Error ? err.message : String(err);
    if (code === "EADDRINUSE") {
      console.error(
        `[doppo] port ${port} is already in use. Set PORT to a free port or stop the other process.`,
      );
    } else {
      console.error(`[doppo] failed to start server: ${message}`);
    }
    process.exit(1);
  },
);
console.log(`AI Harness: ${started.url}/`);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[doppo] received ${signal}, shutting down…`);
  // Never hang on a stalled close: force-exit soon after, unref'd so a clean
  // shutdown still exits immediately.
  const forceExit = setTimeout(() => process.exit(0), 3_000);
  forceExit.unref();
  try {
    await started.close();
  } finally {
    clearTimeout(forceExit);
    process.exit(0);
  }
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
