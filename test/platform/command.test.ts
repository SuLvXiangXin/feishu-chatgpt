import { describe, expect, it } from "vitest";

import {
  npmShimTarget,
  resolveSpawnCommand,
} from "../../src/platform/command.js";

describe("cross-platform command resolution", () => {
  it("leaves commands unchanged outside Windows", () => {
    expect(
      resolveSpawnCommand("codex", ["app-server"], { platform: "darwin" }),
    ).toEqual({ command: "codex", args: ["app-server"] });
  });

  it("extracts the JavaScript target from a standard npm cmd shim", () => {
    const shim = "C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd";
    const contents =
      'endLocal & "%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*';
    expect(npmShimTarget(shim, contents)).toBe(
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
    );
  });

  it("runs Windows npm shims through Node without enabling a shell", () => {
    const shim = "C:\\Users\\me\\AppData\\Roaming\\npm\\lark-cli.cmd";
    const target =
      "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@larksuite\\cli\\scripts\\run.js";
    expect(
      resolveSpawnCommand("lark-cli", ["--version"], {
        platform: "win32",
        nodeBinary: "C:\\Program Files\\nodejs\\node.exe",
        findOnPath: () => [shim],
        readText: () =>
          '@ECHO off\n"%_prog%" "%dp0%\\node_modules\\@larksuite\\cli\\scripts\\run.js" %*',
        exists: (path) => path === target,
      }),
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [target, "--version"],
    });
  });

  it("prefers native Windows executables when available", () => {
    expect(
      resolveSpawnCommand("lark-cli", ["--version"], {
        platform: "win32",
        findOnPath: () => [
          "C:\\tools\\lark-cli.cmd",
          "C:\\tools\\lark-cli.exe",
        ],
      }),
    ).toEqual({
      command: "C:\\tools\\lark-cli.exe",
      args: ["--version"],
    });
  });
});
