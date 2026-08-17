# 兼容性与验收记录

## 本机静态与自动化验证（2026-08-17）

| 组件       | 本机版本 | 结果                                               |
| ---------- | -------: | -------------------------------------------------- |
| Node.js    |   25.8.0 | 通过；项目最低要求 22.13（原生提供 `node:sqlite`） |
| npm        |  11.11.0 | 通过                                               |
| lark-cli   |   1.0.87 | CLI、事件 schema、profile 与服务启动检查通过       |
| Codex CLI  |  0.147.0 | App Server 临时只读 turn 实测通过                  |
| TypeScript |    5.9.x | strict typecheck 与 build 通过                     |

自动化覆盖配置、路径安全、SQLite 迁移/去重、飞书 NDJSON/CLI、Codex JSON-RPC、thread/turn/审批、中断、回复分段、队列、PID 和 launchd 渲染。单元测试不连接真实飞书或真实 Codex。

同日先完成了两项只读实机检查：`doctor --deep` 通过 `codex app-server` 创建 ephemeral task 并完成真实 turn；已配置的飞书 bot profile 能列出所在群，`im.message.receive_v1` WebSocket 消费者成功连接并发出 ready marker。

随后完成一条真实端到端链路验收：手机飞书群消息在无须 `@` 的路由中触发，原消息成功添加并移除敲键盘表情，Codex 在绑定项目中完成 turn，最终以无额外标题的富文本直接回复飞书。桥接创建的 `Feishu · 技术面分析` task 同时出现在本机 Codex 桌面 App 中。

Windows 原生支持已覆盖 npm `.cmd` shim 安全解析、任务计划后台服务、跨平台 reload、Windows 不支持目录 `fsync` 时的安全降级，并配置 macOS/Linux/Windows CI。当前开发机没有 Windows 环境，因此 Windows 真实飞书端到端 smoke test 仍需按 [windows.md](./windows.md) 在目标电脑完成。

## 尚需使用者完成的真实验收

当前本地配置已有两个可用 bot profile，并已绑定一个真实项目群。以下扩展场景仍未完整实测：

1. 手机飞书连续 10 轮对话与真实代码修改。
2. 同一机器人三个群分别操作三个项目。
3. 两个真实 profile 的断线隔离。
4. 桌面 App 与桥接服务先后恢复并交替操作同一 task 的行为。
5. launchd 在睡眠、唤醒、断网和重新联网后的恢复。

## 桌面 App task 可见性结论

App Server 支持持久化 task、命名、列出、恢复和归档。`thread/list` 默认可能漏掉 App Server 来源，因此本项目显式请求 `sourceKinds: ["appServer"]`。本机当前桌面 App 已成功显示真实桥接 task；这仍不构成所有 App 版本一定展示的承诺。

真实验收时应使用同一 macOS 用户、同一 Codex 数据目录和兼容的认证/provider 配置：

1. 从测试飞书群发送消息并用 `/status` 记录 task ID。
2. 在桌面 App 搜索名称 `Feishu · 项目名`。
3. 若找到，先后从 App 和飞书各发送一轮，禁止同时写同一 task。
4. 重启桥接服务，再从飞书续接。
5. 若 UI 未显示，以 `/threads` 和 `/resume <id>` 作为稳定恢复路径，并记录当前 App 版本限制。

## 真实 smoke test 安全边界

- 只使用专门的测试群和测试 Git 仓库。
- 发送真实飞书测试消息前必须由用户明确批准。
- 不测试 full access；默认 workspaceWrite，网络访问关闭。
- 不把 token、Secret 或完整本地敏感文件写进群消息和日志。
