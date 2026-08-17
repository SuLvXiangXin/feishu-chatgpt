# Feishu Codex Bridge

把手机飞书变成这台电脑上的 Codex 客户端：群消息通过 `lark-cli` 到达本机，桥接服务按群路由到明确的本地项目和持久化 Codex task，再将结果回复到原消息。

当前版本已经包含可运行的 TypeScript 服务、SQLite 状态、项目绑定 CLI、多个飞书 profile、Codex App Server 客户端、附件处理、审批、thread 命令、跨平台热加载、macOS launchd、Windows 任务计划和备份。本机已完成真实飞书群消息 → Codex → 飞书回复的端到端验收。

## 推荐拓扑

个人使用通常只需一个飞书机器人：为每个本地项目建一个群，把同一个机器人拉进这些群，再用 `(larkProfile, chatId)` 分别绑定项目目录。只有权限、组织或故障隔离要求不同，才需要创建多个飞书 App/profile。

```text
飞书机器人 main
├── 群 A → /Projects/project-a → 独立 Codex task
├── 群 B → /Projects/project-b → 独立 Codex task
└── 群 C → /Projects/project-c → 独立 Codex task
```

多个 App ID/App Secret 也受支持。每组凭证保存在各自的 `lark-cli` 命名 profile 中，YAML 只写 profile 名，不写 Secret。

## 快速开始

第一次部署请按操作系统选择：

- macOS：[从零连接手机飞书与本机 Codex](./docs/getting-started.md)。
- Windows 原生：[从 clone 到手机飞书可用](./docs/windows.md)，包含安装 Git/Node/Codex/lark-cli 的全部流程。

要求 Node.js 22.13 或更高版本、`lark-cli` 和 Codex CLI。完成飞书 App/profile 准备后，在本仓库执行：

```bash
npm install
npm run build
npm link
feishu-codex config init
feishu-codex profile add --id main --profile codex-main --allowed-user ou_xxx
```

Codex 不强制要求 `codex login`。使用 OpenAI 认证时执行 `codex login`；使用自定义 provider 时，可在 `~/.codex/config.toml` 的 provider 中设置 `env_key`，并让同名环境变量对桥接进程可见；无需认证的本地 provider 则两者都不设置。用下面的深度检查完成一次临时只读 turn，才能确认桥接进程真的可调用模型：

`config init` 会创建不含 Secret 的最小配置；`profile add` 只保存 profile 名和默认允许用户。完整配置示例见 [config/bridge.example.yaml](./config/bridge.example.yaml)。实际配置 `config/bridge.yaml`、所有 `*.local.yaml`、`data/`、`.env*` 和日志均不会进入 Git 或 npm 发布包。然后执行：

```bash
feishu-codex doctor --deep
feishu-codex config validate
feishu-codex service run
```

正式绑定新群时，不需要手改 YAML：

```bash
feishu-codex project discover --profile codex-main --query "Codex · project-a"
feishu-codex project add --profile codex-main --chat-id oc_xxx --path /absolute/project-a --allowed-user ou_xxx --no-require-mention --dry-run
feishu-codex project add --profile codex-main --chat-id oc_xxx --path /absolute/project-a --allowed-user ou_xxx --no-require-mention
feishu-codex config reload
```

`--no-require-mention` 允许群内普通消息直接触发；若希望必须 `@` 机器人，删除这个参数。处理中原消息会出现敲键盘表情，完成后表情被移除，机器人直接回复结果。

## 飞书中的命令

- `/help`：显示命令。
- `/status`：项目、权限、队列和当前 task。
- `/new [name]`：创建新 task。
- `/threads`：列出当前项目的历史 task。
- `/resume <序号|task-id>`：恢复当前项目的 task。
- `/rename <name>`：重命名。
- `/archive`：归档当前 task。
- `/stop`：中断运行中的 turn。
- `/steer <纠正指令>`：立即修正当前 turn，不进入项目队列。
- `/readonly` / `/workspace`：切换后续 turn 的权限。
- `/approve <id>` / `/deny <id>`：处理限时审批。
- `/app`：显示在桌面 App 中定位当前 task 的说明。

## 与 ChatGPT/Codex App 的关系

桥接服务使用本机 `codex app-server` 创建 source kind 为 `appServer` 的 task，并保存准确的 task ID。它不是把飞书消息同步到一个云端 ChatGPT 会话，也不能保证每个桌面 App 版本都会自动把 App Server task 显示在侧边栏。

当桌面 App 与桥接服务使用同一台电脑、同一 Codex 数据目录和兼容的认证/provider 配置时，当前版本可以通过 App Server 继续读取这些 task。本机实测桥接创建的 task 会显示在 Codex 桌面 App 中；该 UI 行为仍可能随 App 版本和来源过滤方式变化。无论 UI 是否显示，飞书中的 `/threads`、`/resume` 和本地 SQLite 映射都不会靠“最近对话”猜 task。

## 文档

- [详细实现计划](./IMPLEMENTATION_PLAN.md)
- [从零连接与首条消息](./docs/getting-started.md)
- [Windows 从 clone 到后台运行](./docs/windows.md)
- [系统架构](./docs/architecture.md)
- [配置说明](./docs/configuration.md)
- [凭证、配置与发布安全](./docs/security.md)
- [安装与运维](./docs/operations.md)
- [兼容性与验收记录](./docs/compatibility.md)
- [通过 ChatGPT/Codex 绑定新项目](./docs/project-binding.md)
- [五个阶段的实现与验收标准](./docs/phases/01-foundation.md)

仓库根目录的 [AGENTS.md](./AGENTS.md) 会让本仓库中的 Codex 在收到群绑定请求时使用 `$bind-feishu-project`，因此你可以直接说“把刚创建的某群绑定到某个本地目录”。它会先发现群和 dry-run，再通过项目 CLI 原子写入配置，不会要求你把 App Secret 发到对话中。
