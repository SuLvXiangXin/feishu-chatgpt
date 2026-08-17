import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  installWindowsTask,
  reloadWindowsTask,
  type TaskSchedulerRunner,
} from "../../src/ops/windows-task-install.js";
import {
  quoteWindowsArgument,
  renderWindowsLauncher,
  windowsTaskAction,
  windowsTaskCreateArgs,
  type WindowsTaskDefinition,
} from "../../src/ops/windows-task.js";

const definition: WindowsTaskDefinition = {
  name: "FeishuCodexBridge",
  nodeBinary: "C:\\Program Files\\nodejs\\node.exe",
  cliPath: "C:\\Users\\me\\feishu bridge\\dist\\src\\cli\\index.js",
  workingDirectory: "C:\\Users\\me\\feishu bridge",
  configPath: "C:\\Users\\me\\feishu bridge\\config\\bridge.yaml",
  launcherPath: "C:\\Users\\me\\feishu bridge\\data\\windows\\service.ps1",
  logPath: "C:\\Users\\me\\feishu bridge\\data\\logs\\service.windows.log",
};

describe("Windows Task Scheduler support", () => {
  it("renders a literal-safe PowerShell launcher", () => {
    const launcher = renderWindowsLauncher(definition);
    expect(launcher).toContain(
      "Set-Location -LiteralPath 'C:\\Users\\me\\feishu bridge'",
    );
    expect(launcher).toContain("'service' 'run' '--config'");
    expect(launcher).toContain("service.windows.log'");
    expect(launcher).not.toContain("App Secret");
  });

  it("quotes Task Scheduler action paths with spaces", () => {
    expect(quoteWindowsArgument("C:\\Program Files\\service.ps1")).toBe(
      '"C:\\Program Files\\service.ps1"',
    );
    expect(windowsTaskAction(definition.launcherPath)).toContain(
      '-File "C:\\Users\\me\\feishu bridge\\data\\windows\\service.ps1"',
    );
    expect(windowsTaskCreateArgs(definition)).toEqual(
      expect.arrayContaining([
        "/Create",
        "/TN",
        "FeishuCodexBridge",
        "/SC",
        "ONLOGON",
        "/RL",
        "LIMITED",
        "/IT",
        "/F",
      ]),
    );
  });

  it("writes the launcher and creates then starts the task", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-windows-task-"));
    const localDefinition = {
      ...definition,
      launcherPath: join(root, "windows", "service.ps1"),
      logPath: join(root, "logs", "service.log"),
    };
    const calls: string[][] = [];
    const runner: TaskSchedulerRunner = async (args) => {
      calls.push([...args]);
      return { code: 0, stdout: "ok", stderr: "" };
    };
    await installWindowsTask(localDefinition, {
      platform: "win32",
      runner,
    });
    await expect(
      readFile(localDefinition.launcherPath, "utf8"),
    ).resolves.toContain("$ErrorActionPreference = 'Stop'");
    expect(calls[0]?.[0]).toBe("/Create");
    expect(calls[1]).toEqual(["/Run", "/TN", "FeishuCodexBridge"]);
  });

  it("ends a previous task before recreating it on reload", async () => {
    const root = await mkdtemp(join(tmpdir(), "bridge-windows-reload-"));
    const localDefinition = {
      ...definition,
      launcherPath: join(root, "service.ps1"),
      logPath: join(root, "service.log"),
    };
    const calls: string[][] = [];
    const runner: TaskSchedulerRunner = async (args) => {
      calls.push([...args]);
      return { code: 0, stdout: "ok", stderr: "" };
    };
    await reloadWindowsTask(localDefinition, {
      platform: "win32",
      runner,
    });
    expect(calls.map((args) => args[0])).toEqual(["/End", "/Create", "/Run"]);
  });
});
