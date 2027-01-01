# 驾驶舱（cockpit）· 只读观测面设计契约

> 本文件是驾驶舱的设计契约。规则语义以 `docs/protocol.md` 与 `docs/roadmap.md` 为准；
> 本文件只定义**数据源、快照形状、事件与动画语义、视图语义、实现形态与验收**，
> 不新增状态正本、不改协议。
>
> 状态：评审闭合 · 可进入实现。

## 0. 红线（违反即设计不成立）

1. **对框架与仓库只读**：不写信箱、`stateDir`、仓库、系统临时目录；不改任何协议文件。
   既有只读 CLI 自身的副作用（如 `git status` 可能刷新 `.git/index`）不视为驾驶舱写入。
2. **不干扰框架**：不取 `gate-lock`、不触发 `git fetch/pull`、不 spawn watcher、
   不调 `mailbox-watch` 的 `ensure` / `wait` / `stop` / `ack`。
3. **单向依赖**：框架脚本、协议与 `AGENTS` 模板都不引用驾驶舱；删掉驾驶舱框架照跑。
4. **不推断 Agent 内部状态**：会话、Goal、权限模式、锁持有者是否存活，一律标为
   **框架不可观测**。允许的是**对本地文件事实本身的描述性标记**（如“工作树内容变化”“有新交付”），
   必须附依据字段。
   **拓扑「在办」态（修订）**：允许由协议事实推演——存在指派给该 agent 且**未归档**的链（`chain-status` 输出），
   节点边框上走一道光 + 静态柔光 + 右上脉冲点，meta 给出依据（`在办 N`），tooltip 声明「由链事实推演，不代表进程存活」。
   不得据此推断会话 / Goal / 卡住 / 存活；`reduced-motion` 下退化为静态标记。
5. **不建第二状态正本**：协议状态一律来自既有只读命令的输出；驾驶舱不重写信箱/任务链/路线图的解析与推导。
   面板自行计算的内容（如文件改写观察）必须显式标为“面板侧观察”，不得混同机检结论。
6. **不做控制与运维**：无框架控制按钮、无告警、无通知、无恢复动作；控制面留待后续（§10）。
7. **零持久化**：跨进程不保留任何观测状态（帧、事件、红项计时）；无事件日志、无 `localStorage` /
   `IndexedDB`。允许：内存帧缓存（§7.1）、`sessionStorage` 中的会话凭据（§7.4）。
8. **自身运行时例外（默认仅此四项，均不触达框架状态）**：
   - 用户私有的**实例记录文件**（§7.2），生命周期 = 服务进程生命周期；
   - **按代活性通道**（§7.2），仅用于存活判定与优雅关停；
   - **仅作用于驾驶舱自身**的关停端点（loopback + 凭据，§7.3）；
   - **只读内存、不做任何采集**的 idle 定时器（§7.3 自杀）。
   另有可选项：排障日志 `--log <path>`（默认关，开启时 0600、脱敏，§7.4）。

## 1. 数据源与采集方式

采集分两类，**不允许在主进程内复用会同步阻塞的库函数**：
`worktree-sync.mjs` 的 `git()` 是同步 `spawnSync`（`scripts/worktree-sync.mjs:63-64`），
`chain-status.mjs` 用同步文件读且 `main()` 会 `spawnSync git`（`scripts/chain-status.mjs:56-57,325-330`）。
在主进程内复用会让一次慢读阻塞事件循环，使 `/api/health` 与 `/api/shutdown` 同时失效。

### 1.1 CLI 子进程源（链 / 路线图 / 工作树 / 锁 / watcher）

统一约束：`cwd` = 主仓根；脚本用主仓绝对路径；`shell:false`、参数数组、`windowsHide:true`；
环境按最小 allowlist 构造（见 §7.1）。**参数按源区分**（`chain-status` / `roadmap-status` / `worktree-sync`
对未知参数 fail-closed，`--state-dir` 仅 `mailbox-watch` 支持，`gate-lock` 无 `--config`）：

| sourceId | 额外参数 |
|---|---|
| `chain` / `roadmap` / `worktree` | `--config <主仓>/teamwork.config.json`（**不传** `--state-dir`） |
| `gateLock` | 无（锁路径由主仓 `cwd` 推出） |
| watcher（每身份） | `--config <主仓>/teamwork.config.json` + `--mode <task\|report>` + `--state-dir <主仓>/<stateDir>/mailbox-watch`；执行者再传 `--agent <花名>`，主脑不传 |

| sourceId | 命令 | 关键字段 | 范围 | 边界 |
|---|---|---|---|---|
| `chain` | `chain-status.mjs --json` | 顶层 `{scopes[]}`；每 scope：`machine / chains / problems / warnings / archiveWarnings`；`chains[]`：`base / version / currentRound / currentRevision / status / assignee / errors / archiveNotes / entries[]`；`entries[]`：`name / kind / area / round / revision / lifecycle / from / to / roleProblems` | 跨机 | **不含 notice 列表**（`scripts/chain-status.mjs:94-146`）；**不含时间戳与文件 stat**；链异常或 problems 非空时退出码 1（`:371-373`）。**退出码 1 且 stdout 为合法 JSON 仍是数据，不是采集失败**；`assignee` / `errors` / `archiveNotes` 为**条件字段**（缺失属正常），链对象另含 `coordinator`，实现不得假设字段恒在 |
| `roadmap` | `roadmap-status.mjs --json` | 顶层 `{enabled, designDir, file, milestonesDir, items, problems, warnings, archiveWarnings}`；`items[]`：`id / title / initiative / milestone / standalone / routeFact / dispatchEligibility / execution / openQuestions / chains` | 跨机 | 未启用时（仅 `--json`）返回 `{enabled:false}` 且退出 0（`scripts/roadmap-status.mjs:77-81`）；退出码 0 **不代表事项全部完成**（`:134,154`）；文件缺失抛 `ROADMAP_FILE_MISSING`，走 stderr、无 JSON；`items[]` 的大事项/里程碑只有 **id 无标题**，空骨架不输出；`unmappedActive` 未序列化 |
| `worktree` | `worktree-sync.mjs status` | `mainRoot`、`localMailbox{dir,problems,abnormalChains,abnormal,archiveWarnings}`、`worktrees[]`：`alias / path / remote / registered / missing / conflictsMain / head / branch / detached / dirty(字符串数组) / mailboxAbnormal / activeTasks / activeReports / syncEligible` | 仅本机 | 只读（`scripts/worktree-sync.mjs:561-564`）；正常路径 exit 0，抛错时 exit 1；未注册树兜底行无 `conflictsMain` / `mailboxAbnormal`；**`remote:true` 行固定归“不可观测”**；异常展示取自 `localMailbox`（协议红项）与行内字段（本地运行态警示，见 §6），而非退出码 |
| `gateLock` | `gate-lock.mjs status` | `{path, record\|null}`；`record` 含 `pid / owner / startedAt / channel / remoteRelease`，token 脱敏 | 仅本机 | 只读、不创建父目录（`scripts/gate-lock.mjs:1127-1139`）；**不做存活握手，证明不了持有者存活**；持锁时长可由 `startedAt` 计算；仓外需显式 `TEAMWORK_GATE_LOCK_PATH`（`:1061-1069`），故统一在主仓 cwd 执行 |
| `task:<agent>` / `report:<coordinator>` | `mailbox-watch.mjs status`（每身份一次；**不再单独调 `pending`**） | `agent / mode / machine / mailboxRoot / stateDir / workRoot / identityVia / running / pid / stopRequested / sequence / activeChains / pending / waitPresences / waitLease / handover / handoverCorrupt / wake`（`workRoot` = 本次身份解析根、`identityVia` = 身份来源 `cli/env/identity-file/worktree-dir/main-tree`、`waitLease` = 单活跃租约只读视图（正常 `{pid,afterSequence,startedAt,ageMs,alive}` / 损坏 `{alive:false,corrupt:true}` / 无则 `null`），三者均为 v0.5.0+ 字段且当前驾驶舱**未消费**；`waitPresences` 为 v0.2.3+ 字段，当前驾驶舱亦**未消费**；语义见 `docs/protocol.md`：只反映本机存在 `wait` 进程，无法证明它挂在哪个宿主会话下；含本 stateDir 全部身份的标记，消费前须按 `mode` + `agent` 过滤）；`handover` / `handoverCorrupt` 为 **v0.3.0 新增只读字段**（`handover = {state, at, ageMs, reason, failedAt, legacy}`，无标记或损坏时为 `null`；`status` 不写 stderr，损坏只通过 `handoverCorrupt` 暴露；语义见 `docs/watch-handover-design.md`）；`pending` 含 `id / sequence / events / currentAssignments / nextRetryAt / attempts / firstNotifiedAt`；`wake` 为 **v0.6.0 增量只读字段** `{ kind, waitExpected }`（所有身份均返回，取自名册 `wake.kind`/`WAKE_KIND_META`；增量可选，现有投影与事件/轮询逻辑**不受影响、不消费**，UI 展示 wake 列为后续可选项） | 仅本机、每身份一份 | 只读（`status` 分支不写任何文件），但内部会 `spawnSync git`（身份与主树核验）；`status` 输出已含 `pending`；pending 无 `createdAt`，但有 **`firstNotifiedAt`**；身份集 = 本机域 coordinator + `role=executor`（subagent 会被 `WATCH_NOT_REQUIRED` 拒绝）；主脑**不得传 `--agent`**，执行者传 `--mode task --agent <花名>`（`--mode` 须与角色模式一致；显式 `--agent` 优先解析身份，由调用方保证花名正确） |

### 1.2 主进程只读源（配置 / 文件清单）

主进程只允许**异步、有预算**的读取（`fs/promises`，不阻塞事件循环）：

| sourceId | 内容 | 字段 | 预算与边界 |
|---|---|---|---|
| `config` | `teamwork.config.json` 白名单投影 | 机器域 id/host、agent id/role、工作树目录名、`roadmap` 块是否启用 | **不回显** `transport.pullCommand` 等可能含敏感内容的字段；解析失败即该源失败 |
| `files` | 文件清单：`mailboxDir` 各域 `task/`、`report/`（活跃 + `archive/`）、`delegations/`（活跃 + `archive/`）、路线图文件 | 每条 `{key, root, rootRelPath, area, kind, size, mtimeMs, contentHash}`；`key = "<machine>:<kind>/<name>"`；`root ∈ {mailbox, delegations, design}`（白名单根 id），`rootRelPath` 为**相对该根的路径（含 `archive/` 段）**；`contentHash` 仅对**活跃区**文件计算（SHA-256） | `machine` 取信箱域 id；单机模式（`scope.machine === null`）用 `_local`，`delegations` 与路线图等全局文件用 `_global`；`kind ∈ task\|report\|delegation\|roadmap`；`delegations/` **硬编码为主仓根下目录**（protocol §10，无配置键），`mailboxDir`（默认 `agentTeamWork`）与 `roadmap.designDir`（默认 `design`，在仓内随 Git 同步；兼容显式仓外配置）取自配置；单文件 > 1 MiB 或累计超预算（默认 32 MiB）时该文件 `contentHash:null` 并置 `truncated:true`，**不产内容改写事件**；只读、不写；目录不存在按该域缺失处理，不判源失败 |

**源依赖降级**：`config` 源失败时，`files` 与 watcher 各源因无法解析 `mailboxDir` / `designDir` / 身份集 / `stateDir`，
统一标 `state:"error", code:"COCKPIT_CONFIG_UNAVAILABLE"`，不采集、不产事件；其余源按自身结果独立判定。
**`files` 源的内容改写观察仅限信箱活跃 `task` / `report`**：路线图与委派单属协议允许的原地编辑，不产改写事件（见 §4.2）。

**v1 明确没有的数据**：notice 列表、文件内容的 Git 历史、单文件提交时间、`unmappedActive` 结构化字段、
大事项/里程碑标题与空骨架。依赖这些数据的展示一律不做（见 §8）。

## 2. 快照 schema v1

```json
{
  "snapshotSchemaVersion": 1,
  "bootId": "<实例 uuid>",
  "frameId": 17,
  "capturedAt": "2026-12-24T10:00:00.000Z",
  "frameStartedAt": "2026-12-24T09:59:59.800Z",
  "nextPollAt": "2026-12-24T10:00:14.800Z",
  "cached": false,
  "sources": {
    "chain":    { "state": "ok", "exit": 0, "code": null, "attemptedAt": "...", "lastSuccessAt": "...", "durationMs": 210 },
    "roadmap":  { "state": "disabled", "exit": 0, "code": null, "attemptedAt": "...", "lastSuccessAt": "...", "durationMs": 180 },
    "worktree": { "state": "ok", "exit": 0, "code": null, "attemptedAt": "...", "lastSuccessAt": "...", "durationMs": 640 },
    "gateLock": { "state": "ok", "exit": 0, "code": null, "attemptedAt": "...", "lastSuccessAt": "...", "durationMs": 190 },
    "files":    { "state": "ok", "exit": null, "code": null, "attemptedAt": "...", "lastSuccessAt": "...", "durationMs": 45 },
    "config":   { "state": "ok", "exit": null, "code": null, "attemptedAt": "...", "lastSuccessAt": "...", "durationMs": 3 },
    "watchers": [
      { "sourceId": "task:neko", "state": "ok", "exit": 0, "code": null, "attemptedAt": "...", "lastSuccessAt": "...", "durationMs": 200 },
      { "sourceId": "report:boss", "state": "error", "exit": 1, "code": "WATCH_COORDINATOR_HOST_MISMATCH", "attemptedAt": "...", "lastSuccessAt": null, "durationMs": 150 }
    ]
  },
  "definitions": {
    "roster": { "rev": "<规范化 JSON 的 sha256>", "source": "<主仓>/teamwork.config.json", "machines": [] }
  },
  "state": {
    "chains": [ { "key": "<machine>:<base>", "sourceId": "chain", "status": "待复审", "entries": [] } ],
    "items":  [ { "key": "<item.id>", "sourceId": "roadmap", "...": "..." } ],
    "files":  [ { "key": "<machine>:<kind>/<name>", "sourceId": "files", "kind": "task",
                 "root": "mailbox", "rootRelPath": "<机器域>/task/demo-v1-boss@neko.md",
                 "area": "active", "size": 0, "mtimeMs": 0, "contentHash": null } ],
    "roadmap": { "enabled": true, "designDir": "...", "file": "...", "milestonesDir": "...",
                 "problems": [], "warnings": [], "archiveWarnings": [] },
    "local":  { "worktrees": [], "gateLock": null, "watchers": [] }
  },
  "alerts": [
    { "id": "chain|problem|m1|CHAIN_ABNORMAL|…", "key": "<同 id>", "level": "red", "sourceId": "chain",
      "code": "CHAIN_ABNORMAL", "detail": "...", "evidence": null, "firstSeenAt": "...", "frames": 3 }
  ],
  "events": [
    { "id": "17:3", "type": "chain_status_changed", "sourceId": "chain", "key": "m1:demo",
      "at": "...", "since": "...", "from": "待实施", "to": "待复审", "evidence": "<root>:<rootRelPath>" }
  ],
  "intervalMs": 15000,
  "truncated": false
}
```

规则：

- **版本握手**：快照用 `snapshotSchemaVersion`，实例记录用 `instanceSchemaVersion`（§7.2），两者不得混用；
  骨架发现快照版本不匹配即显式报错，不尽力渲染。**只增可选字段不升版**：v0.3.0 给 watcher 投影新增
  `handover` / `handoverCorrupt` 属只增可选字段，旧消费者忽略即可，故 `snapshotSchemaVersion` 仍为 `1`。
- **key 唯一性**：`chainKey = "<machine>:<base>"`（单机 `scope.machine === null` 时用 `_local`）、`itemKey = item.id`、
  `watcherKey = "<mode>:<agent>"`、`fileKey = "<machine>:<kind>/<name>"`（全局文件 machine = `_global`）。
  **同 key 的 `area` 可翻转**：`m1:task/demo-v1-boss@neko.md` 从 `task/` 移到 `task/archive/` 时 key 不变、
  `rootRelPath` 变化（`…/task/x.md` → `…/task/archive/x.md`），据此检测归档迁移。委派单是 `state.files` 中 `kind:"delegation"` 的投影，不另设 `state.delegations`。
  页面只按 key 比对，不推导协议语义。
- **源粒度 = 失败隔离粒度**：`chain / roadmap / worktree / gateLock / files / config` 各自独立，
  `watchers[]` 每身份一个 `sourceId`。某源失败只影响绑定该源的块，其余块照常 diff。
- **失败不成事件**：源 `state:"error"` 时其区域标“本帧不可用 + 错误码”，并**抑制该区域 diff**。
- **`prev` 按源推进**：每源各存 `prev` 与 `lastSuccessAt`；成功源 diff 后推进，失败源保留旧 `prev`。
  事件带 `since`（该源上一成功帧时间），页面据此显示对比区间。
- **首帧与源首成功帧只建基线**：服务启动后第一帧 `events:[]`；某源首次成功（此前无 `prev`）也只建基线、不产事件。
- **帧标识**：`frameId` 在 `bootId` 内单调递增；`cached:true` 的响应**保留原 `frameId` 与原 `events`**。
- **帧调度字段**：`frameStartedAt` 为帧开始时刻；`nextPollAt = max(frameStartedAt + intervalMs, 该帧预计完成时刻)`。
  **`retryAfterMs` 是响应包装字段、不属于冻结快照**：每次响应按当时 `now` 现算，
  `retryAfterMs = max(最小退避 500ms, nextPollAt - now)`——最小退避防止 cached / 在途响应把页面打进紧循环。
  **页面按 `retryAfterMs` 休眠后再请求**，使相邻帧开始间隔 ≈ `intervalMs`，不随帧耗时累加。
- **非原子快照**：一帧内各源顺序采集，每源带 `attemptedAt`，跨源可能不一致，属预期。
- **快照对象冻结**（`Object.freeze`）；**不含任务书/报告正文**（正文经 §7.4 白名单文件端点按需取）。
- **体积有界**：归档只带摘要，超限置 `truncated:true`，绝不静默丢数据。
- **传输**：`Cache-Control: no-store`。

## 3. 定义层（配置与结构）

| 类别 | 内容 | 来源 | v1 处置 |
|---|---|---|---|
| 协议定义 | 名册（花名 / 角色 / 机器域 / 工作树目录）、`roadmap` 块是否启用 | `config` 源 | 只读，白名单投影；`rev` = 规范化 JSON（键排序、去空白）的 SHA-256 |
| 组织树 | 机器域 → 主脑/执行者 → 工作树 | 名册 + `worktree` 源 | 推导，不新增文件 |
| 路线树 | 大事项 id → 里程碑 id → 事项 | `roadmap` 源 `items[]` 的 id 字段 | **只用 id**；标题与空骨架不展示（无来源） |
| 视图布局 | 内置确定性布局 | 内置 | **v1 无 `definitions.view`**，不引入自定义布局文件（留待控制面，§10） |

- 定义变更是低频高影响事件（花名改名须“全仓检索旧名清零后再登记新名”，`docs/protocol.md:19-22`）：
  `roster.rev` 变化 → 产 `definition_changed` 事件 → 布局重算，节点按 key 稳定、最小重排。
  **同帧按 key 映射重置基线，并抑制因 machine 段变化产生的键值增删事件**
  （机器域改名不应被当成大量 `chain_removed` / `file_added`）。
- **不追溯定义历史**：路线图、委派单状态、名册都是原地编辑，历史由 Git 保存（`docs/roadmap.md:46`），v1 只读最新态。

## 4. 事件与动画

### 4.1 事件分两层，UI 不得按文件名推断协议状态

- **文件事实层**（来自 `files` 源）：出现了什么文件、位置是否迁移、内容是否变化。
- **状态跃迁层**（来自 `chain` / `roadmap` 等命令输出）：只展示命令给出的**实际新值**。
  例如取消回执是 `report/` 新报告但链状态为“已取消”，报告版本落后时为“待复审·版本落后”，
  旧 v 归档属正常历史、链仍可活跃——一律以 `chain-status` 输出为准，不由 UI 推断。

### 4.2 事件类型（`type` 枚举）

| 类型 | sourceId | 触发 | 语义 |
|---|---|---|---|
| `file_added` | `files` | 新 key 出现 | 只说明“出现了文件” |
| `file_archived` | `files` | 同 key 的 `area` 由 active → archive | 位置迁移，**不等于链完成** |
| `file_rewritten` | `files` | **信箱活跃 `task` / `report`** 同 key 的 `contentHash` 变化 | **面板侧观察，非协议红项**（协议机检为 watcher 的 `mutated_without_version_bump`，`docs/protocol.md:120`）；路线图与委派单属允许的原地编辑，不产此事件 |
| `file_removed` | `files` | 同 key 文件消失（删除、域目录不再可见） | 只描述“文件不再可见”，**不得使用结论性文案**（如“完成”） |
| `chain_added` / `chain_removed` | `chain` | 链 key 首次出现 / 不再出现 | `from:null` / `to:null` 表达出现与消失；`removed` 只描述“链不再出现”，**不得使用结论性文案** |
| `chain_status_changed` | `chain` | 链 `status` 变化 | `from` / `to` 取命令实际值 |
| `chain_problem_changed` | `chain` | `problems` / 链 `errors` 集合变化 | 机检红项出现或解除 |
| `roadmap_item_added` / `roadmap_item_removed` | `roadmap` | 事项 key 出现 / 消失 | 消失只标“撤出活路线图（**是否出口验收完成本面板无法区分**）”；仅当该源持续 `enabled` 且本帧 `problems` 为空时才产 `removed`；`enabled` 翻转只重置基线、不产 item 事件；被抑制的 `removed` **不推进该 key 的基线**，下一干净帧补发（不永久丢失） |
| `roadmap_item_changed` | `roadmap` | `openQuestions` / `dispatchEligibility` / `execution` 变化 | 取命令实际值 |
| `delegation_added` / `delegation_archived` | `files` | 委派单文件出现 / `area` 翻转 | **只列文件与区域**，不解析机间连线（文件名解析未授权） |
| `worktree_changed` | `worktree` | 行内 `head` / `branch` / `dirty` 变化 | 描述“工作树内容变化”，**不推断是否在工作** |
| `watcher_changed` | 各 watcher 源 | `running` / `stopRequested` / `sequence` / `pending` / `handover.state` 变化 | 取命令实际值；`handover.state` 为 v0.3.0 新增（无标记 / 损坏时为 `null`） |
| `gate_lock_changed` | `gateLock` | `record` 出现 / 消失 / `owner` 变化 | 不推断持有者存活 |
| `definition_changed` | `config` | `roster.rev` 变化 | 结构重排提示 |

每个事件字段：`{id:"<frameId>:<n>", type, sourceId, key, at, since, evidence, from?, to?}`。

### 4.3 三类运动（只有这三类允许动）

| 类别 | 触发源 | 表现 | 禁止 |
|---|---|---|---|
| 状态跃迁（离散） | 上述事件的 `from → to` | 一次性过渡后静止 | 循环闪烁 |
| 落箱流动（轨迹） | `file_added`（方向取文件名 `from@to`，仅 task/report） | 粒子沿边从发送方到接收方 | 把“文件出现”画成“消息正在传输中” |
| 持续计时（真实连续量） | pending `nextRetryAt` / `firstNotifiedAt`、锁 `startedAt`、停滞时长 = 现在 − 最后事实时间 | 细进度环 / 数字 | “Agent 正在思考”的呼吸灯、旋转指示 |

**静止是合法且有信息量的状态**：没有新事实时画面不动。

### 4.4 播放与去重纪律

- **同 `frameId` 只处理一次**：cached 响应、多标签、重连都不会重播同一批事件。
- **页面首响应只渲染终态**：其携带的 `events` 以**静态列表**展示（标“自 `<since>` 至 `<at>`”），**不播动画**；
  只有 `frameId` 大于首响应的事件才播动画。页面刷新同理，不补播历史。
- 同一帧多条合并为一个**批次**并计数；轮询间隔内的多次变化会被合并（如文件刚出现即被归档），
  如实显示批次构成，不假装看到中间态。
- **红项滞回**：仅按**成功帧**计数；连续 **2 个成功帧**存在才转红，此前标“新发现 · 待确认”
  （归档是同批移动、非原子，可能产生一帧“半归档”异常）；`firstSeenAt` 重启即归零。
- `file_rewritten` 单独标识为“面板侧观察”，不进协议红项区。
- `prefers-reduced-motion` 降级为静态高亮；颜色之外同时用形状与文字表达状态。

### 4.5 描述性标记（不是活跃推断）

- 允许显示“工作树内容变化（依据：`dirty` 数组 / `head` 在两帧间变化）”“有新交付（依据：`<root>:<rootRelPath>`）”；
  视觉降一档（虚线 / 斜纹 + “文件事实”角标），附依据与采集时间。
- **拓扑「在办」态**：依据 = 该 agent 至少有 1 条**未归档**的指派链（`chain-status`）。
  视觉 = 与节点框同几何的描边光段（`topo__node-halo`，`pathLength=1` + dash 动画沿边框走一圈）+ 节点框静态柔光
  + 右上脉冲点（`topo__node-pulse`），meta 写 `链 N · 在办 M`，
  tooltip 写明推演依据；`prefers-reduced-motion` 时动画关闭、保留静态标记。
  **仍禁止**据此推断“进程存活 / 会话在跑 / 卡住”。
- **禁止**“活跃 / 卡住 / 存活”等结论；进程是否在工作一律属“框架不可观测”。
- 他机 agent 无本机工作树与 watcher 数据，一律显示“不可观测”。

## 5. 版本轨与重放边界

- **v1 只做版本轨**：直接渲染 `chain.entries[]`（`name / kind / area / round / revision / lifecycle / from / to`），
  按 `round → revision → lifecycle` 排序（与 `compareTaskVersions` 同序），标注活跃 / 归档。
  版本轨逻辑身份忽略 `archive/` 前缀：`key = kind + base + round + revision + lifecycle + from + to`。
- **事件检测用 `(key, area, contentHash)`**：`area` 翻转 = 位置迁移，`contentHash` 变化 = 内容改写；
  **`mtime` 只作标注与排序辅助，不作判据**（clone / checkout / pull 会重写，会稳定误报）。
- **v1 不做时间轴与完整因果重放**（含 Git 提交时间、`birthtime` 语义、跨链时间排序），移入 §10。
  界面须写明：“版本轨反映当前文件集；不含 notice、不含时间轴、不含 ack / pending / 锁 / dirty 的历史”。
- **如实显示的形态**：`取消与报告竞争` 不强行排序；纯归档历史不一致只作 `archiveNotes` 审计提示
  （`docs/protocol.md:256-260`），不判红。

## 6. 视图与语义

版面五块：

1. **数据源健康度条**：每源 `state / exit / code / attemptedAt / lastSuccessAt / durationMs`；
   失败显示“不可用 + 错误码”，不得显示为空或绿。
2. **协议红项区**：仅来自机检结论——`chain` 的 `problems` / 链 `errors`、`roadmap` 的 `problems`、
   `worktree` 的 `localMailbox.abnormal`（与 `chain` 红项**按来源去重**，不重复展示）。
   空时写“无协议级异常”，并注明这不等于一切正常。
   **本地运行态不判红**：watcher `running:false` / `stopRequested`、工作树 `missing` / `conflictsMain`
   在本机运行态区以中性/警示样式展示；`file_rewritten` 另列“面板侧观察”。
   v0.3.0 起 watcher 的 `handover.state = failed`（上次换代失败）同样**只展示不判红**；`handover.state = handing-over`
   且 `ageMs` 超过换代超时（阶段 1/2 = 5000ms）时展示为「换代超时未落锁」；展示优先级为
   `stop` 文件 > 锁 running > `handover`（锁在跑时不显示“换代中”）。
3. **任务链矩阵 + 版本轨**：可展开任务书 / 报告路径；正文经 §7.4 白名单文件端点按需加载
   （按快照条目的 `root` + `rootRelPath` 请求）。
4. **路线图双轴**：大事项 id → 里程碑 id → 事项；**原样展示 `roadmap-status` 的 `problems` / `warnings`（含 code/detail）**，
   不另造“未映射链”提示；未启用时显示“路线治理未启用”。
5. **本机运行态**：工作树表（`remote:true` 行标“不可观测”）、锁记录、每身份 watcher 行、委派单文件列表；
   他机对应位置写“仅信箱同步，运行态不可观测”；他机域缺失按框架的 `CHAIN_PEER_MAILBOX_MISSING` 提示展示，不判红。

语义三档：**红 = 机检异常**、**中性 = 文件事实**、**灰 = 框架不可观测**；面板侧观察单独标识。不合成健康分。
排序分两套术语，不混写：
- 链状态优先级：异常 → 取消与报告竞争 → 待复审 → 待复审·版本落后 → 返工中 → 待实施 → 取消待确认 → 已取消 → 归档完成；
- 事项 `execution` 优先级：异常 → 待出口验收 → 实施中 → 待拆任务 → 归档完成但仍开放。
正文一律 `textContent` 渲染，属性绑定转义。

### 6.1 版面与密度（当前实现）

三栏 + 顶/底条（语义仍按上面五块，只是换了落位）：

- **左 · 路线图时间轴**：大事项头 sticky → 里程碑可折叠 → 事项卡。标题 2 行截断（`title` 保留全文）；
  链胶囊最多 3 枚，超出显示「+N 条链」；徽章 `align-self: start`，不被长标题撑成椭圆。
- **中 · 拓扑闭环 + 投递动画展示区**：展示区最近 5 批只有系统类事件（锁 / watcher）时进入**安静模式**，
  收起为一行摘要并给出「展开明细」入口。
- **右 · 按工作树切分的任务时间线**：组按「有活跃链优先、同档内虚拟组（未指派 / 不可观测）靠后」排序；
  已归档链默认折叠，入口按钮常驻组尾（**组折叠时也可见**），一次点击同时展开分组与归档链；
  链步骤上限 6（已归档 2），超出显示「展开其余 N 步」；每组渲染上限 50 条并给出提示。
- **顶 · 机检红项条**；**底 · 状态条**（数据源 / 门禁锁摘要（完整命令在 `title`）/ watcher / 「框架不可观测」常驻入口）。

**拓扑几何自适应**（默认视图必须完整看到闭环，宁可字小也不裁切）：

- 几何由 `topoGeom(t, vs)` 生成：横向在基准与最紧形态之间**线性插值**（只压间距与节点宽度，位置关系不变，不会产生交叠）；
  纵向间距在 `0.8–2.4` 之间收放。
- `fitTopo()` 按 `#topoWrap` 可用宽高搜索「节点名 ≥ ~11px（等比 scale ≥ 0.86）」的**最小压缩**；
  压缩到头仍不可读时保持完整视图（多泳道 + 矮面板时字号会低于 11px），细节交给滚轮缩放 / 拖拽平移 / 复位。
- 宽度受限时把富余高度用掉（纵向拉伸填满面板），避免上下大片留白。
- 面板尺寸变化由 `ResizeObserver` 校正；`renderAll` 先渲染展示区再渲染拓扑（展示区高度决定拓扑可用高度）。
- **拓扑结构没变时不重建 DOM**：结构签名（尺寸 / 泳道 / 节点身份与几何 / 边 / 流 / 标签位置）未变时只改 SVG 尺寸；
  **文字单独签名**（节点 name/role/meta/title、标签文字），文字变化走**原地更新**，同样不重建、不打断正在播放的投递光效；
  结构或几何真的变了才整图重排。切换板块、窗口 resize 会重新按可用尺寸排布，并复位平移缩放。
- 底部状态条的内容区（数据源 / 门禁锁 / watcher）单行可横向滚动，「框架不可观测」按钮固定在滚动区之外，永不遮挡内容。

**侧栏降噪**（左路线图 / 右工作树）：卡片与胶囊一律去描边，靠留白与色阶分层——
事项卡只在有语义时给左侧 2px 色条（异常红 / 待出口验收琥珀 / 实施中青），胶囊改为无边框柔色块，
“事实”类标记退化为纯文字；右列分组去框，组间只保留一条发丝线；`不可观测` 分组保留虚线框（语义需要）。

**拓扑连线**：
- 总线在**最后一个执行者**处直接拐进节点（转角走圆角），不再画成「总线断头 + 竖直 stub」的直角；
  中间执行者从总线分支（T 形，不需要圆角）。
- 箭头只落在**到达节点**的边上；止于总线汇合点的边（中间执行者的报告 stub）不放箭头。
- 拓扑「在办」态见 §4.5：边框走光 + 柔光 + 脉冲点，由未归档链事实推演，不代表进程存活。
- **任务详情抽屉**：开头 front matter 拆成键值块，正文走与 README 同一套白名单渲染（`renderMarkdown`，
  全程不用 `innerHTML`）；相对路径图片**不建节点**（`repoAssets:false`，避免碎图与失败请求）；顶部可切换「查看原文」。

**投递便签与文字动态**（展示区）：

- `file_added` 且能解析出 task / report / notice 的事件渲染成**便签卡片**（`.note`）：图钉 + 类型（派单 / 报告 / notice）
  + 方向 `from → to` + 时间 + 链 base + 一句话；左侧色条与图钉按类型取色（派单靛 / 报告青 / notice 琥珀）。
  证据路径不单独占行（保证一屏看全），完整路径放在便签 `title` 里。
- 便签正文是一句人话，**逐字打出来**（约 26ms/字，带光标）：「X 把任务书投进了 Y 的信箱」「X 的报告回到了 Y 的信箱」
  「X 给 Y 发了一条协调通知（不构成合同变更）」；静态批次、`reduced-motion`、已播过的事件直接给全文。
- 便签可点（`role=button tabindex=0`）打开该文件正文抽屉；投递光效仍在拓扑上播放，二者互为补充。

**交互清晰度**（可点的东西必须看得出可点、点了有反应、键盘能到达）：

- 事件条目分两类：能定位到文件的 `.chip-ev--action`（可点、hover、focus-visible、点击/回车开抽屉），
  其余 `.chip-ev--static`（无 pointer、hover 不变色）；每条直接显示时间。
- 路线图链胶囊与「+N 条链」是 `<button>`（有 hover / focus-visible）；「+N 条链」在卡片内展开全部链。
- 折叠头（分组 / 里程碑）、拓扑节点都是 `role=button tabindex=0` + `aria-expanded` / `aria-pressed`，支持 Enter / Space；
  拓扑聚焦后 hint 显示「已聚焦 X · Esc 取消聚焦」。
- 步骤列表用**漫游焦点**（每条链只占一个 Tab 位，↑/↓ 移动）；三列滚动容器 `tabindex="-1"`，不打断 Tab 顺序。
- 抽屉是 `role=dialog aria-modal`，打开时焦点移到关闭按钮，关闭后归还原元素（元素已被重绘替换时退回搜索框）。
- 红项条每条可点：把对应面板的 `.panel__body` 滚回顶部并闪一下；条内显示「首见 HH:MM:SS」。
- 顶栏：暂停图标随状态切换、主题按钮 `aria-pressed` + 图标随主题切换；拓扑工具区显示缩放百分比；
  搜索有 `aria-label`，有搜索词时显示「匹配 N 事项 · M 链」。

**事件与时间的诚实性**：
- 「首帧静态」按**事件时间**判定：一批事件的最新 `at` 早于本页开始观测的时刻才算静态（只渲染终态、不重放历史）；
  页面打开之后才发生的投递照常播光效（否则空闲时打开会吞掉第一批任务书/报告）。
- 文件事实年龄超过 24h 以「天」计（`14d6h`），不再出现 `342h18m` 这类读数。
- 渲染上限提示（`仅显示前 50 条…`）放在列表**顶部**，首屏即可见。


## 7. 实现形态

### 7.1 采集与帧调度

- **主进程**：HTTP 面、内存态（各源 `prev`、红项计时、`lastRequestAt`、内存帧缓存）、实例记录与代际通道；
  只做 §1.2 的异步有预算读取。**不执行同步采集调用**。
- **子进程**：每源一条只读 CLI（§1.1，**参数按该源参数矩阵**）；`cwd` = 主仓根、脚本绝对路径、
  `shell:false`、`windowsHide:true`；不向子进程传任何凭据。
  **环境按最小 allowlist 构造**（而非剔除式黑名单）：仅保留 `PATH`、`HOME` / `USERPROFILE`、
  `SystemRoot` / `SystemDrive` / `COMSPEC`、`TEMP` / `TMP`、`LANG` / `LC_ALL` 等运行必需变量；
  不透传 `TEAMWORK_*`、`GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` / `GIT_CONFIG_*`、
  `NODE_OPTIONS` / `NODE_PATH`，避免身份、锁路径、目标仓库或运行时被调用方环境污染。
- **进程树终止**：超时/关停须终止整棵子树——Unix 用独立进程组（先 SIGTERM、短宽限后 SIGKILL 负 pid），
  Windows 用 `taskkill /PID <pid> /T /F`（实现方式与权限列入 §10 待实证）；绝不组杀主进程所在进程组。
  只杀直接 node 子进程会残留 `git` 孙进程。
- **输出预算**：stdout/stderr 分别累计（各 8 MiB 上限），持续 drain；超限终止并记 `COCKPIT_SOURCE_OUTPUT_LIMIT`。
- **源健康判据**：`ok` = **stdout 可解析为合法 JSON**（退出码保留展示，不据此判失败——`chain-status` /
  `roadmap-status` 退出码 1 且 JSON 合法仍是数据）；仅无合法 JSON、超时、输出超限、启动失败判 `error` 并带 `code`；
  协议红项体现在数据里，不进源健康度。
- **超时与预算**：单源超时默认 10 秒；采集并发上限默认 4；
  **N = CLI 子源数（4 + 本机 watcher 身份数）**，帧总预算 = `ceil(N / 并发上限) × 单源超时 + 余量`
  （默认余量 5 秒，含主进程 `files` / `config` 的读取预算）；超预算未完成的源按失败处理。
  每源 `durationMs` 暴露在健康条中（仅内存）。
- **单飞与限频**：同一时刻只有一帧在采集；`intervalMs` **自帧开始时刻计时**；
  `nextPollAt = max(frameStartedAt + intervalMs, 该帧预计完成时刻)`；
  帧进行中或距帧开始不足 `intervalMs` 的请求返回内存帧缓存（`cached:true`、原 `frameId`、原 `events`），
  **但 `retryAfterMs` 按当时 `now` 现算**（`max(最小退避 500ms, nextPollAt - now)`，不取缓存里的旧值）。
  **页面按 `retryAfterMs` 休眠后再请求**，使相邻帧开始间隔 ≈ `intervalMs`，不随帧耗时累加。
- **无数据面请求即无采集**（页面驱动，服务端不做后台采集）。

### 7.2 实例记录与按代活性通道

**实例记录文件**（`instanceSchemaVersion` 独立于快照版本）

- 路径：Windows `%LOCALAPPDATA%\agentTeamWork\cockpit\<rootHash>.json`；
  Unix 优先 `$XDG_RUNTIME_DIR/agentTeamWork-cockpit-<rootHash>.json`，缺失时退回
  `~/.local/state/agentTeamWork/cockpit/<rootHash>.json`。
- `rootHash` = 对 `realpath(mainRoot)`（win32 再小写归一）的 SHA-256 **十六进制前 16 字符**，
  避免 symlink/junction/盘符大小写造成多实例，并控制通道与文件名长度。
- 目录校验：Unix 需 `lstat` 确认为目录、非符号链接、属当前 euid、`mode & 0o077 === 0`（自建目录 `mkdir 0700` 后复核）；
  Windows 校验 `LOCALAPPDATA` 非空、绝对路径、存在；**明确只依赖用户 profile 默认 ACL，不声称 0600**（列入 §10 待实证）。
- 文件创建：`wx` + `0o600`（Unix），创建后 `fstat` 复核；更新用同目录临时文件 + `rename` 原子替换
  （Windows 遇 AV/索引器 `EPERM/EBUSY` 需有界重试，不回退非原子写）。
- 内容：`{instanceSchemaVersion, state, bootId, launcherPid, serverPid, pid, startedAt, mainRoot, port,
  controlToken, channel, createdAt}`；`state ∈ starting | ready | draining`。
  **`starting` 最小字段集** = `{instanceSchemaVersion, state, bootId, launcherPid, controlToken, channel, mainRoot, createdAt}`
  （`controlToken` 与 `channel` 由 **launcher 预生成**；`serverPid` 由**服务**在读到 stdin 凭据后条件写入
  （仅当记录仍为 `starting`），**launcher 在 spawn 之后不再写记录**；`port` / `pid` / `startedAt` 待升级 `ready` 时填入）。
  **控制凭据只存在于此文件**，浏览器不直接使用它（§7.4）。
- **记录状态写序**：`starting → ready`、`ready → draining`、以及仅 idle 取消时的 `draining → ready` 回滚，
  都必须先通过所有权校验（`controlToken` / `bootId` 一致）再用同目录临时文件 + `rename` 原子替换；
  `closing` 阶段不保证能写记录（尽力而为）。升级 `ready` 前须重新校验占位 `bootId` / `createdAt`，
  **发现不同 `bootId` 的占位即退出，不得 `rename` 覆盖**。

**按代活性通道**（替代“PID 启动时间 + 命令行”判定）

- 通道名 = `atw-cockpit-<hash16(rootHash + bootId)>`（`hash16` = SHA-256 十六进制前 16 字符，**总名 ≤ 40 字节**）：
  Unix domain socket 放上述 0700 目录（启动时校验完整路径长度，避免超出 `sun_path` 上限），
  Windows 命名管道 `\\.\pipe\atw-cockpit-<hash16>`。**通道名不含 token**。
- **握手为挑战-应答**：服务端先发随机 nonce，客户端回 `HMAC(controlToken, nonce)`，服务端再回对应证明；
  **任何路径都不传输原始 `controlToken`**——抢先占用通道名的本地进程无法凭握手窃取凭据，
  授权也不依赖管道 ACL（Windows 默认 DACL 并非仅当前用户，不能作授权边界）。
- 服务端绑定通道遇 `EADDRINUSE` **fail-closed**，绝不删除已有端点；Unix 需 `lstat` 确认 socket 属当前 uid。
- 判定表：
  - 连接成功且挑战-应答通过 → **同代存活**；
  - 连接拒绝 / 通道不存在 → **确证已死**（PID 被复用的新进程不可能监听该代通道）→ 可安全清残留
    （**`starting` 状态例外**：见 §7.3，启动窗口内不得仅凭通道不存在判死）；
  - 连接成功但握手/关停**超时无响应**，且端点归属可证 → **可判但不响应** → 构成强杀依据。
    归属证明：Unix = socket 属当前 uid 且目录 0700；Windows = 优先用 OS 查询管道服务端 PID
    （`GetNamedPipeServerProcessId`，列入 §10 待实证）与记录中存活的 `serverPid` 比对；
    该查询未实现前，在 §10“本机单用户、回环可信”威胁模型下，以“管道存在 + 记录 `serverPid` 存活 +
    进程启动时间与 `startedAt` 相符（诊断级）”作为可接受归属依据（残余风险：同用户进程可伪造管道）。
    端点归属不可证（疑似被抢占的静默假通道）→ 判**不可判**，不得据此强杀；
  - 协议异常 / 不可判 → **fail-closed**，不强杀。
- PID、`startedAt` 仅作诊断展示，不作判定依据（**例外**：`starting` 窗口清理的存活辅助判断，
  以及上述 Windows 归属回退）；强杀仍须在执行前**立刻二次经通道复核**。

### 7.3 生命周期状态机

**启动与并发仲裁（launcher：主仓根目录或仓内副本 `scripts/agentTeamWork/` 下的 `cockpit.cmd` / `cockpit.sh`，先 `cd` 到启动器自身目录解析脚本路径，内部调用 `node <绝对>/cockpit.mjs --launch`；仓外 cwd 调用也能经 `git worktree list` 解析到所属主仓）**

1. 解析主仓根：`git worktree list --porcelain -z` 取首条主工作树（校验非 bare），再 `realpath`；
   失败即报错退出，不退回 cwd；脚本一律用主仓绝对路径。
2. launcher **预生成 `controlToken` 与 `channel` 名**，以 `wx` 创建占位
   `{state:'starting', bootId, launcherPid, controlToken, channel, mainRoot, createdAt}`：
   - 创建成功 → 成为 winner，detached 启动服务
     （`spawn(process.execPath, [<绝对脚本>, '--serve', '--boot-id', bootId], {detached:true, stdio:['pipe','ignore','ignore'], windowsHide:true})`，
     **`controlToken` 经 stdin 管道传给服务**，不落命令行；随后 `unref()`）。
     **spawn 之后 launcher 不再写实例记录（单写者）**：`serverPid` 与 `ready` 升级都由服务自己写，
     避免 launcher 用陈旧 `starting` 副本覆盖已升级的 `ready`；
   - `EEXIST` → 不启动服务，按记录判定：
     - `state:'ready'` → 走健康判定表（下）；
     - `state:'starting'` → **有界等待**（默认 15 秒）转 ready；
       **清理条件**：`createdAt` 超过硬阈值（默认 60 秒）**且**无通道可连 **且** `launcherPid` 不存活
       **且**（记录无 `serverPid` 或该 `serverPid` 不存活），才允许 CAS 清占位后重试；
       否则继续等待或报错退出，**启动窗口内不得仅凭通道不存在判死**；
       对 `state:'starting'` 记录，`--replace` / `--stop` 只能走通道认证后请求退出（服务已绑定通道）
       或 fail-closed 报错，**不得凭记录 PID 强杀**；`--status` 输出 `starting` 与 pid / channel 摘要；
     - `state:'draining'` → **有界等待**（≤ 最大 grace + 余量），期间重读记录与健康；通道确证已死即按残留 CAS 清理；
     - 记录损坏 / 版本未知 → 报错并给出文件路径与 `--forget` 提示。
3. 服务读 stdin 取得 `controlToken` → 校验记录 `state==='starting'` 且 `bootId` 一致 →
   **条件写入自身 `serverPid`**（仅当记录仍为 `starting`）→ **绑定代际通道**（在任何耗时初始化之前，
   使启动期内即可被挑战-应答判活）→ `listen(0)` → 重新校验占位 `bootId` / `createdAt` 后，
   以临时文件 + `rename` 把记录升级为 `state:'ready'`（填 `pid / port / startedAt`）。
   升级前发现记录已不是本 `bootId` 的 `starting` → 立即退出，不覆盖。
4. launcher 等 `ready` 且健康判定通过 → `POST /api/bootstrap` 换一次性 code（§7.4）→ 打开浏览器 → 自身退出。
   **启动窗口内的无响应一律不自动替换**：报错并提示 `--replace`，避免杀掉另一个 launcher 正在启动的实例。

**健康判定表**（每次请求 2 秒超时，重试预算 5–6 秒；连接拒绝与超时分开记录）

| 情形 | 判定 | 动作 |
|---|---|---|
| 200 + 合法 JSON + `bootId/mainRoot/instanceSchemaVersion` 精确匹配 + `state:'ready'` | 健康 | **attach**：不重启、内存态保留，只打开页面 |
| `state:'draining'` | 正在退出 | **有界等待**（≤ 最大 grace + 余量）其退出后启动新实例；通道确证已死即按残留 CAS 清理 |
| 401/403 或字段不符 / 200 但非本服务 | `COCKPIT_INSTANCE_MISMATCH` | 报错；仅显式 `--replace` 或经通道确证同代后才可替换 |
| 连接拒绝/通道不存在 + 通道确证已死 | 残留 | CAS 清理后按无实例启动 |
| 超时 + 通道确证同代存活 | 可判但不响应 | 进入替换流程（默认自动；`--no-replace` 改为报错） |
| 不可判 | — | fail-closed 报错，不强杀 |

**退出（所有路径共用一个幂等 `shutdown(reason)`）**
状态机 `ready → draining → closing → exited`，单次进入；自杀、`--stop`、`/api/shutdown`、`--replace`、信号全部复用。

- `draining`：停止新采集；宽限 = `max(10s, 在途请求剩余预算)`，上界覆盖**按 §7.1 公式计算的帧总预算**；
  **无在途数据请求且无在途帧时宽限取 500ms**（避免显式关停后空等 10 秒）。
  **仅 `reason === 'idle'` 允许被新数据面请求取消**（刷新 `lastRequestAt`、按所有权校验把记录回滚为 `ready`）；
  显式 `stop` / `replace` / `shutdown` / 信号一旦进入 `draining` 即**锁存**，期间数据面请求返回 503
  （带 `state:'draining'`），绝不回到 `ready`。
- `closing`：`server.close()` + `closeIdleConnections()`；用 `AbortController` 终止采集子进程并对在途请求回 503；
  到硬 deadline 后 `closeAllConnections()`；释放端口、关闭代际通道。
- `/api/shutdown` 先完整返回 202 再进入 drain；重复调用幂等。
- **实例记录删除一律走 CAS（服务、`--forget`、launcher 共用同一实现）**：先把目标 `rename` 到同目录唯一
  quarantine 名 → 重读确认内容仍是先前判定的那一份（`controlToken` / `bootId` / `startedAt` 一致）→ 才删除；
  内容已变则按无覆盖方式归位或保留 orphan，并显式报冲突。**不得 check-then-unlink 原路径**——
  否则旧服务在停顿后恢复时可能删掉新实例的记录。任何“文件已消失/被替换”按冲突处理，不按成功处理。
- `--stop` 复用同一三档流程并输出各段结果；`--status` 只读打印实例与健康结论（不打印 token），
  记录损坏时输出明确错误码。
- **`--forget`**：仅当健康检查无法验证为本实例、且代际通道确证非本服务同代时才按上述 **CAS** 删除残留记录；
  输出判定依据与文件路径，**绝不杀进程**。这是 PID 复用导致“永久无法启动”的恢复出口。

**自杀（常态收尾，默认开启）**

- 依据仅为内存时间戳 `lastRequestAt`（启动时初始化为启动时刻）；**只有数据面请求
  （`/api/state`、`/api/file`）刷新它**，`/api/health` 与 launcher 探测不刷新。
- idle 定时器每 60 秒检查一次，**只读内存、不读盘、不采集**；超过 `idleExitMs`（默认 30 分钟）进入上述
  `shutdown('idle')`；`--idle-exit <时长>` 调整、`--no-idle-exit` 关闭。
- 时间语义：使用单调时间源；系统睡眠、后台标签被冻结/丢弃同样会导致超时，页面须给出稳定的只读重启提示。
- 代价：自杀后 launcher 再启动是新实例，`prev` 与红项计时归零，首帧只有终态。
- **自杀不替代显式关闭**：服务卡死时自杀逻辑同样无法执行。

### 7.4 凭据与安全

- 只绑 `127.0.0.1`，端口 ephemeral（port 0），实际端口写入实例记录。
- **两类凭据分离**：
  - `controlToken`（`randomBytes(32)` base64url，比较用 `timingSafeEqual`）：只存实例记录文件，
    供 launcher / `--stop` / `--replace` / 通道挑战-应答使用，以 `Authorization: Bearer` 发送；
  - **浏览器会话凭据**：launcher 调 `POST /api/bootstrap`（仅 `controlToken`）换**一次性 bootstrap code**
    （**TTL 5–10 秒**、仅可用一次、签发与兑换均限频），打开 `http://127.0.0.1:<port>/#bootstrap=<code>`；
    页面 `POST /api/session` 用 code 换**会话令牌**（服务端内存中的**有界集合**，上限 16，
    新兑换**不覆盖**旧会话，退出时全部撤销；页面存 `sessionStorage`），随后立即 `history.replaceState` 去掉 hash。
    长期 `controlToken` 不进 URL、不进浏览器历史、不进 launcher stdout。
  - **残余风险（明示）**：一次性 code 仍需经浏览器命令行传入，本机其他用户在 Unix 默认 `hidepid=0` 时
    可能读到并在 TTL 内抢兑。缓解 = 短 TTL + 单次使用 + 限频；同源 `Origin` 与受控 `Content-Type`
    **只挡浏览器侧跨源滥用**，挡不住能读 `cmdline` 的本地进程（它可自行构造请求头）。不能消除；
    多用户同机且不可信的场景列入 §10 威胁模型，非本机单用户默认假设。
- **页面凭据语义**：刷新（同标签 `sessionStorage` 保留）可用；**新标签需再经 launcher 打开**；
  服务重启/自杀后旧会话令牌失效 → 401 → 页面明确提示“重新运行 launcher”；
  无凭据/凭据失效时显示引导而非空白；token 不写入 DOM、错误页或日志。
- **鉴权**：除 `POST /api/session`（以一次性 code 为凭据）外，所有 `/api/*`（含 health）先鉴权再 404/405；
  `Authorization` 只接受单个 Bearer 头、严格解析；401/403 用通用文案；会话令牌用 `timingSafeEqual` 比较。
- **Host / Origin**：`Host` 严格等于实际使用的回环 origin；`Origin`（若存在）严格同源、拒绝 `null`；
  不输出任何 CORS 头，`OPTIONS` 直接 405；忽略 `X-Forwarded-*`。
- **端点 × 凭据矩阵**：

  | 端点 | 方法 | 接受的凭据 |
  |---|---|---|
  | `/api/health` | GET | `controlToken` 或会话令牌 |
  | `/api/state` | GET | `controlToken` 或会话令牌 |
  | `/api/file` | GET | `controlToken` 或会话令牌 |
  | `/api/bootstrap` | POST | **仅 `controlToken`**（返回 `{code, expiresAt}`，`no-store`） |
  | `/api/session` | POST | **仅一次性 code（免 Bearer）**，需同源 `Origin` + 受控 `Content-Type` + 限流；code 消费原子（先标记已用再 `await`） |
  | `/api/shutdown` | POST | `controlToken` 或会话令牌（页面按钮用会话令牌） |

  其余路径与方法一律 405/404（先鉴权后判定）；请求体上限 1 KB；
  设置 `headersTimeout` / `requestTimeout` / `keepAliveTimeout` / URL 长度与连接数上限。
- **响应头**：CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:;
  connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
  （`img-src` 放宽到 `https:` 只为「项目介绍」板块渲染 README 徽章；图片统一加 `referrerpolicy="no-referrer"` 与 `loading="lazy"`），
  另加 `X-Content-Type-Options: nosniff`、
  `Referrer-Policy: no-referrer`、`Cross-Origin-Opener-Policy: same-origin`、
  `Cross-Origin-Resource-Policy: same-origin`。骨架 = `assets/cockpit.html` + 同源 `cockpit.css` +
  `cockpit.core.js`（数据层）+ `cockpit.ui.js`（渲染与动效），
  无内联脚本/样式（动画用 Web Animations API 与 CSSOM，不用 `setAttribute('style',…)`）。
- **文件内容端点 `/api/file?root=<id>&path=<rootRelPath>`**：
  - 启动时解析并 `realpath` 各白名单根并编号：`mailbox`（主仓 `mailboxDir`）、`delegations`（主仓 `delegations/`）、
    `design`（路线图 `designDir`，**可在仓外**）、`repo`（主仓根，**仅允许 `README*.md`**，供「项目介绍」板块使用）；
    **拒绝过宽根**（文件系统根、盘符根、用户 home）；未知 `root` 一律 404；`repo` 根的其它路径一律 403；
  - `path` 只接受**相对该 root 的路径**，解码一次后按平台分隔符拆段：拒绝空段、`..`、绝对路径、盘符、UNC、`\\?\`、
    含 `:` / NUL / 控制字符的段、8.3 短名与 Windows 保留设备名；
  - 目标先 `lstat`（须为普通文件、非符号链接/reparse point），`realpath` 后用 `path.relative` 做包含判断
    （win32 不区分大小写，且必须是“根 + 分隔符”前缀，防止 `mailbox2` 被 `mailbox` 误放行）；
    打开后 `fstat` 复核仍为普通文件且大小在限内（默认 1 MiB），**流式读取、超限即中止**；
  - 响应固定 `Content-Type: text/plain; charset=utf-8` + `nosniff` + `no-store`，错误响应同样带安全头。
- **日志**：默认不落日志（detached 后 stdout 丢弃），诊断靠 `--status` / `/api/health`；
  `--log <path>` 开启时 0600、拒绝共享目录、过滤 `Authorization` 与查询参数、URL 去掉 fragment/query。

### 7.5 骨架与绑定

- 骨架 = `assets/cockpit.html` + 同源 `cockpit.css` + `cockpit.core.js`（数据层）+ `cockpit.ui.js`（渲染与动效）；
  无 CDN、无构建、无第三方运行时
  （仓库现无 `package.json`，全部 `node:` 内置）；`file://` 双击可加载静态资源但数据不可达，显式提示“请运行 launcher”。
- **最小绑定实现（约 150 行，不是通用响应式框架）**：`render(snapshot)` + keyed 列表 reconcile +
  字段变化钩子（供一次性动画）+ UI 状态的事件回调。
- 可写性：协议事实与定义**只读**；仅 **UI 状态**（搜索/过滤、选中聚焦、主题、缩放平移、播放暂停）可写；
  定义写回留待控制面（§10），v1 不预留 `definitions.view`。
- 动画由字段变化钩子触发 Web Animations API，播一次后静止；keyed reconcile 保证节点不被重建（轨迹动画依赖 DOM 连续性）。

### 7.6 三大板块

顶部三个板块，切换只改变可见容器，不改变采集与状态：

- **运行状态**：当前全部观测面（红项条、路线图时间轴、拓扑闭环 + 投递动画展示区、工作树任务时间线、底部状态条）。
- **控制台**：控制面的预留落点。**当前不提供任何写操作**，只展示边界说明（已具备 / 规划中 / 不会做的事）；
  写能力与进程分离的约定见 §10。
- **项目介绍**：读取主仓根 `README.md`（经 `/api/file?root=repo&path=README.md`，其它路径 403）并渲染。
  渲染安全边界：Markdown 先转 HTML 字符串，交 `DOMParser` 解析为惰性文档，再按**标签 / 属性 / URL scheme 白名单**重建节点，
  全程不使用 `innerHTML`；`id` 加 `rm-` 前缀并同步改写页内锚点，外链强制 `target=_blank` + `rel=noopener noreferrer`，
  事件属性与 `style` 属性一律丢弃。

## 8. v1 范围

做：只读快照服务（子进程采集 + 单飞 + 内存帧缓存 + 按源 prev）+ 实例记录与代际通道 +
launcher（启动 / attach / `--replace` / `--stop` / `--status` / `--forget`）+ 三档关停与自杀 +
一次性 bootstrap 会话凭据 + 骨架（HTML/JS/CSS）+ 五块视图 + 文件事实与状态跃迁两类事件的一次性动画 +
版本轨 + 描述性文件事实标记 + 页面关闭按钮。

不做：notice 事件与重放（无数据源）、时间轴与完整因果重放、Git 提交时间、路线图与委派单历史、
委派单机间连线解析、自造“未映射链”提示（只原样展示 problems/warnings）、大事项/里程碑标题与空骨架、
自定义视图定义文件、活跃/工作中结论、通用响应式框架、事件日志、默认排障日志、跨机运行态、
任何针对框架的控制/运维动作、GUI 注入（Computer Use 不作为通道）。

## 9. 验收

- **只读**：运行前后 `git status --porcelain` 与 `stateDir` 无新增/改动；未取 `gate-lock`；
  未触发 fetch/pull；未 spawn watcher；除实例记录与可选 `--log` 外无新文件，实例记录随退出删除。
- **握手**：快照 `snapshotSchemaVersion` 不匹配时骨架显式报错；实例记录 `instanceSchemaVersion` 未知时 launcher 报错并给路径。
- **失败抑制**：人为让某源失败 → 仅该区域标“不可用 + 错误码”，其余源照常 diff；不播“撤出 / 解除”类事件。
- **退出码语义**：`chain-status` / `roadmap-status` 退出码 1 且 stdout 合法 JSON 时仍正常渲染。
- **源粒度**：单身份 watcher 失败（如主脑 host 不符）时，工作树、锁、其他身份仍正常出数据与事件。
- **事件正确性**：文件新增 / `area` 翻转 / 内容改写分别产生 `file_added` / `file_archived` / `file_rewritten`；
  状态跃迁文案等于命令实际新值（含“已取消”“待复审·版本落后”等）；首帧与源首成功帧不产事件。
- **去重**：cached 响应、多标签、页面刷新均不重播；首响应事件只静态列出。
- **帧调度**：人为 8 秒慢帧时，页面按 `retryAfterMs` 休眠后再请求，**相邻帧开始时刻间隔 ≈ `intervalMs`**（不随帧耗时累加）。
- **参数矩阵**：每源实际传参与对应 CLI 的 `KNOWN_FLAGS` 对齐（`--state-dir` 仅 watcher；`gate-lock` 不传 `--config`），
  不出现 `*_BAD_ARGS`；`config` 源失败时 `files` 与 watcher 源标 `COCKPIT_CONFIG_UNAVAILABLE` 且不产事件。
- **按源 prev**：某源连续失败数帧后恢复，事件 `since` 对应该源最后成功帧，不重复、不丢批次。
- **卡死可关停**：人为让采集子进程 hang → 单源超时终止整棵子树（无残留 node/git），
  `/api/health` 与 `/api/shutdown` 仍即时响应。
- **环境隔离**：在污染 `TEAMWORK_AGENT` / `TEAMWORK_CONFIG` / `TEAMWORK_GATE_LOCK_*` 的环境下启动，
  各源结果与干净环境一致。
- **启动仲裁**：并发 launcher 只产生一个实例；`starting` 窗口内第二个 launcher 只等待 attach，不替换、不杀赢家；
  **服务启动超过 15 秒时**并发 launcher 仍不产生第二实例（启动期不因通道尚未就绪而判死）。
- **删除所有权**：旧实例退出清理不会删新实例记录；残留清理遇内容变化时报冲突，不误删活实例文件。
- **attach**：健康实例被再次 launcher 时不重启（`bootId` / `startedAt` 不变、内存态保留）；
  页面关闭后 launcher 能重开页面。
- **强杀边界**：代际通道确证同代且无响应时才允许强杀；通道不可判时报错且不杀进程。
- **恢复出口**：伪造“pid 存活但非本服务”的残留记录 → 代际通道不存在判确证已死，CAS 清理后可正常启动；
  若记录损坏或通道不可判，launcher 给出可恢复错误，`--forget` 后能正常启动且未杀无关进程。
- **自杀**：无数据面请求超 `idleExitMs` 自动退出且无残留；`draining` 期间新数据面请求取消自杀；
  `/api/health` 不刷新 `lastRequestAt`；idle 定时器不读盘不采集；
  **显式 `--stop` / `--replace` / 页面关闭进入 draining 后锁存**，不被数据面请求取消，期间数据面请求返回 503。
- **凭据**：长期 `controlToken` 不出现在 URL / 浏览器历史 / launcher 输出；一次性 code **用过即废、过期即废、
  重放拒绝**；新兑换不覆盖旧会话（多标签各自有效）；`/api/bootstrap` 拒绝会话令牌；
  无凭据或失效时页面给引导；刷新可用，新标签需 launcher。
- **安全**：无凭据访问任意 `/api/*` 返回 401；`Host` / `Origin` 非预期返回 403；
  `/api/file` 的 `..`、绝对路径、UNC、ADS、设备名、大小写前缀、符号链接、目录、超大文件用例全部拒绝或安全处理；
  响应带 `nosniff` 与 `text/plain`。
- **零持久化**：停止服务后无残留进程与文件；页面刷新后只显示终态、不补播历史。
- **语义诚实**：框架不可观测区块存在；红项仅来自机检结论（含 2 帧滞回）；描述性标记附依据；
  他机 agent 不做任何活跃类展示。
- **单写者**：spawn 之后只有服务写实例记录；服务在 launcher 可能补写的窗口内完成 `ready` 升级时，
  记录最终为 `ready`（不被 `starting` 副本覆盖）；对 `state:'starting'` 记录执行 `--replace` / `--stop`
  只走通道认证或 fail-closed，不凭 PID 强杀。
- **路径契约**：仓外 `designDir` 的路线图文件可经 `/api/file?root=design&path=…` 读取；
  快照条目只暴露 `root` + `rootRelPath`；`..`、绝对路径、未知 `root` 仍被拒。
- **限频退避**：并发第二标签在慢帧期间收到 cached 响应时，两次请求间隔 ≥ 最小退避（不出现紧循环）。
- **Windows 挂死可恢复**：服务事件循环卡死（HTTP 超时 + 通道静默）时，在归属依据成立下判“可判但不响应”
  并可被替换或强杀；归属不可证时报错且不杀进程。

## 10. 后续议题与待实证

- **控制面**：提案制（范围白名单 → `validateTeamworkConfig` 校验 → 原子写 → 主脑在主树应用、验证、提交）；
  读写进程与能力分离（观测服务不持有写能力）；提交信息 trailer 作审计线索（不是状态正本）；
  第一版只允许写视图定义，名册仍由主脑 / `init.mjs` 变更。
- **需要框架侧扩展才能解锁的展示**（须单独授权，不属本契约）：
  `chain-status --json` 增加只读 `notices[]`（解锁 notice 事件与版本轨中的 notice）；
  `roadmap-status --json` 序列化 `unmappedActive` 与大事项/里程碑标题（解锁未映射链清单与完整路线树）。
- **重放与时间轴**：完整文件层因果重放、Git 提交时间、`birthtime` 语义、跨链时间排序、路线图/委派单/名册历史。
- **事件日志**：若要事后回看未提交的本地事实，必须引入持久化，与零持久化冲突，需重新决策。
- **待实证**：Windows 用户 profile 默认 ACL 对实例记录的保护力；`XDG_RUNTIME_DIR` 缺失平台的退回目录权限；
  Windows `taskkill /T /F` 与 Unix 进程组终止整棵子树的行为与权限；`git worktree list --porcelain -z` 的最低 Git 版本；
  detached + `windowsHide` 在双击 `.cmd` / Windows Terminal / Git Bash 下的存活与是否闪窗；
  `fs.realpath` 对 junction / 8.3 短名 / 设备名的展开；Windows 保留设备名读取行为；
  浏览器对 `sessionStorage` 刷新保留、后台标签冻结/丢弃的行为；单调时间源在系统睡眠下的语义；
  每帧进程数估算：`chain` / `roadmap` / `gateLock` 各 1 node + 1 git；`worktree` 为 1 node + 1 git + 每个工作树 1 次
  `git status`；每个 watcher 身份 1 node + 2 git（`scripts/mailbox-watch.mjs:100-107`）。
  不含 watcher 的基线即 8，装上 coordinator 与至少一个执行者后约 14–20 个——
  在 Windows + Defender 下的 CPU/IO 开销需实测（决定是否需对慢源加内存短 TTL 或降频）。
- **威胁模型**：默认假设**本机单用户、回环可信**。明示的残余风险：一次性 bootstrap code 经浏览器命令行传入，
  本机其他用户（Unix 默认 `hidepid=0`）可能在 TTL 内读到并抢兑；Windows 用户 profile 默认 ACL 不防
  SYSTEM/管理员与同用户进程。多用户不可信同机场景需另行设计（不属本契约）。
- **待实证（补充）**：Windows 管道服务端 PID 查询（`GetNamedPipeServerProcessId`）或管道属主 SID 校验的
  可行性与权限，用于“可判但不响应”的归属证明；未实现前的回退依据见 §7.2。
- **待定参数**：`idleExitMs`（默认 30 分钟）、单源超时 10 秒、采集并发 4、帧预算余量 5 秒、
  `/api/file` 单文件 1 MiB、文件清单总预算 32 MiB、stdout/stderr 各 8 MiB、`starting` 等待 15 秒、
  `starting` 清理硬阈值 60 秒、draining 最小宽限 10 秒、bootstrap code TTL 5–10 秒、会话令牌上限 16、
  通道名 hash16（≤40 字节）、launcher 健康重试预算 5–6 秒、红项滞回 2 帧。

## 附录 A. 设计过程中被修正的结论

- Computer Use 不能作为终端注入通道：KimiCU 运行时拒绝向受保护终端窗口发送输入，真实输入单租户，桌面须解锁。
- 链归档 ≠ 事项完成；`roadmap-status` 退出码 0 ≠ 事项全部完成（事项完成以出口验收并撤出活路线图为准）。
- `WATCH_AFTER_SEQUENCE_AHEAD` 可自动恢复（读 `status` 的 `sequence` 或用 `--after-sequence 0` 重起 `wait`），不属损坏态。
- 采集方式由“主进程内复用库函数”修正为**子进程执行只读 CLI**（同步 `spawnSync` / 同步文件读会阻塞事件循环，
  使健康与关停端点同时失效）。
- 单实例与授权由“OS 命名管道（零文件）”修正为**用户私有实例记录文件 + 按代活性通道**：
  Windows 命名管道默认 DACL 并非仅当前用户，不能作授权边界；授权一律凭 token，通道只做存活证明。
- 关停语义补为**三档**（优雅 → 代际确证后强杀 → 不可判则报错），并补 `--forget` 作为 PID 复用残留的恢复出口。
- 自杀由“默认不做”修正为**默认开启**：显式关闭在异常路径上不可靠，不应承担日常收尾；
  实现只需 `lastRequestAt`，不需要 `clientId` 集合 / `sendBeacon` / 心跳超时。
- **数据源缺口修正**：`chain-status --json` 不含 notice、不含时间戳与 stat，`roadmap-status` 不序列化
  `unmappedActive` 与标题。因此 v1 删除 notice 事件、未映射链自造提示、标题/空骨架与时间轴，
  并新增显式的 `files`（文件清单）与 `config` 主进程只读源来支撑文件事实事件。
- **事件语义修正**：不再由“文件出现”写死链状态跃迁；事件分文件事实层与状态跃迁层，状态一律取命令实际输出。
  内容改写观察改用 `(key, area, contentHash)`，`mtime` 不作判据；`file_rewritten` 标为面板侧观察而非协议红项。
- **帧契约修正**：补 `frameId`、cached 去重、首响应只渲染终态、源首成功帧只建基线、
  `intervalMs` 自帧开始计时与 `retryAfterMs` 算法，避免重播与采样间隔退化。
- **范围收缩**：v1 删除活跃/工作中结论（改为附依据的文件事实描述）、自写通用响应式框架、
  自定义视图定义文件、完整因果重放与委派单机间连线解析。
- **事实订正**：`mailbox-watch status` 输出已含 `pending`（不必另调 `pending`），且 pending 有 `firstNotifiedAt`；
  `worktree-sync status` 正常路径 exit 0、抛错时 exit 1，红项应取自输出字段；`worktrees[]` 另有 `remote` /
  `mailboxAbnormal`，`dirty` 为字符串数组；`gate-lock status` 的 `record` 含 `startedAt` 可算持锁时长。
- 第 3 轮修正（终审前）：`retryAfterMs` 改为 `nextPollAt - now` 并由页面按其休眠（原公式使其成为死值、采样间隔随帧耗时累加）；
  启动期活性由 launcher 预生成 `controlToken` / `channel`、服务**第一步绑定通道**并自写 `serverPid`（单写者）与
  `starting` 清理硬阈值共同保证；实例记录删除统一为 quarantine **CAS**（含服务自身与 `--forget`）；
  显式关停进入 `draining` 即**锁存**（仅 idle 可被新请求取消）；新增 `POST /api/bootstrap` 与端点×凭据矩阵；
  通道握手改**挑战-应答（HMAC）**、通道名压缩至 ≤40 字节；`fileKey` 改为 `<machine>:<kind>/<name>` 并统一
  `_local` / `_global` 兜底；红项区收敛为纯机检结论（本地运行态不判红）；CLI 参数按源矩阵传递；
  `roadmap_item_removed` 不再等同“完成”，`file_rewritten` 仅限信箱活跃 task/report。
