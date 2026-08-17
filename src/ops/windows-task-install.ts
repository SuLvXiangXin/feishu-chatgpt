import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { BridgeError } from "../errors.js";
import { chmodPrivate } from "../platform/filesystem.js";
import {
  renderWindowsLauncher,
  windowsTaskCreateArgs,
  type WindowsTaskDefinition,
} from "./windows-task.js";

export interface TaskSchedulerResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type TaskSchedulerRunner = (
  args: readonly string[],
) => Promise<TaskSchedulerResult>;

const defaultRunner: TaskSchedulerRunner = async (args) =>
  await new Promise((resolve, reject) => {
    const child = spawn("schtasks.exe", [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

function assertWindows(platform: NodeJS.Platform): void {
  if (platform !== "win32") {
    throw new BridgeError(
      "WINDOWS_TASK_UNSUPPORTED_PLATFORM",
      "Windows Task Scheduler commands are only available on Windows",
    );
  }
}

async function checked(
  runner: TaskSchedulerRunner,
  args: readonly string[],
  operation: string,
): Promise<TaskSchedulerResult> {
  const result = await runner(args);
  if (result.code !== 0) {
    throw new BridgeError(
      "WINDOWS_TASK_FAILED",
      `${operation} failed (schtasks exit ${String(result.code)}): ${result.stderr.trim() || result.stdout.trim() || "no diagnostic output"}`,
    );
  }
  return result;
}

export interface WindowsTaskOperationOptions {
  platform?: NodeJS.Platform;
  runner?: TaskSchedulerRunner;
}

export async function installWindowsTask(
  definition: WindowsTaskDefinition,
  options: WindowsTaskOperationOptions = {},
): Promise<void> {
  assertWindows(options.platform ?? process.platform);
  const runner = options.runner ?? defaultRunner;
  await mkdir(dirname(definition.launcherPath), {
    recursive: true,
    mode: 0o700,
  });
  await mkdir(dirname(definition.logPath), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(definition.launcherPath, renderWindowsLauncher(definition), {
    mode: 0o600,
  });
  await chmodPrivate(definition.launcherPath, 0o600);
  await checked(
    runner,
    windowsTaskCreateArgs(definition),
    "Create Windows scheduled task",
  );
  await checked(
    runner,
    ["/Run", "/TN", definition.name],
    "Start Windows scheduled task",
  );
}

export async function reloadWindowsTask(
  definition: WindowsTaskDefinition,
  options: WindowsTaskOperationOptions = {},
): Promise<void> {
  assertWindows(options.platform ?? process.platform);
  const runner = options.runner ?? defaultRunner;
  await runner(["/End", "/TN", definition.name]);
  await installWindowsTask(definition, {
    platform: options.platform ?? process.platform,
    runner,
  });
}

export async function stopWindowsTask(
  name: string,
  options: WindowsTaskOperationOptions = {},
): Promise<void> {
  assertWindows(options.platform ?? process.platform);
  await checked(
    options.runner ?? defaultRunner,
    ["/End", "/TN", name],
    "Stop Windows scheduled task",
  );
}

export async function uninstallWindowsTask(
  name: string,
  options: WindowsTaskOperationOptions = {},
): Promise<void> {
  assertWindows(options.platform ?? process.platform);
  const runner = options.runner ?? defaultRunner;
  await runner(["/End", "/TN", name]);
  await checked(
    runner,
    ["/Delete", "/TN", name, "/F"],
    "Delete Windows scheduled task",
  );
}

export async function queryWindowsTask(
  name: string,
  options: WindowsTaskOperationOptions = {},
): Promise<string> {
  assertWindows(options.platform ?? process.platform);
  const result = await checked(
    options.runner ?? defaultRunner,
    ["/Query", "/TN", name, "/FO", "LIST", "/V"],
    "Query Windows scheduled task",
  );
  return result.stdout;
}
