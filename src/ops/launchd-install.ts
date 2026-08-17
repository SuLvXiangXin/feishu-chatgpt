import { spawn } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { BridgeError } from "../errors.js";

async function launchctl(args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("launchctl", args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else
        reject(new BridgeError("LAUNCHD_FAILED", `launchctl exited ${code}`));
    });
  });
}

export async function installLaunchAgent(
  path: string,
  plist: string,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, plist, { mode: 0o600, flag: "wx" });
  await launchctl(["bootstrap", `gui/${process.getuid?.() ?? 0}`, path]);
}

export async function reloadLaunchAgent(
  path: string,
  plist?: string,
): Promise<void> {
  const domain = `gui/${process.getuid?.() ?? 0}`;
  if (plist !== undefined) {
    await writeFile(path, plist, { mode: 0o600 });
    await chmod(path, 0o600);
  }
  await launchctl(["bootout", domain, path]).catch(() => {});
  await launchctl(["bootstrap", domain, path]);
}

export async function stopLaunchAgent(path: string): Promise<void> {
  await launchctl(["bootout", `gui/${process.getuid?.() ?? 0}`, path]);
}
