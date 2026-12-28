# dsh-freemodels-router

[中文说明](#中文说明) · [English](#english)

DeepSeek Harness 插件：注册一个名为 **`freemodels`** 的虚拟 provider，模型选择器中出现唯一的模型 **`freemodels/auto`**。选中它 = 「交给插件自动路由」；按「免费优先 + 指标降序」在所有已注册供应商的模型池中接力，额度耗尽/不可用自动换下一个。手动选择任何具体模型都完全不经过本插件。

A DSH (DeepSeek Harness) plugin that registers a virtual provider named `freemodels` with a single model `freemodels/auto`. Selecting it lets the plugin route each request across your already-registered providers, free models first, failing over when a provider is out of quota or unavailable. Picking any concrete model bypasses the router entirely.

> **收录声明 / Authorization**：本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 安装

### 从 npm 安装（推荐）

```bash
# Web profile
dsh plugin --profile web add dsh-freemodels-router

# Desktop profile
dsh plugin --profile desktop add dsh-freemodels-router
```

安装后重启 DeepSeek Harness（或等待 profile 重载）。插件会随 bundle 的 `cordis.patch.yml` 自动插入并启用；模型选择器里出现 `Freemodels / Freemodels Auto`（即 `freemodels/auto`）。

### 从 GitHub 安装

```bash
dsh plugin --profile web add github:gbm777/dsh-freemodels-router
```

也可以直接安装一个 GitHub Release 附带的预构建 tarball：

```bash
dsh plugin --profile web add https://github.com/gbm777/dsh-freemodels-router/releases/download/v4.1.1/dsh-freemodels-router-4.1.1.tgz
```

### 从源码本地开发

```bash
git clone https://github.com/gbm777/dsh-freemodels-router.git
cd dsh-freemodels-router
npm install
npm test
# 然后把本目录 link 进某个 profile 的 dependencies，并在 dsh.profile.bundles 中加入 "dsh-freemodels-router"
```

### 卸载

```bash
dsh plugin --profile web remove dsh-freemodels-router
```

## 功能

### 虚拟 provider `freemodels/auto`

1. 从内部模型池快照取候选链（免费前置 + `sortField` 降序，可用性确认的排前）。
2. 依次尝试：候选失败（429/QUOTA/5xx/超时/认证/供应商消失…且**尚未产出内容**）→ 记账（额度冷却/共享池冷却/可用性状态）→ 下一个。
3. 某个候选**开始产出内容**后即锁定：后续失败原样透传，绝不拼接两个模型的回复。
4. 全链耗尽 → 抛单一明确错误（优先保留 429/额度类信息），代码 `FREEMODELS_CHAIN_EXHAUSTED`。
5. 会话粘性：上次成功的模型在下次请求时优先尝试（可用 `sessionStickiness: false` 关闭）。

### 供应商变化自动感知

`llm/adapters-updated` 在 adapter 注册/注销或可配置 provider 目录增删时发出（payload-free）。插件监听它（防抖 `poolRefreshDebounceMs`，默认 300ms）→ 重新 `listProviders()` + 逐 provider `listModels()`（单个 provider 失败只跳过该 provider，不影响其他；超时 `modelListTimeoutMs`）→ 新模型进入排序池。**下一次 freemodels 请求即用新链，无需重启。** 手动入口：`ctx.freemodels.refresh()`。

### 手动选择收费模型

在模型选择器里直接选任何具体模型（如 `openai/gpt-4o`）→ 请求的 provider 不是 `freemodels` → 本插件完全不在调用路径上，无拦截、无改写。`excludeProviders` 只影响 auto 链，不影响手动选择。

### 自递归防护

`freemodels` 的 stream() 只读 ModelPool 快照；候选构建时显式排除 `freemodels` 自身；每次 dispatch 都把 `options.provider` 改写为候选的真实 provider。

### 模型库路由面板

设置 → 模型 → **Freemodels** 卡片内直接展示路由状态（每秒只读刷新，不发探测请求、不消耗额度）：

- **当前轮到**：正在尝试的候选（`正在尝试`）、正在接收流式回复的候选（`正在生成`）、本轮最后一次成功的候选（`上次成功`）；空闲时显示下一位待命候选（`下一位 · 等待请求`）。
- **路由候选顺序**：严格按排序器输出展示实际接力顺序（最多 `maxChainLength` 位），序号、`provider / model`、计费标记与排序指标（如 `上下文窗口 1.05M`）；当前候选高亮并标注 `当前`。
- **展开全部 N 个模型排序**：查看完整基础候选池排序，不受接力链长度限制。

排序规则与真实接力共用同一套代码：`isFreeModel` 判定为免费的模型（显式价格为 0 / `multiplier === 0`，或目录里可见的零倍率显示名如 `Hy4 flash · x0.00`、`free`/`免费` 标记等）优先，其后按 `sortField` 从优到劣，未知值垫底、同分保持原目录顺序。**排序在展平后的全部供应商模型上做一次全局比较，不按供应商分组。** 默认 `sortField: paramsAndContext`（参数量优先、上下文长度次之，均降序）：先按参数量从大到小，参数量相同/缺失时按上下文长度从大到小；参数量取供应商给出的元数据或名称/描述里的显式规模（如 `Qwen4-35B-A3B` → 35B）。真实 DSH 目录行大多不公布参数量，这类模型改用上下文长度参与全局排序，因此不会被挤回供应商目录顺序、也不会被过滤。面板是只读观测面，配置仍以 `cordis.patch.yml` 为准。

在「展开全部 N 个模型排序」中每行可点「标注」：

- **免费标注**：手动把模型标为免费或计费（可选自动）。手动标注会覆盖自动判定，并参与免费优先排序。
- **优先级**：填写正整数并保存，数字越小越靠前；带优先级的模型始终排在未标注模型之前，并按优先级升序。清除后恢复自动排序。
- **重新激活**：对额度用完 / 冷却中 / 失效的模型显示。点击后清除该模型的冷却、额度占用与探测失效记录，模型回到候选中并按原有手动优先级或自动排序恢复位置。

标注保存在 `modelAnnotations`（volatile 配置项）中，通过设置服务即时持久化，无需重启。

### 与 v3（dsh-model-auto-organizer）的架构差异

| | v3 | v4 |
|---|---|---|
| 挂载方式 | 包裹 `llm.listModels`/`prepareCall` + `agent/*` 瀑布钩子 | `ctx.llm.registerAdapter(['freemodels'], adapter)` 虚拟 provider |
| 请求路径侵入 | 是（pre-step 返回 undefined 曾导致全局 turn 崩溃） | **零侵入**：只有显式选中 `freemodels/auto` 的请求进入 adapter |
| 手动选收费模型 | 需要 manualLock 机制 | 天然绕过：选具体模型根本不经过本插件 |
| 供应商增删感知 | 无 | `llm/adapters-updated` + `app-boot/config-reload` 事件，防抖后自动刷新模型池，无需重启 |

## 配置

见 `cordis.patch.yml`（bundle 行 config）。要点：

- `sortField`: `paramsAndContext`（默认，参数量优先→上下文次之，全局降序）`| parameterCount | contextWindow | maxOutputTokens | multiplier`（倒数）
- `maxChainLength`: 接力链上限（默认 10）
- `excludeProviders`: auto 链排除的 provider
- `cooldownMinutes`: 失败候选的冷却时长（默认 30）
- `sessionStickiness`: 会话粘性（默认开启）
- `quotaDetection.providers`: 可选的余额/额度 API 主动探测（deepseek/openrouter 内置解析；默认空 = 纯被动观测）
- `availabilityProbe.mode`: 默认 `off` —— 接力尝试本身就是可用性证据；`minimal_chat` 会真实花费 token，按需开启
- `autoContextWindow`/`autoMaxOutputTokens`: freemodels/auto 的静态元数据（不随链首抖动）
- `modelAnnotations`: 手动标注列表 `{ provider, model, isFree?, priority? }`（volatile，可在面板中即时修改）：`isFree` 覆盖自动免费判定，`priority` 为正整数、数字越小越靠前且优先于自动排序

## 隐私与权限

- 插件在 DSH host 进程内运行，只使用 DSH 已配置的 provider 与凭据（通过 `ctx.llm` 与可选的 `credentials` 服务），不新增外部上报、不收集遥测。
- 不发起主动网络请求，除非你显式配置 `quotaDetection.providers` 或 `availabilityProbe.mode: minimal_chat`。
- 调试追踪默认写入 `~/.dsh/logs/freemodels-router.log`，可用环境变量 `FREEMODELS_DEBUG_LOG` 覆盖路径；写入失败不会影响插件运行。
- 关闭/卸载插件后，`freemodels/auto` 消失，其余 provider 与模型选择不受影响。

## 测试

```bash
npm test   # node --test test/*.test.js，41 个用例：契约（含 prepareCall）、配置、排序、手动标注/优先级、接力、无内容泄漏、自递归、防抖、路由观测、面板入口、并发刷新（model-pool）
```

## License

[MIT](LICENSE) © 2026 gbm

---

## English

### What it does

- Registers one virtual provider `freemodels` with one model `freemodels/auto`.
- When a request targets `freemodels/auto`, builds a candidate chain from all your registered providers: free models first, then by `sortField` descending (`paramsAndContext` by default — parameter count first, context-window length second, across one global cross-provider list).
- Tries candidates in order; on 429/quota/5xx/timeout/auth/provider-gone errors **before any content is emitted**, records cooldown/availability and moves to the next candidate.
- Once a candidate has started emitting content it is locked; a later failure is passed through unchanged (two models' replies are never stitched together).
- If the whole chain is exhausted, throws a single error with code `FREEMODELS_CHAIN_EXHAUSTED` (preferring the 429/quota information when available).
- Session stickiness: the model that last succeeded is tried first on the next request (`sessionStickiness: false` to disable).
- Manual picks of any concrete model never enter the adapter, so paid/manual selections are untouched by construction.
- Listens to `llm/adapters-updated` and `app-boot/config-reload` (debounced) to refresh the model pool without restart; `ctx.freemodels.refresh()` is the manual entry point.

### Routing panel

Settings → Models → the **Freemodels** provider card shows a routing panel (1s refresh, no probing, no quota consumed): which candidate is up now (trying / generating / last served / next up), the ordered candidate chain actually used this round (up to `maxChainLength`), and an expandable full ranking of the pool. The panel and the real failover share the same sorting code.

Each row in the expanded ranking has an **Edit** control:

- **Free tag**: manually mark a model as free or paid (or Auto). A manual tag overrides automatic detection and drives the free-first ordering.
- **Priority**: save a positive integer; lower numbers run first and pinned models always precede unpinned ones. Clearing it restores automatic ordering.
- **Reactivate**: offered on models marked quota-exhausted / cooling down / unavailable. It clears the model's cooldown, quota markers and probe-unavailable record, returning it to the chain at its existing manual priority or automatic rank.

Annotations live in the volatile `modelAnnotations` setting and persist immediately through the settings service without a restart.

### Install

```bash
dsh plugin --profile web add dsh-freemodels-router
# or from source: dsh plugin --profile web add github:gbm777/dsh-freemodels-router
```

Restart DeepSeek Harness afterwards. Requires DSH `^0.3.0-rc.4` and Node.js `>=20` (see `engines` in `package.json`).

### Configuration

See `cordis.patch.yml` for the full default config. Highlights: `sortField`, `maxChainLength`, `excludeProviders`, `cooldownMinutes`, `sessionStickiness`, `quotaDetection.providers`, `availabilityProbe.mode`, `autoContextWindow` / `autoMaxOutputTokens`, `modelAnnotations` (manual free/paid tag and priority pin, live-editable via the panel).

### Privacy

The plugin runs in the DSH host process and only uses providers/credentials already configured in DSH. It adds no telemetry or external reporting and makes no proactive network requests unless you configure `quotaDetection.providers` or `availabilityProbe.mode: minimal_chat`. Diagnostics are appended to `~/.dsh/logs/freemodels-router.log` (override with `FREEMODELS_DEBUG_LOG`); failures to write are ignored.
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/gbm777/dsh-freemodels-router)
