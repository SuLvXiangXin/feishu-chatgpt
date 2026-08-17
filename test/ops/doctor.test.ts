import { describe, expect, it } from "vitest";

import { runDoctor, type CommandProbe } from "../../src/ops/doctor.js";
import type { BridgeConfig } from "../../src/types.js";

const config: BridgeConfig = {
  version: 1,
  service: {
    dataDir: "./data",
    logLevel: "info",
    maxGlobalConcurrency: 1,
    defaultTurnTimeoutSeconds: 30,
  },
  codex: {
    binary: "codex",
    transport: "stdio",
    defaultSandbox: "workspaceWrite",
    defaultApprovalPolicy: "never",
    allowFullAccess: false,
  },
  bots: [
    {
      id: "main",
      larkProfile: "codex-main",
      enabled: true,
      defaultAllowedUsers: ["ou_owner"],
      routes: [],
    },
  ],
};

describe("runDoctor", () => {
  it("treats login status as an auth mode hint and checks profiles", async () => {
    const calls: string[][] = [];
    const probe: CommandProbe = async (command, args) => {
      calls.push([command, ...args]);
      return { code: 0, stdout: "ok", stderr: "" };
    };
    const result = await runDoctor(config, probe);
    expect(result.every((item) => item.ok)).toBe(true);
    expect(calls).toContainEqual(["codex", "login", "status"]);
    expect(calls).toContainEqual([
      "lark-cli",
      "--profile",
      "codex-main",
      "config",
      "show",
    ]);
    expect(JSON.stringify(result)).not.toMatch(/secret/i);
  });

  it("does not reject a custom provider solely because Codex is not logged in", async () => {
    const probe: CommandProbe = async (_command, args) =>
      args[0] === "login"
        ? { code: 1, stdout: "", stderr: "Not logged in" }
        : { code: 0, stdout: "ok", stderr: "" };
    const result = await runDoctor(config, probe);
    expect(result.every((item) => item.ok)).toBe(true);
    expect(
      result.find((item) => item.name === "codex-auth-mode")?.detail,
    ).toMatch(/custom or no-auth provider/);
  });

  it("uses a real turn probe in deep mode", async () => {
    const probe: CommandProbe = async () => ({
      code: 0,
      stdout: "ok",
      stderr: "",
    });
    const result = await runDoctor(config, probe, {
      deep: true,
      codexDeepProbe: async () => ({
        ok: false,
        detail: "Missing API key",
        remediation: "Configure provider authentication.",
      }),
    });
    expect(result.find((item) => item.name === "codex-turn")).toEqual({
      name: "codex-turn",
      ok: false,
      detail: "Missing API key",
      remediation: "Configure provider authentication.",
    });
  });
});
