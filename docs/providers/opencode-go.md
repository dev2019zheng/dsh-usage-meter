# dsh-usage-meter · API 契约与归一化模型

> 本文档是本插件**唯一契约源**。Host 侧代理、Client 侧会话头部组件、测试夹具三者以本文为准；实现与本文冲突时改实现，不由实现反向定义契约。
>
> 契约版本：`v1`（2026-12-11）。证据来源标注：`[实测]` = 本次真实请求/真实文件探测；`[官方文档]` = opencode.ai 文档原文；`[约定]` = 团队决策，无上游依据。

---

## 1. 上游接口（Upstream Contract）

### 1.1 请求

| 项 | 值 |
| --- | --- |
| Method | `GET`（`POST` 实测返回 `404`，不要尝试其他方法） |
| URL（契约主路径） | `https://opencode.ai/zen/go/v1/usage` |
| URL（官方文档路径，同一网关别名） | `https://opencode.ai/inference/go/v1/usage` |
| Header | `Authorization: Bearer $OPENCODE_GO_API_KEY` |
| Header | `accept: application/json` |
| Body | 无 |
| 超时 | `8000ms`（含 TLS/DNS），超时即 `timeout` 错误码 |
| 重试 | 不对上游自动重试；仅 `429` 时把剩余等待时间交给前端提示 |

`[实测]` 两条 URL 在无鉴权下的响应头与 body 完全一致（`HTTP/2 401`、`content-type: application/json`、`cf-placement`/`x-opencode-log-id`、`{"type":"error","error":{"type":"AuthError","message":"Unauthorized"}}`），判定为同一网关的两个入口。契约锁定 `/zen/go/v1/usage`（任务指定），`/inference/go/v1/usage` 仅作兼容备注；切换到文档路径不改变任何 schema。

### 1.2 响应（200）

```json
{
  "usage": {
    "rolling": { "status": "ok", "percent": 0, "resetsAt": "2026-12-11T18:30:00.000Z" },
    "weekly":  { "status": "ok", "percent": 12, "resetsAt": "2026-12-14T00:00:00.000Z" },
    "monthly": { "status": "ok", "percent": 25, "resetsAt": "2027-01-01T00:00:00.000Z" }
  }
}
```

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `usage` | object | 必需 |
| `usage.rolling` | object | 5 小时限额桶，键名固定为 `rolling`（不是 `fiveHour`/`5h`） |
| `usage.weekly` | object | 周限额桶 |
| `usage.monthly` | object | 月限额桶 |
| `<bucket>.status` | `"ok" \| "rate-limited"` | `rate-limited` 表示该桶额度已用尽；其他值按 `unknown` 容错 |
| `<bucket>.percent` | integer | **已用百分比**，`0`–`100`，整数；不是剩余百分比 |
| `<bucket>.resetsAt` | string | ISO 8601，UTC，带毫秒与 `Z`；5 小时窗口未开始时为「当前时间 + 5h」 |

`[官方文档]` 原文：`status` 为 `ok` 或 `rate-limited`；`percent` 为「How much of the limit is used, as a whole number from 0 to 100」；`resetsAt` 为 ISO 8601，且「Before the 5-hour window starts, `rolling` resets five hours from now」。

`[实测]` 200 样例（本机密钥）：rolling `0%`、weekly `12%`、monthly `25%`，三桶 `status` 均为 `ok`；`fixtures/usage-ok.json` 即该实测形状（`resetsAt` 为同形状脱敏值）。

### 1.3 响应（非 200）

错误体固定为 `{"type":"error","error":{"type":<string>,"message":<string>}}`。`[实测]` 401 体逐字节为
`{"type":"error","error":{"type":"AuthError","message":"Unauthorized"}}`（70 字节，无鉴权与伪造 Bearer 两种输入一致）。

---

## 2. 额度语义（Plan & Bucket Semantics）

### 2.1 套餐

`[官方文档]` 来源：`https://opencode.ai/docs/zh-cn/go`（实际落地页 `https://opencode.ai/docs/console/go/`）。

| tier 标识 | 套餐 | 价格 | 月度额度 `monthlyUsd` |
| --- | --- | --- | --- |
| `go` | Go | `$10/月` | `10` |
| `go-plus` | Go Plus | `$40/月` | `40` |
| `go-teams` | Go Teams | `$20/人/月` | `20` |

补充事实（影响估算口径，不影响 schema）：

- Go 与 Go Plus 另有 3/6/12 个月周期，分别便宜 5% / 7.5% / 10%（`$28.50` / `$55.50` / `$108`；`$114` / `$222` / `$432`）；**额度不随周期变化**，故 `monthlyUsd` 始终按上表月价。
- Go Teams 仅月付，每位成员各自独立额度；Service account 不覆盖。
- Decision / Embedding 模型的月度限额等于月费（Go `$10`、Go Plus `$40`、Go Teams `$15`），与本文 `monthlyUsd` 口径不同，插件不展示该类模型的单独限额。

`[约定]` 上游 `/usage` 响应**不含套餐信息**，`plan.tier` 由插件配置项 `plan` 决定，默认 `go`；`plan.monthlyUsd` 由 tier 查表得出，不接受配置直接覆写（避免与 tier 自相矛盾）。

### 2.2 三档桶与月度额度的关系

`[官方文档]` 原文：

- 5 小时限额 = 月度额度的 **20%**；窗口在首次使用时启动，持续 5 小时。
- 每周限额 = 月度额度的 **50%**；每周一 `00:00 UTC` 重置。
- 月度额度在每个计费周期的月份重置。

| bucket id | label | 占月度额度 | 折算金额（Go / Go Plus / Go Teams） |
| --- | --- | --- | --- |
| `rolling` | `5 小时` | 20% | `$2` / `$8` / `$4` |
| `weekly` | `本周` | 50% | `$5` / `$20` / `$10` |
| `monthly` | `本月` | 100% | `$10` / `$40` / `$20` |

### 2.3 剩余额度估算

```
bucketAllowanceUsd = monthlyUsd * share          // share: rolling 0.2 / weekly 0.5 / monthly 1.0
remainingUsd       = bucketAllowanceUsd * (1 - percent / 100)
```

- `percent` 取整到 2 位小数：`Math.round(x * 100) / 100`；不做货币符号拼接，符号由前端模板处理。
- `percent` 为 `null`（桶缺失/非法）时 `remainingUsd` 必须为 `null`，禁止用 `0` 冒充。
- 估算仅供参考：官方明确「每个模型月度限额不同」，`percent` 是按共同额度计费后的百分比，`remainingUsd` 是按套餐月价线性折算的近似值。

---

## 3. 密钥解析链与失败语义（Key Resolution）

按序尝试，**先命中先用**，任一环节命中即停止；全部未命中 → `no-key`。

| 序 | 来源 | `key.source` | 读取规则 |
| --- | --- | --- | --- |
| 1 | `process.env[apiKeyEnv]` | `env` | `apiKeyEnv` 默认 `OPENCODE_GO_API_KEY`；值 `trim()` 后为空视为未命中 |
| 2 | `/proc/1/environ` | `proc1-environ` | 按 `\0` 分隔读取，取 `apiKeyEnv=` 后的值；`trim()` 后为空视为未命中 |
| 3 | `$XDG_DATA_HOME/opencode/auth.json`，未设置 `XDG_DATA_HOME` 时 `~/.local/share/opencode/auth.json` | `auth-file` | 取顶层键 `opencode-go` 条目 |
| 4 | `process.env.OPENCODE_AUTH_CONTENT` | `auth-content` | 视为 auth.json 的 JSON 文本，取同样的 `opencode-go` 条目 |

关键事实与坑：

- `[实测]` 本机宿主进程 PID 1 的 environ 里存在 `OPENCODE_GO_API_KEY`（长度 51），而当前 shell 的 `process.env` 中没有：**bash 子进程不继承该变量，只有 PID 1 持有**。这是链路第 2 步存在的唯一理由；跳过它会导致「密钥明明配了却报 no-key」。
- `/proc/1/environ` 仅 Linux 可读；非 Linux 或不可读时静默跳过（不算错误）。
- `auth.json` 的 `opencode-go` 条目：主字段 `key`；容错依次读 `key` → `token` → `access_token`，条目本身是字符串时直接当作密钥。`[约定]` 该容错顺序写入契约，实现不得扩展其他字段名。
- 密钥只读不落盘：不得写入日志、不得进入归一化输出、不得回传给浏览器、不得写入缓存文件。日志中出现密钥即视为缺陷。
- 密钥来源以「首次命中」为准上报 `key.source`；不会合并多来源，也不做有效性预检（只有上游 401/403 才算无效）。
- `key.found=false` 时 `key.source=null`，且**不得发起上游请求**。

---

## 4. 错误矩阵（Error Matrix）

Host 代理对外路由（`[约定]`）：`GET /api/dsh-usage-meter/usage`，响应体恒为第 5 节 schema，`Content-Type: application/json`，`Cache-Control: no-store`。路由前缀以 DSH Host 路由注册惯例为准，可调整前缀；**路径末段 `/usage` 与响应 schema 不可变**，前缀变更须同步本文契约版本。

| `error.code` | Host HTTP | 触发条件 | 展示文案（中文，前端可直接用） |
| --- | --- | --- | --- |
| `no-key` | `200` | 四步链路全部未命中 | `未找到 OpenCode Go 密钥，请设置 OPENCODE_GO_API_KEY` |
| `upstream-401` | `401` | 上游 401（密钥缺失/无效/被撤销） | `密钥无效或已失效，请更新 OpenCode Go 密钥` |
| `upstream-403` | `403` | 上游 403（密钥有效但未被 Go 覆盖，如工作区无有效订阅） | `该密钥未开通 OpenCode Go，请检查订阅状态` |
| `upstream-429` | `429` | 上游 429（限流） | `请求过于频繁，请稍后重试`（若上游给了剩余秒数，消息追加「（约 N 秒后重试）」） |
| `timeout` | `504` | 上游 8s 内未响应 | `连接 OpenCode 超时，稍后将自动重试` |
| `upstream-error` | `502` | 上游 5xx、连接失败、TLS/网络错误、非 200/401/403/429 的其他状态 | `OpenCode 服务异常，请稍后重试` |
| `invalid-payload` | `502` | 上游 200 但 body 非 JSON、缺 `usage`、三桶全不可解析 | `OpenCode 返回了无法识别的数据` |

设计决策（`[约定]`，避免下游误判）：

- `no-key` 用 `200` 而非 `401`：它是「未配置」这一正常 UI 分支，不该触发浏览器的 401 处理与自动重试风暴；`401` 只留给「上游明确拒绝该密钥」。
- 上游 401 → `401`、403 → `403`、429 → `429` 原样透传状态码，便于前端区分「换密钥」「开订阅」「等待」三种动作。
- `upstream-error` 与 `invalid-payload` 同为 `502`：前者是网络/服务端问题，后者是契约破坏，靠 `code` 区分。
- 错误时 `buckets` 为空数组、`ok=false`；唯一例外是 `stale` 命中缓存（见 5.2）。
- `error.message` 必须是上表**固定文案**（含 429 的动态后缀规则），便于快照测试；上游原始 message 只进 Host 日志，不进响应。

---

## 5. 归一化输出 Schema

### 5.1 结构

```ts
type BucketId = "rolling" | "weekly" | "monthly";

interface NormalizedBucket {
  id: BucketId;
  label: string;              // "5 小时" | "本周" | "本月"
  percent: number | null;     // 已用百分比 0-100，null = 未知
  status: "ok" | "rate-limited" | "unknown";
  resetsAt: string | null;    // ISO 8601 UTC，null = 未知
  remainingUsd: number | null; // 2 位小数，null = 无法估算
}

interface NormalizedUsage {
  ok: boolean;                // 三桶齐全合法且无 error
  fetchedAt: string;          // ISO 8601 UTC，本次成功取数时间（stale 时为缓存写入时间）
  stale: boolean;             // true = 本次上游失败，返回的是上次成功缓存
  partial: boolean;           // true = 至少一桶缺失/非法，但其余可用
  key: { found: boolean; source: "env" | "proc1-environ" | "auth-file" | "auth-content" | null };
  plan: { tier: "go" | "go-plus" | "go-teams"; monthlyUsd: 10 | 40 | 20 };
  buckets: NormalizedBucket[]; // 固定 3 项、固定顺序 rolling→weekly→monthly（错误时为空数组）
  error: { code: string; message: string } | null;
}
```

### 5.2 状态位判定

| 字段 | 规则 |
| --- | --- |
| `ok` | `error === null` 且 `partial === false`。`stale` 命中缓存时 `ok` 仍为 `false`（当前数据已过期） |
| `partial` | `usage` 存在但至少一桶缺失/非法（`percent` 非 0–100 整数、`resetsAt` 非可解析 ISO、`status` 非白名单）。缺失桶保留占位项：`percent=null`、`status="unknown"`、`resetsAt=null`、`remainingUsd=null` |
| `stale` | 上游调用失败（任意错误码）但存在上一次成功缓存 → `stale=true`、`ok=false`、`error` 填本次失败码、`buckets` 填缓存值、`fetchedAt` 填缓存写入时间。无缓存则 `stale=false`、`buckets=[]`。**v1 修订（2026-12-11）**：TTL 内的成功缓存本就不会触发上游调用，故不额外判 `cache.storedAt`；判据仅为「缓存存在」，缓存新鲜度由 `fetchedAt` 表达 |
| 缓存 TTL | `60s`：TTL 内重复请求直接复用成功结果（`stale=false`），不打上游 |
| `fetchedAt` | 恒为成功取数时刻；`no-key` 场景为请求时刻（无取数发生），仍输出合法 ISO 串便于前端渲染 |

### 5.3 示例对象

成功（对应 `fixtures/usage-ok.json`，`plan=go`）：

```json
{
  "ok": true,
  "fetchedAt": "2026-12-11T13:30:44.000Z",
  "stale": false,
  "partial": false,
  "key": { "found": true, "source": "proc1-environ" },
  "plan": { "tier": "go", "monthlyUsd": 10 },
  "buckets": [
    { "id": "rolling", "label": "5 小时", "percent": 0,  "status": "ok", "resetsAt": "2026-12-11T18:30:00.000Z", "remainingUsd": 2 },
    { "id": "weekly",  "label": "本周",   "percent": 12, "status": "ok", "resetsAt": "2026-12-14T00:00:00.000Z", "remainingUsd": 4.4 },
    { "id": "monthly", "label": "本月",   "percent": 25, "status": "ok", "resetsAt": "2027-01-01T00:00:00.000Z", "remainingUsd": 7.5 }
  ],
  "error": null
}
```

部分缺失（对应 `fixtures/usage-partial.json`，缺 `monthly`）：

```json
{
  "ok": false,
  "fetchedAt": "2026-12-11T13:30:44.000Z",
  "stale": false,
  "partial": true,
  "key": { "found": true, "source": "auth-file" },
  "plan": { "tier": "go", "monthlyUsd": 10 },
  "buckets": [
    { "id": "rolling", "label": "5 小时", "percent": 45,  "status": "ok",           "resetsAt": "2026-12-11T19:05:00.000Z", "remainingUsd": 1.1 },
    { "id": "weekly",  "label": "本周",   "percent": 100, "status": "rate-limited", "resetsAt": "2026-12-14T00:00:00.000Z", "remainingUsd": 0 },
    { "id": "monthly", "label": "本月",   "percent": null, "status": "unknown",     "resetsAt": null, "remainingUsd": null }
  ],
  "error": null
}
```

失败（`no-key`）：

```json
{
  "ok": false,
  "fetchedAt": "2026-12-11T13:30:44.000Z",
  "stale": false,
  "partial": false,
  "key": { "found": false, "source": null },
  "plan": { "tier": "go", "monthlyUsd": 10 },
  "buckets": [],
  "error": { "code": "no-key", "message": "未找到 OpenCode Go 密钥，请设置 OPENCODE_GO_API_KEY" }
}
```

---

## 6. Fixtures

目录：`dsh-usage-meter/fixtures/`。全部为**上游原始形状**（非归一化），除 `normalized-ok.json` 明确标注为归一化样例。

| 文件 | 内容 | 用途 | 来源 |
| --- | --- | --- | --- |
| `usage-ok.json` | 三桶齐全，`0%` / `12%` / `25%`，全 `ok` | 成功路径、`plan` 三档换算断言 | `[实测]` 形状，`resetsAt` 脱敏 |
| `usage-partial.json` | 缺 `monthly`；`weekly` 为 `rate-limited` + `100%` | `partial=true`、占位桶、`rate-limited` 高亮 | `[约定]` 由官方字段合法组合 |
| `error-401.json` | `{"type":"error","error":{"type":"AuthError","message":"Unauthorized"}}` | 401 映射、错误体解析 | `[实测]` 逐字节 |
| `error-403.json` | `{"type":"error","error":{"type":"EntitlementError","message":"OpenCode Go subscription required."}}` | 403 映射 | `[官方文档]` 原文样例 |
| `normalized-ok.json` | 5.3 节成功示例对象 | Client 渲染测试、schema 快照 | `[约定]` 归一化 |

一致性要求：修改任一 fixture 必须同步本文对应小节与断言；fixture 字段名不得出现上游不存在的字段（`fiveHour`、`used`、`limit` 之类一律禁止）。
