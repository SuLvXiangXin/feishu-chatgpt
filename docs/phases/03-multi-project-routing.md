# 阶段 3：单机器人多项目与对话式绑定

> 实现状态：多项目路由、共享路径串行化、项目 CLI、原子更新、显式 reload 及 `$bind-feishu-project` 已完成。

## 目标

让同一个飞书机器人服务多个项目群，并让用户通过当前仓库的 ChatGPT/Codex 对话安全添加、检查和停用项目绑定。

## 用户故事

- 我把同一个机器人拉进三个群，每个群操作不同本地项目。
- 两个群同时发消息，cwd、thread 和回复不会串线。
- 我对当前项目里的 ChatGPT 说“把刚拉好的群绑定到某目录”，它能完成配置。
- 我可以列出、验证、停用绑定，不需要接触 App Secret。

## 工作包

### 1. 多项目路由

- 采用 `(larkProfile, chatId)` 唯一路由键。
- 每个 route 生成稳定 `project_id`。
- 每个项目独立 current thread、历史 thread 和队列。
- 日志强制包含 `profile_id`、`project_id`、`chat_id_hash`、`thread_id`。
- 防止任何从项目 A 获取的 thread 在项目 B 恢复。

### 2. 配置 CLI

实现 [配置设计](../configuration.md) 中的命令：

- `config validate`
- `profile check`
- `project discover`
- `project add --dry-run`
- `project add`
- `project list`
- `project disable`
- `config reload`

所有写入使用文件锁和原子替换。CLI 输出同时提供人类可读和 `--json` 模式，便于代理可靠解析。

### 3. 群发现

- 按 profile 列出机器人可见群。
- 支持名称精确匹配和模糊查询。
- 对同名群返回候选，不自动选择。
- 直接提供 chat ID 时验证机器人确实在群中。
- 读取操作使用 bot 身份，不要求 user OAuth。

### 4. 项目绑定 Skill

- 完成 `.agents/skills/bind-feishu-project/SKILL.md` 中规划的命令接入。
- 保持 `AGENTS.md` 只包含入口和安全规则。
- 让 Skill 优先调用项目 CLI，不直接编辑 YAML。
- 支持输入 chat ID 或群名称。
- 在有歧义、路径冲突或改变现有绑定时请求用户选择。
- 成功后运行校验并报告 reload 状态。

详细行为见 [项目绑定工作流](../project-binding.md)。

### 5. 配置热加载

- 监听显式 reload 请求，不依赖未校验的文件系统瞬时事件。
- 先完整加载新配置，再一次性交换路由表。
- 被删除/停用 route 不再接收新任务，但允许在途 turn 按策略结束。
- reload 失败保持旧路由运行。

### 6. 共享工作区保护

- 检测多个 route 指向同一真实路径。
- 默认共享一个路径级队列，避免两个群同时修改同一工作区。
- 配置预览明确提示共享路径。
- thread 仍按群隔离，文件锁按真实路径共享。

## 测试

- 三个 chat ID 路由到三个不同 cwd。
- 同名群消歧。
- 同群重复添加幂等。
- 改绑路径需要明确确认。
- 两个群共享同一路径时串行执行。
- reload 失败不破坏旧配置。
- Skill 在 CLI 未实现、profile 不存在、群找不到、路径非法等情况下正确停止。

## 验收标准

- 一个 profile 稳定服务至少三个项目群。
- 100 次混合路由测试没有跨项目 thread/cwd 泄漏。
- 用户可以通过自然语言完成一个新项目绑定。
- App Secret 不进入聊天、命令行参数、配置 diff 或日志。
- 新绑定在 reload 后可用，旧任务不受破坏。
