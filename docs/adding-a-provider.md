# 新增一个套餐 Provider

目标：加 MiniMax / Kimi / ZCode / DeepSeek 官方等套餐时，**只动 provider 层**，路由、药丸、面板、缓存、错误矩阵全部复用。

## 0. 先确认三件事

| 项 | 要求 | 不满足怎么办 |
| --- | --- | --- |
| 用量接口 | 有稳定的 HTTP 接口能返回「周期 + 已用 + 重置时间」 | 只能做本地估算，写进 docs 标注 `[约定]`，不得伪装成上游事实 |
| 凭证位置 | 环境变量 / 官方 CLI 的 auth 文件，二选一可读 | 需要用户手动粘贴的，先做配置字段，不做隐式抓取 |
| 额度语义 | 周期是滚动窗口还是自然周期；额度单位是金额还是 token | 在 provider 文档里写清，归一化时换算成 percent |

## 1. 登记元数据

编辑 `lib/providers.mjs`，把条目从 `PLANNED_PROVIDERS` 移进 `PROVIDERS`：

```js
'minimax': {
  id: 'minimax',
  label: 'MiniMax',
  vendor: 'MiniMax',
  implemented: true,            // 实现完成前保持 false
  endpoint: 'https://api.minimax.chat/v1/usage',
  apiKeyEnv: 'MINIMAX_API_KEY',
  defaultPlan: 'standard',
  plans: {
    standard: { label: 'Standard', monthlyUsd: 0 },   // 金额未知就填 0，UI 不显示估算
  },
  buckets: [
    { id: 'rolling', label: '5 小时', share: 0.2 },
    { id: 'weekly', label: '本周', share: 0.5 },
    { id: 'monthly', label: '本月', share: 1 },
  ],
  docs: 'docs/providers/minimax.md',
},
```

`implemented: false` 时该 provider 出现在 `/providers` 响应里但**不可选**；`resolveProvider()` 只回落到默认项。

## 2. 实现三件事（`lib/usage.mjs`）

1. **凭证链** — 复用 `resolveKey` 的结构：`env → 官方 auth 文件 → 环境内的整块 JSON`。新增 provider 时把 auth 文件名与 JSON key 做成 provider 字段，不要新写一套 IO。
2. **上游调用** — 复用 `fetchUsage` 的超时/状态码映射：`401/403/429/5xx/timeout` 必须落到既有七码，不新增错误码。
3. **归一化** — 输出既有快照形状：

```js
{
  ok: true,
  provider: 'minimax',
  plan: { tier: 'standard', monthlyUsd: 0 },
  buckets: [{ id, label, percent, resetsAt, remainingUsd }],
  key: { found: true, source: 'env' },
  fetchedAt: '2026-12-11T14:48:00.000Z',
  stale: false,
}
```

字段缺一不可；`percent` 必须是 0–100 的有限数或 `null`（未知），不允许字符串。

## 3. 契约与测试

- 新建 `docs/providers/<id>.md`：上游地址、请求头、响应样例、字段映射、错误矩阵、限额语义、证据标注（`[实测]` / `[官方文档]` / `[约定]`）。
- 在 `tests/host.test.mjs` 的 drift-guard 里加该 provider 的常量比对（endpoint / apiKeyEnv / buckets / plans）。
- 加至少 3 个用例：正常快照、上游 401、payload 结构异常。
- 夹具放 `fixtures/<provider>-*.json`，**必须脱敏**：不得包含真实 token、账号 id、邮箱。

## 4. 选择与展示

- 配置 `provider: <id>` 即切换；未知 id 回落默认，不报错。
- 药丸与面板读快照的 `provider` 与 `plan.tier`；多 provider 并列展示属于 v2，当前一次只展示一个。
- 不要把 provider 名称硬编码进 `client.js` 的文案键；档位名走 `locale/*.json` 的 `plan.<tier>`，缺键时回落到 tier 原文。

## 5. 自检清单

- [ ] `/providers` 里出现新条目，`implemented=true`
- [ ] 切 `provider` 后 `/usage` 返回新厂商数据，形状不变
- [ ] 401 / 429 / 超时分别映射到 401 / 429 / 504
- [ ] 响应体与日志中 grep 不到密钥
- [ ] `node --test tests/*.mjs` 全绿
- [ ] `docs/providers/<id>.md` 与实现一致，标注了证据来源
