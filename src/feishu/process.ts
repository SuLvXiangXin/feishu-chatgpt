import { spawn } from "node:child_process";

import { BridgeError } from "../errors.js";
import { resolveSpawnCommand } from "../platform/command.js";

export interface CliRunOptions {
  cwd?: string;
}

export interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CliRunner = (
  binary: string,
  args: readonly string[],
  options?: CliRunOptions,
) => Promise<CliRunResult>;

export const runCli: CliRunner = async (binary, args, options = {}) => {
  return await new Promise<CliRunResult>((resolve, reject) => {
    const command = resolveSpawnCommand(binary, args);
    const child = spawn(command.command, command.args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
};

export async function runJsonCli(
  runner: CliRunner,
  binary: string,
  args: readonly string[],
  options?: CliRunOptions,
): Promise<unknown> {
  const result = await runner(binary, args, options);
  if (result.exitCode !== 0) {
    throw new BridgeError(
      "FEISHU_CLI_FAILED",
      `lark-cli exited with code ${result.exitCode}: ${safeCliError(result.stderr)}`,
    );
  }

  try {
    return JSON.parse(result.stdout) as unknown;
  } catch (error) {
    throw new BridgeError(
      "FEISHU_CLI_INVALID_JSON",
      "lark-cli returned invalid JSON",
      error,
    );
  }
}

function safeCliError(stderr: string): string {
  const firstLine = stderr.trim().split(/\r?\n/u)[0];
  const diagnostic = firstLine?.replace(
    /((?:app[_-]?secret|access[_-]?token|authorization)["'\s:=]+)(?:bearer\s+)?[^,"'\s}]+/giu,
    "$1[REDACTED]",
  );
  return diagnostic === undefined || diagnostic.length === 0
    ? "no diagnostic output"
    : diagnostic.slice(0, 500);
}
