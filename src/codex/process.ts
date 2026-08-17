import { spawn } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { resolveSpawnCommand } from "../platform/command.js";

export interface AppServerProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  exitCode: number | null;
  killed: boolean;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
}

export type SpawnAppServer = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => AppServerProcess;

export const spawnAppServer: SpawnAppServer = (command, args, options) => {
  const resolved = resolveSpawnCommand(command, args);
  return spawn(resolved.command, resolved.args, {
    ...options,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
};
