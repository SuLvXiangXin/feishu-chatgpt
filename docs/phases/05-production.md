# 阶段 5：多机器人和生产运维

> 实现状态：多 profile supervisor、健康状态、macOS launchd、Windows 任务计划、SQLite 备份、跨平台 reload、优雅退出和故障退避已完成；机器睡眠/唤醒、Windows 真实端到端和恢复演练属于部署验收。

## 目标

支持多个飞书 App/profile，并使服务可长期运行、升级、恢复和审计。

## 工作包

### 1. 多 profile Supervisor

- 每个启用 profile 一个事件消费者。
- profile 独立健康状态、退避和错误预算。
- 单 profile 故障不阻塞其他机器人。
- 路由表禁止同一 profile 被多个消费者重复占用。

### 2. macOS 与 Windows 后台服务

- 提供 `launchd` 模板和安装/卸载命令。
- 提供 Windows Task Scheduler 启动器和安装、reload、状态、停止、卸载命令。
- 使用固定工作目录和最小环境变量。
- 检查电脑休眠、网络恢复和用户登出行为。
- 日志输出到受控目录并轮转。
- 升级时优雅停止，不使用 `kill -9`。

### 3. 健康与可观测性

- `feishu-codex status`：服务、profile、Codex、数据库和队列状态。
- 本地健康端点默认只绑定 loopback，或完全使用 CLI 查询。
- 指标：事件延迟、队列时间、turn 时间、失败率、重复事件、回复重试。
- 日志按 profile/project/thread/turn 关联，并默认脱敏。

### 4. 备份与恢复

- 定期备份配置和 SQLite。
- 不复制 App Secret 到项目备份。
- 验证从备份恢复项目到 thread 映射。
- thread 文件由 Codex 管理；记录 `CODEX_HOME` 恢复前提。
- 提供配置导出，默认隐藏 chat ID 和 open ID 的完整值。

### 5. 升级与兼容性

- 启动时记录但不自动升级 `lark-cli`、Codex 和桥接版本。
- 维护版本兼容矩阵。
- 更新前运行阶段 1 的协议契约测试。
- 数据库迁移支持备份和失败回滚。
- App Server schema 变化时优先使用当前 Codex 生成的 schema 验证。

### 6. 安全加固

- 文件权限限制配置、数据库和日志。
- 允许配置可访问的项目父目录集合。
- 为高风险项目使用独立操作系统用户或独立机器。
- 多租户场景使用不同飞书 App/profile 与独立服务实例。
- 定期审计 route、允许用户和长期未使用 thread。

### 7. 发布

- 语义化版本。
- 每次发布包含迁移说明和兼容矩阵。
- 构建产物固定依赖版本并生成校验和。
- 在测试机器人和测试项目完成 smoke test 后再升级正式实例。

## 测试

- 两个 profile 同时收发和一个 profile 故障隔离。
- `launchd` 与 Windows 任务计划崩溃重启、网络断开恢复、电脑唤醒。
- Windows npm `.cmd` shim、路径、文件 reload 和不支持目录 `fsync` 的兼容性。
- 数据库迁移失败回滚。
- 配置与状态备份恢复。
- 长时间运行、消息突发和日志轮转。

## 验收标准

- 至少两个机器人、五个项目群稳定运行。
- 任一 profile 认证失效不会影响其他 profile。
- 服务重启和机器重启后自动恢复，不重复执行历史写任务。
- 备份恢复演练通过。
- 升级流程可以在不丢失 thread 映射的情况下回滚。
