# 配置设计

## 1. 原则

- 仓库配置只保存非敏感路由和策略。
- App Secret、token 和 OpenAI 凭证不得出现在配置文件中。
- 每个飞书应用由一个 `lark-cli` 命名 profile 表示。
- 路由键为 `(profile, chatId)`，因为不同应用可能出现不同的群集合。
- 所有路径必须是绝对路径并在启动时解析真实路径。
- 配置更新必须先 dry-run 和校验，再原子替换。

## 2. 建议配置

目标文件：`config/bridge.yaml`。仓库只提交 `config/bridge.example.yaml`，默认实际配置已被 Git 和 npm 发布包忽略。需要其他本机实例时使用 `config/*.local.yaml` 或 `config/*.local.yml` 命名，使配置及其原子写入临时文件继续受忽略规则保护。

```yaml
version: 1

service:
  dataDir: ./data
  logLevel: info
  maxGlobalConcurrency: 2
  defaultTurnTimeoutSeconds: 900

codex:
  binary: codex
  transport: stdio
  defaultSandbox: workspaceWrite
  defaultApprovalPolicy: never
  allowFullAccess: false

bots:
  - id: main
    larkProfile: codex-main
    enabled: true
    defaultAllowedUsers:
      - ou_owner
    routes:
      - chatId: oc_project_a
        name: project-a
        projectPath: /Users/example/Projects/project-a
        enabled: true
        sandbox: workspaceWrite
        approvalPolicy: never
        requireMention: true
        turnTimeoutSeconds: 900

      - chatId: oc_project_b
        name: project-b
        projectPath: /Users/example/Projects/project-b
        enabled: true
        allowedUsers:
          - ou_owner
          - ou_teammate
        sandbox: readOnly
        requireMention: true

  - id: isolated-client
    larkProfile: codex-client
    enabled: false
    defaultAllowedUsers:
      - ou_owner
    routes: []
```

## 3. 字段规则

### `bots[].id`

- 仓库内唯一、稳定、可读。
- 只允许小写字母、数字和连字符。
- 日志和 CLI 使用该 ID，不展示 App Secret。

### `bots[].larkProfile`

- 引用已由 `lark-cli config init --name <profile>` 创建的 profile。
- 启动前必须验证 profile 存在。
- 一个 profile 在同一服务中只能属于一个 bot 定义。

### `routes[].chatId`

- 必须以 `oc_` 开头。
- `(larkProfile, chatId)` 必须唯一。
- 不允许通配符或“所有群”。

### `routes[].projectPath`

- 必须是已存在目录的绝对路径。
- 解析符号链接后不得等于 `/`、用户主目录或配置禁止的父目录。
- 首版建议要求目录是 Git 仓库；确需非 Git 项目时显式配置 `skipGitRepoCheck`。

### `allowedUsers`

- route 未填写时继承 bot 的 `defaultAllowedUsers`。
- 两处都为空时配置校验失败，除非明确启用未来的开放群策略。
- 使用飞书 `open_id`，不使用可能变化的显示名。

### 权限

- `readOnly`：分析、查询、状态检查。
- `workspaceWrite`：允许修改绑定项目内文件。
- `fullAccess`：默认在 schema 中拒绝；只有全局 `allowFullAccess` 明确开启后才允许。
- route 权限不得宽于全局允许范围。

## 4. 多 App/profile

每个 App ID/App Secret 建立独立命名 profile。应用凭证通过 stdin 或 `lark-cli` 的安全初始化流程写入本机配置，不写进本仓库：

```text
lark-cli config init --name codex-main ...
lark-cli config init --name codex-client ...
```

运行时等价于：

```text
lark-cli --profile codex-main event consume im.message.receive_v1 --as bot
lark-cli --profile codex-client event consume im.message.receive_v1 --as bot
```

服务应直接以参数数组启动子进程，不通过拼接 shell 字符串执行。

## 5. 配置 CLI 目标接口

阶段 3 实现统一 CLI；代理和人工都必须优先使用它，而不是直接编辑 YAML。

```text
feishu-codex config validate
feishu-codex profile check --profile codex-main
feishu-codex profile add --id main --profile codex-main --allowed-user ou_xxx
feishu-codex profile list
feishu-codex project discover --profile codex-main [--query GROUP_NAME]
feishu-codex project add --profile codex-main --chat-id oc_xxx --path /abs/path --name NAME --allowed-user ou_xxx --dry-run
feishu-codex project add ...
feishu-codex project list
feishu-codex project disable --profile codex-main --chat-id oc_xxx
feishu-codex config reload
```

`project add --dry-run` 输出：

- 解析后的 profile、chat ID、群名称。
- 规范化项目路径和 Git 根。
- 实际继承的用户白名单。
- sandbox、approval policy、超时。
- 是否与现有路由冲突。
- 将发生的文件变更。

## 6. 原子更新

1. 获取配置文件锁。
2. 读取当前版本并计算 hash。
3. 应用内存修改。
4. 执行 schema 和语义校验。
5. 写入同目录临时文件。
6. `fsync` 后原子替换。
7. 通知服务 reload。
8. 服务成功加载后记录审计事件。
9. reload 失败时保留旧配置并报告，不让服务进入部分生效状态。

## 7. 环境差异

- 开发：使用测试飞书 profile、临时数据库和测试项目。
- 个人正式：本机配置文件可不提交 Git，并由文件权限保护。
- 团队：配置模板进入 Git，实际 chat ID 和用户 ID 由部署配置管理。
- 多机器：每台机器独立保存 profile 和项目绝对路径，不共享 App Secret 文件。
