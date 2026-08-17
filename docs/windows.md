# Windows：从 clone 到手机飞书可用

本指南使用 Windows 原生 PowerShell，不要求 WSL。完成后，飞书消息会通过长连接到达 Windows 电脑，桥接服务调用同一用户下的 Codex CLI，并把结果回复到手机飞书。

推荐环境：Windows 11、PowerShell 7 或系统 PowerShell、Git、Node.js 22.12+。后台服务通过当前用户的 Windows 任务计划程序运行，不开放任何入站端口。

## 1. 安装 Windows 基础环境

打开 PowerShell，安装 Git 和 Node.js LTS：

```powershell
winget install --id Git.Git -e
winget install --id OpenJS.NodeJS.LTS -e
```

可选安装 ChatGPT/Codex 桌面 App：

```powershell
winget install --id 9PLM9XGG6VKS -s msstore
```

安装完成后关闭并重新打开 PowerShell，让新的 PATH 生效，然后检查：

```powershell
git --version
node --version
npm --version
```

Node.js 必须为 `22.12.0` 或更高。如果 PowerShell 提示 `npm.ps1 cannot be loaded`，只为当前用户调整执行策略：

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

执行策略的风险和其他选择见微软 PowerShell 文档；不需要把整台电脑设置为 `Unrestricted`。

## 2. 安装 Codex CLI 与 lark-cli

```powershell
npm install -g @openai/codex
npm install -g @larksuite/cli

codex --version
lark-cli --version
```

Codex 和 ChatGPT Windows App 均支持 Windows 原生 agent。当前官方说明见 [OpenAI Windows App 文档](https://learn.chatgpt.com/docs/windows/windows-app)。

如果使用 OpenAI 登录：

```powershell
codex login
codex login status
```

已有自定义 provider 或本地 provider 时可以不执行 `codex login`，但后面必须以 `doctor --deep` 的真实 turn 为准。

## 3. Clone、安装依赖和构建

```powershell
Set-Location "$HOME\Projects"
git clone https://github.com/SuLvXiangXin/feishu-chatgpt.git
Set-Location .\feishu-chatgpt

npm ci
npm run build
npm link

feishu-codex --version
```

如果不希望运行 `npm link`，后续所有 `feishu-codex` 都可以替换为：

```powershell
node .\dist\src\cli\index.js
```

仓库移动到其他路径后，需要重新执行 `npm link` 和后面的 `windows-task reload`，因为后台任务使用绝对路径。

## 4. 在飞书开放平台创建机器人

在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用：

1. 开启机器人能力。
2. 开通消息收发、查询机器人所在群、读取消息资源所需权限。
3. 开通消息表情回复写权限，用于处理中敲键盘表情。
4. 在事件与回调中选择“使用长连接接收事件”。
5. 订阅 `im.message.receive_v1`。
6. 如果希望不 `@` 也触发，允许机器人接收群聊中的全部消息。
7. 把自己加入应用可用范围，创建并发布应用版本。
8. 创建项目群并把机器人加入群。

常见 scope 和权限错误处理见 [getting-started.md](./getting-started.md#2-创建飞书机器人应用)。新增权限、事件或可用范围后，都要重新发布应用版本。

## 5. 安全创建 lark-cli profile

不要把 App Secret 写进 PowerShell 历史、YAML 或聊天。下面的流程使用 `SecureString` 读取，在调用完成后清除临时明文：

```powershell
$bridgeAppId = Read-Host "Feishu App ID"
$bridgeSecret = Read-Host "Feishu App Secret" -AsSecureString
$bridgeSecretPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($bridgeSecret)

try {
  $bridgePlainSecret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bridgeSecretPointer)
  $bridgePlainSecret | lark-cli config init `
    --name codex-main `
    --app-id $bridgeAppId `
    --app-secret-stdin `
    --brand feishu
}
finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bridgeSecretPointer)
  Remove-Variable bridgePlainSecret -ErrorAction SilentlyContinue
  Remove-Variable bridgeSecret -ErrorAction SilentlyContinue
}
```

凭证由 `lark-cli` 保存在当前 Windows 用户的配置目录，项目 YAML 只保存 profile 名 `codex-main`。

如果 `lark-cli` 提示检测到代理，先确认代理可信。该桥接只需要访问飞书和 Codex/provider 的出站网络，不需要配置路由器端口转发或 Windows 入站防火墙规则。

## 6. 获取 open_id 与 chat_id

确保后台桥接尚未运行，然后执行一次有时间和数量上限的监听：

```powershell
lark-cli --profile codex-main event consume im.message.receive_v1 `
  --max-events 1 `
  --timeout 2m `
  --as bot
```

看到 `[event] ready` 后，在手机目标群发送一条消息。记录返回内容中的：

- `sender_id`：你的 `open_id`，以 `ou_` 开头。
- `chat_id`：飞书群 ID，以 `oc_` 开头。

监听收到一条事件后会自动退出。不要让这个临时监听器与正式桥接服务同时长期运行。

## 7. 初始化配置

回到 clone 后的仓库目录：

```powershell
Set-Location "$HOME\Projects\feishu-chatgpt"

feishu-codex config init
feishu-codex profile add `
  --id main `
  --profile codex-main `
  --allowed-user ou_replace_with_your_open_id
```

实际配置为 `config\bridge.yaml`，运行数据为 `data\`。两者均被 Git 和 npm 打包忽略。Windows 不提供 POSIX `0600` 权限语义，因此建议把仓库放在自己的用户目录中，并确保目录 ACL 没有授予其他账号读取权限。

## 8. 绑定飞书群与 Windows 项目

目标项目必须已经存在，默认还必须是 Git 仓库。先发现群：

```powershell
feishu-codex project discover `
  --profile codex-main `
  --query "你的飞书群名"
```

使用 Windows 绝对路径执行 dry-run：

```powershell
feishu-codex project add `
  --profile codex-main `
  --chat-id oc_replace_with_chat_id `
  --path "C:\Users\your-name\Projects\your-project" `
  --allowed-user ou_replace_with_your_open_id `
  --no-require-mention `
  --dry-run
```

确认预览中的群、项目路径和允许用户后，去掉 `--dry-run` 再执行一次。`--no-require-mention` 表示普通群消息即可触发；如果要求必须 `@`，删除该参数。

## 9. 前台完成第一次真实验证

```powershell
feishu-codex doctor --deep
feishu-codex config validate
feishu-codex project list
feishu-codex service run
```

保持最后一个命令运行，然后从手机发送一条普通群消息。正确行为：

1. 原消息出现敲键盘表情。
2. Codex 在绑定的 Windows 项目目录中处理任务。
3. 表情在完成或失败后被移除。
4. 机器人直接回复结果，不带“Codex 回复”标题。

验证完成后按 `Ctrl+C` 停止前台服务。

## 10. 安装 Windows 开机登录后台任务

先预览生成的 PowerShell 启动器：

```powershell
feishu-codex windows-task render
```

安装并立即启动当前用户的任务计划：

```powershell
feishu-codex windows-task install
feishu-codex windows-task status
feishu-codex service status
```

任务名默认为 `FeishuCodexBridge`，触发条件是当前用户登录，权限级别为 `LIMITED`。生成的启动器和日志都在 `data\` 中，不进入 Git。若系统返回 Access Denied，再以管理员身份打开 PowerShell重试；正常情况下当前用户任务不需要管理员权限。

常用运维命令：

```powershell
# 配置改变后通知运行中的服务热加载，不依赖 Unix 信号
feishu-codex config reload

# 代码、Node 路径或启动参数改变后重建并重启后台任务
feishu-codex windows-task reload

feishu-codex windows-task stop
feishu-codex windows-task uninstall
```

如果电脑睡眠、关机、注销或断网，手机消息不会被这台电脑处理。需要长期使用时，应保持电脑通电、网络连接且当前用户已登录，并在 Windows 电源设置中避免自动睡眠。

## 11. 让 Windows Codex App 看见 task

Windows 原生桥接、Codex CLI 和桌面 App 必须使用同一个 Windows 用户。它们默认共享 `%USERPROFILE%\.codex`，因此桥接创建的 App Server task 有机会出现在桌面 App 中；实际 UI 展示仍可能随 App 版本变化。

如果改为在 WSL2 内运行 Codex，WSL 默认使用自己的 `~/.codex`，不会自动共享 Windows 会话。OpenAI 官方文档提供了通过 `CODEX_HOME` 共享配置和历史的方法。建议本项目首装先采用本文的 Windows 原生方案，避免 Windows/WSL 两套路径、凭证和后台进程混用。

## 12. 更新项目和依赖

```powershell
Set-Location "$HOME\Projects\feishu-chatgpt"
git pull
npm ci
npm run build
npm run check
feishu-codex windows-task reload

npm update -g @openai/codex
npm update -g @larksuite/cli
```

更新全局 CLI 后重新打开 PowerShell。更新 Codex Skills 时使用：

```powershell
npx skills add larksuite/cli -g -y
```

随后退出并重新打开 Codex/ChatGPT App，使新版 Skills 生效。

## 13. Windows 故障排查

- `codex` 或 `lark-cli` 不是内部命令：重新打开 PowerShell，确认 npm 全局目录在 PATH。
- `npm.ps1` 被禁止：按第 1 节为当前用户设置 `RemoteSigned`。
- `doctor --deep` 失败：先执行 `codex login status`；自定义 provider 检查用户级环境变量是否对任务计划可见。
- `permission_violations`：打开返回的 `console_url`，为机器人补齐 scope 并重新发布飞书应用。
- 不 `@` 没反应：同时检查 `--no-require-mention` 和飞书“接收全部群消息”权限。
- 后台任务存在但服务未运行：查看 `data\logs\service.windows.log`，再运行 `feishu-codex windows-task reload`。
- clone 目录移动后失效：重新执行 `npm link`、`npm run build` 和 `windows-task reload`。
- Windows App 看不到 task：确认 App、Task Scheduler 和 CLI 是同一个 Windows 用户，不要混用原生 `%USERPROFILE%\.codex` 与 WSL `~/.codex`。

## 14. 实现与验证边界

项目对 Windows 的实现包括安全执行 npm `.cmd` shim、Windows 路径、跨平台配置 reload、跳过 Windows 不支持的目录 `fsync`、任务计划后台服务以及 Windows/macOS/Linux CI。当前开发机是 macOS，因此 Windows 原生真实飞书端到端仍应在一台 Windows 电脑上按本指南完成最终 smoke test。
