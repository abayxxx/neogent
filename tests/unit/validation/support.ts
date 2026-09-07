import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const directories: string[] = [];

export async function makeTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "neogent-validation-test-"));
  directories.push(directory);
  return directory;
}

export async function removeTempDirectories(): Promise<void> {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  );
}
