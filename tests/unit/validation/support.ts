import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const directories: string[] = [];
const temporaryPrefix = "neogent-validation-test-";

export async function makeTempDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), temporaryPrefix));
  directories.push(directory);
  return directory;
}

export async function removeTempDirectories(): Promise<void> {
  const canonicalTmp = await realpath(os.tmpdir());
  await Promise.all(
    directories.splice(0).map(async (directory) => {
      const canonicalParent = await realpath(path.dirname(directory));
      if (
        canonicalParent !== canonicalTmp ||
        !path.basename(directory).startsWith(temporaryPrefix)
      ) {
        throw new Error("Refusing to clean a path that was not created by a validation test.");
      }
      await rm(directory, { force: true, recursive: true });
    }),
  );
}
