# 通过 ChatGPT/Codex 绑定新的飞书项目群

## 1. 目标体验

用户在本仓库的 ChatGPT/Codex 对话中说：

> 把我刚拉好机器人的“Codex · shop-backend”群绑定到 `/Users/me/Projects/shop/backend`，使用 main 机器人，只允许我操作。

代理应完成：

1. 找到匹配的飞书群和 `chat_id`。
2. 验证本地目录与 Git 仓库。
3. 解析允许用户和最终权限。
4. 展示 dry-run；输入完全明确时，可执行用户已经明确要求的本地绑定。
5. 原子写入配置并运行校验。
6. 请求运行中的服务 reload，或说明需要启动服务。
7. 报告最终绑定结果。

该工作流由仓库内 `$bind-feishu-project` Skill 承载。`AGENTS.md` 只负责告诉 Codex 在相关请求中使用该 Skill，并声明安全边界。

## 2. 为什么不把完整流程都写进 AGENTS.md

- `AGENTS.md` 每次任务都会被加载，应保持短小、稳定。
- 绑定流程包含发现、消歧、校验和故障处理，适合按需加载。
- Skill 可以在 ChatGPT 桌面 App 中显式调用，也可以通过描述隐式触发。
- 具体 CLI 将持续演进，Skill 和本文件可以独立更新，不污染所有任务的上下文。

## 3. 必要输入

至少需要：

- 飞书 profile/bot ID；只有一个启用 bot 时可使用唯一值。
- `chat_id` 或足够精确的群名称。
- 本地项目绝对路径。

通常还需要：

- 允许用户 `open_id`；如果 bot 已配置默认白名单则可继承。
- 绑定名称；可从项目目录名生成，但必须在预览中显示。
- sandbox；默认继承全局 `workspaceWrite`。

代理不得猜测 App Secret、多个同名群中的目标群、不存在的项目路径，或在没有默认值时猜测允许用户 open_id。

## 4. 群发现

优先使用阶段 3 的项目 CLI：

```text
feishu-codex project discover --profile codex-main --query "Codex · shop-backend"
```

内部通过 `lark-cli` 以 bot 身份查询该机器人可见的群，返回群名称、`chat_id`、群类型、机器人是否为成员，以及可获取时的成员摘要。

- 精确匹配为零：报告未发现，并提示确认机器人已入群、应用可见范围和 profile。
- 精确匹配超过一个：列出候选名称与 chat ID，等待用户选择。
- 用户直接提供合法 `oc_...`：仍查询群信息，确认当前 profile 的机器人可以访问。

## 5. 本地项目验证

绑定前检查：

1. 路径存在且为目录。
2. 转换为规范化绝对路径。
3. 路径不是 `/`、用户主目录或其他禁止的宽目录。
4. Git 根符合用户预期；如果输入的是仓库子目录，预览中同时展示两者。
5. 当前服务账号拥有预期读写权限。
6. 项目内 `AGENTS.md` 和 `.codex/config.toml` 不会扩大桥接服务的全局安全边界。

不要通过自动创建不存在的业务项目目录来绕过路径错误。

## 6. 重复和冲突

- 同一 `(profile, chat_id)` 已绑定同一路径：返回幂等成功，不重复写入。
- 同一群已绑定不同路径：显示旧值与新值，要求用户明确确认变更。
- 同一路径已被另一个群绑定：默认允许，但提示两个群将操作同一工作区，并建议避免并发。
- profile 不存在：提示先创建命名 profile，不要求用户把 App Secret 发到聊天中。

## 7. 应用变更

目标命令：

```text
feishu-codex project add \
  --profile codex-main \
  --chat-id oc_xxx \
  --path /Users/me/Projects/shop/backend \
  --name shop-backend \
  --allowed-user ou_xxx \
  --dry-run
```

dry-run 通过后，执行同一参数但移除 `--dry-run`。必须使用参数数组调用，不拼接 shell 命令。

写入后运行：

```text
feishu-codex config validate
feishu-codex project list
```

运行中的服务支持 reload 时调用 `config reload`；否则报告需要重启，但不要擅自停止用户正在运行的任务。

## 8. 外部写操作

添加本地绑定本身由用户的明确请求授权。以下操作需要单独确认：

- 向新群发送测试消息。
- 修改飞书群名称、描述或成员。
- 创建或删除飞书群。
- 新建或轮换 App Secret。
- 把机器人扩大到更多可见用户。

默认仅通过只读 API 验证群，不发送“绑定成功”测试消息。用户明确要求后才发送。

## 9. 成功回复格式

```text
已绑定：
- Bot/Profile: main / codex-main
- 飞书群: Codex · shop-backend
- Chat ID: oc_...
- 本地项目: /Users/me/Projects/shop/backend
- 权限: workspaceWrite / approval never
- 允许用户: ou_...
- 配置校验: 通过
- 服务状态: 已 reload（或：尚未启动）
```

不得在回复中包含 App Secret、token 或完整敏感配置。

## 10. 当前实现状态

阶段 3 CLI 已实现，包括群发现、list、带真实群访问校验的 add/dry-run、改绑确认、disable、配置校验和显式 reload。Skill 必须调用这些命令，不能直接修改 YAML；若 profile、实际配置或运行服务尚未准备好，应报告准确前置条件，不能假装绑定或 reload 已成功。
