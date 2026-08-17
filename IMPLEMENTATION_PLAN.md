# Feishu Codex Bridge 详细实现计划

> 截至 2026-08-17：五个阶段的本地实现与自动化验证已完成。需要真实账号、飞书测试群或机器生命周期的项目保留为部署验收，详见 `docs/compatibility.md`。

## 1. 目标

在一台常在线的本地电脑上运行桥接服务，使用户可以在手机飞书中与 Codex 对话，并让 Codex 在预先绑定的本地项目目录中读取文件、修改代码、运行测试和续接历史会话。

首选使用方式：

1. 创建一个飞书机器人。
2. 为每个本地项目创建一个独立飞书群。
3. 将同一个机器人加入这些群。
4. 通过 `chat_id` 将每个群绑定到一个本地项目目录。
5. 群内消息进入该项目的独立 Codex thread。

## 2. 范围

### 首次正式版本必须具备

- 飞书群消息实时接收与原消息回复。
- 一个机器人服务多个项目群。
- 多个飞书 App/profile 的配置能力。
- 群、项目目录、允许用户和权限策略的显式映射。
- 持久化 Codex thread，服务重启后可以续接。
- 每个项目串行执行，避免同一工作区并发修改。
- 消息去重、超时、失败回复和结构化日志。
- `/new`、`/status`、`/stop`、`/threads`、`/resume` 等控制命令。
- 通过当前仓库里的 ChatGPT/Codex 对话安全添加项目绑定。
- macOS launchd 与 Windows 任务计划后台运行、优雅退出和故障恢复。

### 后续增强

- 图片和文件输入。
- 流式状态卡片。
- 在飞书中处理 Codex 审批。
- 多人群聊的角色权限。
- 多机器人、多租户和多运行实例。
- 可观测性、备份、升级和迁移工具。

### 明确不做

- 将 Codex App Server 暴露到公网。
- 直接把 App Secret 写入 YAML、Git 或日志。
- 默认给予 Codex 整台电脑的完全访问权限。
- 将任意群消息当作未经限制的 shell 命令。
- 首版追求完整复刻 ChatGPT App 的所有视觉交互。

## 3. 核心技术决策

| 决策       | 选择                                     | 理由                                        |
| ---------- | ---------------------------------------- | ------------------------------------------- |
| 手机入口   | 飞书机器人群聊                           | 项目边界清楚，移动端成熟                    |
| 飞书接入   | `lark-cli event consume`                 | 无需自建公网 Webhook，事件为 NDJSON         |
| Codex 接入 | `codex app-server` stdio                 | 适合富客户端，支持 thread、事件、中断和审批 |
| 传输       | 本地子进程 stdio                         | 不开放网络监听端口                          |
| 服务语言   | TypeScript/Node.js                       | 适合管理多个长生命周期子进程和事件流        |
| 配置       | YAML + JSON Schema/运行时校验            | 对人友好且可严格验证                        |
| 状态       | SQLite                                   | 支持去重、锁、thread 映射和迁移             |
| 后台运行   | macOS `launchd` / Windows Task Scheduler | 登录后自启、崩溃重启、日志可控              |
| 默认拓扑   | 一机器人、多项目群                       | 运维成本最低                                |
| 密钥       | `lark-cli` 命名 profile                  | 仓库只引用 profile 名称                     |

如果 App Server 在阶段 1 的兼容性验证中无法满足桌面 App thread 可见性或稳定性要求，则保留 Codex SDK 作为降级实现。降级时必须记录非交互式 thread 的恢复方式和 App UI 限制。

## 4. 阶段路线图

### 阶段 1：基础与协议验证

建立项目骨架，验证飞书事件、App Server thread 持久化、桌面 App 可见性、服务重启恢复和安全边界。

交付物：可重复的兼容性测试、技术栈、配置校验器、数据库迁移、最小协议客户端。

详见 [阶段 1](./docs/phases/01-foundation.md)。

### 阶段 2：单群单项目 MVP

打通一个飞书群到一个本地项目的完整文字链路。支持接收、去重、Codex 执行、回复、超时和基本控制命令。

交付物：可在手机飞书中连续多轮使用的最小服务。

详见 [阶段 2](./docs/phases/02-single-project-mvp.md)。

### 阶段 3：单机器人多项目与对话式绑定

实现 `chat_id → projectPath` 路由、项目级队列、配置热加载，以及由 ChatGPT/Codex 执行的安全项目绑定工作流。

交付物：一个机器人服务多个项目群；用户可以说“把刚拉好的某群绑定到某目录”，由代理完成发现、预览、写入和校验。

详见 [阶段 3](./docs/phases/03-multi-project-routing.md)。

### 阶段 4：完整聊天体验

增加 thread 管理、增量状态、图片/文件、停止任务和审批交互。

交付物：接近移动 Codex 客户端的日常体验。

详见 [阶段 4](./docs/phases/04-rich-chat.md)。

### 阶段 5：多机器人和生产运维

支持多个 `lark-cli` profile、macOS/Windows 后台生命周期、可观测性、备份、升级、故障隔离和发布流程。

交付物：适合长期运行和多团队使用的正式版本。

详见 [阶段 5](./docs/phases/05-production.md)。

## 5. 依赖关系

```mermaid
flowchart TD
    P1["阶段 1：基础验证"] --> P2["阶段 2：单项目 MVP"]
    P2 --> P3["阶段 3：多项目路由"]
    P3 --> P4["阶段 4：完整聊天体验"]
    P3 --> P5["阶段 5：多机器人与运维"]
    P4 --> P5
```

阶段 1 的 thread 可见性验证是硬门槛。阶段 3 的原子配置更新和路由隔离是进入多人或多机器人的硬门槛。

## 6. 目标目录结构

```text
.
├── AGENTS.md
├── README.md
├── IMPLEMENTATION_PLAN.md
├── package.json
├── config/
│   ├── bridge.example.yaml
│   └── schema.json
├── data/                       # 运行时生成，Git 忽略
├── docs/
│   ├── architecture.md
│   ├── configuration.md
│   ├── project-binding.md
│   └── phases/
├── src/
│   ├── cli/
│   ├── config/
│   ├── codex/
│   ├── feishu/
│   ├── routing/
│   ├── state/
│   └── service/
├── test/
│   ├── contract/
│   ├── integration/
│   └── unit/
└── .agents/skills/bind-feishu-project/
```

## 7. 跨阶段质量要求

### 安全

- 配置文件不得出现 `appSecret`、access token、OpenAI API key。
- 默认拒绝未绑定群和非白名单用户。
- 项目路径必须是规范化的绝对路径，并与允许根目录策略一致。
- 禁止将项目路径配置为用户主目录、文件系统根目录或其他过宽路径。
- App Server 使用 stdio，不监听公网地址。
- Codex 默认采用 `workspaceWrite` 或更严格权限；full access 必须被配置层禁止或显式审批。
- 群消息属于不可信输入，日志中不得记录密钥或完整敏感文件内容。

### 可靠性

- 按 `event_id` 去重。
- 飞书回复使用幂等键。
- 每个项目同时最多运行一个修改型 turn。
- 事件消费者先关闭 stdin，再使用当前平台支持的正常终止方式；不能使用 `kill -9`。
- 配置写入采用临时文件、校验、原子替换。
- SQLite 使用迁移版本，更新前备份。

### 可测试性

- 外部进程均通过适配器封装。
- 为飞书 NDJSON、App Server JSON-RPC 和回复命令建立契约样例。
- 单元测试不连接真实飞书和真实 Codex。
- 真实集成测试必须显式开启，并只使用测试群和测试项目。

### 用户体验

- 收到消息后在原消息添加处理中表情，完成或失败后移除。
- 超时、权限拒绝和配置错误必须给出可执行的下一步。
- 回复过长时分段，并保持顺序。
- 所有控制命令提供 `/help`。

## 8. 总体验收标准

完成阶段 5 后应满足：

1. 同一个机器人加入至少三个群，每个群稳定操作不同本地项目。
2. 两个群同时发消息不会混淆 cwd、thread、回复目标或日志。
3. 服务重启后每个群继续原 thread。
4. 重复投递同一个飞书事件不会重复调用 Codex。
5. 未绑定群、未授权用户和非法路径均被拒绝。
6. ChatGPT/Codex 能按 [项目绑定工作流](./docs/project-binding.md) 添加新映射。
7. 添加绑定时不需要查看或复制 App Secret。
8. App Server thread 的桌面 App 可见性已经实测并记录；若有限制，恢复路径清晰可用。
9. `launchd` 与 Windows 任务计划重启、日志、配置备份和升级回滚均有验证。
10. 仓库中的文档、配置示例和实际 CLI 行为一致。
