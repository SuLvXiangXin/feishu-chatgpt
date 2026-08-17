# 凭证、配置与发布安全

## 文件边界

| 内容                          | 默认位置                                      | 是否进入 Git/npm   |
| ----------------------------- | --------------------------------------------- | ------------------ |
| 飞书 App Secret               | `~/.lark-cli/config.json` 的命名 profile      | 否，仓库外         |
| Codex 登录或 provider 配置    | `~/.codex/` 或进程环境                        | 否，仓库外         |
| 实际桥接配置                  | `config/bridge.yaml`                          | 否                 |
| 其他本机配置                  | `config/*.local.yaml` 或 `config/*.local.yml` | 否                 |
| SQLite、PID、附件、备份、日志 | `data/`                                       | 否                 |
| 可公开示例                    | `config/bridge.example.yaml`                  | 是，只能包含占位符 |

实际 YAML 只保存 profile 名、群 ID、用户 open_id、本地绝对路径和执行策略，不保存 App Secret、token 或 OpenAI API Key。配置加载器会拒绝名称类似 secret、access token、refresh token 或 API key 的字段。

App ID、chat ID 和 open_id 通常不属于认证密钥，但会暴露应用及组织元数据，因此实际配置仍按本机私有文件处理。

## 安全输入凭证

- App Secret 只使用 `lark-cli config init --app-secret-stdin` 输入。
- Codex API Key 或 access token 只使用 Codex 支持的 stdin 登录方式或 provider 环境变量。
- 不要把密钥放入 shell 参数、聊天消息、截图、YAML、提交说明或日志。
- 若 `lark-cli` 提示检测到代理，先确认代理可信；不希望请求经过代理时使用其提示的 `LARK_CLI_NO_PROXY=1`。

## 多套本地配置

默认文件名 `config/bridge.yaml` 已被忽略。需要并行维护其他实例时，使用以下命名约定：

```text
config/team-a.local.yaml
config/client-b.local.yaml
```

这些文件以及原子写入产生的 `.lock`、`.tmp` 文件都被 `.gitignore` 和 `.npmignore` 覆盖。不要使用未被忽略的 `config/client-a.yaml` 保存真实路由。

## 初始化 Git 后的检查

本目录首次初始化为 Git 仓库后，执行：

```bash
git check-ignore -v \
  config/bridge.yaml \
  config/client-a.local.yaml \
  data/bridge.sqlite \
  .env \
  service.log

git ls-files config/bridge.yaml data .env
```

第一条命令应为每个路径显示命中的忽略规则。第二条命令不应输出任何内容；如果有输出，说明文件在增加忽略规则之前已经被追踪，需要先从 Git 索引移除，并检查历史提交。

发布 npm 包前执行：

```bash
npm pack --dry-run
```

清单应包含 `config/bridge.example.yaml`、文档、绑定 Skill 和编译产物，不应包含 `config/bridge.yaml`、`*.local.yaml`、`data/`、`.env` 或日志。

## 发布前检查清单

- [ ] `config/bridge.example.yaml` 只包含占位符。
- [ ] `git status --short --ignored` 中真实配置和 `data/` 显示为 ignored。
- [ ] `git ls-files config/bridge.yaml data .env` 无输出。
- [ ] 没有在 README、Issue、聊天、截图或提交历史中粘贴 Secret。
- [ ] `npm run check`、`npm run build` 和 `npm pack --dry-run` 通过。
- [ ] App Server 只通过本机 stdio 使用，没有监听公网端口。
- [ ] 默认 sandbox 不是 full access，允许用户白名单不为空。

## Secret 泄露或误提交后的处理

1. 立即在飞书开放平台重置 App Secret；仅从工作区删除文件不能让旧 Secret 失效。
2. 通过 stdin 更新对应的 `lark-cli` profile。
3. 重新加载桥接服务并执行 `doctor --deep`。
4. 如果 Secret 进入 Git 历史，停止发布并清理历史；在清理完成前仍以“已泄露”处理。
5. 如果 Secret 出现在聊天、终端录屏或工单中，也应轮换，因为这些渠道不受 `.gitignore` 保护。

日志记录器会脱敏常见 Secret/token 字段；LaunchAgent 使用 `077` umask。日志仍可能包含项目路径、错误文本和任务元数据，不应上传到公共问题或公开仓库。
