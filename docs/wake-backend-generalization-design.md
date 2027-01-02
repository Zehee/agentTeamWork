# 泛化主动推送后端与主脑探测选层设计（v0.7.1）

> 版本：`0.7.1`（`FRAMEWORK_VERSION` 由 `'0.7.0'` 升至 `'0.7.1'`）。
> 文档状态：**定稿（v1.3.1 评审闭合版）**——三位独立评审（A/B/C，`agent-22`/`agent-23`/`agent-24`）经多轮 `resume` 复审均已明确给出「未闭合项：0 个」。第一、二轮索引见 §12/§13；第三轮复审剩余问题处理落点见 §14（前序章节索引中若与 v1.3 细节冲突，一律以正文与 §14 为准）。
> 前置事实：v0.7.0 已正式发版（tag `v0.7.0` @ commit `4d7c87fc0a6e85eb201fd3e468a3a2294d6fe1b4`，GitHub Release 已建，`test.yml` run `53166996141` 六矩阵含 `macos-15-intel` Node 18/24 全 `success`）。
> 用户拍板顺序：先把 v0.7.0 收敛发版 → **另起独立文档做 v0.7.1 泛化设计收敛并派审** → 实现优化、代码评审闭合、四套件与 GitHub 六矩阵（含 macOS Node 18/24）CI 全绿后发版 `v0.7.1`。
> 与既有文档关系：不修改 `docs/anti-accumulation-design.md` 与 `docs/wake-channels-design.md` 的历史定稿正文；本文件是 v0.7.1 的唯一设计事实源，落地后现行运行契约同步登记到 `docs/protocol.md` 并在 `docs/wake-channels-design.md` 以「顶部演进注记 + 文末 v0.7.1 注记节」方式标注。
>
> **v0.8.0 演进注记**：自 v0.8.0 起按 `docs/coordinator-push-design.md` 修订 §2「不放开主脑 push」的历史非目标——主脑 `coordinator`（`report` 域）在名册显式声明已注册 push 驱动时可配置 push 唤醒（缺省仍 `session-wait`）；`bind-wake`/`probe-wake` 在 v0.8.0 仍仅服务本机 `executor`（主脑换层按 `docs/protocol.md` §5 主脑换层 SOP）。下文历史正文保留不动，现行契约以 `docs/protocol.md` 与 `docs/coordinator-push-design.md` 为准。

---

## 1. 目标、根因与用户拍板边界

v0.6.0 引入了 `wake.kind: 'codex-queue'`（category `push`）与 `push`/`session-wait`/`manual-pending` 三层布防，但主动推送通道在多处写死 Codex：

1. **驱动层未泛化**：`WAKE_KIND_META`（`scripts/lib/teamwork-config.mjs:110-115`）已有 `backend` 字段但无代码消费；`validateWake`（`:151`）对非 `codex-queue` 只允许 `kind` 单字段，`WAKE_KEYS`（`:117`）无 `argvTemplate`。
2. **执行层硬编码**：`scripts/lib/wake.mjs` 的 `performPrecheck`（`:1181-1196`，单对象参数 `{ wake, env, homeDir, platform, arch, fsImpl }`）只跑 Codex 二进制与线程预检；argv 写死 `['queue','--thread',threadId,'--message',pointerText,...extraArgs]`（`:1558` 自动、`:2043` 手动）；`WAKE_NOT_CONFIGURED` 文案（`wake.mjs:1765`、`mailbox-watch.mjs:2587`）写死 `wake.kind=codex-queue`。
3. **观测层硬编码**：`scripts/doctor.mjs:821` 对任意 push 返回 `kind: 'codex-queue'`；二进制/线程缓存与预检（`:738-768,801-805`）只认 Codex；`doctor.mjs:955` `WATCH_UNEXPECTED_WAIT` 文案写死 `wake 模式 codex-queue`。
4. **主脑无「选层探测」与「显式安全换层」闭环**：名册 `wake.kind` 是唯一事实源，`init` 的 `ANSWER_KEYS`（`:1639-1643`）刻意不含 `wake`。换层除了手改 JSON 外还有两个必须封死的运行期竞态：
   - **worker 进程内缓存 `config`**：worker 的 `main` 只在启动 `resolveContext`（`mailbox-watch.mjs:1794,2258`）读一次 `teamwork.config.json`，整个 `while(true)` 循环用该闭包（`:2760-2790` 的 `wake`/`threadId`/`binaryPath`/`extraArgs` 均取自这份旧 `config`）。下一次事件投递后默认 `autoRearm` 换代（`spawnWatcher`，`docs/protocol.md:419-420`）会重读配置，但在换代之前旧 worker 进程一直用旧 `wake` 推送。AGENTS 若已改成 `session-wait` 而旧 worker 仍推 push，就会双通道并发。
   - **锁与在途窗口**：`push.lock`（`wake/<mode>-<agent>.push.lock`，按身份独立）只覆盖 `wake.mjs:1391-1480` / `:1821-1978` 的账本临界区，**锁内先写 `inflight` 记录再释放锁、锁外才 spawn**（`:1470` 写 inflight、`:1480` 释放锁、`:1563` spawn；手动 `:1969` 写 inflight、`:1978` 释放、`:2048` spawn）。所以拿到 `push.lock` 只证明「此刻无别人在写账本临界区」，**不能**证明「无已 spawn 在途 push」（靠 `inflight` 记录覆盖），也不能证明「持旧配置的进程不会在释放锁后取锁推送」。

**用户拍板不可推翻的边界**：
- **驱动白名单注册表**：保持 `category: 'push'` 复用全部 push 护栏（`waitExpected:false`、`WATCH_WAIT_NOT_EXPECTED`、`push.lock`、账本去重、限流、压制接棒、`status.wake` 结构）；`kind: 'codex-queue'` 向后兼容不变。驱动接口含 `validateConfig` / `resolveEndpoint` / **`precheckTarget`** / `buildArgv` / `forbiddenExtraArgRe` / `probeCapabilities`（外加辅助 `endpointUniquenessKey`）；**只内置白名单驱动，不加载用户任意 JS**；argv 始终 `shell: false`；`extraArgs` 黑名单按 driver 定。
- **只读 advisory 探测**：探测命令默认**不发试推、不改名册、不写任何文件或目录**。试推只由真实派单投递后的 `runWakeHook` 或显式人工 `wake` 子命令触发。`doctor` 保持严格只读（R2）。
- **端点必须成员自报**：`bind-wake` 接收显式 `--thread-id`，框架校验存在性/格式、二进制可用与唯一性后原子写名册；**严禁按 mtime 挑最新会话、严禁扫目录猜最新 rollout、不硬编码未经验证的环境变量自动取 ID**（全仓无 `CODEX_THREAD_ID` 约定；guardian 子线程污染 mtime 有反馈实证）。
- **主脑显式选层、运行期不静默升降层**：名册显式配置是唯一事实源；push 失败**不自动降级挂 `wait`**。换层前无在途新鲜 `inflight` push；切入 `waitExpected:false`（push/manual）前无存活会话 `wait` 进程；涉及 push 的切换若 worker 正在运行，必须先停旧 worker 再写名册（通过强制 `--restart` 或要求预先 stop 后重跑），杜绝「AGENTS/名册已切、旧 worker 仍按旧配置 push」。CU 仅用户单独授权的人工兜底，不做默认探测手段。

---

## 2. 非目标（v0.7.1 明确不做）

- 不做 `codex app-server` JSON-RPC、`remote-control`、Stop hook、HTTP/webhook 推送后端；不用模型语义猜客户端通道。
- 不放开主脑 push（push 仍仅 `task` 模式 `executor`）；coordinator `report` 仍只 `session-wait`（默认）或 `manual-pending`；`subagent` 仍禁配 `wake`。
- **`bind-wake` 支持 flat 名册与联邦（`machines`）名册下本机机器域的写名册**：只改本机机器段（`raw.machines[localIdx].agents[idx].wake`，其它机器段的原始 JSON 结构逐字段不动）或 flat 的 `raw.agents[idx].wake`；要求目标 executor 属本机机器域、配置文件位于 `mainRoot` 内。本机 host 未在联邦 `machines` 登记时不允许写（报 `WATCH_BAD_ARGS` 并提示在目标机本地操作）。**`probe-wake` 同样支持 flat 与联邦本机机器域**（跳过其他机器域成员，本机域内远端 executor 计入 `skipped`）。
- 不替成员强杀宿主会话内 `wait` 进程（通过 presence 的 `pidAlive` 检测发现存活进程即 fail-closed 阻断并给解除指引，由成员自行结束或 `stop` 信号使其退出）。
- 不做 worker 运行中热重载配置文件；改 `wake` 配置生效靠「旧 worker 先退出 + 新 worker 启动（或下次 `autoRearm` 换代）+ `runWakeHook` 写前配置一致性兜底检查」。
- 不解析 `command-argv` 符号链接真实目标（唯一性用 `path.resolve` 词法归一；APFS 默认大小写不敏感卷的大小写别名差异在协议注明为已知词法比较边界，由主脑避免别名混写）。
- 不与并发的外部 `init` 写盘或手工编辑器保存名册互斥（`init` 不持 `config-bind.lock`）：协议注明「`bind-wake` 不要与 `init` 或手工保存名册并发执行」；实现另在 config rename 前做原始文本内容一致性比较（锁内读到的原文与 rename 前磁盘原文不同则放弃写盘报 `WAKE_BIND_WRITE_FAILED`，降低外部并发写被覆盖风险）。
- 不把 `command-argv` 或示例 `wake` 写进 `config/teamwork.config.example.json`；`status`/`status.wake`/`pending` 默认 JSON 结构不增删键（`status.wake` 既有 `deepEqual` 锁定 `{ kind, waitExpected }`）。

---

## 3. 总体架构与模块边界（零循环依赖）

### 3.1 新增纯模块 `scripts/lib/wake-drivers.mjs`

- **依赖约束**：只允许 import `node:path`（用于 `endpointUniquenessKey` 路径词法归一），**禁止 import 任何项目内文件、禁止 fs 访问、禁止写副作用**。所有项目内模块对它的依赖都是单向：
  - `teamwork-config.mjs` → `wake-drivers.mjs`；
  - `wake.mjs` → `wake-drivers.mjs`、`teamwork-config.mjs`（既有 `loadTeamworkConfig` 如无则补 import，无环：config 不 import `wake.mjs`）；
  - `doctor.mjs` → `wake.mjs` / `teamwork-config.mjs` / `wake-drivers.mjs`（`doctor.mjs:30` 已静态 import `init.mjs`，`init.mjs` 尾部 `isMainModule` 守卫证明 import 无副作用）；
  - `mailbox-watch.mjs` → `wake.mjs` / `wake-drivers.mjs` / `teamwork-config.mjs` / `init.mjs`（补 import `cleanSubprocessEnv` 与新增的 AGENTS 纯函数；`init.mjs` 不 import `mailbox-watch.mjs`，无环）。
- **职责分工**：
  - `wake-drivers.mjs`：内置白名单驱动表、驱动元数据与 `WAKE_KIND_ORDER`、驱动纯 `validateConfig`（其中 **`codex-queue` 的 `binaryPath`/`extraArgs`/`timeoutMs`/`minIntervalMs` 校验代码块从 `teamwork-config.mjs:167-210` 逐行原样搬入不改一个字符**——保证 `extraArgs:null`/`binaryPath:null` 按原 `!== undefined && !== null` 分支作缺省省略（与 v0.7.0 源码逐字一致）、`extraArgs:['foo']` 原样合法、所有错误消息与 v0.7.0 逐字相同；`command-argv` 使用自身的 `validateCommandArgvTemplate` 与 `validateCommandExtraArgs` 纯函数）、`resolveEndpoint`、`buildArgv`、`forbiddenExtraArgRe`、`endpointUniquenessKey`、纯静态能力描述 `probeCapabilities`、驱动纯编排 `precheckTarget(wake, options, runtime)`、纯函数 `evaluateLayerSwitchBlockers`。
  - `wake.mjs`：保留 Codex 二进制五源解析 `resolveCodexBinary` 与线程预检 `precheckCodexThread`（签名均为单对象参数），新增 `resolveExplicitBinary`、`listWakeRecordsReadOnly`、通用命名锁/配置锁、薄封装 `precheckDriverTarget`、活能力探测 `probeDriverCapabilities`、worker 自动 push 的「锁内磁盘配置一致性检查」，并把两处 spawn argv 与预检改为驱动分派。
  - `mailbox-watch.mjs`：新增 CLI 子命令 `probe-wake` 与 `bind-wake`（在 `resolveContext` 前分派），实现只读观测、互锁与原子写。
  - `doctor.mjs`：push 摘要与预检缓存按驱动策略分派、`RUNTIME_REQUIRED` 登记新模块、`WATCH_UNEXPECTED_WAIT` 文案按 `kind` 插值。
  - `init.mjs`：导出纯 AGENTS 核心段生成/渲染辅助函数供 `bind-wake` 复用（不改动 `init` 自身的输出语义）。

### 3.2 分发、安装态与 legacyResidue（已核实）

- `init.mjs:275` `FRAMEWORK_COPY_SOURCES` 含目录 `'scripts/lib'`，`copyRecursive`/`collectFrameworkCopyTree` 按目录遍历复制与计算 `commitPaths`，故新文件 `scripts/lib/wake-drivers.mjs` **自动**随 `init` 复制进下游 `scripts/agentTeamWork/scripts/lib/`，无需改复制清单。
- 必须把 `'scripts/lib/wake-drivers.mjs'` 加入 `doctor.mjs:54-81` 的 `RUNTIME_REQUIRED`，使安装态缺失时报 `RUNTIME_FILES_MISSING`；`checked` 由 `.length` 自动计算，测试无 `checked` 数字断言。
- `doctor` 与 `init` 的 `legacyResidue`（`doctor.mjs:330-335`、`init.mjs:1312-1323`）是固定 7 项历史残留硬编码列表（`scripts/test`、`README.md`、`assets/hero.svg` 等），**不是**「目录中存在但不在清单的文件差集」，因此新文件绝不会被误报为 `RUNTIME_LEGACY_COPY_RESIDUE` / `INIT_LEGACY_COPY_RESIDUE`。升级路径：v0.7.0 旧安装副本（缺新文件）跑新版 `doctor` 报 `runtimeFiles.ok:false` 与版本 mismatch → 重跑 `init` → 新文件就位、`runtimeFiles.ok:true`、`legacyResidue:[]`（纳入测试）。

### 3.3 内置驱动表与 `WAKE_KIND_META` 单源关系

| 驱动 id / `kind` | `category` | `waitExpected` | `backend` | `binaryStrategy` | `precheckStrategy` | `targetCheck` |
|---|---|---|---|---|---|---|
| `codex-queue` | `push` | `false` | `codex-queue` | `codex` | `codex-thread` | `filesystem-exact` |
| `command-argv` | `push` | `false` | `command-argv` | `explicit` | `format-only` | `format-only` |

- `wake-drivers.mjs` 导出 `WAKE_DRIVERS`（冻结对象，键为 `kind`：`'codex-queue'`、`'command-argv'`，遍历顺序固定按 `WAKE_KIND_ORDER` 中的 push 项）与 `getWakeDriverForKind(kind)`（纯查表返回驱动或 `null`，未知 kind 返回 `null`）。
- 导出 `WAKE_KIND_ORDER = Object.freeze(['session-wait', 'codex-queue', 'manual-pending', 'command-argv'])`（**键顺序定死，直接决定 `:147` 未知 kind 错误消息中 `Object.keys(WAKE_KIND_META).join(' | ')` 的顺序**）。
- `teamwork-config.mjs` 用 `Object.fromEntries(WAKE_KIND_ORDER.map(...))` 构造并 `Object.freeze` 导出 `WAKE_KIND_META`：非 push 两项为原常量 `{ category:'session-wait', waitExpected:true, backend:null }` 与 `{ category:'manual', waitExpected:false, backend:null }`；push 项直接从对应驱动的 `{ category, waitExpected, backend }` 派生。新增测试断言每个 push 驱动 `WAKE_KIND_META[d.kind]` 与 `d` 三字段逐键相等且 `Object.keys(WAKE_KIND_META)` 等于 `WAKE_KIND_ORDER`。

---

## 4. Driver 接口精确契约（`wake-drivers.mjs`）

每个驱动对象 `Object.freeze` 并含以下成员（`precheckTarget` 为方法本体，绝不以字符串标签替代接口方法）：

1. `id` / `kind`：字符串（`'codex-queue'` / `'command-argv'`，本版 `id === kind`）。
2. `category: 'push'`、`waitExpected: false`、`backend: id`。
3. `binaryStrategy`（`'codex'` / `'explicit'`）与 `precheckStrategy`（`'codex-thread'` / `'format-only'`）、`endpointFormatLabel`（`'uuid'` / `'token'`）：**仅作静态元数据、缓存键分派与文档展示标签**，运行预检行为以 `precheckTarget` 实现为准（新增驱动时必须实现 `precheckTarget`，不存在「落到未知字符串策略静默走 format-only」的 switch 分支——`wake.mjs` 从不按字符串分支执行预检，只调 `driver.precheckTarget`）。
4. `validateConfig(rawWake, role, where)` → 规范化 `wake` 对象；角色 `role !== 'executor'` 由驱动 `validateConfig` 入口统一抛 `` `${where}：${kind} 仅允许 role=executor` ``（对 `codex-queue` 渲染结果与现状 `:161` 逐字相同）。校验失败抛带 `code: 'TEAMWORK_CONFIG_INVALID'` 的 `Error`（内部辅助 `configError(msg)` 构造）。`teamwork-config.mjs` 的 `validateWake` push 分支**仅捕获 `error?.code === 'TEAMWORK_CONFIG_INVALID'`** 转 `throw new TeamworkConfigError(error.message)`（**message 逐字保留**、错误类型保持 `TeamworkConfigError`，`wkwExpectConfigError` 的 `instanceof` 断言 `:2739` 原样过；其它意外异常原样 rethrow 不掩盖代码 bug）。
5. `resolveEndpoint(wake)` → `{ endpoint: wake?.threadId ?? null, source: wake?.threadId ? 'config' : 'none' }`：纯显式取值，不读环境变量、不扫目录、不按 mtime 猜。CLI 自报只经 `--thread-id` 进入。
6. `buildArgv(wake, pointerText)` → `string[]`：不含 binary 的可执行 argv 数组（纯函数）。
7. `forbiddenExtraArgRe(wake)` → `RegExp`：每次新建正则（无 `g` 标志），按 driver 定义 extraArgs 黑名单。
8. `endpointUniquenessKey(wake, options = {})` → `string`：纯函数（可选 `options.platform = process.platform` 供测试显式传入而不依赖宿主平台）：
   - `codex-queue` → `` `codex:${wake.threadId}` ``（仅元数据/辅助说明；**`codex-queue` 实际判重代码仍用保留原样的 `:373-378` 原段**，见 §5.4，保证原报错消息逐字不变）；
   - `command-argv` → `` `cmd:${normalizedBinary}\n${wake.threadId}` ``，`normalizedBinary` = `path.resolve(wake.binaryPath).replace(/\\/g,'/')` 且 `platform === 'win32'` 时 `.toLowerCase()`。
9. `probeCapabilities()` → 静态冻结常量副本（纯）：
   `{ driver, kind, category: 'push', targetCheck, endpointFormatLabel, requiresExplicitBinaryPath, requiresSelfReportEndpoint: true, supportsLocalEndpointPrecheck, verifiedEvidence }`。
   - `codex-queue`：`requiresExplicitBinaryPath: false`、`supportsLocalEndpointPrecheck: true`、`verifiedEvidence: 'SGXMB 19/19 queue 实证（feedback-v0.5.0）'`。
   - `command-argv`：`requiresExplicitBinaryPath: true`、`supportsLocalEndpointPrecheck: false`、`verifiedEvidence: '通用受控模板适配层（端点存在性未做文件系统核验）'`。
10. `precheckTarget(wake, options = {}, runtime)` → 预检结果对象（纯编排：只做 fs 无关的格式校验 + 调用 `runtime` 注入的函数，不直接 import fs）：
    - 入参 `wake` 为**已合并生效 `threadId` 与 `extraArgs` 的候选 wake 视图**（与稍后传给 `buildArgv` 的视图完全一致）；`options` 为 `{ env, homeDir, platform, arch, fsImpl }`；`runtime` 由 `wake.mjs` 注入固定对象 `{ resolveCodexBinary, precheckCodexThread, resolveExplicitBinary }`（三个函数都是单对象/规范参数签名，见 §6.3）。
    - 返回固定键（与现有 `performPrecheck` 返回结构对齐并只增 `driverId`/`targetCheck`）：
      `{ binaryOk: boolean, threadOk: boolean, binaryPath: string | null, resolved: object, thread: object, errorCode: string | null, driverId: string, targetCheck: 'filesystem-exact' | 'format-only' | null }`（正常已知驱动恒为前两种字符串，仅 `precheckDriverTarget` 对未知 `kind` 的防御早退给 `null`）。
    - 各驱动执行与失败码详见 §6.1/§6.2：`errorCode` 为 binary 失败 `'WAKE_BINARY_NOT_FOUND'`、端点格式失败 `'WAKE_THREAD_NOT_FOUND'`、驱动 `argvTemplate`/`extraArgs` 结构非法 `'WAKE_NOT_CONFIGURED'`、全通过为 `null`。**不变式硬保证**：`binaryOk && threadOk` ⟺ `errorCode === null`（`binaryOk` 恒为二进制真实结果；`threadOk = 端点检查通过 && 参数形态合法`，形态非法时 `threadOk:false`；非 null `errorCode` 必伴随至少一个 `false`；`binaryPath` 在 `binaryOk` 时取 `resolved.path` 否则 `null`）。已核实既有消费方 `wake.mjs:1428` 与 `:1896` 判断均为 `if (!precheck.binaryOk || !precheck.threadOk)`、`errorCode` 只被抄入 `failed` 记录/返回——因此调用方零改动即进入既有写 `failed` 记录分支并在写 `inflight` 前退出（`wake.mjs:1452`/`:1948`），后续 `buildArgv` 输入已保证合法、绝不产生悬挂 `inflight`。

### 4.1 共享纯函数 `evaluateLayerSwitchBlockers`（probe 与 bind 同源）

签名（纯函数、零表查询，`currentCategory`/`targetCategory`/`targetWaitExpected` 由调用方显式传入）：
`evaluateLayerSwitchBlockers({ currentKind, targetKind, currentCategory, targetCategory, targetWaitExpected, wakeRecords = [], recordsUnreadableCount = 0, waitPresences = [], agent, mode = 'task', timeoutMs = 15000, inflightGraceMs = 15000, now = Date.now() })` → `string[]`（blocker code 数组，按下述顺序 push 并去重）：

1. **损坏账本不可判定**（`WAKE_SWITCH_RECORDS_UNREADABLE`）：仅当 `(currentCategory === 'push' || targetCategory === 'push') && recordsUnreadableCount > 0` 时 push。纯 `session-wait ↔ manual-pending` 切换不受无关历史损坏记录卡死（协议注明处理办法：核查/清理 `wake/records/` 或 `gc` dry-run 确认后 `gc --apply`）。
2. **在途新鲜 inflight push**（`WAKE_SWITCH_INFLIGHT_PUSH`）：当 `currentCategory === 'push' || targetCategory === 'push'`，`wakeRecords` 中存在 `r && r.status === 'inflight' && r.agent === agent && r.mode === mode && Number.isFinite(r.spawnAt) && now - r.spawnAt <= timeoutMs + inflightGraceMs`（`inflight` 记录字段经核实见 `wake.mjs:1452-1462`；负时间差即未来 `spawnAt` 也视为新鲜保守阻断）→ push。
3. **切入不挂 wait 层（push 或 manual）时有存活 `wait` 进程**（`WAKE_SWITCH_ALIVE_WAIT`）：当 `targetWaitExpected === false` 且 `waitPresences` 中存在 `p && p.mode === mode && p.agent === agent && (p.alive === true || p.pidAlive === true)` → push。`pidAlive` 字段由调用方专门用「不看心跳新鲜度、只看 OS pid 是否存活」的 presence 读取器提供（见 §7.3.3），从而**休眠/卡顿导致心跳超 15s 但实际进程仍活着的 `wait` 也会被拦截**，且不与 `doctor` 的 `WATCH_UNEXPECTED_WAIT` 口径冲突。
4. 返回顺序固定 `[WAKE_SWITCH_RECORDS_UNREADABLE?, WAKE_SWITCH_INFLIGHT_PUSH?, WAKE_SWITCH_ALIVE_WAIT?]`。`probe-wake` 与 `bind-wake` 共用 `timeoutMs`（当前生效 `wake?.timeoutMs ?? 15000`）、`inflightGraceMs`（`WAKE_INFLIGHT_GRACE_MS` = 15000，从 `wake.mjs` 导入）与一次调用内统一的 `now = Date.now()`。

---

## 5. `teamwork-config.mjs` 校验与唯一性改造

1. `WAKE_KEYS`（`:117`）扩为 7 键：`['kind','threadId','binaryPath','extraArgs','timeoutMs','minIntervalMs','argvTemplate']`；`assertKnownNestedKeys` 的 `wake` 白名单同步加 `'argvTemplate'`（`$comment` 原有放行不动）。
2. 正则常量单一定义在 `wake-drivers.mjs` 并导出：`WAKE_THREAD_ID_RE`（`/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`）、`WAKE_FORBIDDEN_ARG_RE`（`/^(--thread|--message|-t|-m)(=|$)/i`）、`COMMAND_ARGV_THREAD_ID_RE`（`/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`）。前两个只由 `wake-drivers.mjs` 内部使用与导出，`teamwork-config.mjs` 不再 import 它们（避免死 import；只 import 实际用到的 `getWakeDriverForKind`/`WAKE_KIND_ORDER`/`WAKE_DRIVERS` 等）。已核实无测试直接 import 这两个正则。
3. `validateWake`（`:138-214`）：
   - 前半段（`subagent` 禁 wake、plain object、`WAKE_KEYS` 白名单、`kind` 缺省 `'session-wait'` 与 `WAKE_KIND_META` 白名单检查含 `:147` 模板）原样不动；`stripBom`/`TeamworkConfigError`（`:103,:134`）保持导出。
   - 分支条件 `if (kind !== 'codex-queue')`（`:151`）改为 `if (WAKE_KIND_META[kind].category !== 'push')`：非 push 分支函数体**一字不改**（`presentKeys` 含 `argvTemplate` 等非 `kind` 键时自然抛原消息 `${label}：kind=${kind} 仅允许 kind 字段，不允许 ...`，匹配现有 `/仅允许 kind/` 正则）。
   - push 分支只做：
     `const driver = getWakeDriverForKind(kind);`
     `try { return driver.validateConfig(rawWake, role, label); } catch (error) { if (error?.code === 'TEAMWORK_CONFIG_INVALID') throw new TeamworkConfigError(error.message); throw error; }`
     （`label` 就是现有的 `where` 字符串；`role` 检查放驱动内部唯一一处，不在 `validateWake` 重复抛，避免两处模板漂移。）
4. **`codex-queue` 零回归细则**：把现 `:160-213` 的 `codex-queue` 校验代码**逐行原样搬入** `codex-queue` 驱动的 `validateConfig`（把 `TeamworkConfigError` 替换为内部 `configError`，`label` 替换为 `where` 形参），外加一行开头的 `if (rawWake.argvTemplate !== undefined) configError(...)` 拒绝 `argvTemplate`（放在 `presentKeys`/`threadId` 检查顺序的合理位置：为不改变现有非法字段测试报错优先级，放在 `threadId` 通过之后、`binaryPath` 处理之前——现有 `codex-queue` 测试不会传 `argvTemplate`，其自身新负向测试只传合法 `threadId`+`argvTemplate` 断言拒绝）。所有 `threadId` 小写化、`binaryPath` 规则、`extraArgs` 规则与正则、默认值、返回字面量 `{ kind, threadId, ... }` 键序与条件写键规则逐行不变。
5. **唯一性检查分两段（字节级兼容 + 命名空间防冲突）**：
   - 第一段：保留 `teamwork-config.mjs:373-378` **逐行原样不动**（`.filter((agent) => agent.wake?.kind === 'codex-queue')` 全局 `threadId` Set 查重，错误消息 `` `wake.threadId 全仓重复：${wakeThreadIds.join(', ')}` `` 拼接全部 codex threadId 的原样行为完全不变）。
   - 第二段（紧随第一段之后）：仅针对 `kind === 'command-argv'` 的 `agent.wake`：
     a) 同 `endpointUniquenessKey` 冲突：Map 查重，发现重复抛 `TeamworkConfigError('wake 端点绑定重复（同 binaryPath 同 threadId）：<重复的 threadId 列表>')`；
     b) 跨入口防串 Codex 会话保护：若 `normalizedBinary` 的文件 basename 小写为 `'codex'` 或 `'codex.exe'`，其 `threadId` 也按 Codex 端点对待——若该 `threadId.toLowerCase()` 出现在上面 `codex-queue` 的 `threadId` Set 中，或与另一个同样指向 codex 二进制的 `command-argv` 重复（忽略大小写），抛 `TeamworkConfigError`（消息含 `` `wake.threadId 全仓重复` `` 字样与冲突 id）。不同非 codex CLI 工具之间相同 `threadId` 字符串若 `binaryPath` 不同则不冲突。
6. `validateTeamworkConfig` 返回的 `agent.wake` 规则不变（`raw.wake !== undefined` 才设键，`:250-252`），故 `Boolean(validatedAgent.wake)` 准确表达「名册显式配置了 `wake`」。`resolveWakeKind`/`resolveWaitExpected`/`computeWakePlan` 均按 `WAKE_KIND_META` 与 `category` 工作，对 `command-argv` 自动生效，无需改逻辑。

---

## 6. 驱动实现、`wake.mjs` 与 `doctor.mjs` 运行契约

### 6.1 `codex-queue` 驱动执行契约

- `precheckTarget(wake, options, runtime)`（纯编排）：
  - `resolved = runtime.resolveCodexBinary({ wake, env: options.env, homeDir: options.homeDir, platform: options.platform, arch: options.arch, fsImpl: options.fsImpl })`（单对象入参，与现状 `:1182` 完全一致；`wake.binaryPath` 覆盖等合并已在调用方完成）；
  - `thread = runtime.precheckCodexThread({ threadId: String(wake?.threadId ?? '').toLowerCase(), env: options.env, homeDir: options.homeDir, fsImpl: options.fsImpl })`（保留 `.toLowerCase()` 与现状 `:1184` 一致）；
  - 返回统一形状（`binaryOk`/`threadOk`/`binaryPath`/`errorCode`/`resolved`/`thread` 与现状相同，加 `driverId:'codex-queue'`, `targetCheck:'filesystem-exact'`）。
- `buildArgv(wake, pointerText)`：`['queue', '--thread', wake.threadId, '--message', pointerText, ...(Array.isArray(wake.extraArgs) ? wake.extraArgs : [])]`（无 extraArgs 时长度恰 5，无 `--resume`）。
- `forbiddenExtraArgRe()`：`/^(--thread|--message|-t|-m)(=|$)/i`。
- `resolveEndpoint(wake)`：`{ endpoint: wake?.threadId ?? null, source: wake?.threadId ? 'config' : 'none' }`。

### 6.2 `command-argv` 配置与执行契约

- 规范化返回对象固定键序：`{ kind, threadId, binaryPath, argvTemplate, extraArgs?, timeoutMs, minIntervalMs }`（`extraArgs` 非空数组才写键，空数组省略；数组均深拷贝；字符串字段先 trim 检查非空但 **`threadId` 保留原大小写不 trim 字符内容——要求原值本身就匹配正则（不含首尾空白）**）。
- 字段校验（共享校验函数在 `wake-drivers.mjs` 内部纯实现，供 `validateConfig` 与 `precheckTarget` 双重调用）：
  - `threadId`：必填且匹配 `COMMAND_ARGV_THREAD_ID_RE`（首字符字母数字、长 1..128、字符集 `[A-Za-z0-9._:-]`，天然无路径分隔/空白/引号/前导 `-`）。失败 `configError` 消息含 `${where}.threadId 必填且须匹配` 与正则字面量。预检失败对应 `threadOk:false` + `errorCode:'WAKE_THREAD_NOT_FOUND'`。
  - `binaryPath`：必填非空字符串（空串报错，不等同省略），其余规则与 `codex-queue` 完全相同（无控制字符、绝对路径 `/` 或盘符/UNC、拒 `.cmd/.bat/.ps1` 后缀忽略大小写）。`validateConfig` 抛消息含 `${where}.binaryPath`。
  - `argvTemplate`：必填数组，长度 `2..24`；元素为非空字符串、长度 `1..1024`、不含 `[\0\r\n]`、不精确等于 `'--'`；凡含 `{` 或 `}` 的元素必须精确等于 `'{threadId}'` 或 `'{message}'`；全数组 `'{threadId}'` 恰 1 个、`'{message}'` 恰 1 个。允许静态 `'--flag=value'` 元素（含 `=` 固定值）与含空格静态参数（`shell:false` 下作为单个 argv 元素不拆分）。抽成纯函数 `validateCommandArgvTemplate(tpl)`（校验通过返回规范化新数组，失败抛 `configError`），**预检 `precheckTarget` 也调用它**。
  - `extraArgs`：可选数组，统一由 `command-argv` 专用纯函数 `validateCommandExtraArgs(rawArgs, forbiddenRe)` 校验（`codex-queue` 不走此函数而是逐行保留其原校验代码，见 §5.4）：元素为非空字符串、不含 `[\0\r\n]`、不精确等于 `'--'`，且不命中 `forbiddenRe`；`requireDashPrefix === true`（`command-argv`）时额外要求每个元素以 `'-'` 开头（禁裸位置参数追加在 `{message}` 后覆盖 CLI 位置参数语义）；`requireDashPrefix === false`（`codex-queue`）时不要求 `-` 前缀（与 v0.7.0 `codex-queue` 规则逐行等价，`extraArgs:['foo']` 仍合法）。`command-argv` 额外禁元素含 `{`/`}`（在驱动内校验，不影响 codex）。空数组规范化省略写键。**预检不变式（唯一规则）**：
    - `binaryOk` 恒等于二进制检查真实结果（`resolved.ok === true && typeof resolved.path === 'string'`），不受端点/形态错误影响；失败 `binaryPath: null`，成功取 `resolved.path`。
    - `threadOk = threadIdFormatOk && shapeOk`（`threadIdFormatOk` 为 `threadId` 匹配 token 正则；`shapeOk` 为 `argvTemplate` 通过纯 `validateCommandArgvTemplate` 且 `extraArgs` 通过 `validateExtraArgsList` 且不含花括号）。形态非法时 `threadOk` 强制 `false`，`thread` 为 `{ found: false, via: null, targetCheck: 'format-only', reason: 'config-shape-invalid'（格式错时也可记 threadId 原因）, checked: [] }`。
    - 始终同时计算二进制与端点/形态（不因 binary 失败提前跳过端点计算，保证 doctor `threadReady`/`targetReady` 与 `binaryReady` 正交——binary 缺失但格式合法时 `binaryOk:false, threadOk:true, thread.found:true`）；`errorCode` 按固定优先级取值：`!binaryOk` → `'WAKE_BINARY_NOT_FOUND'` > `!threadIdFormatOk` → `'WAKE_THREAD_NOT_FOUND'` > `!shapeOk` → `'WAKE_NOT_CONFIGURED'` > 全过为 `null`。严格满足 `binaryOk && threadOk` ⟺ `errorCode === null`。

  - `forbiddenExtraArgRe(wake)`：
    - 取 `wake.argvTemplate` 中所有以 `-` 开头且不含 `{`/`}` 的静态元素，对每个元素截取**第一个 `=` 之前的前缀**（如 `'--session=abc'` → `'--session'`；无 `=` 的原样）；
    - 去重后按字符串长度降序排序并 `escapeRegExp`，拼 `new RegExp('^(' + escaped.join('|') + ')(=|$)')`（无 `g`、**区分大小写**）；
    - 若前缀集合为空返回 `/(?!)/`（仍受 `'--'`/花括号/非 `-` 开头禁令约束）。
    - 协议写明：短 flag `-s` 只禁 `-s` 与 `-s=...`（不粘连匹配 `-sfoo`，属明确取舍）；大小写精确匹配（CLI 自身若大小写不敏感由配置方把对应大小写写进模板静态元素或避免额外追加）。
  - `timeoutMs`/`minIntervalMs`：同默认 15000/10000 与范围 1000..30000 / 0..60000。
  - `precheckTarget(wake, options, runtime)`（`command-argv`）：
    1. `resolved = runtime.resolveExplicitBinary({ wake, fsImpl: options.fsImpl, platform: options.platform })`（`runtime.resolveExplicitBinary` 统一单对象签名 `{ wake, fsImpl, platform }`，返回 `{ ok, path, tried: [{source, detail}], reason }`），`binaryOk` 与 `binaryPath` 按上面不变式取真实值。
    2. 计算 `threadIdFormatOk`（`typeof wake?.threadId === 'string' && COMMAND_ARGV_THREAD_ID_RE.test(wake.threadId)`，保留原大小写不做 `.toLowerCase()`）与 `shapeOk`（纯 `validateCommandArgvTemplate` 与 `extraArgs` 校验 + 无花括号检查，try/catch 其中 `code === 'TEAMWORK_CONFIG_INVALID'` 的错转为 `false`）。
    3. 组装 `thread`（`threadOk`/`thread.found` = `threadIdFormatOk && shapeOk`，全过 `via:'format-only', targetCheck:'format-only', checked:[]`）与 `errorCode`（`WAKE_BINARY_NOT_FOUND` > `WAKE_THREAD_NOT_FOUND` > `WAKE_NOT_CONFIGURED` > `null`），返回含 `binaryPath: binaryOk ? resolved.path : null`、`driverId:'command-argv'`、`targetCheck:'format-only'` 的统一键对象。`threadOk:true` 只代表格式与形态通过，会话存在性核验看 `targetVerified:false`。

  - `buildArgv(wake, pointerText)`：`wake.argvTemplate.map((t) => t === '{threadId}' ? wake.threadId : t === '{message}' ? pointerText : t).concat(Array.isArray(wake.extraArgs) ? wake.extraArgs : [])`。
  - **三个正交布尔语义（全文与代码统一，不得混用）**：
    - `binaryReady` / `binaryOk`：二进制预检是否通过；
    - `targetReady`（doctor 中映射为 `threadReady`）：**端点预检结果**（`codex` = `thread.found`；`command-argv` = token 格式合法），**不与 binary 合并**；
    - `targetVerified`：**会话存在性是否已被文件系统精确核验**（`precheckStrategy === 'codex-thread'` 时 = `thread.found === true`；`command-argv` 恒 `false`）；
    - 整体 push 预检就绪 = `binaryReady && targetReady`（doctor 的 `wakeReady = resolved.ok && thread.found` 已是这个口径，不改）。

### 6.3 `wake.mjs` 运行时精确改动点

1. 顶部新增 `import { getWakeDriverForKind } from './wake-drivers.mjs';`（如需 `loadTeamworkConfig`/`stripBom` 也从 `./teamwork-config.mjs` import——`teamwork-config.mjs` 不 import `wake.mjs` 故无环）。文件头注释 `:1` 与分节注释 `:741` 从「codex-queue 后端」更新为「push 驱动后端适配（codex-queue / command-argv）」通用措辞（注释不影响测试）。
2. 新增导出 `resolveExplicitBinary({ wake, fsImpl = fsSync, platform = process.platform } = {})`：用同文件 `inspectExecutableFile(wake?.binaryPath, fsImpl, platform)`（返回 `{ ok, reason?, note? }`）薄封装：`wake?.binaryPath` 非空非空白且检查 `ok:true` → `{ ok: true, path: wake.binaryPath, tried: [{ source: 'binaryPath', detail: '显式 wake.binaryPath' }], reason: null }`；否则 → `{ ok: false, path: null, tried: [{ source: 'binaryPath', detail: 非空路径 ? `显式 binaryPath 不可用：${reason}` : '未配置有效 binaryPath' }], reason: 具体原因 }`（detail 中如拼路径先 `maskHome` 或只写固定短语不含未脱敏路径——detail 统一写固定短语与 `reason`，不拼未脱敏完整路径，`path` 字段单独承载路径由展示层 `maskHome`）。**`tried` 恒为 `{ source, detail }` 对象数组**，绝不回退 PATH/MSIX/CODEX_HOME。

3. 新增导出薄封装 `precheckDriverTarget({ kind, wake, env, homeDir, platform, arch, fsImpl } = {}, runtimeOverride = null)`：
   - `driver = getWakeDriverForKind(kind)`；`!driver` → 返回 `{ binaryOk:false, threadOk:false, binaryPath:null, resolved:{ ok:false, path:null, tried:[] }, thread:{ found:false, via:null, checked:[] }, errorCode:'WAKE_NOT_CONFIGURED', driverId:null, targetCheck:null }`（未知驱动例外允许 `targetCheck:null`，§4 第 10 项类型相应注明 `'filesystem-exact' | 'format-only' | null` 仅限该防御返回）。
   - 先把缺省 options 归一化为 `{ env = process.env, homeDir = os.homedir(), platform = process.platform, arch = process.arch, fsImpl = fsSync }`（`os`/`fsSync` 是 `wake.mjs` 既有 import，`wake-drivers.mjs` 不 import os/fs），再调 `driver.precheckTarget(wake, 归一化 options, runtimeOverride ?? RUNTIME_PRECHECK_DEPS)`；`RUNTIME_PRECHECK_DEPS = Object.freeze({ resolveCodexBinary, precheckCodexThread, resolveExplicitBinary })`（后两者单对象签名分别为 `{ wake, env, homeDir, platform, arch, fsImpl }` 与 `{ threadId, env, homeDir, fsImpl }` 及 `{ wake, fsImpl, platform }`，与现有函数签名一致；`resolveCodexBinary`/`precheckCodexThread` 直接引用模块内函数引用即可）。
   - `runtimeOverride` 参数供 `doctor` 传入带内存 `Map` 缓存的同名三函数包装（见 §6.4，doctor 也统一走本入口，不再自己写一套策略分支）。
   - 原私有 `performPrecheck` 改为薄别名调用 `precheckDriverTarget`（或直接改两处调用点函数名）：两处调用点（`:1381-1388`、`:1783-1786`）入参对象补 `kind`，且 `wake` 视图统一为 `{ ...wake, binaryPath: binaryPathOption, threadId, extraArgs }`（`threadId` 与 `extraArgs` 均为既有局部生效变量——`binaryPathOption` 对 codex 保持原样传入与现状一致；对 explicit 为 `''` 时 `resolveExplicitBinary` 视为未配置）。

4. 外层 `driver` 变量定义与 `options.extraArgs`/`threadId` 覆盖保留：
   - 顶部新增 `import { getWakeDriverForKind } from './wake-drivers.mjs';`；`wake.mjs` 已从 `./teamwork-config.mjs` import `WAKE_KIND_META, agentById, stripBom`（`:14-18`），明确补 `validateTeamworkConfig` 与 `resolveWakeKind`（供 `isDiskWakeConfigStaleSync` 校验磁盘配置与比较生效 kind 使用）（无循环依赖：`teamwork-config.mjs` 只依赖 `wake-drivers.mjs`）。
   - `runWakeHookInner`：在 `:1231-1233` push 门 `if` 块之后加 `const driver = getWakeDriverForKind(kind); if (!driver) return { result: 'ignored', reason: 'not_push' };`（与 `:1232` 既有返回键形状一致）。
   - `executeManualWakeInner`：push 门是 `:1757-1768` 整个 `if` 块，在 `:1768` 之后、`:1770` 参数提取之前加 `const driver = getWakeDriverForKind(kind);`；`if (!driver)` 时复用 `:1762-1767` 的同一个返回对象字面量（按 `WAKE_KIND_META` 与驱动表单源派生该分支不可达，仅防御）。
   - 保留 `:1247-1249`/`:1776-1778` 局部 `extraArgs`（`options.extraArgs` 覆盖优先）与 `:1250`/`:1779` 局部 `threadId`（`options.threadId ?? wake.threadId`）。两处 argv（`:1558`、`:2043`）改为 `const argv = driver.buildArgv({ ...wake, threadId, extraArgs }, pointerText);`；第 3 步预检入参 `wake` 视图也带相同 `threadId`/`extraArgs`（保证预检验证与 spawn 完全一致）。`buildPointerText` 不改。

5. `WAKE_NOT_CONFIGURED` 文案去 Codex 硬编码：
   - `wake.mjs:1765` 与 `mailbox-watch.mjs:2587`（`:2584-2588` 门本身已按 `WAKE_KIND_META[wakeKind]?.category === 'push'` 判定，保持不动）改为通用文案「需要 task 模式 executor 且 wake.kind 为已注册 push 驱动（codex-queue / command-argv）」。已核实测试只匹配 `/WAKE_NOT_CONFIGURED/`（`integration-review:5463,5469`）。
6. **自动与手动 push 的磁盘配置一致性兜底（`config_changed` 拒推，防旧配置进程重叠窗口）**：
   - 新增模块内部同步只读函数 `isDiskWakeConfigStaleSync({ configFilePath, configInMemory, wakeFallback, mode, agent, fsImpl })`：
     1. 磁盘配置文件绝对路径 `configFilePath` 由调用方用与 `loadTeamworkConfig:457-460` 同源的纯路径解析器预先算好传入（由调用方在计算 `configFilePath` 时按规则解析：`passthrough.configAbs` 非空 → `path.resolve`；否则 `process.env.TEAMWORK_CONFIG` truthy 不 trim → `path.resolve`；否则 `mainRoot` 非空 → `path.join(mainRoot, 'teamwork.config.json')`；皆无则调用方直接传 `null` → 本函数首行返回 `false` 不检查）。
     2. `if (!configFilePath || !fsImpl.existsSync(configFilePath)) return false;`（`allowMissing` 回退默认 config 的坑已由 `existsSync` 先行避免；现有合成单测无磁盘 config 文件一律跳过、原样通过）。
     3. try 内读取并校验**磁盘配置**：`diskRaw = JSON.parse(stripBom(fsImpl.readFileSync(configFilePath, 'utf8')))`、`diskConfig = validateTeamworkConfig(diskRaw)`（全部 fs 读取走注入的 `fsImpl`，校验用 `validateTeamworkConfig`）；取 `diskAgent = agentById(diskConfig, agent)`，得到规范化 `diskWake = diskAgent?.wake ?? { kind: 'session-wait' }`（已是驱动 `validateConfig` 规范化输出）。若 read/parse/`validateTeamworkConfig` 抛错 → catch **返回 `true`（保守判 stale 拒推本次）**，并在调用方打 stderr 时注明磁盘配置不可读。`catch` 外计算 `diskKind = resolveWakeKind(diskConfig, mode, agent)`。
     4. **内存侧 `wake` 用同一驱动纯 `validateConfig` 做防御规范化（不要求整个内存 config 过全量校验，兼容缺 coordinator 的夹具 raw config）**：`memAgent = configInMemory && typeof configInMemory === 'object' ? agentById(configInMemory, agent) : null`（防空指针），`rawMemWake = memAgent && memAgent.wake !== undefined ? memAgent.wake : wakeFallback`（`wakeFallback` 为调用方局部 `wake` 变量，无则 `null`）；`kindForNorm = rawMemWake?.kind ?? 'session-wait'`：若 `WAKE_KIND_META[kindForNorm]?.category === 'push'` 则 `memWake = getWakeDriverForKind(kindForNorm).validateConfig(rawMemWake ?? { kind: kindForNorm }, 'executor', 'compare')`，否则 `memWake = { kind: kindForNorm }`（用纯函数 `normalizeComparableWake(wakeLike)`（定义并导出在 `wake-drivers.mjs`、由 `wake.mjs` import 调用，纯函数不触 fs）实现规范化，其输出键序/默认值与磁盘 validated `wake` 的驱动 `validateConfig` 规范化器完全相同，`threadId` 小写或保留大小写规则也与驱动一致）。若 `memWake` 规范化抛错 → catch 不抛异常而改用原始 `JSON.stringify(rawMemWake)` 作保守比较串（与规范化后的 `diskWake` 不同则判 stale 拒推）。定义 `memKindComputed = Boolean(configInMemory && typeof configInMemory === 'object')` 与 `memKind = memKindComputed ? resolveWakeKind(configInMemory, mode, agent) : diskKind`。
     5. 比较：当两侧都规范化成功时 `stale = JSON.stringify(diskWake) !== JSON.stringify(memWake) || (memKindComputed && memKind !== diskKind)`（`memWake` 整体 JSON 天然包含 `command-argv` 的 `argvTemplate` 与全部默认键，且不含 `$comment`）；只比目标 agent 的 wake/kind，其它 agent 或 host/`$comment` 变动不误伤。
   - **自动路径接入点**（`runWakeHookInner`）：在持 `push.lock` 后的临界区内、`inflight` 写入之前（紧挨 `:1411` `stop` 复查之后、且**在 `:1428` 预检失败写 `failed` 账本分支之前**）调用上述函数（显式传 `configInMemory: options.config, wakeFallback: wake, fsImpl` 与算好的 `configFilePath`）。为 true → 返回 action `{ type: 'abort_config_changed' }`；在 `:1483` `abort_stop` 分支后并列新增 `if (action.type === 'abort_config_changed')`：释放锁后写审计（`result:'skipped'`, `detail:'config_changed'`, `errorCode:null`）、打一行 stderr 告警 `console.error('wake_warning=WAKE_CONFIG_CHANGED agent=... 放弃按旧内存配置推送')`，返回 `{ action:'abort_config_changed', result:'ignored', reason:'config_changed' }`——**不写任何 wake 账本记录、不改 suppression、不 spawn**。
   - **手动路径接入点**（`executeManualWakeInner`）：在持 `push.lock` 后的临界区内、**`:1870-1895` 的 `freshInflight`/`already_pushed` 只读早退检查之后、`:1896` 预检失败写 `failed` 账本分支之前**（精确插在 `:1895` 与 `:1896` 之间）调用同一函数（显式传 `configInMemory: options.config, wakeFallback: wake, fsImpl` 与算好的 `configFilePath`；前置 `:1870-1895` 两个只读早退不写账本故保留；stale 判定**优先于** `:1896` 的预检错误，保证 stale 配置+旧内存预检也失败时不会先写 `failed` 账本或返回预检码）。为 true → 直接返回与 `:1918-1925` 同结构的 result 控制对象（**跳过 `:1897` 起的 `writeJsonAtomicSync` 与 `cleanupRecordsBestEffort`**）：`{ kind:'result', out:{ status:'failed', code:'WAKE_CONFIG_CHANGED', notificationId }, exit:1, audit:'failed', errMessage:'config_changed' }`。已核实外层 `kind:'result'` 出口（`wake.mjs:1995-2021`）只写一条 `appendWakeAudit`（`errorCode:'WAKE_CONFIG_CHANGED'`）、输出 `stdoutObj = out` 并以 `exit` 设退出码、stderr 输出 `watch_error=WAKE_CONFIG_CHANGED: config_changed` 风格行，**不写 inflight/failed 记录、不碰压制**；`finally` 正常释放锁。已核实 `mailbox-watch.mjs:2599,2610` 传给 `executeManualWake` 的参数**已经包含** `mainRoot` 与 `passthrough`（含 `configAbs`），CLI 调用处无需补参，只需在 `executeManualWakeInner` 内部把已有的 `mainRoot`/`passthrough` 用于算出 `configFilePath` 传入本函数（直接 API 调用若传了 `mainRoot` 同样生效）。
   - 延迟与恢复说明（写协议）：被 `config_changed` 拦下的批次仍保留未确认 pending，长驻 worker 随后按既有 `ackRetryMs` 重投/下一事件换代（新进程读新 config）补推；立即恢复由主脑 `bind-wake --restart` 或 `stop`→`ensure` 后显式 `wake --agent` 完成。删除配置文件本身不触发拒推（`existsSync` 跳过为兼容合成单测的取舍，协议注明）。

7. 新增导出纯只读同步 `listWakeRecordsReadOnly(stateDir)`（供 probe/bind 调用）：
   - `dir = wakeRecordsDirFor(stateDir)`（已导出的路径函数，指向 `wake/records/`）；
   - `readdirSync(dir, { withFileTypes: true })`：`ENOENT`/`ENOTDIR` → 返回 `{ records: [], unreadableCount: 0 }`；其它异常 → 返回 `{ records: [], unreadableCount: 1 }`；
   - 遍历项排除目录与符号链接（`if (entry.isDirectory() || entry.isSymbolicLink()) continue;`——不写死 `isFile()===true` 以兼容个别 FUSE/网络盘 Dirent 类型未知的情况）且 `entry.name.endsWith('.json')`（天然排除 `*.json.<pid>.<uuid>.tmp` 与符号链接/子目录）；
   - 每个文件 `readFileSync`：捕获 `error.code === 'ENOENT'`（并发清理已删）→ 跳过不计数；其它读取错误或 `JSON.parse(stripBom(text))` 抛错或结果非 plain object（null/数组）→ `unreadableCount += 1`；合法对象 push 进 `records`。绝不修改或删除任何文件。
8. **通用命名互斥锁与全局 `config-bind.lock`**：
   - 把 `acquirePushMutex`（`:379-552`）内部主体抽成内部 `acquireNamedMutex(watchStateDir, lockPath, options = {})`，`acquirePushMutex` 保持导出签名与默认行为**逐字节不变**（委托 `acquireNamedMutex(watchStateDir, wakePushLockPathFor(watchStateDir, mode, agent), options)`，所有现有锁测试原样通过）；
   - 新增导出 `acquireConfigMutex(watchStateDir, options = {})`（`{ maxWaitMs = 5000, fsImpl, hooks }`）：锁路径固定 `path.join(wakeDirFor(watchStateDir), 'config-bind.lock')`（所有 agent 共享一把配置锁），复用同一硬链+token+30s stale 隔离机制与 `{ ok, release, reason, code? }` 返回形状。

### 6.4 `doctor.mjs` 只读泛化（JSON 只增键、文本既有格式稳定）

1. `RUNTIME_REQUIRED`（`:54-81`）加入 `'scripts/lib/wake-drivers.mjs'`。
2. `collectWatchers`（`:709-1019`）push 分支统一调 `precheckDriverTarget` + 缓存版 `runtime`（不再在 doctor 自己维护策略 switch）：
   - 在 `collectWatchers` 内保留现有内存 `Map`（`binaryCache`/`threadCache`/`explicitCache`），构造一份 `runtimeCached = { resolveCodexBinary: 带缓存包装(调原 resolveCodexBinary), precheckCodexThread: 带缓存包装(调原 precheckCodexThread), resolveExplicitBinary: 带缓存包装(调 wake.mjs 导出的 resolveExplicitBinary) }`（缓存键：codex binary 保持现有原键数组 JSON 序列化；explicit binary 键 `["explicit", binaryPath ?? "", platform]`；codex thread 键保持现有 `threadId.toLowerCase()`+CODEX_HOME+homeDir；`format-only` 不需要缓存，doctor 只调 `command-argv` 时其 `precheckTarget` 不调用 thread 缓存函数而是纯本地校验，所以 `runtimeCached.precheckCodexThread` 只服务 codex 路径——key 空间天然不串）。
   - `buildWakeSummary` push 分支调 `precheckDriverTarget({ kind, wake: 候选 wake（含 binaryPath/threadId/extraArgs 原值，不在此处预小写 threadId——codex 驱动内部预检自己会 `.toLowerCase()` 与现状 `:1184` 一致，format-only 保留原大小写）, env, homeDir, platform, arch, fsImpl }, runtimeCached)`，直接从返回值取 `resolved`（含 `path`/`tried`）与 `thread`（含 `found`）供 `:818-819` 内部字段与 `wakeReady = resolved.ok && thread.found`（`:923`）消费。注意现有 `:803` 若在 doctor 侧先做了 `threadId.toLowerCase()` 只用于 codex 调用——统一改由 codex `precheckTarget` 内部小写化后，doctor 侧去掉那处预先 `.toLowerCase()` 以保证 format-only 原大小写（codex `precheckTarget` 内部仍 `.toLowerCase()` 所以 codex 行为不变）。
   - `buildWakeSummary` push `wake` 对象（`:820-830`）：`kind` 用真实解析出的 `kind`（不再硬编码 `'codex-queue'`）；既有键 `threadIdPrefix`（`slice(0,8)`）/`binaryReady`（`binaryOk`）/`threadReady`（= `thread.found`，即 `targetReady` 端点维度）/`binaryResolved`（`maskHome`）/`lastWakeAt`/`lastWakeRc`/`lastWakeStatus` 全保留；**只增两键** `targetCheck` 与 `targetVerified`（`precheckStrategy === 'codex-thread'` 时 `targetVerified = thread.found === true`；`format-only` 时恒 `false`——用驱动 `getWakeDriverForKind(kind).precheckStrategy` 读，`doctor` 顶部 import `getWakeDriverForKind` 自 `./lib/wake-drivers.mjs`）。已核实全部 doctor 测试对 `wake` 摘要无 `deepEqual`/`Object.keys` 精确断言。`buildWakeSummary` manual 骨架（`:785-800`）不动。
   - `wakeNotReadyDetail` 签名增第 6 参 `kind`：`wakeNotReadyDetail(mode, agent, resolved, thread, wake, kind)`，两处调用点（`:936`/`:942` 附近，实现时以实际两个调用行为准 grep 全部调用点补齐）传 `wakeKind`。`strategy = getWakeDriverForKind(kind)?.precheckStrategy ?? 'codex-thread'`、`binaryStrategy = getWakeDriverForKind(kind)?.binaryStrategy ?? 'codex'`：`binaryStrategy === 'codex' && strategy === 'codex-thread'` 时原函数体逐字不动（含 `:694-697` `tried` `{source, detail}` 与 `:704` Codex 桌面会话文案）；`binaryStrategy === 'explicit'` 且 binary 未过时输出 `` `WAKE_BINARY_NOT_FOUND（binaryPath: ${maskHome(String(wake?.binaryPath ?? ''))} 不可用；command-argv 需显式可执行 binaryPath，不支持 .cmd/.bat/.ps1）` ``（不拼接未脱敏路径，也不走对象 `tried` 格式化差异）；线程未过且 `strategy === 'format-only'` 时输出 `` `WAKE_THREAD_NOT_FOUND（threadId 格式或驱动参数形态不符合要求）` ``，不走 `:704` 文案。
   - `doctor.mjs:955` `WATCH_UNEXPECTED_WAIT` 消息把写死的 `codex-queue` 改为模板插值 `${wakeKind}`（`wakeKind` 为该身份 `resolveWakeKind` 值；对 `codex-queue` 渲染结果与原文逐字节相同）。已核实 `doctor.mjs:911` 是 manual 分支且文案写 `manual-pending`/`手动` 而非 `codex-queue`（规则：凡 `doctor.mjs` 中把 `codex-queue` 当作所有 push 通用名写进模板文案的位置一律改为插值 `${wakeKind}`；仅描述 codex 专属解析/预检的例子保持原文）。

   - `formatReport` **完全不改**：默认文本与 `--compact` 逐字节一致、行格式、占位行、auditNotes 文案全部不变。`format-only` 的「端点未做存在性核验」通过 `doctor --json` 的 `targetCheck`/`targetVerified` 与 `probe-wake` 呈现，协议明确指引。push 三分支状态矩阵（`push-armed`/`wake-blocked`/`push-failed`/`stopped`/`WATCH_UNCONSUMED`）零改动。
   - 只读约束：只调用纯读 `fs` 与只读 `status` 子进程；不调锁获取函数、不建 `wake/`/`stateDir`；缓存只在内存。既有只读快照测试全部原样跑通。

---

## 7. `probe-wake` 与 `bind-wake` CLI 契约

### 7.1 子命令注册、参数守卫与源码守卫禁区

- `mailbox-watch.mjs` `main` 的子命令集合（`:2253` `new Set([...])`）加 `'probe-wake'`、`'bind-wake'`。
- `KNOWN_FLAGS`（`:1739-1743`）新增：`--thread-id`、`--kind`、`--binary-path`、`--argv-template`、`--extra-args`、`--restart`、`--host`（共 7 个新 flag 名，均已核对与现有 `KNOWN_FLAGS` 无重名；`--host` 仅 `bind-wake` 用于指定 AGENTS host 文本回退）。**`const KNOWN_FLAGS` 声明在全文件保持唯一**。
- `assertKnownFlags` 追加：
  - `--thread-id`、`--kind`、`--binary-path`、`--argv-template`、`--extra-args`、`--host` 这 6 个带值 flag（含各自 `--flag=` 前缀形式）：非 `bind-wake` 出现一律 `fail('WATCH_BAD_ARGS', ...)`；
  - `--restart`：非 `bind-wake` 出现 `--restart` 或 `--restart=`，以及 `bind-wake` 出现 `--restart=` 一律 `WATCH_BAD_ARGS`；
  - **显式允许集校验**（在 `assertKnownFlags` 末尾或子命令解析第一步统一执行）：`probe-wake` 仅允许 `--config`、`--state-dir`、`--work-root`、`--agent`、`--json`；`bind-wake` 仅允许 `--agent`、`--kind`、`--thread-id`、`--binary-path`、`--argv-template`、`--extra-args`、`--state-dir`、`--config`、`--work-root`、`--restart`、`--host`、`--json`。参数中出现**任何不在该子命令允许集内的 `KNOWN_FLAGS` 成员**（或其 `--flag=` 形式）一律 `WATCH_BAD_ARGS`（防止 `probe-wake --force`、`bind-wake --apply` 等混用）。
- **带值 flag 严格取值器 `strictArgValue(args, flagName)`**（模块内部纯函数，只被新子命令用）：扫描 `args`，匹配精确等于 `--name`（取下一个元素为值）或以 `--name=` 开头的项：
  - 同名出现 **>1 次** → `WATCH_BAD_ARGS`（拒绝重复 flag 掩盖）；
  - 分离形式下一个元素缺失或 `value.startsWith('--')` → `WATCH_BAD_ARGS`（防吞掉下一个 flag）；
  - `=` 形式或分离形式得到的值为空串（除明确允许外统一拒绝空串）→ `WATCH_BAD_ARGS`（`--thread-id`/`--kind`/`--agent`/`--binary-path`/`--argv-template`/`--config`/`--state-dir`/`--work-root`/`--host` 均拒空串；`--extra-args` 空串 `'""'` 也会因非合法 JSON 数组而被拒，清空请用 `'[]'`）。
- 分发位置（照 `gc` 范式，绝不用 `process.exit(0)` 以免 Windows 管道截断 stdout）：
  - 在 `assertKnownFlags(args, command)`（`:2256`）之后、`resolveContext`（`:2258`）之前、`gc` 分支（`:2257`）之后插入：
    `if (command === 'probe-wake') return await runProbeWakeCommand(args);`
    `if (command === 'bind-wake') return await runBindWakeCommand(args, { spawnSyncImpl: spawnSync });`（`runBindWakeCommand(args, options = {})` 导出供单测直接调用；`main` 显式传真实 `spawnSync` 作为默认，函数签名默认 `const spawnImpl = options.spawnSyncImpl ?? spawnSync`——单测在进程内直接 `await assert.rejects(runBindWakeCommand(args, { spawnSyncImpl: fake }))` 并断言 error.code，真实 CLI 子进程测试再验证 stderr `watch_error=` 格式；`fail()` 在函数内抛错，`process.stdout.write` 只在全部步骤成功后的最后一步执行，因此失败路径 stdout 必然为空）
  - `main` 尾部是 `main().then((code) => { process.exitCode = code; }, (error) => { ... process.exitCode = 1; })`（`:2832-2841`）：因此成功路径 `runProbeWakeCommand`/`runBindWakeCommand` 内部 `process.stdout.write(JSON.stringify(result, null, 2) + '\n')` 后 `return 0`，由 `main` 的 Promise resolve 设 `process.exitCode = 0`，stdout 缓冲由 Node 正常 flush，绝不落回默认 `run` worker。失败一律 `fail(code, message)` 抛出，由顶层 catch 输出 stderr `watch_error=<code>\n<message>\n` 并设退出码 1（失败路径**从不写 stdout**，`stdout === ''`）。`probe-wake` 探测成功即使发现成员异常也返回 `0`（advisory 不用退出码报警）；`bind-wake` 只有实际成功（`switched`/`bound`/`unchanged`）才返回 `0`，任何拒绝/失败抛错退出 `1`。
- **辅助函数放置与全文件源码字面量禁区**（已逐条对照 `watcher-review.test.mjs` 全部 8 处源码守卫测试）：
  - 新辅助函数统一定义在 `const KNOWN_FLAGS` 之后（建议放在 `assertKnownFlags`/`resolveContext` 之后、或文件后部 `runGcCommand` 附近模块级区域——注意**不要**放进 `runGcCommand` 内部导致长度膨胀难读，放 `runGcCommand` 之后的独立模块函数区即可，只要位于 `main()` 调用语句之前且函数声明提升正常）；分派语句插在 `:2257` 之后，**绝不在** `if (command === 'wait')` 与 `if (command === 'stop')` 之间、`if (command === 'ensure')` 与 `let baselineState;` 之间、或 `\n      if (delivery) {\n` 与 `\n      await sleepUnlessStopped(` 之间插入任何内容。
  - 新增代码（含注释与字符串）**禁止出现以下字面量**（测试断言全文件计数/缺失锁定）：
    - `next: ensureNextHint(sequence, pendingId, pendingSequence)`（全文件须恰 1 处）；
    - `...(await ensureReport(statePath, baselineState`（全文件须恰 3 处）；
    - `writeHandoverMarker(`（全文件须恰 2 处——连注释/字符串里也不能多写这个带括号的串）；
    - `readHandoverMarker`、`waitForSuccessor(`（全文件须为 0）；
    - `await writeHandoverMarker(stateDir, mode, agent);`（换代顺序测试用锚点）；
    - 在 `const KNOWN_FLAGS` 之前/附近 helper 区不得出现 `if (command === 'wait')`、`if (command === 'stop')`、`if (command === 'ensure')`、`let baselineState;`（因为 `const KNOWN_FLAGS` 若提前出现会改变切片边界；我们的函数都放在真 `const KNOWN_FLAGS` 之后，且函数内也不要写出 `if (command === 'wait')` 这类串——用 `switch` 或对象表或判断 `sub` 变量名如 `if (sub === 'wait')` 天然避开！新子命令 helper 内判断子命令统一用 `sub` 变量，杜绝与 `command` 切片锚点撞车）。

### 7.2 共同解析规则（`configPath`、BOM、本机 executor、路径边界）

- **统一 `configPath` 解析 `resolveProbeBindConfigPath(args, mainRoot)`**（与 `loadTeamworkConfig:456-460` 完全同源、不做 trim）：
  1. `strictArgValue(args, '--config')` 非 null → `path.resolve(value)`（空串已被 `strictArgValue` 拒 `WATCH_BAD_ARGS`）；
  2. 否则 `process.env.TEAMWORK_CONFIG` 为 truthy 非空字符串（不 trim，`loadTeamworkConfig:457` 原样用 `process.env[CONFIG_ENV]`）→ `path.resolve(process.env.TEAMWORK_CONFIG)`；
  3. 否则 `path.join(mainRoot, 'teamwork.config.json')`。得到绝对 `configPath` 后恒以 `loadTeamworkConfig({ mainRoot, explicitPath: configPath })` 加载校验，且所有 `status`/`stop`/`ensure` 子进程**一律显式传 `--config <该绝对 configPath>`** 并删子进程 env `TEAMWORK_CONFIG`，彻底杜绝读写两份不同名册。注意 `bind-wake` 用 `locateMainRoot` 得 `mainRoot` 时若父 shell 带 `GIT_DIR`/`GIT_WORK_TREE` 可能干扰 git 调用——入口在 `locateMainRoot` 调用前后或调用参数中确保 git 子进程不带 `GIT_DIR`/`GIT_WORK_TREE` 且带 `GIT_OPTIONAL_LOCKS=0`（`locateMainRoot` 内部用本文件 `git()` 同步只读命令；测试 16 断言 `.git/index` 字节与 `mtimeMs` 前后不变，不强断言整个 `.git` 目录所有 mtime 元数据）。
- `mainRoot` 定位：起点 = `strictArgValue(args, '--work-root')` 或 `process.cwd()`，调 `locateMainRoot(startDir)`。`stateDir` = `strictArgValue(args, '--state-dir')`（`path.resolve`）或 `path.resolve(mainRoot, config.stateDir, 'mailbox-watch')`（与 `resolveContext:1810` 一致）。
- **原始 JSON 读取**：`JSON.parse(stripBom(fsSync.readFileSync(configPath, 'utf8')))`（`stripBom` 从 `teamwork-config.mjs` import；同步读写统一用 `fsSync`）。回写统一 `JSON.stringify(prospectiveRaw, null, 2) + '\n'`（**无 BOM、LF、2 空格缩进，与 `init.mjs:3251-3252` 一致**；写回时归一化原 BOM/CRLF/缩进，协议与测试明示；`unchanged` 短路绝不重写、保持原字节与 mtime）。
- **本机机器域与目标 agent 解析（flat 与联邦统一）**：新增纯辅助（放 `teamwork-config.mjs` 导出或直接内部基于已导出的 `machineForHost`/`machinesOf` 组合）`resolveLocalMachineScope(config, { host = os.hostname() } = {})`：返回 `{ federated: boolean, localMachine: object | null, localAgents: Agent[], localExecutors: Agent[], remoteExecutorsInLocalScope: Agent[] }`——
  - 本机 host 判定**固定用 `os.hostname()` 显式传入**（或传 `{}` env 使 `currentHost({})` 落 `os.hostname()`，**绝不读 `TEAMWORK_HOST`**）；`hostKey` 规范化比较与 `doctor.mjs:1005` 同源；`federated = isFederated(config)`（或 `machines` 非空），**flat 时 `localMachine` 直接取 `machinesOf(config)[0]`（不做 host 匹配，`localMachine.host` 为 null 属正常）**；仅**联邦**时 `localMachine` 为 `machinesOf(config)` 中 `hostKey(machine.host) === hostKey(localHost)` 的那个机器域对象（与 `doctor` 取本机机器域同函数同源）；`localAgents` = flat 时 `config.agents`、联邦时 `localMachine.agents`（**不含其它机器域成员**）；`localExecutors` = `localAgents.filter(role==='executor' 且非 remote)`；`remoteExecutorsInLocalScope` = `localAgents` 中 `role==='executor'` 但带 `host` 且 `hostKey(host)!==hostKey(localHost)` 的远端执行者。若联邦 `localMachine` 为 null（本机 host 未在 `machines` 登记）：`probe-wake` 不带 `--agent` 时报 `fail('WAKE_PROBE_CONFIG_INVALID', '本机 host 未在 machines 中登记，无法确定本机机器域')`（**绝不返回假空 `items:[]`**），带 `--agent` 或 `bind-wake` 报 `WATCH_BAD_ARGS`。
  - **`bind-wake` 原始写回定位**（在配置锁内对最新 `raw` 执行）`locateRawWriteSlot(raw, validatedConfig, localScope, agentId)`：
    - 写回容器数组 `rawList`：flat 时 = `raw.agents`（`localMachineIndex = -1`）；联邦时 = `raw.machines[mIdx].agents`（`mIdx` 为 `raw.machines` 中 `id === localScope.localMachine.id` 的唯一索引，找不到或重复 >1 个同 id → `WAKE_BIND_CONFIG_INVALID`；`raw` 的 `machines` 数组与 `raw.agents` 同时存在或形状非法导致 `validateTeamworkConfig` 拒绝时自然在配置校验步报 `WAKE_BIND_CONFIG_INVALID`）。
    - 在 `rawList` 中筛 `item && item.id === agentId`：0 条 → **`WATCH_BAD_ARGS`**（未知/不属于本机机器域的 agent，与 §7.4.6 表和测试 18 统一）；>1 条重复 id → **`WAKE_BIND_CONFIG_INVALID`**（原始重复条目歧义，在跑 `validateTeamworkConfig(prospectiveRaw)` 之前判）；命中条 `role !== 'executor'` 或不在 `localScope.localExecutors` → **`WATCH_BAD_ARGS`**（coordinator/subagent/非本机 executor）。
  - **路径位置边界**：`configPath` 相对 `mainRoot` 的 `rel = path.relative(mainRoot, configPath)`：若 `rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)` → `WAKE_BIND_CONFIG_INVALID`（防 `rel.startsWith('..')` 误伤正常文件名，防越出主仓把 `AGENTS.md` 写串仓）。

### 7.3 `probe-wake` 只读探测契约

#### 7.3.1 参数与错误
- 允许 flags：`--config`、`--state-dir`、`--work-root`、`--agent`、`--json`（严格取值器与允许集守卫见 §7.1）。`--agent` 在此是**查询过滤参数**（不是身份声明，主脑在主树传 `--agent <成员>` 合法）。
- 配置加载或 `validateTeamworkConfig` 失败 → `fail('WAKE_PROBE_CONFIG_INVALID', msg)`；`locateMainRoot` 失败按原有 `locateMainRoot` 错误码；参数问题一律 `WATCH_BAD_ARGS`。

#### 7.3.2 严格只读实现
- **绝不调用** `acquirePushMutex`/`acquireConfigMutex`、绝不调用 `cleanupRecordsBestEffort`、绝不创建 `stateDir`/`wake/` 目录或写文件；`listWakeRecordsReadOnly`（§6.3.7）只读。
- 每个本机 executor 跑一次只读 `status` 子进程（`status` 分支本身零写盘，`readWorkerLockWithRetry`/`readWaitPresences`/`readHandoverState` 均纯读，已有 `watcher-review:2414`/`integration-review:4989` 证明不建 `stateDir`/`wake/`）：
  - 为避免异步 `spawn` 子进程句柄/超时孤儿问题，采用**顺序 `spawnSync`（并发度 1，逐成员执行，全部回收后输出）**。典型本机 1–6 个 executor 约 1–3s，成员多时最多数秒，作为按需 advisory 探测完全可接受且实现最简单可靠；
  - 调用精确参数与选项（对齐并严于 `doctor.mjs:98-121,841-842`）：
    `spawnSync(process.execPath, [watchScriptAbs, 'status', '--mode', 'task', '--state-dir', stateDir, '--config', configPath, '--agent', agentId], { cwd: mainRoot, env: cleanSubprocessEnv({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', TEAMWORK_WATCH_NO_REARM: '1' }), encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true })`
    （`cleanSubprocessEnv` 从 `init.mjs` import，白名单剔除 `GIT_DIR`/`GIT_WORK_TREE`/`NODE_OPTIONS`/`TEAMWORK_*`/`CODEX_HOME` 等污染；`status` 不需要 `CODEX_HOME`；`--config` 恒传绝对 `configPath`）。
  - `status` 退出码非 0、超时/信号异常或 `JSON.parse` 失败时该项 `runtime` 写固定 5 键 `{ workerRunning: null, waitObserved: null, aliveWaitCount: null, statusOk: false, error: <stderr/stdout 截断 200 字符的单行摘要> }`，继续探测其余成员，整体退出码仍 `0`。成功时：`workerRunning = json.running === true`；在 `json.waitPresences`（数组，元素含 `mode/agent/alive`）过滤 `mode==='task' && agent===agentId` 后 `aliveCount` = `filter(p => p.alive === true).length`，`waitObserved = aliveCount > 0`、`aliveWaitCount = aliveCount`、`statusOk: true`、`error: null`。

#### 7.3.3 存活 wait 进程检测（不看心跳新鲜度，供互锁纯函数）
- 模块内部新增 `async function readWaitPresencesWithPid(stateDir)`（**不改动现有 `readWaitPresences`**，从而 `status` JSON 的 `waitPresences` 结构完全不变）：复用同一 `PRESENCE_NAME` 文件名与内容自洽校验逻辑（把 `readWaitPresences` 主体抽成带 `extraFields` 的内部辅助或复制同规则循环——为避免两处规则漂移，把 `readWaitPresences(stateDir, options = {})` 加一个**默认 false** 的可选第 2 参 `options.withPidAlive === true` 时在每个返回对象上**只增一个键** `pidAlive: pidAlive(pid)`；默认无第 2 参时返回对象键与现状**逐键一致**，`status` 调用 `readWaitPresences(stateDir)` 不传第 2 参故零变化）。`pidAlive` 只调用同文件现成的 `pidAlive(pid)` OS 活性函数（`process.kill(pid, 0)` 类实现，只读不发信号）。
- `probe-wake` 与 `bind-wake` 在计算 `evaluateLayerSwitchBlockers` 时**都使用 `await readWaitPresences(stateDir, { withPidAlive: true })`**（因此 `waitPresences` 同时有 `alive` 和 `pidAlive`，满足 §4.1 的 `p.alive || p.pidAlive` 判定）；而 `runtime.waitObserved`/`aliveWaitCount` 仍按 `status` 的标准 `alive` 口径，两者语义在协议分别写明（`status` 口径 = 活跃心跳 presence；切换互锁口径 = OS pid 存活即阻断，更保守防休眠唤醒双通道）。

#### 7.3.4 `probe-wake` stdout JSON schema（无时间戳，同状态两次输出逐字节一致）
顶层固定键：
`{ status: 'ok', readOnly: true, mainRoot, configPath, stateDir, probed: items.length, items: [...], skipped: [{ agent, reason: 'non-local-executor' }] }`（`items` 与 `skipped` 均按 `agent` 字典序；`skipped` 无元素时为 `[]`）。

每个 `item` 固定键（顺序固定）：
```
{
  agent, mode: 'task',
  current: { kind, category, backend, waitExpected, explicit, threadIdPrefix }, // threadIdPrefix 为当前 agent.wake?.threadId 前 8 字符或 null；explicit = Boolean(validatedAgent.wake)
  runtime: { workerRunning, waitObserved, aliveWaitCount, statusOk, error },
  health: null | { binaryReady, binaryPath, threadIdPrefix, targetCheck, targetReady, targetVerified }, // binaryPath 经 maskHome 脱敏；仅 current.category==='push' 非 null
  switchPreview: {
    'session-wait': { allowed, blockers },
    'manual-pending': { allowed, blockers },
    'codex-queue': { allowed, blockers },
    'command-argv': { allowed, blockers }
  },
  capabilities: [ /* 固定顺序 ['session-wait','manual-pending','codex-queue','command-argv'] 4 项 */ ],
  advisory: { recommendedKind, recommendedCategory, keepCurrent, reasonCode, reason, fallbackKind, upgradeOptions, nextCommands }
}
```
- `switchPreview` 每项计算：`allowed = blockers.length === 0`，`blockers` 用 `evaluateLayerSwitchBlockers`（`currentKind` 为当前生效 kind、`targetKind` 为该候选 kind、`currentCategory`/`targetCategory` 取自 `WAKE_KIND_META`、`targetWaitExpected` 取 `WAKE_KIND_META[targetKind].waitExpected`、`wakeRecords`/`recordsUnreadableCount` 取 `listWakeRecordsReadOnly(stateDir)`、`waitPresences` 取 `await readWaitPresences(stateDir, { withPidAlive: true })`、`timeoutMs` 取当前 `agent.wake?.timeoutMs ?? 15000`、`inflightGraceMs` 15000、`now` 为该成员 4 个候选共用的同一个 `Date.now()`）。对 `session-wait`/`manual-pending` 候选 `targetWaitExpected` 分别为 `true`/`false`。 注意 `switchPreview` 只反映共享互锁 blockers，不反映 `bind-wake` 额外的「运行中 worker 须先停/`--restart`」运行时门禁；主脑见 `runtime.workerRunning === true` 时涉及 push 的切换直接选用带 `--restart` 的建议命令即可（协议写明两者关系）。
- `capabilities` 4 项，每项固定键 `{ kind, category, driver, hostCapable, needsEndpointSelfReport, requiresExplicitBinaryPath, currentlyBound, detail }`：
  - `session-wait`（`category:'session-wait'`）与 `manual-pending`（`category:'manual'`）：`driver:null`、`hostCapable:true`、`needsEndpointSelfReport:false`、`requiresExplicitBinaryPath:false`、`currentlyBound = (current.kind === kind)`、`detail` 固定短说明。
  - push 两项：`driver` 等于驱动 id、`category:'push'`、`needsEndpointSelfReport:true`、`requiresExplicitBinaryPath` 取 `driver.probeCapabilities().requiresExplicitBinaryPath`：
    - `codex-queue`：用 `probeDriverCapabilities('codex-queue', { wake: current.kind === 'codex-queue' && currentAgent.wake?.binaryPath ? { binaryPath: currentAgent.wake.binaryPath } : {} , env })` 探测宿主 binary（当前已配 `binaryPath` 时尊重它，未配时 `{}` 走五源宿主解析；`env` 传 `{ ...process.env }` 以保留真实 `CODEX_HOME`/MSIX/PATH 探测能力——注意这里**只读文件系统不 spawn 二进制**，`TEAMWORK_HOST` 等不影响 binary 解析）。`hostCapable = binaryReady`；`detail` 为固定文案模板（宿主 binary 可用但未绑定时注明「宿主二进制可用；仍需成员自报 threadId 经 bind-wake 绑定」，不可用时注明五源未命中）。**绝不列出目录里发现的候选 threadId**。
    - `command-argv`：仅当当前成员 `currentAgent.wake?.kind === 'command-argv'` 已配 `binaryPath` 时以该 `binaryPath` 调 `probeDriverCapabilities('command-argv', ...)` 得 `binaryReady` 作为 `hostCapable`；未配置时 `hostCapable: false`、`detail` 固定说明「需在名册提供显式绝对 binaryPath 与 argvTemplate，框架不扫 PATH 猜任意工具」。`currentlyBound = current.kind === kind`。
- `probeDriverCapabilities(kind, { wake = {}, env } = {})`（`wake.mjs` 导出纯只读函数）：内部复用 `precheckDriverTarget`（binary 与端点一次算完）并映射为固定键对象：
  `{ kind, driver, category, push, static: driver.probeCapabilities(), binaryStrategy, precheckStrategy, binaryReady, binaryPath, threadIdPrefix, targetCheck, targetReady, targetVerified, threadVia }`（非 push kind 返回 `{ kind: kind ?? null, driver: null, category: WAKE_KIND_META[kind]?.category ?? null, push: false }`——调用方只对 push 调用本函数，或内部处理非 push 早退，测试按契约断言）。其中 `binaryPath` 原始值返回，由 `probe-wake`/`doctor` 各自用 `maskHome` 脱敏后输出。
- `advisory` 确定性规则（`keepCurrent` 在 v0.7.1 **恒为 `true`**，因为框架运行期与建议器都不自动违背名册改层）：
  - `explicit === true`（显式配了 `wake`）：
    - `recommendedKind = current.kind`、`recommendedCategory = current.category`。
    - `current.category === 'push'` 且 `!(health.binaryReady && health.targetReady)`（整体预检未过）：`reasonCode = 'explicit-push-not-ready'`、`fallbackKind = 'session-wait'`、`reason` 说明名册优先不自动换层+预检未过。
    - 其余：`reasonCode` = push 且 ready 时 `'explicit-push-ready'`、`category==='manual'` 时 `'explicit-manual-pending'`、否则 `'explicit-session-wait'`；`fallbackKind = current.kind`。
  - `explicit === false`：`recommendedKind = 'session-wait'`、`recommendedCategory = 'session-wait'`、`reasonCode = 'unconfigured-default-session-wait'`、`fallbackKind = 'session-wait'`、`reason` 固定说明未显式配置默认 session-wait。
  - `upgradeOptions`：**仅当** `current.kind !== 'codex-queue'` 且 `capabilities` 中 `codex-queue` 的 `hostCapable === true` 时为 `[{ kind: 'codex-queue', driver: 'codex-queue', binaryReady: true, blockedBy: switchPreview['codex-queue'].blockers, prerequisite: '成员会话自报 threadId，并用 bind-wake --kind codex-queue --thread-id <THREAD_ID> 绑定' }]`，否则 `[]`（`command-argv` 不进自动 upgradeOptions，配置方法在协议/SOP 说明）。`upgradeOptions` 元素键顺序固定。
  - `nextCommands`（字符串数组；所有生成命令中的 `<scriptAbs>`/`<configPath>`/`<stateDir>`/`<mainRoot>` 均替换为真实绝对路径并用双引号 `"..."` 包裹；threadId 占位统一为字面量 `<THREAD_ID>`；所有 `probe-wake`/`bind-wake`/`status`/`stop`/`ensure` 生成命令统一带 `--work-root "<mainRoot>"` 以便从任意 cwd 执行）：
    1. 若 `upgradeOptions` 非空且 `switchPreview['codex-queue'].blockers` 非空：先放一条明确解除 blocker 的说明文本（含具体 blockers，说明需先结束会话 `wait` 进程或等在途 push 完结）；
    2. 若 `upgradeOptions` 非空：放可执行绑定命令 `node "<watchScriptAbs>" bind-wake --agent <agent> --kind codex-queue --thread-id <THREAD_ID> --config "<configPath>" --state-dir "<stateDir>" --work-root "<mainRoot>" --restart`（带 `--restart` 使 worker 立即加载新配置）；
    3. 若 `fallbackKind !== current.kind`（显式 push 异常参考回退）：放可执行回切命令 `node "<watchScriptAbs>" bind-wake --agent <agent> --kind session-wait --config "<configPath>" --state-dir "<stateDir>" --work-root "<mainRoot>" --restart`；
    4. 若以上三条都没有产出任何命令：放一条可执行状态核对命令 `node "<watchScriptAbs>" status --mode task --agent <agent> --state-dir "<stateDir>" --config "<configPath>" --work-root "<mainRoot>"`（保证 `nextCommands` 恒非空且含至少一条真实存在的可执行命令）。

### 7.4 `bind-wake` 参数、锁顺序与防丢失更新事务（核心）

#### 7.4.1 参数规则（纯语法预检未过一律 `WATCH_BAD_ARGS`）

- 允许 flags（严格允许集，其它 `KNOWN_FLAGS` 一律 `WATCH_BAD_ARGS`）：`--agent`、`--kind`、`--thread-id`、`--binary-path`、`--argv-template`、`--extra-args`、`--state-dir`、`--config`、`--work-root`、`--restart`、`--host`、`--json`。
- `strictArgValue`（带值 flag）：同名重复 >1 次拒绝、缺值或下值以 `--` 开头拒绝、值为空串拒绝（`--extra-args` 传 `'""'` 或空串也会因非数组 JSON 拒绝，清空用 `'[]'`）。布尔 `--restart` 与 `--json` 禁止 `--restart=`/`--json=`（出现一律 `WATCH_BAD_ARGS`）。
- 条件规则：
  - `--agent`、`--kind` 必填非空；`--kind` 必须在 `WAKE_KIND_META` 且属于 `['session-wait','manual-pending','codex-queue','command-argv']`。
  - `--thread-id`：push kind 必填非空；非 push kind 携带 `--thread-id`/`--binary-path`/`--argv-template`/`--extra-args` 任一即 `WATCH_BAD_ARGS`。
  - `--binary-path`：仅 push 允许。值精确等于 `'auto'` 时仅 `codex-queue` 合法（语义 = 不写 `binaryPath` 键，回五源自动解析）；`command-argv` 传 `'auto'` 报 `WATCH_BAD_ARGS`。其余非空字符串为路径值。
  - `--argv-template`：仅 `kind === 'command-argv'` 允许；值须 `JSON.parse` 成功且为数组（失败/非数组 `WATCH_BAD_ARGS`；元素规则交 `validateConfig` 报 `WAKE_BIND_CONFIG_INVALID`）。
  - `--extra-args`：仅 push 允许；值须 `JSON.parse` 成功且为数组（元素规则交 `validateConfig`；传 `'[]'` 显式清空 `extraArgs`）。
  - `--host`：可选。值必须匹配 `HOST_TEXT_RE = /^[^\s\u0000-\u001f\u007f-\u009f\u2028\u2029*]{1,255}$/`（不含任何空白/控制字符/U+2028/U+2029/`*`，1..255 字符，天然防换行注入 AGENTS 标记与往返提取失败）；不匹配 → `WATCH_BAD_ARGS`。`--host` 只作 AGENTS 文本 host 回退，**不改写名册 `coordinator.host`/`machines[].host` 字段**。

#### 7.4.2 锁设计、锁顺序与外部写者约定

- 两把文件互斥锁，固定获取顺序：**① 全局配置锁 `acquireConfigMutex(stateDir, { maxWaitMs: 5000 })`（`wake/config-bind.lock`）→ ② 本身份 push 锁 `acquirePushMutex(stateDir, 'task', agentId, { maxWaitMs: 2000 })`**（两者都复用 `acquireNamedMutex` 硬链+token+30s stale 机制）。释放严格逆序（先 push.lock 后 config-bind.lock），`releaseLocks()` 幂等可重复调用。
- 所有 push 路径只获取自己的 `push.lock`、**永不获取 `config-bind.lock`** → 锁序图单向无环。不同 `bind-wake`（即使改不同 agent）因共享 `config-bind.lock` 而串行执行读-改-写，杜绝跨 agent 覆盖丢更新。
- 锁内规则：不 spawn/exec 任何子进程、不跑 `stop`/`ensure`；只做本地 fs 读写与预检（`fsSync` 同步读写与本地只读 `await readWaitPresences` 均允许，无跨进程锁等待循环）。`stop`（预停）在所有锁获取**之前**执行，`ensure`（写后启动/恢复）在**两把锁全部释放之后**执行。
- `config-bind.lock` 的锁获取失败 reason 映射与 push 锁一致：`lock_busy`/`lock_lost` → `WAKE_LAYER_SWITCH_BLOCKED`（message 含 `WAKE_SWITCH_CONFIG_LOCK_BUSY`）；`lock_corrupt` → `WAKE_BIND_WRITE_FAILED`（message 含 `WAKE_SWITCH_CONFIG_LOCK_CORRUPT`）；其它/`lock_error` → `WAKE_BIND_WRITE_FAILED`（message 含 `WAKE_SWITCH_CONFIG_LOCK_ERROR`）。`push.lock` 对应映射到 `WAKE_SWITCH_PUSH_LOCK_BUSY`（`WAKE_LAYER_SWITCH_BLOCKED`）与 `WAKE_SWITCH_PUSH_LOCK_CORRUPT`/`WAKE_SWITCH_PUSH_LOCK_ERROR`（`WAKE_BIND_WRITE_FAILED`）。锁失败发生在获取配置锁失败时（push.lock 未获取）或 push.lock 失败时（配置锁已在 `finally` 释放后），外层统一 catch 都会先释放全部已持锁再按 §7.4.5 恢复预停 worker。
- 外部写者约定：协议注明不要并发跑 `init` 或手工保存名册与 `bind-wake`；锁内另做 `configRawText` 内容 CAS 复核（见 §7.4.3 步骤 8）。`config-bind.lock` 若因进程被强杀留下超 30s `.stale.`/`.release.` 隔离副本，不纳入 v0.7.1 自动 `gc`（避免改动 `gc` 精确候选测试），协议注明由 doctor 锁残留观测提示与人工核查清理。 CAS 仅收窄外部写窗口，不能替代「不与 `init`/手编并发」约定。崩溃强杀若留下 `<config/AGENTS>.<pid>.<uuid>.tmp` 孤儿 tmp（位于 `mainRoot` 而非 `stateDir`），不在 `stateDir` 自动 `gc` 范围内，协议注明人工核查清理。

#### 7.4.3 完整执行流程（`runBindWakeCommand` 单一外层 `try/catch/finally` 状态机）

`runBindWakeCommand(args, options = {})` 导出（供 CLI 与进程内单测调用）：
- `spawnImpl = options.spawnSyncImpl ?? spawnSync`（由 `runBindWakeCommand` 取出后作为参数传给预停/恢复/`ensure` 辅助函数，所有子进程调用只走 `spawnImpl`）。
- `writeOut = options.stdoutWrite ?? ((text) => process.stdout.write(text))`：只在函数**所有步骤成功后**最后一步执行一次 `writeOut(JSON.stringify(result, null, 2) + '\n')`，随后返回 `0`（CLI `main` 分派为 `return await runBindWakeCommand(args)`）。任何失败在写 `writeOut` 前 throw，`stdout` 严格为空；`main().then(code => process.exitCode = code, err => { ... })` 打印首行 `watch_error=<err.code>` 次行 `err.message` 并设退出码 1，绝不 `process.exit(0)`。
- 预停等待预算 `stopBudgetMs`：`options.stopWaitMs` 为整数且在 `[50, 15000]` 时优先用（仅供进程内单测 DI，不进 CLI flags）；否则读 `process.env.TEAMWORK_BIND_STOP_WAIT_MS`（严格整数 `[200,15000]`，越界忽略）默认 `15000`（协议登记 env 用途）。

**状态标记变量**（在外层 `try` **之前**初始化（步骤 0 纯参数/路径解析可在 `try` 外；**紧接快路径判断之后、Phase 2 预停调用 `stop` 之前开启唯一外层 `try { ... } catch (err) { releaseLocks(); ...恢复...; throw err; } finally { releaseLocks(); }`**））：`configLock = null`、`pushLock = null`、`preStoppedForRestore = false`（我们已确认 worker 停止且尚未恢复/未确认新 worker 接管）、`configWritten = false`、`restoreRan = false`、`workerRunningAtStart = false`（Phase 1 读到的命令开始/预停前 worker 运行状态）。`releaseLocks()` 幂等释放 `pushLock?.release?.()` 与 `configLock?.release?.()`（各自包 try/catch）并置 null。 进程内单测文件注入：函数支持 `const fsIO = options.fsImpl ?? fsSync`（`commitBindWakeFiles` 的 `fsImpl`、锁内文件读/CAS 检查、stop 标记清理均走该 `fsIO`，默认真实 `fsSync`），并额外导出内部恢复辅助便于直接单测。

步骤：
0. **Phase 0–1（锁外）**：§7.4.1 纯语法预检 → 解析 `mainRoot`/`configPath`/`stateDir`/`rel` 边界（§7.2）→ 读并 `stripBom` 解析 `raw`（失败 `WAKE_BIND_CONFIG_INVALID`）与 `loadTeamworkConfig({ mainRoot, explicitPath: configPath })`（抛错 `WAKE_BIND_CONFIG_INVALID`）→ `localScope = resolveLocalMachineScope(config, { host: os.hostname() })`（联邦本机未登记：报 `WATCH_BAD_ARGS`）→ 初次 `locateRawWriteSlot` 与目标校验（0 条 `WATCH_BAD_ARGS`、>1 条 `WAKE_BIND_CONFIG_INVALID`、非 executor/非本机 `WATCH_BAD_ARGS`）→ 计算 `workerRunningAtStart = safeReadWorkerRunning(stateDir, agentId)`（包装 `readWorkerLock`：返回 `.running === true`；若锁文件存在但读/解析损坏抛错则保守返回 `true`；ENOENT 无锁文件返回 `false`——内部用 `fsSync.existsSync(lockPathFor(...))` 区分）。
1. **Phase 1 候选构建与乐观 `unchanged` 快路径（仅 `!restartFlag` 时）**：按 §7.4.4 由当前 `raw` 构建 `rawWake` 与 `prospectiveRaw`（深拷贝 `JSON.parse(JSON.stringify(raw))`），`validateTeamworkConfig`（失败 `WAKE_BIND_CONFIG_INVALID`）得 `prospectiveConfig`；计算规范化 `changed`（定义：`JSON.stringify(currentValidatedAgent.wake ?? { kind: 'session-wait' }) !== JSON.stringify(prospectiveValidatedAgent.wake ?? { kind: 'session-wait' })`——因此未配置 `wake` 的成员执行 `--kind session-wait` 视为语义无变化 `changed:false`，不重写名册使配置变成显式键；协议写明此规则）。若 `changed === false && !restartFlag`：运行只读 `precheckDriverTarget`（若 `nextKind` 为 push，纯 fs 读取零写盘）填真实 `targetCheck`/`targetVerified`/`warnings:[]`（非 push `targetCheck:null, targetVerified:null`），直接 `writeOut` 返回 `status:'unchanged'` JSON（`agentsUpdated:false`、`workerRestartRequired:false`、`restart:null`、`nextCommands:[]`、`wakePlanBefore` 与 `wakePlanAfter` 相等、`workerRunningBefore` 取步骤 0 的 `workerRunningAtStart`）并 `return 0`。**该快路径只读不写、不取锁**，故即使并发另有写者也不造成丢更新。若 `restartFlag` 为 true 即使配置内容相同也**不**走此快路径，继续走 Phase 2 预停与重启流程（保证 `bind-wake --restart` 永远把运行中的旧内存 worker 重启到新配置）。
2. **Phase 2 预停（仅当 `restartFlag` 且未在步骤 1 快路径返回；**此步骤已在步骤 1 后开启的外层 `try` 之内**，因此预停阶段的任何 `fail`/抛错都会进入外层 `catch` 执行恢复与锁释放）**：
   - 调 `spawnImpl` 执行 `stop`（完整参数与 env 见 §7.5.1）。检查 `stop` 结果并轮询 `readWorkerLock`（100ms 间隔、总预算 `stopBudgetMs`）：
     - 若 `stop` 非 0：仅当 `workerRunningAtStart === true` 且此刻 `safeReadWorkerRunning` 已为 false 时置 `preStoppedForRestore = true`（原本在跑、被我们停下了——抛错进外层 catch 触发一次 `ensure` 恢复；原本无 worker 时**不置 true**并在抛前直接 `rmSync(stopPathFor(...), {force:true})` 清掉本次 stop 标记，不跑恢复助手），再 `fail('WAKE_BIND_RESTART_FAILED', '预停 stop 失败，配置未变更、未写入：...')`。若 `stop` 非 0 且 worker 仍在 running：`preStoppedForRestore` 保持 false，直接抛错（配置未写、worker 未停，不做多余操作）。
     - 若 `stop` 成功但轮询预算内未达 `running:false`：若此刻 `workerRunningAtStart === true && safeReadWorkerRunning === false` 置 `preStoppedForRestore = true`（刚超时时恰好停下，交 catch 恢复）；再 `fail('WAKE_BIND_RESTART_FAILED', '预停等待 worker 退出超时，配置未变更、未写入（stop 标记已写入，旧 worker 可能稍后自行退出，重试前请查 status）...')`。若 worker 仍 running 则 `preStoppedForRestore` 保持 false（worker 后续会按 stop 标记自行退出，message 已说明）。
   - 正常确认 `running:false` 后置 `preStoppedForRestore = true` 继续。
3. **获取两把锁（在已进入的外层 `try` 块内获取；任何失败抛错均由外层 catch 先 `releaseLocks()` 再执行恢复）**：`configLockRes = acquireConfigMutex(stateDir, { maxWaitMs: 5000 })`，`!configLockRes.ok` 按 §7.4.2 映射 `fail(...)`；成功把带 `.release` 的对象赋给 `configLock`。随后 `pushLockRes = acquirePushMutex(stateDir, 'task', agentId, { maxWaitMs: 2000 })`，`!pushLockRes.ok` 按 §7.4.2 映射 `fail(...)`，成功赋给 `pushLock`。

4. **锁内重读与重建（防丢更新核心）**：在双锁内用 `fsIO.readFileSync(configPath, 'utf8')` 读取**精确字符串 `configRawText`**（供步骤 8 CAS 比对）并 `JSON.parse(stripBom(configRawText))` 得 `freshRaw`；先对 `freshRaw` 跑 `validateTeamworkConfig` 确认基线配置本身合法（失败 `WAKE_BIND_CONFIG_INVALID`）得 `freshCurrentConfig` 与 `localScope`/`localExecutors`；在 `freshRaw` 上重跑 `locateRawWriteSlot`（0 条 `WATCH_BAD_ARGS`、>1 条 `WAKE_BIND_CONFIG_INVALID`、非 executor/非本机 `WATCH_BAD_ARGS`）。按 §7.4.4 从 `freshRaw` 与 fresh `oldRawWake` 构造 `rawWake` 与 `prospectiveRaw`（深拷贝用 `JSON.parse(JSON.stringify(freshRaw))`），`validateTeamworkConfig(prospectiveRaw)`（失败 `WAKE_BIND_CONFIG_INVALID`）得 `prospectiveConfig`。
5. **锁内最新状态计算**：先显式定义 `prospectiveWake = agentById(prospectiveConfig, agentId)?.wake ?? null` 与 `machineId = localScope.federated ? localScope.localMachine.id : null`（与 `init.mjs` 本机 `targetSection.id ?? null` 一致）；再算 `previousKind = resolveWakeKind(freshCurrentConfig, 'task', agentId)`、`nextKind = resolveWakeKind(prospectiveConfig, 'task', agentId)`；断言 `nextKind === rawWake.kind` 且 `resolveWaitExpected(prospectiveConfig, 'task', agentId) === WAKE_KIND_META[nextKind].waitExpected`（否则 `WAKE_BIND_CONFIG_INVALID`）。计算 `previousCategory`/`nextCategory`/`nextWaitExpected`（取 `WAKE_KIND_META`）、`wakePlanBefore = computeWakePlan(freshCurrentConfig)`、`wakePlanAfter = computeWakePlan(prospectiveConfig)`、`changed`（同步骤 1 规范化比较公式），以及锁内最新 `workerRunningNow = safeReadWorkerRunning(stateDir, agentId)`。
   - 若锁内 `changed === false`：先 `releaseLocks()` 释放两把锁；若 `restartFlag`（前面已执行预停或原本无 worker）则 `const ensureRes = runEnsureForRestart(spawnImpl, { watchScriptAbs, agentId, stateDir, configPath, mainRoot, restartEnv })` 执行一次（锁外）：成功（`ensureRes.ok === true`，三类成功 status 之一）则置 `preStoppedForRestore = false`；另在锁内（或释放锁后写返回前，纯只读）对 push `nextKind` 跑一次只读 `precheckDriverTarget` 得快照 `targetCheck`/`targetVerified` 与局部 `warnings` 数组（`nextKind` 非 push 时 `targetCheck:null, targetVerified:null, warnings:[]`；预检不通过时 `targetVerified` 如实取 false 并往 `warnings` push 一句预检未过提示而不阻断 unchanged 返回）→ 输出 `status:'unchanged'` JSON（`changed:false`、`agentsUpdated:false`、`workerRestartRequired:false`、`restart:{ ran:true, stopped:workerRunningAtStart, ensured:true, ensureStatus: ensureRes.status }`、`nextCommands:[]`、`warnings`）并 `return 0`；若 `ensureRes.ok !== true`（`ensure` 失败），构造 `err`（`code = 'WAKE_BIND_RESTART_FAILED'`、`message` 含「配置未变更（unchanged），但 worker 重启/恢复 ensure 失败」与手工 `ensure` 提示、`err.skipWorkerRestore = true`——刚已执行过一次 `ensure`，禁止外层 catch 再跑第二次）后 `throw err`。若 `!restartFlag`：先对 push `nextKind` 跑只读预检快照填 `targetCheck`/`targetVerified`/`warnings` 后直接输出 `unchanged`（`restart:null`、`workerRestartRequired:false`、`nextCommands:[]`）并 `return 0`（`finally` 幂等 `releaseLocks()` 无动作）。所有 `unchanged` 路径 `commitBindWakeFiles` 均不调用，config 与 AGENTS 字节及 mtime 完全不变。
6. **锁内门禁与预检（`changed === true` 路径；任何失败抛 `fail`，config/AGENTS 均未写，外层 catch 统一恢复）**：
   - **worker 门禁**：当 `previousCategory === 'push' || nextCategory === 'push'` 时，**在持有 push.lock 的此刻重读 `workerRunningNow` 并以其为判据**（步骤 5 的值若与此刻不同以最新读为准）：若 `workerRunningNow === true` → `fail('WAKE_LAYER_SWITCH_BLOCKED', 'WAKE_SWITCH_WORKER_STALE：worker 正在运行且持旧配置；涉及 push 的切换须加 --restart（或先手工 stop 待退出后再 bind-wake）' + 若有 `--restart` 预停后被外部拉起的说明)`（外层 catch 释放锁后：若 `preStoppedForRestore` 为 true 会按 §7.4.5 恢复，但恢复函数发现当前 worker 已 running 不会再重复起 worker，只在 note 提示核对运行中 worker 的配置版本）。纯 `session-wait ↔ manual-pending`（两者均非 push）允许 worker 在跑时切换。
   - **共享互锁 blockers**：`evaluateLayerSwitchBlockers`（records 用 `listWakeRecordsReadOnly(stateDir)`、presences 用 `await readWaitPresences(stateDir, { withPidAlive: true })`、`inflightGraceMs: WAKE_INFLIGHT_GRACE_MS`、`timeoutMs` 取当前生效 `wake?.timeoutMs ?? 15000`）→ `blockers.length > 0` 时 `fail('WAKE_LAYER_SWITCH_BLOCKED', blockers.join(', ') + ' ...')`。
   - **push 最终预检**：`nextKind` 为 push 时，对规范化 `prospectiveWake` 调 `precheckDriverTarget({ kind: nextKind, wake: prospectiveWake, env: process.env, fsImpl: fsIO })`（`env` 保留真实 `CODEX_HOME`/PATH 等）：若 `!(precheck.binaryOk && precheck.threadOk) || precheck.errorCode !== null` → `fail(precheck.errorCode ?? 'WAKE_NOT_CONFIGURED', maskHome 后的失败摘要)`。此预检在写盘前完成，后续 `buildArgv` 在 spawn 时不会遇到形态异常。
   - **AGENTS 预渲染**：仅当 `wakePlanBefore` 与 `wakePlanAfter` 的 `hasPush`/`hasManual` 任一不同才计划改 `<mainRoot>/AGENTS.md`，否则 `agentsTextToWrite = null`。需改时：读现有 `AGENTS.md` 内容 `oldAgentsText`（文件不存在记 `oldAgentsExists = false`、`oldAgentsText = '# 仓库工作约定\n'`；存在则 `oldAgentsExists = true` 且先查 `checkAgentsMarkers(oldAgentsText).ok`，不 ok 直接 `fail('WAKE_BIND_AGENTS_MARKERS_INVALID')`）；解析 `host`（§7.4.4 host 链，所有分支均产出通过 `HOST_TEXT_RE` 的非空 host 或抛明确配置错误）；调 `renderFullAgentsForConfig(oldAgentsText, prospectiveConfig, { machineId, host, scriptRel })`（内部若发现坏标记抛带 `code:'WAKE_BIND_AGENTS_MARKERS_INVALID'` 的 Error，外层统一转成同 code `fail`）得 `{ content: nextAgentsText, section }`；`agentsTextToWrite = nextAgentsText !== (oldAgentsExists ? oldAgentsText : null) ? nextAgentsText : null`（若文件原本不存在且 `nextAgentsText` 恰等于默认起点也按内容比较——一般渲染后包含核心段故会写）；若核心段超参考预算（> `AGENTS_BLOCK_LIMITS.maxBytes` 4500B 或 > `maxLines` 50 行）**不阻断**，往固定 `warnings` 数组 push 一条预算提示字符串（不截断）。预算参考与非阻断口径写进协议（与 `init` 核心段非硬阻断政策一致）。
7. **写回 `prospectiveRaw` 的规范化字段**：在跑 `validateTeamworkConfig` 前构造的 `rawWake` 不含 `$comment`；校验通过后写进 `prospectiveRaw` 目标槽位的 `wake` 对象里 `threadId` 改为 `prospectiveWake.threadId`（codex 已小写，`command-argv` 原大小写），若同 kind（`freshOldRawWake?.kind === rawWake.kind`）且旧 `freshOldRawWake.$comment` 是非空字符串则附上 `$comment`（跨 kind 不继承旧 `$comment`）。`configText = JSON.stringify(prospectiveRaw, null, 2) + '\n'`。
8. **符号链接与外部并发 CAS 复核（仍持锁）**：`configPath` 与（`agentsTextToWrite !== null` 时）`agentsPath` 若存在且 `fsIO.lstatSync(p).isSymbolicLink()` → `fail('WAKE_BIND_CONFIG_INVALID', '不支持符号链接形式的 config/AGENTS 文件，请先替换为普通文件')`（`ENOENT` 视为不存在）。再用 `fsIO` 重读一次 config 原文（read 抛错如外部刚删文件的 ENOENT 也 catch 转 `fail('WAKE_BIND_WRITE_FAILED', '重读配置失败/已被外部删除')`，绝不把裸 ENOENT 抛给顶层导致 `watch_error=ENOENT`），若 `!== configRawText`（锁内第 4 步读到的原文）→ `fail('WAKE_BIND_WRITE_FAILED', '配置文件在写盘前被外部并发修改（init/手工编辑），已放弃写入，请重试')`（我们零写盘）。
9. **原子写盘（调 `commitBindWakeFiles`）**：`const commitRes = commitBindWakeFiles({ configPath, configText, agentsPath, agentsText: agentsTextToWrite, fsImpl: fsIO })`（返回 `{ configWritten: true, agentsWritten: boolean }`；失败抛带 `.code`/`.agentsRestored` 的 Error，见 §7.4.4 契约），将 `configWritten = commitRes.configWritten`，并令输出 `agentsUpdated` 取 `commitRes.agentsWritten`（`unchanged` 路径恒为 `false`）。
10. **释放锁与写后 `ensure`（锁外）**：先 `releaseLocks()` 释放 `pushLock` 再释放 `configLock`（置 null）。
    - 若 `restartFlag`：`const ensureRes = runEnsureForRestart(spawnImpl, { watchScriptAbs, agentId, stateDir, configPath, mainRoot, restartEnv })`（锁外执行，返回 `{ ok, status, json }`）。成功（判定标准与 §7.5.2 完全一致：`ensureRes.ok === true`，即 `exit===0` 且 JSON 解析成功且 `json.status === 'started' || json.status === 'delivered' || (json.status === 'already_running' && json.spawned === true)`；`already_running` 且 `spawned !== true` 一律为失败）→ 置 `preStoppedForRestore = false`，构造并输出 `switched`/`bound` 成功 JSON（`restart:{ ran:true, stopped:workerRunningAtStart, ensured:true, ensureStatus: ensureRes.status }`、`workerRestartRequired:false`、`agentsUpdated: agentsUpdated`（取 `commitRes.agentsWritten`））返回 `0`；失败 → 构造 `err`（`code='WAKE_BIND_RESTART_FAILED'`、`message` 含「配置已写入成功，但 --restart 的 ensure 未成功重启 worker（status=...）」（若为 `already_running` 且 `spawned !== true` 附「已有非本次拉起的 worker，请 stop 后手工 ensure」提示）与 stderr `watch_error` 摘要/手工恢复命令、`err.skipWorkerRestore = true`）`throw err`（外层 catch 因 `configWritten` 已为 true 且 `skipWorkerRestore` 不会重复 `ensure`）。
    - 若 `!restartFlag`：构造并输出 `switched`/`bound` 成功 JSON（`restart:null`、`workerRestartRequired = safeReadWorkerRunning(stateDir, agentId)`——写后 worker 若仍在跑则为 true 提示按 `nextCommands` 重启，未在跑则 false）返回 `0`。
11. **统一 stdout 输出**：上面所有成功返回路径都把结果对象交给同一个尾部出口（或各分支调同一个 `finishOk(obj)` 小闭包：`writeOut(JSON.stringify(obj, null, 2) + '\n'); return 0;`），保证**所有成功路径 stdout 只写一次 JSON 且键集完全一致**，`return 0`。

#### 7.4.4 候选 `rawWake` 构造、`commitBindWakeFiles` 与 `init.mjs` 纯函数导出

- **候选 `rawWake` 构造**（基于传入的 `oldRawWake = 目标槽位原 raw wake`）：
  - 非 push：`{ kind }`（严格单键）。
  - push：`{ kind, threadId: inputThreadId }`（`inputThreadId` 为 `--thread-id` 原值，规范化后写盘由步骤 7 处理）。
    - `binaryPath`：显式 `--binary-path` 非 `'auto'` → 用该值；显式 `'auto'` → 不写；未传且同 kind（`oldRawWake?.kind === kind`）且旧 `binaryPath` 为非空字符串 → 沿用；否则不写。
    - 仅当**同 kind 重绑**（`oldRawWake?.kind === kind`）：`extraArgs` 显式传 `--extra-args` 时若数组非空写该数组、为 `[]` 则不写键（清空），未传且旧 `extraArgs` 非空数组时继承；旧 `timeoutMs`/`minIntervalMs` 非 undefined 时继承（未传 CLI 值则走校验器默认）；`command-argv` 的 `argvTemplate`：显式传 `--argv-template` 用解析数组，未传且同 kind 沿用旧 `argvTemplate`（首次跨 kind 切入 `command-argv` 必须传 `--argv-template`，否则 `validateConfig` 报 `WAKE_BIND_CONFIG_INVALID`）。跨 kind 绝不继承 `extraArgs`/`argvTemplate`/`timeoutMs`/`minIntervalMs`。
- **`commitBindWakeFiles`（`mailbox-watch.mjs` 导出，半纯、可注入 `fsImpl`）**：
  - 签名 `commitBindWakeFiles({ configPath, configText, agentsPath, agentsText, fsImpl = fsSync })`。内部只用 `fsImpl` 的 `lstatSync`/`statSync`/`readFileSync`/`writeFileSync`/`chmodSync`/`renameSync`/`rmSync`/`existsSync`（测试替身直接 `{ ...fsSync, renameSync: stub }` 展开即可全有）。函数开头自做符号链接检查（`ENOENT` 视为不存在；符号链接抛 `code:'WAKE_BIND_CONFIG_INVALID'` 的 Error）并用 `fsImpl` 自读原 `config` 与（若 `agentsText !== null`）原 AGENTS 旧内容与存在性作为回滚基线。
  - 临时文件名：`<目标文件路径>.<pid>.<randomUUID()>.tmp`（与 `wake.mjs` 既有 `<file>.<pid>.<uuid>.tmp` 命名一致，天然跳过非 `.json` 且符合 `gc` `.tmp` 识别模式；同目录同卷）。写 tmp 后若目标原本存在且为普通文件，POSIX 下尝试 `fsImpl.chmodSync(tmp, statSync(orig).mode)` 保留权限位（chmod 失败非致命忽略或按平台规则——POSIX chmod 失败记录但仍尝试 rename，不因 chmod 失败半写）。
  - 同步重试 rename 用模块内部独立函数名 **`renameBindWakeFileSync(from, to, fsImpl)`**（**严禁命名 `renameWithRetry`**——`mailbox-watch.mjs:1196` 已有同名 async `renameWithRetry` 会重复声明语法错误）：内部循环最多 5 次调 `fsImpl.renameSync(from, to)`，仅对 `['EPERM','EBUSY','EACCES']` 重试并用 `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)` 同步等待 50ms，最后一次失败原样 throw。
  - 执行顺序：写 AGENTS tmp（仅 `agentsText !== null` 且与旧内容不同）与 config tmp → 先 rename AGENTS tmp 到 `agentsPath` → 后 rename config tmp 到 `configPath`（**config 最后生效**）。成功返回 `{ configWritten: true, agentsWritten: <本次是否实际 rename 了 AGENTS> }`。
  - 失败处理：捕获后尽力 `rmSync` 清理本次所有未 rename 的 tmp；若 AGENTS 已 rename 新内容而 config rename 失败：用写前基线回滚 AGENTS（原文件存在则用原字节写回滚 tmp + `renameBindWakeFileSync` 覆盖恢复；原文件不存在则仅当当前 AGENTS 内容仍等于本次写入值时 `rmSync` 删除新建文件），回滚成功 `agentsRestored = true`、回滚本身也失败 `agentsRestored = false`（回滚抛错时吞掉回滚异常、只保留主错误原因并标 `agentsRestored:false`）。抛出主 `Error`：`err.code = 'WAKE_BIND_WRITE_FAILED'`、`err.message` 含主失败原因与 `AGENTS 回滚成功/失败` 说明、`err.configWritten = false`、`err.agentsRestored = 布尔`（AGENTS 未动或回滚成功为 `true`）。若 config rename 已成功不会进入回滚分支（后续无其它抛错步骤，`commitBindWakeFiles` 返回成功）。
  - 若进程在 AGENTS rename 成功与 config rename 之间被外部强杀（极小跨进程窗口）：留下 AGENTS 新/config 旧，协议注明由重跑 `init` 按 config 重建受管段修复；`--restart` 路径此刻 worker 处于停止状态不会按旧 config 推送。
- **`init.mjs` 新增导出两个纯函数**（放 `agentsSection`/`renderFullAgentsMd` 模块级区域，`init.mjs` 有 `isMainModule` 守卫无副作用）：
  1. `coreAgentsSectionForConfig(finalConfig, options = {})` → 核心 `agentsSection` 字符串：
     内部确定目标段 `targetSection`：当 `isFederated(finalConfig)` 时用 `machinesOf(finalConfig)` 找 `id === options.machineId`（未传 `machineId` 时取与 `buildPlanInternal` 相同的本机 `targetSection` 索引逻辑）；flat 时 `machinesOf(finalConfig)[0]`。参数与 `buildPlanInternal`（`:2894-2912,3014-3022`）完全同源：
     - `scriptRel = options.scriptRel ?? path.join('scripts', 'agentTeamWork')`（与 `:2673` 一致）；
     - `scopeRel = options.scopeRel ?? mailboxScopeDir(finalConfig, targetSection)`（与 `:2904` 完全同一个函数与参数）；
     - `machineIdArg = targetSection?.id ?? null`（与 `:3020` `targetSection.id ?? null` 一致）；
     - `answers = { coordinator: targetSection.agents.find(a => a.role === 'coordinator')?.id ?? coordinatorOf(finalConfig)?.id, host: options.host ?? coordinatorHostOf(finalConfig, targetSection) ?? os.hostname() }`（`coordinatorHostOf` 用与 `:2897` 相同的 `!isFederated ? coordinator.host : targetSection.host` 口径；`init.mjs` 内部直接复用内部变量/函数实现）；
     - 调用 `agentsSection(answers, scriptRel, scopeRel, machineIdArg, finalConfig.roadmap, computeWakePlan(finalConfig))`（**第 5 参 `finalConfig.roadmap` 必传**）。
  2. `renderFullAgentsForConfig(existingContent, finalConfig, options = {})` → `{ content: string, section: string }`（纯函数）：
     先 `if (!checkAgentsMarkers(existingContent).ok) { const e = new Error('AGENTS 受管标记损坏'); e.code = 'WAKE_BIND_AGENTS_MARKERS_INVALID'; throw e; }`（**helper 自身也对坏标记抛错**，无标记 `checkAgentsMarkers` 返回 `ok:true` 正常在末尾追加）；再复用第 1 项同一参数推导（内部抽共享私有函数避免两处复制），算 `section = agentsSection(...)` 与 `governance = governanceSection(finalConfig, scriptRel)`（与 `init.mjs:3015` 同一函数），`content = renderFullAgentsMd(existingContent, section, governance)`（与 `init.mjs:3025` 同一个渲染函数，含核心段与按当前配置计算的治理段，段外手写文本逐字节保留）。返回 `{ content, section }`。
     - 治理段口径：与 `init` 完全一致（名册治理配置决定治理段内容；名册治理配置未变且原治理段是 `init` 产物时渲染结果逐字节不变；若治理段曾被手工偏离名册，`bind-wake` 刷新后也与 `init` 一致）。协议注明 `bind-wake` 与 `init` 的 AGENTS 渲染完全同一函数。
  - **host 解析链（分层与非分层段都含 host 行！已核实 `init.mjs:745` 的 `只能在 ${answers.host} 上行动` 位于两分支公共段，不是只非分层用）**——`bind-wake` 计算传给 `renderFullAgentsForConfig` 的 `options.host` 顺序：
    1. 名册声明 host：flat 取 `coordinator.host`（与 `flatCoordinatorHost` 同源），联邦取本机 `targetSection.host`（与 `:2899` 同源）。若该值非 undefined/null 且非空字符串：必须匹配 `HOST_TEXT_RE`，否则 `fail('WAKE_BIND_CONFIG_INVALID', '名册主脑/机器域 host 含空白/控制字符/* 等非法字符')`；匹配则采用。
    2. 未声明时，若显式传了 `--host`（Phase 0 已验证匹配 `HOST_TEXT_RE`）→ 采用。
    3. 否则在现有 `AGENTS.md` 的**核心受管切片 `AGENTS_START..AGENTS_END` 内**（不扫段外手写文本，避免误匹配用户手写示例句）用正则 `/只能在 ([^\s*]+) 上行动/g` 收集全部匹配 host 值：若所有匹配值去重后**恰好 1 个**且匹配 `HOST_TEXT_RE` → 采用该值（保住 `init --host custom-host-x` 初始化的自定义 host）。
    4. 以上都无 → 回退 `os.hostname()`（与 `init` 默认 `answers.host = os.hostname()` 一致；若 `os.hostname()` 不匹配 `HOST_TEXT_RE` 则 `fail('WAKE_BIND_CONFIG_INVALID', ...)`）。不再设 `WAKE_BIND_AGENTS_HOST_UNKNOWN` 错误码。

#### 7.4.5 外层恢复助手与失败契约（保证 worker 状态不被我们留在错误半态、且不抢 stderr 首行）

- `safeReadWorkerRunning(stateDir, agentId)`（模块内部同步纯读）：try 调 `readWorkerLock(stateDir, 'task', agentId)` 返回 `r.running === true`；catch 中若 `fsSync.existsSync(lockPathFor(stateDir, 'task', agentId))` 为 true（锁文件在但损坏/不可读）返回 `true`（保守视为可能在跑），否则返回 `false`。绝不删除/修复锁文件。
- 单一恢复助手 `restoreAfterPreStopIfNeeded(err, ctx)`（`ctx = { stateDir, agentId, workerRunningAtStart, fsIO, ensureOnce }`，其中 `ensureOnce` 是只跑一次 §7.5.2 `ensure` 的回调；导出供单测直接传入构造 `ctx` 调用。在外层 `catch` 中调用，外层 catch 伪码定死为：`catch (err) { releaseLocks(); let note = ''; if (err && !err.skipWorkerRestore && preStoppedForRestore && !configWritten && !restoreRan) { restoreRan = true; preStoppedForRestore = false; note = restoreAfterPreStopIfNeeded(err, restoreCtx); } if (note && err && typeof err === 'object') err.message = `${err.message}\n[worker_restore] ${note}`; throw err; } finally { releaseLocks(); }`——已保证先释放全部锁再恢复、全程只进一次主体、note 只进 message 不进 stderr 首行）：
  1. `agentsRestored` 取 `err?.agentsRestored !== false`（非写盘错误或缺省为 true）。若 `agentsRestored === false`（config 未写但 AGENTS 回滚失败）：**绝不启动 worker**（保持停止防双通道），返回 note 提示先运行 `init`/手工恢复 AGENTS 一致后再执行 `ensure`（不清理 stop 标记也无妨，但 note 明确说明 worker 被刻意保持停止）。
  2. 否则查 `workerNowRunning = safeReadWorkerRunning(ctx.stateDir, ctx.agentId)`：
     - `workerNowRunning === true`（已有外部拉起的 worker 在跑）：**不再调用 `ctx.ensureOnce()`**；若 `ctx.fsIO.existsSync(stopPathFor(ctx.stateDir, 'task', ctx.agentId))` 为真则 `ctx.fsIO.rmSync(stopPathFor(ctx.stateDir, 'task', ctx.agentId), { force: true })` 清掉本次预停残留的 stop 标记避免外部 worker 下轮自行退出，返回 note 提示核对运行中 worker 的配置版本。
     - `workerNowRunning === false && ctx.workerRunningAtStart === true`（原本有 worker、被我们停且现在无 worker）：调一次 `ctx.ensureOnce()`；成功返回 note `'已执行 ensure 恢复预停前的 worker'`；失败返回 note（含手工 `ensure` 命令提示，**不抛新错覆盖原错误**）。
     - `workerNowRunning === false && ctx.workerRunningAtStart === false`（原本就没 worker）：只 `ctx.fsIO.rmSync(stopPathFor(ctx.stateDir, 'task', ctx.agentId), { force: true })`（try/catch 忽略）且不启动进程，返回简短说明字符串（或空串由调用方跳过拼接——定死返回非空字符串「未重启 worker（原本未运行）」）。

- 把 note 并入原错误 message，**绝不**在 `throw` 前用 `console.error` 单独打印 `watch_error=` 行：外层 `catch` 中 `if (note) err.message = `${err.message}\n[worker_restore] ${note}`; throw err;`。这样 `main` 顶层 catch（`:2835-2837`）固定先打印 `watch_error=<原始 code>`（stderr 第 1 行）再打印 `err.message`（`[worker_restore]` 只出现在 message 的第 2 行或其后行），首行契约不破，也不改 `main` 顶层 catch 代码、不新增 `watch_error` code。恢复 note 格式固定以 `[worker_restore] ` 开头（测试断言 stderr 首行为原始 `watch_error=` 且后续行含 `[worker_restore]`）。

#### 7.4.6 错误码与 stderr 标记总表（协议与测试唯一对照表）

失败统一由 `fail(code, message)`（或 `commitBindWakeFiles`/内部构造同 `.code` 的 `Error`）抛出 → `main` 顶层 catch 输出 stderr **第 1 行恒为 `watch_error=<code>`**、其后为 `err.message`（可含多行，含恢复 note 时末段行以 `[worker_restore]` 开头），退出码 `1`，`stdout === ''`（调用 `runBindWakeCommand` 单测直接断言 `rejects` 的 `err.code` 与 `writeOut` 捕获数组为空；CLI 子进程测试断言 stderr 首行与空 stdout）。`probe-wake` 成功恒退出 0；`bind-wake` 成功（`switched`/`bound`/`unchanged`）退出 0，任何拒绝/失败退出 1。

| 顶层 `watch_error` code | 触发条件与 message 必含标记 |
|---|---|
| `WATCH_BAD_ARGS` | 非法/未知/非允许/重复 flag、空值或缺值、`--restart=`/`--json=` 赋值、`--host` 不匹配 `HOST_TEXT_RE`、条件字段冲突（非 push 带 push 专属 flag、push 缺 `--thread-id`、非 codex 用 `--binary-path auto`、`command-argv` 的 `--argv-template`/`--extra-args` 非 JSON 或非数组）、`--agent` 目标在本地机器段 `rawList` 中 0 条（未知/不属于本机域）或目标非 executor/非本机 executor、联邦本机 host 未在 `machines` 登记（probe `--agent`/bind 目标校验）等 |
| `WAKE_PROBE_CONFIG_INVALID` | 仅 `probe-wake`：配置文件读取/JSON 解析/`validateTeamworkConfig` 失败；或 `probe-wake` 不带 `--agent` 时本机 host 未在联邦 `machines` 登记导致本机机器域不可确定 |
| `WAKE_BIND_CONFIG_INVALID` | `bind-wake`：配置文件读取/JSON 解析失败、`validateTeamworkConfig`（基线或 prospective）抛错（含各驱动字段规则、非法 `argvTemplate`/元素、`threadId` 正则、`extraArgs` 黑名单、唯一性冲突——message 保留原始错误文本，唯一性含 `全仓重复` 或 `端点绑定重复`）、raw 目标重复 id（`rawList` 中 >1 条，在 `validateTeamworkConfig` 前判）、`machines` 同 id 索引异常、`configPath` 越出 `mainRoot`、名册声明 host 不匹配 `HOST_TEXT_RE`、`config`/`AGENTS` 符号链接 |
| `WAKE_BIND_AGENTS_MARKERS_INVALID` | 需刷新 AGENTS 且 `checkAgentsMarkers` 返回 `ok:false`（含 `renderFullAgentsForConfig` 内部检查抛出的同 code 错误） |
| `WAKE_BINARY_NOT_FOUND` | `bind-wake` 锁内 push 最终预检二进制未过（`precheck.errorCode` 透传，message 为 `maskHome` 脱敏原因）；同时手动 `wake` 并发配置变化不走此码（见 `WAKE_CONFIG_CHANGED`） |
| `WAKE_THREAD_NOT_FOUND` | `bind-wake` 锁内 push 最终预检端点格式/存在未过（`precheck.errorCode` 透传，绝不 mtime 回退） |
| `WAKE_NOT_CONFIGURED` | `bind-wake` 锁内 `command-argv` 的 `argvTemplate`/`extraArgs` 形态预检失败（`precheck.errorCode` 透传） |
| `WAKE_CONFIG_CHANGED` | 手动 `wake`（`executeManualWakeInner`）锁内检测到磁盘 `agent.wake` 与启动配置不一致：`stdout` JSON `{ status:'failed', code:'WAKE_CONFIG_CHANGED', notificationId }`、退出码 1（手动 `wake` 走既有 `kind:'result'` 出口格式，不写账本记录/不动压制）；`runWakeHook` 自动路径不报错码而是返回 `result:'ignored', reason:'config_changed'` 并打 stderr `wake_warning=WAKE_CONFIG_CHANGED` |
| `WAKE_LAYER_SWITCH_BLOCKED` | ① 配置锁忙/竞态丢失：message 含 `WAKE_SWITCH_CONFIG_LOCK_BUSY`；② push 锁忙/竞态丢失：message 含 `WAKE_SWITCH_PUSH_LOCK_BUSY`；③ 运行中 worker 门禁：message 含 `WAKE_SWITCH_WORKER_STALE`；④ 互锁 blockers 非空：message 含 `WAKE_SWITCH_RECORDS_UNREADABLE`/`WAKE_SWITCH_INFLIGHT_PUSH`/`WAKE_SWITCH_ALIVE_WAIT` 具体 code |
| `WAKE_BIND_WRITE_FAILED` | ① 配置锁损坏/硬链错误：message 含 `WAKE_SWITCH_CONFIG_LOCK_CORRUPT`/`WAKE_SWITCH_CONFIG_LOCK_ERROR`；② push 锁损坏/错误：message 含 `WAKE_SWITCH_PUSH_LOCK_CORRUPT`/`WAKE_SWITCH_PUSH_LOCK_ERROR`；③ config rename 前 CAS 检测到外部改文（含「外部并发修改」）；④ `commitBindWakeFiles` 写 tmp/rename/回滚失败（含「AGENTS 回滚成功/失败」字样与 `agentsRestored` 标记）。`code` 均为 `WAKE_BIND_WRITE_FAILED`，符号链接则归上面 `WAKE_BIND_CONFIG_INVALID` |
| `WAKE_BIND_RESTART_FAILED` | ① `--restart` 预停 `stop` 非 0 或预算内未退出：**配置未变更**，message 含「配置未变更」（若有 `[worker_restore]` note 在其后行，stderr 首行仍是本 code）；② 锁内 `changed===false` 且 `--restart` 的单次恢复/重启 `ensure` 失败：message 含「配置未变更（unchanged）」且 worker 恢复失败；③ 写盘完成后 `ensure` 非 0/超时/非 JSON/非上述三种成功 status（即 `already_running` 且 `spawned!==true` 或其它状态）：message 含「配置已写入成功」与手工恢复提示 |

---

### 7.5 `--restart` 与 worker 重启子进程参数契约（先停后写、后启在锁外）

#### 7.5.1 预停 `stop` 与 `restartEnv`

- 所有预停/恢复/`ensure` 子进程都使用同一 `restartEnv`：`{ ...process.env }` 并 `delete env.TEAMWORK_AGENT; delete env.TEAMWORK_CONFIG; delete env.GIT_DIR; delete env.GIT_WORK_TREE;`（**保留 `NODE_OPTIONS`、`CODEX_HOME`、`ProgramFiles`、`LOCALAPPDATA`、`PATH`、`FAKE_*` 等**：因为真实 worker 的 codex 解析依赖 `CODEX_HOME`/`ProgramFiles`/`LOCALAPPDATA`，现有测试 fake binary 依赖 `NODE_OPTIONS` preload，正常 shell 启动 worker 也继承这些 env；`TEAMWORK_WATCH_NO_REARM` 原样继承供测试隔离）。**不用 `cleanSubprocessEnv` 起 worker**（白名单会剥掉 `CODEX_HOME`/`NODE_OPTIONS`）。
- 预停 `stop`（`spawnImpl`）：`spawnImpl(process.execPath, [watchScriptAbs, 'stop', '--mode', 'task', '--state-dir', stateDir, '--config', configPath, '--work-root', mainRoot, '--agent', agentId], { cwd: mainRoot, env: restartEnv, encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024, shell: false, windowsHide: true })`。`--config` 恒为解析后的绝对 `configPath`（即使来自 `TEAMWORK_CONFIG` 或自定义文件名，worker/ensure 也会通过透传 `--config` 读同一文件，`spawnWatcher:1297-1313` 已核实原样透传参数）。

#### 7.5.2 写后/恢复 `ensure` 辅助（锁外调用）

- 辅助函数 `runEnsureForRestart(spawnImpl, { watchScriptAbs, agentId, stateDir, configPath, mainRoot, restartEnv })`（内部纯函数/小 Promise 无需 async，`spawnSync` 同步）：`spawnImpl(process.execPath, [watchScriptAbs, 'ensure', '--mode', 'task', '--state-dir', stateDir, '--config', configPath, '--work-root', mainRoot, '--agent', agentId], { cwd: mainRoot, env: restartEnv, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, shell: false, windowsHide: true })`。
- **成功判据（定死）**：`res.status === 0`（无 signal/error 且未超时）且 `JSON.parse(res.stdout)` 成功，并满足下列三者之一 → 成功：
  1. `json.status === 'started'`（本次 spawn 的 worker 落锁，`:2657-2665`）；
  2. `json.status === 'delivered'`（本次 `ensure` 已 spawn 的 worker 在 5s 轮询窗内完成投递，正常成功分支 `spawned:true`，`mailbox-watch.mjs:2667-2676`）；
  3. `json.status === 'already_running' && json.spawned === true`（本次 `ensure` 调 `spawnWatcher` 拉起的子进程的继任者/并发落锁者持锁——已核实 `:2659-2664` 该分支带 `spawned:true` 且 `pid` 为继任者 pid，同样由新进程启动后读了新配置）。
- **明确拒绝**：`json.status === 'already_running' && json.spawned !== true`（含 `spawned` 缺失/false——对应 `ensure` 调用前已有非本次拉起的 worker 的第一分支 `:2645-2650`），以及退出码非 0、超时、输出非 JSON 的情况。拒绝时返回 `{ ok:false, status: json?.status ?? null, detail: 摘要 }`，由调用方按 §7.4.6 报 `WAKE_BIND_RESTART_FAILED`（对 `already_running(spawned!==true)` message 提示「已有非本次拉起的 worker，请 stop 后手工 ensure」）。成功返回 `{ ok:true, status: json.status, json }`，`restart.ensureStatus` 一律如实填 `ensureRes.status`（`'started' | 'delivered' | 'already_running'`，schema 类型 `string | null` 不变）。

- 轮询 worker 停止用同步 `readWorkerLock`（try/catch 损坏按仍在跑处理），间隔 100ms，预算 `stopBudgetMs`（见 §7.4.3 环境变量/DI 规则）。

---

### 7.6 `bind-wake` 成功 stdout JSON 固定 schema（所有成功路径键完全一致）

所有成功路径（含快路径 `unchanged`、锁内 `unchanged`、带或不带 `--restart` 的 `switched`/`bound`）都返回**完全相同的一组键、同一键顺序**：

```
{
  status: 'switched' | 'bound' | 'unchanged',
  agent: string,
  mode: 'task',
  previousKind: string,
  kind: string,
  category: string,
  waitExpected: boolean,
  previousThreadIdPrefix: string | null,
  threadIdPrefix: string | null,
  targetCheck: 'filesystem-exact' | 'format-only' | null,
  targetVerified: boolean | null,
  changed: boolean,
  configPath: string,
  agentsUpdated: boolean,
  wakePlanBefore: { hasPush: boolean, hasManual: boolean },
  wakePlanAfter: { hasPush: boolean, hasManual: boolean },
  workerRunningBefore: boolean,
  workerRestartRequired: boolean,
  restart: null | { ran: boolean, stopped: boolean, ensured: boolean, ensureStatus: string | null },
  nextCommands: string[],
  warnings: string[]
}
```

字段语义（定死）：
- `status`：`!changed` → `'unchanged'`；`changed && previousKind !== nextKind` → `'switched'`；`changed && previousKind === nextKind` → `'bound'`。
- `workerRunningBefore`：**命令开始（预停之前）**观测到的 worker 运行布尔（即 Phase 1 `workerRunningAtStart`）。锁内写前最后一次观测值 `workerRunningNow` 不覆盖本字段（避免 `--restart` 后它变成 false 与名字矛盾）。
- `restart`：未执行任何 `ensure`（不带 `--restart` 的成功写盘、或快路径 `unchanged`）→ `null`；执行了 `ensure` 且成功 → `{ ran:true, stopped: workerRunningAtStart（命令开始是否原本有 worker，如实布尔，可 true 可 false）, ensured:true, ensureStatus: ensureRes.status }`。`restart` 类型签名相应写为 `{ ran: boolean, stopped: boolean, ensured: boolean, ensureStatus: string | null } | null（成功路径 `ran`/`ensured` 恒为 `true`）`（字段恒有，类型用宽布尔而非字面量 `true` 声明以兼容 TS/阅读）。
- `workerRestartRequired`（调用结束时是否仍需人工重启 worker）：`unchanged` 或成功执行了 `--restart` → `false`；不带 `--restart` 且 `changed` 且写后 `safeReadWorkerRunning` 为 true → `true`；其余（如写后 worker 未运行）→ `false`。
- `targetCheck`/`targetVerified`：`kind` 非 push → 两者均 `null`；push 时 `targetCheck` 取驱动静态标签，`targetVerified`：快路径 `unchanged` 与锁内 `changed` 都已在写前/判定时跑过只读预检（快路径也跑只读预检，见 §7.4.3 步骤 1），取 `precheckStrategy === 'codex-thread' ? precheck.thread.found === true : false`（对 `unchanged` 快路径取当前 `targetVerified` 快照值；`unchanged` 锁内路径复用锁内预检快照值，无需再 spawn）。`previousThreadIdPrefix`/`threadIdPrefix` 为前后 `wake.threadId` 前 8 字符或 `null`。
- `nextCommands`（所有命令含 `--work-root "<mainRoot>"`、绝对 `--config`/`--state-dir`、路径双引号包裹）：
  1. `unchanged` → `[]`。
  2. 否则（`switched`/`bound`）：
     - 若 `workerRestartRequired === true`：先放可执行 `stop` 命令、再放可执行 `ensure` 命令（模板 `node "<watchScriptAbs>" stop --mode task --agent <agent> --state-dir "<stateDir>" --config "<configPath>" --work-root "<mainRoot>"` 与对应 `ensure` 命令）；
     - 否则若 `restart === null`（未跑 `--restart` 且写后 worker 未在跑）：首条放可执行 `ensure` 命令（同上完整参数）；
     - 最后追加一条中文流程提示文本：`session-wait` → 提示成员会话按 AGENTS 闭环挂受跟踪 wait 并核对 `status` `waitObserved`；`manual-pending` → 提示手动 pending 轮询不挂 wait；push → 提示不挂会话 wait，且 `targetCheck === 'format-only'` 时提示里必须含「端点仅格式预检、会话存在性未核验（targetVerified=false）」字样。因此非 `unchanged` 时 `nextCommands` 恒非空。
- `warnings`：无警告时 `[]`（快路径 `unchanged` 为 `[]`）；AGENTS 核心段超参考预算时含预算说明字符串（AGENTS 内容未被截断）。

## 8. 主脑探测与显式选层 SOP（写入 `protocol.md` / onboarding 的事实源）

1. **只读观测与选层探测**：日常健康看 `doctor`（默认紧凑文本，`--json` 全量含 `wake.kind`/`targetCheck`/`targetVerified`）；选层决策跑 `mailbox-watch.mjs probe-wake [--agent <本机executor>]`（恒只读、无时间戳稳定 JSON、退出码 0，参数/配置错误非 0）。（`probe-wake` 支持 flat 与联邦本机机器域。）
2. **成员自报端点（严禁猜会话）**：升级 push 需要端点而尚未绑定时，主脑**禁止**扫 `~/.codex/sessions` 按 mtime 挑最新 rollout，也禁止猜环境变量自动填 ID。必须由成员在**它自己的会话**中核对自身宿主会话标识（Codex 成员核对自己的主会话 thread UUID，避免把 guardian/子任务子线程 UUID 误报给主会话）后显式提供 `--thread-id`。框架 `bind-wake` 做 `precheckCodexThread` 精确存在性核验 + 全局唯一性核验。
3. **主脑显式选层/重绑命令**：
   - 选层优先级共识（**主脑人工选层参考次序**）：名册显式 `wake` 配置 > 已绑定且预检通过的 push > `session-wait` > `manual-pending`；一旦写入名册 `wake`，运行期严格按名册执行，watcher 永不静默改层；未显式配置 `wake` 默认 `session-wait`。
   - 执行 `bind-wake`（支持 flat 与联邦本机机器段，只改本机机器域内目标 executor 的 `wake`，他机段不动）：push 必带 `--thread-id`；`command-argv` 首次切入必带 `--binary-path <绝对原生可执行文件>` 与 `--argv-template '<JSON字符串数组>'`；同 kind 重绑默认继承同驱动旧 `extraArgs`/`binaryPath`（codex 未覆盖时）/`argvTemplate`/`timeoutMs`/`minIntervalMs` 与 `$comment`，可用 `--extra-args '<JSON数组>'`（含 `'[]'` 清空）、`--binary-path auto`（codex 回五源）显式覆盖。
   - 涉及 push 且 worker 在跑时 `bind-wake` 强制要求 `--restart`（先停后写再启）或先手工 `stop` 待退出后再执行（防 `WAKE_SWITCH_WORKER_STALE`）。`--restart` 成功返回 `ensure` 状态 `started`/`delivered`/（`already_running` 且 `spawned:true`）成功状态且配置已同步 AGENTS；不要把 `bind-wake` 与并发 `init`/手工保存名册同时执行。

4. **配置生效与 worker 重启**：常驻 worker 进程只在启动时读一次 `config`（默认 `autoRearm` 下次事件换代 `spawnWatcher` 重读）。`runWakeHook` 与手动 `executeManualWake` 都在持 `push.lock` 临界区内做磁盘 `agent.wake` 与内存规范化 `wake` 一致性兜底（不一致：自动返回 `reason:'config_changed'` 并打 stderr `wake_warning=WAKE_CONFIG_CHANGED`，手动返回 `status:'failed', code:'WAKE_CONFIG_CHANGED'`；均不写账本记录、不改压制、不 spawn）。被拦批次保留未确认 pending，后续由新 worker 按 `ackRetryMs` 重投/换代补推，立即恢复用 `bind-wake --restart` 或 `stop`→`ensure`（必要时显式 `wake --agent`）。删除配置文件本身不触发该拒推（`existsSync` 跳过为兼容合成单测）。协议同时说明 `config_changed` 的 stderr `wake_warning` 可观测性。

5. **push 失败不自动降级**：push 预检/spawn/超时失败只记 `failed` 账本与审计，配置 `wake.kind` 不变、`computeWakePlan` 不变、`ensure.nextAction` 仍为 `{action:'passive_poll'}`（`waitExpected:false`），绝不自动挂 `wait`（防队列已入队消息与 `wait` 双通道并发）。主脑查明原因后可显式 `bind-wake --kind session-wait`（过互锁）切回并确认 worker 重启与 `waitObserved:true`。CU 仍须用户单独明确授权人工执行，不是探测/自动选层候选。`command-argv` 仅用于主脑已核实支持向既有会话投递消息且该成员具备本地 shell/node 执行能力的 CLI；`targetVerified:false` 提醒首次切换后用一次真实派单验证队列投递（真实派单触发推送是正常业务流，非探测偷试推）。

---

## 9. 既有代码与文档同步清单（精确到行与测试守卫）

### 9.1 必须同步修改的既有测试断言（仅此三处版本/kind 期望 + 其余原样全过）

1. `scripts/test/watcher-review.test.mjs:2961-2966`：`WAKE_KIND_META` 精确 `deepEqual` 从三键扩为四键（加 `'command-argv': { category:'push', waitExpected:false, backend:'command-argv' }`，位置在 `'manual-pending'` 之后与 `WAKE_KIND_ORDER` 一致），测试标题「三种 kind」改为「四种 kind」；**不得**再另起一个重复测试代替本条更新。本条改后 `:147` 未知 kind 消息顺序固定为 `session-wait | codex-queue | manual-pending | command-argv`（现有测试仅匹配 `/kind 必须是/`，不破）。
2. `scripts/test/integration-review.test.mjs:1660`：`sourceFramework.version === '0.7.0'` → `'0.7.1'`。
3. `scripts/test/integration-review.test.mjs:6871-6873`：`FRAMEWORK_VERSION` 源码正则与值断言 `'0.7.0'`/`0\.7\.0` → `'0.7.1'`/`0\.7\.1`。
- **不改的 `0.7.0` 引用**：`watcher-review.test.mjs:7782` `changelog.includes('## [0.7.0]')`（保留 `[0.7.0]` 段作第二节）及文档历史版本注记。
- 除上述第 1–3 条外，其余所有既有测试断言（`status.wake` deepEqual、`codex-queue` 键序/默认值/错误消息正则、`argv` 长度 5、doctor 默认文本 `== --compact`、AGENTS 预算与顺序子串、源码守卫切片）**全部原样不改、原样通过**。

### 9.2 代码非测试文案/注释同步

- `scripts/doctor.mjs:955`：`WATCH_UNEXPECTED_WAIT` 中写死的 `codex-queue` 换为 `${wakeKind}`（codex 渲染串逐字节不变）；`:911` manual 文案核对后保留不变。
- `scripts/wake.mjs`（实为 `scripts/lib/wake.mjs`）`:1765` 与 `scripts/mailbox-watch.mjs:2587` 的 `WAKE_NOT_CONFIGURED` 消息泛化为「task 模式 executor 且 wake.kind 为已注册 push 驱动（codex-queue / command-argv）」；`wake.mjs:1` 与 `:741` 注释改多驱动措辞。
- `scripts/init.mjs:3114` `wakeNotes` push 句：`push（codex-queue）成员` 改为 `push（codex-queue / command-argv 等驱动）成员`，**保留 `队列推送唤醒` 子串与后半流程文案不变**（`integration-review:6134` 只断言含 `队列推送唤醒`）。
- `scripts/mailbox-watch.mjs` 其余文案：`ensurePassiveHint`（`:1135` 含 `WATCH_WAIT_NOT_EXPECTED` 通用被动提示）、`wait` 拒绝 `WATCH_WAIT_NOT_EXPECTED`（`:2414`）均已是通用逻辑不动；grep 源码确认无其它写死 `kind === 'codex-queue'` 的逻辑分支遗漏（除明确属 codex 策略的分支与 `teamwork-config.mjs:374` 刻意保留的 codex 唯一性段）。

### 9.3 `templates/AGENTS.teamwork.md` 与 `docs/agent-onboarding.md`

- **`templates/AGENTS.teamwork.md`**：受管核心段运行生成器 `init.mjs:717` 已是 `push/manual` 通用措辞，不改受管段文本。静态模板 `:43-45` 的 `wake.kind` 枚举在第 44 行把 push 只列了 `codex-queue`——最小泛化：保留现有 `codex-queue`（push，仅 `executor`…）子句不变，在同条或紧接短句补 `command-argv`（push，受控 argv 模板，必填显式 `binaryPath`/`argvTemplate`/非空大小写敏感 `threadId`）一句（保持总篇幅紧凑、不碰 `:43` 标题与 `:45` `manual-pending`/`subagent` 子句，必留子串 `integration-review:759-774` 全部原样通过）。`docs/wake-channels-design.md` 写顶部演进注记 + 文末 v0.7.1 注记节（§9.5）。
- **`docs/agent-onboarding.md`**：
  - 已核实测试位置：行数 `integration-review.test.mjs:929-931`（`150..220` 行，当前 **212** 行 → **净增行数 ≤8**）；必留子串 `:955-986`；禁词 `:988-995`（含 `validateTeamworkConfig`、`--force`、`WATCH_ACK_MISMATCH`、`确认单`、`522 行` 等——**新增文字里严禁出现这些子串**，例如不要写 `--force`）；`:934-937` 取**第一个** ```` ```json ```` 代码块解析 answers——**本次新增内容绝不添加任何 ```` ```json ```` 代码块**（只用行内反引号命令与短列表）。
  - 在布防/排障段（`:151-156` 与 `:179` 附近）把「只改 `wake` 不重跑 `init` 会按旧文案催挂 wait」限定为「**手工直接编辑名册**时」（因 `bind-wake` 会自动同步 AGENTS 核心段），并用紧凑短段落补 `probe-wake`（只读选层探测）→ 成员会话自报 threadId（不按最新文件猜）→ `bind-wake [--restart]` 显式绑定/切层 → 核对 `status`/`doctor` 的流程（净增 ≤6 行，实现后跑 `:929-995` 测试实测确认）。

### 9.4 `docs/protocol.md` 精确段落修改（保留全部测试锁定子串） 另外把 `protocol.md:191` 与 `:289` 的 push 例子括注补为通用「`codex-queue`/`command-argv` 等 push 驱动」形式（保留原 `codex-queue` 词与既有测试子串，改后跑协议子串测试确认）。

需改行（按 v0.7.0 当前行号，实现时以内容锚点定位）：
- `:403-412`（`wake` 字段/kind/白名单段）：kind 列表加 `command-argv`（四值），`WAKE_KEYS`/嵌套白名单说明加 `argvTemplate`，`:412`「仅 `codex-queue` 可配 timeoutMs/minIntervalMs」改为「push 驱动（`codex-queue`/`command-argv`）均可配 `timeoutMs`/`minIntervalMs`（区间同原规则）；非 push kind 仍仅允许 `kind`」，并写明各驱动字段规则、`command-argv` `threadId` token 正则大小写保留、`argvTemplate` 2..24 整元素占位符、`extraArgs` 仅 `-` 开头且黑名单按模板静态 flag 去 `=` 前缀生成。
- `:415` 附近示例：保留 `codex-queue` 示例，补 `command-argv` 示例（文档 JSON 代码块不影响 onboarding 测试）。
- `:417-420`：改为「首选 `bind-wake`（校验/互锁/同步 AGENTS 核心段）或手工编辑名册后重跑 `init`（手工改名册不重跑 init 会继续按旧 AGENTS 文案催挂 wait）」；并精确表述配置生效：「常驻 worker 进程只在启动时读一次配置；默认 `autoRearm` 下下次投递换代（`spawnWatcher`）重读，需立即生效用 `stop` → `ensure` 或 `bind-wake --restart`；`runWakeHook` 另在持 `push.lock` 后比对磁盘与内存 `agent.wake`，不一致则放弃本次推送（`reason:'config_changed'`）且不写完成账本/不改压制表」。保留 `:419-420` 中关于换代 `spawnWatcher` 重读的有效事实，消除与「worker 只读一次」的表面矛盾。
- `:423`：`push（codex-queue）` 改为 `push（codex-queue / command-argv 等 push 驱动）`（保留测试锁定子串——先核对 `:776-786`/`watcher-review:7711-7730` 锁定的是哪些子串，均不含只含 `codex-queue` 的整句，改后跑测试验证）。
- `:432`：`doctor` `wake` 摘要键清单加 `targetCheck`/`targetVerified`（只增键），并写明 `threadReady` 是端点预检结果（`format-only` 时仅格式通过）、`targetVerified` 表示存在性已被文件系统精确核验。
- `:435-446` push 段：把 `codex queue` 五源解析、`--thread/--message` argv、线程预检三源、`session_index`/rollout 规则明确标注为 **`codex-queue` 驱动专属实例**，补 `command-argv` 的显式 `binaryPath`/模板 argv/显式预检与错误码（`WAKE_NOT_CONFIGURED` 配置形态失败、`WAKE_BINARY_NOT_FOUND`、`WAKE_THREAD_NOT_FOUND`）及 `shell:false`。
- 监控布防/`status`/CLI 章节完整登记 `probe-wake` 与 `bind-wake`：允许 flag 与参数规则、在 `resolveContext` 前分派（`--agent` 在 probe 是过滤参数、在 bind 是目标本机 executor 参数；两者均拒重复 flag/空值/非允许 flag）、退出码与 stdout/stderr 约定（`watch_error=<code>`、失败 `stdout` 空、成功 pretty JSON）、两命令完整 JSON schema、`probe-wake` 无时间戳同状态逐字节一致与严格只读不变式（含 `status` 子进程白名单 env 与 `GIT_OPTIONAL_LOCKS=0`）、切换互锁三种 blocker 码与 `pidAlive` 不看心跳的语义、全局 `config-bind.lock` + 本身份 `push.lock` 锁顺序与锁内重读防丢更新、运行 worker 涉及 push 切换须 `--restart`（先停后写再启）或先 stop 规则、两 tmp 与先 AGENTS 后 config rename 及崩溃窗口由 `init` 修复、BOM/EOL/缩进写回归一化与 `$comment` 保留、`AGENTS` host 解析链（分层与非分层公共段都含 host 行）与治理段按 `init` 同函数渲染；`bind-wake` 支持 flat 与联邦本机机器段（只改本机 `machines[i].agents` 段）、取消 `WAKE_BIND_FEDERATED_UNSUPPORTED` 与 `WAKE_BIND_AGENTS_HOST_UNKNOWN`、手动 `wake` 的 `WAKE_CONFIG_CHANGED` 返回码、config rename 前原文 CAS 复核、`commitBindWakeFiles` 回滚与 `agentsRestored` 语义、`HOST_TEXT_RE` host 字符规则、`precheckDriverTarget` 不变式与 `tried` 对象形状。 另外完整收录 §7.4.6 错误码与 stderr 标记总表、锁忙与互锁 blocker 标记、`TEAMWORK_BIND_STOP_WAIT_MS`（整数 `[200,15000]`ms 覆盖默认 15000ms 预停等待预算、越界忽略）以及 `bind-wake` 回滚与 `commitBindWakeFiles` 的 `fsImpl` 注入点说明。
- 保留 `integration-review.test.mjs:776-786,951-952,6851-6869` 与 `watcher-review.test.mjs:7711-7730` 断言的全部既有 `protocol.includes(...)` 子串（实现后先跑这些定向测试确认）。

### 9.5 其余文档、版本与 CHANGELOG/README

- `scripts/init.mjs:66` `FRAMEWORK_VERSION = '0.7.1'`。
- `CHANGELOG.md`：在 `## [0.7.0]` 前插入 `## [0.7.1] - <实际发版日期>`，含「新增」（`command-argv`、`probe-wake`、`bind-wake`、`--restart`、`doctor.wake` 的 `targetCheck/targetVerified`）、「变更/安全边界」（驱动白名单注册表、`codex-queue` 兼容不变、worker 配置生效与旧配置拒推纪律、只读探测与不自动降级承诺）；底部 compare 链接区按**降序**惯例在 `[0.7.0]: ...` 链接行**上方**插入 `[0.7.1]: https://github.com/Zehee/agentTeamWork/compare/v0.7.0...v0.7.1`。
- `README.md`：
  - 保留 `integration-review.test.mjs:919-925` 锁定的 README 必需子串（先读该测试确认）；`:180` 附近 push 通道简介补 `command-argv`/`probe-wake`/`bind-wake` 简述（3–6 行紧凑段落）。
  - 测试计数在最终代码与测试定稿后，用脚本按磁盘真实 `^test(` 行数（watcher/integration/lifecycle）与 `smoke.mjs` `EXPECTED_CHECKS` 重算并一次同步：徽章 `tests-N%20passed`、正文两处 `N 项端到端测试`（`:64` 粗体与 `:89` 卡片）、验证表 4 行（`README.md:288-291`）、命令行 4 行 `# N 例` 注释（`:294-297`）。改后跑 `发布一致性` 测试。
- `config/teamwork.config.example.json` 不动。

---

## 10. 测试契约（新增用例矩阵与既有守卫回归清单）

通用纪律：全部用临时目录（`t.after` `rmSync` 带 `maxRetries` 重试清理）；所有子进程 `shell:false`、`windowsHide:true`、明确 `timeout`，长驻 worker/fake 进程在 `t.after` 中先 `stop`+等待退出再清目录（防 Windows EBUSY）；Node 18 兼容（禁 `import.meta.dirname`/`toSorted`/`Object.groupBy`/`Promise.withResolvers`）；路径用 `path.join`（含空格路径参数断言双引号包裹）；**绝不调用真实 codex 推送、绝不读写真实 `~/.codex`**。子进程 env 中隔离 `CODEX_HOME` 时，`ProgramFiles`/`LOCALAPPDATA` 必须设为**非空临时空目录路径**（`wake.mjs:883-885` 对空串 env 会回退真实 `C:/Program Files`）——统一写为 `'C:\\empty-temp-pf'` 下的真实临时空目录路径。

### 10.1 新增测试分布（顶格 `test(`，最终按实际数量同步 README）

预估新增约 **24–30 个**顶格 `test(`（以覆盖下面全部编号点为准，不凑数；新增几个就按实际同步 README 四处计数与 `发布一致性`）。

**A. 配置与驱动纯函数（watcher-review）**
1. `WAKE_KIND_ORDER` 与 `WAKE_KIND_META` 四键顺序与逐键一致性：更新既有 `:2961-2966` 为四键 `deepEqual`（不另起重复测试），并在其内或相邻新测试中补 `Object.keys(WAKE_KIND_META)` 精确等于 `['session-wait','codex-queue','manual-pending','command-argv']`、每个 push 驱动 `WAKE_KIND_META[d.kind]` 与 `d` 的 `category/waitExpected/backend` 一致；`:147` 未知 kind 消息含按该顺序 join 的列表；`WAKE_KEYS` 含 `argvTemplate`。
2. `codex-queue` 零回归补充负向：在现有 `:2984-3075` 全过基础上，补 `codex-queue` 传 `argvTemplate`（合法 UUID threadId）抛 `TeamworkConfigError`；**`codex-queue` 的 `extraArgs:['foo']`（不以 `-` 开头的普通字符串）仍合法且原样保留在规范化结果中**（验证参数化 `requireDashPrefix:false` 未误伤 codex）；`session-wait`/`manual-pending` 传 `argvTemplate` 仍报 `/仅允许 kind/`。
3. `command-argv` `validateConfig` 矩阵：`role` 非 executor 报 `${label}：command-argv 仅允许 role=executor`；`threadId` 大小写保留（如 `'MySession_A'`）、长度 1 与 128 通过、129/前导 `-`/含 `/`、`\`、空格、换行拒绝；`binaryPath` 缺失/空串/相对路径/`.CMD` 后缀拒绝、含空格绝对路径通过；`argvTemplate` 长度 1/25 拒绝、2/24 通过，`{message}` 或 `{threadId}` 缺失/重复、`x{message}` 部分插值、`{foo}`、`'--'`、空元素、换行拒绝；规范化返回键序 `['kind','threadId','binaryPath','argvTemplate',...]` 与 `extraArgs` 空数组省略。
4. `forbiddenExtraArgRe` 与 `extraArgs` 规则：模板含 `'--session=abc'` 时 `extraArgs` 的 `'--session'`、`'--session=other'` 均拒绝（验证去 `=` 前缀后仍能防覆盖）；模板静态 flag `'--message'`/`-m` 同样禁；模板内正则特殊字符 flag（如 `'--a.b+'`）经转义不误匹配 `'--aXb'`；模板无 `-` 静态 flag 时仍禁裸位置参数（不以 `-` 开头）、`'--'`、花括号；`extraArgs` 允许模板外新 flag；`buildArgv` 把含空格/双引号/换行的指针文本与含空格的静态参数各作为**单一** argv 元素输出、`{threadId}` 大小写原样替换，末尾拼接 `extraArgs`。
5. 唯一性矩阵：`codex-queue` 跨不同 `binaryPath` 重复 UUID（大小写不同规范化后同）仍报 `/全仓重复/` 且消息格式与 v0.7.0 原样；两个 `command-argv` 同 `binaryPath` 同 `threadId` 拒绝、**不同 `binaryPath` 同 `threadId` 允许**；`command-argv` 的 `binaryPath` basename 为 `codex.exe`（或 `codex`）且 `threadId` 与某 `codex-queue` UUID（忽略大小写）相同 → 拒绝并报含 `全仓重复`；两个指向 codex 二进制的 `command-argv` 同 UUID 不同大小写也判重；`command-argv` `threadId` 大小写不同视为不同 token。
6. `endpointUniquenessKey(wake, { platform: 'win32' | 'linux' })` 纯函数：win32 下 `C:\Tools\X.exe` 与 `c:/tools/x.exe` 归一键相同，`linux` 下保留大小写区分；驱动 `resolveEndpoint` 只回显式配置值（不读 env/目录）。

**B. `precheckTarget`/`buildArgv` 与 push 运行集成（watcher-review）**
7. `precheckDriverTarget`/`driver.precheckTarget` 契约：`codex-queue` 在临时 `CODEX_HOME`（含 `session_index.jsonl` 或 `rollout-*-<uuid>.jsonl` 精确后缀文件）与 fake `binaryPath` 下返回 `binaryOk/threadOk/errorCode:null` 与 `targetCheck:'filesystem-exact'`、`driverId`；`command-argv` 缺 `argvTemplate`/`argvTemplate` 非法/`extraArgs` 黑名单冲突但 `binaryPath` 有效与 `threadId` 格式合法 → 返回 `errorCode === 'WAKE_NOT_CONFIGURED'` 且 `!(binaryOk && threadOk)`（验证 §6.2 等价不变式），不抛未捕获异常、不依赖 inflight 写入后才失败；非法 `threadId` 格式返回 `WAKE_THREAD_NOT_FOUND`；`tried` 元素恒为 `{ source, detail }` 对象（含 explicit 分支）。
8. `runWakeHook`/`executeManualWake` 用注入 `runner` 对 `command-argv` 全链路：
   - 自动 `runWakeHook`：runner 收到的 `binary` 为显式 `binaryPath` 原始字符串、`argv` 为模板替换后数组（指针是单个元素、含完整 `id=<notificationId>` 与 `seq=`、`{threadId}` 处为原大小写 ID）、`extraArgs` 拼接正确；记录账本 `ok`/`binaryResolved` 写入正常；
   - **API `options.extraArgs` 覆盖优先**：调用 `runWakeHook`/`executeManualWake` 时传与 `wake.extraArgs` 不同的 `options.extraArgs` → 最终 argv 末尾是 `options.extraArgs`（验证局部 `extraArgs` 变量未变死代码）；
   - **绕过 `validateTeamworkConfig` 直接 API 传缺 `argvTemplate` 的 `command-argv` wake** → 返回预检失败（不写 `inflight`、不调用 runner、写 `failed` 记录且 `errorCode` 为 `'WAKE_NOT_CONFIGURED'`、`inflight` 残留数为 0）；
   - `codex-queue` 同 runner 路径 argv 长度仍恰 5、首 4 项 `['queue','--thread',id,'--message']`；
   - 手动 `executeManualWake` 在 `command-argv` 下 `pushed` 且不读写 suppression 表；非 push kind 调 `executeManualWake` 报 `WAKE_NOT_CONFIGURED` 且 message 为泛化文案（同时含 `codex-queue` 与 `command-argv`）。
9. **push 失败不自动降级挂 `wait` / 不改配置**（用户硬边界锁定）：分别模拟预检失败（`WAKE_BINARY_NOT_FOUND`/`WAKE_THREAD_NOT_FOUND`）与 runner 返回 `rc:1`/`timedOut:true`：（测试夹具先通过扫描投递/confirm 种子一条未 ack pending 到 state，使 `doctor.mjs:925` 的 pending 归因条件满足后进入 `push-failed`/`wake-blocked` 分支断言。）
   - `runWakeHook`/`executeManualWake` 返回失败/写 `failed` 记录后：磁盘 config 字节不变、`validateTeamworkConfig` 后 `resolveWakeKind` 仍是原 push kind、`computeWakePlan` 不变、`waitExpected` 仍 `false`、`status.wake` 精确 `{ kind, waitExpected:false }`（无新增键）、`status` 的 `waitPresences` 无新增 presence、`ensure` 的 `nextAction` 仍 `{ action:'passive_poll' }` 且无 `afterSequence` 键；`doctor` 对该身份给出 `push-failed` 或 `wake-blocked`（非 `session-wait` armed 逻辑）。`command-argv` 的 `pending`/`pending --brief --json` 顶层键集与 `codex-queue` 的完全一致。
10. **自动 `runWakeHook` 与手动 `executeManualWake` 磁盘配置一致性拒推（`config_changed`）**：真实临时 `mainRoot` 写合法 `teamwork.config.json`（或 `passthrough.configAbs` 指向临时文件）：① worker 内存 `config` 用旧 `threadId A`，磁盘 config 改为 `threadId B`（或 `session-wait`）→ 调 `runWakeHook`：断言 **runner 0 次调用、无新 `inflight` 记录写入、suppression 文件字节不变、返回 `result:'ignored', reason:'config_changed'` 且 stderr 捕获含 `wake_warning=WAKE_CONFIG_CHANGED`**；② `command-argv` 内存 `argvTemplate` 为 T1、磁盘仅改 `argvTemplate` 为 T2（其它字段全同）→ 同样拒推（验证比较键含 `argvTemplate`）；③ 手动 `executeManualWake`（或 `mailbox-watch.mjs wake`）在磁盘 config 已改而传入内存旧 `config` 时返回 `{ status:'failed', code:'WAKE_CONFIG_CHANGED', notificationId }` 与 `exit:1`、**不写 inflight 或 failed 账本记录文件、不动 suppression、runner 0 次**（其中额外包含一个子用例：旧 `threadId` 在临时 `CODEX_HOME` 不存在导致预检本也会失败，仍因 stale 检查在 `:1896` 前优先命中而返回 `WAKE_CONFIG_CHANGED` 且 `wake/records` 零新增文件）；④ 内存侧直接传**未经 `validateTeamworkConfig` 的原始 raw `config`**（含缺省 `timeoutMs`/`minIntervalMs` 未补的 `wake`），磁盘写同一份 raw 文件——恢复两者内容一致时因内存侧也用驱动 `validateConfig` 规范化，**不会误判 stale 而正常推送**（专测防御规范化）;⑤ 对照组「`mainRoot` 下无 config 文件」正常放行（兼容现有合成单测）。
11. `command-argv` 下 `wait`/`ensure`/`status`：executor 配 `command-argv` → `wait` CLI 立即 `WATCH_WAIT_NOT_EXPECTED`（在参数校验前）、`ensure` `waitExpected:false` 且 `nextAction:{action:'passive_poll'}`（无 `afterSequence` 键）、`next` 字符串保持原被动提示、`status.wake` `deepEqual` 精确 `{ kind:'command-argv', waitExpected:false }`、`resolveWakeKind==='command-argv'`。

**C. `evaluateLayerSwitchBlockers` 纯函数与 `doctor`（watcher-review / integration-review）**
12. `evaluateLayerSwitchBlockers` 全矩阵：
    - `recordsUnreadableCount > 0` 在 `currentCategory` 或 `targetCategory` 为 push 时产生 `WAKE_SWITCH_RECORDS_UNREADABLE`，纯 `session-wait`→`manual-pending`（两者均非 push）不产生；
    - 新鲜 `inflight`（`spawnAt` 差值等于 `timeoutMs+grace` 边界上仍阻断、超过 1ms 放行、未来 `spawnAt > now` 阻断）匹配 `agent` 与 `mode`，其它 agent 的 inflight 不阻断本 agent；
    - `targetWaitExpected === false`（含 push 与 `manual-pending`）时 `p.alive === false` 但 `p.pidAlive === true`（模拟休眠心跳过期进程仍活）也阻断 `WAKE_SWITCH_ALIVE_WAIT`；`targetWaitExpected === true`（`session-wait`）不触发该 blocker；
    - 三类 blocker 同时满足时返回顺序精确 `['WAKE_SWITCH_RECORDS_UNREADABLE','WAKE_SWITCH_INFLIGHT_PUSH','WAKE_SWITCH_ALIVE_WAIT']`。
13. `doctor` `command-argv` 与只读/安装副本：
    - `doctor --json` 对 `command-argv` push 身份：`wake.kind === 'command-argv'`（修掉硬编码）、`targetCheck === 'format-only'`、`targetVerified === false`、格式 ok 时 `threadReady === true`、`binaryReady` 随显式文件有效/缺失而变（且当 binary 缺失但 `threadId` 格式合法时 `binaryReady === false` 而 `threadReady === true`，验证两端维度正交）；`codex-queue` 的 `targetCheck:'filesystem-exact'`、`targetVerified === threadReady`、原字段（`threadIdPrefix`、`binaryResolved` 含 `~` 脱敏、`lastWake*`）不变；测试用 `Object.keys` 或显式断言确认 `wake` 只比 v0.7.0 多出这两键；
    - `WATCH_UNEXPECTED_WAIT` 在 `command-argv` 与 `codex-queue` 下 issue `code` 正常且 message 分别含对应 kind（codex 下 message 与 v0.7.0 原文逐字节一致）；
    - `doctor` 默认文本与 `--compact` 逐字节一致，格式行结构未变；运行前后对目录（含不存在的 `wake/`/`stateDir` 不创建断言）做字节+`mtimeMs` 快照完全不变（含配置 `binaryPath` 指向 fake binary 时确认 doctor 从不执行该 binary——fake binary 若被执行会写标记文件，断言标记文件不存在！）；
    - `RUNTIME_REQUIRED` 含 `scripts/lib/wake-drivers.mjs`；`init` 安装副本后 `doctor` `runtimeFiles.ok:true`；模拟 v0.7.0 旧副本（删掉安装目录里 `scripts/lib/wake-drivers.mjs` 并把 `.agentTeamWork-version` 写 `0.7.0`）→ `doctor` 报 `missing` 含该文件与版本 mismatch → 跑 `init` 升级 → 新文件存在、`runtimeFiles.ok:true`、`legacyResidue:[]`、无 `RUNTIME_LEGACY_COPY_RESIDUE`/`RUNTIME_FILES_MISSING`。
14. `wake-drivers.mjs` 纯度守卫与源码守卫回归：测试读源码断言 `wake-drivers.mjs` 的 import 不含项目相对文件（只许 `node:path`），`evaluateLayerSwitchBlockers` 在运行时对纯数组输入不触盘；`watcher-review` 既有 `:887-895`、`:954-962`、`:1312-1324`、`:2050-2084`、`:3262-3267`、`:5475-5505`、`:7289-7291` 源码守卫测试**不改一行直接通过**（合并进一次源码自检断言也可，但主要靠原测试直接跑过）。

**D. `probe-wake` CLI（watcher-review）**
15. 参数与错误码矩阵：非 `bind-wake` 传 `--thread-id`/`--kind`/`--binary-path`/`--argv-template`/`--extra-args`/`--restart`（含 `--restart=`）均 `watch_error=WATCH_BAD_ARGS`；`probe-wake` 传 `--force`/`--apply`/`--brief`/`--host` 或重复 `--agent`/`--agent ""`/`--config ""`（含 `--config=`）均 `WATCH_BAD_ARGS`；`--agent` 指向 coordinator/未知 agent/非本机 executor（`host` 设为与 `os.hostname()` 不同的值）均 `WATCH_BAD_ARGS`；配置 JSON 损坏时 `probe-wake` 报 `WAKE_PROBE_CONFIG_INVALID`、`stdout === ''`、退出码 1。
16. **只读快照 + 无时间戳逐字节确定性 + 子进程环境与联邦行为**：分别建两个夹具（**都测，不用二选一**）：(a) flat 含 2 个本机 executor（一个 push `codex-queue` 配显式临时 fake binary——用 `process.execPath` 副本做原生可执行文件，另配临时 `CODEX_HOME` 会话文件——一个未配置 `wake`）；(b) 联邦 `machines`（本机机器域含 1 个本机 executor + 1 个本机域内远端 executor `host` 为其它机器名，另一个机器域含 1 个其它域 executor）：
    - 运行前后对临时根目录做文件树快照（所有文件相对路径 + 内容 sha256 + `mtimeMs`，并单独记录 `.git/index` 的 `mtimeMs`；未存在的 `wake/`/`stateDir` 目录不存在性也纳入快照）→ 连跑两次 `probe-wake --json`：退出码均 0、`readOnly:true`、两次 stdout **逐字节完全相等**、前后文件字节/mtime 快照完全相等、`.git/index` mtime 未变；未建 `wake/`/`stateDir`/锁/presence；
    - 预置若干未绑定 UUID 的 rollout 文件与 PATH 中 `codex`（win32 用 `process.execPath` 副本命名 `codex.exe`、POSIX 用副本命名 `codex` 并 `chmod 0755`）→ stdout/stderr **不含**任何未绑定 rollout UUID，fake `codex` 从未被执行（可用测试 preload 或 mtime/atime 不变佐证——只读预检根本不 spawn 它）；
    - 联邦下 `skipped` 只含本机机器域内那个远端 executor（其它机器域 executor 不进 `items` 也不进 `skipped`）；本机 host 未在 `machines` 登记的联邦配置跑 `probe-wake` 报 `WAKE_PROBE_CONFIG_INVALID` 而非返回空 `items`；联邦 `probe-wake` 输出的 `bind-wake` 命令在本机执行是有效的（因为 v1.2 支持联邦本机段绑定），测试 19 实际执行该联邦 `bind-wake` 命令模板（把 `<THREAD_ID>` 换成合法自报 ID）验证成功；
    - 放入一条损坏 `.json` record 与一个 `.json.<pid>.x.tmp` 文件：`tmp` 不计入损坏数，损坏 `.json` 使 `switchPreview` 涉及 push 候选 `allowed:false` 且含 `WAKE_SWITCH_RECORDS_UNREADABLE`，纯 `session-wait`↔`manual-pending` 候选不受影响；他人 agent 的 inflight 不影响本 agent。

17. `probe-wake` `status` 失败容错与 advisory 决策表：
    - 让一个 executor 的 `stateDir` 中 `task-<agent>.json` 为非法 JSON 使 `status` 子进程非 0 退出（且不影响另一个健康 executor）→ 整体退出码仍 0，`probed` 仍为本地 executor 总数，坏项 `runtime` 恒 5 键且 `statusOk:false`、其余字段为 null/error 字符串，好项 `statusOk:true`；
    - 验证四种 `advisory.reasonCode` 分支（`unconfigured-default-session-wait`、`explicit-session-wait`/`explicit-manual-pending`、`explicit-push-ready`、`explicit-push-not-ready`）：显式 push 预检失败时 `recommendedKind` 仍保持该 push kind（名册优先）、`keepCurrent:true`、`fallbackKind:'session-wait'`；
    - `upgradeOptions` 仅在本机 codex binary 可用且当前非 codex-queue 时含 `codex-queue` 单项，`prerequisite` 含 `<THREAD_ID>`；`nextCommands` 非空、含绝对 `--config`/`--state-dir` 与双引号包裹路径，所有 `<THREAD_ID>` 占位精确匹配字符串 `<THREAD_ID>`（无 `<自报...>` 混用）；`capabilities`/`switchPreview`/`items` 键序与排序断言稳定；`TEAMWORK_CONFIG` 指向自定义名册时 `probe-wake`（不传 `--config`）读取的 `configPath` 等于该文件且传给 `status` 子进程的也是它（可在自定义名册设特殊 agent 名验证只探测该名册成员）。

**E. `bind-wake` CLI（watcher-review / integration-review）**
18. 参数预检矩阵（全部 `WATCH_BAD_ARGS`、退出 1、`stdout === ''`、config 与 AGENTS 零变化）：缺 `--agent`/缺 `--kind`、coordinator id、未知 agent、非本机 executor、`--kind bogus`、非 push 带 `--thread-id`/`--binary-path`/`--argv-template`/`--extra-args`、push 缺 `--thread-id`、`command-argv` 传 `--binary-path auto`、`command-argv` 的 `--argv-template` 非 JSON 或非数组 JSON、`--extra-args` 非数组 JSON、`--restart=true`、`--json=1`、重复 `--kind`、吞 flag 形式 `--thread-id --restart`、`bind-wake` 传 `--force`/`--apply`/`--brief`。
19. 位置边界、flat 与联邦本机段写回：raw 目标 id 0 条（未知 agent）归测试 18 报 `WATCH_BAD_ARGS`；raw 本地槽位数组中目标 id **2 条重复** → 在 `validateTeamworkConfig` 前报 `WAKE_BIND_CONFIG_INVALID`；`--config` 指向 `mainRoot` **外部**（含 `..` 目录、或 mainRoot 同级 `..foo` 目录名的合法边界对照——验证只有真越界 `../` 被拒而 `mainRoot/..foo/config.json` 不误拒）→ 越界报 `WAKE_BIND_CONFIG_INVALID`；`--config` 指向 `mainRoot` 内自定义文件名（如 `custom-teamwork.json`）→ 成功写该文件且不创建/不改 `<mainRoot>/teamwork.config.json`，`nextCommands` 与 `--restart` 的 `--config` 均为该文件绝对路径；UTF-8 BOM 配置可绑定并写回为无 BOM LF 2 空格格式，CRLF 归一化为 LF（协议已声明）；同 kind 重绑保留非空 `$comment`、跨 kind 不带旧 `$comment`；`command-argv` 写盘 `threadId` 原大小写、`codex-queue` 写盘为小写 UUID。**新增联邦写回测试**：默认 `init --yes` 生成的 `machines` 联邦名册（或含两个机器段的构造名册，本机段含 neko，他机段含 puma）→ 在本机对 neko 执行 `bind-wake` push（含 `--work-root`）成功，断言只改 `raw.machines[本机索引].agents[neko].wake`，**他机段 raw 对象 JSON 逐字节不变**、本机段其它 agent 不变、AGENTS 按本机 `machineId`/`scopeRel` 正确更新；本机 host 未登记在 `machines` 时 `bind-wake` 报 `WATCH_BAD_ARGS`（`probe-wake` 不带 `--agent` 报 `WAKE_PROBE_CONFIG_INVALID`）。
20. `codex-queue` 与 `command-argv` 预检和唯一性 fail-closed（全程临时 `CODEX_HOME` 与临时 fake binary，绝不碰真实 home）：
    - 预置 UUID A 的精确 rollout（以及 **mtime 更新但 UUID C 不属于目标**的干扰 rollout 文件）：`bind-wake` 绑 UUID A 成功（`status` 首次为 `'switched'`、`targetCheck:'filesystem-exact'`、`targetVerified:true`）；绑不存在的 UUID B 报 `WAKE_THREAD_NOT_FOUND`、config 与 AGENTS 字节及 mtime 不变、stdout 不含 UUID C；绑已被另一 executor 占用的 UUID 报 `WAKE_BIND_CONFIG_INVALID`（message 含 `全仓重复`）、零写盘；
    - `command-argv`：首次切 `command-argv` 带合法 `--binary-path` 与 `--argv-template` 与大小写混合 `--thread-id` 成功，`targetCheck:'format-only'`、`targetVerified:false`、config 保留大小写；缺 `--argv-template` 或坏模板（如 `{message}` 两次）报 `WAKE_BIND_CONFIG_INVALID` 零写盘；显式 `binaryPath` 后缀为 `.cmd` 在 `validateConfig` 阶段报 `WAKE_BIND_CONFIG_INVALID`（配置格式预检，message 含 `WAKE_BIND_CONFIG_INVALID`），普通绝对路径格式合法但文件不存在则过参数/配置校验后在锁内预检报 `WAKE_BINARY_NOT_FOUND`（测试分别断言这两个清晰分阶段错误码）；同 `binaryPath` 同 `threadId` 重复绑定另一成员报 `WAKE_BIND_CONFIG_INVALID`（message 含 `端点绑定重复`）；
    - 同 kind 重绑继承与覆盖：codex 重绑换 `threadId` 保留旧 `binaryPath`/`extraArgs`/`$comment`；`--binary-path auto` 清掉自定义 `binaryPath` 键（回到五源）；`command-argv` 换 `--argv-template` 与旧 `extraArgs` 冲突时先报 `WAKE_BIND_CONFIG_INVALID`，加 `--extra-args '[]'` 后成功清空 `extraArgs` 并更新模板；跨 kind 切换（如 codex → command-argv）不继承 codex `extraArgs`。
21. **幂等 `unchanged` 零写盘与 `--restart` 语义**：① 未配置 `wake` 的成员执行 `bind-wake --kind session-wait`（不传 `--restart`）→ 规范化语义比较 `changed:false`，返回 `status:'unchanged'`、`restart:null`、`workerRestartRequired:false`、`nextCommands:[]`，**config 未被重写（原 JSON 字节与 mtime 完全不变，不强行写入显式 `wake` 键）**；② 连续两次完全相同 push 绑定（不带 `--restart`）→ 第二次 `status:'unchanged'`、`changed:false`、`restart:null`、`workerRunningBefore` 为真实当前 worker 运行布尔，`targetCheck`/`targetVerified` 按当前只读预检如实填充，`nextCommands:[]`，config/AGENTS 字节与 mtime 不变；③ 对同一已绑定 push 配置再执行 `bind-wake --restart`（同配置 + `--restart`）：走预停→锁内判 `unchanged`→锁外 `ensure` 路径 → 返回 `status:'unchanged'`、`changed:false`，`restart` 非空且 `ran:true, ensured:true, ensureStatus 属于合法成功状态（无并发投递夹具下为 'started'，断言 `['started','delivered','already_running'].includes` 或非严格 `'started'` 需夹具无并发事件——定死夹具确保无新投递事件使 `ensure` 恒走 `'started'` 分支，断言 `ensureStatus === 'started'`）`（worker 被干净重启到新进程 pid），config 字节与 mtime 仍不变（`commitBindWakeFiles` 未调用）；④ 另注入构造「锁外乐观快路径未命中（模拟并发修改）→ 锁内判 `unchanged` 且 `preStoppedForRestore:true`」分支单测，断言恢复 `ensure` 只执行 **1 次**（`spawnSyncImpl` 计数 `ensure` 调用次数 === 1，绝不在 `finally` 再跑第二次）。
22. **切换互锁端到端（blocker、边界与 `pidAlive`）**：
    - 预写新鲜 `inflight` record（真实字段 `status:'inflight', agent, mode:'task', spawnAt: Date.now(), at: Date.now(), notificationId:'nf-...'` 于 `wake/records/`）→ 换 threadId/切 kind 被 `WAKE_LAYER_SWITCH_BLOCKED` 拒绝且 stderr 含 `WAKE_SWITCH_INFLIGHT_PUSH`，config 不变（`stateDir` 允许因取锁幂等存在 `wake/` 目录，但 config/AGENTS 字节与 mtime 不变）；把 `spawnAt` 拨老超龄后成功；
    - 放一个 `wake/records/<bad>.json` 内容为 `{broken` → 切 push 相关层报 `WAKE_LAYER_SWITCH_BLOCKED` 且含 `WAKE_SWITCH_RECORDS_UNREADABLE`；而纯 `session-wait`↔`manual-pending`（worker 未跑且配置合规，且夹具给 coordinator 配好合法 `host` 避免 host 问题干扰本测试目标）切换不被它阻断；
    - 起一个真实存活子进程（`node -e "setTimeout(()=>{},30000)"`，`t.after` kill 回收）并写入符合 `PRESENCE_NAME` 与内容自洽格式的 presence 文件：先测 `updatedAt` 新鲜（`alive:true`）与**把 `updatedAt` 拨老到 >15s 但 pid 仍存活**（`pidAlive:true` 而 `alive:false`）两种情况 → 切入 push 或 `manual-pending` 都被 `WAKE_LAYER_SWITCH_BLOCKED` 拒绝且含 `WAKE_SWITCH_ALIVE_WAIT`；而切到 `session-wait` 不被该 blocker 拦；终止子进程后重试成功；
    - 外部用 `acquirePushMutex` 持住本 agent `push.lock`（或用测试子进程持锁）→ `bind-wake`（`maxWaitMs:2000` 内未释放）报 `WAKE_LAYER_SWITCH_BLOCKED` 且 stderr 含 `WAKE_SWITCH_PUSH_LOCK_BUSY`，config 不变。
23. **并发 `bind-wake` 防丢更新与锁顺序（`config-bind.lock`）**：
    - 两个子进程并发 `bind-wake` 分别给**不同 executor** 写各自不同的新 `wake`（统一用已就绪的 `command-argv` 夹具（预置 fake binary 与 `argvTemplate` 重绑改 threadId）使并发目标参数互不依赖 Codex 会话文件扫描；或预先用临时 `CODEX_HOME` 登记两个目标 UUID，或一个改 push 一个改 `manual-pending`——确保互锁允许：无 inflight/无 alive wait）：config 锁预算已提至 5000ms，两者直接跑退出码均 0（若极端环境偶发锁忙，测试最多做一次显式重试并记录）后，最终 `teamwork.config.json` 里**两个 agent 的修改同时都在**（无一被另一方旧 `raw` 覆盖丢失）；
    - 同一 agent 并发两个不同 `--thread-id` 的 `bind-wake`：串行后最终 config 是其中一个完整合法结果（无混合字段或 JSON 损坏），完成后状态目录与主目录下均**无任何以 `.tmp` 结尾的本次写盘临时文件残留**（临时命名 `<file>.<pid>.<uuid>.tmp`）；
    - 用真实 `runWakeHook` 在临界区短暂持锁场景或并发 `bind-wake` + 手动 `wake`（fake binary runner）跑压力冒烟：不出现死锁（总超时 <30s）、无两锁顺序倒置导致挂起。
24. **worker 在跑门禁、`--restart` 先停后写再启与锁内复读（真实子进程 worker 或 `spawnSyncImpl` 单测结合）**：
    - 真实 worker 夹具（用 `ensure` 带显式 `--config`/`--state-dir` 起 worker，测试隔离 env 用自包含 fake binary/`FAKE_*` 记录，因 `--restart` 的 `restartEnv` 保留了 `NODE_OPTIONS`/`FAKE_*`/`CODEX_HOME` 也可兼容既有 preload fake，并在 `t.after` 保证 `stop`+等退出再清目录）：
      a) 涉及 push 的切换（`session-wait`→push、push 改 threadId、`push→session-wait`）worker 在跑且**不加 `--restart`** → 全部拒绝 `WAKE_LAYER_SWITCH_BLOCKED` 且 stderr 含 `WAKE_SWITCH_WORKER_STALE`，config/AGENTS 不变、旧 worker 仍在跑；纯 `session-wait↔manual-pending` 在 worker 在跑时**允许**不加 `--restart` 成功且返回 `workerRestartRequired:true`（写后 worker 仍在跑）与 `nextCommands` 含 `stop`+`ensure` 两条命令；
      b) 带 `--restart` 成功切层：返回 `status:'switched'`、`restart.ran:true, ensured:true`（夹具保证重启期间无新事件使 `ensureStatus === 'started'`，并用 `delivered` 用例另测非 `started` 成功）、`stopped` 等于预停前运行布尔（最初在跑则为 true）、`workerRunningBefore` 仍为预停前观测值（不被锁内 false 覆盖）、`workerRestartRequired:false`；重启后 `status` `running:true`、新 pid ≠ 旧 pid、config 与 AGENTS 已同步新层；验证新 worker 使用新 `threadId`（`command-argv` 在重启后投递一条新任务让新 worker 触发自动 push，断言测试 27 的 `recorder.cjs` 日志里收到的 `{threadId}` 位置参数为**新 threadId**；若用 `codex-queue` 则换成在临时 `CODEX_HOME` 已登记的新 UUID 并用 preload 断言 `--thread` 为新值，不拿只匹配 `argv[1]==='queue'` 的 preload 去测 command-argv）；
    - `workerRunningAtStart === false`（原本无 worker）且 `--restart`：成功拉起新 worker（`running:true`），`restart.stopped` 如实为 `false`（命令开始时无旧 worker 可停），`workerRestartRequired:false`；不带 `--restart` 时 `workerRestartRequired:false` 且 `nextCommands` 首条为含 `ensure` 与完整 `--config`/`--state-dir`/`--work-root` 的可执行命令。
    - 自定义 `--config` 文件名 + `TEAMWORK_CONFIG` env：自定义 `--config` 路径 `bind-wake --restart` 后新 worker 通过 `--config <自定义路径>` 读到新 `wake`（`status --config <自定义路径>` 断言 `wake.kind`/端点）；`restartEnv` 保留临时 `CODEX_HOME`（worker 内 `threadReady`/`binaryReady` 不因重启丢 env 而变假）。
    - **外部在预停后抢起 worker 与 `ensure` 各返回分支（拆分为互不混淆的子用例）**：
      - ① 锁内门禁路径：`fake`/测试钩子在预停完成后让锁内重读到 worker 已 `running:true`（可用真实测试子进程占住实例锁模拟）→ 断言抛 `WAKE_LAYER_SWITCH_BLOCKED`、message 含 `WAKE_SWITCH_WORKER_STALE`、config 未写（**不含**「配置已写入成功」）；
      - ② `ensure` 返回 `already_running` 且 `spawned` 非 `true`（含 `{status:'already_running'}` 缺 `spawned` 与 `spawned:false`）→ 断言抛 `WAKE_BIND_RESTART_FAILED`、message 含「配置已写入成功」且提示已有非本次拉起的 worker、配置不回滚；
      - ③ 成功对照两个变体：`fake` 的 `ensure` 分别返回 `{ status:0, stdout: JSON.stringify({ status:'delivered', notificationId:'nf-'+'a'.repeat(20), agent, mode, spawned:true }) }` 与 `{ status:0, stdout: JSON.stringify({ status:'already_running', agent, mode, spawned:true }) }` → 均判成功（`ensured:true`、`restart.ensureStatus` 分别如实等于 `'delivered'` 与 `'already_running'`、`workerRestartRequired:false`，不抛 `WAKE_BIND_RESTART_FAILED`）。

25. **`--restart` 失败分支、单次恢复、stderr 首行与 AGENTS 回滚**（进程内 `runBindWakeCommand(args, { spawnSyncImpl, stdoutWrite })` 为主 + 一次真实 CLI 子进程校验 stderr 格式）：
    - **预停 `stop` 非 0 / 轮询超时（配置零写盘）**：① `fake` 对 `stop` 返回 `{ status:1, stdout:'', stderr:'watch_error=TEST_STOP_FAIL' }`（`workerRunningAtStart` 为 false，新规则下 `preStoppedForRestore` 明确保持 false 不进入恢复助手）→ 断言 rejects `err.code === 'WAKE_BIND_RESTART_FAILED'`、message 含「配置未变更」、`writeOut` 捕获数组长度为 0，config/AGENTS 字节与 mtime 未变；② 锁文件指向真实存活但**不检查 stop 标记**的假 worker 子进程 pid（锁格式合法），`TEAMWORK_BIND_STOP_WAIT_MS=300`（或 `options.stopWaitMs:300`）下 `fake stop` 返回 0 → 超时失败 `WAKE_BIND_RESTART_FAILED`、配置零写盘（`t.after` kill 假 worker 并清锁）；
    - **锁内 `unchanged` 但恢复 `ensure` 失败**：用 `spawnSyncImpl` 在「`--restart` 预停完成后」模拟另一写者已把配置改成同目标（例如在 `fake stop` 实现里顺手改好目标 config 再返回 0——这样锁内重读恰为 `unchanged` 且 `preStoppedForRestore:true`）→ 且令后续 `ensure` 返回 `status:1` → 断言 `err.code === 'WAKE_BIND_RESTART_FAILED'`、message 含「配置未变更（unchanged）」且含恢复失败说明、config/AGENTS 未由 bind 重写、`fake` 收到的 `ensure` 调用次数**恰为 1 次**（无重复 ensure），stderr（真实 CLI 或模拟顶层 catch 格式化后）首行仍为 `watch_error=WAKE_BIND_RESTART_FAILED`；
    - **失败路径恢复 note 不抢 stderr 首行**：构造预停已成功（`preStoppedForRestore:true`）后锁内因互锁 blocker（如新鲜 inflight 记录）失败，且恢复 `ensure` 也失败（`fake` 对恢复 `ensure` 返回非 0）：在真实 CLI 或模拟 `main().then` 顶层 catch 格式化 stderr 后断言 **stderr 第 1 行精确为 `watch_error=WAKE_LAYER_SWITCH_BLOCKED`**（不是 `WAKE_BIND_WORKER_RESTORE_NOTE`，恢复信息以 message 内 `[worker_restore]` 行出现），`stdout === ''`；另测正常恢复 `ensure` 成功路径 note 含「已执行 ensure 恢复」且配置仍未变；
    - **原本无 worker 的预停失败后不乱起 worker**：`workerRunningAtStart === false` 时预停完成但锁内因互锁拒绝 → 恢复函数**不调用 `ensure`**（断言 `fake` 中 `ensure` 调用次数为 0），且清理了预停产生的 `task-<agent>.stop` 标记文件、无残留 stop 标记导致后续 worker 退出；
    - **写后 `ensure` 失败如实报配置已写**：`workerRunningAtStart:false` 下 `--restart` 修改配置，注入 `fake` 使 `stop` 返回 0、`ensure` 返回 `{ status:1, stdout:'', stderr:'watch_error=TEST_ENSURE_FAIL' }` → `err.code === 'WAKE_BIND_RESTART_FAILED'`、message 含「配置已写入成功」，磁盘 config 已为新值且 AGENTS 已同步（不回滚配置），`writeOut` 捕获为空、tmp 全清理；
    - **`commitBindWakeFiles` AGENTS 回滚成功与回滚也失败两分支**：直接单测导出的 `commitBindWakeFiles`：a) `fsImpl` 替身令第一次 AGENTS `renameSync` 成功、config `renameSync` 抛 `EPERM`（重试 5 次仍失败），AGENTS 回滚 `renameSync` 透传真实 rename → 断言抛出 `err.code === 'WAKE_BIND_WRITE_FAILED'`、`err.configWritten === false`、`err.agentsRestored === true`，AGENTS 磁盘逐字节恢复原样、config 未变、无 `.tmp` 残留；b) 替身令 config rename 与**针对原 AGENTS 内容的回滚 rename**都抛 `EPERM`（用计数器区分第 1 次 AGENTS 新内容 rename 放行、后续 AGENTS 回滚 rename 抛错）→ 断言 `err.agentsRestored === false` 且 AGENTS 停留在未回滚状态；再对该失败走 `runBindWakeCommand` 外层恢复逻辑（`runBindWakeCommand` 支持 `options.fsImpl`（规范在 §7.4.3 状态变量区已补）注入同一替身，或直接调用导出的 `restoreAfterPreStopIfNeeded` 传构造的 `err.agentsRestored:false`）断言**不调用 `ensure` 恢复旧 push worker**（保持 worker 停止防双通道），错误 message 明确提示先修 AGENTS 再 ensure。

26. **AGENTS 与 `init` 零漂移对拍（flat + 默认联邦 `init`、host 公共段、governance、roadmap、注入防护）**（integration-review）：
    - **flat 夹具 A（显式先写 flat `teamwork.config.json` 再跑 `init` 接入）**：手工预置 flat `agents`（coordinator 带合法 `host` 或 init 传固定 `--host`）+ `roadmap` + `extraGovernanceRules` 的 `teamwork.config.json` 后再跑 `init --yes`（`init` 在既有 flat 非 `--force` 时保持 flat，`init.mjs:2782-2813`）→ 手写段外标记文本 → `bind-wake` 给成员 1 配 `command-argv`（首个 push，`hasPush` false→true）→ `agentsUpdated:true`、AGENTS 变分层、段外手写文本逐字节不变、治理段符合配置 → 紧接着跑 `init`（**不加 `--force`**）对 `AGENTS.md` 动作为 `unchanged`；
    - **默认联邦夹具（fresh `init --yes` 直接生成的 `machines` 名册——开箱主路径）**：标准 `init --yes --coordinator boss --executor neko ...` 生成的联邦名册上直接 `bind-wake --agent neko` 切 push 与切回，断言本机段写入成功、`init`（不加 `--force`）重跑 AGENTS `unchanged`、`machines` 结构仍为联邦不迁移；
    - **host 公共段与自定义 host 保留（分层与非分层都含 `只能在 <host> 上行动`）**：以 `init --yes --host custom-host-x` 初始化且名册 coordinator 无 `host` 的 flat 仓：`bind-wake` 首次切 push 后的**分层 AGENTS 也含 `只能在 custom-host-x 上行动`**（host 从现有核心段 `AGENTS_START..AGENTS_END` 切片提取，不会被改成 `os.hostname()`）；随后切回 `session-wait` 的非分层 AGENTS 仍含 `custom-host-x`，`init --host custom-host-x` 重跑两次动作均 `unchanged`；
    - **`--host` 与名册 host 注入拒绝**：`bind-wake --host "bad\n<!-- agentTeamWork:END -->"`、`--host "has space"`（含空格不匹配 `HOST_TEXT_RE`）、`--host "x*y"` 均报 `WATCH_BAD_ARGS` 且 config/AGENTS 零写盘；名册 `coordinator.host` 若预置含换行/`*` 值（绕过 validate 的构造或合法解析后人为塞控制字符）导致 AGENTS 渲染前 host 检查 → `WAKE_BIND_CONFIG_INVALID` 零写盘；段外手写文本含假句 `只能在 fake-host 上行动` 不被 ③ 提取（只扫核心段 `AGENTS_START..AGENTS_END`）；
    - 开启治理配置（`extraGovernanceRules` 或 `review-strict`）时 `bind-wake` 前后治理段与 `init` 同源渲染（配置未变时字节一致）；`wakePlan` 不变的重绑 `agentsUpdated:false` 且 AGENTS mtime 不变；交叉/半标记 AGENTS 触发 `wakePlan` 变化报 `WAKE_BIND_AGENTS_MARKERS_INVALID` 且 config/AGENTS 零变化（直接调 `renderFullAgentsForConfig` 传坏标记也同步抛 `code:'WAKE_BIND_AGENTS_MARKERS_INVALID'`）；
    - `init` 重跑对 `command-argv` 的 `wake` 字段（`argvTemplate`/`binaryPath`/`extraArgs`/`timeoutMs`）完整保留（沿用 `integration-review:6102-6154` 模式），分层受管段预算/顺序断言全过；`init` `wakeNotes` 含 `队列推送唤醒` 与新泛化字样。

27. **`command-argv` 真实执行端到端（自包含 recorder 脚本 + 路径含空格 `process.execPath`）**：不依赖 `argv[1]==='queue'` 的旧 preload 过滤，模板与断言顺序固定如下：
    - 测试写普通 `.cjs` 记录器文件 `recorder.cjs`（内容：把 `process.argv.slice(2)` 作为一行 JSON 追加写入 `process.env.FAKE_ARGV_LOG` 指定的 JSONL 文件并以退出码 0 结束；脚本本身在 `.cjs` 文件里可含任意花括号，不放进 `argvTemplate`）。配置 `binaryPath` 为**复制到含空格目录下的 `process.execPath` 副本**（win32 是合法 PE MZ 过 `inspectExecutableFile`，POSIX `chmod 0o755`），`argvTemplate` 定死为 `[recorderCjsAbsPath, '{threadId}', '{message}', '--static tag with space']`（4 个元素，长度 4 在 2..24 内；脚本路径与静态参数均不含 `{`/`}`；占位符 `{threadId}`、`{message}` 各恰 1 次）。
    - 真实 CLI `mailbox-watch.mjs wake --agent <id>` 与 worker 自动 `runWakeHook`（fake `binaryPath` 真 spawn）触发后读取 `FAKE_ARGV_LOG` JSONL：断言每次记录的实参数组（即子进程 `process.argv.slice(2)`）**精确等于 `[<threadId 原大小写>, <指针文本单字符串（含完整 id= 与 seq=）>, '--static tag with space']`**——`recorderCjsAbsPath` 作为脚本路径由 Node 放在 `process.argv[1]`，故 `slice(2)` 的三项正好依次对应模板第 2、3、4 元素；静态含空格参数与指针各为单一元素未被 shell 拆分。环境传 `FAKE_ARGV_LOG` 经默认继承/`restartEnv` 传给子进程（测试把 `FAKE_ARGV_LOG` 临时放进 `process.env` 并在 `t.after` 恢复原值）；
    - `--state-dir`/`--config` 路径也放在含空格目录下：`bind-wake --restart` 子进程调用成功且生成的 `nextCommands` 中路径均以双引号包裹（检查每个路径段前后引号配对存在）；
    - `TEAMWORK_CONFIG` 环境变量场景（父 env 不 trim 原值路径）：不传 `--config` 跑 `bind-wake` 读取并修改的是 `TEAMWORK_CONFIG` 指向的文件而非默认 `teamwork.config.json`，且 `probe-wake` 与 `--restart` 子进程因显式传 `--config` 也作用于同一文件。

28. **`init.mjs` 纯函数与文档契约断言**：`coreAgentsSectionForConfig`/`renderFullAgentsForConfig` 导出为函数，对同一 `finalConfig` 与显式 `machineId`/`host` 输出与 `agentsSection`/`renderFullAgentsMd` 直接调用逐字节一致，且坏标记时 `renderFullAgentsForConfig` 自身抛 `code:'WAKE_BIND_AGENTS_MARKERS_INVALID'`；`protocol.md` 含全部指定关键字符串（定死清单：`command-argv`、`argvTemplate`、`probe-wake`、`bind-wake`、`targetCheck`、`targetVerified`、`config_changed`、`WAKE_CONFIG_CHANGED`、`WAKE_SWITCH_WORKER_STALE`、`WAKE_SWITCH_CONFIG_LOCK_BUSY`、`pidAlive`、`config-bind.lock`、`TEAMWORK_BIND_STOP_WAIT_MS`、`HOST_TEXT_RE`），不含已删除的旧错误码名 `WAKE_BIND_FEDERATED_UNSUPPORTED`/`WAKE_BIND_AGENTS_HOST_UNKNOWN`（实现后 grep 验证协议与源码都未残留这两个已删码）；AGENTS 模板含 `command-argv` 且原必留子串全在；onboarding 行数 150..220、禁词 0、首个 json 块为原 answers 示例；`wake-channels-design.md` 顶部与文末 v0.7.1 注记节存在且历史 §6 原文保留；CHANGELOG 首节 `[0.7.1]` 且含 compare 链接；`FRAMEWORK_VERSION === '0.7.1'`。

### 10.2 既有测试与源码守卫回归核对表（除 §9.1 明列三处外全部原样通过）

- **必须更新**：`watcher-review.test.mjs:2961-2966`（四键 `WAKE_KIND_META` + 标题「四种 kind」）、`integration-review.test.mjs:1660`（`'0.7.1'`）、`integration-review.test.mjs:6871-6873`（`0.7.1`）。**不在 §9.1 这三处之外的任何既有断言被修改或删除**（README 测试计数数字除外，属新增测试记账同步；onboarding 断言若因我们的文档改动失败只能改文档满足断言，不改断言）。新增顶格 `test(` 后按实际数量改 README 计数行，不删改任何 `test(` 标题或已有测试逻辑。
- **源码守卫自动验证**：`watcher-review.test.mjs:887-895`（handover marker < spawnWatcher < lock.release 顺序）、`:954-962` 与 `:3262-3267` 与 `:7289-7291`（ensure 两个长字面量计数 3 与 1）、`:1312-1324`（`writeHandoverMarker(` 恰 2 且切片完整）、`:2050-2084`（三处切片关键词与禁词）、`:2087-2102`（handover 常量/函数体公式）、`:5475-5505`（`delivery` 到 `sleepUnlessStopped` 顺序）全部原样运行通过。
- **结构/契约不变验证**：`status.wake` 全部 `deepEqual`（`:5026,5031,5036,7333`、`integration-review:4987`）、`codex-queue` `Object.keys`/默认值/错误消息（`watcher-review:2984-3075`）、`argv` 长度 5（`:4173-4174,7516-7517`）、`doctor` 默认文本与 `--compact` 逐字节一致及只读快照（`integration-review:4979,5207,6651,6721-6790`）、核心受管段预算与 `wakePlan` 全 false 逐字节（`integration-review:6055-6101,6888-6905`、`watcher-review:7727-7774`）、onboarding 行数/必留/禁词/首个 json 块（`integration-review:929-995`）、`发布一致性`（`integration-review:1562-1600`）全部通过。
- **新模块运行完整性**：`scripts/lib/wake-drivers.mjs` 被 `init` 复制进安装副本且在 `doctor` `RUNTIME_REQUIRED` 中，安装/升级测试 `runtimeFiles.ok:true`、`legacyResidue:[]`。

---

## 11. 验收、评审与发版门禁（顺序硬约束）

1. **设计闭合门禁**：三位第一轮评审（A `agent-22`、B `agent-23`、C `agent-24`）对本设计最新评审稿做 `Agent(resume=...)` 复审，逐项核对 §12 对应条目与原问题是否闭合；如仍有 P0/P1（或评审明确阻断的 P2）继续修订并复审，直到三位都明确给出「未闭合项：0 个」。设计未闭合前不写实现源码。闭合后把本文档头部状态改为「定稿（评审闭合版）」。
2. **实现与代码 diff 评审**：按本稿开发实现与测试；先跑定向测试，再跑本地干净全量四套件。代码 diff 交三位独立只读代码评审（可与设计评审同 agent 或新派，但必须各自明确分工），修复 P0/P1 与阻断项后 `resume` 至**每位明确「无未闭合项」**；若评审后修改了代码/测试/README/CHANGELOG，重跑干净全量四套件全绿并核对 README 计数自洽。
3. **版本与提交推送**：确认 `FRAMEWORK_VERSION === '0.7.1'`、`CHANGELOG.md` 首节为 `## [0.7.1]`、README 计数与测试实际一致、`git status` 无临时残留文件；提交并推送 `origin main`（git 远端操作带 `-c http.sslVersion=tlsv1.2`，配 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never` 与外层 timeout）。
4. **CI 与发版 `v0.7.1`**：等待推 `main` 对应 commit SHA 的 `test.yml` run **六矩阵（`ubuntu-latest`/`windows-latest`/`macos-15-intel` × Node 18/24）全部真实 `success`** 后，打注解 tag `v0.7.1` 并用 TLS1.2 推送 tag，再通过 GitHub API 创建 Release（`draft:false, prerelease:false`，body 取自 CHANGELOG `[0.7.1]` 段），最后二次 API 核验 tag 解析到目标 commit 与 Release URL/flags 正确。全部完成后才结束 v0.7.1 任务并清理临时脚本/日志、更新相关记忆。

---

## 12. 第一轮评审意见处理对照表（供三位评审复审定位）

> 编号说明：A = `agent-22`（P0-1..2、P1-1..15、P2-1..14）；B = `agent-23`（P0-1..2、P1-1..11、P2-1..10）；C = `agent-24`（P0-1、P1-1..7、P2-1..8、测试缺口 1..11）。P0/P1 全部闭合性处理；P2 采纳绝大部分，少量明确取舍并在表中给出落点。
> **第二轮更新注记**：§12 仅作第一轮处置存档；其中提到的「`bind-wake` 仅 flat」「`WAKE_BIND_FEDERATED_UNSUPPORTED`」「`WAKE_BIND_AGENTS_HOST_UNKNOWN`」已在 v1.2 按 §13 修改（联邦本机段已支持、那两个错误码已取消），§12 为第一轮存档，其中与 v1.3 正文冲突处以正文与 §14 为准。

### 评审 A（`agent-22`）
- **P0-1（`WAKE_KIND_META` deepEqual）**：已列 §9.1 第 1 条与 §10.2「必须更新」白名单（`:2961-2966` 改四键，标题改「四种 kind」），不再声称它原样通过；其余既有断言不改。
- **P0-2（`:1660` 版本与 compare 链接）**：§9.1 第 2 条补 `:1660`、§9.5 补底部 `[0.7.1]` 链接插于 `[0.7.0]` 上方（降序惯例）。
- **P1-1（缺 `precheckTarget` 接口名）**：§4 第 10 项把 `precheckTarget(wake, options, runtime)` 作为驱动对象的一等方法本体，`precheckStrategy` 明确降为展示/缓存标签，且 `wake.mjs` 不按字符串策略分支执行预检（只调 `driver.precheckTarget`），消除双源 switch 漂移。
- **P1-2（预检导出与 `tried` 形状）**：§6.3.2/6.3.3 定死导出 `precheckDriverTarget`（单对象入参 `{ kind, wake, env, homeDir, platform, arch, fsImpl }`）、`resolveExplicitBinary`、`precheckDriverTarget` 供 `runWakeHook`/手动/doctor/probe/bind 统一调用；`tried` 统一为 `{ source, detail }` 对象数组（§6.3.2），`wakeNotReadyDetail` explicit 分支单独用 `maskHome` 文案（§6.4）。
- **P1-3（`buildArgv` 在 inflight 后抛错）**：§4.10/§6.2 把 `argvTemplate`/`extraArgs` 形态校验放进 `precheckTarget`（在写 `inflight` 前的预检阶段执行，且要求 `binaryOk && threadOk` 与 `errorCode === null` 严格等价，预检失败走既有 `failed` 记录分支），保证 spawn 前输入合法、绝无悬挂 `inflight`（测试 A.7/B.8 验证直接 API 绕过 config 时不写 inflight）。
- **P1-4（`--flag=value` 绕过黑名单）**：§6.2 `forbiddenExtraArgRe` 改为截取第一个 `=` 前的前缀去重后生成正则；并规定 `extraArgs` 每个元素必须以 `-` 开头（禁裸位置参数追加）。
- **P1-5（codex 判重消息等价）**：§5.5 保留 `:373-378` 原段逐行不动（含拼接全部 codex id 的原消息），`command-argv` 唯一性另起第二段，不再改动 codex 报错文本。
- **P1-6（`WAKE_KIND_META` 键序未定）**：§3.3 定死 `WAKE_KIND_ORDER = ['session-wait','codex-queue','manual-pending','command-argv']` 与 `Object.fromEntries` 构造及 `Object.freeze`，测试锁 `Object.keys` 顺序。
- **P1-7（漏 `stripBom`）**：§7.2 统一 `JSON.parse(stripBom(...))`（`stripBom` 已确认 `:134` 导出），并写明回写无 BOM/LF/2 空格归一化格式。
- **P1-8（`TEAMWORK_CONFIG` 被忽略）**：§7.2 `resolveProbeBindConfigPath` 按 `--config` → `process.env.TEAMWORK_CONFIG` → 默认顺序解析绝对路径，恒作 `explicitPath` 传给 `loadTeamworkConfig`，且所有 `status`/`stop`/`ensure` 子进程恒传 `--config <该绝对路径>` 并删 env `TEAMWORK_CONFIG`（测试 17、27 覆盖）。
- **P1-9（本机规则与范围矛盾/错误码）**：§2 与 §7.2 统一为「probe 支持 flat+联邦本机机器域（`skipped` 只列本机域远端 executor），bind 仅 flat」；本机判定抽 `teamwork-config.mjs` 纯 helper 与 doctor 规则对齐并显式传 `os.hostname()` 不读 `TEAMWORK_HOST`；`probe-wake` 配置错误码独立为 `WAKE_PROBE_CONFIG_INVALID`（§7.3.1、§7.4.6 总表）。
- **P1-10（worker 没跑时缺 `ensure`）**：§7.6 `nextCommands` 第 3 条补 `changed && !workerRestartRequired && restart===null && !workerRunningBefore` 时首条放 `ensure` 命令；测试 21/24 覆盖。
- **P1-11（format-only 不可见与硬编码文案）**：`:955` 用 `${wakeKind}` 插值（codex 渲染逐字节不变）；`wakeNotReadyDetail` 按 `precheckStrategy`/`binaryStrategy` 给脱敏与 format-only 文案；`doctor` 默认摘要行布局保持不动（保护文本解析与 `== --compact` 测试），`targetCheck`/`targetVerified` 在 `doctor --json` 与 `probe-wake` 呈现并在 `bind-wake` `nextCommands` 提示「会话存在性未核验」与协议注明查法（§6.4、§7.6）。
- **P1-12（AGENTS host 对拍失败）**：§7.4.4 定死 `options.host` 回退链（`coordinator.host` → `--host` → 现有 AGENTS `/只能在 ([^\s*]+) 上行动/` 唯一提取 → 分层段可回退 `os.hostname()`，非分层段仍无则 fail `WAKE_BIND_AGENTS_HOST_UNKNOWN`），测试 26 用 `custom-host-x` 专项对拍。
- **P1-13（草稿核对语气与「零写盘」措辞/深拷贝）**：全文已清除未决语气；§7.6/§7.4.4 写明 `checkAgentsMarkers` 无标记 `ok:true` 追加与坏标记 `ok:false`；§7.7（现 §7.5.1）写死 `readWorkerLock` 同步轮询并 catch 损坏；§7.4.5/测试 22 明确「config 与 AGENTS 零写盘」的精确口径（取 `push.lock` 可能幂等创建 `wake/` 目录，测试只锁 config/AGENTS 文件字节与 mtime，不锁 stateDir 树不存在新空目录）；深拷贝定死 `JSON.parse(JSON.stringify(raw))`。
- **P1-14（无法清 extraArgs/binaryPath 死路）**：新增 `--extra-args`（JSON 数组，`'[]'` 清空）与 `--binary-path auto`（codex 回五源）两个 CLI 参数并纳入 `KNOWN_FLAGS` 与 `bind-wake` 允许集（§7.1/§7.4.1/§7.4.4），测试 20 覆盖冲突解开全流程。
- **P1-15（`targetReady`/`targetVerified` 口径）**：§6.2 末「三个正交布尔语义」统一 `binaryReady`、`targetReady`（端点预检，doctor `threadReady` 映射它）、`targetVerified`（仅 `filesystem-exact` 存在性核验）、整体就绪 `binaryReady && targetReady`（§6.3 `probeDriverCapabilities`、§7.3 `health` 与 `advisory` 全部一致引用）。
- **P2 采纳情况**：P2-1（损坏账本仅 push 相关切换阻断）已采纳（§4.1/§7.3/测试 22）；P2-2（`command-argv` 指到 codex 二进制时并入 Codex UUID 命名空间查重）已采纳（§5.5b/测试 5）；P2-3（APFS/symlink 词法比较局限）已采纳并在 §2 与 §7.4.3 写明（符号链接 config/AGENTS 直接拒写防替换链接）；P2-4（`options.extraArgs` 覆盖）已采纳（§6.3.4/测试 8）；P2-5（AGENTS 预算与 init 同策不硬阻断）已采纳改 `warnings` 键（§7.4.3/§7.6，删掉 `WAKE_BIND_AGENTS_BUDGET_EXCEEDED` 错误码）；P2-6（`$comment` 保留与 codex `threadId` 小写写盘）已采纳（§7.4.3 写回细节与 §7.4.4，定死跨 kind 不带旧 `$comment`）；P2-7（`probe` 子进程 env 用 `cleanSubprocessEnv`）已采纳（§7.3.2，且 `probeDriverCapabilities` 传显式 env 读文件不 spawn）；P2-8（锁失败 reason 细分映射）已采纳（§7.4.3 步骤 6 含 `lock_lost`/`lock_corrupt`/`lock_error` 与 `WAKE_SWITCH_PUSH_LOCK_CORRUPT`/`WAKE_SWITCH_PUSH_LOCK_ERROR`）；P2-9（onboarding 行数与禁词）已核实具体测试行号并写入 §9.3（含不加 json 代码块）；P2-10（模板 `:44` 补 `command-argv`）已核实行号并写入 §9.3；P2-11（role 检查只留驱动内）已采纳（§4.4/§5.3）；P2-12（正则单一定义在 `wake-drivers.mjs`）已采纳（§5.2）；P2-13（两次 rename 间崩溃窗口由 `init` 修复）已写入 §7.4.3 步骤 8 与 §9.4；P2-14（大小写与短 flag 取舍写协议）已写入 §6.2/§9.4。

### 评审 B（`agent-23`）
- **P0-1（per-agent 锁 + 锁外读 raw 丢更新）**：§6.3.8 新增全局 `acquireConfigMutex`（`wake/config-bind.lock`），锁顺序固定 config lock → 本 agent `push.lock`（push 路径永不拿 config lock 无死锁）；§7.4.3 把重读 `raw`、重建 `prospectiveRaw`、重跑 `validateTeamworkConfig`、锁内 `previousKind`/`wakePlan`/`unchanged` 判定全部放进配置锁内（步骤 5），锁外乐观 `unchanged` 快路径只读零写盘所以无丢更新（明确论证）；不同 agent 并发写与两 tmp 清理测试 23 覆盖。
- **P0-2（旧配置进程仍可向旧端点 push）**：三管齐下——① §7.4.3 步骤 7 门禁：涉及 push 的变更若 worker 在跑且未 `--restart` 一律 fail-closed（含 `push→session-wait` 与 `session-wait→push`/push 间端点变更，`WAKE_SWITCH_WORKER_STALE`）；② §7.5 改 `--restart` 为**写盘前先 `stop` + 轮询退出、释放锁后再 `ensure`**（失败在写前时报「配置零变更」，写后 `ensure` 失败诚实报「配置已写入」；预停后锁内若仍发现 running 拒绝写盘并 `ensure` 恢复预停 worker）；③ §6.3.6 在 `runWakeHookInner` 持 `push.lock` 后写 `inflight` 前加磁盘 `agent.wake` 与内存 `wake` 一致性检查，不一致返回 `abort_config_changed`（不写账本不改压制不 spawn，测试 10 覆盖），并明确 `push.lock` 不覆盖 spawn 窗口由 `inflight` 记录覆盖已开始 spawn 的事实。
- **P1-1（`TEAMWORK_CONFIG`）**：同 A P1-8，§7.2 与 §7.3.2/§7.5 全部恒传绝对 `--config` 并删子进程 env `TEAMWORK_CONFIG`。
- **P1-2（`status` 子进程非 doctor 同法）**：§7.3.2 给出精确 `spawnSync` 参数与选项（恒传 `--config`、`env: cleanSubprocessEnv({ GIT_OPTIONAL_LOCKS:'0', GIT_TERMINAL_PROMPT:'0', TEAMWORK_WATCH_NO_REARM:'1' })`、`timeout:30_000`、`maxBuffer:64MB`、`shell:false`、`windowsHide:true`），并明确顺序 `spawnSync` 并发度 1（零异步子进程树残留、全部回收后输出），`.git` mtime 纳入测试 16 快照。
- **P1-3（`--restart` env 剥掉 `CODEX_HOME` 与自定义 `--config`）**：§7.5.1 明确 `restartEnv = { ...process.env }` 仅删 `TEAMWORK_AGENT`/`TEAMWORK_CONFIG`/`GIT_DIR`/`GIT_WORK_TREE`/`NODE_OPTIONS`，保留 `CODEX_HOME`/`ProgramFiles`/`LOCALAPPDATA`，绝不用 `cleanSubprocessEnv` 起 `ensure`；`stop`/`ensure` 恒传解析后绝对 `--config`（测试 24/27 验证自定义 config 与临时 `CODEX_HOME`）。
- **P1-4（`stripBom`）**：同 A P1-7（§7.2、§7.4.3、§7.4.6、测试 19）。
- **P1-5（损坏记录阻断纯非 push 切换）**：§4.1 条件 1 收窄到 `currentCategory==='push' || targetCategory==='push'`（测试 12、16、22 覆盖纯非 push 不被卡死）。
- **P1-6（`listWakeRecordsReadOnly` 细节）**：§6.3.7 定死 `withFileTypes:true` + `isFile() && !isSymbolicLink()` + `.json` 后缀、目录 `ENOENT/ENOTDIR` 返回 0/其它目录错误 `unreadableCount:1`、单文件 `ENOENT` 竞态跳过不计/其它错误与解析失败各 +1、`stripBom` 解析（测试 16 覆盖 `.tmp` 不计）。
- **P1-7（锁非 busy 原因误报）**：§7.4.3 步骤 6 按 `lockRes.reason` 分派 `lock_busy`/`lock_lost`（`WAKE_SWITCH_PUSH_LOCK_BUSY` 可重试）与 `lock_corrupt`/`lock_error`（`WAKE_BIND_WRITE_FAILED` + `WAKE_SWITCH_PUSH_LOCK_CORRUPT`/`WAKE_SWITCH_PUSH_LOCK_ERROR`），入 §7.4.6 总表。
- **P1-8（漏 `roadmap` 参数与 host 回退）**：§7.4.4 明确 `agentsSection(..., finalConfig.roadmap, computeWakePlan(finalConfig))` 必传第 5 参、并合并为单一 `renderFullAgentsForConfig` 内部一次算齐 `roadmap`/`governance`/`scriptRel`/`scopeRel`/`machineId`，host 解析链与 `WAKE_BIND_AGENTS_HOST_UNKNOWN` 同上 A P1-12。
- **P1-9（治理段与 `init` 漂移）**：采纳改用与 `init` 同一个 `renderFullAgentsMd` 且治理段传 `governanceSection(finalConfig, scriptRel)`（封装在 `renderFullAgentsForConfig` 内），§7.4.4 与测试 26 覆盖治理配置存在/不变时字节一致、`init` 重跑 `unchanged`。
- **P1-10（漏 `WAKE_KIND_META` 测试与源码守卫）**：§9.1/§10.2 补 `:2961-2966` 必改；§7.1 补齐全部 8 处源码守卫行号与禁串清单（含 `writeHandoverMarker(`、`readHandoverMarker`、`waitForSuccessor(`、`if (command === 'wait')` 等四字面量、`\n      if (delivery) {\n` 区块与 `main().then` 返回码/`process.exitCode` 机制，禁止 `process.exit(0)`）。
- **P1-11（休眠 presence 心跳过期漏判存活 wait）**：§4.1 条件 3 改为 `p.alive === true || p.pidAlive === true`；§7.3.3 给 `readWaitPresences` 加默认 `false` 的 `options.withPidAlive`（默认 `status` 输出零变化）并在 probe/bind 互锁计算时都传 `{ withPidAlive:true }`，target 侧用 `targetWaitExpected === false`（同时覆盖 manual-pending，与 doctor `WATCH_UNEXPECTED_WAIT` 一致）；测试 12/22 用真实存活 pid + 拨老 `updatedAt` 实测。
- **P2 采纳情况**：P2-1（`push.lock` 200ms 偏小）已把 `bind-wake` 的 config/push 锁 `maxWaitMs` 提到 2000ms（§7.4.3），并写明锁忙失败可能幂等建空 `wake/` 目录（测试 22 不断言 `wake/` 不存在）；P2-2（`--restart` 轮询预算 15s 对齐与损坏锁 catch，以及 worker 原本未跑时的语义）已采纳：轮询预算 15s（另加测试可覆盖 env `TEAMWORK_BIND_STOP_WAIT_MS` 见测试 25），worker 原本未跑且 `--restart` 时直接 `ensure` 拉起新 worker（`restart.stopped` 如实布尔，§7.5.2）；P2-3（`nextCommands` 恒输出解析后绝对 `--config`/`--state-dir` 与 `<THREAD_ID>` 统一）已采纳（§7.3.4/§7.6，所有路径统一双引号包裹，命令基于 `cwd:mainRoot` 可执行——因 `--state-dir`/`--config` 均为绝对路径，`locateMainRoot(process.cwd())` 只要在仓内跑即可，模板同时不依赖相对路径）；P2-4（`configPath` 与 `mainRoot` 归属）已采纳为「`bind-wake` 要求 `configPath` 在 `mainRoot` 内」硬校验（§7.2/§7.4.3 步骤 1）；P2-5（`$comment`）已采纳（§7.4.3）；P2-6（`probe-wake` 配置错误码）已补 `WAKE_PROBE_CONFIG_INVALID`（§7.4.6）；P2-7（切入 `manual-pending` 也查 alive wait）已采纳（`targetWaitExpected === false` 覆盖 push 与 manual）；P2-8（POSIX 权限保留、`EPERM/EBUSY/EACCES` 重试、符号链接拒写）已采纳（§7.4.3 步骤 8：`chmodSync(tmp, mode)`、`renameWithRetry` 覆盖 AGENTS 与 config 两文件、符号链接拒写 `WAKE_BIND_CONFIG_INVALID`）；P2-9 各项测试补测（并发不丢更新、自定义 `--config`+`--restart`、`TEAMWORK_CONFIG`、BOM/CRLF、roadmap/governance `init` 对拍、损坏记录只阻断 push、flat 对拍不加 `--force`、fake binary `ProgramFiles` 非空临时目录、worker 清理、`ensure` 失败）已全部落入 §10.1 对应编号测试 20–27 与 §10 通用纪律；P2-10（`probe` 子进程回收约束）通过采用顺序 `spawnSync` 彻底消除异步孤儿问题（§7.3.2）。

### 评审 C（`agent-24`）
- **P0-1（`WAKE_KIND_META` 测试）**：同 A P0-1（§9.1/§10.1.A.1/§10.2）。
- **P1-1（`driver` 在 `:1558`/`:2043` 作用域未定义）**：§6.3.4 明确 `wake.mjs` import `getWakeDriverForKind`，并在 `runWakeHookInner`（`:1231` 后）与 `executeManualWakeInner`（`:1757` 后）各自作用域定义 `const driver = getWakeDriverForKind(kind)` 及 `!driver` 防御早退；两 argv 行用该局部 `driver`。
- **P1-2（丢 `options.extraArgs` 覆盖）**：§6.3.4 用既有局部 `extraArgs`（`options.extraArgs ?? ...` 优先级逻辑不动）传 `{ ...wake, threadId, extraArgs }` 给 `buildArgv`，预检入参也带同一 `extraArgs`（测试 8 专测覆盖优先）。
- **P1-3（漏 `:1660` 版本断言与 compare 链接）**：§9.1/§9.5 已补（`:7782` 保留 `[0.7.0]` 不改也已注明）。
- **P1-4（切出 push 旧 worker 与 AGENTS 双通道）**：已采纳 stop-first fail-closed 规则：§7.4.3 步骤 7 对 `previousCategory==='push' || nextCategory==='push'` 任一涉及 push 且 `workerRunningBefore===true` 未 `--restart` 一律拒写（含 `push→session-wait`）；带 `--restart` 则先在锁外 `stop` 并确认 `running:false` 后才写 config 与 AGENTS（AGENTS 改名发生在旧 worker 退出之后），且 `runWakeHook` 还有 `config_changed` 磁盘比对拒推兜底（§6.3.6/§9.4 `protocol.md` 同步表述）；测试 24 a/b/c 全覆盖。
- **P1-5（绕过 `validateTeamworkConfig` 时 `argvTemplate` 未校验）**：§6.2/§4.10 在 `format-only` 的 `precheckTarget` 内复用纯 `validateCommandArgvTemplate` 与 `extraArgs` 校验，失败映射 `errorCode:'WAKE_NOT_CONFIGURED'` 且保证 `!(binaryOk && threadOk)`，在写 `inflight` 前走既有预检失败 `failed` 记录分支，runner 不 spawn、零悬挂 inflight（测试 7、8 覆盖）。
- **P1-6（`protocol.md` 现有陈述矛盾与漏行）**：§9.4 按行号/锚点逐段列出 `:403-412,415,417-420,423,432,435-446` 修改要求（含 `protocol.md:419-420` 换代重读与进程内单次加载的统一表述、`bind-wake` 首选入口、`:412` timeout 适用面、`:423` kind 例子、`:432` 新键清单、保留测试锁定子串清单），§6.3.6/§8 与设计 §1.4 措辞统一为「进程生命周期内只启动读一次，默认 `autoRearm` 下次投递换代重读；立即生效须重启」。
- **P1-7（`tried` 类型、`maskHome` 与 format-only 线程文案）**：`tried` 统一 `{ source, detail }` 对象数组（§6.3.2，消除类型不一致），`wakeNotReadyDetail` explicit 与 format-only 分支用 `maskHome` 且不拼未脱敏路径（§6.4），codex 分支逐字不动。
- **P2 采纳情况**：P2-1（`:955` `codex-queue` 文案）已改 `${wakeKind}` 插值（§6.4）；P2-2（`wake.mjs` 头/节注释）已列（§6.3.1）；P2-3（缓存键 codex 小写化/format-only 原大小写且不缓存/explicit 键只含 binaryPath）已写（§6.4.2）；P2-4（模板行号 `:43-45`、onboarding 行数/禁词/首个 json 块）已全部核实写入 §9.3；P2-5（`endpointUniquenessKey` 显式 `platform` 参数避免测试随宿主平台飘、win32 大小写归一）已采纳（§4.8/测试 6）；P2-6（`readWaitPresences` 为 async 需 `await`）已按 async 标注（§7.3.3 `await readWaitPresences(stateDir, { withPidAlive:true })`）；P2-7（onboarding/protocol 「手改 wake 不重跑 init」旧句限定为手编名册）已写入 §9.3/§9.4；P2-8（README `:180` 与必需子串保护）已写入 §9.5。
- **C 补充测试缺口 1..11 落实位置**：1（push 失败不自动降级挂 wait/不改配置）→ 测试 9；2（`status`/`pending`/`pending --brief` JSON 不变与 doctor 只增两键）→ 测试 9、11、13；3（v0.7.0 旧安装副本缺新文件 → `init` 升级后 `runtimeFiles`/`legacyResidue` 干净）→ 测试 13；4（含空格 `binaryPath`/静态参数/指针/`nextCommands` 双引号）→ 测试 4、27；5（`--restart` stop 失败、轮询超时、`ensure` 失败与 config rename 失败 AGENTS 回滚——通过导出带 `fsImpl` 注入的 `commitBindWakeFiles` 辅助函数做单测而不加公开测试 flag）→ 测试 25（已在 §7.4.3 步骤 8 落实写盘辅助注入要求，见下方补充说明）；6（`RECORDS_UNREADABLE` 双侧出现、inflight 边界与未来时钟、抢锁 `lock_busy` 与并发）→ 测试 12、22、23；7（`push→session-wait` 在跑 worker 不带 `--restart` 拒写与带 `--restart` 一致路径）→ 测试 24；8（`command-argv` 经 `init` 重跑字段保留，flat 不用 `--force`）→ 测试 26；9（`probe-wake` 单成员 `status` 失败容错退出 0 且其余项正常、远端 `skipped`、`<THREAD_ID>` 不含未绑定 UUID）→ 测试 16、17；10（源码守卫）→ §10.2 与测试 14；11（§9.1/§10.2 补全 `:929-995` onboarding 各断言）→ 已全列入。


---

## 13. 第二轮复审意见处理对照表（供 A/B/C 复审闭合核对）

> **存档说明**：§13 仅为第二轮处置存档，其中涉及的 `ensure` 判据（仅 `started`）等表述已被 v1.3 正文与 §14 取代，现行契约以正文与 §14 为准。

> 第二轮复审输入：A（`agent-22`，P0-1 + P1-1..8 + P2-1..10，未闭合 9）；B（`agent-23`，P1-1..7 + P2-1..20，未闭合 7）；C（`agent-24`，P1-1 + P2-1..9，未闭合 1）。以下 P0/P1 与采纳 P2 均已落实到正文对应条款。

### 评审 A（第二轮）
- **P0-1（默认 `init` 是联邦 `machines`，flat-only `bind-wake` 在默认安装不可用且 `probe-wake` 输出必败命令）**：采纳**方案 A（联邦本机机器段支持）**——§2、§7.2、§7.4.4 改为 `bind-wake` 同时支持 flat 与联邦本机机器段：`locateRawWriteSlot` 在联邦写 `raw.machines[mIdx].agents[idx].wake`（`mIdx` 按 `id === localScope.localMachine.id` 定位，他机段不动），AGENTS 用本机 `machineId`、`mailboxScopeDir(finalConfig, targetSection)` 与 `targetSection` coordinator 渲染（仍写 `<mainRoot>/AGENTS.md`，与 `init` 一致）。取消 `WAKE_BIND_FEDERATED_UNSUPPORTED` 码；`probe-wake` 在联邦生成的 `bind-wake` 命令因此直接可用（测试 16 实跑该模板、测试 19 专测联邦只改本机段，测试 26 用 fresh `init --yes` 默认联邦名册做 `bind-wake`+`init` `unchanged` 对拍）。测试 26 flat 夹具也明确改为「先手写 flat `teamwork.config.json` 再 `init --yes`（非 `--force`）」。
- **P1-1（未知 agent 0 条 vs >1 错误码不一致）**：§7.2、§7.4.3 步骤 0/4、§7.4.6、测试 18/19 全部统一：本地槽位 `rawList` 中目标 id **0 条 → `WATCH_BAD_ARGS`**、**>1 条重复 → `WAKE_BIND_CONFIG_INVALID`**（在跑 `validateTeamworkConfig` 前判）。
- **P1-2（§6.2 预检不变式三套说法残留草稿语气）**：§6.2 `extraArgs` 段与 `precheckTarget` 段已整体重写为唯一规则（`binaryOk` 恒为真实 binary 结果；`threadOk = threadIdFormatOk && shapeOk`；`errorCode` 优先级 `WAKE_BINARY_NOT_FOUND > WAKE_THREAD_NOT_FOUND > WAKE_NOT_CONFIGURED > null`；始终两端都算不早退；显式写明已核实源码 `:1428/:1896` 条件为 `!binaryOk || !threadOk`、`errorCode` 只被抄写）；§4.10 同步。已清除「需核对/或/实现时必须」等备选句，连同原 §6.3 `allowMissing` 与 §6.4 `:911` 草稿语气一并清理。
- **P1-3（恢复 `console.error` `watch_error=NOTE` 抢 stderr 首行）**：§7.4.5 改为把恢复 note 拼进原 `err.message`（`\n[worker_restore] ...`）后 `throw err`，不新增 `watch_error` 行也不改顶层 catch 代码 → stderr 第 1 行恒为原始 `watch_error=<原始code>`，恢复信息在其后行；测试 25 专项断言首行精确为原始 code。
- **P1-4（`config_changed` 比较漏 `argvTemplate`）**：§6.3.6 改为直接比较 `validateTeamworkConfig` 规范化 `agent.wake` 整体 JSON（键序固定且无 `$comment`，天然含 `argvTemplate` 与大小写敏感 `threadId`）+ `resolveWakeKind` 双保险；测试 10② 专测仅改 `argvTemplate` 拒推。
- **P1-5（分层段不用 `answers.host` 的事实错误）**：已核实 `init.mjs:745` host 行在公共段（分层与非分层都有），§7.4.4 改为统一 host 链并只扫 `AGENTS_START..AGENTS_END` 核心切片；测试 26 断言首次切 push 的分层 AGENTS 也保留 `custom-host-x`。
- **P1-6（`--host`/名册 host 未校验可注入 AGENTS）**：§7.4.1 定义 `HOST_TEXT_RE = /^[^\s\u0000-\u001f\u007f-\u009f\u2028\u2029*]{1,255}$/`，`--host` 不匹配报 `WATCH_BAD_ARGS`；名册声明 host 不匹配报 `WAKE_BIND_CONFIG_INVALID`；测试 26 覆盖换行/空格/星号注入拒绝。
- **P1-7（共享 `extraArgs` 校验器会误伤 codex `['foo']`）**：§3.1 与 §6.2 明确参数化 `validateExtraArgsList(..., requireDashPrefix)`，codex 传 false（`['foo']` 合法），command-argv 传 true；测试 2 专测 codex `extraArgs:['foo']` 仍合法。
- **P1-8（锁内 `unchanged` 且 `preStopped` 时恢复 `ensure` 失败未定义）**：§7.4.3 步骤 5 写死：该路径锁外跑一次 `ensure`，失败则抛 `code:'WAKE_BIND_RESTART_FAILED'`（message 明确「配置未变更（unchanged），但 worker 重启/恢复 ensure 失败」）并设 `err.skipWorkerRestore = true` 使外层 catch **绝不重复再跑第二次 `ensure`**；§7.4.6 表同步列第②类；测试 21④ 与测试 25 计数 `ensure` 恰 1 次。
- **P2 采纳情况**：P2-1（`resolveExplicitBinary` 接收转发 `fsImpl`/`platform`、`precheckDriverTarget` 归一化默认 options）已采纳（§6.2/§6.3.2/§6.3.3）；P2-2（未知驱动防御返回 `targetCheck:null` 类型允许）已注明（§4.10/§6.3.3）；P2-3（doctor 统一走 `precheckDriverTarget` 与依赖图补 `wake-drivers.mjs`）已采纳——doctor 传缓存版 `runtimeOverride` 给同一入口（§6.3.3/§6.4/§3.1）；P2-4（`workerRunningBefore`/`restart.stopped` 命名）已明确语义：`workerRunningBefore` 固定为预停前观测值，`restart.stopped` 定义为「命令开始是否有 worker（如实布尔）」（§7.5.2/§7.6）；P2-5（`commitBindWakeFiles` 导出抛错与同步 rename 不撞名）已采纳——改名 `renameBindWakeFileSync`，明确抛出 `.code`（§7.4.3/§7.4.4）；P2-6（临时文件命名 `<file>.<pid>.<uuid>.tmp` 兼容既有模式）已采纳（§7.4.4/测试 23 查无 `.tmp` 残留）；P2-7（`restartEnv` 删 `NODE_OPTIONS` 使 preload fake 失效）已改——`restartEnv` **保留 `NODE_OPTIONS`** 只删 `TEAMWORK_AGENT/TEAMWORK_CONFIG/GIT_DIR/GIT_WORK_TREE`（§7.5.1），测试 27 另用自包含 `recorder.cjs`+`process.execPath` 副本方案双保险；P2-8（纯非 push 切换测试夹具补 `coordinator.host`）已注明（测试 22）；P2-9（协议建议改配置配合重启、`unchanged` 快路径预检说明）已写（§8/§7.4.3 步骤 1 快路径跑只读预检填 `targetVerified`）；P2-10（协议 `pidAlive` 固定词、`prospectiveWake` 变量名、`..foo` 边界误伤、`$comment` 说明、联邦未登记返回失败）——测试 28 定死匹配 `pidAlive`；§7.4.3 用 `prospectiveWake`；路径边界改 `rel === '..' || rel.startsWith('..' + path.sep)`；`$comment` 规则统一；联邦本机未登记时 probe 无 `--agent` 报 `WAKE_PROBE_CONFIG_INVALID` 不返回空 `items`（§7.2）。

### 评审 B（第二轮）
- **P1-1（恢复 note 抢 stderr 首行）**：同 A P1-3，改拼 `err.message` 内 `\n[worker_restore] ...` 行（§7.4.5/§7.4.6/测试 25），顶层 catch 首行恒为原始 code，未列入新 `watch_error` code。
- **P1-2（`config_changed` 漏 `argvTemplate`）**：同 A P1-4，整体规范化 `agent.wake` JSON 比较含 `argvTemplate`（§6.3.6/测试 10）。
- **P1-3（手动 `executeManualWakeInner` 未加磁盘一致性检查）**：§6.3.6 抽共享 `isDiskWakeConfigStaleSync`，自动与手动两路都在持 `push.lock` 后、写 `inflight` 前调用；手动不一致返回与 `:1920-1925` 同结构的 `{ kind:'result', out:{ status:'failed', code:'WAKE_CONFIG_CHANGED', notificationId }, exit:1, audit:'failed', errMessage:'config_changed' }`（不写记录/不动压制），`mailbox-watch.mjs:2597-2616` 补传 `mainRoot`/`passthrough.configAbs`；测试 10③ 覆盖，§7.4.6 表与 §8 协议同步登记 `WAKE_CONFIG_CHANGED`。
- **P1-4（AGENTS 回滚失败仍恢复旧 push worker）**：§7.4.4 `commitBindWakeFiles` 抛出 `err.agentsRestored` 布尔（回滚失败 false）；§7.4.5 恢复函数首判 `agentsRestored === false` → **绝不启动 worker（保持停止）**，note 明确提示先修 AGENTS/init 再手工 ensure；测试 25 专项模拟回滚也失败断言不调 `ensure`。
- **P1-5（`--host` 与 `coordinator.host` 无字符校验）**：同 A P1-6（`HOST_TEXT_RE` 禁所有空白/控制字符/U+2028/U+2029/`*`，§7.4.1/§7.4.4/测试 26）。
- **P1-6（worker 又 running 判据取自 push.lock 前旧值；`ensure` 的 `already_running` 误当成功）**：§7.4.3 步骤 6 门禁在持 `push.lock` 后重读 `workerRunningNow` 作判据（涉及 push 时须为 false）；§7.5.2 写死 `ensure` 成功仅认 `res.status === 0` 且 `JSON.parse` 后 **`json.status === 'started'`**，`already_running` 一律视为失败（报 `WAKE_BIND_RESTART_FAILED`、message 明确配置已写并提示手工 stop+ensure）；测试 24 专测 `already_running` 拒绝与外部 worker 场景。
- **P1-7（原本无 worker 预停失败后「恢复」新拉起 worker 或残留 stop 文件）**：§7.4.3 Phase 0 先记 `workerRunningAtStart`；§7.4.5 恢复函数只在 `workerNowRunning === false && workerRunningAtStart === true` 时 `ensure`；若原本无 worker（`false`）且当前仍未 running → 只 `rmSync(stopPath)` 清理本次 stop 标记、不启动进程；若当前已有外部 worker running → 不调 `ensure`（note 提示核对配置版本）；预停自身非 0/超时但已确认 worker 停下时也正确置 `preStoppedForRestore` 交由统一 catch 恢复（§7.4.3 步骤 2）。测试 25 覆盖三向分支。
- **P2 采纳情况**：
  - P2-1（`7.4.4` 标题层级与 §12 旧节号）已把标题统一为 `#### 7.4.4`（新 `v12-body` 已用 `####`）并在 §12 顶部注明以 §13 为准；
  - P2-3（锁内 `unchanged` 恢复可能跑两次 ensure）由单一外层 catch + `restoreRan`/`skipWorkerRestore` 闸彻底消除（§7.4.3 步骤 5/§7.4.5/测试 21④）；
  - P2-4/P2-5（快路径字段与 `--restart` 下 unchanged 不重启）：快路径改为**仅 `!restartFlag` 时**短路（带 `--restart` 必定走完整重启流程）；快路径跑只读预检填 `targetCheck`/`targetVerified`、`workerRunningBefore` 读真实锁，`unchanged` 返回 `workerRestartRequired:false, nextCommands:[]`；锁内 `unchanged` 带 `--restart` 也跑一次 `ensure` 重启 worker（§7.4.3 步骤 1/5，测试 21）；
  - P2-6（`commitBindWakeFiles` 内放 `lstat` 检查与 `.tmp` 测试）已把 symlink `lstat` 放进 helper 自身、返回 `{ configWritten, agentsWritten }` / 抛带 `code/configWritten/agentsRestored` 的 Error（§7.4.4）；
  - P2-7（`nextCommands` 缺 `--work-root` 离开仓根不可执行）已全部补上 `--work-root "<mainRoot>"`（§7.3.4/§7.6）；
  - P2-8（probe 父进程 git `GIT_OPTIONAL_LOCKS` 与 `.git` mtime 断言）已注明 `locateMainRoot` 不带 `GIT_DIR`/`GIT_WORK_TREE` 并设 `GIT_OPTIONAL_LOCKS=0` 口径，测试 16 锁定 `.git/index` 字节与 mtime 而非整棵 `.git` 目录元数据（§7.2/测试 16）；
  - P2-9（`config-bind.lock` 隔离残留不自动 gc）已在 §7.4.2 写明不改 `gc` 精确正则避免破坏既有测试、协议注明人工核处（崩溃副本 30s stale 机制由锁自管）；
  - P2-10（外部 `init`/手编不在 config 锁）已在 §2/§7.4.2 协议声明不并发约定，并加 config 原文内容 CAS 检查（步骤 8 写前比 `configRawText`，变则放弃写盘报 `WAKE_BIND_WRITE_FAILED`）；
  - P2-11（`config_changed` 可观测性与延迟）已加 worker stderr `wake_warning=WAKE_CONFIG_CHANGED` 并在 §6.3.6/§8 写明重投延迟与手工恢复命令、删除 config 文件不触发说明；
  - P2-12（慢预检占 config 锁预算）config 锁 `maxWaitMs` 已提至 **5000ms**（§7.4.2/§6.3.8），预检为本地 fs 检查通常远低于该预算，测试 23 允许极端偶发重试；
  - P2-13（在途 push 使 15s 预停超时与 stop 残留提示）预停超时 message 已写明「stop 标记已写入，旧 worker 可能稍后自行退出，重试前请查 status」（§7.4.3 步骤 2），安全方向为配置零写盘；
  - P2-14（锁内 `await readWaitPresences` 与「纯同步」措辞）已把 §7.4.2 改为「不 spawn 子进程、不等待第三方锁，允许本地 fs 同步/只读 async helper」；
  - P2-15（Dirent `isFile()` 在部分文件系统为 false）已改为只排除 `isDirectory()`/`isSymbolicLink()`（§6.3.7）；
  - P2-16（`switchPreview` 不含 worker-stale 门禁）已在 §7.3.4 与协议写明两者分工，且 `probe-wake` 建议的 `bind-wake` 命令统一带 `--restart` 避免主脑照抄后撞门禁；
  - P2-17（`renderFullAgentsForConfig` 自身对坏标记抛错）已写进 §7.4.4（helper 内部检查抛 `code:'WAKE_BIND_AGENTS_MARKERS_INVALID'`）与测试 26/28；
  - P2-18（`--json=` 拒绝）已在 §7.1/§7.4.1 加上 `--json=` `WATCH_BAD_ARGS`（测试 18）；
  - P2-19（`TEAMWORK_CONFIG` trim 不一致）已改为与 `loadTeamworkConfig:457` 完全相同的 truthy 不 trim 表达式（§7.2）；
  - P2-20（测试 21/25 措辞）已把测试 21④ 明确为「预停完成后模拟并发写者写成同目标→锁内 unchanged」并计数 `ensure`===1；测试 25① 已明确 stop 非 0 时 `preStoppedForRestore` 保持 false 不触发恢复。

### 评审 C（第二轮）
- **P1-1（§6.2/§4.10 不变式矛盾与 `:1428/:1896` 消费条件）**：已按评审给的精确文本落实——§6.2 重写为 `binaryOk` 真实结果、`threadOk = threadIdFormatOk && shapeOk`、`errorCode` 优先级固定且始终同时计算两端，严格 `binaryOk && threadOk ⟺ errorCode === null`，并明示源码 `:1428/:1896` 是 `if (!precheck.binaryOk || !precheck.threadOk)` 不读 errorCode 分支、现有调用方零改动；§4.10 同步。
- **P2-1（binary 失败时端点仍计算正交）**：已写死「始终同时计算，不早退；binary 缺失但格式合法时 `binaryOk:false, threadOk:true, thread.found:true, errorCode:'WAKE_BINARY_NOT_FOUND'`」，测试 13 加断言。
- **P2-2（`driver` 插入锚点与 `!driver` 形状）**：已写精确锚点——自动在 `:1231-1233` push 门 `if` 后，`!driver` 返回 `{ result:'ignored', reason:'not_push' }`（与 `:1232` 逐键一致）；手动在 `:1768` 之后 `:1770` 之前，`!driver` 复用 `:1762-1767` 同一返回对象（§6.3.4）。
- **P2-3（`wakeNotReadyDetail` 第 6 参 `kind`）**：已明确签名加第 6 参 `kind`、调用点传 `wakeKind`（grep 全部调用点传齐），用 `getWakeDriverForKind(kind)` 取策略（§6.4），codex 分支逐字不动。
- **P2-4（doctor 二选一路线）**：已定死为 `precheckDriverTarget(options, runtimeCached)` 统一入口 + 缓存版 `runtime` 包装，doctor 不自写策略 switch；`doctor` 侧去掉预先 `threadId.toLowerCase()` 交 codex 驱动内部小写以保证 format-only 原大小写（§6.4）。
- **P2-5（`wakeChanged` 未定义与快路径字段）**：§7.4.3 步骤 1 明确定义 `changed` 比较公式（未配置 `wake` 视为 `{kind:'session-wait'}` 等价 → 写显式 `session-wait` 在无变化时返回 `unchanged` 不改文件），快路径各字段取值逐项写明（§7.4.3 步骤 1/§7.6），测试 21① 锁定。
- **P2-6（host 理由修正）**：同 A P1-5（承认公共段都用 host，④回退统一 `os.hostname()` 不再按分层分情况，§7.4.4）。
- **P2-7（`restartEnv` 保留 `NODE_OPTIONS` 与 `restart.stopped`）**：已保留 `NODE_OPTIONS`（§7.5.1）使测试 24 可用 preload fake 验证新 worker 内存 threadId；`restart.stopped` 语义固定为「命令开始时（预停前）是否有运行中 worker」如实布尔（§7.6）。
- **P2-8（fake 可执行文件构造）**：测试 27 改用「复制含空格路径的 `process.execPath` + `argvTemplate:[recorderCjsAbsPath,'{threadId}','{message}','--static tag with space']`」自包含 `.cjs` 记录脚本（不依赖 `argv[1]==='queue'` preload 过滤、天然过 MZ 检查、参数顺序按模板断言）；测试 16 PATH fake `codex` 用 `process.execPath` 副本命名 `codex.exe`/`codex`（不 spawn 它所以无需脚本执行），测试 13 用 `process.execPath` 副本测 doctor 只读。
- **P2-9（fallback 命令带 `--restart`、`config_changed` 延迟说明、测试 9 种子 pending、测试 16/28 定死、`protocol.md:191,289`）**：`probe-wake` `nextCommands` 的绑定与回退命令均带 `--restart` 与 `--work-root`（§7.3.4）；§6.3.6/§8 已写明重投延迟与 stderr 告警；测试 16 改为 flat 与联邦两个夹具**都测**、测试 28 定死 `pidAlive` 匹配；测试 9 补种子未 ack pending（见下方测试 9 补充句——在测试 9 内明确先种子 pending 使 doctor 进入 `push-failed`/`wake-blocked` 分支）；§9.4 补改 `protocol.md:191,289` 的 push 例子括注（保持原子串兼容，见补充）。
---

## 14. 第三轮复审意见处理对照表（供闭合确认核对）

> 第三轮复审输入：A（`agent-22`，剩 P1-1..3 + P2-1..9，未闭合 3）；B（`agent-23`，剩 P1-1..2 + P2-1..11，未闭合 2）；C（`agent-24`，P1-1 与 P2 备注，未闭合 1）。以下均已写入正文对应位置。

### 三方交叉 P1 项（try 边界 / ensure 判据 / 手动 stale 位置 / 内存规范化）
- **外层 `try` 起点未覆盖 Phase 2 预停（A P1-1、B P1-1）**：§7.4.3「状态标记变量」与步骤 2/3 已明确：步骤 0 纯参数/路径校验可在 `try` 外，但**在 Phase 2 预停调用 `stop` 之前（步骤 1 快路径判断后）即开启唯一外层 `try { 步骤 2…11 } catch (err) { releaseLocks(); 恢复; throw err; } finally { releaseLocks(); }`**；步骤 3 获取两锁也在该 `try` 内。预停 `stop` 非 0 或超时分支的 `preStoppedForRestore` 赋值条件收窄为 **`workerRunningAtStart === true && 当前已确认未 running` 才置 true**（原本无 worker 时在 `stop` 非 0 失败抛前直接清理 stop 标记且保持 false；正常超时仍 running 保持 false）。测试 25① 括号说明已同步改成与新条件完全一致，避免自相矛盾。
- **`ensure` 成功判据过严误拒 `delivered` / `already_running(spawned:true)`（B P1-2、C P1-1、A P2-9）**：§7.5.2 改为接受三类合法新进程成功出口：`started`（`:2657-2665`）、`delivered`（`:2667-2676`）、`already_running && spawned === true`（本次 `ensure` 的 `spawnWatcher` 继任者落锁，`:2659-2664`）；**明确拒绝 `already_running` 且 `spawned !== true`**（含 `spawned` 缺失，即 `ensure` 前已有外部 worker 分支 `:2645-2650`，与测试 24 的 `{status:'already_running'}` 拒绝断言一致）。`restart.ensureStatus` 如实填 `ensureRes.status`（宽布尔 `ran/ensured` 同步到 §7.6 schema，成功时 `ran/ensured` 恒 true）。同步改了 §7.4.3 步骤 5/10、§7.4.6 表③、§8 SOP 与测试 24（拆成①门禁 `WAKE_LAYER_SWITCH_BLOCKED`、②`spawned!==true` 拒绝报 `WAKE_BIND_RESTART_FAILED`、③`delivered` 与 `already_running+spawned:true` 成功对照三子用例）。
- **手动 `isDiskWakeConfigStaleSync` 放在 `:1896` 预检失败之后导致先写 `failed` 账本（A P1-2）**：§6.3.6 手动接入点已改为插在 **`:1870-1895` 只读早退之后、`:1895` 与 `:1896` 预检失败写 `failed` 分支之前**（stale 优先于预检错误，恒返回 `WAKE_CONFIG_CHANGED` 且不写任何记录文件）；自动路径也明确在 `:1428` 预检失败写 `failed` 分支之前。已核实并写明 `mailbox-watch.mjs:2599,2610` 原本就传了 `mainRoot`/`passthrough` 无需改 CLI 传参。测试 10③ 补「旧 threadId 不存在 + 磁盘已改仍返回 `WAKE_CONFIG_CHANGED` 且 records 零新增文件」用例。
- **内存 `config` 未保证是 `validateTeamworkConfig` 输出导致 raw config 误判 stale（A P1-3、B P2-4）**：§6.3.6 改为两侧分别规范化后比较：磁盘侧用 `fsImpl.readFileSync` + `stripBom` + `validateTeamworkConfig`（全走注入 `fsImpl`，异常 catch 返回 `true` 保守拒推）；内存侧不要求整 config 过全量 `validateTeamworkConfig`，而是用纯辅助 `normalizeComparableWake` **对 `agent.wake` 调该驱动自身的 `validateConfig`（角色按 task `executor`）规范化**（含默认 `timeoutMs`/`minIntervalMs` 补齐、codex `threadId` 小写、command-argv 含 `argvTemplate` 与默认键、无 `$comment`），两侧规范化器完全一致，故 raw 内存 config 与同一 raw 磁盘文件规范化后 JSON 完全相等不误判；`configInMemory` 为空时用 `wakeFallback` 防空指针。测试 10④ 专测 raw 内存 config 与 raw 磁盘同内容正常放行。`wake.mjs` 的 `teamwork-config.mjs` import 清单已明确补 `validateTeamworkConfig` 与 `resolveWakeKind`（§6.3.4）。

### 其余 P2 顺手清理（均已改正文，消除实现/测试歧义）
- **删除重复旧测试 28 与测试 27 草稿片段**：已删掉含「`pidAlive` 或固定词选一个」的旧重复条目 28 行（只保留定死清单 `pidAlive` 等 14 个字符串的那一条）；测试 27 已删去含花括号示例杂质的草稿片段，定死模板 `[recorderCjsAbsPath, '{threadId}', '{message}', '--static tag with space']` 并写明 `recorderCjsAbsPath` 被 Node 消耗在 `process.argv[1]`、断言 `process.argv.slice(2)` 的三项顺序与模板第 2–4 元素一一对应（C 非阻断备注、A P2-3、C P2-8）。
- **测试 24b fake 验证方式**：改为 `command-argv` 用测试 27 的 `recorder.cjs` 记录新 worker 参数、`codex-queue` 换临时 `CODEX_HOME` 已登记新 UUID 用 preload 断言 `--thread`（不再误用只过滤 `argv[1]==='queue'` 的旧 preload 测 command-argv，C 非阻断备注）。
- **变量显式定义与引用修正**：§7.4.3 步骤 5 显式定义 `prospectiveWake = agentById(prospectiveConfig, agentId)?.wake ?? null` 与 `machineId = localScope.federated ? localScope.localMachine.id : null`；步骤 9/10 定义 `agentsUpdatedOut = commitRes.agentsWritten`（输出 `agentsUpdated` 用它，`unchanged` 为 false）；步骤 9 引用改为 §7.4.4；§11 旧 `v1.1` 字样改为「评审闭合版」。`targetCheck/targetVerified` 在锁内 `unchanged` 分支也已补一次只读预检快照填充（B P2-1、C 非阻断备注）。
- **`options.fsImpl` 与恢复助手可测性（A P2-7）**：`runBindWakeCommand` 增 `options.fsImpl`（默认 `fsSync`），`commitBindWakeFiles`、锁内重读/CAS、stop 标记清理统一用 `fsIO`；同时导出 `restoreAfterPreStopIfNeeded` 供单测直接传入构造 `err.agentsRestored:false` 调用（§7.4.5 明确外层 catch 伪码先 `releaseLocks()` 再恢复再附 note 到 `err.message`）。CAS 重读遇 ENOENT 等 read 错误捕获转 `WAKE_BIND_WRITE_FAILED`，不会裸抛 `watch_error=ENOENT`。
- **`restore` 遇到已有外部 worker running 时清理残留 stop 文件（B P2-8）**：§7.4.5 该分支在不再调 `ensure` 的同时，若检测到本次预停留下的 `stopPath` 存在则 `rmSync` 删除该 stop 标记，避免外部正在运行的 worker 因旧 stop 文件下一轮自行退出。
- **`resolveLocalMachineScope` flat 与联邦规则区分（A P2-9）**：已写明 flat 直接取 `machinesOf(config)[0]` 不做 host 匹配，仅联邦按 `hostKey` 匹配本机 `host`（§7.2）；测试夹具明确联邦本机 `machines[].host` 用真实 `os.hostname()` 设置而不依赖 `TEAMWORK_HOST`（`cleanSubprocessEnv` 白名单会剥 `TEAMWORK_HOST`）。
- **codex `extraArgs` 原文逐行保留与共享校验器不混用（A P2-9）**：§3.1 与 §6.2 已明确 codex `extraArgs`/`binaryPath`/超时校验代码块从 `teamwork-config.mjs:167-210` 逐行原样搬入（`extraArgs:null` 分支与报错消息逐字不变、['foo'] 合法），`validateCommandExtraArgs` 只服务 `command-argv`，消除「共享参数化校验器改变 codex 错误文案」隐患。
- **其它 P2 协议说明项**：外部 CAS 仅收窄窗口不替代不并发约定（已在 §7.4.2/§2）；崩溃强杀遗留的 `<config/AGENTS>.<pid>.<uuid>.tmp` 不在 `stateDir` gc 范围内，协议注明人工核查清理；`runEnsureForRestart` 三种成功状态含义与 `already_running(spawned:true)` 新进程语义已在 §7.5.2 说明；测试 23 并发改用预置就绪的 `command-argv` 夹具避免额外 Codex 扫描预检干扰；`os.hostname()` 兜底也做 `HOST_TEXT_RE` 检查失败报 `WAKE_BIND_CONFIG_INVALID` 的说明并入 §7.4.4 第 4 条（见下）。