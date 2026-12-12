# dsh-usage-meter

DSH Web 插件：在会话头部显示**套餐用量与额度**。一个厂商一枚药丸（`Go 25%`、`MM 1%`），点开看各时间窗的已用百分比与重置倒计时；Host 侧代理官方用量接口，密钥只读、不落盘。

架构按 **provider（套餐厂商）** 分层，不绑定单一厂商：新增 MiniMax / Kimi / ZCode / DeepSeek 官方套餐时，只需加一个 provider 描述 + 一份实现，UI 与路由不动。

## 支持矩阵

| Provider | id | 状态 | 说明 |
| --- | --- | --- | --- |
| OpenCode Go / Go Plus / Go Teams | `opencode-go` | ✅ 已实现 | 三档额度，上游 `/zen/go/v1/usage` |
| MiniMax（M Plan） | `minimax` | ✅ 已实现 | 5 小时 / 本周两档，上游 `/v1/token_plan/remains` |
| Kimi（Moonshot） | `kimi` | ⏳ 规划 | 按会员周期额度计 |
| ZCode（Z.ai Coding Plan） | `zcode` | ⏳ 规划 | 按 Coding Plan 额度计 |
| DeepSeek 官方 | `deepseek` | ⏳ 规划 | 官方余额 / 用量接口 |

规划项登记在 `lib/providers.mjs` 的 `PLANNED_PROVIDERS`，不进路由，不会被误选。

## 功能

- 组合器底行药丸：每个已配置密钥的 provider 一枚，形如「厂商 logo + 25%」；颜色按 60% / 85% 阈值分级。
  - OpenCode 用官方 mark（[icons/opencode-go.svg](icons/opencode-go.svg)），以 CSS mask 渲染，跟随文字色；
  - MiniMax 用官方 favicon（[icons/minimax.png](icons/minimax.png)），按原色方块显示；
  - 拉不到图标时退回文字缩写（`Go` / `MM`），不足以影响读数。
- 展开面板：每档「已用百分比 + 距重置时间 + 约剩余金额」。
- Host 代理上游用量（同源校验，跨源 403）：
  - `GET /api/dsh-usage-meter/usage?provider=<id>` — 归一化快照（60s 缓存，in-flight 合并）；缺省用默认 provider，未知 id 返回 400
  - `POST /api/dsh-usage-meter/refresh?provider=<id>` — 强制刷新
  - `GET /api/dsh-usage-meter/providers` — provider 注册表 + 各自 `available`、`icon`（图标 URL）与 `monoIcon`（只含 id 与变量名，无密钥）
  - `GET /api/dsh-usage-meter/icon?provider=<id>` — 内置 logo 字节（`image/svg+xml` / `image/png`，`max-age=86400`）
- 密钥来源：环境变量 → `/proc/1/environ` → `~/.dsh/usage-meter/keys.json`（可选，`0600`，按 provider id 取值）→ opencode `auth.json`。插件只读，不写入文件、日志或响应体。
- 失败降级：`no-key` / `401` / `403` / `429` / `timeout` / `upstream-error` / `invalid-payload` 七码；有缓存时返回 `stale=true` 的上次成功快照。

契约：[docs/providers/opencode-go.md](docs/providers/opencode-go.md)、[docs/providers/minimax.md](docs/providers/minimax.md)。
扩展指南：[docs/adding-a-provider.md](docs/adding-a-provider.md)。

## 安装

在 DSH 会话中用 `plugin_manager`（不要用 shell 复刻安装步骤）：

1. `install_bundle`，`target=/home/node/dsh-work/dsh-usage-meter`。
2. 零 `dependencies`、无安装脚本，`pendingBuilds` 应为空。
3. `list_bundles` 确认 bundle `dsh-usage-meter` 与行 `usage-meter` 均为启用状态。
4. 刷新 GUI，打开任一会话：组合器底行出现 `Go <n>%`（MiniMax 配置了密钥时再出现 `MM <n>%`），点击展开明细。

## 配置字段

bundle 的 `cordis.patch.yml` 行 `config:` 支持以下字段，全部可省略：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `provider` | `opencode-go` | 套餐厂商 id；未知值回落默认 provider，不报错。 |
| `plan` | provider 默认（`go`） | 套餐档位：`go` / `go-plus` / `go-teams`，决定月度额度基准（$10 / $40 / $20）。未知值回落默认档；不接受直接填金额。 |
| `apiKeyEnv` | provider 默认（`OPENCODE_GO_API_KEY` / `MINIMAX_API_KEY`） | 读取密钥的环境变量名；仍按四步链回落 `/proc/1/environ` → `~/.dsh/usage-meter/keys.json` → `auth.json` → `OPENCODE_AUTH_CONTENT`。 |
| `refreshMs` | `60000` | 成功快照缓存 TTL（毫秒），范围内收敛到 5s–15min。 |
| `timeoutMs` | `8000` | 上游请求预算（毫秒），超时映射 `timeout`。 |
| `endpoint` | provider 默认 | 自定义上游用量地址，仅接受绝对 `http(s)` URL；非法值静默回落官方地址。 |

示例：

```yaml
- id: usage-meter
  name: 'dsh-usage-meter'
  config:
    provider: opencode-go
    plan: go
    refreshMs: 60000
    timeoutMs: 8000
```

## 验证方式

```sh
# 1. 进程内直连（需带公网 Host 以通过同源校验）
curl -s -H 'Host: dsh.cationapp.com' -H 'Origin: https://dsh.cationapp.com' \
  http://127.0.0.1:3083/api/dsh-usage-meter/usage | head -c 800
# 期望：ok=true，三个 bucket（rolling/weekly/monthly），body 内无密钥

# 2. provider 注册表
curl -s -H 'Host: dsh.cationapp.com' \
  http://127.0.0.1:3083/api/dsh-usage-meter/providers | head -c 400
# 期望：default=opencode-go，providers[0].implemented=true，无密钥字段

# 3. 跨源必须拒绝
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: dsh.cationapp.com' \
  -H 'Origin: https://evil.example' http://127.0.0.1:3083/api/dsh-usage-meter/usage
# 期望：403

# 4. 强制刷新
curl -s -X POST -H 'Host: dsh.cationapp.com' -H 'Origin: https://dsh.cationapp.com' \
  http://127.0.0.1:3083/api/dsh-usage-meter/refresh | head -c 400
```

GUI 侧：打开会话 → 头部出现 `Go <n>%` → 点击展开面板，核对各档百分比与上游一致。

## 回滚

1. `plugin_manager` `set_plugin`，`target=usage-meter`、`enabled=false`：立即停用插件行。
2. `remove_bundle`，`target=dsh-usage-meter`：移除 bundle 记录。
3. 删除 `/home/node/dsh-work/dsh-usage-meter/` 即完全回到安装前状态；本插件不写任何持久化数据。

## 已知限制

- 只支持 Web 平台；不提供移动端原生布局适配。
- 上游无套餐字段，`plan.tier` 由配置决定，`monthlyUsd` 按档位查表，不接受配置直填金额。
- 剩余金额为估算值：`monthlyUsd × share × (1 − percent/100)`，非账单口径。
- 上游失败不自动重试；`429` 仅提示 `Retry-After`。
- 不展示 Decision / Embedding 模型的独立月限额。
- 同源校验比较 `Origin` 主机与请求 `Host`：从容器内 curl 直连 127.0.0.1 时需显式带公网 `Host`，否则按跨源 403 处理（GUI 内不受影响）。

## 开发校验

```sh
node --check index.js && node --check client.js && node --check lib/usage.mjs && node --check lib/providers.mjs
node --test tests/host.test.mjs && node --test tests/client.test.mjs
node --test tests/verify-host.mjs && node --test tests/verify-client.mjs
```

`tests/host.test.mjs` 含一条 **drift-guard**：`lib/providers.mjs` 的元数据必须与 `lib/usage.mjs` 的常量逐项一致，改一处忘另一处会直接红。
