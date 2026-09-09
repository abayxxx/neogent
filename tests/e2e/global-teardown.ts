import { realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const temporaryPrefix = "neogent-playwright-release-";

export default async function globalTeardown(): Promise<void> {
  const root = process.env.NEOGENT_E2E_ISOLATED_ROOT;
  if (!root) throw new Error("The isolated Playwright root was not recorded.");
  const canonicalTmp = await realpath(tmpdir());
  const canonicalParent = await realpath(path.dirname(root));
  if (canonicalParent !== canonicalTmp || !path.basename(root).startsWith(temporaryPrefix)) {
    throw new Error("Refusing to clean a path that was not created by this Playwright run.");
  }
  await rm(root, { recursive: true, force: true });
}
