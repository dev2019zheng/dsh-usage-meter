# dsh-usage-meter · MiniMax (M Plan) 契约 v1

同一份归一化 Schema（`docs/providers/opencode-go.md` §5）在这里只替换上游与额度语义；
路由、错误矩阵、密钥链、快照字段全部相同。`provider=minimax` 选择本实现。

## 1. 上游接口

- `GET https://api.minimaxi.com/v1/token_plan/remains`
- `Authorization: Bearer <sk-cp-...>`
- 无请求体；返回 JSON。

> 站点选择：`api.minimax.io` 对该 key 返回 401 `invalid api key (2049)`，`api.minimax.cn`
> 在本机（境外）连接超时，`api.minimaxi.com` 正常。端点可用配置 `endpoint` 覆盖。

### 1.1 响应要点（200）

```json
{
  "model_remains": [
    {
      "model_name": "general",
      "start_time": 1796980800000,
      "end_time": 1797076800000,
      "remains_time": 3600000,
      "current_interval_total_count": 100,
      "current_interval_usage_count": 1,
      "current_interval_remaining_percent": 99,
      "current_interval_status": 1,
      "weekly_start_time": 1796572800000,
      "weekly_end_time": 1797177600000,
      "current_weekly_total_count": 100,
      "current_weekly_usage_count": 0,
      "current_weekly_remaining_percent": 100,
      "current_weekly_status": 3
    }
  ],
  "base_resp": { "status_code": 0, "status_msg": "success" }
}
```

- 只看 `model_name === "general"`；其他行（如 `video`）属于独立计费面，本插件不聚合。
- **上游给的是剩余百分比**，归一化时取反：`used = 100 - remaining`，并夹到 0–100。
- `*_status` 的取值语义官方未记载（观测到 `1` 与 `3`），本实现不据此推断 `status`，
  两窗口都按百分比输出，`status` 恒为 `ok`。
- `base_resp.status_code !== 0` 视为 `invalid-payload`（非 2xx 走错误矩阵）。

## 2. 额度语义

| 桶 id | 标签 | 来源字段 | 重置时间 |
| --- | --- | --- | --- |
| `rolling` | 5 小时 | `current_interval_remaining_percent` | `end_time` |
| `weekly` | 本周 | `current_weekly_remaining_percent` | `weekly_end_time` |

- 没有月度桶：M Plan 的 `plan.monthlyUsd` 为 `0`，因此所有桶的 `remainingUsd` 为 `null`，
  面板不显示金额（不拿价格反推 token 额度）。
- 两个窗口各缺一 → `partial: true`，缺的那个桶 `percent: null`（UI 显示占位）。
- `model_remains` 缺失或没有 `general` 行 → `invalid-payload`。

## 3. 密钥

1. `MINIMAX_API_KEY`（或配置的 `apiKeyEnv`）
2. `/proc/1/environ` 同名变量
3. `~/.dsh/usage-meter/keys.json`（`0600`，只读）：
   ```json
   { "minimax": "sk-cp-..." }
   ```
   先按 provider id 取，再按变量名取；文件损坏视为不存在。
4. opencode `auth.json`（按 `sk-cp-` 前缀识别，兼容把 MiniMax key 写进 opencode 的场景）
5. `OPENCODE_AUTH_CONTENT`

缺失 → `no-key`（HTTP 200 类错误快照，`key.found: false`）。

## 4. 可用性上报

`GET /api/dsh-usage-meter/providers` 中 `minimax.available` 表示该链能否解析出密钥；
客户端只为 `available: true` 的 provider 渲染药丸，所以没配 key 时不会出现空壳 `MM —`。

## 5. Fixtures

- `fixtures/minimax-ok.json` — 两窗口齐全。
- `fixtures/minimax-partial.json` — 缺 5 小时窗口。
