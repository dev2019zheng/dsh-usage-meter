# OpenCode Go 用量

## 功能

- 会话头部右侧 utilities 区显示一枚药丸，给出 OpenCode Go 三档额度的已用百分比：`5h`（滚动 5 小时）、周（每周一 00:00 UTC 重置）、月（每月 1 日 00:00 UTC 重置）。
- 药丸可展开查看每档的重置时间与剩余额度估算；估算公式 `monthlyUsd × share × (1 − percent/100)`，share 为 `0.2 / 0.5 / 1.0`，保留 2 位小数。
- Host 侧代理官方 `/zen/go/v1/usage`；`OPENCODE_GO_API_KEY` 只从进程环境读取，不写入文件、日志或响应体。
- 未配置密钥走 `no-key` 分支（HTTP 200 + `{ ok: false }`），客户端降级为占位药丸，不重试；上游 401 / 403 / 429 / 超时 / 异常按契约错误码映射。

当前版本（0.1.0）为骨架阶段：Host 路由已注册但只返回 `no-key`，头部只渲染占位药丸 `Go —`。

## 安装

1. 在 DSH 会话中用 `plugin_manager` 的 `install_bundle` 安装本目录（`target=/home/node/dsh-work/dsh-usage-meter`）；不要用 shell 复刻安装步骤。
2. 本插件零依赖、无安装脚本，安装时不应出现 `pendingBuilds`。
3. 需要重启时重启 DSH Web，再在「插件」页确认 `dsh-usage-meter` bundle 与 `usage-meter` 插件行均启用。
4. 打开任一会话，头部右侧出现药丸 `Go —` 即安装成功（占位文案）。

回滚：`set_plugin` 关闭 `usage-meter`，再 `remove_bundle` 移除 `dsh-usage-meter`；插件不写持久化数据。

## 限制

- 上游响应不含套餐信息，`plan.tier` 取配置（默认 `go`），`monthlyUsd` 由 tier 查表（10 / 40 / 20），不接受配置直填。
- 不展示 Decision / Embedding 模型的独立月限额；不对上游自动重试，`429` 仅把剩余等待时间交给前端提示。
- 估算基于月费份额，非官方计费口径；用量百分比以官方 `/usage` 为准。
- 仅支持 Web 平台，不提供移动端原生布局适配。
- 路线与字段以 [providers/opencode-go.md](providers/opencode-go.md)（v1）为唯一契约源；实现与契约冲突时改实现。
