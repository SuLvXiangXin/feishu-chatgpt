import { open, readFile, unlink } from "node:fs/promises";

import { BridgeError } from "../errors.js";

export interface ServicePidStatus {
  running: boolean;
  pid?: number;
  stale?: boolean;
}

export function isProcessRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function readPidStatus(path: string): Promise<ServicePidStatus> {
  try {
    const value = Number.parseInt((await readFile(path, "utf8")).trim(), 10);
    if (!Number.isSafeInteger(value) || value <= 0) {
      return { running: false, stale: true };
    }
    return {
      running: isProcessRunning(value),
      pid: value,
      ...(!isProcessRunning(value) ? { stale: true } : {}),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { running: false };
    }
    throw error;
  }
}

export async function claimPidFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`, "utf8");
      await handle.sync();
      await handle.close();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const status = await readPidStatus(path);
      if (status.running) {
        throw new BridgeError(
          "SERVICE_ALREADY_RUNNING",
          `Bridge service is already running with PID ${String(status.pid)}`,
        );
      }
      await unlink(path).catch(() => {});
    }
  }
  throw new BridgeError(
    "SERVICE_PID_FAILED",
    `Could not claim PID file ${path}`,
  );
}

export async function releasePidFile(path: string): Promise<void> {
  const status = await readPidStatus(path);
  if (status.pid === undefined || status.pid === process.pid || status.stale) {
    await unlink(path).catch(() => {});
  }
}

export async function signalService(
  path: string,
  signal: NodeJS.Signals,
): Promise<number> {
  const status = await readPidStatus(path);
  if (!status.running || status.pid === undefined) {
    throw new BridgeError(
      "SERVICE_NOT_RUNNING",
      "Bridge service is not running",
    );
  }
  process.kill(status.pid, signal);
  return status.pid;
}
