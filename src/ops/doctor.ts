import { spawn } from "node:child_process";

import { CodexAppServerClient } from "../codex/index.js";
import type { BridgeConfig, HealthComponent } from "../types.js";
import { resolveSpawnCommand } from "../platform/command.js";

export interface CommandProbeResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandProbe = (
  command: string,
  args: string[],
) => Promise<CommandProbeResult>;

export interface CodexDeepProbeResult {
  ok: boolean;
  detail: string;
  remediation?: string;
}

export type CodexDeepProbe = (
  config: BridgeConfig["codex"],
) => Promise<CodexDeepProbeResult>;

export interface DoctorOptions {
  deep?: boolean;
  codexDeepProbe?: CodexDeepProbe;
}

export const probeCommand: CommandProbe = async (command, args) =>
  new Promise((resolve) => {
    let resolved;
    try {
      resolved = resolveSpawnCommand(command, args);
    } catch (error) {
      resolve({
        code: -1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const child = spawn(resolved.command, resolved.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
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
    child.once("error", (error) => {
      resolve({ code: -1, stdout, stderr: error.message });
    });
    child.once("exit", (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });

function component(
  name: string,
  result: CommandProbeResult,
  okDetail: string,
  remediation: string,
): HealthComponent {
  if (result.code === 0) return { name, ok: true, detail: okDetail };
  return {
    name,
    ok: false,
    detail: result.stderr.trim() || `Exited with code ${result.code}`,
    remediation,
  };
}

function safeDiagnostic(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value);
  return text
    .replace(/https?:\/\/[^\s,)]+/giu, "[URL REDACTED]")
    .replace(
      /(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/giu,
      "$1[REDACTED]",
    )
    .replace(
      /((?:api[_-]?key|token|secret)\s*[:=]\s*)[^\s,;]+/giu,
      "$1[REDACTED]",
    )
    .slice(0, 1_000);
}

export const probeCodexTurn: CodexDeepProbe = async (config) => {
  const client = new CodexAppServerClient({
    binary: config.binary,
    requestTimeoutMs: 30_000,
    turnTimeoutMs: 60_000,
  });
  let latestServerError: unknown;
  client.on("serverError", (error: unknown) => {
    latestServerError = error;
  });
  try {
    await client.start();
    const thread = await client.startThread({
      cwd: process.cwd(),
      ...(config.model === undefined ? {} : { model: config.model }),
      approvalPolicy: "never",
      sandbox: "readOnly",
      ephemeral: true,
      skipGitRepoCheck: true,
    });
    const completion = await client.runTurn(
      {
        threadId: thread.id,
        input: [{ type: "text", text: "Reply with exactly: OK" }],
        cwd: process.cwd(),
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
        ...(config.model === undefined ? {} : { model: config.model }),
        ...(config.effort === undefined ? {} : { effort: config.effort }),
      },
      { timeoutMs: 60_000 },
    );
    if (completion.status === "completed") {
      return {
        ok: true,
        detail: "Codex App Server completed an ephemeral read-only turn",
      };
    }
    const reason =
      completion.error ??
      (latestServerError === undefined
        ? `turn ended with status ${completion.status}`
        : safeDiagnostic(latestServerError));
    return {
      ok: false,
      detail: safeDiagnostic(reason),
      remediation:
        "For OpenAI authentication, run `codex login`. For a custom provider, set its `env_key` in ~/.codex/config.toml and expose that environment variable to this bridge process.",
    };
  } catch (error) {
    return {
      ok: false,
      detail: safeDiagnostic(error),
      remediation:
        "For OpenAI authentication, run `codex login`. For a custom provider, set its `env_key` in ~/.codex/config.toml and expose that environment variable to this bridge process.",
    };
  } finally {
    await client.close().catch(() => {});
  }
};

export async function runDoctor(
  config: BridgeConfig | undefined,
  probe: CommandProbe = probeCommand,
  options: DoctorOptions = {},
): Promise<HealthComponent[]> {
  const checks: HealthComponent[] = [];
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0");
  checks.push({
    name: "node",
    ok: nodeMajor >= 22,
    detail: `Node.js ${process.versions.node}`,
    ...(nodeMajor >= 22
      ? {}
      : { remediation: "Install Node.js 22.12 or later." }),
  });

  const lark = await probe("lark-cli", ["--version"]);
  checks.push(
    component(
      "lark-cli",
      lark,
      lark.stdout.trim() || "lark-cli is available",
      "Install and initialize @larksuite/cli.",
    ),
  );

  const codexBinary = config?.codex.binary ?? "codex";
  const codex = await probe(codexBinary, ["--version"]);
  checks.push(
    component(
      "codex",
      codex,
      codex.stdout.trim() || "Codex CLI is available",
      "Install the Codex CLI.",
    ),
  );

  if (codex.code === 0) {
    const login = await probe(codexBinary, ["login", "status"]);
    if (login.code === 0) {
      checks.push({
        name: "codex-auth-mode",
        ok: true,
        detail: "An OpenAI login session is available",
      });
    } else {
      checks.push({
        name: "codex-auth-mode",
        ok: true,
        detail:
          "No OpenAI login session detected; a custom or no-auth provider may still work",
        remediation:
          "Run `doctor --deep` to verify a real App Server turn instead of relying on login status.",
      });
    }

    if (options.deep === true) {
      const deepProbe = options.codexDeepProbe ?? probeCodexTurn;
      const result = await deepProbe(
        config?.codex ?? {
          binary: codexBinary,
          transport: "stdio",
          defaultSandbox: "workspaceWrite",
          defaultApprovalPolicy: "never",
          allowFullAccess: false,
        },
      );
      checks.push({ name: "codex-turn", ...result });
    }
  }

  if (config !== undefined && lark.code === 0) {
    for (const bot of config.bots.filter((candidate) => candidate.enabled)) {
      const profile = await probe("lark-cli", [
        "--profile",
        bot.larkProfile,
        "config",
        "show",
      ]);
      checks.push(
        component(
          `lark-profile:${bot.id}`,
          profile,
          `Profile ${bot.larkProfile} is configured`,
          `Create the named lark-cli profile ${bot.larkProfile}.`,
        ),
      );
    }
  }
  return checks;
}
