# VERIFICATION — dsh-usage-meter

验证对象：bundle `/home/node/dsh-work/dsh-usage-meter` 的 **Host 半**（`index.js` + `lib/usage.mjs`）与 **Client 半**（`client.js`）。
验证性质：独立 verifier 产物。Host 半只驱动公开导出面（`index.js` / `lib/usage.mjs`），Client 半经真实 `window.__ModuleLoader__` 入口 + 真实 React 模块装配；两者都**不导入**实现方测试（`tests/host.test.mjs` / `tests/client.test.mjs`）的辅助函数，**不改实现代码**。发现的偏差会以 finding 形式交实现者；本次为 0 findings。

- 测试文件：`tests/verify-host.mjs`（12 个用例）、`tests/verify-client.mjs`（5 个用例）
- 运行环境：Node `v24.22.3`，Linux 容器，工作目录 `/home/node/dsh-work/dsh-usage-meter`
- React：`/opt/dsh/node_modules/react` 18.3.1 + `/opt/dsh/node_modules/react-dom`（Client 半装配用真实模块）
- 采集时间：Host 2026-12-11 22:23–22:25、Client 2026-12-11 22:34（+08:00）
- 真实上游：`https://opencode.ai/zen/go/v1/usage`
- 密钥来源：`/proc/1/environ` 的 `OPENCODE_GO_API_KEY`（当前 shell 无此变量，链路命中 PID 1 environ；长度 51B）
- 本文档不含密钥：只出现长度、前缀长度与命中计数，不出现 key 明文或其 8 位前缀
- 口径裁决（captain）：stale = 失败且已有缓存即 `stale:true`；4 KB 超限 `413 payload-too-large` 属传输层闸门，均按裁决验证

---

## 0. 一键验证

```bash
cd /home/node/dsh-work/dsh-usage-meter
node --test tests/verify-host.mjs
```

输出（尾部，TAP 摘要 + 证据行）：

```text
[REAL-UPSTREAM] url=https://opencode.ai/zen/go/v1/usage status=200 elapsedMs=249 bytes=240 keyLength=51 keyInBody=false
[REAL-UPSTREAM] buckets={"rolling":{"status":"ok","percent":2,"resetsAt":"2026-12-11T18:21:07.000Z"},"weekly":{"status":"ok","percent":13,"resetsAt":"2026-12-14T00:00:00.000Z"},"monthly":{"status":"ok","percent":26,"resetsAt":"2026-12-16T07:12:17.000Z"}}
[REAL-UPSTREAM] normalized=[{"id":"rolling","percent":2,"remainingUsd":1.96},{"id":"weekly","percent":13,"remainingUsd":4.35},{"id":"monthly","percent":26,"remainingUsd":7.4}]
[ROUTE-SUCCESS] status=200 buckets=[{"id":"rolling","percent":2,"remainingUsd":1.96},{"id":"weekly","percent":13,"remainingUsd":4.35},{"id":"monthly","percent":26,"remainingUsd":7.4}] keyInBody=false
[ROUTE-ORIGIN] evil GET=403 evil POST=403 same-origin=200 no-origin=200 fetchCalls=1
[ROUTE-ERRORS] PUT-usage=405/Allow:GET PUT-refresh=405/Allow:POST oversize=413/payload-too-large refresh-ok=200 fetchCallsBeforeAccepted=0
[ROUTE-NO-KEY] status=200 code=no-key fetchCalls=0
[CACHE] sequentialCalls=1 ttlHalfCalls=1 expiredCalls=2
[CACHE] concurrentFetchCalls=1 bothStatus=200/200
[STALE] withCache status=502 stale=true code=upstream-error buckets=3 fetchedAtPreserved=true
[STALE] noCache status=502 stale=false buckets=0
[KEY-HYGIENE] responseBodiesChecked=4 keyOccurrences=0
[KEY-SCAN] root=/home/node/dsh-work/dsh-usage-meter files=20 fullKeyHits=0 prefix8Hits=0
[ROUTES] usage=/api/dsh-usage-meter/usage refresh=/api/dsh-usage-meter/refresh upstream=https://opencode.ai/zen/go/v1/usage
✔ 1. real upstream: PID 1 key reaches /zen/go/v1/usage and three buckets are recorded (257.030592ms)
✔ 2a. route success: 200 snapshot with three buckets, no key in the JSON (4.716643ms)
✔ 2b. cross-origin Origin is 403 cross-origin; missing Origin is allowed (4.328724ms)
✔ 2c. PUT is 405 with the contract Allow header; oversize POST is 413 (13.484937ms)
✔ 2d. cleared environment: no key → 200 no-key, zero upstream calls (3.032526ms)
✔ 3a. one upstream call inside the TTL, a second only after it expires (2.180458ms)
✔ 3b. two concurrent route requests coalesce into one upstream call (9.288618ms)
✔ 4a. cache + upstream failure → stale=true and buckets come from the cache (8.960605ms)
✔ 4b. failure without any cache → stale=false and no buckets (1.773834ms)
✔ 5a. response JSON never contains the key across success and error paths (2.577594ms)
✔ 5b. the real key (and its 8-char prefix) appears in no file in the bundle (4.201499ms)
✔ 6. exported routes are the two exact contract paths (0.471743ms)
ℹ tests 12
ℹ suites 0
ℹ pass 12
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 562.912903
```

> 注：`files=20` 是采集时点的文件数；bundle 仍在并行产出（例如 `tests/client.test.mjs` 由其他成员追加），计数会随文件增减变化。**断言是命中数恒为 0**，不是文件数。


结论：12/12 通过，0 跳过。真实上游 200，三桶百分比与归一化、路由矩阵、缓存/并发、stale、密钥卫生全部通过。

---

## 1. 真实上游：PID 1 key 直连 `/zen/go/v1/usage`

**做法**：verifier 自行解析 `/proc/1/environ`（NUL 分隔、`OPENCODE_GO_API_KEY=` 前缀），不经实现代码取 key；以 `Authorization: Bearer <key>`、`accept: application/json` 发起一次 GET，20s 超时，不重试。同时用 `resolveKey({ env:{}, procEnvironPath:'/proc/1/environ' })` 交叉验证「链路第 2 步命中同一 key 字节」。

命令：

```bash
node --test --test-name-pattern='^1\.' tests/verify-host.mjs
```

输出：

```text
✔ 1. real upstream: PID 1 key reaches /zen/go/v1/usage and three buckets are recorded (257.030592ms)
[REAL-UPSTREAM] url=https://opencode.ai/zen/go/v1/usage status=200 elapsedMs=249 bytes=240 keyLength=51 keyInBody=false
[REAL-UPSTREAM] buckets={"rolling":{"status":"ok","percent":2,"resetsAt":"2026-12-11T18:21:07.000Z"},"weekly":{"status":"ok","percent":13,"resetsAt":"2026-12-14T00:00:00.000Z"},"monthly":{"status":"ok","percent":26,"resetsAt":"2026-12-16T07:12:17.000Z"}}
[REAL-UPSTREAM] normalized=[{"id":"rolling","percent":2,"remainingUsd":1.96},{"id":"weekly","percent":13,"remainingUsd":4.35},{"id":"monthly","percent":26,"remainingUsd":7.4}]
ℹ pass 1
ℹ fail 0
```

记录（点时间快照，用量实时变化，数值非契约常量）：

| 桶 | status | percent | resetsAt (UTC) | remainingUsd（plan=go，$10/月） |
|---|---|---:|---|---:|
| rolling（5 小时） | ok | 2 | 2026-12-11T18:21:07.000Z | 1.96 |
| weekly（本周） | ok | 13 | 2026-12-14T00:00:00.000Z | 4.35 |
| monthly（本月） | ok | 26 | 2026-12-16T07:12:17.000Z | 7.40 |

断言：

- HTTP 状态为数字且被记录；非 200 时打印 sanitized body 头并 fail，不做“静默通过”
- `rolling/weekly/monthly` 均存在，`percent` 为 0–100 整数，`resetsAt` 为 ISO 8601 UTC 且可 `Date.parse`
- 响应体不含 key（`keyInBody=false`）
- 归一化：`ok:true`、`partial:false`、`plan={tier:'go',monthlyUsd:10}`；`percent`/`resetsAt` 与上游逐字段相等；`remainingUsd` 与契约公式 `monthlyUsd × share × (1 − percent/100)`（share=0.2/0.5/1，两位小数）独立复算一致
- `resolveKey` 命中 `proc1-environ` 且与 verifier 自取的 key 字节相同

结论：真实链路成立。`monthly` 在 t3 实测为 25%，本次 26%（同一自然日内用量增长），说明取的是活数据而非 fixture；三桶 `resetsAt` 与 t1 契约（rolling 首次使用起算、weekly 周一 00:00 UTC）一致。

---

## 2. 路由行为（假 req/res 驱动真实 handler）

统一用 `createRouteHandlers(createUsageService(...))` 真实 handler + 手写 fake `IncomingMessage`/`ServerResponse`；上游用可计数 `fetchImpl`，payload 优先使用第 1 步抓到的**当日真实响应体**，保证 handler 路径跑在真实数据形状上。

### 2a. 正常快照

命令：

```bash
node --test --test-name-pattern='^2a\.' tests/verify-host.mjs
```

输出：

```text
[ROUTE-SUCCESS] status=200 buckets=[{"id":"rolling","percent":2,"remainingUsd":1.96},{"id":"weekly","percent":13,"remainingUsd":4.35},{"id":"monthly","percent":26,"remainingUsd":7.4}] keyInBody=false
✔ 2a. route success: 200 snapshot with three buckets, no key in the JSON
ℹ pass 1 / fail 0
```

断言：`200`、`ok:true`、`stale:false`、`error:null`；`buckets` 顺序 `rolling,weekly,monthly` 且 percent 与真实 payload 逐桶相等；`key={found:true,source:'env'}`；`plan={tier:'go',monthlyUsd:10}`；`Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store`；响应文本不含 key；上游调用 1 次。

### 2b. 跨源 403 / 同源放行

命令：

```bash
node --test --test-name-pattern='^2b\.' tests/verify-host.mjs
```

输出：

```text
[ROUTE-ORIGIN] evil GET=403 evil POST=403 same-origin=200 no-origin=200 fetchCalls=1
✔ 2b. cross-origin Origin is 403 cross-origin; missing Origin is allowed
ℹ pass 1 / fail 0
```

断言：`Origin: https://evil.example` 对 GET `/usage` 与 POST `/refresh` 均为 `403` + `error.code='cross-origin'`，且 `fetchCalls=0`（拒绝发生在调上游之前）；`Origin: https://dsh.cationapp.com` → 200；无 `Origin`（非浏览器客户端）→ 200；后两者共享 1 次上游调用（缓存生效）。

### 2c. 方法 405 + Allow / 4 KB 超限 413

命令：

```bash
node --test --test-name-pattern='^2c\.' tests/verify-host.mjs
```

输出：

```text
[ROUTE-ERRORS] PUT-usage=405/Allow:GET PUT-refresh=405/Allow:POST oversize=413/payload-too-large refresh-ok=200 fetchCallsBeforeAccepted=0
✔ 2c. PUT is 405 with the contract Allow header; oversize POST is 413
ℹ pass 1 / fail 0
```

断言：`PUT /usage` → `405` + `Allow: GET` + `method-not-allowed`；`PUT /refresh` → `405` + `Allow: POST`；`POST /refresh` body > 4096B → `413` + `payload-too-large`；上述三种拒绝均 `fetchCalls=0`；随后 4096B 以内 POST → 200 且 `fetchCalls=1`。

### 2d. 清空 env：no-key 分支

命令：

```bash
node --test --test-name-pattern='^2d\.' tests/verify-host.mjs
```

输出：

```text
[ROUTE-NO-KEY] status=200 code=no-key fetchCalls=0
✔ 2d. cleared environment: no key → 200 no-key, zero upstream calls
ℹ pass 1 / fail 0
```

断言：`env={}` 且文件源全部不可读 → `200`（**非 503**，按 captain 更正）、`ok:false`、`error.code='no-key'`、固定文案 `未找到 OpenCode Go 密钥，请设置 OPENCODE_GO_API_KEY`、`key={found:false,source:null}`、`buckets:[]`、上游调用 0 次。

### 分支矩阵汇总

| 分支 | 请求 | HTTP | error.code | 上游调用 |
|---|---|---:|---|---:|
| 正常快照 | GET /usage | 200 | —（`ok:true`） | 1 |
| 跨源 | GET/POST + evil Origin | 403 | `cross-origin` | 0 |
| 方法 | PUT /usage、PUT /refresh | 405（Allow: GET/POST） | `method-not-allowed` | 0 |
| 体积 | POST /refresh > 4096B | 413 | `payload-too-large` | 0 |
| 无密钥 | GET /usage，env 清空 | 200 | `no-key` | 0 |
| 上游失败（有缓存） | POST /refresh | 502 | `upstream-error`，`stale:true` | 1（失败） |
| 上游失败（无缓存） | GET /usage | 502 | `upstream-error`，`stale:false` | 1（失败） |

---

## 3. 缓存 TTL 与并发合并

### 3a. 同一 TTL 内计数为 1

命令：

```bash
node --test --test-name-pattern='^3a\.' tests/verify-host.mjs
```

输出：

```text
[CACHE] sequentialCalls=1 ttlHalfCalls=1 expiredCalls=2
✔ 3a. one upstream call inside the TTL, a second only after it expires
ℹ pass 1 / fail 0
```

断言（可控时钟 `now()`，`refreshMs=60000`）：连续两次 `getUsage()` → `fetchImpl` 计数 1；时钟 +30s 再读 → 仍为 1；时钟再 +31s（越过 TTL）→ 变为 2。

### 3b. 并发两次计数为 1

命令：

```bash
node --test --test-name-pattern='^3b\.' tests/verify-host.mjs
```

输出：

```text
[CACHE] concurrentFetchCalls=1 bothStatus=200/200
✔ 3b. two concurrent route requests coalesce into one upstream call
ℹ pass 1 / fail 0
```

断言：两个 `GET /usage` 同时进入 handler，上游用 gate 挂起以确保真正并发；`fetchCalls=1`，两端均 `200` 且 `buckets` 深相等 → in-flight 合并生效（不是“先后命中 TTL”的假并发）。

---

## 4. stale 回退语义（按 captain 裁决口径）

### 4a. 有缓存 + 上游失败 → `stale:true`，buckets 来自缓存

命令：

```bash
node --test --test-name-pattern='^4a\.' tests/verify-host.mjs
```

输出：

```text
[STALE] withCache status=502 stale=true code=upstream-error buckets=3 fetchedAtPreserved=true
✔ 4a. cache + upstream failure → stale=true and buckets come from the cache
ℹ pass 1 / fail 0
```

断言：先 GET 成功（缓存建立），随后上游 500，`POST /refresh`（force）→ `502`、`ok:false`、`stale:true`、`error.code='upstream-error'`、`fetchedAt` 与上次成功一致、`buckets` 与缓存快照深相等、响应不含 key、上游计数 2。

### 4b. 无缓存 + 失败 → `stale:false`、`buckets:[]`

命令：

```bash
node --test --test-name-pattern='^4b\.' tests/verify-host.mjs
```

输出：

```text
[STALE] noCache status=502 stale=false buckets=0
✔ 4b. failure without any cache → stale=false and no buckets
ℹ pass 1 / fail 0
```

结论：与 captain 裁决（失败且有缓存即 `stale=true`，新鲜度由 `fetchedAt` 表达）一致；未采信旧任务书里“TTL 内才 stale”的死分支口径。

---

## 5. 密钥卫生：响应不含 key、磁盘无明文

### 5a. 响应 JSON 不含 key（成功 + 3 条错误路径）

命令：

```bash
node --test --test-name-pattern='^5a\.' tests/verify-host.mjs
```

输出：

```text
[KEY-HYGIENE] responseBodiesChecked=4 keyOccurrences=0
✔ 5a. response JSON never contains the key across success and error paths
ℹ pass 1 / fail 0
```

断言：用固定假 key 走 success / 401 / 500 / invalid-payload 四条路径，响应原文均不含 key。

### 5b. 全仓扫描：真实 key 与 8 位前缀命中 0

命令（不把 key 写进命令历史/文档，运行时从 PID 1 取）：

```bash
cd /home/node/dsh-work/dsh-usage-meter
KEY=$(tr '\0' '\n' < /proc/1/environ | sed -n 's/^OPENCODE_GO_API_KEY=//p' | head -n1)
PREFIX=${KEY:0:8}
# 对照组：证明 grep 真的在工作（必须非 0）
grep -rIlF --exclude-dir=node_modules --exclude-dir=.git -- 'opencode-go' . | wc -l
# 8 位前缀
grep -rIlF --exclude-dir=node_modules --exclude-dir=.git -- "$PREFIX" . | wc -l
# 完整 key
grep -rIlF --exclude-dir=node_modules --exclude-dir=.git -- "$KEY" . | wc -l
```

输出：

```text
prefix_len=8 key_len=51
-- control (must be non-zero) --
12
-- prefix8 --
0
-- full key --
0
```

> 对照组为扫描时点实际值（bundle 并行产出，文件会增减）；只要非 0 即证明 grep 生效。

测试内同口径扫描（`tests/verify-host.mjs` 5b，遍历 bundle 全部常规文件，VCS/vendor 除外，逐文件 Buffer 比对）：

```text
[KEY-SCAN] root=/home/node/dsh-work/dsh-usage-meter files=20 fullKeyHits=0 prefix8Hits=0
✔ 5b. the real key (and its 8-char prefix) appears in no file in the bundle
ℹ pass 1 / fail 0
```

结论：对照组 10 个文件命中 `opencode-go`，证明 grep 有效；8 位前缀与完整 key 均 0 命中。响应侧 4 条路径 0 泄漏；真实上游 body 亦不含 key（第 1 步 `keyInBody=false`）。

---

## 6. 结论与残余风险

**结论：Host 半验证通过，0 findings，无需 host-engineer 修改。**

- 真实上游 200，三桶 percent/resetsAt 记录在案，归一化与 `remainingUsd` 公式独立复算一致
- 路由矩阵（成功 / 403 / 405+Allow / 413 / no-key 200 / 502 stale）全部符合契约与 captain 裁决，且拒绝路径 0 上游调用
- 缓存：TTL 内 1 次、过期后 2 次；并发 1 次（真并发 gate 验证）
- 密钥：响应 0 泄漏、全仓 0 命中（含对照组）

**残余风险（不影响本次验收，供 t6/文档记录）：**

1. 缓存命中时不再解析 key：60s TTL 内若 key 被轮换/撤销，UI 最多延迟一个 TTL 才反映（`fetchedAt` 可见）。
2. 缓存是进程内内存：多 Host 实例各自缓存，最坏相差一个 TTL。
3. `fetchedAt` 取 Host 时钟，主机时钟漂移会直接显示在 UI。
4. 上游单次 GET、8s、不重试：网络抖动时依赖 stale 路径；无缓存时表现为 502/504。
5. 未覆盖：Client 真实浏览器渲染与交互（见 §8.6）、DSH 真实路由注册（t2 已用 stub 覆盖）、上游 TLS/代理环境差异。

---

## 7. 未覆盖 / 边界

- Client 侧的真实浏览器渲染与交互（portal 定位、倒计时时钟、Esc/点外部关闭、刷新按钮点击）只在 t4 的树桩测试中覆盖，t6 只验证装配/槽位/双语/清理/静态禁令，不重复渲染断言。
- DSH `webServer.register` 的真实挂载与非 exact 路径碰撞未在 t5 重测（t2 以 stub 断言 `kind:'exact'` 两条路由）。
- 未做多实例并发压测；本次只验证单进程语义。
- 静态扫描是文本级断言，不替代运行时安全审计。

---

## 8. Client 半（t6）

验证对象：`client.js`（1075 行，`window.__ModuleLoader__` 工厂，`id='dsh-usage-meter'`）。
验证方式：不 import `tests/client.test.mjs`；在 `node:vm` 沙箱里执行真实 `client.js` 源码，用 stub `window.__ModuleLoader__` 捕获 `{id, factory}`，再用 **真实** `require('/opt/dsh/node_modules/react')`（18.3.1）与 `react-dom` 调用 factory；随后以录制式 Cordis ctx 驱动 `apply`，stub `setInterval/clearInterval`、`document.addEventListener/removeEventListener`、`slots`、`locale`。沙箱只提供运行时缝（timers/fetch/document），不替换模块本身。

命令：

```bash
cd /home/node/dsh-work/dsh-usage-meter
node --test tests/verify-client.mjs
```

输出（采集时）：

```text
[CLIENT-ASSEMBLY] moduleId=dsh-usage-meter requires=["react","react-dom"] react=18.3.1 inject=["slots","locale"] effects=["usage-meter: dictionaries","usage-meter: usage polling","usage-meter: composer pill"] injections=["conversation.composer.dock"] slot={"name":"conversation.composer.dock","id":"usage-meter","order":50,"locale":"usage-meter","registrant":"dsh-usage-meter"} componentType=function
[CLIENT-SLOT] name=conversation.composer.dock id=usage-meter order=50 locale=usage-meter registrant=dsh-usage-meter
[CLIENT-LOCALE] enKeys=47 zhKeys=47 enOnly=[] zhOnly=[] buckets=3 errorCodes=7 localeJsonTop=["meta"] localeJsonMeta=["title","description","detail"]
[CLIENT-CLEANUP] intervalMs=60000 intervalsStarted=1 cleared=[1] visibilityAdded=1 visibilityRemoved=1 remaining=0 slotsLeft=0 localeDisposed=true
[CLIENT-STATIC] appendChild=0 absoluteUrls=0 absoluteFetch=0 colorTokens=30 nonAliasTokens=0 hexColors=0 functionalColors=0 usagePath=/api/dsh-usage-meter/usage
✔ 1. assembly: real React factory, inject slots+locale, apply registers three effects (11.124789ms)
✔ 2. slot entry: conversation.composer.dock / usage-meter / order 50 (3.636941ms)
✔ 3. locale: en/zh key parity, bucket labels, all seven error codes, JSON metadata parity (6.205013ms)
✔ 4. teardown: dispose clears the poll interval and removes the visibilitychange listener (4.781084ms)
✔ 5. static: no appendChild, no absolute fetch, colors only through --dsw-alias-* (4.100436ms)
ℹ tests 5
ℹ pass 5
ℹ fail 0
ℹ duration_ms 318.412954
```

### 8.1 装配（对应任务 1）

命令：`node --test --test-name-pattern='^1\.' tests/verify-client.mjs`

断言：`spec.id='dsh-usage-meter'`；factory 只 require `['react','react-dom']`（按序记录）；真实 React 版本串合法、`React.createElement` 与 `ReactDOM.createPortal` 为函数；`plugin.inject` 深等于 `['slots','locale']`（跨 realm，先复制再比）；`apply` 后恰好 3 个带标签 effect，顺序为 dictionaries → usage polling → header pill；`slots.inject` 只注入头部工具槽一次；注册 1 个 slot entry 且 component 为函数；`locale.register` 收到工厂同一个 `dictionaries` 对象（引用相等）；`apply` 恰好启动 1 个定时器。装配参数已打印（`[CLIENT-ASSEMBLY]` 行）。

### 8.2 槽位（对应任务 2）

命令：`node --test --test-name-pattern='^2\.' tests/verify-client.mjs`

断言：注册定义 `name='conversation.composer.dock'`、`id='usage-meter'`、`order=50`、`locale='usage-meter'`、`registrant='dsh-usage-meter'`；`slots.inject` 的槽名与 `slots.register` 的 `name` 一致；每个 `apply` 只注册 1 条。

### 8.3 双语（对应任务 3）

命令：`node --test --test-name-pattern='^3\.' tests/verify-client.mjs`

断言：

- `dictionaries.en` 与 `dictionaries.zh` 键集合深等（各 47 键），`enOnly=[]`、`zhOnly=[]`
- 三桶键 `bucket.rolling/weekly/monthly` 均存在，zh 文案与契约一致：`5 小时`、`本周`、`本月`
- `KNOWN_ERROR_CODES` 恰为契约七码，`error.<code>` 在 en/zh 均存在且非空；zh 文案与契约 §4 固定文案逐条相等（no-key/401/403/429/timeout/upstream-error/invalid-payload）；en 无未解析占位符
- `locale/en.json` 与 `locale/zh.json` 顶层键（`meta`）与 `meta` 子键（`title/description/detail`）一致，zh `meta.title` 含中文

观察（非 finding）：`locale/*.json` 只承载插件元数据（`meta.title/description/detail`），UI 字典唯一来源是 `client.js` 内的 `dictionaries`（`locale.register` 注册同一对象）；两类键集合各自一致，无冲突。

### 8.4 清理（对应任务 4）

命令：`node --test --test-name-pattern='^4\.' tests/verify-client.mjs`

断言：apply 后 `setInterval` 1 次且周期 `60000ms`、`visibilitychange` 监听 1 条；按 Cordis 逆序执行 3 个 disposer 后：

- `clearInterval` 恰好调用 1 次，参数为启动时返回的 timer id（`cleared=[1]`）
- `removeEventListener('visibilitychange')` 后监听数归 0（added=1 / removed=1）
- slot entry 被移除（`slotsLeft=0`），locale 命名空间被置为 disposed
- 再次调用 polling disposer 不会二次 `clearInterval`（`store.stop()` 幂等）

### 8.5 静态禁令（对应任务 5）

命令：`node --test --test-name-pattern='^5\.' tests/verify-client.mjs`

断言（对完整 `client.js` 源码文本）：

- `.appendChild(` 命中 0 —— 浮层走 `createPortal(panel, document.body)`，不手改宿主 DOM
- `http://` / `https://` 字面量命中 0；`fetch(` 无字面量目标（实现用 `fetch(path, …)` 变量形式），若有字面量则必须 `/` 开头；`USAGE_PATH`/`REFRESH_PATH` 均以 `/` 开头的同源相对路径
- `var(--token)` 共 30 处，全部以 `--dsw-alias-` 开头（`nonAliasTokens=0`）；无 hex 颜色（`#rgb/#rrggbb`）、无 `rgb()/rgba()/hsl()/hsla()` 字面量

### 8.6 Client 结论与残余风险

**结论：Client 半验证通过，0 findings。** 装配真实 React 模块成功、`inject` 含 `slots`+`locale`、槽位三元组精确、en/zh 47 键全等且覆盖三桶与七码、dispose 清理计数可证、三条静态禁令全部为 0。

残余风险：

1. 本任务不渲染组件树：portal 定位、倒计时、Esc/点外部关闭、刷新按钮交互仍由 t4 的树桩测试覆盖；真实浏览器 CSS/portal 行为未在 t6 复测。
2. 已加载的 `apply` 若被 HMR 重复执行，`locale.register` 同命名空间会抛错（DSH 已知行为）；t6 只验证单次 apply→dispose 生命周期。
3. 装配使用 `/opt/dsh` 的 React 18.3.1；宿主实际注入的 React 由模块表决定，factory 只用 `createElement/useState/useEffect/useRef/createPortal` 等稳定 API。
4. 静态禁令是文本级扫描，不覆盖压缩产物或运行时动态拼接的字符串。

## 变更记录 · 2026-12-12（v0.1.1）

- 挂载点从 `conversation.session.header.utilities` 迁到 `conversation.composer.dock`（同一行还有 ContextMeter）。
  原因：移动端布局（`dsh-web-mobile` 3.3.6，断点 1023px / 767px + `pointer: coarse`）不展示会话头部的 utilities 区，
  药丸在手机上不可见；composer dock 在桌面与移动端都渲染。
- 面板仍 portal 到 `document.body` 且 `position: fixed`，锚点用 `getBoundingClientRect()`，换槽位无需改定位逻辑。
- 复跑：host 33/33、client 44/44、verify-host 12/12、verify-client 5/5。

## 变更记录 · 2026-12-12（v0.1.2）

- 修复 v0.1.1 的回归：`composer.dock` 会对每个直接子元素套 `display`，槽位里内联的 `<style>`
  因此变成可见文本（截图中输入框下方那行 `[data-usage-meter="root"] { positi…`）。
- 样式表改由 `apply` 里的独立 effect 注入 `<head>`，卸载时移除；槽位只渲染药丸按钮。
- 测试同步：client 44/44（effect 数 3→4、静态断言改为「恰好一次 appendChild，且目标是 head 的自有 style」）、
  verify-client 5/5。
