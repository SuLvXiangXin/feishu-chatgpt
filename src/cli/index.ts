#!/usr/bin/env node

import { mkdir, open, readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Command, Option } from "commander";

import {
  loadBridgeConfig,
  ProfileConfigService,
  ProjectConfigService,
} from "../config/index.js";
import { BridgeError, errorMessage } from "../errors.js";
import { FeishuCliClient } from "../feishu/index.js";
import { createBridgeBackup, restoreBridgeBackup } from "../ops/backup.js";
import { runDoctor } from "../ops/doctor.js";
import {
  installLaunchAgent,
  reloadLaunchAgent,
  stopLaunchAgent,
} from "../ops/launchd-install.js";
import { defaultLaunchAgentPath, renderLaunchdPlist } from "../ops/launchd.js";
import { probeCommand } from "../ops/doctor.js";
import {
  installWindowsTask,
  queryWindowsTask,
  reloadWindowsTask,
  stopWindowsTask,
  uninstallWindowsTask,
} from "../ops/windows-task-install.js";
import {
  renderWindowsLauncher,
  type WindowsTaskDefinition,
} from "../ops/windows-task.js";
import {
  BridgeRuntime,
  claimPidFile,
  ensureReloadRequestFile,
  RELOAD_REQUEST_FILENAME,
  readPidStatus,
  releasePidFile,
  requestServiceReload,
  signalService,
  watchServiceReload,
} from "../runtime/index.js";
import { StateStore } from "../state/index.js";
import type { HealthComponent } from "../types.js";

interface GlobalOptions {
  config: string;
  json?: boolean;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function globals(program: Command): GlobalOptions {
  const options = program.opts<GlobalOptions>();
  return {
    config: resolve(options.config),
    ...(options.json === undefined ? {} : { json: options.json }),
  };
}

function print(program: Command, value: unknown, human: string): void {
  if (globals(program).json === true) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  } else {
    process.stdout.write(`${human}\n`);
  }
}

export function createProgram(): Command {
  const program = new Command();
  program
    .name("feishu-codex")
    .description("Bridge Feishu bot groups to local Codex project threads")
    .version("0.1.0")
    .option(
      "-c, --config <path>",
      "bridge configuration file",
      "config/bridge.yaml",
    )
    .option("--json", "emit machine-readable JSON");

  const config = program.command("config").description("Manage configuration");
  config.command("validate").action(async () => {
    const loaded = await loadBridgeConfig(globals(program).config);
    print(
      program,
      {
        ok: true,
        configPath: loaded.sourcePath,
        configHash: loaded.configHash,
        routes: loaded.resolvedRoutes.length,
        warnings: loaded.warnings,
      },
      [
        `配置有效：${loaded.sourcePath ?? globals(program).config}`,
        `路由：${String(loaded.resolvedRoutes.length)}`,
        ...loaded.warnings.map((warning) => `警告：${warning}`),
      ].join("\n"),
    );
  });
  config
    .command("init")
    .option("-o, --output <path>", "output path")
    .action(async (options: { output?: string }) => {
      const output = resolve(options.output ?? globals(program).config);
      await mkdir(dirname(output), { recursive: true, mode: 0o700 });
      const handle = await open(output, "wx", 0o600);
      try {
        await handle.writeFile("version: 1\nbots: []\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      print(program, { ok: true, output }, `已创建配置模板：${output}`);
    });
  config.command("reload").action(async () => {
    const loaded = await loadBridgeConfig(globals(program).config);
    const pidPath = resolve(loaded.config.service.dataDir, "service.pid");
    const status = await readPidStatus(pidPath);
    if (!status.running || status.pid === undefined) {
      throw new BridgeError(
        "SERVICE_NOT_RUNNING",
        "Bridge service is not running",
      );
    }
    await requestServiceReload(
      resolve(loaded.config.service.dataDir, RELOAD_REQUEST_FILENAME),
    );
    print(
      program,
      { ok: true, pid: status.pid },
      `已请求服务 ${String(status.pid)} 重新加载配置。`,
    );
  });

  const profile = program.command("profile").description("Check bot profiles");
  profile
    .command("check")
    .requiredOption("--profile <name>", "lark-cli profile name")
    .action(async (options: { profile: string }) => {
      const result = await probeCommand("lark-cli", [
        "--profile",
        options.profile,
        "config",
        "show",
      ]);
      if (result.code !== 0) {
        throw new BridgeError(
          "FEISHU_PROFILE_CHECK_FAILED",
          `Profile ${options.profile} is unavailable (lark-cli exited ${String(result.code)})`,
        );
      }
      print(
        program,
        { ok: true, profile: options.profile },
        `Profile 可用：${options.profile}`,
      );
    });
  profile.command("list").action(async () => {
    const bots = await new ProfileConfigService(globals(program).config).list();
    print(
      program,
      { ok: true, bots },
      bots.length === 0
        ? "当前没有 bot/profile 配置。"
        : bots
            .map(
              (bot) =>
                `${bot.enabled ? "启用" : "停用"} ${bot.id} → ${bot.larkProfile}（${String(bot.routes.length)} 个路由）`,
            )
            .join("\n"),
    );
  });
  profile
    .command("add")
    .requiredOption("--id <id>", "stable repository bot ID")
    .requiredOption("--profile <name>", "existing lark-cli profile name")
    .option(
      "--allowed-user <open-id>",
      "default authorized Feishu open_id; repeat for multiple users",
      collect,
      [],
    )
    .option("--dry-run", "validate without writing")
    .action(
      async (options: {
        id: string;
        profile: string;
        allowedUser: string[];
        dryRun?: boolean;
      }) => {
        const check = await probeCommand("lark-cli", [
          "--profile",
          options.profile,
          "config",
          "show",
        ]);
        if (check.code !== 0) {
          throw new BridgeError(
            "FEISHU_PROFILE_CHECK_FAILED",
            `Profile ${options.profile} is unavailable (lark-cli exited ${String(check.code)})`,
          );
        }
        const result = await new ProfileConfigService(
          globals(program).config,
        ).add(
          {
            id: options.id,
            larkProfile: options.profile,
            ...(options.allowedUser.length === 0
              ? {}
              : { defaultAllowedUsers: options.allowedUser }),
          },
          options.dryRun === true,
        );
        print(
          program,
          { ok: true, dryRun: options.dryRun === true, ...result },
          `${options.dryRun === true ? "Dry-run 通过" : "Profile 配置已写入"}：${options.id} → ${options.profile}`,
        );
      },
    );
  profile
    .command("disable")
    .requiredOption("--id <id>", "repository bot ID")
    .option("--dry-run", "validate without writing")
    .action(async (options: { id: string; dryRun?: boolean }) => {
      const result = await new ProfileConfigService(
        globals(program).config,
      ).disable(options.id, options.dryRun === true);
      print(
        program,
        { ok: true, dryRun: options.dryRun === true, ...result },
        `${options.dryRun === true ? "Dry-run" : "已停用"}：${options.id}`,
      );
    });

  const project = program
    .command("project")
    .description("Manage project routes");
  project
    .command("discover")
    .requiredOption("--profile <name>", "lark-cli profile name")
    .option("--query <name>", "group name query")
    .option("--chat-id <id>", "exact Feishu chat ID")
    .action(
      async (options: { profile: string; query?: string; chatId?: string }) => {
        const client = new FeishuCliClient({ profile: options.profile });
        const chats =
          options.chatId === undefined
            ? options.query === undefined
              ? await client.listChats({ pageAll: true })
              : await client.searchChats({ query: options.query })
            : [await client.getChat(options.chatId)];
        const human =
          chats.length === 0
            ? "没有找到机器人可访问的群。"
            : chats
                .map(
                  (chat, index) =>
                    `${String(index + 1)}. ${chat.name ?? "未命名群"} — ${chat.chatId}`,
                )
                .join("\n");
        print(program, { ok: true, profile: options.profile, chats }, human);
      },
    );
  project.command("list").action(async () => {
    const service = new ProjectConfigService(globals(program).config);
    const result = await service.list();
    const human =
      result.projects.length === 0
        ? "当前没有项目绑定。"
        : result.projects
            .map(
              (route) =>
                `${route.enabled ? "启用" : "停用"} ${route.larkProfile}/${route.chatId} → ${route.realProjectPath} (${route.name})`,
            )
            .join("\n");
    print(program, { ok: true, ...result }, human);
  });
  project
    .command("add")
    .requiredOption("--profile <name>", "lark-cli profile name")
    .requiredOption("--chat-id <id>", "Feishu group chat ID")
    .requiredOption("--path <path>", "absolute local project path")
    .option("--name <name>", "binding display name")
    .option(
      "--allowed-user <open-id>",
      "authorized Feishu open_id; repeat for multiple users",
      collect,
      [],
    )
    .addOption(
      new Option("--sandbox <mode>").choices(["readOnly", "workspaceWrite"]),
    )
    .addOption(
      new Option("--approval-policy <policy>").choices([
        "never",
        "onRequest",
        "unlessTrusted",
      ]),
    )
    .option("--turn-timeout <seconds>", "turn timeout", Number)
    .option("--no-require-mention", "allow group messages without @mention")
    .option("--skip-git-repo-check", "allow a non-Git project")
    .option("--confirm-rebind", "confirm replacing an existing route")
    .option("--dry-run", "validate and preview without writing")
    .action(
      async (options: {
        profile: string;
        chatId: string;
        path: string;
        name?: string;
        allowedUser: string[];
        sandbox?: "readOnly" | "workspaceWrite";
        approvalPolicy?: "never" | "onRequest" | "unlessTrusted";
        turnTimeout?: number;
        requireMention: boolean;
        skipGitRepoCheck?: boolean;
        confirmRebind?: boolean;
        dryRun?: boolean;
      }) => {
        const chat = await new FeishuCliClient({
          profile: options.profile,
        }).getChat(options.chatId);
        const service = new ProjectConfigService(globals(program).config);
        const result = await service.add(
          {
            profile: options.profile,
            chatId: options.chatId,
            projectPath: resolve(options.path),
            name: options.name ?? chat.name ?? basename(resolve(options.path)),
            ...(options.allowedUser.length === 0
              ? {}
              : { allowedUsers: options.allowedUser }),
            ...(options.sandbox === undefined
              ? {}
              : { sandbox: options.sandbox }),
            ...(options.approvalPolicy === undefined
              ? {}
              : { approvalPolicy: options.approvalPolicy }),
            ...(options.turnTimeout === undefined
              ? {}
              : { turnTimeoutSeconds: options.turnTimeout }),
            requireMention: options.requireMention,
            skipGitRepoCheck: options.skipGitRepoCheck === true,
            confirmRebind: options.confirmRebind === true,
          },
          options.dryRun === true,
        );
        print(
          program,
          {
            ok: true,
            dryRun: options.dryRun === true,
            chat: { chatId: chat.chatId, name: chat.name },
            ...result,
          },
          [
            options.dryRun === true ? "Dry-run 通过。" : "项目绑定已写入。",
            `群：${chat.name ?? "未命名群"} (${chat.chatId})`,
            `操作：${result.change.operation}`,
            `路由：${result.change.routeKey}`,
            `项目：${result.change.after?.projectPath ?? options.path}`,
            ...result.warnings.map((warning) => `警告：${warning}`),
          ].join("\n"),
        );
      },
    );
  project
    .command("disable")
    .requiredOption("--profile <name>", "lark-cli profile name")
    .requiredOption("--chat-id <id>", "Feishu chat ID")
    .option("--dry-run", "preview without writing")
    .action(
      async (options: {
        profile: string;
        chatId: string;
        dryRun?: boolean;
      }) => {
        const result = await new ProjectConfigService(
          globals(program).config,
        ).disable(options.profile, options.chatId, options.dryRun === true);
        print(
          program,
          { ok: true, dryRun: options.dryRun === true, ...result },
          options.dryRun === true
            ? `Dry-run：将停用 ${result.change.routeKey}`
            : `已停用：${result.change.routeKey}`,
        );
      },
    );

  program
    .command("doctor")
    .description("Check local prerequisites")
    .option(
      "--deep",
      "perform one ephemeral read-only Codex turn (may contact the configured provider)",
    )
    .action(async (options: { deep?: boolean }) => {
      let loaded;
      try {
        loaded = await loadBridgeConfig(globals(program).config);
      } catch {
        loaded = undefined;
      }
      const checks = await runDoctor(loaded?.config, undefined, {
        deep: options.deep === true,
      });
      const ok = checks.every((check) => check.ok);
      print(program, { ok, checks }, checks.map(renderHealth).join("\n"));
      if (!ok) process.exitCode = 1;
    });

  const service = program
    .command("service")
    .description("Run and inspect service");
  const runService = async (): Promise<void> => {
    const configPath = globals(program).config;
    const loaded = await loadBridgeConfig(configPath);
    await mkdir(loaded.config.service.dataDir, {
      recursive: true,
      mode: 0o700,
    });
    const pidPath = resolve(loaded.config.service.dataDir, "service.pid");
    await claimPidFile(pidPath);
    const reloadRequestPath = resolve(
      loaded.config.service.dataDir,
      RELOAD_REQUEST_FILENAME,
    );
    await ensureReloadRequestFile(reloadRequestPath);
    const runtime = new BridgeRuntime(configPath);
    let finishing = false;
    let finish!: () => void;
    const stopped = new Promise<void>((resolveStopped) => {
      finish = resolveStopped;
    });
    const stop = (): void => {
      if (finishing) return;
      finishing = true;
      void runtime
        .stop()
        .catch((error: unknown) => {
          process.stderr.write(`服务停止失败：${errorMessage(error)}\n`);
        })
        .finally(finish);
    };
    const reload = (): void => {
      void runtime.reload().catch((error: unknown) => {
        process.stderr.write(`配置 reload 失败：${errorMessage(error)}\n`);
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.on("SIGHUP", reload);
    let stopReloadWatcher = (): void => undefined;
    try {
      await runtime.start();
      stopReloadWatcher = watchServiceReload(reloadRequestPath, reload, {
        onError(error) {
          process.stderr.write(`配置 reload 失败：${errorMessage(error)}\n`);
        },
      });
      await stopped;
    } finally {
      stopReloadWatcher();
      process.removeListener("SIGHUP", reload);
      await runtime.stop().catch(() => {});
      await releasePidFile(pidPath);
    }
  };
  service
    .command("run")
    .description("run in the foreground")
    .action(runService);
  service
    .command("start")
    .description("run in the foreground")
    .action(runService);
  service.command("status").action(async () => {
    const loaded = await loadBridgeConfig(globals(program).config);
    const pidStatus = await readPidStatus(
      resolve(loaded.config.service.dataDir, "service.pid"),
    );
    let runtimeStatus: unknown;
    try {
      runtimeStatus = JSON.parse(
        await readFile(
          resolve(loaded.config.service.dataDir, "runtime-status.json"),
          "utf8",
        ),
      ) as unknown;
    } catch {
      runtimeStatus = undefined;
    }
    print(
      program,
      { ok: pidStatus.running, process: pidStatus, runtime: runtimeStatus },
      pidStatus.running
        ? `服务正在运行（PID ${String(pidStatus.pid)}）。`
        : "服务未运行。",
    );
    if (!pidStatus.running) process.exitCode = 1;
  });
  service.command("stop").action(async () => {
    const loaded = await loadBridgeConfig(globals(program).config);
    const pid = await signalService(
      resolve(loaded.config.service.dataDir, "service.pid"),
      "SIGTERM",
    );
    print(program, { ok: true, pid }, `已请求服务 ${String(pid)} 停止。`);
  });

  const backup = program
    .command("backup")
    .description("Back up config and state");
  backup
    .command("create")
    .option("--destination <path>", "backup root directory")
    .action(async (options: { destination?: string }) => {
      const loaded = await loadBridgeConfig(globals(program).config);
      const destination = resolve(
        options.destination ??
          resolve(loaded.config.service.dataDir, "backups"),
      );
      const statePath = resolve(loaded.config.service.dataDir, "bridge.sqlite");
      const state = await StateStore.open(statePath);
      try {
        const created = await createBridgeBackup(
          destination,
          globals(program).config,
          state,
        );
        print(
          program,
          { ok: true, directory: created.directory },
          `备份已创建：${created.directory}`,
        );
      } finally {
        state.close();
      }
    });
  backup
    .command("restore")
    .requiredOption("--manifest <path>", "backup manifest.json path")
    .option("--confirm", "confirm replacing current config and SQLite state")
    .action(async (options: { manifest: string; confirm?: boolean }) => {
      if (options.confirm !== true) {
        throw new BridgeError(
          "BACKUP_RESTORE_CONFIRMATION_REQUIRED",
          "Restore replaces current config and state; repeat with --confirm",
        );
      }
      const loaded = await loadBridgeConfig(globals(program).config);
      const pid = await readPidStatus(
        resolve(loaded.config.service.dataDir, "service.pid"),
      );
      if (pid.running) {
        throw new BridgeError(
          "BACKUP_RESTORE_SERVICE_RUNNING",
          "Stop the bridge service before restoring a backup",
        );
      }
      const state = await StateStore.open(
        resolve(loaded.config.service.dataDir, "bridge.sqlite"),
      );
      try {
        const safety = await createBridgeBackup(
          resolve(loaded.config.service.dataDir, "backups"),
          globals(program).config,
          state,
        );
        await restoreBridgeBackup(
          resolve(options.manifest),
          globals(program).config,
          state,
        );
        print(
          program,
          { ok: true, safetyBackup: safety.directory },
          `恢复完成。恢复前安全备份：${safety.directory}`,
        );
      } finally {
        state.close();
      }
    });

  const launchd = program
    .command("launchd")
    .description("Manage macOS background service");
  function requireMacOS(): void {
    if (process.platform !== "darwin") {
      throw new BridgeError(
        "LAUNCHD_UNSUPPORTED_PLATFORM",
        "launchd commands are only available on macOS; use windows-task on Windows",
      );
    }
  }
  function launchOptions(options: {
    label?: string;
    plist?: string;
    logs?: string;
  }) {
    const label = options.label ?? "com.local.feishu-codex-bridge";
    const plistPath = resolve(options.plist ?? defaultLaunchAgentPath(label));
    const cliPath = resolve(process.cwd(), "dist/src/cli/index.js");
    return {
      label,
      plistPath,
      cliPath,
      logs: resolve(options.logs ?? "data/logs"),
    };
  }
  function addLaunchOptions(command: Command): Command {
    return command
      .option("--label <label>", "launchd service label")
      .option("--plist <path>", "LaunchAgent plist path")
      .option("--logs <path>", "service log directory");
  }
  addLaunchOptions(launchd.command("render")).action(
    (options: { label?: string; plist?: string; logs?: string }) => {
      requireMacOS();
      const selected = launchOptions(options);
      const plist = renderLaunchdPlist({
        label: selected.label,
        nodeBinary: process.execPath,
        cliPath: selected.cliPath,
        workingDirectory: process.cwd(),
        configPath: globals(program).config,
        logDirectory: selected.logs,
        environmentPath:
          process.env.PATH ??
          "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      });
      if (globals(program).json === true)
        print(program, { ok: true, plist }, "");
      else process.stdout.write(plist);
    },
  );
  addLaunchOptions(launchd.command("install")).action(
    async (options: { label?: string; plist?: string; logs?: string }) => {
      requireMacOS();
      const selected = launchOptions(options);
      await mkdir(selected.logs, { recursive: true, mode: 0o700 });
      const plist = renderLaunchdPlist({
        label: selected.label,
        nodeBinary: process.execPath,
        cliPath: selected.cliPath,
        workingDirectory: process.cwd(),
        configPath: globals(program).config,
        logDirectory: selected.logs,
        environmentPath:
          process.env.PATH ??
          "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      });
      await installLaunchAgent(selected.plistPath, plist);
      print(
        program,
        { ok: true, plistPath: selected.plistPath },
        `LaunchAgent 已安装：${selected.plistPath}`,
      );
    },
  );
  addLaunchOptions(launchd.command("reload")).action(
    async (options: { label?: string; plist?: string; logs?: string }) => {
      requireMacOS();
      const selected = launchOptions(options);
      const plist = renderLaunchdPlist({
        label: selected.label,
        nodeBinary: process.execPath,
        cliPath: selected.cliPath,
        workingDirectory: process.cwd(),
        configPath: globals(program).config,
        logDirectory: selected.logs,
        environmentPath:
          process.env.PATH ??
          "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      });
      await reloadLaunchAgent(selected.plistPath, plist);
      print(program, { ok: true }, "LaunchAgent 已重新加载。\n");
    },
  );
  addLaunchOptions(launchd.command("stop")).action(
    async (options: { label?: string; plist?: string; logs?: string }) => {
      requireMacOS();
      const selected = launchOptions(options);
      await stopLaunchAgent(selected.plistPath);
      print(program, { ok: true }, "LaunchAgent 已停止。\n");
    },
  );

  const windowsTask = program
    .command("windows-task")
    .description("Manage a Windows Task Scheduler background service");
  function addWindowsTaskOptions(command: Command): Command {
    return command
      .option("--name <name>", "scheduled task name", "FeishuCodexBridge")
      .option("--script <path>", "generated PowerShell launcher path")
      .option("--log <path>", "combined service log path");
  }
  async function windowsTaskDefinition(options: {
    name: string;
    script?: string;
    log?: string;
  }): Promise<WindowsTaskDefinition> {
    const loaded = await loadBridgeConfig(globals(program).config);
    return {
      name: options.name,
      nodeBinary: process.execPath,
      cliPath: resolve(process.cwd(), "dist/src/cli/index.js"),
      workingDirectory: process.cwd(),
      configPath: globals(program).config,
      launcherPath: resolve(
        options.script ??
          resolve(
            loaded.config.service.dataDir,
            "windows",
            "feishu-codex-service.ps1",
          ),
      ),
      logPath: resolve(
        options.log ??
          resolve(loaded.config.service.dataDir, "logs", "service.windows.log"),
      ),
    };
  }
  addWindowsTaskOptions(windowsTask.command("render")).action(
    async (options: { name: string; script?: string; log?: string }) => {
      if (process.platform !== "win32") {
        throw new BridgeError(
          "WINDOWS_TASK_UNSUPPORTED_PLATFORM",
          "windows-task commands are only available on Windows; use launchd on macOS",
        );
      }
      const definition = await windowsTaskDefinition(options);
      const launcher = renderWindowsLauncher(definition);
      if (globals(program).json === true) {
        print(program, { ok: true, definition, launcher }, "");
      } else {
        process.stdout.write(launcher);
      }
    },
  );
  addWindowsTaskOptions(windowsTask.command("install")).action(
    async (options: { name: string; script?: string; log?: string }) => {
      const definition = await windowsTaskDefinition(options);
      await installWindowsTask(definition);
      print(
        program,
        { ok: true, name: definition.name, launcher: definition.launcherPath },
        `Windows 后台任务已安装并启动：${definition.name}`,
      );
    },
  );
  addWindowsTaskOptions(windowsTask.command("reload")).action(
    async (options: { name: string; script?: string; log?: string }) => {
      const definition = await windowsTaskDefinition(options);
      await reloadWindowsTask(definition);
      print(
        program,
        { ok: true, name: definition.name },
        `Windows 后台任务已重新加载：${definition.name}`,
      );
    },
  );
  windowsTask
    .command("status")
    .option("--name <name>", "scheduled task name", "FeishuCodexBridge")
    .action(async (options: { name: string }) => {
      const status = await queryWindowsTask(options.name);
      print(program, { ok: true, name: options.name, status }, status.trim());
    });
  windowsTask
    .command("stop")
    .option("--name <name>", "scheduled task name", "FeishuCodexBridge")
    .action(async (options: { name: string }) => {
      await stopWindowsTask(options.name);
      print(
        program,
        { ok: true, name: options.name },
        `Windows 后台任务已停止：${options.name}`,
      );
    });
  windowsTask
    .command("uninstall")
    .option("--name <name>", "scheduled task name", "FeishuCodexBridge")
    .action(async (options: { name: string }) => {
      await uninstallWindowsTask(options.name);
      print(
        program,
        { ok: true, name: options.name },
        `Windows 后台任务已删除：${options.name}`,
      );
    });

  return program;
}

function renderHealth(check: HealthComponent): string {
  return `${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}${
    check.remediation === undefined ? "" : `\n  ${check.remediation}`
  }`;
}

export async function main(argv = process.argv): Promise<void> {
  const program = createProgram();
  try {
    await program.parseAsync(argv);
  } catch (error) {
    const code = error instanceof BridgeError ? error.code : "UNEXPECTED";
    if (program.opts<GlobalOptions>().json === true) {
      process.stderr.write(
        `${JSON.stringify({ ok: false, error: { code, message: errorMessage(error) } })}\n`,
      );
    } else {
      process.stderr.write(`失败（${code}）：${errorMessage(error)}\n`);
    }
    process.exitCode = 1;
  }
}

const isEntryPoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntryPoint) await main();
