import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function openUrlInBrowser(url: string): Promise<boolean> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;

  const platform = process.platform;
  try {
    if (platform === "darwin") {
      await exec("open", [trimmed]);
    } else if (platform === "win32") {
      await exec("cmd.exe", ["/c", "start", "", trimmed]);
    } else {
      await exec("xdg-open", [trimmed]);
    }
    return true;
  } catch {
    return false;
  }
}
