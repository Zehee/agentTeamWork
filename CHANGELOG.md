# 更新日志

本项目的所有重要变更记录于此文件。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)（1.0 前为 0.x，API/协议
不保证兼容）；版本事实源 = git tag `v<semver>`（不另设 VERSION 文件，避免漂移）。

## [0.8.0] - 2027-01-02

> 主脑（report 域）主动推送唤醒与初始化提前选信道：`coordinator` 在名册显式声明 push 驱动（`codex-queue`/`command-argv`）时，报告投递后由 report worker 自动推送 3 行短指针唤醒主脑（缺省仍 `session-wait`，行为不变）；`init --answers` 新增可选顶层 `wake` 映射，Runbook 在写盘前一次定好主脑与成员信道并写入名册；`codex-queue --resume` 假成功识别为 `WAKE_RESUME_FAILED`；手动补推支持主树 `wake --mode report`。设计见 `docs/coordinator-push-design.md`（v1.2）。

### 新增

- **主脑 report push 唤醒**：`resolveWakeKind` 在 `report` 模式对显式声明且 category 为 `push` 的 `coordinator` 返回该驱动（默认仍 `session-wait`，`manual-pending` 不变）；`codex-queue`/`command-argv` 允许 `executor`（task）与 `coordinator`（report），`subagent` 仍禁配且 push `threadId` 仍全仓唯一。
- **report 推送决策与免 ack**：新增 `isReportActionableEvent`/`isReportNonActionableDelivery`/`decideReportAutoWake`——可推事件为 `new_report`/`report_appended`/`report_reopened`/`report_updated`/`report_rework`、`cancel_requested` 与 `abnormal:true`；纯归档等非动作新批次（无旧 `previousPending`）由 worker 以 `confirm({ requireAck:false })` 落盘且不调用 `runWakeHook`（`pending`/`status` 只读 `pendingNotification`，不把 `ackRequired:false` 通知捞为待办）；report 路径不读写 suppression 文件，节流只写审计不落记录。
- **report 指针与手动补推**：`buildPointerText` 在 `report` 模式输出 3 行指针（`[agentTeamWork 新报告推送]` + 主树 `pending --mode report` 命令**不带 `--agent`** + 复审合入提醒），task 指针逐字节不变；`mailbox-watch.mjs wake --mode report` 在主树 cwd（不带 `--agent`，传 `--agent <主脑>` 仍 `WATCH_BAD_ARGS`）补推，`executeManualWake` 放开 report push，`--force` 仍只越过 `already_pushed`（`skip` 记录不挡手动补推）。
- **`init --answers` 顶层 `wake` 与 AGENTS/提示**：`ANSWER_KEYS` 与 `normalizeAnswers` 接受可选 `wake` 映射（key 限本机目标段 `coordinator`/本机固定 `executor`，值为 `agent.wake` 对象整对象替换或 `null` 清除；形状/目标错报 `INIT_BAD_ANSWERS`，内容非法进 `--plan` 的 `INIT_CONFIG_INVALID` blocker）；`--plan` 的 `answers.wake` 回显、落盘写规范化 `wake`；分层 AGENTS 受管段在身份与命令行追加主脑 push 规则（不增行/不增 bullet，最坏组合仍 ≤38 行/≤4500B）；`nextActions` 在名册含 push 成员且主脑自身为 push 时追加主脑布防提示。
- **Runbook 提前选层**：`docs/agent-onboarding.md` 宿主能力契约区分「受跟踪后台任务」与「后台退出自动开新回合」，第 3 节与 answers 示例加入 `wake` 选层（含 `answers.wake` 契约与两种错误通道），第 8/9/10 节按实际信道分派布防与验收，全文保持 150–220 行。
- **`--resume` 假成功识别（`WAKE_RESUME_FAILED`）**：`completePushAttempt` 在 `rc===0 && !timedOut && !spawnError` 且 `stderrTail` 含 `could not resume thread` 时判 `failed`/`WAKE_RESUME_FAILED`（记录保留 `rc:0`，不落 `stderrTail` 全文）；手动 `wake` 输出 `watch_error=WAKE_RESUME_FAILED` 前缀、exit 1；`rc!==0`/超时仍分别 `WAKE_SPAWN_FAILED`/`WAKE_TIMEOUT`。
- **`doctor` report 补推文案**：`WAKE_PUSH_FAILED` 与 `WAKE_UNCONSUMED` 对 report 身份给出不含 `wake --agent` 的补推提示（`wake --mode report` 与 `批次 <id>` 片段保留），task 身份文案逐字节不变；`push-armed` 定义明确为通道就绪（Codex 自动收报告还需桌面打开、线程已加载、队列无积压）。

### 变更

- **文档与模板**：`templates/AGENTS.teamwork.md` 的 push 角色矩阵与补推命令按主脑/执行者分句并补主脑 report push 流程；`docs/protocol.md` §5 登记 report 指针/事件白名单/`srcEvents`/免 ack/手动补推边界/`WAKE_RESUME_FAILED`/`init --answers wake` 契约与主脑换层 SOP（6 步）；`docs/agent-onboarding.md` 主脑与执行者选层/补推/验收同步；`docs/wake-channels-design.md` 与 `docs/wake-backend-generalization-design.md` 顶部追加 v0.8.0 演进注记（修订「不放开主脑 push」历史非目标）；`README.md` 当前版本、特性表与核心机制补主脑 report push；`FRAMEWORK_VERSION` 升级为 `0.8.0`。
- **兼容性与升级说明**：`bind-wake`/`probe-wake` 在 v0.8.0 仍**仅服务本机 executor**（主脑 `report` 域换层走协议 §5 主脑换层 SOP，不用 `bind-wake`）；未声明 `wake` 或声明 `session-wait`/`manual-pending` 的旧名册行为不变，`status`/`pending` 默认 JSON 结构不变；已接入的下游项目升级框架版本需重跑一次 `init` 同步仓内 `scripts/agentTeamWork/` 副本，否则会收到 `doctor` 的版本 mismatch 提示。

### 已知边界（未验证项）

- **控制面已在本机实证**：Codex（`0.180.0-alpha.5.1`）线程空闲已加载且队列空时，外部 `codex queue` 自动消费 SQLite 队列并开启新回合（rollout `turn_attribution.turn_trigger === 'queue'`）；忙时入队不强插当前回合。
- **以下模型端到端链路未在本机真机跑通验证**（探索时本机代理未运行、模型 API 超时）：Codex 桌面版被推送叫醒后模型真实生成回复并完整执行 `pending`/`ack` 复审回合；以及桌面 GUI 在自然回合完成后对排队项的自动排空（裸 app-server 在中断回合后实测未自动排空）。启用主脑 `codex-queue` push 前请确认桌面运行、目标线程已加载且队列无历史积压；不满足前置或不接受该边界时选 `manual-pending` 过渡（详见 `docs/protocol.md` §5 与 `docs/coordinator-push-design.md` §1.3）。

## [0.7.1] - 2027-01-02

> 泛化主动推送后端与主脑探测选层：push 由 Codex 专属泛化为驱动白名单注册表（新增受控白名单驱动 `command-argv`，`codex-queue` 向后兼容不变），并新增只读选层探测 `probe-wake` 与显式绑定/换层 `bind-wake`；`status`/`pending` 默认 JSON 不变，`doctor --json` 的 push `wake` 摘要只增 `targetCheck`/`targetVerified`。设计见 `docs/wake-backend-generalization-design.md`。

### 新增

- **`command-argv` 受控白名单 push 驱动**：新增纯模块 `scripts/lib/wake-drivers.mjs`（驱动白名单注册表、`WAKE_KIND_ORDER` 四值 `session-wait`/`codex-queue`/`manual-pending`/`command-argv`、`precheckTarget`/`buildArgv`/`forbiddenExtraArgRe`/`evaluateLayerSwitchBlockers` 等），驱动只内置白名单不加载用户任意 JS、`argv` 始终 `shell:false`；`command-argv` 复用全部 push 护栏（`category:'push'`、`waitExpected:false`、`WATCH_WAIT_NOT_EXPECTED`、`ensure.nextAction` 为 `passive_poll`、账本去重/限流/短锁/压制接棒与 `pending`/`ack` 流程不变），要求显式绝对原生可执行文件 `binaryPath`（禁 `.cmd/.bat/.ps1`、不扫 PATH 自动解析）、`argvTemplate`（长度 `2..24`、`{threadId}`/`{message}` 各恰 1 个且禁部分插值、静态含空格参数不拆）、`extraArgs` 必须以 `-` 开头且不得覆盖模板静态 flag（按去 `=` 前缀生成 `forbiddenExtraArgRe`，短 flag 不粘连匹配）、大小写敏感 token `threadId`（保留原大小写）与按规范化 `binaryPath`+`threadId` 判重（basename 为 `codex`/`codex.exe` 时并入 Codex 命名空间）；push 驱动均可配 `timeoutMs`/`minIntervalMs`，非 push 仍仅允许 `kind`。
- **`probe-wake` 只读选层探测**：`mailbox-watch.mjs probe-wake` 在 `resolveContext` 前分派、不依赖调用者身份冒名，支持 flat 与联邦本机机器域；严格只读（不发试推、不改名册、不写任何文件/目录/锁），对每个本机 executor 顺序 `status` 子进程（白名单 env + `GIT_OPTIONAL_LOCKS=0`、30s 超时、恒传绝对 `--config`），单项失败容错 `statusOk:false` 整体仍退出 0；输出无时间戳、同状态逐字节一致的 JSON（`current`/`runtime`/`health`/`switchPreview`/`capabilities`/`advisory`，`keepCurrent` 恒 `true`，`switchPreview` 只反映共享互锁 blockers，`pidAlive` 不看心跳新鲜度），`items`/`skipped` 字典序。
- **`bind-wake` 显式绑定与选层**：`mailbox-watch.mjs bind-wake` 仅改 flat `agents` 或联邦本机机器段 `machines[i].agents`（他机段不动，越出 `mainRoot` 或符号链接拒写），按 `--config` → `TEAMWORK_CONFIG`（原值不 trim）→ 默认名册解析绝对 `configPath`；固定锁序全局 `config-bind.lock`（`maxWaitMs:5000`）→ 本身份 `push.lock`（`maxWaitMs:2000`）并锁内重读重建防丢更新、锁外预停/写后 `ensure`、CAS 原文复核；共享切换互锁（`WAKE_SWITCH_RECORDS_UNREADABLE`/`WAKE_SWITCH_INFLIGHT_PUSH`/`WAKE_SWITCH_ALIVE_WAIT`），涉及 push 且 worker 在跑须 `--restart`（先停后写再启，预停预算 15s 可由 `TEAMWORK_BIND_STOP_WAIT_MS` 覆盖）或先 `stop`，否则 `WAKE_SWITCH_WORKER_STALE`；两 tmp 先 AGENTS 后 config rename、失败回滚带 `agentsRestored` 语义，AGENTS 核心/治理段与 `init` 同函数同源渲染并保留段外手写文本；同 kind 继承/覆盖与 `unchanged` 幂等零写盘（无 BOM LF 2 空格归一化、`command-argv` 保留大小写、`codex-queue` 小写 UUID）；错误统一 `watch_error=<code>` 首行与空 stdout，`--restart` 失败恢复 note 只进 message 的 `[worker_restore]` 行。
- **`doctor --json` 只增键与 `WATCH_UNEXPECTED_WAIT` 泛化**：push 身份的 `wake` 摘要按真实驱动分派，只新增 `targetCheck`（`filesystem-exact`/`format-only`）与 `targetVerified`（仅 codex 文件系统精确核验为 true，`command-argv` 恒 false），`threadReady` 即端点预检结果，与 `binaryReady` 正交（整体就绪 `binaryReady && targetReady`）；`WATCH_UNEXPECTED_WAIT` 对 push 用实际 `kind` 插值（`codex-queue` 文案不变）。
- **`config_changed` 磁盘一致性兜底**：自动 `runWakeHook` 与手动 `executeManualWake` 在持 `push.lock` 后比对磁盘规范化 `agent.wake` 与内存规范化值（含 `argvTemplate` 与大小写敏感 `threadId`），不一致时自动返回 `result:'ignored', reason:'config_changed'` 并打 stderr `wake_warning=WAKE_CONFIG_CHANGED`、手动返回 `{ status:'failed', code:'WAKE_CONFIG_CHANGED', notificationId }` 退出码 1（手动 stale 优先于预检失败写账本）；均不写 wake 账本记录、不改压制、不 spawn，被拦批次随后按 `ackRetryMs` 重投/换代补推。
- **安装运行文件与升级提示**：`scripts/lib/wake-drivers.mjs` 随 `init` 复制进安装副本并登记进 `doctor` `RUNTIME_REQUIRED`（旧安装副本缺该文件时报 `RUNTIME_FILES_MISSING` 与版本 mismatch，升级需重跑 `init`）。

### 变更

- **兼容性与运行纪律**：`codex-queue` 全部配置规则、报错文案、默认 argv 与判重零回归；`status`/`pending`（含 `pending --brief`）默认 JSON 结构不变、`status.wake` 仍精确 `{ kind, waitExpected }`；`probe-wake` 只读不发试推不改名册、`bind-wake` 不与并发 `init`/手工保存名册同时执行（CAS 仅收窄窗口）；worker 不自动升降层、push 失败不自动降级挂 `wait`、端点必须由成员在自己会话自报 `threadId`（不按最新文件猜）；`bind-wake --restart` 的 `ensure` 三态成功判据为 `started`/`delivered` 或 `already_running && spawned:true`（`already_running` 且 `spawned!==true` 判失败）。
- **文档与模板**：`docs/protocol.md` 登记 `command-argv` 完整 schema、`probe-wake`/`bind-wake` 参数/锁/互锁/JSON/错误码总表与配置生效语义；`templates/AGENTS.teamwork.md` 补 `command-argv`；`docs/agent-onboarding.md` 补主脑 `probe-wake`→成员自报→`bind-wake [--restart]` 流程；`docs/wake-channels-design.md` 加顶部与文末 v0.7.1 演进注记；`FRAMEWORK_VERSION` 升级为 `0.7.1`。

## [0.7.0] - 2027-01-01

> 长程抗信息堆积与热/冷信息分层：阶段 A（热路径减负、运行态安全 GC、紧凑巡检 flag 与大批展示截断）与阶段 B（`pending --brief` 三问决策差分视图、`fresh` 事件变化标记、`ensure.nextAction`、`status.lastAck`、push 指针最小化与默认文本紧凑化）；默认 JSON 接口只增键不删既有键（阶段 A 唯一例外 `blockingTasksTotal`；阶段 B 文本紧凑视图与 `pending --brief` 走显式/默认文本通道，`chain-status`/`doctor` 的 `--json` 默认全量不变）。设计见 `docs/anti-accumulation-design.md`。

### 新增

- **紧凑查询与巡检引导（纯增量 flag，默认输出不变）**：`chain-status` 新增 `--active`（只列含活跃条目的链，`--json` 下 `chains` 为子集而 `archiveWarnings` 数组不变，退出码不变；`--active --chain <纯归档>` 报 `CHAIN_NOT_FOUND`）与 `--compact-warnings`（文本专用，用一行 `CHAIN_ARCHIVE_SUMMARY` 汇总当前 scope 的归档审计提示条数；与 `--json` 互斥报 `CHAIN_BAD_ARGS`）；`doctor` 新增 `--compact`（文本专用，折叠纯归档链行与 `auditNotes` 明细，不改 `summary`/退出码；与 `--json` 互斥报 `DOCTOR_BAD_ARGS`，允许与 `--audit` 组合）并在 `doctor --json` 的每条链上只增布尔键 `hasActive`；`init` 的 `nextActions` 端到端自检行与 `templates/AGENTS.teamwork.md`、`docs/protocol.md` 同步补日常紧凑巡检指引。
- **`doctor` 只读补扫 worker 锁隔离残留**：新增 `WATCH_LOCK_ISOLATE_ORPHAN` warning，汇总 `stateDir` 根目录超龄（>30s）的 `task/report-*.lock.stale.*|release.*` 隔离副本（`wake/` 下仍由 `WAKE_LOCK_ORPHAN` info 报告），只读提示先 `mailbox-watch.mjs gc` dry-run 再 `--apply` 清理或人工核处。
- **运行态安全 GC**：新增 `mailbox-watch.mjs gc` 子命令（默认 dry-run 零写盘，`--apply` 才删除；输出单行 JSON 含 `candidates`/`wouldRemove`/`skippedCount`/`skippedReasons`/`failed`/`recordsPresent` 等，锁隔离副本仅在记录合法、pid 已死、超龄 ≥600s 且无根锁时才进候选与删除；拒绝空 `--state-dir`/`--config` 防误落 cwd）；worker 持锁后自动 best-effort 清理死 pid presence 与受限 `.tmp` 白名单（仅扫 `stateDir` 根目录、`wake/`、`wake/records/` 的直接文件，不扫 `.acks/`/`.notifications/`，不碰锁隔离副本）。
- **调度注解大批展示截断**：`taskSchedulingSummary` 对 `task_appended` 在 `blockers.length >= 10` 时新增整数键 `blockingTasksTotal`（`===10` 完整 10 项；`>10` 时 `blockingTasks` 截前 10 并在 `triageHint`/`actionHint` 附「等 N 个任务」），`blockingChains` 始终全量；`wait` 文本在带该键的事件上紧邻 `blocking_tasks=` 输出 `blocking_tasks_total=<N>`。`blockers < 10` 时默认输出逐字节不变。
- **`pending --brief` 紧凑三问视图与 `fresh` 事件变化标记（阶段 B）**：`pending` 新增布尔 `--brief`（`--brief` 输出紧凑文本三问视图：`pending id/seq/retry/mode` → `anomaly:` → `do:` 全部未 ack 事件按取消→更新/返工→新增/追加→其余排序且带 `fresh=<true|false>` → `blocked:` 全量 `blockingChains` 并集 → `active/actionable` → `next: ack=<id> [wait_after=<seq>] file=<...>`；`--brief --json` 输出单行紧凑 JSON，保留全量 `hash` 与真值表必需字段；`retry:true` 全 `fresh:false` 仍列全量待办并给 `next.ack`，仅无未 ack 批次才输出 `status=empty` / `{"status":"empty"}`）；参数守卫 `--brief=...` 或非 `pending` 子命令带 `--brief` 报 `WATCH_BAD_ARGS`；默认无 flag `pending` JSON 不变。事件真值表新增 additive 可选布尔 `fresh`（旧 state 缺省按 `true` 展示）。
- **`ensure.nextAction` 与 `status.lastAck`（阶段 B 只增键）**：`ensure` 成功返回新增 `nextAction`（`waitExpected:false` → `{action:'passive_poll'}`；`waitExpected:true` → `{action:'rearm_wait', afterSequence:<pendingSequence 或 null>}`，无 pending 时为 `null` 不填最大序号），原 `next` 字符串文案不变；`status` JSON 新增 `lastAck`（纯 state `acknowledgementHistory` 中 `sequence` 最大项 `{notificationId, sequence}`，空则 `null`）。
- **push 指针最小化（阶段 B，`wake.mjs`）**：队列推送指针改为「唤醒头 + 完整 `notificationId` 与 `sequence` + 一行可执行 `pending` 命令（含 `--work-root`/`--state-dir`/非默认 `--config`/`--mailbox-root` 透传）+ 至多一行极短提醒」，任务书路径列表从指针移除；原指针里的 empty 重试（双格式）、`superseded`/`already_acknowledged`、执行顺序与不挂 `wait` 规则完整迁入 `docs/protocol.md` §5。

### 变更

- **热路径减负**：归档 notice 除 `previousNotices` 引用外不再读正文/hash/excerpt；纯归档链不再调用 `deriveChain`；task 模式快照复用已列目录给 `collectChains` 的 `listed`，少 2 次 `readdir`（仍保留文件名级枚举与 `current.chains` 语义，阶段 A 不声称达到 O(WIP+Δ)）。
- **`wake` 运行态治理**：`mergeSuppressionEntries` 改为新列表优先（`old` 独有项仍全量保留）；`cleanupRecordsBestEffort` 不再内部节流并返回删除计数，自动 `skip` 分支改为外部节流（距上次 ≥60s 或记录数超过上限时触发）调用。
- **`NOTICE_EXCERPT_LIMIT` 下调（阶段 B）**：notice 存储与事件 `excerpt` 上限由 4000 下调为 1000 字符（`truncated` 判定同源），`hash` 仍对全文 sha256 计算。
- **`formatMailboxEvent` 默认紧凑重排（阶段 B）**：`wait` 文本按异常→取消→更新/返工→新增/追加→其余排序，单事件只输出关键短字段（不再打印 64 位 `hash`/`notice_hash`，notice 保留 `notice_file`/`notice_sequence`/`expired`/`notice_excerpt`），`current=` 逐行改为 `active_count=`/`actionable_tasks=` 汇总，`warning=` 前移，末尾长句 `next=` 改为结构化 `next: ack=<id>|none wait_after=<seq>`。
- **`chain-status`/`doctor` 默认文本紧凑化（阶段 B）**：`chain-status` 默认文本只列活跃链 + 纯归档链折叠行 + `CHAIN_ARCHIVE_SUMMARY` 一行计数（显式 `--active`/`--compact-warnings` 保持旧行为）；`doctor` 默认文本即紧凑行动视图（与 `--compact` 输出逐字节一致，折叠纯归档链与 `auditNotes` 明细，`--compact --json` 仍互斥报 `DOCTOR_BAD_ARGS`）；两者 `--json` 默认全量输出不变。
- **push 成员流程同步（阶段 B）**：`init` 受管段/`nextSteps`、`templates/AGENTS.teamwork.md`、`docs/protocol.md`、`docs/agent-onboarding.md` 统一为「收到推送先 `pending`（或 `pending --brief`）取完整 id 与任务书 `file` → 读任务书全文 → 保存计划 → `ack` → 施工 → 原子报告 → 结束回合」。
- **版本与文档**：`FRAMEWORK_VERSION` 升级为 `0.7.0`；`docs/protocol.md` 登记 `chain-status`/`doctor` 新参数、`blockingTasksTotal`/`blocking_tasks_total=` 与 `mailbox-watch.mjs gc` 契约。

## [0.6.0] - 2027-01-01

> 吸收 SGXMB G10 反馈（Codex 桌面版队列推送唤醒）；反馈原件仅在本地 `feedback/`（gitignored），不入仓。

### 新增

- **名册 `wake` 配置（唤醒通道分层）**：agent 新增可选 `wake` 块，`kind` 支持 `session-wait`（默认）/`codex-queue`（`push`）/`manual-pending`（`manual`），由 `teamwork-config.mjs` 导出 `WAKE_KIND_META` 作单一事实源（`category`/`waitExpected`/`backend`）并配 `resolveWakeKind`/`resolveWaitExpected`；`codex-queue` 必填全仓唯一 `threadId`（UUID 通用含 v7，规范化小写）、可选 `binaryPath`（建议留空自动解析）/`extraArgs`（安全黑名单禁注入 `--thread`/`--message`/`-t`/`-m`/`--`）/`timeoutMs`/`minIntervalMs`；`session-wait` 与 `manual-pending` 仅允许 `kind`；`subagent` 禁配 `wake`、`codex-queue` 仅允许 `executor`；未声明 `wake` 的旧名册规范化结果与 v0.5.0 完全一致（无 `wake` 键）。
- **`codex-queue` 外部推送唤醒**：worker 在 `delivery.confirm({ requireAck: true })` 落盘后触发 `codex queue --thread <UUID> --message <短指针>`（默认不带 `--resume`，`spawn` 参数数组 `shell:false`、`windowsHide:true`，永不拼 shell 或 spawn `.cmd/.bat/.ps1`）；二进制多源只读解析（显式 `binaryPath` → `config.toml` `CODEX_CLI_PATH` → PATH 原生 exe → MSIX WindowsApps → 桌面用户 bin）并做 win32 `MZ` 校验；线程存在性预检（`session_index.jsonl` 与 `sessions/`/`archived_sessions/` 精确 `-<threadId>.jsonl`，不按 mtime 猜 guardian）；推送持久化按 `notificationId` 记录去重、压制表接棒（handoff/mixed）、真实 spawn 限流与每身份短互斥锁（`fs.linkSync` 原子发布 + 陈旧接管/释放隔离复核，不删改他人锁）；推送失败不伤信箱 `pending`，提供 `mailbox-watch.mjs wake --agent <花名> [--force]` 手动补推（判成功只认 `status==='pushed'`，`--force` 只越过 `already_pushed` 窗口）。
- **布防分层与代码护栏**：push 会话内不挂 `wait`，`wait` 子命令对 `waitExpected:false`（push/manual）返回 `WATCH_WAIT_NOT_EXPECTED`（exit 1）；`doctor` 新增 `push-armed`/`wake-blocked`/`push-failed` 与 `manual-armed`（含 coordinator `report` 身份的 `manual-pending`），并输出 `WATCH_UNEXPECTED_WAIT`/`WAKE_CHANNEL_NOT_READY`/`WAKE_PUSH_FAILED`/`WAKE_UNCONSUMED`/`WAKE_PENDING_UNACKED`/`WAKE_LOCK_STALE_OR_CORRUPT`/`WAKE_LOCK_UNSUPPORTED`/`WAKE_LOCK_ORPHAN` 等告警/提示；`status` 与 `doctor` 的 JSON **增量**新增 `wake`/`waitExpected` 字段（旧字段与默认 `session-wait` 行为不变）；显式声明 `manual-pending` 的人工模式不再误报 `worker-only`（未声明 `wake` 的旧配置与旧「人工 pending 散文约定」仍为 `worker-only`，保持向后兼容）；`wake` 子命令白名单与 `--force` 仅限 `wake`（其它命令报 `WATCH_BAD_ARGS`），新增 `readPendingStateSync` 供手动锁内纯同步重读 `pending`，`ensure` 对 push/manual 返回不催挂 `wait` 的 `next` 提示。

### 变更

- **`init` 生成 AGENTS 与模板/文档分层**：`init.mjs` 新增导出 `computeWakePlan(config)` 与 `agentsSection(..., wakePlan)` 第 6 参，`wakePlan` 全 `false` 时受管段（除标题版本号外）与 `nextActions` 与 v0.5.0 逐字节相同；含 push/manual 时「监控布防」小节改为精简分层表述（跨机逐字节一致，受管段保持 ≤50 行/≤4500 字节）并保留 ack 幂等、身份/跨树命令、成员 watcher 异常主脑兜底（按模式 `armed` 闭环、CU 仅用户单独明确授权）等关键规则，`nextActions` 按模式提示（push `ensure` 后无需挂 `wait`、manual 手动 `pending`）；模板 `templates/AGENTS.teamwork.md`、协议 `docs/protocol.md`（`wake` 配置、各模式 `armed` 定义、`wake` 补推与错误码、`status.wake`）、`docs/cockpit-design.md`（登记只读 `status.wake` 增量字段）、`docs/agent-onboarding.md`（合并外部推送唤醒模式操作与排障）同步更新；`FRAMEWORK_VERSION` 升级为 `0.6.0`。

## [0.5.0] - 2026-12-29

> 吸收 SGXMB v0.4.1 实战反馈及根因附录（G1–G9）的批判性全局化版本；反馈原件仅在本地 `feedback/`（gitignored），不入仓。

### 修复与一致性

- **阻断异常单一事实源（G1 修正版）**：`chain-status` 每条链新增 `blocking`（=`status === '异常'`，即存在涉及活跃条目的致命 `errors`），`collectChains` 汇总 `blockingCount` 与 `hasBlockingAbnormal`（仅链级）；`chain-status` CLI 退出码（`--chain` 过滤后重算）、`worktree-sync`、`check-roadmap`、`roadmap-status` 与路线事项异常推导同源消费。核查确认 v0.4.1 `deriveChain` 对纯归档链已不可能产出 `status:'异常'`，下游本地额外 `.filter(active)` 属冗余补丁，本版不照搬该补丁而是统一字段出口。
- **`doctor` 告警降噪**：`archiveWarnings` 默认作为 `severity:'info'` 进入 `auditNotes` 与 `issues`（全量），另提供 `actionIssues`（纯行动项）与 `summary.auditNotesCount`；`summary.warnings/errors/status/ok/exitCode` 只按行动项计算。`ROADMAP_ARCHIVED_BUT_OPEN` 与活跃链/非归档 `warnings` 保留为 warning（活路线图仍需主脑收尾），`--audit` 可将归档审计升级为 warning。`chain` 输出链 `blocking` 并对旧版缺字段工具回退 `status==='异常'`。注意：`issues` 现可含 `info` 项，机读行动项请用 `actionIssues` 或过滤 `severity !== 'info'`。
- **ack 读时一致性与安全游标（G2 修正版）**：ack 文件记录目标批次 `sequence`，投递状态新增有界（100 条）`acknowledgementHistory`；`ack` 三种 exit 0 返回（`acknowledged`/`already_acknowledged`/`superseded`）均附 `nextAfterSequence`。游标取**被确认/目标批次的序号**而非重读的 `state.sequence` 最大值（后者在并发新 pending 到达时会漏跳过新批次），超界极旧历史回退 `0`。`status.pending`、子命令 `pending` 与 `ensureReport` 统一只读过滤已落盘 ack 的批次，磁盘 state 仍归 worker 写。`confirm` 在 consume 之后检测到旧 pending 的迟到 ack 文件时并入确认历史（不记 superseded），且 worker 每次扫描把 >300s 孤儿 ack 先并入内存历史、待 state（或新投递）成功提交后由 `finalizeAcknowledgement` 才删文件（未 confirm/写盘失败不删、下轮重入库，彻底消除确认历史漏记窗口）；`historicalAcknowledgement` 优先返回真实已确认状态；`formatMailboxEvent` 的 `next=` 与核心 AGENTS 明确引导使用 `nextAfterSequence`；`wait` 心跳 presence 的 `afterSequence` 更新为当前游标；`WATCH_AFTER_SEQUENCE_AHEAD` 文案优先推荐 `--after-sequence 0`。

### 新增

- **执行者排队与清场提示（G3）**：task 模式批次与 `pendingNotification` 增加 `remainingActiveTasks`、`actionableTasks`（仅「待实施/返工中」，排除已交报告待复审链）与 `actionHint`；`task_appended` 事件增加 `schedulable`、`blockingChains`、`blockingTasks`、`triageHint`（按是否仍有未交报告的实现/返工链判断，而非误用基线分诊字段 `disposition`）。`wait` 文本输出 `schedulable=` / `blocking_tasks=` 与 `action_hint=`；子命令 `pending`/`status.pending` 读取时按当前链状态刷新本执行者（仅 `entry.to === agent`、按 `compareTaskVersions` 取最高活跃版本）的调度注解副本（不等下次重投，不混入其他执行者任务）。协议与模板补「上一链合入验收 → 归档 → 再派下一单」串行纪律及验收命令 `pipefail` 警示；报告模板三行坐标已预置，测试增加契约断言。未采纳 `notifyOnArchive` 与 `reportDebounceMs`（避免污染终态快照语义、掩盖真实原地改写）。
- **`gate-lock` 通用可靠性（G4-A 真正缺口）**：新增 `run --wait <秒>`（缺省 0 保持原 `GATE_LOCK_BUSY`；>0 只重试 `GATE_LOCK_BUSY` 的预算内等待，超时 `GATE_LOCK_WAIT_TIMEOUT` exit 1 不执行子命令）与 `--max-hold-seconds <秒>`（持有者自身子进程上限，非锁 TTL；POSIX 独立进程组 `SIGTERM→SIGKILL`，退出时补杀组内残留，确认子进程退出后才释放本持有者根锁、未确认退出持续补杀不放锁；POSIX 重入显式拒绝独立 `--max-hold-seconds`（`GATE_LOCK_REENTRANT_HOLD_LIMIT`，要求统一设在外层根命令以避免部分杀树残留，外层根组超时仍覆盖嵌套子进程），Windows 重入 `taskkill /T /F`；抛 `GATE_LOCK_HOLD_TIMEOUT`）。POSIX 对 `SIGHUP`/`SIGQUIT` 代为转发到子进程组并兜底 SIGKILL。参数严格十进制校验并拒绝重复 flag。锁记录与 `status` 增加 `script_sha` / `scriptSha`；新增旁路滚动审计（按锁名派生：默认 `gate.lock` → `gate.history.jsonl`，其他 `<名>.history.jsonl`，256 KiB 滚动 `.1`，best-effort 不阻塞仲裁、不记 token）与只读 `history [--limit N]` 子命令；框架仓 `.gitignore` 补 `scripts/.run/`。`roadmap` 投影补齐 `blocking` 字段真实接线。显式配置损坏 fail-closed、`stateDir` 相对路径校验与 `isMainModule` realpath/UNC 处理经核对上游本已具备，不重复添加。**未采纳 G4-B 自动按哈希 re-exec 主仓脚本与薄入口拆分**：锁路径已锚定主仓，隐式替换执行脚本会引入路径假设与代码替换风险，且破坏单文件隔离测试；跨树脚本一致性改由 `script_sha` 诊断 + 归档后 `worktree-sync` 保证。
- **治理配置化扩展（G5 改良版）**：`teamwork.config.json` 与 `--answers` 新增 `governanceProfile: "default" | "review-strict"` 和 `extraGovernanceRules: string[]`（省略保留既有值，显式 default/`[]` 清空，写盘 trim 归一）。治理规则生成在核心精简段之外的**独立受管段** `<!-- agentTeamWork:governance:START/END -->`，不占用核心段预算（核心段仅把重挂指引改为 `nextAfterSequence`，各固定夹具由 `assertConciseAgentsSection` 实测约束 ≤4500B/50 行；50 行已满，后续加行须先精简）。预算上限：20 条、单条 200 码点、总 6000 字节、40 行；`--inspect` 与所有 `--plan` 输出 `agentsBlockBudget`（含 `available`/`coreOk`，配置不可用时数值为 `null`、`governance.ok:null` 不假绿），治理段超预算以 `INIT_GOVERNANCE_BUDGET_EXCEEDED` 在写盘前阻断、绝不静默截断；非法换行/控制字符（含 U+0085/U+2028/U+2029）/`<!--`/`-->` 按 `INIT_CONFIG_INVALID` 阻断。受管标记（核心与治理两组）损坏（孤立、重复、逆序、交叉）一律以 `INIT_AGENTS_MARKERS_CORRUPT` fail-closed 零写盘阻断；插入/清除按原文件 EOL 精确逆运算，段外手写规则与连续空行逐字保留，未跟踪或 CRLF AGENTS 重跑不误报 `INIT_SHARED_FILE_DIRTY`。完整 `review-strict` 规则定义见 `docs/protocol.md`。

### 变更

- **G7 身份根解耦与并发 `wait` 租约**：新增 `--work-root <路径>`，将身份解析目录（`.teamwork-identity.json` / 树名映射）与命令 cwd 解耦，`mainRoot` 仍定位主仓配置/信箱/状态目录；`status` 返回 `workRoot` / `identityVia` / `waitLease`（正常 `{pid,afterSequence,startedAt,ageMs,alive}`，损坏 `{alive:false,corrupt:true}`，无则 `null`；`status` 全程只读不写 stderr、不建租约）。新增独立单活跃租约 `<mode>-<agent>.wait-lease.json`（与按 pid presence 分离）：所有「读→判→写租约」与「验 token→写 stdout」均在同一 `wx` 短互斥文件（`wait-lease.mutex` 配 `.active.<pid>.<token>` 显式临界区标记，仅持有者 pid 确证死亡且不在 `.active` 保护下或不可解析/非对象 JSON 锁超 30s 才回收——年龄绝不抢占活 pid 锁；误移他人活锁经 `.reclaim.` 残留自恢复 `link` 归还（活性看 `.active` 标记而非裸 pid，防僵尸锁复活）且隔离残留未闭合或 token 丢失前绝不入临界区，孤儿 `.reclaim.` 自动清理或归还不卡死，释放先删根锁再删标记、同步零 await 无 TOCTOU，超 10s 未获互斥 fail-closed 报 `WATCH_LEASE_MUTEX_TIMEOUT`）临界区内完成，互斥与输出严格围栏（接管完成后旧 waiter 绝不再写通知，输出前租约持续不可读报 `WATCH_LEASE_READ_TRANSIENT` 而非假 superseded）；默认并发第二条报 `WATCH_CONCURRENT_WAIT_ACTIVE`（stderr 第二行 JSON `existingPid/afterSequence`）；`--takeover-wait` 显式接管后旧 `wait` 以 exit 0 输出 `{"status":"superseded","reason":"wait_takeover",...}` 退出且不删新租约。独立 2s `unref` 心跳（`awaitSuccessor` 期间也续租），15s stale / 2s skew / pid 死判活，写入用 `renameWithRetry`，只读判 ownership 对瞬态不可读重试 3 次不误退；`--allow-concurrent-wait` 完全不读写租约/互斥文件；`--takeover-wait` 与 `--allow-concurrent-wait` 互斥检查对所有子命令统一在 `assertKnownFlags` 生效。**未采纳强制 `--coordinator` 双钥匙**（不破坏主脑既有命令契约）。核心 AGENTS 与模板均已同步 `wait` 单租约、`--work-root` 与 `mailbox-task` 完整路径子命令指引。
- **G8 撤回后报告与同名多收件人**：协议「链身份 = 基名」不变。report 快照在普通报告与 cancel 回执并存时优先取最高普通 `active` 报告（不被 cancel 版本序遮蔽）；差分遇到上一份为 cancel 回执、当前为普通 `active` 报告时产出 `new_report`（附 `afterCancelReport`/`previousReporter`，不判 `abnormal`），保证 `new_report=1` 不漏真实交付；内部 `otherActiveNames` 防止普通报告归档回退时重播此前已并存的旧 cancel 回执。`chain-status` 将同基名活跃任务书指向多个不同执行者收件人判为 `异常` / `blocking:true`。
- **G9 官方原子撤回/归档 CLI `mailbox-task.mjs`**：已加入 `init` 分发与 `doctor` `RUNTIME_REQUIRED`。`cancel` / `archive` 默认 dry-run 零写盘（文件与索引均不动），`--apply` 执行，执行前按当前磁盘重建计划核对新鲜度（漂移报 `TASK_PLAN_STALE` 零写盘），移动在主脑单写者前提（`archive/` 仅主脑写）下用单次同卷原子 `renameSync`（无活跃/归档双份窗口、目标不存在紧邻复核与瞬态重试）并在落盘与复核阶段失败逆序回滚；活跃异常归属按文件名解析 `entry.base` 精确匹配与词表锚定回退（不误伤相邻基名、不漏裸畸形文件）；`--apply` 无论是否 `--stage` 返回的 `gitAddCommand` 都是「模拟后置精确路径集合」（`git add -A -- <tracked 旧源+新目标>`，带 `GIT_LITERAL_PATHSPECS=1`），可手动安全执行。预检拒绝空内联参数/前导零版本标签；`cancel` 遇到**任意活跃报告**报 `TASK_REPORT_CONFLICT`；`cancel` 遇到该基名活跃未解析/notice 异常报 `TASK_BASE_PROBLEM`；`archive` 遇到该链关联活跃异常（无效 notice 或不可解析活跃文件）报 `ARCHIVE_ACTIVE_PROBLEM`（不把活跃异常借归档降级或留下活跃残留）。合法 `--version`（`R0v0` / `R0v0-cancel`）经测试覆盖；旧计划重建失败也统一归一为 `TASK_PLAN_STALE`；`TASK_STAGE_FAILED` 只重试返回的 `gitAddCommand` 暂存（文档明确不重跑已完成的归档/撤回命令）。归档先 report 再 task 再按数值序号升序归档 notices；临时文件写入已确保存在的 `task/archive/`（非 `.md` 后缀）并强制清理，OS 级异常归一 `TASK_APPLY_FAILED`。`--stage` 的移动前仓内预检失败零写盘（`TASK_STAGE_OUTSIDE_REPO`/`TASK_STAGE_GIT_FAILED`）；落盘复核后 `git add` 失败不回滚文件，报 `TASK_STAGE_FAILED` 并在 stderr 第二行 JSON 给出 `moved`/`gitAddCommand` 恢复信息；空路径拒绝执行。**有意不做 `doctor --baseline` 与 `legacyArchiveIgnorePatterns`**（G1 已从机制上消除归档审计导致的默认 exit 1，白名单只会掩盖新问题）。

### 验证

- smoke 251 + lifecycle 17 + watcher-review 83 + integration-review 62，共 413 项测试。

## [0.4.1] - 2026-12-29

### 新增

- 本机成员 watcher 异常增加主脑会话级兜底闭环：doctor/status/pending 诊断，自动模式缺 alive wait 才触发，人工 pending 模式缺 wait 属预期；经用户单独明确授权桌面 GUI 后，主脑可用 Computer Use 或同等看屏+键鼠能力提醒原成员会话恢复。自动模式执行 ensure → pending/ack → 受跟踪 wait，人工模式继续手动 pending；目标对话区与焦点核验、fail-closed、止损退阶和 doctor/status 复核写入协议、AGENTS 模板及 init 实际生成段。

### 变更

- README 顶部 AI 入口只保留 Runbook 指引；快速开始紧随其后且仅保留含真实项目地址的一键复制指令。手动初始化命令改造为核心机制中的 inspect → plan → apply → doctor、受管文件、Git/工作树边界与运行状态原理说明。
- init 生成的 AGENTS 受管段按角色与信箱、监控布防、任务与交付、工作树/路线/门禁四节组织，并以真实 init 测试约束不超过 50 行、4500 字节；保留 ack 幂等与 supersededBy、自动/人工 pending、取消现场、临时文件不得入信箱、Computer Use 恢复安全和 roadmap 入口等关键规则。

### 验证

- 三路独立评审经修复后由原评审复审，全部明确无未闭合项；固定 host 覆盖 flat、联邦、默认 roadmap 与联邦+roadmap 的生成尺寸和 CRLF。
- smoke 251 + lifecycle 17 + watcher-review 77 + integration-review 56，共 401 项测试。

## [0.4.0] - 2026-12-28

### 新增（主脑一句话引导接入）

- README 顶部新增 AI 主脑入口，一句话把被用户任命为主脑的 AI 会话引导到一次性初始化短手册 `docs/agent-onboarding.md`（仅首次接入或本机首次加入时读取执行，日常会话与执行者勿执行；当前 203 行）。

### 变更（默认值与行为）

- `roadmap.designDir` 默认值由 `'../design'`（项目外平级目录，不在仓内、不受本仓 Git 跟踪、多机无法共享）改为 `'design'`（项目仓根下 `design/`，位于仓内、框架目录之外，随项目 Git 同步）；旧配置未显式设置 `designDir` 时的布局歧义由预检保护，绝不静默切换。
- 新接入示例与引导的活路线图默认文件名采用 ASCII 的 `roadmap.md`（示例配置与 `docs/roadmap.md` 同步）。`file`/`milestonesDir` 仍是必填配置项（answers `roadmap.enable` 也须显式写出，推荐值为 `roadmap.md` / `milestones`），代码未设硬编码默认文件名；显式写了 `designDir` 且不命中「仓内 `designDir` 同名 `design/` 前缀嵌套」或「框架目录内 `designDir`」守卫的存量配置（含中文文件名如 `开发路线图.md`）完全兼容、不做改动；存在布局歧义或命中守卫的配置则由 init 预检显式拒绝并给出按真实解析路径计算的修正选项，绝不静默切换或重命名旧文件。
- `init` 的 `FRAMEWORK_COPY_SOURCES` 补齐 `scripts/cockpit.mjs`、`cockpit.cmd`、`cockpit.sh`：复制后在目标仓 `scripts/agentTeamWork/` 内即可通过 `node scripts/agentTeamWork/scripts/cockpit.mjs --launch` 或同级启动器启动驾驶舱，无需依赖外部框架目录，也不占用目标仓根目录的启动器文件名。两个启动器现在会先 `cd` 到自身所在目录再启动，从任意 cwd 调用都能定位主仓（直接运行 `cockpit.mjs` 仍需在仓内目录下）；`cockpit.cmd` 透传 `node` 的真实退出码（`endlocal & exit /b %RC%`），启动失败不再被误报为退出码 0。

### 阶段一（主脑引导短手册与 CI）

- `docs/agent-onboarding.md` 从 522 行精简为 203 行可执行短手册：仅被用户任命的主脑在首次接入/本机首次加入时读取；写盘前宿主能力契约（受跟踪后台任务完成可唤醒是自动布防必需能力，默认推荐支持受跟踪 `wait` 的宿主；桌面 GUI/subagent/驾驶舱可选；缺能力须写盘前说明，用户明确接受人工 `pending` 轮询时只交付「已配置、人工 pending 轮询」口径，第 8/9 节统一为各自会话每轮手动 `pending` → 保存计划/TODO → `ack` → 处理、不挂 `wait`、不写自动布防或「团队已就绪」）；`--inspect` 只读检查（`roadmap.migration` 仅 `enabled=true` 时存在）与 fresh/join/existing/flat、名册、roadmap/transport/upstream 默认值；无初始 commit 时要求用户先完成包含项目代码的初始 commit（主脑不代做基线提交）；默认最多一轮集中提问，桌面 GUI 自动化永远需单独明确授权；系统临时目录严格 answers JSON（示例明确标注仅对应 `fresh` + 无 upstream + 不启用路线治理并附场景替换表：`existing`/`flat` 保持成员省略 `executors`、有 upstream 默认 `fetch`、未启用 roadmap 写 `disable`；`roadmap.enable` 必须显式写 `designDir`/`file`/`milestonesDir`，`designDir` 相对主仓根、后两者相对 `designDir`）；先 `--plan --answers` 检查 blockers/warnings/config/actions/worktrees/commitPaths/commitCommands/nextActions，有 blocker 不得 apply 且 roadmap migration 按输出精准询问；首次刷新前用 `<FW_TMP>`、成功后统一 `<REPO>/scripts/agentTeamWork/scripts`；`commitAuthorized=true` 优先按 apply 输出 `commitCommands` 的结构化 `{ cwd, argv }` 逐条执行路径限定 `git add`/`git commit`（不拼用户路径进 shell、不从 `nextActions` 猜命令，`commitPaths` 已精确到受管文件集合，仍核对用户原暂存区并保留 `nothing to commit` 幂等分支）；`commitAuthorized=false` 时 `current-head` 且条目 `scheduled=true` 直接按计划中的真实 SHA 命令建树（无需 `INIT_SHA`），仅 `awaiting-commit` 或无 `scheduled` 暂缓并交付待补建；按 `worktrees.items[].commands` 的结构化 argv 执行（复用树先 sync 再 identity-init，blocked/pending/`scheduled=false` 不执行）；主脑 `ensure` → `pending`/`ack` → 自动模式以刚 ack 批次序号挂当前会话受跟踪 `wait`；执行者查重先跑 `doctor --json`，只有 `armed: true` 才视为已布防并跳过，`worker-only`/`wait-only`/`stopped`/`blocked` 均需诊断恢复（`wait-only` 优先在已有会话/窗口补 `ensure`，不重复开窗），三层退阶（CLI 独立终端 / 按“能看屏+模拟键鼠”意图识别且探活授权的桌面自动化+每步核对焦点防串窗+2 分钟或 3 次无进展止损 / 一执行者一卡标准操作卡，主脑已知值全部展开，通知 id/sequence 等运行时值由执行者从 `pending`/`status` 实际输出读取代入）；`doctor --json` 验收口径（`summary.ok` 仅在 `status=ok` 时为 true、`worker-only`/`wait-only` 未完全布防、`waitObserved` 仅本机进程观测、remote/subagent 不要求本机 `wait`、旧副本残留以 warning+清单披露且不自动删除、用户操作卡期间不空等）；仅本次在 `os.tmpdir()` 新建的临时 clone 可删除，用户提供的本地框架目录必须保留；驾驶舱与简洁交付总结、异常恢复原则。删除已收回代码的手写名册 JSON、`validateTeamworkConfig` 校验、`<MACHINE_FLAG>`、手工拼 commitPaths 与 init 内部错误处理等细节。
- 新增 `.github/workflows/test.yml`：`pull_request` 与 `push main` 触发，`fail-fast: false` 矩阵 `ubuntu-latest` / `windows-latest` / `macos-15-intel` × Node `18` / `24`，无需 `npm install`，依次运行 smoke / lifecycle / watcher-review / integration-review 四套件，单 job 超时 30 分钟，`GIT_TERMINAL_PROMPT=0`，仅 `contents: read` 权限。
- README 快速开始对齐 inspect/plan/apply/doctor 流程，同步 `commitCommands`/精确 `commitPaths`/`doctor summary.ok` 口径，旧 CLI 命令路径统一双引号；保留一句话入口与旧 CLI 兼容说明；核心机制表新增只读体检 `doctor.mjs`（`worker-only` 未完全布防、`summary.ok` 仅 `status=ok`）；文档索引补 CI 与 Runbook 新流程说明。集成审查契约测试校验短手册行数、answers 示例合法性与场景替换表、commitCommands/commitPaths、人工轮询、当前 HEAD 建树、doctor armed/wait-only 口径与 CI 配置（测试总数 393）。

### 阶段一（确定性初始化计划、只读体检与安全收敛）

- `init.mjs` 新增只读 `--inspect --dir` 与 `--plan --answers <file> --dir`、`--yes --answers`（严格白名单 answers schema、与执行共用同一确定性计划器、执行前重新 inspect/预检；init 自身绝不 git commit/add/push 或自动建树，不执行 `git worktree add`）：计划输出 `commitPaths` 精确受管文件集合（配置、`AGENTS.md`、`.gitignore`、信箱/委派逐项 `.gitkeep`、框架副本逐文件清单、本次新建或变更纳入的活路线图/`.gitkeep`，不含目录通配）与 `commitCommands`（结构化 `{cwd,argv}`：`git add --` 与 `git commit -m ... --` 两步，特殊路径原样保留在 argv 中，`nextActions` 不再拼接用户路径 shell 命令；host/路径控制字符拒绝）；answers 模式显式成员字段直接进入非破坏合并（省略 `executors` 沿用现有本机固定执行者、显式 `[]` 才清空；remote/subagent 只增改不删、本地转 remote 删除 worktree）；旧 CLI 不带 `--force` 保持 kept 兼容；`--force` 改为非破坏合并（同名字段与未列出的 remote executor/subagent 保留，本机固定 executor 显式增删仍生效，候选名册先校验后落盘）；未显式 `--machine` 时先按 host 匹配既有机器段；flat 模式不带 `--machine` 假参数，显式 host 漂移非 force 拒绝、force 迁移联邦同步本机 host 并清除本地 agent host 字段、保留真正 remote executor 的 host；worktree 计划在未授权 commit 但当前 HEAD 已完整包含计划产物时输出 `current-head`（条目可 `scheduled` 并按真实 SHA 命令执行），仅 `awaiting-commit` 时输出 `pending` 且不给建树命令，无初始提交时阻断；复用树基线落后须先 `worktree-sync sync`；显式 roadmap 路径/`milestonesDir` 变更且旧活路线图或旧任务图目录仍有内容（仅 `.gitkeep` 视为空）时以 `INIT_ROADMAP_MIGRATION` 阻断并给出真实路径，旧默认外置 `<repo>/../design/<file>` 仍存在同样拦截，绝不静默切换或移动旧文件；`designDir`/路线图文件/任务图目录不得写入 `.git`、框架副本目录及其真实路径（含 junction/symlink），框架复制目标逃逸同样零写盘拒绝（`INIT_CONFIG_INVALID` / containment blocker）；分发复制清单去掉 `scripts/test` 与根 `README.md`，assets 仅保留驾驶舱实际 serve 的四文件并加入 `doctor.mjs`，旧版复制残留（`README.md`、`scripts/test`、品牌 assets 等）在 init 以 `INIT_LEGACY_COPY_RESIDUE` warning + `actions.framework.legacyResidue` 清单披露、绝不自动删除；新增只读零依赖 `scripts/doctor.mjs`（覆盖 config/运行文件/chain/worktree/roadmap/本机 watcher worker 与 waitPresences，区分 configured/workerRunning/waitObserved/blocked、worker-only 未完全布防与 0/1/2 退出码；必需运行文件须为普通文件、版本文件空/目录报 `RUNTIME_VERSION_INVALID`；同一根因去重为单条 issue、warnings 时 `summary.ok=false` 仅 `status=ok` 为 true；旧复制残留以 `RUNTIME_LEGACY_COPY_RESIDUE` warning + `runtimeFiles.legacyResidue` 清单披露；目标仓只执行仓内框架副本工具、未注册固定树告警、子进程使用最小干净环境）；nextSteps 自检改为仓内 doctor；测试扩充至 401 例。
- `docs/protocol.md`、`docs/cockpit-design.md` 与 README 补充对齐 `--agent` 真实解析优先级（显式执行者 `--agent` 优先于树内身份文件，非冲突报错）与 `--state-dir` 默认等价关系；Runbook 的布防与上岗命令统一不传 `--agent`，靠正确 cwd + 身份文件解析（主脑仅 `--mode report`）。

## [0.3.1] - 2026-12-26

### 变更（行为）

- 读者按交接标记的 `state` 决策（设计稿 §3.1）：优先级 `stop` 文件 > 锁 running > **锁损坏（`WATCH_LOCK_CORRUPT` fail-closed）** > 标记 `state` > 冷启动迹象。`handing-over`（v2，**不看新鲜度**）与「旧格式且 `at` 新鲜」进入等待并固定到 `deadline = min(at + 5000, now + 5000)`（入口判定一次；等待循环只在锁出现、标记变 `failed`、标记被删 / 损坏 / `at` 变化时动作）；`failed` 立即接管；锁 stale + 标记 `none` / `corrupt` 发 `WATCH_WORKER_VANISHED`（+ `WATCH_HANDOVER_CORRUPT`）并接管；旧格式过期 / `corrupt` / 无标记走现有迹象逻辑（`corrupt` 发告警，旧格式过期静默）。
- 到期行为：v2 标记写 `failed`（`at` **沿用原值**、`failedAt` 记判定时刻、写前查锁不 running 且前态仍为 `handing-over` / 旧格式；前态不符即放弃写入但**仍告警并接管**）+ `WATCH_HANDOVER_TIMEOUT` → 接管；旧格式**静默接管**（不写 `failed`、不告警）。
- `wait` 运行期顺延（§3.2）：已见过 worker 后锁缺席时，v2 `handing-over` / 新鲜旧格式把既有 2 秒判死顺延到入口 `deadline`；到期按分支处理后仍以非零 `WATCH_WORKER_DEAD` 退出（不拉起候选、不改唤醒语义）；标记被删 / 变 `failed` / 变 `corrupt` / `at` 变化则顺延失效回 2 秒判据（不重新计时）；同一枚旧格式自然越过新鲜期**不算失效**。
- `ensure` 撤销 stop 请求改为**先删标记、再删 stop 文件**（stop 仍在时并发读者走优先级 1，不会误接管）。
- 四个警告码启用（一律 stderr、进程内按 `(code, detail)` 去重）：`WATCH_HANDOVER_TIMEOUT` / `WATCH_HANDOVER_CORRUPT` / `WATCH_HANDOVER_WRITE_FAILED`（**含 worker 写 `handing-over` 失败**）/ `WATCH_WORKER_VANISHED`；`ensure` / `wait` / worker 的 stdout 保持纯 JSON。
- 7 分支轮询条件只看状态文件（v0.2.6 还会因「锁记录存在」轮询约 1s），因此「legacy 过期 / 无标记 + stale 锁 + 无状态文件」由约 1s 轮询变为立即接管（无告警、不写标记）。
- 旧的「迹象推断 + 固定轮询」实现（`waitForSuccessor`）与旧读函数（`readHandoverMarker`）移除；决策收敛到两个纯函数 `decideHandoverStart` / `decideWaitRuntime`（可用假时钟单测）。

### 兼容

- v0.2.x 写者的 `{pid, at}` 归一化为「旧格式」：新鲜期行为与 v0.2.6 一致（等满 5 秒），到期静默接管——混跑期超时口径与旧读者相同，不出现双链。
- `status` 字段与驾驶舱展示不变（v0.3.0 已提供）；`snapshotSchemaVersion` 仍为 1；升级 / 回滚都不改变锁语义与投递语义。

### 测试

- watcher 审查回归 60 → 77 例：两个纯函数矩阵（§3.1 优先级 + §4 组合；§3.2 顺延 / 保持 / 失效 / 超时 / 2s / 5s）、`writeHandoverFailed`（写前查锁与前态、沿用原 `at`、故障注入写失败只告警不抛）、CLI 4a 到期写 `failed` + 警告 + 接管、4b 静默接管、5 `failed` 立即接管、6 stale 两条警告、7a 静默 / 7b corrupt 告警、`wait` 运行期顺延（v2 / legacy）与失效、阶段 2 边界守卫（决策路径消费 `state`、四个警告码就位、撤销 stop 顺序、旧实现已移除）。

## [0.3.0] - 2026-12-26

### 新增

- 新增 `docs/watch-handover-design.md`：换代交接状态机实现契约（handover state）。把「换代进行中 / 换代失败」从锁 + 标记 + 状态文件的迹象推断升级为标记里的显式状态（复用现有 `<mode>-<agent>.handover`，只加 `v` / `state` / `reason` / `failedAt`），锁语义与投递语义不变。经四轮独立审查收敛（v1 的独立 `.phase` 四态文件 + `generation` 假 CAS 被判定过度设计并废弃；v2–v5 逐轮收敛契约精度）。分三阶段落地：0.3.0 只增字段不改决策、0.3.1 读者按状态决策（含 `wait` 运行期顺延）、阶段 3 默认不做。
- 交接标记写 **v2 格式**（`{v:2, state:'handing-over', at, pid, reason:null, failedAt:null}`，tmp + rename 原子替换，`rename` 对 `EPERM` / `EBUSY` / `EACCES` 短退避重试）；v0.2.x 写者的 `{pid, at}` 被新读者归一化为「旧格式」（**忽略其 `state` / `reason` / `failedAt`，只保留 `pid`**）。
- `status` 新增两个**只读**字段：`handover`（`{state, at, ageMs, reason, failedAt, legacy}`，无标记或损坏时为 `null`）与 `handoverCorrupt`；读取对半写做短重试（旧写者用非原子 `writeFile`）、读取错误（如标记路径被建成目录）按损坏处理且**不崩溃**，**不写 stderr**。
- 驾驶舱投影 `handover` / `handoverCorrupt`，`watcher_changed` 事件纳入 `handover.state` 变化，状态条显示「换代中 / 换代超时未落锁 / 上次换代失败」（只展示不判红；展示优先级 `stop` 文件 > 锁 running > `handover`，即未运行且无 stop 请求时才展示）。只增可选字段，`snapshotSchemaVersion` 不升版。

### 边界

- **阶段 1 只写不读**：`ensure` / `wait` / worker 的决策仍只读 `at`（新旧格式行为一致），`state` 仅供 `status` 与驾驶舱展示；写失败 best-effort 且静默，不阻断换代。阶段 2（读者按 `state` 决策、`wait` 运行期顺延、四个警告码）见 `docs/watch-handover-design.md`，尚未实现。
- 新归一化读函数**仅 `status` 分支调用**（有源码守卫固化：逐区间断言 `waitForSuccessor` / `wait` / `stop` / `ensure` / worker 都不调用它，旧读函数体未被改动，写方只有「定义 + worker 换代」两处，且 `mailbox-watch.mjs` 内无阶段 2 的警告码与决策纯函数痕迹）；决策路径继续使用旧 `readHandoverMarker`。

### 文档与测试

- 协议 §5 补标记 v2 格式、`status` 新字段与阶段 1 边界；`docs/cockpit-design.md` 同步 status 字段表、`watcher_changed` 触发字段、本地运行态不判红与 schema 版本结论。
- watcher 审查回归 51 → 60 例：写方 v2 字段与原子性（含 `.tmp` + `renameWithRetry` 源码守卫）、写失败 best-effort、读侧归一化矩阵（none / legacy / handing-over / failed / corrupt / 可选字段容忍 / `at` 边界 / 库级读取错误）、半写重试、`status` 输出映射（含 `failed` 与目录读取错误，且不写 stderr）、阶段 1 验收（`pending` 不受影响、运行中原样输出、`stop` 后无残留标记）、函数边界守卫、v2 标记下决策不变（仍等满 `at` 新鲜期、不写 `failed`、不发警告）。

## [0.2.6] - 2026-12-25

### 修复

- 换代宽限**两套窗口改为同源**：`waitForSuccessor` 原先「标记新鲜判定 5s、轮询上限固定 3s」，继任者启动落在 3–5s 之间时 `ensure` 会在标记仍新鲜时另起第二条链。现改为标记在场且新鲜时**等满标记剩余新鲜期**（继任者落锁即清标记，等待随即结束），过期即视为换代失败、不再等满宽限（按锁/状态迹象最多再轮询约 1 秒）；`HANDOVER_FRESH_MS` 成为唯一常量，截止时间按「从现在起最多一个新鲜期」封顶（标记时间戳允许最多超前 2s，否则等待会被拉到约 7 秒）。
- worker 退出前若有 pull 在跑，**最多等 2 秒**决定是否取消它（原 250ms 竞态会让收信失败观测不到），等待发生在写交接标记之前，不拉长无锁窗口；若取消落在 fetch 合并阶段（`cancel` 只置标志不 abort），仍等当前 merge 结束才退出，不半途丢下工作区。等待用的定时器在 race 返回后立即清掉——否则事件循环会被它拖满 2 秒，worker 退出后滞留。
- 主脑（report 模式）在**正常退出、`stop` 与信号退出**时都会在 stderr 打印 `pull_summary=attempts:N failures:M`；`failures` 按结果判定（`failed` / `diverged` / `dirty-worktree` / reject 计入，`cancelled` 不计），且已在结果分支计过数时不再因格式化异常重复计数。

### 测试

- 交接契约改为**确定性用例**：新增「标记新鲜时 ensure 等满新鲜期才拉起候选」（4s 时仍在等待、实测 ≥4.8s）、「标记已过期时不阻塞接管」（不断言耗时——候选 worker 冷启动在高负载下可达数秒，时长上界会把负载抖动误判成回归）、「宽限等待中途继任者落锁时 ensure 不另起候选」（手写 pid 存活的合法锁记录，断言 `spawned=false`：只要另起候选，无论谁抢到锁 `spawned` 都会是 true）、「wait 在标记新鲜时同样等满宽限窗口才拉起 worker」（以 presence 落盘为观测点）、「换代写入顺序守卫」（先写标记、再拉继任者、最后释放锁）；原「12 轮真实换代不得另起候选」改为端到端不变量（每轮 ensure 成功返回、同一条未 ack 的 pending 只有一个 id、序号单调不减；每轮只调一次 ensure，取其 `pendingNotificationId` / `sequence`，避免子进程数量放大耗时）——「不得另起候选」依赖继任者启动快于宽限窗口，属相位/负载敏感，契约已由确定性用例守住。watcher 审查回归 46 → 51 例；spawn 子进程的 presence 用例超时 25s → 40s 留出负载余量。
- smoke 新增 `EXPECTED_CHECKS` 自检（实际检查数漂移即非零退出）与 `formatSyncResult` 纯函数守卫（失败/分叉/更新/最新/取消各自的输出形态——tolerant 检查改断 `pull_summary` 后，`pull_warning` / `pull_sync` 的输出形态不再被覆盖），发布一致性测试机检 `README` 的 smoke 数字等于该常量——原先 smoke 计数只能靠人工对表。smoke 250 → 251 例。

### 文档

- 协议补：换代宽限两套窗口必须同源、截止时间封顶、标记过期即换代失败（不再等满宽限）；worker 退出前的 pull 有界等待（取消落在合并阶段仍等 merge 结束）、`pull_summary` 的打印时机与 `failures` 口径。

## [0.2.5] - 2026-12-25

### 修复

- `status` 的 presence 读取改为**严格文件名匹配**（`<mode>-<agent>.wait-presence.<pid>.json`，且文件名 pid 与内容 `pid`、`<mode>-<agent>` 前缀与内容必须一致）：v0.2.4 的宽松子串匹配会把 v0.2.3 遗留的单文件 `<mode>-<agent>.wait-presence.json` 一并读入并永久滞留，让「空列表 = 没在跑」的语义失效；半写/损坏/改名文件一律跳过。
- `wait` 启动时顺手清理陈旧标记（观测旁路，失败不影响 `wait`）：本 stateDir 内 **pid 已死**的 per-pid 文件，以及同身份 legacy 单文件（pid 已死或内容不可解析时删除，pid 仍活即旧版本 `wait` 还在跑时保留）。`status` 保持纯只读，不做清理。
- presence 的 `alive` 增加时钟异常防护：`updatedAt` 超前当前时间 2s 以上不再据此判活（时钟回拨 + pid 复用会让 `alive` 长期误真）。
- `ensure` 成功返回的 `sequence` / `pendingNotificationId` 改为**输出前重读一次状态**后给出（重读失败退回开头快照，不让观测读把已布好防的 `ensure` 拖成失败）：交接窗口与找锁轮询期间 worker 可能已投递新批次或消费 ack，开头快照会过时。新增 `pendingSequence`（该批次序号，无 pending 时为 `null`），有 pending 时 `next` 直接写出 `wait --after-sequence <具体数值>`，不再只给占位符。
- `ensure` 提示尾部从「以最新序号重挂」改为「以你刚 ack 的那一批的序号重挂」——按「最新序号」重挂会在 ack 后、重挂前又来新 pending 时跳过它。

### 文档与模板

- 协议补 presence 的严格匹配、清理时机、`alive` 判定细则（pid 不存活立即 `false`；心跳超 15s 判 stale；时钟超前记 `false`）与「数组含本 stateDir 全部身份，调用方须按 `mode` + `agent` 过滤」；`ensure` 字段语义改为「输出前重读」，并把「同身份多实例收敛」里的 `<最新 sequence>` 改为「本次已 ack 或最近已处理的序号」。
- `templates/AGENTS.teamwork.md` 与 `init` 生成段的布防措辞统一为「监控布防（闭环）= 常驻 worker（`ensure`）+ 当前会话受跟踪后台任务 `wait`」（原先一处写「布防闭环 =」、一处写「布防 =」，集成测试各固化一种）。
- 驾驶舱设计文档的 watcher `status` 行去掉会漂移的行号引用，`pending` 字段清单补 `sequence / currentAssignments / attempts`。

### 兼容性

- presence 读取收紧后，v0.2.3 遗留的 `<mode>-<agent>.wait-presence.json` 不再出现在 `status.waitPresences`；外部工具若直接读该旧路径，需改读新文件名或改用 `status`。
- `ensure` 的 `next` 文案：有 pending 时从占位符 `<该批次序号>` 改为具体数值；无 pending 时仍是占位符 `<你最后已处理的序号>`（该场景本就不允许自动提取游标）。
- `ensure` / `status` 只增字段（`ensure` 新增 `pendingSequence`），未删改既有字段。

### 测试

- watcher 审查回归 43 → 46 例：新增 `ensureNextHint` 纯函数用例（pending 给具体序号、无 pending 不得把最大序号当游标、不得再引导「以最新序号重挂」）与 `ensureReport` 单元用例（输出前重读取新值、pending 缺序号退回占位符、状态损坏退回开头快照不抛错、`delivered` 回退不低于已投递事件）、新增「wait 启动清理已死 pid / legacy 单文件」用例；presence 用例改为覆盖严格匹配（损坏、pid 不一致、前缀不自洽、缺 mode/agent、legacy 单文件、stale、时钟超前、pid 已死）并用条目总数断言防假通过；pending 用例改为断言 `pendingSequence` 与 `next` 中的具体数值；「不动其它 pid 的标记」改用真实存活 pid（旧用例的已死 pid 会被启动清理删掉）。
- 源码级守卫从「三处各写一份 `next`」改为「三个分支都走同一个 `ensureReport`」。
- 提示尾部措辞从「不是当前最大序号」改为「不要按当前最大序号去猜」（常见情形下刚 ack 的那一批本就是最大序号，原措辞易被读成事实断言）。

## [0.2.4] - 2026-12-25

### 修复

- `init` 生成的 `AGENTS.md`「监控布防」同步为闭环定义（v0.2.3 只改了 `templates/AGENTS.teamwork.md`，实际接入走 `init` 生成段，新项目拿不到新措辞）；`init` 的下一步提示同步改为「ensure 只拉起常驻 worker，还需在会话里挂受跟踪 wait 才算布防完成」。
- `ensure` 的 `next` 改为条件化并新增 `pendingNotificationId`：有未确认批次时，`next` 要求先处理并 `ack --notification <id>`、再以**该批次序号**重挂 `wait`（v0.2.3 直接建议 `wait --after-sequence <当前最大序号>`，会跳过这条 pending，导致恢复旧 pending 或 ensure 期间被抢先投递时漏接）；无 pending 时才提示用「你最后已处理的序号」。`sequence` 语义在协议里明确为**当前最大序号，不等于已处理序号**。
- `wait` presence 改为按 pid 分文件（`<mode>-<agent>.wait-presence.<pid>.json`）：同身份挂两条 `wait` 时互不覆盖，退出只清自己那一份（v0.2.3 会互相覆盖、且任一条退出都会删掉别人的标记，与「空列表说明没在跑」的语义冲突）；写失败时顺手清临时文件。

### 文档

- 协议补 `waitPresences` 的完整字段、按 pid 分文件与「全 stateDir 视图」说明，并把 `alive=false`/空列表的表述从「一定」改为「正常情况下」（时钟回拨、pid 复用、休眠与并发读写可能造成短暂误判）；README 与驾驶舱设计文档的 `status` 字段清单同步。

## [0.2.3] - 2026-12-25

### 新增

- `ensure` 成功返回（`started` / `already_running` / `delivered`）补当前 `sequence` 与 `next` 防呆提示：`ensure` 只保证常驻 worker 在跑、**不会唤醒会话**，`next` 明确要求确认会话内有受跟踪的 `wait --after-sequence <sequence>`、每次 ack 后以最新序号重挂、交报告结束回合前确认其仍在运行（来自外部项目 SGXMB 的布防假在线复盘反馈 F1）。
- `wait` 落旁路观测标记 `<mode>-<agent>.wait-presence.json`（`pid / agent / mode / startedAt / afterSequence / updatedAt`，5s 心跳，退出时尽力清除），`status` 新增 `waitPresences` 数组（`pid / afterSequence / ageMs / alive`）。**只反映本机存在该进程，无法证明它挂在哪个宿主会话下**；`alive=false` 或空列表则一定说明没在跑或已退出未重挂。presence 不参与锁仲裁，进程被杀留下的陈旧文件按 15s 心跳超时判 stale，半写/损坏按瞬时读失败容错（反馈 F3）。

### 文档与模板

- `AGENTS` 模板「监控布防」首条改为闭环定义：**布防 = 常驻 worker（`ensure`）+ 当前会话受跟踪 `wait`，两者缺一不可，仅 `ensure` 不算布防完成**；新增「结束回合 / 交报告前必检」条目（反馈 F2）。
- 协议补 `status.waitPresences` 与 `ensure` 的 `sequence` / `next` 语义说明。

## [0.2.2] - 2026-12-22

### 新增

- 同链非合同协调通知 `notice`：原任务完整主名追加 `-notice` / `-noticeN`，与原任务同处 `task/`，仅主脑发给执行者；独立快照与 `notice_added` / `notice_expired` 事件携带关联版本、正文摘录和 SHA-256，不进入任务版本比较或 `currentAssignments`。通知在任务链终态失效，reopen 不恢复旧通知；合法通知不阻断换基，孤立、复用、乱序、双挂与改写显式异常。ack 后由快照防重投，收尾先归档 task/report，再按序号升序归档 notices。
- `ack` 幂等：已确认 id 返回 `already_acknowledged`，被后继批次取代返回 `superseded` / `supersededBy` 且不确认后继；确认与取代历史各有界保留最近 100 条，未知或伪造 id 仍 fail-closed。

### 文档与模板

- 任务书/报告模板明确 EV 内审校定稿、同文件系统一次 `os.replace` 投递、临时文件不得放在信箱目录、落盘禁止覆盖润色；新增 `notice-template.md`。
- 协议与 AGENTS 明确 `task_appended` 是追加新任务链、长生产数据写窗口与 `gate-lock` 分层及数据窗口标志参考做法；换基提示和文档统一推荐“上一链归档 → worktree-sync → 发布下一任务书”。

## [0.2.1] - 2026-12-22

### 修复

- 任务链状态按「是否涉及活跃条目」分级：只有涉及活跃条目的不一致才判异常（阻断换基与门禁）；纯归档来源的历史不一致（归档缺号、归档内同版本重复、归档配对与角色问题、归档孤儿报告）降级为 `archiveNotes`，以 `CHAIN_ARCHIVE_INCONSISTENT` 审计提示透出，归档区无法解析的文件以 `CHAIN_ARCHIVE_UNPARSED_FILE` 透出。修复 v0.1 归档在 v0.2 解析器下永久异常、阻断 `worktree-sync` 换基与 `check-roadmap` 门禁的问题；旧链续做（归档 R1 + 活跃 R2）不再被历史卡住，活跃侧缺号与活跃/归档双挂仍然 fail-closed。归档审计提示不计入 `--strict`。
- outbox 只保留可投递的通知：pending 存在时只保留当前 pending，pending 为空时只保留无需 ack 的通知；取代旧 pending、`ack`、worker 消费 ack 与每次扫描都会清理被取代/已 ack/升级遗留的旧 `notificationId` 文件，序号最大的一个文件保留作序号兜底（状态文件被删后序号仍从 outbox 接续；状态与 outbox 同时清空即重置为 1，持旧游标的 `wait` 显式报 `WATCH_AFTER_SEQUENCE_AHEAD`，不静默跳过新通知）。`wait` 只交付当前 pending（且其 ack 尚未写出）、跳过陈旧文件、输出前复核一次，ack 损坏或不匹配时显式报 `WATCH_ACK_CORRUPT` / `WATCH_ACK_MISMATCH`（`ack` 遇到已存在的 ack 文件同样校验内容）；worker 换代先写交接标记、再拉起继任者、最后释放锁；`ensure`/`wait` 见新鲜标记时最长等约 3 秒（否则约 1 秒）继任者落锁，`ensure` 输出补 `spawned`，落锁者不是自己拉起的进程时如实报 `already_running`（交接空窗约 0.2–1 秒，锁仲裁保证不会永久双持）；锁文件半写按瞬态重试；`status` 顶层补 `sequence`。

### 文档

- 协议 §4/§5/§8 与 AGENTS、报告模板补充运维要点：报告一次性完整写入（避免 `mutated_without_version_bump`）、`wait` 必须为宿主会话的受跟踪后台任务、参数契约（执行者显式 `--agent`，主脑不得传 `--agent`；`--state-dir` 指向 `<主仓>/<config.stateDir>/mailbox-watch`）、`wait` 错误写 stderr 且 stop 以 exit 0 返回 stopped、同身份多实例收敛步骤、`WATCH_ACK_MISMATCH` 与 `*_archived` 终态通知的处置；路线工具契约表补两个归档审计码。
- README 品牌化重写：新增 `assets/logo.svg`、`assets/hero.svg`、`assets/architecture.svg`（自带深色底板，亮/暗主题通用），首屏、特性、原理、快速开始与验证各节重排。
- `init` 复制清单新增 `assets`：装入目标仓的框架副本 README 图片不再断链（源目录缺失时跳过，向后兼容）。

## [0.2.0] - 2026-12-22

### 版本化信箱与可靠 watcher

- 任务/报告支持 R 返工轮、v 内容修订与 cancel 撤回；chain-status 支持版本落后、取消竞争和取消回执。
- watcher 以已通知快照替代永久 seen，综合返回新增、追加、更新、取消、归档与当前任务总表。
- 新增批次 ack/pending、自动继任、幂等 ensure/status/stop；持久通知 outbox 与 wait 后台唤醒保证继任后的通知可见；收信改为异步可取消。
- 支持同基线兼容任务组成执行批次，其他任务进入 TODO；报告仍按任务链独立验收。
- 修复 init 复制 `.git`、路线模板待澄清、Windows worktree 冲突、自定义 stateDir 忽略、身份 gitignore 自愈及缺失信箱换基假绿。
- 配置拒绝未知字段与路径逃逸；依赖钩子增加超时和输出上限，首次 switch 纳入回滚保护。

## [0.1.0] - 2026-12-01

### 首个开源版本

多 Agent 协作框架：**主脑-执行者角色制 + 文件信箱派单 + 固定工作树换基 +
门禁互斥锁 + 任务链状态推导**。零依赖（Node ≥ 18 内置模块 + git），
248 例端到端冒烟全绿（临时仓真跑 + 故障注入）。

#### 机制

- 花名名册配置（唯一身份事实源）+ 主脑机器绑定 + 本机身份文件（fail-closed）
- 文件信箱派单：`mailbox-watch` 单实例监控 + at-least-once 投递，宁重投不丢唤醒
- 固定工作树换基：`worktree-sync` 安全阻塞（活跃任务/脏树/未合入/缺失或与主树同名一律拒绝）
- 门禁互斥锁：`gate-lock` token + 活性通道握手，Windows/Linux/macOS 统一（含 macOS 嵌套重入）
- 任务链状态推导：`chain-status` 信箱即状态，异常显式红，无第二事实源
- 联邦多机结对：机器域信箱 + 跨机委派单 + Git PR；轻量自动收信（`transport.mode='fetch'`）
- 路线治理可选模块：三层模型（大事项/里程碑/事项）+ 任务坐标三行 + 双轴事项态 +
  open_questions 闸 + `check-roadmap` 机检（可挂门禁）+ `roadmap-status` 只读查询；
  设计文档默认外置（`roadmap.designDir`，默认 `../design`）
- `init` 开箱即用：名册/信箱骨架/框架随仓分发/AGENTS 注入/设计目录惰性模板

[0.8.0]: https://github.com/Zehee/agentTeamWork/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/Zehee/agentTeamWork/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/Zehee/agentTeamWork/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/Zehee/agentTeamWork/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Zehee/agentTeamWork/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/Zehee/agentTeamWork/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Zehee/agentTeamWork/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/Zehee/agentTeamWork/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Zehee/agentTeamWork/compare/v0.2.6...v0.3.0
[0.2.6]: https://github.com/Zehee/agentTeamWork/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/Zehee/agentTeamWork/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/Zehee/agentTeamWork/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/Zehee/agentTeamWork/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/Zehee/agentTeamWork/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Zehee/agentTeamWork/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Zehee/agentTeamWork/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Zehee/agentTeamWork/releases/tag/v0.1.0
