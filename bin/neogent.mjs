#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const isTsxLoaded = process.execArgv.some((arg) => arg.includes("tsx"));

if (!isTsxLoaded) {
  const tsxLoader = import.meta.resolve("tsx");
  const child = spawn(
    process.execPath,
    ["--import", tsxLoader, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env: process.env,
    },
  );

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });
} else {
  if (process.env.NEOGENT_SKIP_ENV_FILE !== "1") {
    try {
      process.loadEnvFile?.();
    } catch {
      // .env not present or unreadable - ignore
    }
  }

  const { NeogentTUI } = await import("../server/v2/tui.ts");
  const tui = new NeogentTUI();

  const handleSignal = () => {
    tui.cleanup();
    process.exit(0);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  try {
    await tui.start();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
