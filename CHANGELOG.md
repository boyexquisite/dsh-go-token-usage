# Changelog / 更新日志

## 0.4.5

### 中文

- 快速切换客户端时，面板会等最新选择的数据到达再显示，避免短暂混用上一次的数字和新布局。覆盖同一会话同时打开中英文面板的情况。
- 包含 0.4.4 的命中率、跨客户端去重、历史缓存恢复和常用操作改进。

### English

- A panel waiting for fresh data now follows the latest client selection. Rapid switches no longer pair an earlier total with the new layout, including when the same chat is open in two languages.
- Includes the hit rate, duplicate detection, cache recovery and Quick actions improvements from 0.4.4.

## 0.4.4

### 中文

- 命中率只使用能配对的缓存读取和输入量。旧索引会从可读日志或匹配的日期与回合明细补齐分母。复制统计可以查看原始整数、上报范围和缺少计数的调用数。仅有缓存的历史日志和当前未读全的日志会分别提示。
- 修正 DSH 迟到的重试、零用量结算、继承记录及同路径更换会话。核对逐会话检查调用、模型、日期和缓存明细，单列日志消失或变短后保留的历史。
- Codex 支持读取最长 512 MiB 的对话日志。修正重放与父会话重复计入，能从后续累计值和单次明细补回唯一缺失的缓存读取。Claude Code 跨文件合并同一响应的分段计数，支持部分分段缺少消息 ID 的情况。连续中断的写入不再冲掉较完整的统计。
- 反重力读取活跃数据库时会检查写入中的变更，临时占用解除后能自动恢复。反重力和 Claude 在文件迁移、日志轮换及多个窗口同时保存时按响应核对计数。升级会合并同一日志经多个链接重复计入的用量。索引空间紧张时优先保留汇总。
- 多个窗口共享客户端设置，重复点击同一开关不再反向操作。切换时会取消过期核对和出图。首次扫描时复制和出图会等待统计完成。统计、复制和图片按同一天取数，同一轮推送复用公共计算。英文状态条优先保留本对话与今日用量。超出节假日表时，峰谷价面板不再预测未知时段。
- 修正并发保存、缓存权限恢复及图片字体回退。保存失败时原索引仍可读取。内容未变且已有备份时，重启会保留上一份不同的快照。多个面板和引擎共用插件目录时会保留仍在展示的卡片。安装器逐文件校验桥接，升级原版旧桥接时保留备份，并保留插件的停用状态。

### English

- Hit rates now count only paired cache reads and inputs. Older indexes recover missing denominators from readable logs or matching daily and per-turn totals. Copied reports include exact counts and the scope of reported data. Notices distinguish cached history from new read failures.
- Fixed late DSH retries, zero settlements, inherited history and reused log paths. Verify compares calls, models, dates and cache details by session and identifies retained history from missing or shorter logs.
- Codex now streams logs up to 512 MiB. Fixed Codex replays and double-counted parent sessions. Matching cumulative and per-call counters can now recover a single missing read. Claude Code combines partial readings across files even when some blocks omit the message ID. Repeated interrupted writes preserve the more complete reading.
- Antigravity checks for concurrent changes during database reads and retries temporary locks. Antigravity and Claude reconcile responses across moves, rotations and concurrent saves. Upgrades reconcile duplicate entries for links to the same file. The index prioritizes totals when space is tight.
- Repeated taps on the same client action preserve its intended state. Changed preferences invalidate outdated checks and exports. Clipboard and card exports wait for the initial scan. Panels, copies and cards use a consistent calendar day. Open panels share calculations within an update. English strips keep chat and daily totals visible. The price panel avoids predicting peak hours beyond the holiday calendar.
- Improved concurrent saves, recovery after cache permissions change and font fallback. The current index stays readable if a save fails. Unchanged restarts preserve the previous distinct backup. Open cards survive cleanup across panels and hosts sharing the same plugin. The installer verifies bridge files individually, backs up unmodified legacy bridges before upgrading and preserves disabled plugins.

## 0.4.3

### 中文

- DSH 按日志顺序处理迟到、重放和撤销的消息，同一次尝试只计最终用量，单独计费的重试仍会保留。同一目录的多代日志即使会话 ID 不同，也只选一份。
- Codex 区分同一毫秒内缓存写入量或总量不同的调用，修正累计计数重置后的增量和明确上报的零值。升级后会自动重读现有 Codex 日志。
- 反重力和 Claude Code 在日志改名、删除或并发保存后仍按响应去重。修复恢复旧时间戳文件后缓存回退的问题。反重力的文件大小限制计入 WAL。
- 核对期间有会话更新时，面板会提示重试。核对结果跟随界面语言切换。切换客户端时取消过期操作，图片和图注使用同一份统计。
- 修正时区边界、缓存权限提示和桥接安装时的符号链接检查。

### English

- DSH now handles late, replayed and voided messages in log order. Each attempt keeps its final usage, and separately billed retries still count. Only one log generation per session directory counts, even if the IDs differ.
- Codex distinguishes calls with different cache writes or totals in the same millisecond. It handles counter resets and explicit zeroes correctly. Existing Codex logs are rescanned automatically.
- Antigravity and Claude Code deduplicate responses across file renames, deletions and concurrent saves. Restoring a file with an earlier timestamp no longer revives stale totals. The Antigravity file size limit includes the WAL.
- Verify asks you to retry if a log changes during a check. Results follow the display language. Switching clients cancels stale actions, and images and captions share one snapshot.
- Fixed time zone boundaries, cache permission messages and symlink checks in the bridge installer.

## 0.4.2

### 中文

- **Codex 增量与基线修复**：累计快照间断省略可选字段时保留 `cached` / `cache_write` / `reasoning` / `total` 高水位基线，并用匹配的 `last_token_usage` 同步推进基线，避免重复计入历史累计；修复 fork 会话先出现独立 `last_token_usage`、后出现累计快照时误计父会话前缀的问题（升 `CODEX_PARSER_VERSION = 3` 自动重扫自愈）。
- **Claude & Antigravity 去重与核对**：Claude 仅在活文件真正重读并接管全部 `responseIds` 后才将已删旧记录标为别名，副本临时损坏/不可读时不再永久丢历史；补齐首行 UTF-8 BOM 剥离、非 `assistant` 大行快速跳过，并将 `skipResponseIds` 移至校验之后。Antigravity 补记 `skippedResponseIds` 支持拥有者重写后自动恢复，且跨库去重结果保存重启后不再被磁盘旧值复活。外部 `recount` 改为两阶段去重并归属抵扣与已删拥有者共享的响应，消除两类 Verify 假差。
- **DSH 旧缓存与软链边界**：修复旧混合日（已排除命中率）遇实时同槽重结算打出负 `reads` 污染同日命中率的问题；`restorePrompts` 拦截 `count=0` 且 `cached>0` 的异常旧桶，变短日志补齐缺失的 `cacheDays`/`cacheTurns` 并落盘避免重复轮询。允许 `$DSH_HOME/sessions` 整体软链到外部目录，同时继续拦截内部逃逸链接；修复 `isUnder([''])` 空目录穿透、`discoverJsonlFiles` 的 `realpath` 异常兜底，以及切换已启用外部源目录时重载对应缓存。
- **手机端显示与交互**：回合脚注改为 5 级优雅降级（部分上报回合在 16 字上限内保留命中率与部分标记）；大调用覆盖比压缩为紧凑格式（如 `106k/107k`，压缩碰撞时自动回退精确整数）；检测到多个未启用客户端时折叠标题完整提示；关掉当前筛选客户端时清理陈旧筛选器；多源「全部」未完成首扫前 `historyNote` 与单源保持一致。
- **文档与测试**：新增 `test/fix3-regressions.test.js`（11 组回归测试），整理历史变更记录并同步 README 兼容与缓存格式说明。

### English

- **Codex deltas & baselines**: preserve high-water baselines for `cached`, `cache_write`, `reasoning`, and `total` across snapshots that omit optional counters, advance baselines when a matching `last_token_usage` fills a gap, and strip inherited fork prefixes even when a standalone `last_token_usage` precedes the first cumulative total (`CODEX_PARSER_VERSION = 3` triggers automatic rescan).
- **Claude & Antigravity dedupe & Verify**: Claude only retires a deleted record after surviving files actually re-read and take ownership of every response ID (no permanent history loss if a duplicate temporarily fails to read); strips leading UTF-8 BOM, fast-skips large non-assistant lines, and validates lines before skipping. Antigravity now tracks `skippedResponseIds` for rewrite recovery and keeps cross-DB deduplicated records across cache merges. External `recount` runs two-phase deduplication and attributes shared responses held by missing owners, fixing two classes of false Verify diffs.
- **DSH legacy cache & symlink boundaries**: unbooking a live re-settlement on an excluded legacy mixed day now adjusts `unknown*`/`excludedReads*` instead of corrupting sibling hit rates; `restorePrompts` flags impossible `count=0, cached>0` buckets; shorter DSH logs persist cleared `missing` flags and initialized coverage maps. Symlinked `$DSH_HOME/sessions` roots are allowed while internal escaping symlinks stay blocked; hardened `isUnder([''])`, `discoverJsonlFiles` `realpath` errors, `consent: null` preservation, and cache reloads on external directory switch.
- **Mobile UI & interactions**: 5-tier graceful fallback for partial-coverage turn notes (keeps hit rates inside the 16-char limit); compact coverage ratios (e.g. `106k/107k`, falling back to exact integers when rounding would collide); list all detected disabled clients in the collapsible label; clear stale filters when toggling off the active client; keep unscanned multi-source `historyNote` silent until first scan.
- **Docs & tests**: added `test/fix3-regressions.test.js` (11 regression suites), archived historical unreleased changelog sections, and updated README compatibility/cache details.

## 0.4.1

- 将复制统计、生成图片、核对和刷新收进默认折叠的「常用操作」，减少手机面板占用的空间。
- Group copy, image export, verification and refresh under Quick actions to save space on mobile.

## 0.4.0

- 增加 Claude Code 本机统计。按日志目录检测客户端，保留旧版的启用选择。
- 修复旧缓存缺少输入分母导致命中率偏高的问题。部分上报显示覆盖次数，核对标出变短的日志。
- 客户端切换改用下拉框，复制和出图改用列表，核对与刷新收入折叠区。
- 修复 Codex 累计缓存字段间断时的重复计数，限制外部日志目录链接范围，减少长行分块读取时的内存复制。

## 0.3.9

2026-12-24 · 撤掉临时桥接兜底，安装器回到单一取的路径

- `bin/install.mjs`、README、`test/installer.test.js` 回到 2026-12-23 之前的内容：
  桥接只按 pinned commit 从上游下载并逐文件校验 SHA-256，行为与 0.3.5 一致；
  临时加的 `--bridge-from`、`DSH_GO_BRIDGE_REPO` 与 404 特判全部移除。
- 版本号只能往前走，所以用 0.3.9 承载这次内容回退（0.3.6 是空 tag，0.3.7/0.3.8
  是中间版本）。
- 保留 `publish.yml` 里「先装 devDependencies」那一步和对应的 `test/workflows.test.js`：
  那是发布流水线自己的缺口（`pretest` 依赖 typescript 而 publish 没装），与上游无关，
  撤掉会让下一次发版再挂一次。

### 2026-12-22 · 多客户端 Token 统计（DSH + Codex CLI + Antigravity CLI，已随 0.3.9 发布）

#### 中文

- 架构：将数据源拆分为独立适配器目录 `lib/sources/`（`dsh.js`、`codex.js`、`antigravity.js`、`common.js`），并在 `lib/tally.js` 定义统一内部事件格式与归一化口径（`input` 未缓存输入、`cacheRead`、`cacheWrite`、`output` 含推理、`reasoning` 推理子集、`total` 不重复累加缓存或推理）。DSH 原有去重、继承前缀跳过、重试槽替换、实时记账与 `index.json`（v11）缓存格式完全不变。
- 新增 **Codex CLI** 数据源（`lib/sources/codex.js`）：
  - 支持 `CODEX_HOME`、`DSH_TOKEN_USAGE_CODEX_DIR` 与插件自定义目录，默认读取 `~/.codex/sessions/**/*.jsonl`（流式解析，不读凭据或对话正文）。
  - 筛选 `event_msg` / `token_count`，基于 `total_token_usage` 做单调差分，处理重复事件、压缩后上下文估算回声、累计值回退、fork/subagent 继承前缀及跨日分桶；从 `turn_context` 提取模型名；正确拆分已包含在 `input_tokens` 内的 `cached_input_tokens`，推理不重复累加。
- 新增 **Antigravity CLI（反重力）** 数据源（`lib/sources/antigravity.js`）：
  - 支持 `ANTIGRAVITY_APP_DATA_DIR`、`DSH_TOKEN_USAGE_ANTIGRAVITY_DIR` 与插件自定义目录，默认读取 `~/.gemini/antigravity-cli/conversations/*.db`。
  - 零重量级依赖，基于 Node 内置 `node:sqlite` 严格只读打开并兼容 WAL 模式（不影响运行中客户端）；增量扫描同时跟踪 `.db` 与 `.db-wal` 的大小与 mtime（避开 WAL 读者自激变动 `ctime` 导致的无效重扫）。
  - 内置有界纯 JS Protobuf 解析器解码 `gen_metadata` 的 `ModelUsageStats`（`cache_read_tokens` 与未缓存 `input_tokens` 独立，`thinking` 与 `response` 已含在 `output_tokens` 内），通过 `steps.metadata` 按 `response_id` 关联精确调用时间戳实现跨日归属与单库/跨库去重；结合已知模型枚举规范映射与内嵌模型名（兼容未来新模型）。
- 隐私与增量缓存：
  - 外部数据源默认为可选功能，首次使用在面板明确告知只读范围，由用户点按开启（或通过 `DSH_TOKEN_USAGE_SOURCES` / 选项启用），开关持久化到 `external-config.json`（`0600`）。
  - 外部扫描结果独立增量缓存在 `external-index.json`（`0600`，原子写 + 锁 + `.bak`），支持文件删除后保留历史缓存、单源/单文件损坏隔离以及按源核对（Verify）。
- 界面与导出（`lib/view.js`、`lib/render.js`、`scripts/render.py`、`lib/index.js`）：
  - 沿用现有 v2 彩色卡片风格，启用外部源后顶部增加 `[ 全部 ] [ DSH ] [ Codex ] [ 反重力 ]` 入口筛选（未安装客户端自动隐藏），在「全部」视图下展示各客户端占比（横向柱状图 + 状态/占比明细表）。
  - 所有时间窗口、今日模型排行、7 天趋势图、复制统计、核对与 PNG 图片导出均支持按客户端筛选；「本对话」保持原有 DSH 语义；明确区分「没有数据」「读取失败」「确实为零」和「未检测到」。
- 测试与验证：保留全部 273 条既有测试，新增 `test/source-codex.test.js`、`test/source-antigravity.test.js`、`test/multi-client.test.js`（全部使用合成脱敏数据），并通过本机三端真实数据只读交叉验证与 `check.mjs --load` 体检。

#### English

- Architecture: split sources into dedicated adapters under `lib/sources/` (`dsh.js`, `codex.js`, `antigravity.js`, `common.js`) with a unified normalized event model in `lib/tally.js` so cache reads and reasoning tokens are never double-counted. Existing DSH accounting, live tracking, and `index.json` (v11) format remain unchanged.
- Added **Codex CLI** adapter (`lib/sources/codex.js`): reads `~/.codex/sessions/**/*.jsonl` (honoring `CODEX_HOME`, `DSH_TOKEN_USAGE_CODEX_DIR`, and custom dir options) via streaming JSONL, computes monotonic deltas from `token_count.total_token_usage` (deduplicating repeated events, compaction echoes, rollbacks, forked/subagent prefixes, and cross-day boundaries), separates cached input from `input_tokens`, and reads models from `turn_context`.
- Added **Antigravity CLI** adapter (`lib/sources/antigravity.js`): reads `~/.gemini/antigravity-cli/conversations/*.db` (honoring `ANTIGRAVITY_APP_DATA_DIR`, `DSH_TOKEN_USAGE_ANTIGRAVITY_DIR`, and custom dir options) strictly read-only via Node's built-in `node:sqlite` (zero native dependencies, WAL-compatible), decodes `gen_metadata` Protobuf `ModelUsageStats`, maps exact per-call timestamps from `steps.metadata` via `response_id` with intra/cross-DB deduplication, and tracks `.db` + `.db-wal` size/mtime for incremental rescans.
- Privacy & caching: external sources are opt-in with explicit read-scope disclosure on first use, persisted in `external-config.json` (`0600`) with incremental caches in `external-index.json` (`0600`), isolated per-source error handling, and per-source Verify support.
- UI & export: adds a `[ All ] [ DSH ] [ Codex ] [ Antigravity ]` client filter (hiding uninstalled clients), client share chart & breakdown in the "All" view, filtered windows/models/charts/copy/PNG export, DSH-scoped "This chat", and distinct reporting for no-data, read-failed, true-zero, and not-detected states.
- Tests & verification: kept all 273 existing tests, added synthetic sanitized test suites (`test/source-codex.test.js`, `test/source-antigravity.test.js`, `test/multi-client.test.js`), passed `npm test` (including pretest checks) and `check.mjs --load`, and cross-verified read-only against local host data.

### 2026-12-12 · 全量审计（已随 0.3.9 发布）

#### 中文

- 性能：扫描证明「这一趟没有解析任何日志，也没改动 record 的 alias / missing 状态」时不再跑
  `#rebuild()`。聚合是 `records + pending` 的纯函数，而 `pending` 只按 `rec.lastSeq` 修剪——
  空转一趟动不了它。`#scan` 现在用 `aggregatesDirty` 显式记录「哪个分支能让聚合变」，
  `#dedupeSessions()` 也返回自己是否挪过 alias，`#rebuild` 只在 dirty 或首扫时执行。
  - 实测（400 会话，本机离线基准，基线与改后交错跑 3 轮取中位）：轮询期间事件循环最长阻塞
    **29.2 → 5.6 ms**、p95 **16.8 → 5.6 ms**；单次 `rebuildAggregates()` 实测算掉的那段同步耗时
    是 8–9 ms。空转轮询的墙钟时间由异步 I/O 主导，在噪声内（中位 76.5 → 68.2 ms）。每次模型调用
    后 1.5 s 防抖触发的那趟扫描同样受益。
- 清理：`/proc`、`/sys`、`/dev` 三条路径判断原来在 `ledger.js`、`render.js`、`exec.js` 各有一份，
  统一走 `exec.js` 的 `isPseudoFsPath()`（行为不变：`resolve` 抛错仍按 pseudo 处理，宁可拒绝）。
- 清理：`#slotsForSave()` 不再自己拼 `closed` 表——它由 `mergeRetryMarks()` 的 `retries.closed`
  产出，同一个字段两个生产者正是写出陈旧副本的路子；这个方法上重复的 JSDoc 也只留一份。
- 清理：扫描与 `recount()` 的「最完整一代胜出」排序收成同一个 `byCompleteness()`：Verify 与扫描
  不会再各用一套规则（历史上有过核对报假差）。
- 修复（假差）：同 id 两份副本的平手判据统一成 `compareCopies()`（日志位置 → 引擎服务的那一代 →
  日志还在 → 更大 → 文件名），`#dedupeSessions()` 与 `recount()` 共用。以前 recount 在日志位置
  打平时改成「谁 token 多挑谁」，同一份数据面板显示 24、核对报「差 22176」。
- 性能：会话目录名缓存。`#sessionFiles()` 按 `dev:ino:birthtime` + mtime/ctime 校验复用上次的
  目录条目，**且要求目录时间戳已 ≥ 2 s**（粗粒度文件系统上同秒新建的条目不会改 mtime）。只缓存
  名字，日志仍逐个 stat —— 追加不会动目录时间戳，靠的就是这一次 stat。实测 400 会话：readdir
  **402 → 2 次/轮**，stat 801 次/轮不变（合计 1203 → 803，−33%），同进程 A/B 墙钟 60.6 → 51.0 ms/轮。
  失效保守：目录不可读、或记住的名字 stat 失败，就丢掉缓存改用真实列表（失败从不入缓存，也不会
  把陈旧名字报成「读不了的路径」）；上限 4096 条按最近使用淘汰。
- 清理：`#parse` 末尾那行 `rec.totals = emptyTotals()` 已删 —— 折叠过程中没有任何路径写
  `rec.totals`（结算都进 `rec.days` / `rec.turns` / 缓存计数），值仍是 `emptyRecord()` 的空账，
  紧接着的求和是它唯一的生产者；留一行恒为空的操作只会误导成「这里需要重置」。
- 清理：`pickTempDir()` 去掉没用到的 `now` 参数；`cacheDenied` 构造时初始化（`sourceState()`
  不会再返回 `undefined`）；安装器的 Windows 提示只留一份；`fetchBridgeFile` 不再动态 import
  已经静态引入的 `createHash`。
- 加固（pretest 两道门改为 fail-closed）：`scripts/refcheck.mjs` 以前在 `tsc` 非零退出、
  却一条诊断都解析不出来时（tsconfig 路径错、node_modules 里的 tsc 坏了、被信号杀掉），
  会落到「OK（无新增）」并 exit 0 —— 体检没做还盖章；现在直接 exit 2 并把 tsc 输出贴出来，
  `--list` / `--update` 同样不例外（`--update` 尤其不能用空结果覆盖基线）。
  `scripts/check-ino.mjs` 以前扫到 0 个 `.js`（`lib/`、`bin/` 都不在，或包被裁过）也打印 OK；
  现在 exit 1，说清「检查器什么都没查」。
- 说明：alias 分支不再需要跟着置 `changed` —— 别名是扫描期推导，`#writeCache` 不写、`#load`
  不恢复、`#dedupeSessions()` 每趟重推，只翻转 alias 没有任何东西要落盘（新增用例把「翻转 +
  重启」钉住）。
- 测试：新增 `test/warm-scan.test.js`——空转轮询真的不重建（埋在聚合里的哨兵必须存活）、
  任何解析都会重建（哨兵被清掉）、新代际胜出、pending 按日志结算、日志缩短/清空/删除不丢账，
  外加 40 轮 fuzz 每轮比对「增量状态 = 全量重建」。`test/history.test.js` 增加一条结构性回归：
  继承前缀被切掉后，record 的每个聚合字段都要等于「只有头部的空日志」解析出的那份，不再靠人工
  维护清理清单（2026-11-30 复审 P1 就是漏了字段）。新增 `test/session-dir-cache.test.js`：追加日志
  照样看见、新代际照样胜出、记住的名字消失时修列表而不是报错、目录变文件后能恢复、readdir 计数
  （缓存 2 次/轮 vs 不缓存 5 次/轮），外加「缓存/不缓存」同序列差分 fuzz 对拍。新用例都做过反向
  验证：把守卫去掉、或把 recount 判据改回「谁 token 多」，它们会失败。

#### English

- Performance: a scan that parsed nothing and touched no `alias` / `missing` flag no longer runs
  `#rebuild()`. The aggregates are a pure function of `records` + `pending`, and `pending` is only
  pruned against `rec.lastSeq`, which an empty pass cannot move. `#scan` tracks the branches that
  can change either side in `aggregatesDirty`; `#rebuild` runs only when it is set or on the first
  scan. Measured on a 400-session tree (baseline and build interleaved, 3 runs, median): worst
  event-loop block during an idle poll **29.2 → 5.6 ms**, p95 **16.8 → 5.6 ms**; the removed
  synchronous `#rebuild` is 8–9 ms by itself. Poll wall time is I/O-bound and within noise
  (median 76.5 → 68.2 ms).
- Fix (fake diff): the per-copy rule is now `compareCopies()` (log position → the generation the
  engine serves → the log still exists → bigger → name), shared by `#dedupeSessions()` and
  `recount()`. recount used to prefer "the copy with more tokens" on a tie, which made the panel say
  24 and Verify report "diff 22176" for the same data.
- Performance: a session-directory name cache, validated by `dev:ino:birthtime` plus mtime/ctime and
  only trusted once the directory stamp is ≥ 2 s old (coarse-mtime filesystems can hide a same-tick
  creation). Names only — every log is still stat'ed, which is what sees an append. 400 sessions:
  readdir **402 → 2 per poll**, stat unchanged at 801 (1203 → 803 ops, −33%); same-process A/B wall
  time 60.6 → 51.0 ms/poll. Failures are never cached, and a remembered name that is gone repairs the
  list instead of being reported as an unreadable path.
- Cleanup: the no-op `rec.totals = emptyTotals()` at the end of `#parse` is gone — nothing writes
  `rec.totals` while folding, so the sum below it is the only producer.
- Cleanup: one `isPseudoFsPath()` (in `exec.js`) instead of three copies; `#slotsForSave()` no longer
  builds a second `closed` map next to `mergeRetryMarks()` (and keeps one JSDoc); the "most
  complete generation wins" comparator is shared by the scan and `recount()`; `pickTempDir()` lost
  its unused `now`; the installer prints one Windows message and no longer re-imports `createHash`.
- Hardening: both pretest gates are fail-closed now — `scripts/refcheck.mjs` used to print
  "OK（无新增）" and exit 0 when `tsc` died without a parsable diagnostic (wrong tsconfig path, a
  broken tsc, a killed process); it exits 2 with the tsc output, `--update` included.
  `scripts/check-ino.mjs` used to print OK after scanning zero `.js` files; it exits 1 instead.
  New `test/pretest-gates.test.js` drives both scripts through a fake `tsc` / fake `lib/`.
- Note: an alias flip no longer needs `changed` — aliases are derived per scan, never written by
  `#writeCache`, never restored by `#load`, and re-derived by `#dedupeSessions()`; new coverage
  pins "flip + restart".
- Tests: new `test/warm-scan.test.js` (idle poll does no rebuild, any parse does, newer generation
  wins, pending settles against the log, shrunk/emptied/deleted logs keep their totals, plus a
  40-round fuzz comparing incremental state against a full rebuild) and a structural regression in
  `test/history.test.js` for the inherited-prefix cut. Both were verified to fail when the guard
  they cover is removed.

### 2026-12-02 · 复合锁身份与 inode 体检（已随 0.3.9 发布）

- 修复（P1）：账本锁的身份换成 `dev:ino + birthtime`（`lockIdOf`）。inode 号会被内核
  复用：一把锁被当陈旧回收、另一个实例立刻在同一路径建锁，新锁可能拿到同一个 ino；
  原来「抢陈旧锁」「释放自己的锁」只比 dev:ino，就可能删掉别人的活锁，两个实例同时写
  账本、丢更新。心跳是 `utimes`，改的是 ctime/mtime，birthtime 不动，所以活锁不会被误判。
- 保障：新增 `scripts/check-ino.mjs` 并挂进 `pretest`。以后任何一处 `.ino` 比对，如果
  没同时比 birthtime/ctime、也没写 `ino-ok:` 理由，`npm test` 直接失败。

### 2026-11-30 · 增量聚合与 12-01 复审（已随 0.3.9 发布）


#### 2026-12-01 复审

- 修复（P2）：`recount()` 把「按大小被跳过」的日志（0 字节 / 超上限）当成不存在，
  而扫描侧是「跳过但保留账」—— 核对行会把整段历史报成「差 N tokens」。现在这两类
  也记进 `unavailable`，核对按「不完整」处理。
- 修复（P2）：`compareRecount` 自己按 entries 相加算账面值，漏了聚合侧的「void 不
  计数」和「被实时重结算顶掉的日志槽先扣」，同一份 pending 面板显示 150、核对行算成
  250。改用聚合用的那份 contribution（`#liveContribution(id, false)` 只读模式）。
- 修复（P3）：`cacheDropped` 只增不减，缓存重写健康后仍挂着「N 条缓存记录损坏」；
  写入成功后清零。
- 修复（P3）：`noteLive` 的计数校验从 `isFinite` 收紧到「非负安全整数」，与
  `tally.count()` 同口径（两次 `1e308` 相加会变 Infinity，JSON 里是 null）。
- 修复（CI）：同 dsh-go-files —— 工作流补 `npm install`，否则 pretest 直接失败。


#### 中文

- 性能：`noteLive` 不再每次全量重建聚合。改成贡献式增量——每个 record / 每个会话的 pending 结算各算一份「贡献」，`#applyContribution` 负责加减；`noteLive` 只换掉本会话的 pending + unbook 贡献，全量重建只在扫描后做。
  - 实测：400 会话 15.2ms → 0.19ms；真实库 750 会话 0.083ms（原约 28ms）。
- 修复：桶的清理规则按「全量重建会不会留下它」逐类对齐：`days` 与 `modelsByDay` 减到 0 要删（全量只按当前贡献建桶，留着空桶会与重建不一致，fuzz 抓到的就是实时结算换日后旧日留了个空桶）；`sessions` 只在既没有 record 也没有 pending 时才删，否则面板会把「本对话 0 tokens」画成「—」；每 turn 的桶在该 record 有对应 turn 键时保留 0 条目。
- 修复：同一份贡献里多个 turn 时，减旧贡献的过程中不能在外层 map 的循环里删它——否则剩下的 turn 被跳过，负数回冲丢失（每轮命中率分母偏小，实测 22 变 8）。
- 清理：删掉 `#unbookContribution` 里对不存在字段 `slot.called` 的死判断。
- 测试：新增 `test/agg-consistency.test.js`，fuzz 逐轮比对「增量状态」与「全量 rebuild」的每个聚合字段，另有定向回归覆盖上面的 turn 场景。

#### English

- Perf: `noteLive` no longer rebuilds every record per model call. Aggregates are now assembled from per-record / per-session contributions, so a live settlement only swaps the contribution of its own session; the full rebuild runs after a scan.
- Fix: totals buckets (`sessions`, `days`, per-turn) are kept at 0 instead of being deleted — a full rebuild keeps them while the record exists, and deleting them turned `session(id)` into undefined (panel drew "—" for a zero-token chat).
- Fix: nested counter maps must not be deleted inside their own loop, otherwise a multi-turn contribution drops the remaining turns (per-turn hit-rate denominator read 8 instead of 22).
- Test: `test/agg-consistency.test.js` fuzzes live settlements and compares every aggregate field against a full rebuild.

### 2026-11-30 · 复审（已随 0.3.9 发布）

#### 中文

- 修复（P1）：seeded 日志重置时漏清 `lastSlot` / `cachePrompt` / `cachePromptTurns`。文件头丢了但 `session/end-seed{inherited:true}` 还在时，父对话的「已计槽位」会留着，随后来一笔同槽实时结算，`#rebuild` 的 unbook 去扣一笔从没进过聚合的 token，当天桶变负数（面板显示「—」），命中率也从 50% 显示成 1.0%。
- 修复（P2）：五个 token 字段一个都没带的事件（只回 `totalTokens`、或字段名对不上）以前按「合法的零结算」处理，会顶掉同槽位已计的账（实测 1050 token 静默蒸发且 `partial` 仍为 false）。现在这种事件当「没有结算」；字段齐全但都是 0 仍按零结算。
- 清理：删掉无人调用的 `turnCacheKnown()`。

#### English

- Fix (P1): resetting a seeded record also clears `lastSlot` / `cachePrompt` / `cachePromptTurns`. The stale slot made `#rebuild` unbook tokens it never added (negative day bucket, panel shows "—") and the hit rate read 1.0% instead of 50%.
- Fix (P2): an event with none of the five counters (only `totalTokens`, or renamed fields) is no longer treated as a legitimate zero settlement that replaces the slot's counted call.
- Chore: drop the unused `turnCacheKnown()`.

## 0.3.5

### 中文

- 修复：同一槽位同金额跨日重结算时，旧日桶没有迁移，后续不同金额的结算从错误的日期扣减，账本出现负值或漏计；现在按重结算时的时间迁移并扣除。
- 修复：zstd 解码只在「末尾帧不完整」时接受前缀，其余解码错误（含超过解压上限、损坏帧）不再被当成正常截断；核对结果会标出记录不完整。
- 安全：缓存锁/临时文件不再跟随符号链接（`O_EXCL`/`O_NOFOLLOW` + 同 fd 校验），root 下不会误改或截断别人的文件；安装器的 0600 文件不再被递归放宽成所有用户可读。
- 安全：执行外部程序前校验路径与所有者，不再拿用户可写的 PATH 当可信来源。

### English

- Fixed: re-billing the same slot with the same amount on a later day now migrates the booked day bucket instead of debiting the wrong day later.
- Fixed: zstd decoding only accepts a truncated tail when the final frame is genuinely incomplete; corrupt frames or decode limits are no longer treated as clean truncation, and verification flags incomplete records.
- Security: cache locks/temp files no longer follow symlinks (`O_EXCL`/`O_NOFOLLOW` with same-fd checks); the installer no longer widens pre-existing 0600 files to world-readable.
- Security: binaries are validated against owner/ancestors before spawning, instead of trusting user-writable PATH entries.

## 0.3.4

### 中文

- 修复：用量图片渲染途中取消或卸载插件时，立即终止对应 Python 子进程、等待退出并清理未完成 PNG，不再留下后台进程或无人引用的卡片。
- 发布：重跑已存在版本时逐文件比对当前包与 npm 官方包，防止 tag 与 registry 内容漂移。

### English

- Fixed: cancelling or disposing during image rendering now kills and reaps the exact Python child and removes partial PNG output.
- Release integrity: re-running an existing version now compares its package contents with the official npm tarball.

## 0.3.3

### 中文

- 修复：`renderUsageImage` 调用 `prune()` 时改为传入完整文件名（`basename(file)`），正确保留当前刚生成的用量卡片 PNG。
- 稳定性：`peak` 面板与 `usage-strip` 的 60 秒轮询定时器补充 `.unref()`，与账本轮询保持一致。

### English

- Fixed: pass the full PNG filename (`basename(file)`) to `prune()` in `renderUsageImage` so the current card asset is always preserved by name.
- Stability: `.unref()` the 60-second interval timers in `peak` panel and `usage-strip`.

## 0.3.2

### 中文

- 安全/稳定性：ledger 保存加 `fsync`，并只在主文件可解析时才转 `.bak`；读取拒绝 FIFO/软链/超大文件，缓存损坏不再静默接管历史。
- 安装器 `bin/install.mjs` 的下载 fetch 加 15 秒超时，弱网不再无限挂住。
- 测试全绿；发布包与 npm 0.3.1 的差异即为以上审核修复。

### English

- Security/stability: fsync on ledger saves, only rotate `.bak` when the main file parses; reads reject FIFOs/symlinks/oversized files.
- Installer fetches now time out after 15 s instead of hanging on a weak network.
- Tests green; this release ships the audited ledger/install fixes that 0.3.1 lacked.

## 0.3.1

### 中文

- 修复峰谷价「下次切换」在极端时间戳下的无界循环：`nextSwitchAt` 对超大/非有限时间戳加护栏（`|ms| > 2^53` 时直接给出安全结果），坏数据不再把面板挂死。
- 打包卫生：删除仓内 `scripts/__pycache__`，出图与测试两处 Python 调用都设 `PYTHONDONTWRITEBYTECODE=1`，不再往包目录写字节码；删掉 `lib/peak.js` 里指向不存在 `tools/` 的死引用。
- 发布包 `files` 补上 `CHANGELOG.md`：npm 安装包从此自带更新日志。
- 测试全绿（本机 196 项通过 + 1 项因 root 环境跳过）、checker 0 error。

### English

- Fixed an unbounded loop in the peak-rate "next switch" calculation for huge / non-finite timestamps: `nextSwitchAt` now guards values beyond `|ms| > 2^53`, so corrupt data can no longer hang the panel.
- Packaging hygiene: removed the checked-in `scripts/__pycache__`, both the image renderer and the tests now set `PYTHONDONTWRITEBYTECODE=1` so no bytecode is written into the package directory, and the dead `tools/` reference in `lib/peak.js` is gone.
- `CHANGELOG.md` is now in the published `files` list, so the npm package ships its release notes.
- Tests green (196 pass + 1 root-environment skip locally), checker reports 0 errors.

## 0.3.0

### 中文

- 状态条尾部跟 DeepSeek 峰谷价：`本对话 8.8M · 今日 245M · 谷价`，图标随状态换成金币 / 警示。峰时只算工作日 09:00–12:00、14:00–18:00（北京时间），其余时段含整个周末和法定节假日一律半价。
- 新增「峰谷价」面板：当前计费、下次切换时刻，flash / pro 两张卡片按「输入 / 缓存命中 / 输出」列出谷价与峰价；中文界面用官方中文页的人民币价，英文界面用美元价（均为每百万 tokens）。
- 节假日内置国办 2026、2027 两年安排；调休上班的周末仍按低谷算。2028 年安排发布后需要补表。
- 状态条每 60 秒自检一次峰谷标签：整点切换时即使账本没有新调用，胶囊也会跟着变。
- 分隔符间距统一；24 字预算先保完整写法，再压分隔符，最后才退成只报今日。

### English

- The status strip ends with DeepSeek's peak/off-peak tag (`Chat 8.8M · today 245M · off-peak`) and the icon swaps between coin and warning. Peak is weekdays 09:00–12:00 and 14:00–18:00 (UTC+8); everything else — weekends and public holidays included — is half price.
- New "Peak rate" panel: current tier, next switch, and two cards per model listing input / cache hit / output with the off-peak and peak price. The zh UI shows the CNY prices from the Chinese pricing page and the en UI shows USD, both per 1M tokens.
- Holidays cover China's 2026 and 2027 schedules; make-up working weekends still count as off-peak. The 2028 table has to be added once it is published.
- The strip re-checks the peak tag every 60 s, so it flips at a boundary even when no new model call arrives.
- Even separator spacing; the 24-character budget keeps the full form first, then tightens separators, and only then drops the per-chat number.

## 0.2.8

### 中文

- 「核对」不再误报：会话还在写入、或某个目录暂时读不了时，不再显示「差 N tokens」，改为说明「N 处读不了」；面板会提示读不了的目录和损坏的缓存记录，历史数字继续保留。
- 修复出图失败与卡死：模型名含换行/控制字符不再让出图必挂；临时目录落在异常 `TMPDIR`（如 `/proc`）时不再卡住宿主；没有中文字体时自动改用英文标签；PNG 次要文字对比度提高。
- 极端数值与超长名称不再撑破界面：超大 token 数、超长模型名不会让状态条/回合脚注/面板数据超限或被硬截断；复制统计与面板统一显示 6 个模型。
- 统计口径与健壮性：零用量重结算、失败/重试调用、缓存损坏、保存与卸载竞态、不可读日志等边缘场景与引擎对齐；196 份真实日志按引擎记账口径逐会话对账一致。
- 安装器与发版更安全：不再修改 `$DSH_HOME` 外的文件权限；`--from` 指向自身副本不再自毁；`--force` 重装桥接前先备份并列出本地改动，手机内置桥接不被替换；`--dry-run` 零写入；拒绝 `/proc` 等伪文件系统上的 `DSH_HOME`。发布脚本预检分支/版本/CHANGELOG/tag 并 atomic push，`publish` 只由 tag 触发，另加 main/PR 的 Node 22/24 测试。

### English

- Verify no longer reports a false diff while a chat is still being written or a directory
  cannot be read for a moment; it names the unreadable paths instead, and the panel points
  out unreadable directories and damaged cache records while keeping the cached history.
- Image export is fixed: newlines/control characters in model names no longer break drawing,
  a hostile `TMPDIR` (e.g. `/proc`) can no longer wedge the host, hosts without a CJK font
  draw the English labels instead of tofu, and secondary PNG text got more contrast.
- Absurd totals and very long model names can no longer overflow the strip, turn notes, panel
  data or copied summary; the copy summary lists the same six models as the panel.
- Accounting is aligned with the engine on zero-token re-settlements, failed/retried calls,
  cache damage, save/dispose races and unreadable logs; all 196 real logs match the engine's
  accounting rule session by session.
- Safer installer and releases: it no longer changes permissions outside `$DSH_HOME`,
  `--from` pointed at its own copy no longer self-destructs, `--force` backs up the old bridge
  and lists local modifications first, the app's built-in bridge is never replaced, `--dry-run`
  writes nothing, and `$DSH_HOME` under pseudo filesystems is refused. The release script now
  preflights branch/version/CHANGELOG/tags and pushes atomically; publish runs from tags only,
  with new Node 22/24 CI for main and pull requests.

## 0.2.7

### 中文

- 面板每段卡片的标题行字号从 `subtitle` 缩到 `body`：窄屏下「本对话 29.3M tokens」原来会折成两行，和累计/今日不齐；现在五段标题都能一行放下。

### English

- The per-section headline now uses the `body` size instead of `subtitle`: on narrow screens
  "This chat 29.3M tokens" used to wrap onto a second line while the other sections did not.

## 0.2.6

### 中文

- 修复「核对」误报：一笔调用已经写进会话日志、插件还没来得及扫描时，面板和核对会各算一次、再减一次，显示「差 N tokens / N 次」。现在核对前先补扫日志，并且只把超出重算快照的调用算作未解释差额。
- 顺带修 `text` 风格的错误消息与两处内部清理，无行为变化。

### English

- Fix a false mismatch in Verify: when a call was already written to the session logs but the
  ledger had not scanned it yet, the panel and the recount counted it twice and then subtracted
  it again, reporting "N tokens / N calls off". Verify now refreshes the scan first and only
  counts pending calls beyond the recount snapshot as unexplained.
- Internal cleanup in the text-style error message and two small helpers; no behaviour change.

## 0.2.5

### 中文

- 命中率口径修正（0.2.4 的回归）：只有部分调用上报缓存计数时显示 `≈xx%`，不再整段变「—」。
- root 与 App 用户混用时，不再覆盖对方的缓存，并提示历史可能不全。
- 安卓 app 用户没有 HOME 时插件照常挂载，安装器不再崩溃。
- ADB / 本地目录安装改为先复制再安装，不再留下失效链接。
- 安全加固：异常/超大文件、受限权限、无 `/tmp`、可疑 PATH 一律安全处理（细节见 README「特殊环境」）。

### English

- Hit-rate fix (a 0.2.4 regression): when only some calls report cache counters it shows `≈xx%` instead of blanking every window.
- Root and app users no longer overwrite each other's cache; an owner mismatch is reported instead.
- The plugin now mounts when an Android app user has no HOME, and the installer no longer crashes.
- ADB / local-directory installs copy before installing, leaving no dangling links.
- Hardening for hostile files, restricted permissions, hosts without `/tmp` and untrusted PATH entries (see README "Special environments").

## 0.2.4

### 中文

- 修复安卓 proot 下所有日志被误判、面板只剩安装后一次调用的扫描问题。
- 日志不完整或被替换时历史不再归零/腰斩，按最完整可用的一代统计；缓存损坏回退 `.bak`。
- 修复移动/复制 `$DSH_HOME` 后历史翻倍（按会话 id 去重），并按引擎口径补计重试/失败调用。
- 日志解析改为流式，内存与耗时明显下降，兼容 Node 22/24 的 zstd 帧。
- 面板、出图、安装器与发布流程的一系列修复与加固（细节见提交记录）。

### English

- Fixed scanning on Android proot, where every log was misread as a symlink and the panel only showed the call made after install.
- An incomplete or replaced log no longer zeroes or halves history: the most complete usable generation is counted, and a damaged cache falls back to `.bak`.
- Fixed doubled history after moving or copying `$DSH_HOME` (de-duplicated by session id); retried/failed calls are now counted like the engine does.
- Log parsing is streamed, cutting memory and time, and works across Node 22/24 zstd frames.
- Various panel, image, installer and release fixes (see the commit history).

## 0.2.3

### 中文

- 会话日志被删后历史不再归零，从本地缓存保留；实时调用也写入缓存，重启不丢。
- 「核对」把已丢失日志排除在外并注明数量。
- 每个会话只计当前一代日志，避免格式迁移重复计数；支持未压缩日志。
- 修复「复制统计」的模型名与 tokens 显示错误。

### English

- History no longer resets when session logs are deleted: it is kept from the local cache, and live calls are persisted across restarts.
- Verify excludes lost logs and names how many are missing.
- Only the current generation per session is counted, so migrations cannot double count; uncompressed logs are supported.
- Fixed the model name and token display in "copy summary".

## 0.2.2

### 中文

- README 顶部换成 App 侧栏「插件」页签的真实截图，示例用量卡保留。
- 市场条目更新到 0.2.2（市场 PR #42）。

### English

- The README now shows a real screenshot of the app's Plugins tab; the sample card stays.
- The market entry was updated to 0.2.2 (market PR #42).

## 0.2.1

### 中文

- 按钮「导出图片」改名为「生成图片」，占位图提示同步更新。

### English

- The "Export image" button was renamed to "Generate image", with matching placeholder text.

## 0.2.0

### 中文

- 合并为一个面板（「Token 用量」），生成的图片直接显示在面板底部；未生成时用占位图。
- 移除「用量图」页签。

### English

- Merged into a single "Token usage" panel with the generated card at the bottom (placeholder until generated).
- Removed the separate "Usage image" tab.

## 0.1.2

### 中文

- README 增加「注意事项」（桥接、重读、导出、统计范围）。

### English

- README gained a Notes section (bridge, re-reading, export, counting scope).

## 0.1.1

### 中文

- 精简 README，加示例图；仓库描述与 topics。

### English

- Simplified the README, added a sample image, repository description and topics.

## 0.1.0

### 中文

- 首个公开版本：状态条、面板、回合脚注、导出用量卡、核对、复制统计。

### English

- First public release: status strip, panel, per-turn notes, usage card export, Verify and copy summary.
