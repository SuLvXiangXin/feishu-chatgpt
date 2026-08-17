# 安装与运维

## 1. 首次准备

1. 安装 Node.js 22.13+、`lark-cli` 和 Codex CLI。首次部署的完整可复制流程见 [getting-started.md](./getting-started.md)。
2. 配置 Codex 认证：OpenAI 认证可执行 `codex login`；自定义 provider 可配置 `env_key` 并向桥接进程提供对应环境变量；无需认证的本地 provider 不需要登录。执行 `doctor --deep`，以一次真实的临时只读 turn 为准。
3. 在飞书开放平台准备机器人应用，开启机器人能力和 `im.message.receive_v1` 长连接事件，并授予收取群消息、读取消息资源、读取机器人所在群、表情回复及回复消息所需权限。不要求 `@` 时还必须允许机器人接收群聊中的全部消息；修改后重新发布应用版本。
4. 使用 `lark-cli config init --name codex-main` 创建命名 profile。若非交互设置 Secret，只通过 `--app-secret-stdin` 从标准输入传入，绝不放在命令参数或 YAML 中。
5. 将机器人加入测试群。

一个机器人服务多个项目时只需一个 profile。第二个 App 才需要第二个 profile。

## 2. 构建与配置

```text
npm install
npm run build
node dist/src/cli/index.js config init
node dist/src/cli/index.js profile add --id main --profile codex-main --allowed-user ou_xxx
node dist/src/cli/index.js doctor --deep
node dist/src/cli/index.js config validate
```

实际配置默认是 `config/bridge.yaml`，已被 Git 和 npm 发布包忽略。其他本机配置使用 `config/*.local.yaml` 命名。字段规则见 [configuration.md](./configuration.md)，发布安全检查见 [security.md](./security.md)。

## 3. 群发现和项目绑定

先发现机器人可见群：

```text
node dist/src/cli/index.js project discover --profile codex-main --query GROUP_NAME
```

绑定时先执行 `--dry-run`。CLI 会验证机器人可以访问群、项目是真实绝对路径、Git 根、写权限、用户白名单和改绑冲突。改绑已有群必须显式增加 `--confirm-rebind`。

配置写入使用独占锁、临时文件、文件 `fsync` 和原子替换；支持目录 `fsync` 的平台还会同步目录。运行中通过 `config reload` 写入本机 reload 请求文件，不依赖 Unix 信号；如果修改了 `dataDir`、Codex binary 或全局并发数，服务会拒绝热加载并要求重启。

## 4. 前台与后台运行

前台调试：

```text
node dist/src/cli/index.js service run
```

状态、停止和 reload：

```text
node dist/src/cli/index.js service status
node dist/src/cli/index.js config reload
node dist/src/cli/index.js service stop
```

macOS 后台运行：

```text
node dist/src/cli/index.js launchd render
node dist/src/cli/index.js launchd install
node dist/src/cli/index.js launchd reload
node dist/src/cli/index.js launchd stop
```

安装前必须先 `npm run build`。LaunchAgent 使用当前 Node 路径、仓库工作目录和绝对配置路径；标准输出与错误写入 `data/logs`，并使用 `077` umask 限制新文件只能由当前用户读取。

LaunchAgent 不会可靠继承交互式 shell 中临时 `export` 的 provider 密钥。若自定义 provider 使用 `env_key`，必须确保该变量在 LaunchAgent 的启动环境中可用；不要把密钥写入仓库 YAML、命令参数或日志。更简单的方案是使用 Codex 自身可持久读取的 OpenAI 登录。

## 5. 运行时行为

- 每个启用 profile 有一个独立事件消费者；单个 profile 断线后指数退避重启，不影响其他 profile。
- 所有项目共享一个本地 Codex App Server，但 thread 和 cwd 按项目验证。
- 同一真实项目路径串行执行，不同项目受全局并发上限控制。
- 重启不会重放状态不明的写任务；数据库会将未完成 turn 标记为 interrupted。
- 普通消息开始处理时在原消息添加敲键盘表情，完成或失败后移除；最终结果直接回复，不增加“Codex 回复”标题。长答案自动分段。
- 图片以受控临时文件交给 Codex；小型文本附件内联，二进制文件只传元数据。临时目录在 turn 后清理。
- 默认每个授权用户/项目每分钟最多 20 条消息，单条文本最多 32,000 字符，附件最多 5 个、每个最多 20 MiB。

Windows 原生后台运行使用：

```text
node dist/src/cli/index.js windows-task render
node dist/src/cli/index.js windows-task install
node dist/src/cli/index.js windows-task status
node dist/src/cli/index.js windows-task reload
```

Windows 从安装环境、clone 到第一条消息的完整流程见 [windows.md](./windows.md)。

## 6. 数据、备份和恢复前提

默认运行数据在 `data/`：

- `bridge.sqlite`：路由快照、事件去重、task 映射和 turn 状态。
- `service.pid`：本实例 PID。
- `runtime-status.json`：脱敏健康快照。
- `attachments/`：短期附件目录。
- `backups/`：手动备份。

创建备份：

```text
node dist/src/cli/index.js backup create
```

该命令原子备份 SQLite，并复制非敏感 YAML；不会复制飞书 App Secret。Codex task 的主体仍由本机 Codex 数据目录管理，因此整机恢复还必须备份相同用户的 Codex 数据目录，并在恢复后恢复相同的认证/provider 环境。

恢复必须先停止服务，并显式确认：

```text
node dist/src/cli/index.js backup restore --manifest /path/to/manifest.json --confirm
```

命令会先为当前配置和 SQLite 创建一份安全备份，再校验 manifest 只能引用其所在备份目录内的文件，然后恢复。Codex task 主体仍需由相同用户的 Codex 数据目录提供。

## 7. 故障排查

- `codex-turn` 失败：OpenAI 认证运行 `codex login`；自定义 provider 检查 `env_key` 和桥接进程的同名环境变量。CLI 能启动不代表模型 turn 能完成。
- profile 不可用：检查 `lark-cli --profile PROFILE config show`，不要把 Secret 粘贴到聊天。
- 事件消费者反复重启：确认开放平台已订阅 `im.message.receive_v1`、机器人在群内且权限已发布。
- 群消息必须 `@` 才触发：确认路由通过 `--no-require-mention` 创建，并确认飞书应用允许机器人接收群聊中的全部消息。
- 群发现为空：确认使用了正确 profile，应用可见范围包含当前用户/群。
- 配置 reload 被拒绝：按错误提示重启服务，旧配置会继续运行。
- task 未出现在桌面 App：使用飞书 `/threads` 获取 ID，并参照 [compatibility.md](./compatibility.md)。
