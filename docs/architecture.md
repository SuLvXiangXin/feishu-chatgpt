# 系统架构

## 1. 总览

桥接服务是一个只在本地电脑运行的长生命周期进程。它管理一个或多个飞书应用事件消费者、一个本地 Codex App Server 子进程、配置路由、项目执行队列和 SQLite 状态。

```mermaid
flowchart LR
    U["手机飞书"] --> L["飞书开放平台"]
    L --> EC["lark-cli event consume"]
    EC --> B["Bridge Service"]
    B --> R["Router"]
    R --> Q1["Project A Queue"]
    R --> Q2["Project B Queue"]
    Q1 --> C["Codex App Server / stdio"]
    Q2 --> C
    C --> FS["Local Projects"]
    B <--> DB["SQLite"]
    B --> RP["lark-cli message reply"]
    RP --> L
```

## 2. 组件职责

### Feishu Profile Supervisor

- 为每个启用的 `lark-cli` profile 启动一个 `event consume` 子进程。
- 等待 stderr 的 ready marker 后才将 profile 标记为可用。
- 保持 stdin 打开，解析 stdout NDJSON。
- 处理退出码、退避重启和优雅关闭。
- 不在多个项目之间重复启动同一个 profile 的消费者。

### Event Normalizer

- 校验事件最小字段：`event_id`、`chat_id`、`message_id`、`sender_id`、`message_type`、`content`。
- 将 `lark-cli` 的消息内容转换为内部 `InboundMessage`。
- 保留原始消息类型和资源标识，但不把完整原始 payload 写入普通日志。

### Security Gate

- 拒绝未绑定 `chat_id`。
- 检查 profile 与路由是否匹配。
- 检查 `sender_id` 白名单或角色策略。
- 群聊只处理满足 @机器人策略的消息。
- 检查消息大小、附件数量和速率限制。

### Router

- 使用 `(profile, chat_id)` 查找项目绑定。
- 生成稳定的 `project_id`。
- 将普通消息送入项目队列，将 `/` 命令送入命令处理器。
- 禁止跨项目复用 thread。

### Project Queue

- 每个项目串行处理修改型 turn。
- 可允许只读查询并发，但首版统一串行以减少风险。
- 保存排队状态、开始时间、取消句柄和原消息 ID。
- 服务重启后将未完成任务标记为中断，不静默重放修改操作。

### Codex Client

- 通过 stdio 启动并初始化 `codex app-server`。
- 为新会话调用 `thread/start`，设置 `cwd`、sandbox 和 approval policy。
- 为历史会话调用 `thread/resume`。
- 使用 `thread/name/set` 生成可识别名称，例如 `Feishu · shop-backend · 2026-08-16`。
- 使用 `turn/start`、流式通知、`turn/interrupt`。
- 将审批请求转换为内部 `ApprovalRequest`，由阶段 4 的飞书交互处理。

### Reply Renderer

- 将进度、最终答案、错误和审批请求渲染为飞书文本或 post。
- 按飞书限制分段，保持代码块完整。
- 对首次回复使用 `event_id` 派生幂等键。
- 默认回复原消息；需要隔离长讨论时可选择 thread reply。

### State Store

建议的核心表：

```text
projects
  project_id, profile, chat_id, name, project_path, enabled, config_hash

codex_threads
  thread_id, project_id, display_name, status, created_at, last_used_at

project_current_thread
  project_id, thread_id, updated_at

inbound_events
  event_id, profile, message_id, received_at, status, error_code

turns
  turn_id, thread_id, event_id, status, started_at, completed_at

outbound_messages
  event_id, message_id, idempotency_key, part_index, status
```

## 3. 普通消息时序

```mermaid
sequenceDiagram
    participant F as Feishu
    participant L as lark-cli
    participant B as Bridge
    participant D as SQLite
    participant C as Codex App Server

    F->>L: im.message.receive_v1
    L->>B: NDJSON event
    B->>D: INSERT event_id if absent
    alt duplicate
        D-->>B: already exists
        B-->>L: ignore
    else new event
        B->>B: authorize and route
        B->>D: load current thread
        alt no thread
            B->>C: thread/start(cwd, sandbox)
            C-->>B: thread_id
            B->>D: persist mapping
        else existing thread
            B->>C: thread/resume(thread_id)
        end
        B->>C: turn/start(message)
        C-->>B: streamed events
        C-->>B: turn/completed
        B->>L: reply to message
        L->>F: bot response
        B->>D: mark completed
    end
```

## 4. Thread 模型

- “项目”与“thread”不是一对一永久关系；项目有一个当前 thread 和多个历史 thread。
- `/new [name]` 创建新 thread 并设为当前。
- `/threads` 只列出当前项目的 thread。
- `/resume <id-or-index>` 只能恢复属于当前项目的 thread。
- thread 必须保存创建时 cwd；恢复前再次校验 cwd 与当前项目绑定一致。
- 配置删除项目绑定时不删除 Codex thread，只停止从飞书访问。

## 5. 桌面 App 兼容性

阶段 1 必须记录以下实测结果：

1. App Server 创建并命名的持久化 thread 是否自动出现在 ChatGPT 桌面 App。
2. 是否按 cwd 归入已保存项目。
3. 桌面 App 和桥接服务能否先后恢复同一 thread。
4. 同一 thread 被两个客户端同时写入时的行为。

无论 UI 是否自动展示，桥接服务都必须保存 thread ID，并提供恢复与导出诊断。禁止依赖“最近会话”猜测目标 thread。

## 6. 进程生命周期

启动顺序：

1. 读取并校验配置。
2. 打开数据库并运行迁移。
3. 验证所有项目路径。
4. 启动 Codex App Server 并完成 initialize。
5. 为每个 profile 启动飞书事件消费者并等待 ready。
6. 标记服务 healthy。

关闭顺序：

1. 停止接收新 turn。
2. 等待或中断在途 turn。
3. 先关闭事件消费者 stdin；超时后使用当前平台支持的正常终止方式。
4. 关闭 App Server。
5. 提交数据库事务并退出。

配置热加载通过 `data/reload.request` 文件通知运行中的服务，在 macOS、Linux 和 Windows 上使用同一机制；Unix 的 SIGHUP 仅保留为人工运维入口。后台运行在 macOS 使用 launchd，在 Windows 使用当前用户的 Task Scheduler。

## 7. 错误分类

- `CONFIG_*`：配置格式、重复路由、非法路径。
- `FEISHU_AUTH_*`：profile、scope、应用可见范围。
- `FEISHU_EVENT_*`：消费者启动、断线、payload 无效。
- `CODEX_AUTH_*`：Codex OpenAI 登录或自定义 provider 的环境变量认证不可用。
- `CODEX_THREAD_*`：thread 丢失、cwd 不一致、恢复失败。
- `CODEX_TURN_*`：超时、中断、审批拒绝、模型错误。
- `REPLY_*`：飞书回复失败、长度或格式问题。

用户回复只展示安全摘要；完整错误上下文进入本地结构化日志，但必须脱敏。
