import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";
import { spawnSync } from "node:child_process";

import { BridgeError } from "../errors.js";

export interface SpawnCommand {
  command: string;
  args: string[];
}

export interface CommandResolutionOptions {
  platform?: NodeJS.Platform;
  nodeBinary?: string;
  findOnPath?: (command: string) => string[];
  readText?: (path: string) => string;
  exists?: (path: string) => boolean;
}

function defaultWindowsFind(command: string): string[] {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const where = win32.join(systemRoot, "System32", "where.exe");
  const result = spawnSync(where, [command], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return [];
  return result.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function npmShimTarget(
  shimPath: string,
  contents: string,
): string | undefined {
  const directory = win32.dirname(win32.resolve(shimPath));
  const matches = [...contents.matchAll(/%dp0%[\\/]+([^"\r\n]+?\.js)/giu)];
  for (const match of matches.reverse()) {
    const relativeTarget = match[1];
    if (relativeTarget === undefined) continue;
    const target = win32.resolve(directory, relativeTarget);
    const relative = win32.relative(directory, target);
    if (
      relative.length > 0 &&
      relative !== ".." &&
      !relative.startsWith(`..${win32.sep}`) &&
      !win32.isAbsolute(relative)
    ) {
      return target;
    }
  }
  return undefined;
}

export function resolveSpawnCommand(
  command: string,
  args: readonly string[],
  options: CommandResolutionOptions = {},
): SpawnCommand {
  if ((options.platform ?? process.platform) !== "win32") {
    return { command, args: [...args] };
  }

  const findOnPath = options.findOnPath ?? defaultWindowsFind;
  const candidates =
    win32.isAbsolute(command) || /[\\/]/u.test(command)
      ? [command]
      : findOnPath(command);
  const executable = candidates.find((candidate) =>
    /\.(?:exe|com)$/iu.test(candidate),
  );
  if (executable !== undefined) {
    return { command: executable, args: [...args] };
  }

  const shim = candidates.find((candidate) => /\.cmd$/iu.test(candidate));
  if (shim === undefined) {
    throw new BridgeError(
      "WINDOWS_COMMAND_NOT_FOUND",
      `Could not resolve Windows command: ${command}`,
    );
  }

  const readText =
    options.readText ?? ((path: string) => readFileSync(path, "utf8"));
  const target = npmShimTarget(shim, readText(shim));
  const exists = options.exists ?? existsSync;
  if (target === undefined || !exists(target)) {
    throw new BridgeError(
      "WINDOWS_COMMAND_SHIM_UNSUPPORTED",
      `Windows command shim could not be resolved safely: ${shim}`,
    );
  }
  return {
    command: options.nodeBinary ?? process.execPath,
    args: [target, ...args],
  };
}
