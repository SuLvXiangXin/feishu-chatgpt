# 从零连接手机飞书与本机 Codex

这份指南面向 macOS 第一次部署的使用者。Windows 用户请使用 [Windows 完整指南](./windows.md)。完成后，在手机飞书群里发送普通消息即可让本机 Codex 在绑定项目中工作；处理中原消息会出现敲键盘表情，完成后机器人直接回复结果。

推荐从一个飞书机器人开始：每个本地项目建立一个独立群，同一个机器人加入多个群，再把每个群绑定到不同目录。只有需要不同租户、权限或故障隔离时，才创建第二个飞书应用和 `lark-cli` profile。

## 1. 安装本机依赖

需要 macOS、Node.js 22.13 或更高版本、`lark-cli` 和 Codex CLI。

```bash
npm install -g @larksuite/cli
npm install -g @openai/codex

node --version
lark-cli --version
codex --version
```

然后 clone 并进入项目：

```bash
mkdir -p "$HOME/Projects"
cd "$HOME/Projects"
git clone https://github.com/SuLvXiangXin/feishu-chatgpt.git
cd feishu-chatgpt
```

Codex CLI 的当前命令和登录方式见 [OpenAI 官方 Codex 命令文档](https://learn.chatgpt.com/docs/developer-commands)。

如果 Codex 尚未配置可用模型，可以执行：

```bash
codex login
codex login status
```

`codex login` 不是桥接服务的硬性要求。已经配置自定义 provider 或无需认证的本地 provider 时，可以不登录；后面的 `doctor --deep` 才是最终可用性判断。

## 2. 创建飞书机器人应用

在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，然后依次完成：

1. 开启“机器人”应用能力。
2. 在权限管理中开通消息收发、读取机器人所在群、读取消息资源所需权限。
3. 为处理中敲键盘表情开通消息表情回复写权限。
4. 在事件与回调中选择“使用长连接接收事件”，订阅 `im.message.receive_v1`。
5. 如果希望群里不 `@` 机器人也触发，必须允许机器人接收群聊中的全部消息；只开启“接收被 @ 的群消息”是不够的。
6. 将自己的账号加入应用可用范围，创建并发布一个应用版本。
7. 把机器人加入准备绑定的飞书群。

飞书权限页面的名称会随版本调整。对应的常用 scope 是：

| 用途                 | 常见 scope                                                     |
| -------------------- | -------------------------------------------------------------- |
| 收取及回复消息       | `im:message`，或页面提示的同类细粒度权限                       |
| 查询机器人所在群     | `im:chat:read`、`im:chat:readonly` 或 `im:chat` 中任一受支持项 |
| 添加、删除处理中表情 | `im:message.reactions:write_only` 或 `im:message`              |
| 下载消息附件         | `im:resource` 或页面提示的消息资源读取权限                     |

若 `lark-cli` 返回 `permission_violations`，以返回的缺失 scope 和 `console_url` 为准。新增权限、事件或可用范围后，都要重新发布应用版本。

## 3. 安全保存 App ID 与 App Secret

为每个飞书应用创建一个命名 profile。App ID 不是密钥，可以出现在命令参数中；App Secret 只通过标准输入传递，不要粘贴到命令行参数、聊天、YAML 或 Git 文件中。

下面的命令适用于默认 zsh：

```bash
read -s "bridge_app_secret?Feishu App Secret: "
printf '\n'
printf '%s' "$bridge_app_secret" | lark-cli config init \
  --name codex-main \
  --app-id cli_replace_with_your_app_id \
  --app-secret-stdin \
  --brand feishu
unset bridge_app_secret
```

凭证会保存在用户目录下的 `lark-cli` 配置中，仓库配置只引用 `codex-main` 这个 profile 名。

如果终端提示检测到 `HTTPS_PROXY`，说明包括凭证在内的请求会经过该代理。只有在信任代理时继续；否则按 `lark-cli` 提示设置 `LARK_CLI_NO_PROXY=1` 后重试。

## 4. 获取自己的 open_id 和群 chat_id

在桥接服务尚未运行时，启动一次有上限的事件监听：

```bash
lark-cli --profile codex-main event consume im.message.receive_v1 \
  --max-events 1 \
  --timeout 2m \
  --as bot
```

看到 `[event] ready` 后，从手机在目标群发送一条测试消息。命令收到一条事件后会自动退出；记录输出中的：

- `sender_id`：你的 `open_id`，以 `ou_` 开头。
- `chat_id`：当前群 ID，以 `oc_` 开头。

这一步只用于首次识别身份。不要在桥接服务运行时再启动第二个长期消费者。

## 5. 构建并初始化桥接服务

在本仓库根目录执行：

```bash
npm install
npm run build

node dist/src/cli/index.js config init
node dist/src/cli/index.js profile add \
  --id main \
  --profile codex-main \
  --allowed-user ou_replace_with_your_open_id
```

真实配置保存在 `config/bridge.yaml`，文件权限为仅当前用户可读写，并已被 Git 和 npm 发布包忽略。

## 6. 绑定群与本地项目

目标目录默认必须已经存在且位于 Git 仓库中。先按群名发现群：

```bash
node dist/src/cli/index.js project discover \
  --profile codex-main \
  --query "你的飞书群名"
```

先 dry-run，再执行真实绑定。下面的 `--no-require-mention` 表示群内普通消息也可以触发：

```bash
node dist/src/cli/index.js project add \
  --profile codex-main \
  --chat-id oc_replace_with_chat_id \
  --path /absolute/path/to/project \
  --allowed-user ou_replace_with_your_open_id \
  --no-require-mention \
  --dry-run

node dist/src/cli/index.js project add \
  --profile codex-main \
  --chat-id oc_replace_with_chat_id \
  --path /absolute/path/to/project \
  --allowed-user ou_replace_with_your_open_id \
  --no-require-mention
```

如果希望只有 `@` 机器人时才触发，删除两个命令中的 `--no-require-mention`。

## 7. 检查并完成第一条消息

```bash
node dist/src/cli/index.js doctor --deep
node dist/src/cli/index.js config validate
node dist/src/cli/index.js project list
node dist/src/cli/index.js service run
```

保持最后一个命令运行，然后从手机在已绑定群发送一条普通消息。正常表现是：

1. 原消息出现敲键盘表情，表示 Codex 正在处理。
2. 完成后表情被移除。
3. 机器人直接回复结果，不带“Codex 回复”等标题。
4. 在当前配置为 `--no-require-mention` 时，不需要 `@` 机器人。

若没有收到事件，优先检查机器人是否在群中、应用版本是否已发布、事件是否使用长连接，以及应用是否有权接收全部群消息。

## 8. 安装为 macOS 后台服务

前台测试通过后，先停止前台进程，再执行：

```bash
node dist/src/cli/index.js launchd render
node dist/src/cli/index.js launchd install
node dist/src/cli/index.js service status
```

后台服务的运行数据和日志位于 `data/`，均不会进入 Git 或 npm 发布包。LaunchAgent 使用 `077` umask，新创建的日志和运行文件仅当前用户可读写。

## 9. 以后通过 Codex 绑定新项目

给同一个机器人新建群并拉入机器人后，在本仓库的 Codex 对话中直接说：

> 把刚创建的“项目名称”飞书群绑定到 `/绝对路径/项目目录`，使用 main 机器人，不需要 @，只允许我操作。

仓库中的 `AGENTS.md` 会引导 Codex 使用 `$bind-feishu-project` Skill，自动完成群发现、dry-run、配置写入、校验和服务 reload。不要在这类请求里提供 App Secret。

## 10. 多项目与多机器人

- 一个机器人、多个群：推荐。每个群绑定一个项目，配置和运维最简单。
- 多个机器人：为每个 App 重复第 3 步，使用不同 profile 名，然后分别执行 `profile add`。
- 路由身份是 `(larkProfile, chatId)`，因此不同机器人和不同群不会混淆。

安全边界、发布前检查和 Secret 轮换见 [security.md](./security.md)。
