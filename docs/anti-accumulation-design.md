# 长程抗信息堆积与热/冷信息分层设计（v0.7.0：阶段 A 实施契约 + 阶段 B 目标契约）

> 文档状态：**v2.2 定稿**（2027-01-01；经独立评审 A/B/C 多轮派审与 `resume` 复审，三位均明确给出「阶段 A 无未闭合项，可进入实现」与「阶段 B 无未闭合项」后落档）
>
> 版本与里程碑（按用户拍板）：
> - **v0.6.0（唤醒通道分层与 Codex 队列推送）先行独立发版**，不混入本设计任何代码。v0.6.0 的 AGENTS 分层受管段文案已额外收敛精简（极端长主机名压力下实测 ~4235B，满足 ≤4500B 跨机预算），本设计文档引用的 v0.6.0 基线预算以「阶段 A 不增加核心受管段字节数」为准（本稿阶段 A 核心受管段一行不改）。
> - 长程抗信息堆积专项**统一作为 `v0.7.0` 一个版本**交付（`FRAMEWORK_VERSION='0.7.0'`，CHANGELOG `## [0.7.0]`，版本事实源 git tag `v0.7.0`）。`v0.7.0` 内部分两个实施阶段：
>   - **阶段 A（内部热路径与运行态治理 + 纯增量紧凑 flag）**：本稿 §3–§4 为**函数/参数/分支级实施契约**。本轮复审要求三位评审均对阶段 A 明确给出「阶段 A 无未闭合项，可进入实现」后才允许写阶段 A 代码。
>   - **阶段 B（默认信息供给契约 + 热/冷双 API 与枚举正确性基线）**：本稿 §5 冻结**目标信息架构、字段真值表、计算顺序与安全不变量**（阶段 B 基线**不引入持久化按链缓存**，见 §5.2 论证）。本轮对阶段 B 要求评审确认「无原则性硬伤」，并允许同时标注「阶段 B 无未闭合项，可在阶段 A 落地后按 §5 进入实现」或「仅余列出的小项在编码前按 §5.5 参数表核对」。阶段 B 在阶段 A 验证稳定后于 `v0.7.0` 同一版本内推进，不单独发小版本。

## 修订摘要
- **版本结构（v1 → v2）**：取消独立 `0.6.1`，统一归入 `v0.7.0`；分两阶段「阶段 A / 阶段 B」，全文统一术语。R3 拆为 `R3-JSON`（两阶段机器接口底线）、`R3-A`（阶段 A 唯一默认输出例外），`R4` 统一防脑裂与 GC 边界。
- **热路径与 GC 安全（首轮三位 P0/P1 已闭合）**：`terminalBases` 由 `collectChains` 基于全量 `chains` Map 经导出 `computeTerminalBases` 计算并按内部开关返回（禁止用快照按 `mode`/收件人过滤的 map）；`listed` 按目录部分覆盖 + 原 `listFiles` 同口径规范化，快照只传实际读的当前 mode 两个数组（task 模式总 `readdir` 6→4）；自动 `.tmp` 清扫精确正则 + 死 pid 必条件（删除活 pid 超龄 OR 分支）且不扫 `.acks`/`.notifications`；`gc` 分支插在 `assertKnownFlags` 后、`resolveContext` 前；`doctor` 锁隔离 warning 带严格正则与 30s 龄门槛；`doctor --compact` 的 `auditNotes` 文案与 `--audit` 真实升级语义一致；`blockingTasksTotal` 阈值 `<10`/`===10`/`>10` 明确定义、两分支先剥旧键重算、`wait` 文本补 `blocking_tasks_total=`。
- **v2.0 → v2.1（第二轮复审意见吸收）**：
  - 补 `R3-A` 正式定义到 §0.3，`doctor --json` 嵌套 `pending` 在 R3-A 下带 `blockingTasksTotal` 写明。
  - `gc` C 类补齐 `cleanupRecordsBestEffort` 的 `export` 与 `mailbox-watch.mjs` 导入、`readPendingStateSync` 导入；state 文件正则收紧为 `/^(?:task|report)-[a-z0-9][a-z0-9-]*\.json$/`（符合 `AGENT_ID_RE`，杜绝误吞 `*.wait-lease.json` / `*.wait-presence.<pid>.json`）；`cleanupRecordsBestEffort` 返回实际删除文件数供 `removedWakeRecords` 使用。
  - `gc` 轻量上下文改为 `const { mainRoot } = locateMainRoot(...)` 解构与三参 `arg` 默认值；`doctor` 明确 `parseArgs` 初值 `compact:false` 与调用点传参、逐项 `statSync` try/catch；pid 校验统一 `Number.isSafeInteger(pid) && pid > 0`；`stats` 定为单对象解构可选键 `stats = null` 并区分 `archivedNoticeFullReads`；`collectChains` 邮箱根缺失早退分支同步 `includeTerminalBases` 规则。
  - 修正 protocol 指引指令，杜绝把 `chain-status` 与 `--audit` 写成连续混写串导致 `!protocol.includes(...)` 自撞测试；§3.2 标题与 §6.1 默认输出表述对齐。
  - 阶段 B 字段真值表按 `eventForActive`/`archivedEvent`/`vanishedEvent` 三类真实键分开；`pending` 定死「默认 JSON 兼容通道 + `pending --brief` 紧凑通道」双轨（不再二选一）；`fresh` 每次交付无条件覆写且交付事件与持久化事件同数组；`ensure` JSON 保留 `next` 原串只增结构化键；指针静态规则迁移清单按 `buildPointerText` 真实 5 类文案校正。
  - **阶段 B 缓存基线重大精简（采纳 C 评审论证）**：砍掉阶段 B 默认 `projections/` 持久化按链磁盘缓存与缓存 GC，改为「每轮完整文件名枚举（O(N_names) 字符串级）正确性基线 + 只对活跃/上轮活跃链做内存 `deriveChain` + 活跃正文每次读算 hash + 历史纯归档正文不读 + 可选进程内有界内存 memo」。理由：在枚举基线下文件名解析与分组已经完成，热路径要推导的链只剩活跃/上轮活跃（WIP）集合，磁盘 JSON 读写与 GC/并发/失效校验成本高于省下的纯 CPU 计算，还引入跨进程风险；精简后仍保留全部「内容读取/hash/推导/默认输出与 N 解耦」的核心收益。

---

## §0 背景、前置条件与硬红线

### 0.1 场景与目标
自驱动长程编程项目（数月、数千任务链）中，排除 agent 自身对话轮次自然产生的上下文，治理**框架自身**造成的两类问题：
1. **喂给 agent 的信息堆积**：默认输出把 O(N)（N = 历史归档链/文件总量）纯归档链与归档审计提示、O(WIP) 全量工作集快照（WIP = 当前未闭环活跃工作集）与静态样板话术，反复注入每轮输入。
2. **框架运行态堆积与热路径放大**：磁盘/GC 小缺口，以及 worker 每轮扫描与 CLI 查询对冷归档做全文重读/hash 与全量 `deriveChain` 推导。

### 0.2 已核实的代码事实基线（v0.6.0 代码；分层受管段文案以当前收敛精简后版本为准）
- **名册与路径规则**：`AGENT_ID_RE = /^[a-z0-9][a-z0-9-]*$/`（`teamwork-config.mjs:52`）；delivery state 文件名 `statePathFor` 为 `<stateDir>/<mode>-<agent>.json`（`mailbox-watch.mjs:194-196`）。同目录其它 `.json` 文件包括 `<mode>-<agent>.wait-lease.json`（`:623`）与 `<mode>-<agent>.wait-presence.<pid>.json`（`:986`，以及 legacy `<mode>-<agent>.wait-presence.json`）。`locateMainRoot(cwd)`（`mailbox-watch.mjs:116-123`）返回 `{ mainRoot, currentRoot }` 对象（git 失败抛 `WATCH_GIT_FAILED`、无主工作树抛 `WATCH_IDENTITY_UNKNOWN`）；`loadTeamworkConfig({ mainRoot, explicitPath: arg(args, 'config', null) })` 用法见 `:1582`。`arg(args, key, fallback)` 三参形式见 `resolveContext` 中 `stateDir` 解析 `:1598`。
- **已有界运行态（不改语义）**：`state.json` 的 `notifiedSnapshot.chains/notices` 只持久化活跃项（`mailbox-snapshot.mjs:822,885`；另有 `retained.problems` 存活跃问题 `:896`）；通知/确认历史写入截 100 条（`acknowledgementHistory` 元素为 `{ notificationId: string, sequence: 非负整数 }`，`validateState:123-131` 校验并 `slice(-100)`，写入点 `:574-577,625-628,1289-1294`）；outbox ≤20 份 + 最大序号兜底；`.acks/` 当前批次 `confirm` 后删、孤儿 ack 超 300s 清理。`wake-audit.jsonl` 单文件上限 1 MiB、只留当前与 `.1` 两代。`stateDir`（默认 `scripts/.run`）已入 `.gitignore`。
- **AGENTS 受管段**：`agentsSection` 核心受管段由 `init.mjs` 内联模板生成（不读 `templates/AGENTS.teamwork.md` 文件正文），有 ≤50 行 / ≤4500B 约束；分层段经 v0.6.0 预算修复后普通机器 id 下约 4130B、极端 35 字符 machineId + 长 host 下约 4235B（阶段 A 核心受管段一行不改、字节数零增量）。模板与 onboarding 有各自必留子串/禁词/行数锁（`integration-review.test.mjs:752-767` 模板、`:769-779` protocol、`:944-975` onboarding；`smoke.mjs:914-918` 模板路径子串）。
- **默认输出与热路径现状**：
  - `chain-status` 文本与 `--json` 默认含所有纯归档链，文本默认逐条打印 `archiveWarnings`（`chain-status.mjs:120-148,289-309,387-390`）；`chain-status` **无 `--audit` 参数**（`KNOWN_FLAGS` 在 `:324`）。`chain-status.mjs:56-61` 的 `listFiles(dir, active)` 第 2 参是 `active`：活跃过滤 `isFile() && name !== '.gitkeep'`，归档过滤 `isFile() && name !== '.gitkeep' && name.endsWith('.md')`，缺失目录返回 `[]`；`collectChains` 只在 `!fs.existsSync(mailboxRoot)` 时提前返回 `CHAIN_MAILBOX_MISSING`（`:72-81`）。
  - `doctor` 文本逐链打印所有链（`doctor.mjs:1148-1153`），`auditNotes` 默认打印前 20 条且带原文案 `auditNotes（仅审计，不计入默认退出码）`（`:1211-1216`，测试 `:3832` 匹配该子串）。`--audit` 把 `addAuditNote` 审计项以 `severity:'warning'` 写入 `issues`（`:1036-1039`）并移出 `auditNotes`、计入 `summary.warnings`/`exitCode`；`WAKE_UNCONSUMED` 等直接 `addIssue('info')` 的项在 `--audit` 下仍留 `auditNotes`。`doctor` 内部跑子进程 `chain-status --json`（返回 chain 带 `entries`），在 `collectChain`（`doctor.mjs:373-386`）映射时丢弃 `entries`；`watchers[].pending` 原样嵌入 `status` 的 `pending` 输出（`:948`，经 `pendingForRead` 实时重算）。`doctor` 的 `resolveToolPath` 在目标仓有安装副本时可能调旧版 `chain-status`（`:156-165`）。`parseArgs` 在 `:1222-1244`（初值 `:1223` 为 `{ dir:null, json:false, audit:false }`），`main` 调用 `:1253` 为 `formatReport(report)`，`formatReport` 只在 `report.chain?.state === 'ok'` 时进入 chain 段（`:1137`）。
  - 快照 `buildMailboxSnapshot` 签名是**单对象解构参数**（`:735-737`）；它只 `readdir` 当前 mode 的两个目录（`:739-740`：`activeNames = await listFiles(directory)`、`archivedNames = await listFiles(.../archive, true)`；快照 `listFiles` 仅过滤 `isFile()`，不排除 `.gitkeep`/非 `.md`；活跃 mode 目录缺失抛 ENOENT，archive 缺失返回 `[]`）。`scanMailboxOnce` 传入的 `previousSnapshot` 是 **`state.notifiedSnapshot`**（`mailbox-watch.mjs:217-220`）。快照的 `activeByChain`/`archiveByChain` 按 `acceptsEntry` 过滤且活跃 `roleProblems` 条目跳过（`:765,771-776`），**禁止用于 `terminalBases`**。
  - task 模式快照调全量 `collectChains`（`:857`）时后者另列 4 个目录，故 task 模式单轮共 **6 次目录 `readdir`**。`chainReport` 原仅用于 `chainStatuses` 与 `terminalBases`（`:858-864`）。`collectChains` 的 `ingest`（`:84-118`）把 notice 在 `:96-101` 单独入 `notices`（不进 `chain.entries`）；其余可解析 task/report（不论 `to`、不论 `roleProblems`）进 `chains` 的 `entries`（每个 Map 值 `entries.length` 恒 ≥1）。
  - `diffMailboxSnapshots` 用 `currentChain.archived.length > 0`（`:1094`）与 `archived.some(name)`（`:1101`）；`notificationIdFor(previousSnapshot, scan.retained, events)`（`:1228`）哈希 `retained` 与 events（不哈希 `current`）。同名 notice 同时在 active/archive 时 `validateNoticeSet` 判 `NOTICE_DUPLICATE` 使两者不在 `valid`。
  - `taskSchedulingSummary`（`:901-961`）只查 `current.chains` 中 `chain.active` 非空非 cancel 键的 `chainStatuses[base]`；`annotateAppend` 分支 `:934-940` 用 `{ ...item, ... }` 会保留 `item` 上的旧键（非 append 分支 `:924-926` 只剥 4 键）。`actionHint` 的 `hasTaskArchived` 分支不提阻塞任务。`formatMailboxEvent`（`mailbox-watch.mjs:280-296`）打印 `blocking_tasks` 不打印总数。`validateState`（`mailbox-snapshot.mjs:139-146`）对 `pendingNotification.events` 只校验 `action`/`chain` 字符串，**无键白名单**。
  - 事件 builder 真实键（`mailbox-snapshot.mjs:963-1027`）：
    - `eventForActive`：`action, kind, chain, version, round, revision, lifecycle, name, taskname, file, hash, from, to, previousVersion, previousFile, previousArchived, supersedes, baseline, baselineRelation, disposition, ...record.metadata`（metadata 9 键，值可为 null）；cancel 后新普通报告另附 `afterCancelReport`/`previousReporter`（`:1124-1128`）。
    - `archivedEvent`：仅 `action, kind, chain, version, name, taskname, file, previousFile, hash, lifecycle`（无 `round`/`revision`/`from`/`to`/metadata 展开）。
    - `vanishedEvent`：仅 `action, kind, chain, version, name, taskname, file, hash, abnormal: true`（无 `round`/`revision`/`lifecycle`/`from`/`to`/`previousFile`）。
    - `noticeEvent`（`:1029-1052`）：含 `file`、`sequence`（**notice 序号**，区别于批次顶层 `sequence`）、`sourceName`、`advisory`、`expired`、`truncated`、`excerpt`（`NOTICE_EXCERPT_LIMIT=4000` 截断，hash 对全文 sha256）等。
    - 邮箱级 `mailbox_problem`（`:1199-1210`）带 `chain: '<mailbox>'` 与嵌套 `problem: { code, detail }`；其它异常事件（`mutated_without_version_bump`/`version_regressed`/`vanished` 等）只有 `abnormal: true`，无 `problem` 键。
  - `wake/records`：`cleanupRecordsBestEffort`（`wake.mjs:237` 声明、**未 export**）同步、不取锁、内部全 catch，原调用点 5 处（`:655,1407,1431,1874,1926`）均在持 `push.lock` 时同步调用；`runWakeHookInner` skip 分支 `outcome = { okSup, errorCode }`（`:1284-1321`），写 skip 记录在 `try` 内、`:1325` 判 `if (outcome.okSup)`、`finally` 放锁。`mailbox-watch.mjs:62` 目前只 import `{ createDefaultRunner, executeManualWake, runWakeHook }` 自 `wake.mjs`；从 `mailbox-snapshot.mjs` 的 import 列表（`:66-84`）当前不含 `readPendingStateSync`（`:377` 已具名导出）。`mergeSuppressionEntries`（`wake.mjs:549-560`）当前 old 先遍历去重。
  - 锁与临时文件真实模板：worker `.lock` 记录 `{pid, startedAt, mode, agent, token, hostname}`，隔离名 `${lockPath}.stale.${randomUUID()}.${suffixToken}` 与 `${lockPath}.release.${token}`（`mailbox-watch.mjs:400,439`）；push `.push.lock` 记录 `{pid, token, at}`，隔离名 `${lockPath}.stale.${randomUUID()}` 与 `${lockPath}.release.${token}`（`wake.mjs:451,344`）；wait-lease `.reclaim.` 已有 `sweepLeaseMutexReclaimsSync` 自愈（`:681-761`），本设计不介入。临时文件：state/outbox/ack/lease 为 `${file}.${pid}.${uuid}.tmp`；handover 为 `<mode>-<agent>.handover.<pid>.<uuid>.tmp`（不含 `.json.`）；wake records 为 `${file}.${pid}.${uuid}.tmp`；push 短锁临时文件为 `${lockPath}.tmp.${pid}.${uuid}`（结尾非 `.tmp`）；presence 为 `${file}.tmp`（形如 `task-neko.wait-presence.123.json.tmp`）。`pidAlive` 是 `mailbox-watch.mjs:352-359` 模块内未导出函数。`pruneStalePresences(stateDir, mode, agent)` 为 async，清理 `stateDir` 内所有身份死 pid per-pid presence + 当前身份 legacy 单文件，内部容错。
  - CLI 分发：`mailbox-watch.mjs` `main()` 顺序为 `commands` 校验（`:1621`）→ `assertKnownFlags(args, command)`（`:1624`，`--force` 守卫在 `:1546-1548`）→ `const context = await resolveContext(args)`（`:1625`，内部强制 `resolveWatchIdentity`）。worker `run` 在 `:2046` 附近 `acquireForWorker` 成功取得 worker 锁。`ensure` 成功输出 JSON 键为 `sequence/pendingNotificationId/pendingSequence/next`（`ensureReport` `:1155-1162`），`next` 字符串有精确测试断言（`watcher-review.test.mjs:950-960,4892-4970`）。

### 0.3 硬红线（通用红线 + 阶段专属兼容契约）

**两阶段通用红线（违反任一条即评审不通过）**：
- **R1 归档事实源不动**：`task/archive/`、`report/archive/`（含 notice、旧 `-v`、`-cancel`）与 `delegations/` 永不自动删除、永不改写内容、永不改目录布局（不分片、不上 LFS/子模块/外仓冷存储）。
- **R2 `doctor` 只读**：任何模式（含 `--compact`）不创建/修改/删除文件、不改 mtime、不取 `gate-lock`、不执行 `ensure`/`stop`/`ack`/`wait`/`gc`。
- **R3-JSON 机器接口底线**：
  - `chain-status --json` **默认全量输出永远不变**（`chains` 含纯归档链、`archiveWarnings` 全量、无默认新增字段）；显式新 flag 只影响显式调用方。
  - `doctor --json` **默认只增键不删键、不改既有键类型与默认全量语义**：阶段 A 自身映射仅增 `hasActive`；其嵌套 `watchers[].pending` 透传自 `status`（`doctor.mjs:948`），在 `task_appended` 的 `blockers >= 10` 时随 `R3-A` 带 `blockingTasksTotal`。阶段 B 也不默认丢弃 `chain.scopes` 或 `pending`。
  - **③交付检查点**（`state.json` 的 `notifiedSnapshot`/`pendingNotification`/`sequence`、`.acks/`、outbox）**绝不由派生结果/缓存重建**；损坏仍按原错误码 fail-closed。`ack` 协议与 `ack` 幂等语义两阶段均不改。
- **R4 防脑裂与自动删除白名单**：
  - **锁隔离不自动删**：任何自动任务（worker 启动、`ensure`、定时循环）绝不删除根锁 `.lock`/`.push.lock` 及其 `.stale.*`/`.release.*` 隔离副本；锁隔离副本只能由显式 `gc --apply` 在 §3.4.2 全条件下删除或人工处理。
  - **自动删除白名单**：自动清理仅允许「§3.4.1 精确 `.tmp` 白名单且满足死 pid/超龄规则」与「死 pid presence」。**阶段 B 基线不创建持久化派生缓存目录、不新增缓存自动清理白名单**；若未来经独立实测设计引入持久化缓存，必须另立设计限定在专属根目录内、带自有 envelope 标记与合法命名、经 `realpath` containment 校验（拒绝 symlink/junction 越界）并单独评审。
- **R5 `blockingChains` 全量不截断**：任何阶段输出（含 JSON 与内部事件）都必须保留全量 `blockingChains`（功能输入）；只允许展示字段 `blockingTasks`/`triageHint` 截断并保留全量计数。

**阶段专属默认输出契约**：
- **R3-A 阶段 A 默认输出唯一例外**：阶段 A 除下述唯一例外，`pending`/`status`/`wait`/`ensure` 默认 JSON 字段、`pendingNotification` 持久化字段与 `formatMailboxEvent` 常规文本与 v0.6.0 **逐字节一致**。
  - **唯一例外**：`taskSchedulingSummary` 对 `task_appended` 注解事件，在 `blockers.length >= 10` 时新增整数键 `blockingTasksTotal`（`===10` 时 `blockingTasks` 完整 10 个、`triageHint` 原文案不变，仅多 `blockingTasksTotal: 10`；`>10` 时 `blockingTasks` 截前 10 且 `triageHint`/`actionHint` 带「等 N 个任务」，`blockingChains` 全量）；`formatMailboxEvent` 在带 `blockingTasksTotal` 的事件 `blocking_tasks` 之后追加 `blocking_tasks_total=<N>`。`blockers.length < 10` 时所有默认输出逐字节等于旧版。
  - 同批 `notificationId` 由事件哈希决定，在 `>=10` 时因新增 `blockingTasksTotal` 可能变化，属本例外允许范围；`doctor --json` 嵌套 `pending` 按 R3-JSON 同步透传该例外。`fresh`（阶段 B）与 `status.lastAck`（阶段 B）不在阶段 A 添加。
- **R3-B 阶段 B 默认 JSON 兼容契约**：`pending`（无 flag）、`status`、`wait --json`、`ensure` 的**默认 JSON 均只增键不删既有键、不改既有键语义**（`ensure` 的 `next` 字符串保持原语义；`fresh`/`lastAck` 仅为可选增量键）；所有三问紧凑精简走显式 `pending --brief` 与文本紧凑视图（§5.1）。阶段 B 允许 `NOTICE_EXCERPT_LIMIT` 下调导致默认 `pending` JSON 中 `excerpt`/`truncated` 产生更短前缀值（键名、类型与「前缀摘录/是否截断」语义不变），不视为违反 R3-B。

### 0.4 版本、前置条件与发布顺序
- **v0.6.0 先行独立发版**（不混入本设计代码；其分层受管段预算修复属于 v0.6.0 自身发布质量修复）。发版硬门禁：GitHub Actions `test.yml` 六矩阵（ubuntu/windows/macos-15-intel × Node 18/24）真实全绿后打注解 tag `v0.6.0` 推远端并建 GitHub Release（非 draft/prerelease）。
- **v0.7.0 实施基线**：v0.7.0 编码在 `v0.6.0` tag 落于 `main` 之后从干净 main 起步。阶段 A 与阶段 B 同属 `v0.7.0`；**首次写入 `v0.7.0` 代码时**把 `FRAMEWORK_VERSION` 从 `'0.6.0'` 改为 `'0.7.0'`、`CHANGELOG.md` 顶部加 `## [0.7.0] - <日期>`（保留 `[0.6.0]` 条目与 compare 链接，补 `[0.7.0]` compare 链接）、README 按实际 `^test(` 与 `EXPECTED_CHECKS` 重算同步，阶段 A/B 在同一 `0.7.0` 版本内累计完善 CHANGELOG 条目，保证每次提交时发布一致性机检通过。
- 本设计文件位于 `docs/`，随 `FRAMEWORK_COPY_SOURCES` 的 `docs/` 自动复制；不加入 `RUNTIME_REQUIRED`。

---

## §1 禁止回潮清单（前两轮已证伪做法）
1. 禁止把 `saveMergeKeep` 改为只回补 `handoffMap` 链（丢 `readyMap` 旧压制 → 并发串行回归）。
2. 禁止用快照 `activeByChain`/`archiveByChain`（按 `mode`/收件人/`roleProblems` 过滤）算 `terminalBases`。
3. 禁止把未经 `.gitkeep`/`.md` 过滤规范化的快照原始数组直接送进 `collectChains` 的 `ingest` 而不做同口径过滤。
4. 禁止自动删任何锁隔离副本；禁止仅凭超龄删存活 pid 的 `.tmp`；禁止扫描 `.acks/`、`.notifications/` 做自动 `.tmp` 清理；禁止 `gc` 用 `task-*.json` 宽匹配把 `.wait-lease.json`/`.wait-presence.*.json` 当 delivery state。
5. 禁止 `archive/index.jsonl` 事实索引、持久化「读游标」隐藏 pending、跨机全局序号/向量时钟、阶段 B 基线默认落盘 per-chain 缓存（§5.2）。
6. 禁止截断 `blockingChains`；protocol 中禁止把 `chain-status` 与 `--audit` 写成同一命令的连续参数串（`chain-status` 不接受该参数，`--audit` 仅 `doctor` 有）；禁止把 `doctor --audit` 描述成「展开 `auditNotes`」的方式。

---

## §2 三层数据模型与复杂度总纲

### 2.1 三层数据严格区分
| 层 | 内容 | 生命周期与写者 | 损坏/丢失后的行为 |
| --- | --- | --- | --- |
| **① 跨机共享事实层** | 信箱域内 `task/`、`report/` 及其 `archive/` md 文件；`delegations/` | 协议写入方原子写/移动；永不删归档 | 文件不可读/命名违规 → 现有 fail-closed `problems`/异常事件 |
| **② 可丢弃派生视图（阶段 B 基线不落盘）** | 进程内当轮文件名解析结果、内存 `chains` 分组、可选的进程内有界内存 memo | 从①确定性重算；只在 worker 进程内存存在，退出即丢，不跨进程共享，**不创建 `projections/` 缓存文件** | 丢失/worker 重启 → 下轮扫描自然重算；绝不由②反推③ |
| **③ 交付检查点** | `state.json`（`notifiedSnapshot`/`pendingNotification`/`sequence` 等）、`.acks/`、`.notifications/` outbox | worker 单写者持锁原子写 + `ack` 协议 | 损坏 → `WATCH_STATE_CORRUPT`/`WATCH_ACK_CORRUPT` fail-closed，**绝不由②重建** |

`buildMailboxSnapshot` 的 `previousChains`/`previousNotices` 固定来自入参 `previousSnapshot = state.notifiedSnapshot`（③），`current` 仅供本轮内存 diff/调度与 `expired` 判断，不参与 `notificationIdFor` 哈希输入。

### 2.2 复杂度判据（诚实分期）
- **阶段 A 实际达成范围**：消除历史纯归档 notice 每轮全文读取/hash/excerpt 与纯归档链 `deriveChain` 两类重成本，task 两个目录复用 `listed` 省 2 次 `readdir`；**仍保留**四目录文件名级 `readdir`/解析/`chains` Map/`validateNoticeSet`/高水位遍历（O(N_names) 名字级），`current.chains` 每个相关链的 `archived` 数组长度仍随链内归档历史增长。**阶段 A 不声称达到 O(WIP+Δ)**。
- **阶段 B 目标（基线口径）**：**内容正文读取、正文 sha256、链状态 `deriveChain` 计算量与默认热输出**只依赖 `WIP + Δ`（不读历史纯归档正文、不推导纯归档链）；**默认正确性路径仍每轮做完整文件名枚举（O(N_names) 字符串级）**，不把「总扫描耗时无条件 O(WIP+Δ)」当承诺——只有满足严格覆盖证明（§5.2）时才可低于 O(N_names)。跨链耦合仅在活跃 WIP（`taskSchedulingSummary` 的 `workRows` 阻塞与 `eventForActive` 的 `otherBaselines`），单链 `deriveChain` 只依赖本链 `entries` 与 `coordinator`（与执行者 agent 无关）。

### 2.3 阶段划分总览
- **阶段 A（§3–§4）**：§3.1 热路径减负；§3.3 `wake` records skip 节流清理 + `mergeSuppressionEntries` 新值优先；§3.4 安全 GC 与 `doctor` 只读锁隔离告警；§3.2 纯增量 `chain-status --active`/`--compact-warnings`、`doctor --compact` 与巡检引导；§3.5 大批展示截断（R3-A 唯一默认例外）。
- **阶段 B（§5）**：默认「三问决策差分」视图（`pending --brief` + `wait`/`ensure`/巡检文本升级，遵守 R3-B）、`fresh` 标记、push 指针最小化、`lastAck`、热/冷双 API 与「枚举正确性基线 + 可选进程内 memo」（不落盘缓存）。同属 `v0.7.0`。

---

## §3 阶段 A 代码级实施契约

### 3.1 `chain-status.mjs` 与 `mailbox-snapshot.mjs` 热路径改造

#### 3.1.1 `collectChains` 第 4 参 `options` 与导出 `computeTerminalBases`
- 签名：`export function collectChains(mailboxRoot, config, machine = null, options = {})`。3 参调用或 `options` 三内部键均为默认时返回值与 HEAD 原版**逐字段逐值相等**（默认返回对象**绝不新增 `terminalBases` 键**）。
- **入口最先校验**：若 `options.deriveOnly !== null && options.deriveOnly !== undefined && options.deriveOnly !== 'active-entries'`，在函数入口、文件存在性检查**之前**同步抛 `TypeError`。
- `options` 仅识别三个内部键（其它键忽略不抛）：
  1. **`options.listed`**：`null`（默认）或部分覆盖对象（键 `taskActive`/`taskArchived`/`reportActive`/`reportArchived`，值为该目录原始文件名数组）。**逐目录判定**：某键值是数组时跳过该目录 `listFiles` 并做保序 `.filter` 复制——`*Active`：`typeof name === 'string' && name !== '.gitkeep'`；`*Archived`：`typeof name === 'string' && name !== '.gitkeep' && name.endsWith('.md')`（与 `chain-status.mjs:56-61` 名称过滤一致；`collectChains` 不重新 stat 文件类型，调用方保证来自目录文件项）。键缺失/非数组时该目录单独回落原 `listFiles(...)`（缺失目录返回 `[]`；`mailboxRoot` 不存在仍走 `:72-81`）。规范化后文件名进原 `ingest` 不放宽校验；不改入参数组。
  2. **`options.deriveOnly`**：默认（`null`/`undefined`）全量 `deriveChain`；`'active-entries'` 时只对 `chain.entries.some(e => e.area === 'active')` 的链调用 `deriveChain` 并放入 `results`，未选中链不产生 `CHAIN_ARCHIVE_INCONSISTENT`；文件名解析层 `problems`/`warnings`/`CHAIN_ARCHIVE_UNPARSED_FILE` 与 `:124-133` notice 校验部分 `archiveWarnings` 照常产生；`blockingCount`/`hasBlockingAbnormal` 按过滤后 `results` 重算。
  3. **`options.includeTerminalBases`**：`=== true` 时返回对象附加 `terminalBases` 键；默认不加该键（含 `!fs.existsSync(mailboxRoot)` 的 `:72-81` 早退分支也要遵循同一规则：早退返回对象加 `...(options.includeTerminalBases === true ? { terminalBases: [] } : {})`，且 `deriveOnly` 非法值的 `TypeError` 检查在早退之前）。
- 导出纯函数（唯一名称）：
  ```js
  export function computeTerminalBases(chains) {
    const out = [];
    for (const chain of chains) {
      if (chain && typeof chain.base === 'string'
          && Array.isArray(chain.entries) && chain.entries.length > 0
          && !chain.entries.some((entry) => entry.area === 'active')) {
        out.push(chain.base);
      }
    }
    return out.sort();
  }
  ```
  `collectChains` 在 `chains` Map 收集完成后、执行 `deriveOnly` 过滤循环**之前**，仅当 `options.includeTerminalBases === true` 时计算 `computeTerminalBases(chains.values())` 并写入返回对象 `terminalBases`（默认分支不计算、不加键）。入参 `chains.values()` 是含全部收件人与含 `roleProblems` 条目的全域 task/report Map（notice 已在 `ingest` 排除），与旧 `:861-864` 过滤严格等价（纯无活跃条目链 `anyActive=false` → `errors` 恒空 → 状态必为 `归档完成`/`已取消`）。代码注释标明三内部键仅内部热路径使用。

#### 3.1.2 `buildMailboxSnapshot` 热路径接入
- 在 `mode === 'task'` 下、原 `:857` 位置（`current.chains` 循环之后、notice 循环使用 `terminalBases` 之前）调用：
  ```js
  const chainReport = mode === 'task'
    ? collectChains(mailboxRoot, config, machine, {
      listed: { taskActive: activeNames, taskArchived: archivedNames },
      deriveOnly: 'active-entries',
      includeTerminalBases: true,
    })
    : null;
  ```
  （`activeNames`/`archivedNames` 为快照 `:739-740` 已读到的两个原始数组变量，实现时用实际变量名，不重读目录。）
- `chainStatuses`：`Object.fromEntries((chainReport?.chains ?? []).map(c => [c.base, c.status]))`——**仅含活跃条目链的稀疏 map**。`taskSchedulingSummary` 只查 `current.chains` 中 `chain.active` 非空非 cancel 的 base（必有活跃 task → 必命中稀疏 map，单链 `deriveChain` 值与全量一致），未命中键走原 `?? '待实施'`。测试只对被查询键对拍。
- `const terminalBases = new Set(chainReport?.terminalBases ?? []);`；**禁止**再从 `chainReport.chains` 过滤 `terminalBases`。
- `record.expired = terminalBases.has(record.base) || previousNotices[record.name]?.active?.expired === true`（原式一字不改）；`mode !== 'task'` 保持 `chainReport = null` 原行为。

#### 3.1.3 `current.chains` 与 `archived` 数组保持原样
- 不删减 `current.chains[base].archived` 字段结构，不改 `current.chains` 键范围（`relevant`）；复杂度边界已在 §2.2 诚实声明。

#### 3.1.4 归档 notice 按需读正文、`current.notices` 收敛与 `stats` 计数参数
- `archivedHighWater`（`:834-838`）与 `WATCH_NOTICE_SEQUENCE_REGRESSED`（`:839-855`）完全不动；`previousNotices = previousSnapshot?.notices ?? {}`（`:825` 原式）。
- notice 循环：
  1. `if (notice.to !== agent) continue;`
  2. `if (notice.area === 'archived' && !Object.prototype.hasOwnProperty.call(previousNotices, notice.name)) continue;`（不读正文、不进 map）。
  3. 其余照常 `readNoticeRecord`、算 `record.expired` 原式、放入 `activeNotices`/`archivedNotices`。
  4. `relevantNotices = new Set([...Object.keys(previousNotices), ...activeNotices.keys()])`（`active ∪ previous`）；`current.notices[name]` 对象形状与 `:881-884` 原式一致；`retained.notices` 只 `if (active)` 不变。同名同时在 active/archive 的 notice 已被 `validateNoticeSet` 以 `NOTICE_DUPLICATE` 从 `valid` 排除，不会进入本循环。
- 契约注明：`current.notices` 不再含未被 `previousNotices` 引用的纯归档 notice 键（仅供本轮 diff/事件用；`retained`/`notificationIdFor` 不依赖它）；良性差异：历史纯归档 notice 在扫描中被外部移动删除不再触发 `WATCH_SNAPSHOT_RETRY`。
- **`stats` 统计参数（确定写法）**：`buildMailboxSnapshot` 是单对象解构参数，在解构中追加 `stats = null`；在每次 `readNoticeRecord` 成功返回之后写（失败重读不计入成功读取数）：
  ```js
  if (stats) {
    stats.noticeFullReads = (stats.noticeFullReads ?? 0) + 1;
    if (notice.area === 'archived') stats.archivedNoticeFullReads = (stats.archivedNoticeFullReads ?? 0) + 1;
  }
  ```
  生产 `scanMailboxOnce` 调用**不传 `stats`**，返回对象形状与生产开销不变（无模块级全局计数器）。测试直接 `import { buildMailboxSnapshot }`（`mailbox-snapshot.mjs:735` 已为 export）并传 `buildMailboxSnapshot({ ..., stats: {} })`，无需新增导出，历史纯归档零读断言用 **`stats.archivedNoticeFullReads`**。

#### 3.1.5 `pending`/`status` 实时调度注解的 `collectChains`
- `mailbox-watch.mjs:1694-1733`（`pendingForRead`）调 `collectChains` 传 `{ deriveOnly: 'active-entries' }`（不传 `listed`，`includeTerminalBases` 缺省 false）。被查 `base` 均有活跃 `chain.active`，覆盖完备；用对拍测试验证 `pending`/`status` 调度输出与全量一致。

### 3.2 纯增量紧凑查询 flag 与巡检引导（除 §3.5 R3-A 总数增量外，默认输出逐字节不变）

#### 3.2.1 `chain-status.mjs` 的 `--active` 与 `--compact-warnings`
- `KNOWN_FLAGS`（`:324`）加 `'--active'`、`'--compact-warnings'`。
- 若出现 `--active=...` 或 `--compact-warnings=...` → `fail('CHAIN_BAD_ARGS', '--active 与 --compact-warnings 不接受赋值参数')`。
- `--compact-warnings` 与 `--json` 同用 → `fail('CHAIN_BAD_ARGS', '--compact-warnings 仅支持文本输出（--json 始终保留全量 archiveWarnings）')`。
- `only` 处理：改 `const only = arg(args, 'chain') || null;`（`--chain=` 空串归一为 `null` 视为未提供，与原 `if (only)` 无过滤行为一致），过滤块统一 `if (only !== null)`。先执行原 `--chain` 过滤（含 `:382` `archiveWarnings` 按 base 过滤与 `blockingCount` 重算），`--active` 对每个 `scope` 执行 `scope.chains = scope.chains.filter(c => Array.isArray(c.entries) && c.entries.some(e => e.area === 'active'))` 并重算 `blockingCount`/`hasBlockingAbnormal`；最后做 `if (only !== null && !scopes.some(s => s.chains.length > 0)) fail('CHAIN_NOT_FOUND', \`没有链：\${only}\`)`（`--active --chain <纯归档>` 报 `CHAIN_NOT_FOUND`）。
- `scope.problems`/`warnings` 不动；`scope.archiveWarnings` 数组本身不受 `--active` 改动；`--active --json` 输出 `{ scopes }`（`chains` 为子集、`archiveWarnings` 同默认或 `--chain` 后数组），`hasError` 与退出码与不加 `--active` 一致。默认不带新 flag 时文本与 `--json` 与现在逐字节一致。
- `formatScope(result, showMachine, options = {})`：`options.compactWarnings === true` 且 `(result.archiveWarnings ?? []).length > 0` 时跳过逐条循环，输出一行 `` ~ CHAIN_ARCHIVE_SUMMARY: 共 ${result.archiveWarnings.length} 条归档审计提示（去掉 --compact-warnings 查看明细） ``（`archiveWarnings` 空则无此行）。缺省第 3 参逐字节同旧。

#### 3.2.2 `doctor.mjs` 的 `--compact` 与 `hasActive` 增量键
- `collectChain` 映射时加 `hasActive`：
  `const hasActive = Array.isArray(rawChain.entries) ? rawChain.entries.some((e) => e && e.area === 'active') : true;`
  （旧版 `chain-status` 输出缺 `entries` 时回落 `true` fail-visible。）
- `parseArgs`：初值对象改为 `{ dir: null, json: false, audit: false, compact: false }`（`:1223`）；认 `item === '--compact'` 设 `true`（`--compact=...` 走 else `DOCTOR_BAD_ARGS`）；`options.compact && options.json` → `fail('DOCTOR_BAD_ARGS', '--compact 仅支持文本输出（--json 输出结构化全量摘要）')`；未知参数消息可用列表改为 `（可用：--dir <repo> --json --audit --compact）`；文件头用法注释（`:20-21` 附近）同步补 `--compact`。
- `main` 调用点（`:1253`）改为：`options.json ? JSON.stringify(report, null, 2) : formatReport(report, { compact: options.compact })`。
- `formatReport(report, options = {})`：缺省 `{}` 输出与现在**逐字节一致**（保留 `/auditNotes（仅审计，不计入默认退出码）/` 原文）。`options.compact === true` 时仅改：
  1. `report.chain?.state === 'ok'` 分支内 chain 循环只打印 `chain.hasActive === true` 行；某 scope 过滤后 0 条不打印占位；全部 scope 合计 0 行且头部 `chainCount > 0` 时打印一行 `  （纯归档链已折叠；全量列表用 --json 或去掉 --compact）`。头部 `:1147` 汇总行不动。
  2. `auditNotes` 段在 `auditNotes.length > 0` 时只输出一行 `` auditNotes: ${auditNotes.length} 条（仅审计，不计入默认退出码；明细请去掉 --compact 或用 --json 查看全量） ``，不展开前 20 条；空时不输出。
  其它段（含 `issues`、`watchers`、`note:`）不动；`summary` 与 `exitCode` 不变。允许 `--compact --audit`：`--audit` 把归档审计升级为 warning 进 `issues`（文本 `issues` 块显示并影响退出码），剩余 info `auditNotes` 仍折叠；文案绝不把 `--audit` 说成查看 `auditNotes` 明细的方式。

#### 3.2.3 固定文案与引导落点（核心受管段不动）
- **`init.mjs` 核心受管段 `agentsSection` 一行不改**（维持 v0.6.0 精简后的字节数，`wka` 矩阵预算继续过）。
- **`init.mjs:3125` `nextActions` 自检行整行替换为**（无 `&&`/`$(`，抽出脚本路径均存在）：
  ```js
  nextActions.push(`端到端自检：node ${scriptsRel}/doctor.mjs（只读体检：配置/运行文件/链/工作树/路线图/监控布防；--json 机读）；日常紧凑巡检：node ${scriptsRel}/chain-status.mjs --active --compact-warnings 或 node ${scriptsRel}/doctor.mjs --compact（默认全量输出与 --json 契约不变）`);
  ```
- **`templates/AGENTS.teamwork.md`**：独立新 bullet 追加到「门禁互斥」小节末尾（当前 `:132` 之后），不改任何现有行（不碰 `:82-83` 跨行正则与 `:752-767` 子串）：
  ```md
  - 日常紧凑巡检（不列全量历史）：`node scripts/agentTeamWork/scripts/chain-status.mjs --active --compact-warnings`；`node scripts/agentTeamWork/scripts/doctor.mjs --compact`（全量明细用 `--json` 查看；参数与语义见 `scripts/agentTeamWork/docs/protocol.md`）。
  ```
- **`docs/protocol.md`（§5/§8）**：
  - 写 `chain-status --active`（含 `--chain` 组合与 `CHAIN_NOT_FOUND`、退出码不变、`--json` 下 `chains` 子集但 `archiveWarnings` 数组不变）与 `--compact-warnings`（文本专用、计数为当前 scope 输出 `archiveWarnings` 数组条数：`--active` 不缩小它、与 `--chain` 组合时按 `--chain` 过滤后计；与 `--json` 互斥报 `CHAIN_BAD_ARGS`）。对 `chain-status` 参数范围只写「`chain-status` 不接受 `--audit` 参数（该参数仅属于 `doctor`）」，**protocol 文本中不得拼出 `chain-status` 后紧跟空格和 `--audit` 的连续字样**（§4.2 断言 `!protocol.includes('chain-status --audit')`）。
  - 写 `doctor --compact`（文本专用、与 `--json` 互斥、折叠纯归档链行与 `auditNotes`、不改 `summary`/退出码、`hasActive` 为 `--json` 只增键；`auditNotes` 明细用 `--json` 或去掉 `--compact`；`--audit` 是把归档审计升级为 warning 计入 `issues`/`summary`/退出码；`--compact --audit` 行为见 §3.2.2）及 §3.5 `blockingTasksTotal`/`blocking_tasks_total=` 规则（`blockingChains` 全量）。
- **阶段 A 不改 `docs/agent-onboarding.md`**。

### 3.3 `wake.mjs` records 清理与压制合并

#### 3.3.1 `mergeSuppressionEntries` 新值优先
- 先遍历 `nextList` 中 `entry && typeof entry.chain === 'string'` 项（`seen` 去重，同数组重复取首个），再遍历 `oldList` 追加 `chain` 不在 `seen` 的项。保留输入 entry 原引用，不改入参。`old` 独有项 100% 保留（`saveMergeKeep` 失败恢复语义不变，N6-1 与 `§7.4e` `keep-me` 原测试通过）。`saveReplace` 不变。

#### 3.3.2 `cleanupRecordsBestEffort` 本体不节流 + skip 外部节流 + 导出与返回删除数
- 在 `wake.mjs` 把 `:237` 改为 **`export function cleanupRecordsBestEffort({ watchStateDir, now, currentNotificationId = null, stateFilePath = null, extraKeepIds = [], fsImpl = fsSync } = {})`**。
  - 参数只加 `extraKeepIds = []`，**不加 `pendingIdHint`/`forceCleanup`/`clockNow`，函数内不做节流**。
  - `keep` 组装：`currentNotificationId` 非 null 加入；`extraKeepIds` 中非空字符串全加入；`stateFilePath` 为非空字符串时按原 `readPendingStateSync(stateFilePath)` 取当前 pending id 加入（原 try/catch 容错）。`stateFilePath` 为 `null`/`undefined` 时不调 `readPendingStateSync`。
  - 原 7 天/500 条按 `parsed.at`（回退 `mtimeMs`）裁剪逻辑不变；内部维护 `let removedCount = 0;`，**7 天裁剪循环与 500 条上限循环**中每成功 `unlinkSync` 一个文件都执行 `removedCount += 1`；**所有提前返回与兜底路径均返回整数**：`readdirSync` 失败/records 目录不存在的内层 `catch` 改为 `return 0;`、最外层 `catch` 后统一返回已累计整数 `removedCount`（初始化为 0，故所有路径均返回整数），正常路径末尾 `return removedCount;`。既有 5 处调用点忽略返回值、位置与传参完全不变（清理频率不变）。
- 新增模块级 `const skipCleanupLastRunAt = new Map();`（key = `watchStateDir`）与内部函数 `shouldRunSkipRecordCleanup(watchStateDir, clockNow = () => Date.now())`：
  - 无记录或 `clockNow() - last >= 60_000` → `set(watchStateDir, clockNow())` 返回 `true`；
  - 否则 `readdirSync(wakeRecordsDirFor(watchStateDir))`（try/catch 返回 `[]`）计 `.json` 文件数 `> WAKE_RECORD_MAX_COUNT`（500）时同样更新时间并返回 `true`；其余返回 `false`。
  - 导出测试钩子 `export function __resetSkipCleanupThrottleForTest() { skipCleanupLastRunAt.clear(); }`（注释标明仅测试用）。
- 自动 `skip` 分支接入：在 `runWakeHookInner` skip 分支 `try` 内、`outcome` 计算完成后（`finally` 放锁之前）调用：
  ```js
  if (outcome.okSup && shouldRunSkipRecordCleanup(watchStateDir)) {
    cleanupRecordsBestEffort({
      watchStateDir, now, currentNotificationId: notificationId, stateFilePath, fsImpl,
    });
  }
  ```
  与 `:1325` `if (outcome.okSup)` 变量名一致；函数同步、不取锁（已持 `push.lock` 无死锁）、内部全 catch。

### 3.4 运行态安全 GC 与 `doctor` 只读补扫

#### 3.4.1 自动 best-effort 清扫（worker 持锁后触发）
- **触发点**：worker `run` 在 `acquireForWorker` 成功取得锁（`:2046` 附近）之后、主循环之前执行一次；外层 `try/catch`，异常只打 stderr `watch_warning=WATCH_TMP_SWEEP_FAILED:...` 不阻断启动；不在 `ensure`、不在未持锁窗口执行。
- **presence**：`await pruneStalePresences(stateDir, mode, agent)`（async，清 `stateDir` 所有身份死 pid per-pid presence + 当前身份 legacy 单文件，复用原函数）。
- **`.tmp` 清扫（写在 `mailbox-watch.mjs` 内，直接用模块内 `pidAlive`）**：
  - 扫描目录仅 `stateDir` 根目录、`stateDir/wake/`、`stateDir/wake/records/` 的直接文件（`withFileTypes:true` 且 `entry.isFile()`，不跟随符号链接/目录）；**不扫** `.acks/`、`.notifications/` 子目录与信箱 `task/archive/.mailbox-task-*.tmp`（注释写明保守不覆盖）。
  - 白名单正则（UUID 段统一 `[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`；A/B 仅 1 个捕获组即 pid）：
    - A 类：`/^[^/\\]+\.(\d+)\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.tmp$/`（`${file}.${pid}.${uuid}.tmp`，含 handover）→ `pid = Number(match[1])`。
    - B 类：`/^[^/\\]+\.tmp\.(\d+)\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/`（`${lockPath}.tmp.${pid}.${uuid}`）→ `pid = Number(match[1])`。
    - C 类：`/^[^/\\]+\.json\.tmp$/`（`${file}.json.tmp`，如 presence `.tmp`）；辅助正则 `/\.wait-presence\.(\d+)\.json\.tmp$/` 可提取 `presencePid`。
  - 删除条件（`now = Date.now()`）：
    - A/B 类：`Number.isSafeInteger(pid) && pid > 0 && pidAlive(pid) === false` **且** `stat.mtimeMs <= now && now - stat.mtimeMs > 300_000`（5 分钟）；pid 存活或探测异常一律跳过，无年龄替代分支。
    - C 类：`stat.mtimeMs <= now && now - stat.mtimeMs > 1_800_000`（30 分钟）；若提取出 `presencePid` 且 `Number.isSafeInteger(presencePid) && presencePid > 0 && pidAlive(presencePid) === true` 则跳过。
    - 删除前重新 `statSync` 确认 `isFile()`、`mtimeMs` 未变且年龄仍达标，再 `unlinkSync`；单项错误吞掉跳过。

#### 3.4.2 显式 `mailbox-watch.mjs gc` 子命令
- **前置导出与导入（必须实现）**：
  - `wake.mjs` 按 §3.3.2 `export cleanupRecordsBestEffort`；
  - `mailbox-watch.mjs:62` 从 `./lib/wake.mjs` 的 import 改为 `import { cleanupRecordsBestEffort, createDefaultRunner, executeManualWake, runWakeHook } from './lib/wake.mjs';`；
  - `mailbox-watch.mjs:66-84` 从 `./lib/mailbox-snapshot.mjs` 的既有 import 列表中加入 `readPendingStateSync`（按字母序插入，不改其它导入项）。
- **参数守卫**：
  - `commands` Set（`:1621`）加 `'gc'`；`KNOWN_FLAGS`（`:1539`）加 `'--apply'`（`--mode`/`--agent`/`--config`/`--state-dir` 已在集合中，Set 不重复）。
  - 在 `assertKnownFlags` 的 `--force` 守卫旁加：`if (command !== 'gc' && args.some((item) => item === '--apply' || item.startsWith('--apply='))) fail('WATCH_BAD_ARGS', '--apply 仅 gc 子命令支持');` 与 `if (args.some((item) => item.startsWith('--apply='))) fail('WATCH_BAD_ARGS', '--apply 不接受赋值参数');`。
- **插入点与轻量上下文**：
  - 在 `main()` 的 `assertKnownFlags(args, command)`（`:1624`）之后、`const context = await resolveContext(args)`（`:1625`）**之前**插入 `if (command === 'gc') { ... return exitCode; }`。
  - 独立解析代码（与现有源码函数签名逐字匹配，不进 `resolveContext`）：
    ```js
    const { mainRoot } = locateMainRoot(process.cwd());
    const configRaw = arg(args, 'config', null);
    const stateDirRaw = arg(args, 'state-dir', null);
    if (configRaw !== null && String(configRaw).trim() === '') {
      fail('WATCH_BAD_ARGS', '--config 需要非空文件路径');
    }
    if (stateDirRaw !== null && String(stateDirRaw).trim() === '') {
      fail('WATCH_BAD_ARGS', '--state-dir 需要非空目录路径');
    }
    const config = loadTeamworkConfig({ mainRoot, explicitPath: configRaw });
    const stateDir = path.resolve(stateDirRaw ?? path.join(mainRoot, config.stateDir, 'mailbox-watch'));
    ```
    **安全要点**：`arg`（`mailbox-watch.mjs:325-336`）对 `--state-dir=` 或 `--state-dir ""` 返回 `''` 而**不走第三参 fallback**，三参默认值挡不住空串，`path.resolve('')` 会落到 `process.cwd()`；`--config=` 同理。因 `gc` 有删除能力，必须如上显式拒绝空 `--state-dir` 与空 `--config`。git 外失败沿用 `WATCH_GIT_FAILED`/`WATCH_IDENTITY_UNKNOWN`。`gc` 不调用 `resolveContext`/`resolveWatchIdentity`；`--work-root`/`--interval-ms` 等无关参数在 `gc` 中忽略（协议注明 `gc` 使用 `--state-dir`/`--config`/`--mode`/`--agent`/`--apply`）。
  - `--mode`/`--agent` 前缀过滤：必须同时给出或同时不给（只给其一 `fail('WATCH_BAD_ARGS', ...)`）；给时校验 `mode ∈ {'task','report'}` 且 `/^[a-z0-9][a-z0-9-]*$/.test(agent)`（不符合报 `WATCH_BAD_ARGS`），候选匹配时只处理以 `${mode}-${agent}.` 开头的文件名（B 类仍用完整正则提取前缀核对相等）。
  - `gc` 绝不发 stop、不 ensure、不取 `gate-lock`、不动信箱；dry-run（无 `--apply`）零写盘、零删文件、不建目录。
- **候选评估（dry-run 与 `--apply` 同逻辑；`now = Date.now()`）**：
  - **A 类（普通孤儿）**：符合 §3.4.1 A/B/C `.tmp` 全部条件 → 候选；以及 `stateDir` 根目录正式 presence 文件匹配 `/^((?:task|report)-[a-z0-9][a-z0-9-]*)\.wait-presence\.(\d+)\.json$/`（`match[2]` pid 满足 `Number.isSafeInteger` 且 `pidAlive(Number(match[2])) === false`，不匹配 legacy 无 pid 文件或转交 presence 清理只限死 pid 显式规则）→ 候选。dry-run 列入 `candidates`；`--apply` 经删除前 `statSync` mtime 复核后 `unlinkSync`。
  - **B 类（锁隔离副本；dry-run 列候选，`--apply` 全条件满足才删）**：
    - worker（在 `stateDir` 根目录扫）：`/^((?:task|report)-[a-z0-9][a-z0-9-]*)\.lock\.(?:stale\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.[^/\\]+|release\.[^/\\]+)$/` → 根锁 `path.join(stateDir, `${match[1]}.lock`)`。
    - push（在 `stateDir/wake/` 下扫）：`/^((?:task|report)-[a-z0-9][a-z0-9-]*)\.push\.lock\.(?:stale\.[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|release\.[^/\\]+)$/` → 根锁 `path.join(stateDir, 'wake', `${match[1]}.push.lock`)`。
    - 不匹配上述两正则的 `.stale.`/`.release.` 文件（含 `.reclaim.`、`.mutex`、`.active.` 或怪名）不进 B 候选，可计 `skippedReasons.non_candidate_isolate++` 或直接忽略（定为忽略只扫命中正则项，未命中不进 skipped 统计，保持输出可预期）。
    - 条件：B2 `stat.size <= 65536`、读取文本 `JSON.parse` 为 plain object、`typeof obj.token === 'string' && obj.token !== ''`、`Number.isSafeInteger(obj.pid) && obj.pid > 0`（否则 `invalid_record`）；B3 `pidAlive(obj.pid) === false`（true 或抛错 → `pid_alive_or_unknown`）；B4 `stat.mtimeMs <= now && now - stat.mtimeMs >= 600_000`（否则 `too_recent`）；B5 `!fs.existsSync(rootLockPath)`（否则 `root_lock_present`）；B6 仅 `--apply` 删除前重读文件文本与 `stat.mtimeMs` 与初读完全一致才 `unlinkSync`（否则 `changed`）。单项 `unlinkSync` 异常进 `failed`（`{ file: 相对路径, code }`）不中断。
  - **C 类（wake 过期 records；dry-run 只报 `recordsPresent` 整数，`removedWakeRecords=0`，不计入 `wouldRemove`）**：
    - `apply === true` 时先收集 `extraKeepIds`：扫描 `stateDir` 根目录 `entry.isFile()` 且 basename 精确匹配 **`/^(?:task|report)-[a-z0-9][a-z0-9-]*\.json$/`**（符合 `AGENT_ID_RE` 与 `statePathFor` 口径，**天然排除** `task-<agent>.wait-lease.json`、`task-<agent>.wait-presence.<pid>.json`、`.handover` 等含点后缀文件与目录）的文件，逐个 `readPendingStateSync(file)` 取 `state.pendingNotification?.id`（非空字符串才加入 `extraKeepIds`）。**任一文件读取/校验抛错 → 整体跳过 C 类**，`skippedReasons.state_unreadable = (skippedReasons.state_unreadable ?? 0) + 1`（`skippedCount` 同步累加），绝不用残缺 keep 删。
    - 全部成功时调用：`removedWakeRecords = cleanupRecordsBestEffort({ watchStateDir: stateDir, now: Date.now(), stateFilePath: null, extraKeepIds, fsImpl: fsSync }) ?? 0`（取返回的整数并加 `?? 0` 双保险，不用前后文件数差值；`removed`/`wouldRemove`/`removedFiles`/`candidates` 只统计 A+B 类逐项文件）。
- **输出与退出码（字段名唯一）**：stdout `JSON.stringify` 单行 JSON：
  `{ command: 'gc', apply, removed, removedFiles, removedWakeRecords, wouldRemove, candidates, skippedCount, skippedReasons, failed, recordsPresent }`
  - `candidates` 在 dry-run 与 `--apply` 下**均为执行前 A+B 评估候选的相对路径数组**（不匹配 B 正则的隔离文件忽略不计、不计入 `skippedReasons`），故 `wouldRemove === candidates.length` 在两种模式下恒成立；所有文件路径（`candidates`/`removedFiles`/`failed[].file`）均为相对 `stateDir` 的 POSIX 相对路径；`skippedCount` 显式维护并恒等于 `Object.values(skippedReasons).reduce((a,b)=>a+b,0)`；dry-run 时 `removed=0, removedFiles=[], removedWakeRecords=0`；`--apply` 时 `removed=removedFiles.length`。
  - `exitCode`：`failed.length > 0` → 1，其余 → 0（dry-run 恒 0；参数错误 `fail` 报 `WATCH_BAD_ARGS` exit 1）。

#### 3.4.3 `doctor` 只读补扫 worker 锁隔离残留
- 在 `collectWatchers` 内 `inspectWakeLockArtifacts(stateDir, addIssue)` 附近只调用一次（纯只读）：
  - `readdirSync(stateDir, { withFileTypes: true })`（try/catch ENOENT/失败按无候选，不建目录）；对每个候选包在逐项 `try { ... } catch { continue; }` 中做 `statSync` 等检查，单文件并发 ENOENT/EPERM 不影响其它 identity 采集。
  - 筛选 `entry.isFile()`、basename 匹配 `/^(?:task|report)-[a-z0-9][a-z0-9-]*\.lock\.(?:stale|release)\./` 且 `Date.now() - st.mtimeMs > 30_000`（30s 龄门槛过滤正常释放/接管瞬态窗口）的文件。
  - 命中 >0 时每 `stateDir` 聚合发一条：`addIssue('warning', 'WATCH_LOCK_ISOLATE_ORPHAN', detail, 'watchers')`；detail 含数量、`maskHome` 后最多前 5 个绝对路径（超出写 `等 N 个`）与说明「超龄 worker 锁隔离残留会导致后续 `acquireWatchLock` fail-closed（`WATCH_LOCK_STATE_FAILED`）阻断布防；请先运行 `mailbox-watch.mjs gc`（dry-run）查看候选与 skippedReasons，确认持有者已退出且无根锁后用 `mailbox-watch.mjs gc --apply` 清理或人工核处（30 秒内瞬态已过滤）」。detail 只写通用文案，`doctor` 绝不执行。
  - `wake/` 子目录仍由原 `WAKE_LOCK_ORPHAN` info 报告，不重叠；`summary.ok:false` 与 exit 1 由 warning 自然产生。

### 3.5 `taskSchedulingSummary` 展示截断与 `blockingTasksTotal`（见 §0.3 R3-A）

- 位置 `mailbox-snapshot.mjs:920-960`，常量 `BLOCKING_TASKS_DISPLAY_LIMIT = 10`（可导出供测试）。
- **先剥 5 个旧调度注解键再重算**：每个输入 `item` 先 `const { schedulable: _s, blockingChains: _bc, blockingTasks: _bt, triageHint: _th, blockingTasksTotal: _btt, ...baseItem } = item;`，后续分支统一用 `baseItem` 展开（`annotateAppend === false` 时 `return baseItem`；阶段 B 新增的 `fresh` 不在此 5 键内，会随 `...baseItem` 保留）。
- 对 `task_appended` 且 `workRows.some(r => r.chain === item.chain)` 项：`blockers`、`schedulable`、**全量 `blockingChains`** 不变：
  - `<10`：`blockingTasks` 全量、`triageHint` 原文案，返回对象无 `blockingTasksTotal`（与旧逐字节同）。
  - `===10`：`blockingTasks` 完整 10 个、`triageHint` 原文案不变，返回对象多 `blockingTasksTotal: 10`。
  - `>10`：`blockingTasks` 前 10 个、`blockingTasksTotal: blockers.length`、`triageHint` 为 `` `追加排队：前序链尚未交报告（${blockers.slice(0, 10).map(r => r.name).join(', ')} 等 ${blockers.length} 个任务）；不要并发执行多条任务链，前序交报告后提醒主脑复审归档。` ``。
- `actionHint` 的 `blockedAppended` 分支：仅当 `item.blockingTasksTotal > 10` 用 `` `${item.name} 排在 ${item.blockingTasks.join(', ')} 等 ${item.blockingTasksTotal} 个任务之后` ``，其余（`<10`、`===10`）用原句 `` `${item.name} 排在 ${item.blockingTasks.join(', ')} 之后` ``；`hasTaskArchived` 与 `readyAppended` 分支不动。
- `formatMailboxEvent`（`mailbox-watch.mjs:289`）在 `blocking_tasks` 后紧邻插入字段项：`Number.isInteger(item.blockingTasksTotal) ? \`blocking_tasks_total=${item.blockingTasksTotal}\` : null`（无该键时文本逐字节同旧）。

---

## §4 阶段 A 测试矩阵与验收门禁

所有新测试进 `watcher-review.test.mjs` 与 `integration-review.test.mjs`（顶格 `test(`、Node 18、临时目录清理、子进程全回收、不执行真实 codex）。除版本号硬编码（如 `'0.6.0'` → `'0.7.0'` 在 v0.7.0 首次代码提交时）外，**既有测试原断言不改应全绿**（含 `lifecycle.test.mjs:161-202`、`watcher-review` 既有 `taskSchedulingSummary`/N6-1/`§7.4e` 用例、`integration-review:1357,1516,3832` 默认文本断言）。

### 4.1 `watcher-review.test.mjs` 建议用例（8–10 个顶格 `test(`）
1. **快照稀疏 `chainStatuses` 查询键对拍**：对 `current.chains` 中被 `taskSchedulingSummary` 查询的每个 `base`，快照 `chainStatuses[base]` == 全量默认 `collectChains` 的 `status`；`remainingActiveTasks`/`actionableTasks`（<10 场景）与旧一致。
2. **`terminalBases` 全域对拍**：与「全量默认 `collectChains` 按 `status ∈ {'归档完成','已取消'}` 且无活跃条目过滤」集合完全相等；夹具必须含：他执行者归档 task + 本执行者 notice、活跃区角色错误可解析文件 + 归档文件（不在 terminal）、task 归档但同 base 活跃 report（不在 terminal）、活跃仅 notice + 归档 task（在 terminal）、活跃 `-cancel`（不在 terminal）、`.gitkeep`/非 `.md` 归档、纯已取消。
3. **归档 notice 零正文读计数与语义不变**：用 `buildMailboxSnapshot({ ..., stats })`——迁移轮（该轮该 notice 已移入 `archive/` 且 `previousNotices` 仍引用它）`archivedNoticeFullReads` 增量 > 0 且事件/excerpt/`expired` 正确（若同轮 notice 仍活跃则只计 `noticeFullReads`）；第 3 轮及大量历史纯归档 notice 场景 `stats.archivedNoticeFullReads === 0`（可用 `noticeFullReads` 辅助区分活跃读取）、`current.notices` 不含历史纯归档键、`retained.notices` 只含活跃、无重复事件；上轮引用 notice 归档后 hash 变仍报 `notice_mutated`；`WATCH_NOTICE_SEQUENCE_REGRESSED` 仍触发；`notificationId` 与旧逻辑一致。
4. **`collectChains` options 契约**：默认无 `terminalBases` 键且结果同全量；`mailboxRoot` 不存在早退时 `includeTerminalBases:true` 返回 `terminalBases:[]` 而默认不带键；`deriveOnly` 非法值在入口抛 `TypeError`；`listed` 含 `.gitkeep`/非 `.md` 数组被规范化不产生伪 `CHAIN_UNPARSED_FILE`/`CHAIN_ARCHIVE_UNPARSED_FILE`；只传 `taskActive`/`taskArchived` 时 `report/` 文件仍自动列出；`listed` 删某文件后结果反映裁剪；`deriveOnly:'active-entries'` 只推导活跃链且 `CHAIN_ARCHIVE_UNPARSED_FILE` 同全量。
5. **`mergeSuppressionEntries` 新值优先**：同 chain 取 `next` 字段、`old` 独有保留、顺序确定（先 next 后补 old）；N6-1 与 `§7.4e` 原测试不改通过。
6. **skip 节流清理与既有清理频率**：同 `watchStateDir` 首次 skip 触发清理删超 7 天非保护记录且保留当前/保护记录；60s 窗口内 ≤500 条不触发、调 `__resetSkipCleanupThrottleForTest()` 后立即触发、超 500 条窗口内也触发；每次后 `push.lock` 不存在；既有 `completePushAttempt` 测试不改通过（证明既有 5 处未节流）。
7. **`taskSchedulingSummary` 9/10/11 边界与重算剥离**：9 个无 `blockingTasksTotal` 逐字节同旧；10 个 `blockingTasks` 完整 10 个 + `blockingTasksTotal:10` + 原 `triageHint`；11/12 截前 10 + 全量 `blockingChains` + 全量总数；先落盘 >10 后经 `pendingForRead` 实时重算降到 `<10`（如前序交报告转待复审）→ 事件无 `blockingTasksTotal` 且 `actionHint` 无「等 N 个」，降到 `===10` 时总数刷新为 10；非 append 事件 5 个注解键全剥；`formatMailboxEvent` 带键打印 `blocking_tasks_total=`、不带键文本同旧。
8. **`chain-status --active` / `--compact-warnings`**：默认文本/`--json` 同旧；`--active` 只含活跃文件链（含活跃 `-cancel`）、`--active --json` 的 `archiveWarnings` 数组同默认、退出码与默认一致；`--compact-warnings` 一行计数且无明细、计数不随 `--active` 缩小；与 `--json` 互斥 `CHAIN_BAD_ARGS`；`--active=true` 报 `CHAIN_BAD_ARGS`；`--chain=` 空串按未提供处理；`--active --chain <纯归档>` 报 `CHAIN_NOT_FOUND`。
9. **`.tmp` 清扫与 `gc` A/B 参数安全矩阵**：A/B 类正则正确覆盖 handover 无 `.json` 名与 push lock `.tmp.<pid>.<uuid>` 结尾非 `.tmp` 名；活 pid（`process.pid`）拨老 60 分钟不删；死 pid（已退出子进程 pid）A/B 超 5 分钟删、C 类无 pid 超 30 分钟删；`.acks/`、`.notifications/` 内匹配文件不被自动清扫动；`gc` dry-run 零写盘；非 `gc` 用 `--apply` 或 `gc --apply=true` 报 `WATCH_BAD_ARGS`；`--mode`/`--agent` 只给其一或 `agent` 不符合 `AGENT_ID_RE` 报 `WATCH_BAD_ARGS`。

### 4.2 `integration-review.test.mjs` 建议用例（3–4 个顶格 `test(`）
1. **`gc` 完整闭环（C 类防误配重点测）**：`gc --state-dir=`、`gc --state-dir ""`、`gc --config=` 均报 `WATCH_BAD_ARGS` exit 1 且零写盘零删除；随后主树 cwd、不带 `--agent`、无身份文件下跑 `gc` exit 0；C 类前先在 `stateDir` 放入 `task-<agent>.wait-lease.json`（写合法 lease JSON 或 `{}`）与 `task-<agent>.wait-presence.<pid>.json` 作为**诱饵**（它们 schema 不是 delivery state）→ `--apply` C 类**不被 `state_unreadable` 误跳过**，正常按超 7 天/500 条与 `extraKeepIds` 清理 records，`removedWakeRecords` 等于实际删除数且 `removed` 只含 A+B 数；再另造一个真正 delivery state 损坏场景验证整体跳过 C 类（`state_unreadable`）且 records 零删除。B 类：活 pid / `root_lock_present` / `too_recent` / `invalid_record` 各自对应 `skippedReasons` 计数且文件不删，满足全条件者 dry-run 进 `candidates` 不删、`--apply` 删且 `removedFiles` 含相对 POSIX 路径；`.reclaim.` 不被触碰；`skippedCount` 等于 `skippedReasons` 值和；输出字段集合与 §3.4.2 完全一致。
2. **`doctor --compact` 与 `WATCH_LOCK_ISOLATE_ORPHAN` 闭环**：超龄（拨老 >60s）worker `.lock.stale.*` + 新近 `.release.` 并存 → 默认与 `--compact` doctor 都恰好 1 条 `WATCH_LOCK_ISOLATE_ORPHAN` warning（`summary.ok:false`、exit 1），新近 `.release.` 不计；`--compact` 文本折叠纯归档链与 `auditNotes` 且文案无误导 `--audit` 表述、活跃链行保留；`--compact --json` 报 `DOCTOR_BAD_ARGS`；`--json` 链含 `hasActive` 且其余键不变；前后快照不变（只读）；用 `gc` dry-run 确认候选后 `gc --apply` 安全清理，重跑 `doctor` 该 warning 消失。另测 `--compact --audit` 下升级 warning 在 `issues` 区显示。
3. **引导与协议一致性**：`nextSteps` 含紧凑巡检命令与原 `doctor.mjs`；模板新增 bullet 且 `:752-767` 全过；`protocol.md` 必须原样包含句子「`chain-status` 不接受 `--audit` 参数（该参数仅属于 `doctor`）」（测试断言该子串存在）且不含 `chain-status` 后紧跟空格再接 `--audit` 的连续子串（测试断言 `!protocol.includes('chain-status' + ' --audit')` 为 true，避免本设计稿引用测试代码干扰阅读）；并断言 `protocol.md` 含 `--audit` 会把归档审计升级为 warning 计入 `issues`/`summary`/退出码的说明句；核心受管段字节数与 v0.6.0 完全相同。
4. **发布一致性**：`FRAMEWORK_VERSION='0.7.0'` 与 CHANGELOG 首个 `## [0.7.0]` 一致；README 四套件计数（`^test(` 实数 + `smoke EXPECTED_CHECKS`）、徽章、正文、注释同步；grep 更新测试里 `sourceFramework.version` 的 `'0.6.0'` 硬编码为 `'0.7.0'`；`发布一致性` 测试通过。

### 4.3 阶段 A 验收红线
- 新测试与四套件干净全量全绿（`smoke` 在无高并发负载下 251/251）；既有测试除版本号硬编码升级外不放宽断言。
- 阶段 A 代码 diff 独立评审并 `resume` 至「无未闭合项」；`v0.7.0` 整体发版前 GitHub Actions 全矩阵（含 macos-15-intel Node 18/24）真实全绿。

---

## §5 阶段 B 目标架构与字段契约（v0.7.0 内第二阶段）

> 本节冻结目标信息架构、字段真值表、计算顺序与安全不变量。§5.5 给出阶段 B 落地参数表，作为阶段 B 编码前的直接核对基准；若编码完全照本节与 §5.5 执行，则由代码 diff 独立评审收口。阶段 B 属于 `v0.7.0` 组成部分。

### 5.1 阶段 B 目标一：默认「三问决策差分 + 显式下钻」信息供给契约
- **双通道原则**：`pending` 默认 JSON 为机器/兼容通道（只增键，见 R3-B）；面向 agent 的「三问决策差分」视图走显式 **`pending --brief`**，以及 `wait` 文本、`ensure` 提示与巡检文本（AGENTS/protocol/指针统一引导使用 `pending --brief` 或 `pending` 权威批次）。三问顺序：**① 异常与问题（`anomaly`/`mailbox_problem` 最前；`cancel_requested` 在 `do` 段排最前）→ ② 当前未 ack 的全部待办事件 `do`（始终列出 `pendingNotification.events` 的全部未 ack 事件，绝不按 `fresh` 过滤；每行带 `fresh=<true|false>` 标记）与阻塞 `blocked` → ③ 结构化下一步参数（`ack`/`wait_after`/`id`/`seq`）**；未变化活跃集折叠 `active=<N>`，`actionableTasks` 短名单保留。
  - **fail-safe 硬约束**：`retry:true` 或 `fresh:false` 的未 ack 事件仍是必须接住、必须施工/回执、必须 `ack` 的待办；成员**不得**因 `fresh:false` 或 `retry:true` 判定「没有新事/无事可做」而跳过处理或直接结束回合。`fresh` 只是「相对上一批是否新引入/变化」的变化标记，不是过滤/跳过依据。只有 `pending`/`pending --brief` 返回 empty（确无未 ack 批次）时才可结束回合且无需 `ack`。该约束同时适用于 `--brief`、`wait` 文本与 `pending` JSON 三种通道。
- **真实字段真值表（按事件 builder 真实键，禁止跨 builder 伪造共有键）**：
  - **批次顶层（`pending` 兼容通道）**：`id`、`sequence`、`events`、`currentAssignments`、`remainingActiveTasks`、`actionableTasks`、`actionHint`（后三者仅 task 模式存在，report 模式本来没有）、`attempts`、`nextRetryAt`、`firstNotifiedAt`；无待确认批次时 `pending` 输出 `{"status":"empty"}`（不是 `null`）。
  - **`eventForActive`（任务/报告 active 类事件）**：`action`、`kind`（`'task'|'report'`）、`chain`、`version`（字符串标签 `R{round}v{revision}` 或带 `-cancel`）、`round`、`revision`、`lifecycle`、`name`、`taskname`、`file`、`hash`、`from`、`to`、`previousVersion`、`previousFile`、`previousArchived`、`supersedes`（上一版文件名）、`baseline`、`baselineRelation`、`disposition`、`...record.metadata`（9 键：`title/baseline/priority/changeReason/impact/cancelReason/initiative/milestone/item`，值可为 `null`；`cancelReason` 不保证非空字符串）；cancel 后新普通报告另附 `afterCancelReport`/`previousReporter`。
  - **`archivedEvent`（`*_archived`）**：仅 `action, kind, chain, version, name, taskname, file, previousFile, hash, lifecycle`（无 `round`/`revision`/`from`/`to`/metadata 展开，不伪造）。
  - **`vanishedEvent`（`*_vanished`）**：仅 `action, kind, chain, version, name, taskname, file, hash, abnormal: true`（无 `round`/`revision`/`lifecycle`/`from`/`to`/`previousFile`，不伪造）。
  - **异常/problem 区分**：异常事件带 `abnormal: true`（正常事件可无该键）；仅 `mailbox_problem` 带 `problem: { code, detail }` 与 `chain: '<mailbox>'`；`mailbox_problems_resolved` 按原结构。
  - **notice 事件**：JSON 键 `file` 与 `sequence`（**notice 序号**，对应文本 `notice_file`/`notice_sequence`，与批次顶层 `sequence` 区分）、`sourceName`、`advisory`、`expired`、`truncated`、`excerpt`、`hash` 等原键；notice 事件不得因精简被删没。
  - **调度注解与下一步**：`task_appended` 注解事件带 `schedulable`、**全量 `blockingChains`**（R5 永不截断）、`blockingTasks`、`triageHint`、`blockingTasksTotal`（≥10 时）；`actionHint` 是**批次顶层**字段（不在事件上）。
  - **`--brief` 通道允许省略与字段定死**：可省略 `currentAssignments`/`remainingActiveTasks` 全量列表（折叠 `active=<N>`）与值为 `null` 的非取消 metadata 键；`cancel_requested` 事件在 JSON 中**保留 `cancelReason` 键（值可为 null）**、文本行在非 null 时输出 `cancelReason=`。文本 `do` 行省略 64 位 `hash`，而 `--brief --json` **保留全量 `hash` 与真值表非空必需键**（机读无损）。`blocked` 段/字段给**全量 `blockingChains` 列表**（R5），事件行内给 `blockingTasks`（≤10 全量、>10 前 10）与 `blockingTasksTotal`（存在时）。**不可省略**：`id`/`sequence`、`action`/`chain`/`kind`/`file`/`name`/`version`、`cancel_requested` 与 `cancelReason` 语义、`baseline`/`baselineRelation`/`disposition`、`previousVersion`/`supersedes`（存在时）、全量 `blockingChains`、notice 的 `file`/`sequence`/`expired`。
- **各通道序列化兼容规则（定死）**：
  - `pending`（默认无 flag）：输出既有 JSON 键与语义，不删 `null` metadata 键，只允许去 2 空格 pretty（解析等价空白差异；测试均 `JSON.parse`）。**不新增 `--full` 参数**（默认无 flag 本身就是全量兼容通道）。
  - `pending --brief`（新增布尔 flag）：`--brief` 默认输出紧凑文本三问行；`--brief --json` 输出紧凑 JSON 对象（schema 见 §5.5.2）。两者均**不改变**默认无 flag `pending` 的输出。AGENTS/协议/指针/成员闭环统一引导 `pending --brief`，并说明需完整字段时用无 flag `pending`。参数守卫：**任一子命令（含 `pending`）出现 `--brief=...`，或非 `pending` 子命令出现 `--brief`，一律 `fail('WATCH_BAD_ARGS')`**（封死 `pending --brief=true` 被静默忽略的 fail-open）。
  - `status`/`wait --json`/`ensure` 默认 JSON：只增键（`status.lastAck`、事件可选 `fresh`、`ensure` 可选新增 `nextAction` 结构化对象）不删键；`ensure` 的 `next` **字符串保留原语义与原格式**（保护 `ensureNextHint`/`ensurePassiveHint` 精确断言），新增 `nextAction` 对象（结构见 §5.5.3）供 `--brief`/结构化消费者使用，不替换 `next`。
  - `wait` 文本 `formatMailboxEvent` 在阶段 B 重排为紧凑格式（异常/cancel 在前、结构化 `next` 参数、省 64 位 hash），同步改 protocol/AGENTS 与精确断言；`wait --json` 默认 JSON 不删键——内部 `delivery.event` 保留 `events`/`freshEvents` 供 `decideAutoWake`，对外 JSON 默认也不删（如要紧凑 `wait --json` 输出须用显式 flag）。
  - 文本巡检默认翻转：`chain-status` 文本默认折叠纯归档链与归档审计明细（文本下看全量链列表/归档明细统一用 `chain-status --json`；`chain-status --json` **必须全量默认不变**，不新增 `--all`），`doctor` 文本默认紧凑行动视图（看全量链列表/`auditNotes` 明细统一用 `doctor --json`，`doctor --json` 保持默认全量只增键；不新增其它展开 flag）。翻转时同步更新已知断言 `integration-review:1357-1358,1516,3832` 及阶段 B 落地参数表列全的其它文本断言，且必须基于阶段 A 已修正的准确提示文案。
- **`fresh` 标记精确契约**：
  - 抽共享纯函数 `mergeEventKey(ev)`（与 `mergeEvents` 同一 key 规则：notice → `notice:${name}`；`chain === '<mailbox>'` → `${kind}:${chain}:${action}:${problem?.code ?? ''}:${problem?.detail ?? ''}`；其它 → `${kind}:${chain}`），`mergeEvents` 与 `fresh` 计算共用。
  - 在 `taskSchedulingSummary` 注解之后：**第一步**先从合并后的事件数组剥掉从旧 `pending.events` 继承的旧 `fresh` 键生成 `idEvents = annotatedEvents.map(({ fresh: _dropFresh, ...rest }) => rest)`（防止旧 `fresh` 污染 `snapshotHash`），用 `idEvents` 调用 `notificationIdFor(previousSnapshot, scan.retained, idEvents)` 算出 `notificationId`（与无 `fresh` 基线 id 完全相同）；**第二步**计算 `const freshKeySet = new Set(freshEvents.map(mergeEventKey))` 并对 `idEvents` 每个元素**无条件覆写生成** `evWithFresh = { ...ev, fresh: freshKeySet.has(mergeEventKey(ev)) }`（绝不让旧批 `fresh:true` 残留；跨批合并后旧批遗留事件必须变为 `fresh:false`）。
  - **同源同数组**：带 `fresh` 的最终事件数组**同时**写入 `pendingNotification.events` 并赋给 `createDelivery` 返回的 `event.events`（及 `stageNotification` 入 outbox 内容），保证 `pending`、`wait` 文本/`--json` 看到的 `fresh` 一致；`freshEvents` 数组本身不附 `fresh`。`pendingForRead` 重算时 `taskSchedulingSummary` 的 `baseItem` 不剥 `fresh`（自然保留）。
  - **重投与 empty 硬规则**：`isRetry` 纯重投时 `freshEvents` 为空 → 本批计算的 `fresh` 全为 `false`（仅表示本次无新变化事件），但 `--brief` 的 `do` **必须仍逐行列出全部未 ack 事件**（保留全部自洽字段与 `fresh=false`）并给出 `next: ack=<完整id>`，**不得因 `fresh:false` 过滤成空 `do` 或输出 empty**；只要存在未 ack 批次（`pendingForRead` 非 empty）就绝不输出 `status=empty` 或空 `do`（empty 仅用于确无未 ack 批次）。`--brief` 数据源必须是 `pendingForRead`（与默认 `pending` 同一实时重算视图，含 task 模式 `taskSchedulingSummary` 重算），不得直读原始 `pendingNotification` 跳过重算。`retry:true` 只表示「上一批未确认、重发同一待办」，不是「无需处理」。测试覆盖「批 1 `fresh:true` 事件在批 2 合并后变 `fresh:false`」「`idEvents` 剥 `fresh` 后 id 与基线完全相同」「`retry:true` 全 `fresh:false` 时 `--brief` 仍列全量未 ack 待办且带 `next.ack` 不输出 empty」。
  - **兼容与回退**：`fresh` 为 additive optional boolean（`validateState` 无白名单故合法）；旧 state 缺 `fresh` 键时缺省展示为 `fresh: true`（fail-visible，不按 `freshEvents` 重算）。
- **notice `excerpt` 上限**：推荐把持久化与事件共用的 `NOTICE_EXCERPT_LIMIT` 从 4000 下调到 **1000**（`truncated` 判定同源更新），`hash` 仍对全文 sha256 不影响 `notice_mutated`；补 `999/1000/1001` 字符 `truncated` 边界测试，核对 `lifecycle.test.mjs:148,200` 与 `watcher-review.test.mjs:162` 短 excerpt 前缀断言仍命中。

### 5.2 阶段 B 目标二：热/冷双 API + 枚举正确性基线（基线不引入持久化派生缓存）

**为什么阶段 B 基线砍掉 `projections/` 磁盘按链缓存（架构决策）**：在正确性基线下每轮已做完整文件名枚举与解析（O(N_names) 字符串级），`deriveChain` 只是纯 CPU 内存计算；而热路径只需推导阶段 A `deriveOnly:'active-entries'` 选中的当前含活跃条目链，纯归档链根本不推导（上轮 `notifiedSnapshot` 仅用于事件差分与归档判定，不额外构成 `deriveChain` 集合）。持久化缓存只能省这一点 WIP 内的内存 `deriveChain` CPU，却需按链读盘+`JSON.parse`、写临时文件+rename、维护跨进程并发/指纹/schema 校验与专属 GC，成本与风险高于收益。故阶段 B 基线**只把②派生视图放进程内存**，简洁、零跨进程缓存失效面，同时拿到内容读取/hash/推导/默认输出与 `N` 解耦的绝大部分收益。

- **双 API 与默认视图**：库层明确拆出热工作集函数（只返回活跃链、上轮活跃链、活跃 notice、pending、相关异常，不返回纯归档链详情）与全量审计函数（供 `chain-status` 默认/`--json`、`doctor --audit`、roadmap 核对）。`chain-status --json` **必须**全量默认不变，`doctor --json` 默认全量只增键；默认 agent 巡检走紧凑文本路径（§5.1）。
- **热路径无持久化缓存（阶段 B 基线）**：
  - 不在 `<stateDir>/projections/` 或其它位置创建链摘要/指纹缓存文件；不引入缓存 envelope、跨进程缓存或缓存 GC。② 派生视图只存在 worker 进程内存（当轮解析结果与可选有界内存 memo），可从①重建，进程退出即丢，不进入③交付检查点。
  - 每轮默认对当前 scope 的 `task`/`report` × active/archive 做完整文件名枚举，解析并在内存按 `base` 分组；`deriveChain` 严格按下方「阶段 B 热工作集必须复用阶段 A 已落地的裁剪热路径」对齐段执行（即只对阶段 A `deriveOnly:'active-entries'` 选中的当前含活跃条目链调用，不再用「当前含活跃条目或上一轮 `notifiedSnapshot` 活跃」或 `active ∪ previousActive` 另定范围；`terminalBases` 复用 `computeTerminalBases(fullChains.values())` 或阶段 A 返回的 `chainReport.terminalBases`）；差分只与 `state.notifiedSnapshot` 做，不维护跨轮归档文件名缓存。
  - 活跃 task/report/notice 正文每次热扫描照常读取并计算 sha256（WIP 有界），**不使用 mtime/size 免重读**（保证 `mutated_without_version_bump`/`notice_mutated` 不漏）；历史纯归档 notice 正文仅在 `previousNotices` 引用/本轮迁移（阶段 A 规则）或显式审计时读取。
  - 若实测某条超长活跃链的 `deriveChain`（`O(R²)` 轮次扫描）成为进程内 CPU 瓶颈，可在 **worker 进程内**加「按该链有序条目名数组签名的有界内存 memo」（纯加速、上限如 64 条 LRU、退出即丢、key 含 `coordinator` 与 schema 版本，不改③）；仍不够再另立设计评估。
  - **阶段 B 热工作集必须复用阶段 A 已落地的裁剪热路径，不另造第二套范围规则**：阶段 B 的双 API 是在阶段 A 的 `buildMailboxSnapshot` + `collectChains({ listed, deriveOnly:'active-entries', includeTerminalBases:true })` + `diffMailboxSnapshots`/`taskSchedulingSummary`/`createDelivery` 热路径之上做库层封装与默认输出投影，不新增链范围或链状态推导规则。精确口径：每轮完整文件名枚举构建所有收件人、task+report 的完整 `chains` Map；`terminalBases` 必须用 `computeTerminalBases(fullChains.values())`（或阶段 A 返回的 `chainReport.terminalBases`）计算，**不得**仅用 `current.chains` 或 `active ∪ previousActive` 条目计算；`deriveChain` 只对阶段 A `deriveOnly:'active-entries'` 选中的所有当前含活跃条目链执行（含他收件人/活跃 report/含 roleProblems 活跃条目链）；`current.chains` 仍按 `relevant = activeByChain（当前 mode/agent accepted）∪ previousSnapshot.chains` 定义，其中上轮活跃本轮已纯归档的 base 不额外 `deriveChain`（仅用当前 `current.chains` 的 `archived` 判定归档或消失）；`chainStatuses` 保持稀疏 map 只保证被查询键。若未来要把 `deriveChain` 进一步收窄到当前 agent 活跃链，须作为独立优化并通过对拍证明等价，基线不采用。
- **增量定位器（变更源）——枚举是正确性基线，跳过枚举必须可证明覆盖**：
  - 完整文件名枚举是默认正确性路径；目录/文件 `mtime`、`fs.watch` 事件只能作触发枚举的性能提示，不能作为「无增删改」的证明。
  - 只有同时满足并可验证全部条件时，才允许热路径跳过某目录的文件名枚举：① 信箱在 Git 仓内且上次观察树到当前已提交树的完整路径差异可只读获取（禁 `git write-tree`；若用 `git status` 必须设 `GIT_OPTIONAL_LOCKS=0` 并验证不刷新写 `.git/index`）；② 工作树与 index 中相关目录无未提交、未暂存、未跟踪（untracked）或被 ignore 的归档变化，无 unmerged 冲突（`git diff HEAD` 不含 untracked，须显式覆盖）；③ 本机全部写入（含同机主脑为其它执行者做的未 commit `archive/cancel` 移动——不在本 agent 上轮 `notifiedSnapshot` 内！）均有可验证覆盖通道。任一条件无法证明（非 Git 外部 `--mailbox-root`、Git 失败/tree 不可达/rebase、存在未提交或未跟踪归档变化、手工 `mv`/非受控写入、本机他身份移动无法证明）→ 对该 scope 做完整文件名枚举对账；回退枚举是正确性路径，不是异常降级。
  - 基线不默认启用跳过枚举（即基线就是每轮枚举文件名 + 热链内存推导 + 无持久化缓存）；上述跳过枚举只是未来可选加速门，须先过故障注入测试（外部直接写 archive 未跟踪文件、未 commit 归档移动、其它身份本地归档移动下无漏链、无漏 notice、无错误 `notice_expired`）。

### 5.3 阶段 B 目标三：push 指针最小化、队列收敛与 `lastAck`（不改 `ack` 协议）
- **指针最小化内容**：唤醒头 `[agentTeamWork 新任务推送]` + **完整 `notificationId` 与 `sequence`** + 一行可执行 `pending` 入口命令（保留 `node <watchScriptAbsPosix> pending --mode task --agent <id> --state-dir <...>` 及必要的 `--work-root`/非默认 passthrough（`--config`/`--mailbox-root`）透传，确保执行树/主仓 cwd 都能读到同一信箱；具体透传参数集按现有 `passthroughTextFor` 与 `wki` 隔离参数核对后列在 §5.5）+ 至多一行极短提醒（如 `以 pending 输出为准`）。目标 ~0.4–0.7k 字符。
- **从指针文本移除的内容与去向（规则不丢，只换落点）**：
  1. 任务书路径列表：从指针文本移除（`decideAutoWake`/`manualTargetFiles` 内部 `targetFiles` 计算保留不动）；成员从 `pending` 事件 `file` 取当前权威路径。
  2. 现 `buildPointerText`（`wake.mjs:1113-1132`）的**真实静态文案**共 5 类（已逐行核对，不含任何「`--thread` 由命令带」杜撰句）：
     - ① 从 `pending` 输出 JSON 顶层 `"id"` 复制完整值（`nf-`+20 hex）的取 id 指引：指针直带完整 id 后该句不再需要在指针里重复，改由 `--brief` 输出直接给 `ack=` 参数承载；
     - ②「若返回 `{"status":"empty"}`，等 2 秒重试一次；仍 empty 说明批次已被确认」（`:1127`）→ **迁入 `docs/protocol.md` push 闭环段**（保留原语义；若成员用 `pending --brief`，`--brief` 空态同样给明确 `empty` 状态行，协议同时说明两种格式）；
     - ③「若返回 `superseded` 按 `supersededBy` 读取新批次再 ack；`already_acknowledged` 表示已确认」（`:1130`）→ 迁入 `protocol.md`（AGENTS 受管段本就有 ack/superseded 规则可核对一致）；
     - ④「执行规则：以 pending 的 `actionableTasks` 与 `currentAssignments` 为准；`actionHint` 非空时参考其顺序…前序未交报告不要并发多链」（`:1131`）→ 迁入 `protocol.md` 时**同步适配新 `--brief` 视图**：写「以 `pending`（或 `--brief` 的 `actionableTasks`/`blocked` 与 `active` 计数）的当前权威批次与任务书为准，遵守前序未交报告不并发多链规则」（不要在协议里留只引用被 `--brief` 折叠字段的矛盾话）；
     - ⑤「严格按任务书基线与边界施工，报告原子写入主仓 `report/` 后正常结束回合；本会话由队列推送唤醒，无需也不应在会话内运行 `wait`（会被拒 `WATCH_WAIT_NOT_EXPECTED`）」（`:1132`）→ 迁入 `protocol.md` push 闭环段；AGENTS 分层受管段现有 push 句已含「结束回合」与 `WATCH_WAIT_NOT_EXPECTED`，阶段 B 只在其上做**等长或更短**的流程顺序替换，不叠加字数。
     - 上述迁移规则主要落 `docs/protocol.md`（AGENTS 核心受管段余量极小，严禁往受管段加字），并在测试里加「protocol 含 empty 重试 / superseded / 不并发多链 / 不运行 wait 关键规则子串」守卫。
- **同步修改清单（阶段 B 必改）**：
  - `scripts/init.mjs:717` 分层受管段 push 句（**唯一含「push 收 → 读任务书全文 → pending」顺序句**；`:720` 无此顺序不需改）与 `:3114` `wakeNotes` push 句：把顺序改为「收到推送 → `pending`（取 `actionableTasks`/完整 `id`/任务书 `file`）→ 读任务书 → 保存计划 → `ack` → 施工 → 原子报告 → 结束回合」（受管段内**等长或更短**替换，实测字节数不超过 v0.6.0 精简后水平且 ≤4500B；`wka` 关键子串保持或按新契约同步更新断言）。指针流程若改用 `pending --brief`，AGENTS 该句与 `--brief` 一致。
  - `templates/AGENTS.teamwork.md:48-50`：同序调整（保持 `:752-767` 必留子串与跨行正则）。
  - `docs/protocol.md:405,416`（`:405`「叫醒铃」定位保留，`:416` push 成员流程改为指针 → `pending` → 读任务书并写明完整 id/参数）与上述迁移规则落点。
  - `docs/agent-onboarding.md`（阶段 A 不动，**阶段 B 必须同步** `:156,179` 等 push 闭环顺序，保持 150–220 行与必留/禁词）。
  - `docs/wake-channels-design.md`：顶部加一条版本演进说明 + 文末新增「v0.7.0 指针与 `--brief` 变更注记」节（保留 v0.6.0 已定稿历史正文不改，指明现行契约以 `docs/protocol.md` 与本文档为准）。
  - 测试断言同步：`watcher-review.test.mjs:4161-4166` 等 `buildPointerText` 用例（改为断言含完整 `notificationId`/`sequence`、入口 `pending` 命令与必要透传、不含任务书路径列表与被迁移长句，保留不含 `lib/wake.mjs` 断言）；`integration-review.test.mjs:5538-5540,5578,5750,5924-5926` 的 `wkiAssertQueueArgv` snippets（改为新指针必含片段如完整 `notificationId`、`pending`、`mailbox-watch.mjs` 与透传参数；移除对指针含 `task-a-boss@neko.md`/`WATCH_WAIT_NOT_EXPECTED` 的要求，相应规则存在性改到 AGENTS/protocol 断言上验证）；argv 结构 `['queue','--thread',id,'--message',text]` 与长度 5 不变。
- **队列重复收敛**：仍跑 `pending`（或指针/AGENTS 指定的 `pending --brief`，两者读同一权威 state）不跳过权威批次；重复指针/`--force` 入队多条时，已 ack 后输出极短 empty，单回合成本极低；`ack` 幂等与 `already_acknowledged`/`superseded` 不变，框架不自动 ack。
- **`status.lastAck`（阶段 B 对 `status` JSON 的只增键）**：
  - 从 `state.acknowledgementHistory` 合法元素（`{ notificationId: string, sequence: 非负整数 }`）中取 **`sequence` 最大**者返回 `{ notificationId, sequence }`（并列取数组靠后项），空数组/无合法项 → `null`；**禁止 `.at(-1)`**。
  - 语义注记：基于 worker 已消费落盘的 state；`ack` CLI 写 ack 文件到 worker 消费之间有读时滞后（`pending` 已被过滤但 `lastAck` 仍是上一批）——阶段 B 定死采用**纯 state 派生**并在协议注明该滞后窗口（简单、零额外 IO），不做读时补写。`status` 增 `lastAck` 属阶段 B R3-B 允许的新增键（阶段 A 不加）。

### 5.4 阶段 B 明确不做清单
- 不用模型做 `pending` 语义摘要；不做持久化「读游标」隐藏 pending；不做跨机全局序号/向量时钟/事件溯源总线；**不在阶段 B 基线落盘 `projections/` 磁盘缓存或引入缓存 GC**（未来确需磁盘缓存须另立设计经实测与评审）。
- 不翻转 `chain-status --json` 或 `doctor --json` 全量默认；`pending`/`status`/`wait --json`/`ensure` 默认 JSON 只增键不删键（R3-B），紧凑精简只走显式 `pending --brief` 与文本视图。
- 不改 `ack` 协议、不动 ③ 检查点重建纪律、不删归档文件、不改目录布局；roadmap「归档完成但仍开放」继续核对归档任务书坐标（可只读头部 ~4KB 坐标区，坐标缺失再读全文；**本地坐标缓存作为独立冷查询优化另立设计**，不混入阶段 B 热路径基线）。
- `init` manifest 基线清理与 `cockpit` 帧瘦身不默认纳入阶段 B 基线；若后续要做须单列契约评审（`init` manifest 只删「旧 manifest 有、新分发清单无」的普通文件，`legacyResidue` 只告警不删；`cockpit` 保持 `chain-status --json` 全量契约）。

### 5.5 阶段 B 落地参数表（编码前按此直接核对，不再开放已闭合原则）
1. **新 CLI 参数与守卫**：`pending` 新增布尔 `--brief`（`--brief` 输出紧凑文本；`--brief --json` 输出紧凑 JSON 对象；均不改默认无 flag `pending`）。不新增 `--full`。`mailbox-watch.mjs` `KNOWN_FLAGS` 加 `'--brief'`；在 `assertKnownFlags` 写守卫：**任一子命令（含 `pending`）出现以 `--brief=` 开头的参数，或非 `pending` 子命令出现 `--brief`，一律 `fail('WATCH_BAD_ARGS', ...)`**；`pending` 分支以 `args.includes('--brief')` 读取。`--brief` 与 `--json` 组合合法。
2. **`pending --brief` 输出格式（基于 `pendingForRead`）**：
   - 文本格式（行序固定；`do` 内排序为 `cancel_requested` 最前 → `*_updated`/`*_rework` → `*_appended`/`new_*` → `*_archived`/其余，同组按 `chain` 字典序稳定排序）：
     ```text
     pending id=<完整id> seq=<批次sequence> retry=<true|false> mode=<task|report>
     anomaly: none | <首个异常摘要；多条时每条独立一行 anomaly: ...>
     do:
       <每行：action chain version name file fresh=<true|false> + 关键非空字段如 cancelReason/baselineRelation/supersedes/notice 的 sequence；cancel_requested 行恒在 do 最前>
     blocked: none | <全量 blockingChains 空格分隔>
     active: <当前活跃 task 数> actionable: <actionableTasks 逗号分隔或 ->>
     next: ack=<完整id> wait_after=<批次sequence，仅 session-wait 模式输出该项；push/manual 省略> file=<首个可执行任务文件路径或批首事件 file>
     ```
     `anomaly` 收 `problem.code/detail` 与 `abnormal:true` 事件摘要（无则 `none`）；`cancel_requested` **不进 `anomaly` 段**而是排在 `do:` 第一行；`next.file` 在 task 模式优先取批内 `chain` 对应且文件名等于 `actionableTasks[0]` 的事件 `file`（无则取 `currentAssignments` 中文件名等于 `actionableTasks[0]` 的 `file`，仍无则输出 `-` 提示以 `pending` 为准，**不得用归档或无关批首事件文件顶替**），report 模式取批内报告 `file`（无则 `-`）。report 模式文本 `active:` 取 `currentAssignments` 计数、`actionable` 写 `-`，`--brief --json` 的 `active` 为 `currentAssignments.length`、`actionable` 为 `[]`。文本 `do` 行省略 `hash`。`next.wait_after` 取该批次 `sequence`（与 ack 返回的 `nextAfterSequence` 同源游标），push/manual 不输出 `wait_after` 项。
   - `--brief --json` 紧凑 JSON schema（单行 `JSON.stringify`，与文本段同源生成）：
     `{ id, sequence, retry, mode, anomaly: string[], do: Array<{ action, kind, chain, version, name, file, hash, fresh, ...按事件类型保留真值表非空/必需字段，cancel_requested 保留 cancelReason(可null) }>, blocked: { chains: string[] } | null, active: number, actionable: string[], next: { ack, wait_after?, file } }`；`blocked.chains` 为该批涉及事件的全量 `blockingChains` 去重保序并集（R5），无阻塞事件时为 `null`。`do` 元素字段与文本行同源；不适用字段省略而非 null（`cancelReason` 在 `cancel_requested` 上例外保留）。
   - **empty 与非空硬规则**：仅当 `pendingForRead` 无未 ack `pendingNotification` 时，文本输出单行 `status=empty`、`--brief --json` 输出 `{"status":"empty"}`；只要存在未 ack 批次（含 `retry=true` 全 `fresh=false`）就绝不输出 `status=empty`，`do` 绝不因 `fresh:false` 为空。文本空态重试协议统一写为「`pending` 返回 `{"status":"empty"}` 或 `pending --brief` 返回 `status=empty` 时，等 2 秒重试一次；仍 empty 说明已被确认」，不能只认 JSON 形态。
3. **`ensure` JSON `nextAction` 增量结构（三态精确映射）**：保留 `next` 原字符串与 `ensureNextHint`/`ensurePassiveHint` 原函数与文案（`next: ensureNextHint(sequence, pendingId, pendingSequence)` 连续字面量计数仍须为 1；`watcher-review.test.mjs:950-960,4892-4977` 原断言不改通过；`:4931-4932` 的 `deepEqual` 比较因各分支同样新增该键仍相等），新增可选键 `nextAction`：
   - `waitExpected === true`：有 pending 且 `pendingSequence` 为整数 → `{ action: 'rearm_wait', afterSequence: pendingSequence }`；有 pending 但 `pendingSequence` 非整数 → `{ action: 'rearm_wait', afterSequence: null }`；无 pending（idle/刚 ack）→ `{ action: 'rearm_wait', afterSequence: null }`（**严禁填 `sequence` 最大值**，否则会跳过未处理并发批次；与 `ensureNextHint` 的占位/已处理序号语义对齐）。
   - `waitExpected === false`（push/manual）→ `{ action: 'passive_poll' }`（不带 `afterSequence` 键）。
4. **指针入口命令透传**：沿用 `passthroughTextFor(passthrough)` 处理 `--config`/`--mailbox-root` 非默认透传；指针内 `pending` 命令参数固定 `--mode task --agent <agentId> --state-dir <stateDirPosix> --work-root <workRootPosix>`（附透传参数）；队列 argv `['queue','--thread',threadId,'--message',pointerText,...extraArgs]` 长度与位置参数不变。
5. **`excerpt` 上限**：`NOTICE_EXCERPT_LIMIT = 1000`（存储与事件一致），`truncated` 同源计算；补 999/1000/1001 `truncated` 边界测试并核对既有短 excerpt 断言。
6. **必同步文档/测试清单**：按 §5.3 清单执行（含 `protocol.md` 迁移规则双格式空态描述、模板、`init.mjs:717,3114`、`agent-onboarding.md`、`wake-channels-design.md` 演进注记，以及列出的指针/`chain-status`/`doctor` 断言更新）。本节列出的 `--brief` 参数守卫（含 `--brief=true` 拒绝）、文本/`--brief --json` schema、retry 全 `fresh:false` 仍列全量待办不输出 empty、`nextAction` 三态（无 pending 时 `afterSequence:null` 不填最大序号）与 `fresh` 先剥旧键算 id 再覆写均须各有单元或 CLI 测试锁定（新增顶格 `test(` 后同步 README 计数）。

---

## §6 度量验收与发布门禁汇总

### 6.1 阶段 A 验收指标（可机检）
- 历史纯归档 notice（不在 `previousNotices` 中）在 `buildMailboxSnapshot` 单轮的归档正文读取次数（`stats.archivedNoticeFullReads` 实测增量）为 **0**；迁移轮仍读并触发正确 `notice_expired`/`notice_mutated`；`lifecycle.test.mjs` 原断言不改通过。
- `terminalBases` 与全量 `collectChains` 旧过滤规则结果集合相等（含多收件人/角色异常/活跃 report 反例）；`chainStatuses` 稀疏 map 对所有被查询键与全量一致。
- task 模式 `buildMailboxSnapshot` 单轮目录 `readdir` 次数 **6 → 4**（`task/`、`task/archive/` 各 2→1；`report/`、`report/archive/` 保持各 1）；report 模式保持 2。阶段 A 不声称 O(WIP+Δ)。
- `mergeSuppressionEntries` 同 chain 取 `next` 且 `old` 独有保留；skip 外部节流触发清理，既有 5 处 push/manual 清理频率不变；`push.lock` 无泄漏。
- 自动清扫与 `gc`：活 pid `.tmp`（拨老 60 分钟）零删除、根锁零删除、非目标隔离与 `.reclaim.` 零删除、`gc` dry-run 零写盘；C 类精确 state 正则不被 `.wait-lease.json`/`.wait-presence.*.json` 干扰、任一真 state 损坏时整体跳过不删。`doctor` 对超龄（>30s）根目录 worker 锁隔离报一条 `WATCH_LOCK_ISOLATE_ORPHAN` warning，只读快照不变。
- `chain-status` 默认文本与 `--json` 与 v0.6.0 逐字节一致；`doctor` 默认文本逐字节一致，`doctor --json` 除新增 `hasActive`（及 R3-A `>=10` 嵌套 `pending` 的 `blockingTasksTotal`）外其余键值一致；`taskSchedulingSummary` 在 `blockers < 10` 逐字节等于旧、`>=10` 带 `blockingTasksTotal` 且 `blockingChains` 全量、`wait` 文本带 `blocking_tasks_total=`，重算缩小无残留。
- AGENTS 核心受管段字节数零增量；四套件干净全量全绿；阶段 A 代码 diff 独立评审 `resume` 至无未闭合项。

### 6.2 阶段 B 验收指标（无持久化缓存基线口径）
- 夹具（20 活跃链 + 500 / 5000 纯归档链 + 若干历史纯归档 notice）：稳态热路径的**归档正文读取字节数/次数为 0**（除 `previousNotices` 引用迁移轮）、**`deriveChain` 只发生在阶段 A `deriveOnly:'active-entries'` 选中的当前含活跃条目链**（可含其他收件人活跃链；上轮 `notifiedSnapshot` 中已纯归档的链不额外 `deriveChain`，仅用其 `archived` 判定），断言 `deriveChain` 调用次数与纯归档链总数 `N` 无关；活跃正文 hash 每次照算不漏 `mutated_without_version_bump`/`notice_mutated`；文件名枚举默认每轮执行（O(N_names) 字符串级，不声称无条件零枚举）。worker 重启/内存派生结果丢失后重建热视图的事件与 `notificationId` 一致；覆盖证明失败的夹具触发全量枚举对账且无漏链、无漏 notice、无错误 `notice_expired`；③交付检查点绝不被内存派生结果反推。
- 字符预算测试断言执行者单轮框架文本输入（紧凑指针 + `pending --brief` 文本）**≤ 2.5k 字符**（典型目标 ~1–1.5k），主脑默认紧凑巡检文本 **≤ 3k 字符**（按 20 活跃链 + 500 归档链夹具实测锁定）。
- `fresh` 幂等顺序测试（剥旧 `fresh` 键后 id 与无 `fresh` 基线完全一致、旧 `fresh:true` 合并后正确覆写为 `false`、交付与持久化同数组、`retry:true` 全 `fresh:false` 时 `--brief` 仍列全量待办且带 `next.ack` 不输出 empty）；`lastAck` 乱序 ack 历史取 `sequence` 最大项；指针新断言与 `wkiAssertQueueArgv` 新片段全过，protocol 中迁移的 empty 重试/superseded/不并发/不挂 wait 规则存在性断言通过；`ensure` 的 `next` 原字符串精确断言原样通过（只增 `nextAction` 且三态 `afterSequence` 符合契约）。
- 四套件干净全量全绿；代码 diff 独立评审闭合；**`v0.7.0` 发版前 GitHub Actions 全矩阵（含 macos-15-intel Node 18/24）真实全绿**后打注解 tag `v0.7.0` 与 GitHub Release。

### 阶段 B 实现评审收口注记（v2.2.1，仅精确化落地细节，不改基线与架构决策）
- `pending --brief` report 模式 `next.file`：仅取批内报告事件（`kind === 'report'`、非 `<mailbox>` 链、非 `mailbox_problem*`）的 `file`，优先未归档且非 `cancel_requested` 的报告，其次未归档报告，再次其余报告事件，无则 `-`；绝不取 `mailbox_problem` 的目录 `file` 或无关批首事件顶替。`docs/protocol.md` 按此口径写明。
- `--brief --json` 的 `do` 元素在既有字段外保留 `taskname`、非空 `problem` 与 `abnormal`（仅 `true` 时附 `abnormal:true`）；`cancel_requested` 恒带 `cancelReason` 键（事件缺键时补 `null`）。`excerpt`/`truncated` 不在 `--brief` 重复附带（需完整摘录读默认无 flag `pending`），已在协议明示。
- `buildPointerText` 缺省/空 `notificationId` 回退占位 `id=-`（正常路径恒为 `nf-...`）。`init` `nextActions` 自检行括号说明更新为「`--json` 默认全量输出不变，默认文本已为紧凑视图」（保留 `--compact` 命令子串兼容）。`doctor` 折叠提示保留阶段 A 原字样，协议注明「去掉 `--compact` 不会展开默认文本，查全量一律用 `--json`」。
