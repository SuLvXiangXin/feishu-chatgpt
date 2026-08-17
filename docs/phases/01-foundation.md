# 阶段 1：基础与兼容性验证

> 实现状态：代码与契约测试已完成；真实 Codex App Server turn、飞书 bot 群读取和事件 ready 已实测通过；桌面 App 可见性与真实消息往返待验收，见 [兼容性记录](../compatibility.md)。

## 目标

消除最关键的不确定性，建立后续阶段共享的项目骨架、协议客户端、配置验证和测试基础。

## 工作包

### 1. 仓库基础

- 初始化 Git、Node.js/TypeScript 项目和锁文件。
- 确定最低 Node.js 版本，避免只在当前 Node 25 环境可用。
- 配置 lint、format、typecheck 和 test。
- 创建 `src/`、`test/`、`config/`、`data/` 目录。
- 将运行时数据库、日志、临时附件和正式配置加入 `.gitignore`。

### 2. 环境预检

实现 `feishu-codex doctor`，检查：

- `lark-cli` 和 `codex` 是否存在、版本是否满足要求。
- 报告 `codex login status` 作为认证模式提示；`--deep` 通过真实临时只读 turn 验证 OpenAI 登录、自定义 provider 或 no-auth provider 是否实际可用。
- 配置引用的 `lark-cli` profile 是否存在。
- 飞书事件 schema 是否包含 `im.message.receive_v1`。
- 项目目录是否存在且权限合理。
- 配置和数据库目录是否安全。

输出必须隐藏凭证。

### 3. App Server 协议 Spike

- 通过 stdio 启动 `codex app-server`。
- 完成 initialize/initialized 握手。
- 调用 `thread/start`，指定测试项目 cwd、`workspaceWrite` 和 `approvalPolicy: never`。
- 调用 `thread/name/set`。
- 执行一个只读 turn 并收集完成事件。
- 关闭进程后重新启动并 `thread/resume`。
- 验证 `thread/list` 和 `thread/read`。
- 验证 `turn/interrupt`。

### 4. ChatGPT 桌面 App 兼容性 Spike

使用与桌面 App 相同的系统用户、默认 `CODEX_HOME` 和登录账号测试：

1. App Server 创建的 thread 是否出现在桌面 App 最近会话中。
2. 是否归入与 cwd 对应的项目。
3. 能否从 App 打开、继续，再由桥接服务恢复。
4. 两个客户端同时尝试写入时是否会拒绝或冲突。

把实测版本、步骤和结果记录到后续新增的 `docs/compatibility.md`。不根据推测宣布可见性。

### 5. 飞书事件协议 Spike

- 使用测试 profile 和测试群进行有界监听。
- 验证 ready marker、stdout NDJSON 和优雅退出。
- 收集文字、post、图片和文件消息的脱敏 fixture。
- 验证 `event_id`、`chat_id`、`message_id`、`sender_id`、`message_type`、`content`。
- 使用 dry-run 验证回复命令和幂等键。
- 不在自动测试中向正式群发消息。

### 6. 配置与状态骨架

- 定义运行时 schema 和 TypeScript 类型。
- 实现语法校验、语义校验和路径安全校验。
- 建立 SQLite 连接、迁移系统和测试数据库。
- 定义结构化日志字段和脱敏器。

## 测试

- 配置合法/非法 fixture。
- App Server JSON-RPC 消息解析与请求关联。
- `lark-cli` ready/exit/error fixture。
- 路径规范化和禁止宽目录测试。
- 数据库迁移可重复执行测试。

## 验收标准

- `doctor` 能准确报告当前机器缺少的前置条件。
- App Server thread 可以跨进程恢复。
- 桌面 App thread 可见性已有实测结论和可重复步骤。
- 飞书消费者可以有界启动、接收测试事件并优雅退出。
- 配置中的任何 secret 字段都会被拒绝。
- 所有单元测试、类型检查和 lint 通过。

## 阶段退出条件

如果 App Server stdio 无法稳定完成 thread 生命周期，则记录原因并评估 Python Codex SDK 或 TypeScript SDK 降级。未完成该决策前不得进入阶段 2。
