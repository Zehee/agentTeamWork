# 唤醒通道分层 · 设计契约（wake channels：session-wait / push / manual-pending）

> 状态：**定稿 v9**（2027-01-01，历经 9 轮三路独立评审与复审，三位评审 A/B/C 均明确给出「无未闭合项，可进入实现」）。
> 上游证据：`feedback/feedback-v0.5.0-codex-notification-channels-and-client-traits-sgxmb-20270101.md`
> （目录 gitignored）。本机独立核验：线程 `01a2cb88-d06a-7960-8b8c-864dbeaf6afd` 的 rollout 含
> 22 次 `turn_trigger:"queue"` 与 5 次 `composer`，`~/.codex/queue_1.sqlite` 活跃。
>
> 本契约定义**名册 `wake` 配置、布防模式分层、`doctor` 判定、推送触发与持久化、主脑恢复分派、
> AGENTS 生成与测试契约**。信箱 `pending` / `ack` / outbox / 序号 / 换代锁语义一律不改。
>
> **v0.7.0 演进注记**：push 指针文本、成员侧 `pending`/`--brief` 闭环、`formatMailboxEvent` 默认紧凑格式已按 `docs/anti-accumulation-design.md`（§5）升级，现行契约以 `docs/protocol.md` 为准；下文 §3/§4 中 v0.6.0 指针模板与成员闭环顺序保留作历史记录。
>
> **v0.7.1 演进注记**：push 后端由 Codex 专属泛化为驱动白名单注册表（新增受控白名单驱动 `command-argv`，保留 `codex-queue` 向后兼容），并新增主脑只读选层探测 `probe-wake` 与显式绑定/换层 `bind-wake`（flat + 联邦本机机器段、切换互锁、`--restart` 先停后写再启、与 `init` 同源同步 AGENTS）；§1.1 的 `WAKE_KIND_META.backend` 自 v0.7.1 起成为驱动注册表查找事实源，§6「不做 `command-argv` 通用占位符后端」在强约束受控白名单驱动下解除开放。现行契约以 `docs/protocol.md` 与 `docs/wake-backend-generalization-design.md` 为准；下文历史正文保留不动。
>
> **v0.8.0 演进注记**：自 v0.8.0 起按 `docs/coordinator-push-design.md` 放开主脑 `coordinator` `report` 域 push 与 `answers.wake` 初始化提前选信道；`bind-wake`/`probe-wake` 在 v0.8.0 仍仅服务本机 `executor`。上文 v0.7.1 注记与 §6 历史裁剪原文保留备查，现行契约以 `docs/protocol.md` 与 `docs/coordinator-push-design.md` 为准。
>
> **版本沿革**
> - v1（草案）→ v2（第一轮闭合）：确立 `WAKE_KIND_META`、三模式 `doctor` 矩阵、`confirm` 后推送、按文件名与注解
>   `schedulable` 触发、压制表接棒、`WAKE_KIND_META` 驱动 AGENTS/护栏方向。第一轮评审的字段误用、WindowsApps 路径、
>   rollout 深度、`extraArgs` 注入、测试锁遗漏等已闭合。
> - v2 → v3（第二轮闭合）：统一持久化为 `wake/records/<notificationId>.json`（含 `skip` 决定落盘）+ 每身份短 `wx` 推送互斥锁
>   （临界区内写记录、spawn 在锁外）+ `tmp+rename` 原子写。闭合了 `skip` 批次重投误推、handoff 无关归档误推、限流自锁、
>   `wx` 无法覆盖复推、`stateDir` 双重嵌套等问题。
> - **v3 → v4（本稿，第三轮闭合）**：
>   - 消除 `isRetry` 专用 `retryTargets` 分支：改为 `srcEvents = event.isRetry ? event.events : event.freshEvents` 走**同一套**
>     压制/直接/handoff 算法（修复 handoff/mixed 限流后重投丢 B、崩溃窗口误推 `schedulable:false` 追加的问题）；
>     `releasedChains` 收敛为 `task_archived` / `cancel_requested`（去掉异常态 `task_vanished` 防并发双链）。
>   - 完成更新 `completePushAttempt` 纳入短互斥锁（修复锁外 check-then-write 覆盖接管记录）；引入 `attemptId` 匹配门控与
>     手动 `in_progress`（`reason:'attempt_superseded'`）返回（旧尝试被接管绝不谎报 `pushed`/`failed`）；自动路径未提交时不消费压制项。
>   - 手动锁内顺序改为「`stop` → 不 spawn 的 `in_progress`/`already_pushed` → 预检失败（写 `spawnAt:null` 的 `failed`）→ 真实 spawn
>     限流 → 写 `inflight`」；明确 `spawnAt` 非空当且仅当发起过真实 spawn，限流按 `(agent, mode)` 隔离统计。
>   - `skip` 分支在同一互斥锁内先写压制表再写 `skip` 记录（消除先写记录后写压制崩溃丢压制项的窗口），锁忙则不写任何文件。
>   - 修正 `ensureReport` 兼容写法为「保留原字面量对象 + 条件覆盖 `result.next`」（保 `:938` 字面量计数=1）；修正指针脚本路径
>     由 `mailbox-watch.mjs` 计算传入（防取到 `wake.mjs`）；透传 `--config`/`--mailbox-root` 改传解析后绝对路径；
>     修正联邦确定性测试断言；修正 §7 `NODE_OPTIONS` preload 的 argv 守卫/`slice(1)`/`Atomics.wait` 挂起/引号格式。

> - **v4 → v5（本稿，第四轮闭合）**：B 已给「无未闭合项」；A/C 各剩 1 项 P1 已闭合：
>   - 短互斥锁改为「完整 JSON 写临时文件 + `fs.linkSync` 原子硬链发布」（零半写窗口）+ 陈旧接管/释放均走
>     「`renameSync` 到唯一隔离名 → 复核隔离副本 `token` 匹配才删、不符则 `linkSync` 归位」纪律，**绝不直接 `unlink` 根锁**；
>     互斥锁临界区纯同步（`stop` 检查用同步 `existsSync(stopFilePath)`，不在锁内 `await`）。
>   - `decideAutoWake` 事件源改按「上一 pending 是否已有记录（`previousHasRecord`）」选择：上一 pending 无记录
>     （限流/崩溃未落记录）即使插队了 notice 等新 fresh 事件，也用合并后的 `event.events` 重算旧批的 direct/handoff，
>     不静默丢唤醒；上一 pending 已有记录则只看 `freshEvents` 不重复推旧批。
>   - 并补齐 P2：手动锁 `maxWaitMs:150`（测试断言仍兼容 `in_progress|throttled`）、`completePushAttempt` 区分
>     `attempt_superseded` 与 `commit_deferred`、runner 在 `exit` 已观测后不触发 `timeoutMs` kill（防 `exit(0)` 误判 `WAKE_TIMEOUT`）、
>     `computeWakePlan(config)` 导出共用、限流兼容 `lastSpawnAt` 字段防预检覆盖丢限流基准、预检/并发/清理测试参数精确化。

> - **v5 → v6（本稿，第五轮闭合）**：第五轮 C 给「可进入实现」，A/B 各余 1 项 P1（B 的 P1-1 与 A 的 N5-2 同一处）已全部闭合：
>   - 手动锁内重读 `pending` 改为在 `mailbox-snapshot.mjs` 新增并导出**纯同步**只读 `readPendingStateSync(statePath)`（复用同一份 `validateState` 与
>     `ackDirectoryFor`/`stripBom` 及 ack 文件校验规则，`fsSync` 实现、零 `await`；附与现有异步 `filterAcknowledgedPending` 的对拍测试），锁内无 async 函数。
>   - `previousHasRecord` 改为「上一 pending 已妥善处理」语义（新增 `hasHandledRecord(record, now, timeoutMs)`：仅 `ok`/`skip`/新鲜 `inflight` 为 `true`；
>     `failed`/陈旧 `inflight`/记录缺失或损坏为 `false`）——上一批 `failed` 被后续 notice 等新批次取代时仍会以 `event.events` 补推其任务一次，不再静默丢；
>     而 `isRetry` 外层对已落任何记录（含 `failed`）的短路保持不变，杜绝周期重试风暴。
>   - 并落实全部 P2：runner drain 的 `timedOut` 用变量（kill 后 drain 不误报 `WAKE_SPAWN_FAILED`，测试③拆两情形）；锁临时文件 `finally` 清理、
>     `linkSync` 非 `EEXIST` 失败 fail-closed 返回并可见 `reason:'lock_error'`（不回退非原子 `wx`）；锁内隔离副本不可解析保留 orphan 不删；
>     `throttled` 输出带 `reason: 'min_interval'|'lock_busy'|'lock_corrupt'|'lock_error'`；doctor 只读检查卡死/不可解析 `push.lock` 发 `WAKE_LOCK_STALE_OR_CORRUPT`
>     warning 与超龄 `.stale`/`.release` orphan 发 `WAKE_LOCK_ORPHAN` info（不自动删）；`completePushAttempt` 统一 `mergeLastSpawnAt(record, null)`；
>     `saveMergeKeep` 失败仅告警不阻断后写的语义写明；手动遇 `push.lock` 不可解析返回 `throttled(reason:'lock_corrupt')` 并发 stderr `WAKE_LOCK_CORRUPT` 警告。

> - **v6 → v7（本稿，第六轮闭合）**：第六轮 B、C 均已给「无未闭合项，可进入实现」，A 仅剩 1 项 P1（N6-1）已闭合，并落实全部 P2：
>   - 压制表消费铁律统一：**仅「主动 `skip`」或「推送真实 spawn 且提交为 `ok`（`res.committed && res.ok`）」才 `saveReplace` 消费压制项**；
>     其余一切（`failed`、未提交、限流、锁忙、预检失败）一律 `saveMergeKeep` 保守保留——修复 handoff 批次 spawn 失败清掉 B 压制项导致后续补推找不到 B 的问题。
>   - 所有取锁成功的锁体代码统一包 `try { ... } finally { lockRes.release(); }`（抛错也必放锁）；手动锁内 `readPendingStateSync` 抛错
>     走 `failed`（exit 1，`code = err.code ?? 'WATCH_STATE_CORRUPT'`）且锁释放。
>   - `readPendingStateSync` 对拍三处补齐：支持 legacy `version:1`（同异步返回 `pendingNotification:null`）、state 损坏对拍按 `err.code ?? 'WATCH_STATE_CORRUPT'` 比较、
>     ack 非 `ENOENT` 读错误同抛 `WATCH_ACK_CORRUPT`；`parseAckRecord` 由「可」改为「应」抽取共用；§3.2 删除残留的旧 `existsSync` 公式表述。
>   - `completePushAttempt` 提交 `failed` 时顺带在同一锁内清理「当前新 pending 的自动 `skip` 记录」（若存在且 `pending.id !== 本次 id`），
>     覆盖「P1 新鲜 `inflight` 时 P2 写了 `skip`、随后 P1 才 `failed`」的边角，让 P2 下一次重投重算补推。
>   - 锁不支持硬链接/创建失败（`lock_error`）落 best-effort 标记文件 `wake/wake-lock-error.json`，`acquirePushMutex` 成功取锁时自动清除；
>     doctor 只读发现该标记发 `WAKE_LOCK_UNSUPPORTED` warning，使纯自动路径的卷硬链接不支持问题对 doctor/主脑可见；doctor 锁告警补全路径与休眠瞬时窗口提示。

> - **v7 → v8（本稿，第七轮闭合）**：第七轮 A、C 已给「可进入实现」，B 余 1 项 P1（异常路径输出/审计兜底）已全部闭合：
>   - `completePushAttempt` 保证**内部不向外抛异常**：锁内主体用 `try/catch/finally` 捕获一切锁内异常 → 返回 `{ committed:false, reason:'commit_error', code }`
>     （与 `lock_timeout` 同属「未确认提交成功」类）；而「清理后继 `skip` 记录」单独套一层 best-effort `try/catch`（`ENOENT` 静默、其它异常仅 stderr
>     `WAKE_SKIP_CLEANUP_FAILED` 告警并继续），绝不影响已经写成功的 `{ committed:true, ok:false }` 提交返回值。
>   - 上层对 `!res.committed` 统一二分：`attempt_superseded` → 被接管（手动 `in_progress(attempt_superseded)` / 自动审计 `superseded`）；
>     `lock_timeout` 与 `commit_error`（手动先重试一次）仍不成功 → 统一走 `in_progress(commit_deferred)`（exit 0）/ 自动 `saveMergeKeep` + 审计 `commit_deferred`，
>     不谎报 `pushed`/`failed`（记录留 `inflight`，陈旧后由 doctor `push-failed` 收敛）。自动对 `commit_error`/`lock_timeout` 审计 `result:'commit_deferred'`。
>   - 手动 `runManualCriticalSection()` 与 `completePushAttempt` 调用处再包外层 `try/catch` 纯防线，手动 CLI 出口 100% 输出契约 JSON（写盘异常归一 `failed` exit 1）。
>     自动 `skip` 分支写 `skip` 记录也包 `try/catch`（失败置 `okSup=false` 走 `failed` 审计 `WAKE_SKIP_RECORD_WRITE_FAILED`）。
>   - 并收齐 P2：§7.3 ④⑤⑧⑨ 测试显式处理 `minIntervalMs`/`ackRetryMs` 窗口并修正 ⑨ `previousHasRecord` 原因措辞；ack 非 `ENOENT` 读错误对拍改用
>     「ack 路径放目录触发 `EISDIR`」（跨平台无需注入）；state 非 ENOENT 读错误原样抛 errno（与 `readDeliveryState` 一致，表注原始 errno）；
>     `wake-lock-error.json` 说明为卷级共享标记 doctor 全局只报一次、§2.3 ⑤ 提示瞬时占用重跑可自愈；`WAKE_LOCK_CORRUPT` stderr 写明带路径；自动 `abort_stop` 审计固定 `result:'skipped'`。

> - **v8 → v9（本稿，第八轮通过后纯防御收紧）**：第八轮 A、B、C 均确认无 P0/P1 问题并给出可进入实现结论；仅落实三家留下的非阻断 P2 防御项
>   （不改变任何核心状态机/触发/布防语义）：
>   - `acquirePushMutex` 定为**绝不向外抛异常**（函数级 `try/catch` 兜底返回 `{ ok:false, reason:'lock_error', code }`）；临时文件「写 `tmp` + 关闭 +
>     `linkSync`」整体纳入同一个外层 `try/finally` 清理（写 `tmp` 阶段抛 `ENOSPC`/`EROFS` 也不留 `.tmp`）；因此手动初始取锁遇到目录不可写只会落入
>     既有契约内的 `throttled(reason:'lock_error')`（exit 0 JSON），不会掉到顶层无 JSON 异常。
>   - 自动 push 锁内写 `inflight`/预检失败 `failed` 记录抛错 → 内部捕获返回第 5 种动作 `{ type:'write_failed', code }` 交锁外走 `saveMergeKeep` + 审计
>     `result:'failed'`（附 `errorCode`），不依赖外层 catch 丢审计行；审计 JSONL schema 显式增加可选 `errorCode` 与 `detail` 字段统一承载各分支诊断码/原因。
>   - `completePushAttempt` 读旧记录明确 `ENOENT` 视为无记录、其它读/解析异常走内层 catch 归 `commit_error`；手动 `failed` 表注与对拍断言措辞对齐原始 fs errno
>     （读/写 state、写记录均可为原始 errno，无 `code` 的解析错误归 `WATCH_STATE_CORRUPT`）。

## 0. 定位与红线

- **分层优先级**：支持原生外部推送的桌面 agent 优先走 push（第一期后端 `codex-queue`）；无外部推送能力的宿主走
  `session-wait`（默认兜底）；`manual-pending`（人工轮询）为显式声明的人工兜底。CU（桌面键鼠）不是常驻布防模式，
  仅是经用户**单独明确授权**后的临时恢复手段。
- **同线程上下文自然积累**：push 模式固定同一 `threadId` 滚动多轮（命中前缀缓存 + 客户端自动压缩），消息只放
  短指针，正文读 git 任务书 md；**交报告即结束回合**，禁止单回合内循环挂 `wait`。
- **后台常驻 worker 保留，会话内 `wait` 不挂**：worker 负责信箱感知、`pending`/`ack` 账本与推送触发。`pending`/`ack`
  依赖 worker `confirm` 落盘的 `state.pendingNotification` 与 `notificationId`（`scripts/lib/mailbox-snapshot.mjs:1288-1309`、
  `scripts/mailbox-watch.mjs:1662`），故 push/manual 仍要求 worker `ensure` 在跑。
- **先落盘，后推送**：`delivery.confirm({ requireAck: true })` 成功落盘后才触发推送，保证 Codex 醒来后第一次
  `pending` 必读到本批 `id`。
- **推送只是叫醒铃（at-least-once 叫醒）**：入队成功（queued）不等于已消费（consumed）。推送异常绝不阻断已完成的
  `confirm` 或改变 worker 换代/退出路径，绝不代 agent `ack`。极端超时/陈旧接管场景允许同一批次多出至多一条重复短指针，
  消费侧 `pending`/`ack` 天然幂等收敛。
- **安全执行**：外部进程一律 `child_process.spawn(binary, argsArray, { shell: false, windowsHide: true, ... })`
  （默认封装为可注入的异步 runner，默认继承 `process.env`），永不拼 shell 字符串、不走 `cmd.exe`、不 spawn `.cmd/.bat/.ps1`。
- **向后兼容**：未声明 `wake` 的旧名册规范化结果与 v0.5.0 完全一致（无 `wake` 键）；默认 `session-wait`（含未声明
  `manual-pending` 的主脑 `report` 身份）的 `doctor` 既有字段取值、`status` 字符串、warning 文案、`summary.ok`/exitCode
  规则及 `init` 生成的 AGENTS 受管段/`nextActions` 文本**保持不变**（`doctor` 与 `status` 的 JSON 仅**增量新增**键）。

## 1. 名册配置契约（`scripts/lib/teamwork-config.mjs`）

### 1.1 单一事实源元数据与辅助函数

在 `teamwork-config.mjs` 导出并供 `doctor.mjs` / `init.mjs` / `wake.mjs` / `mailbox-watch.mjs` 共同引用：

```js
export const WAKE_KIND_META = Object.freeze({
  'session-wait': Object.freeze({ category: 'session-wait', waitExpected: true, backend: null }),
  'codex-queue': Object.freeze({ category: 'push', waitExpected: false, backend: 'codex-queue' }),
  'manual-pending': Object.freeze({ category: 'manual', waitExpected: false, backend: null }),
});
```

同文件导出纯函数 `resolveWakeKind(config, mode, agentId)`（`mode==='task'` 查对应 executor 的 `agent.wake?.kind ?? 'session-wait'`；
`mode==='report'` 仅当 coordinator `agent.wake?.kind === 'manual-pending'` 返回 `'manual-pending'`，否则返回 `'session-wait'`）
与 `resolveWaitExpected(config, mode, agentId)`（返回 `WAKE_KIND_META[resolveWakeKind(...)].waitExpected`）。
`kind` 值一旦发布不改名；未来第二个推送后端新增 `kind` 条目并标 `category: 'push'`，各消费方按 `category`/`waitExpected` 分派。

### 1.2 `wake` 字段与校验

`validateAgent` 白名单（`teamwork-config.mjs:129`）加 `'wake'`；顶层 `:241` 与机器 `:179` 白名单**不改**（无机器级 `wake` 默认模板）。

```jsonc
{
  "id": "codex",
  "role": "executor",
  "worktree": "SGXMB-codex",
  "wake": {
    "kind": "codex-queue",
    "threadId": "01a2cb88-d06a-7960-8b8c-864dbeaf6afd",
    "binaryPath": "",               // 可选；"" 或未给等价于自动解析。建议留空避免入仓带本机用户名路径
    "extraArgs": [],                // 可选；追加到默认 argv 末尾
    "timeoutMs": 15000,             // 可选，默认 15000，整数 [1000, 30000]
    "minIntervalMs": 10000          // 可选，默认 10000，整数 [0, 60000]（仅约束两次真实 spawn 间隔）
  }
}
```

校验与规范化规则（违规抛 `TeamworkConfigError`）：

1. `wake` 必须是 plain object；公共允许键 `['kind', 'threadId', 'binaryPath', 'extraArgs', 'timeoutMs', 'minIntervalMs']`
   （`assertKnownNestedKeys` 另放行 `$comment`）。省略 `kind` 视为 `'session-wait'`。
2. `kind` 必须是 `WAKE_KIND_META` 的键。按 kind 严格键白名单（多带非 `kind` 的上述字段一律报错）：
   - `'codex-queue'`：允许 `kind, threadId, binaryPath, extraArgs, timeoutMs, minIntervalMs`；
   - `'session-wait'` / `'manual-pending'`：**仅允许 `kind`**，规范化 `wake` 对象恰为 `{ kind }`（不填数值默认键）。
   模式切换步骤写进手册：`stop --agent <id>` → 编辑名册（切回 `session-wait` 只留 `kind` 或删 `wake`）→ 重跑 `init` 更新 AGENTS
   → commit 配置与 AGENTS → `ensure`（`session-wait` 按指引挂回 `wait`）。
3. 角色限制：`subagent` 禁止声明任何 `wake`；`codex-queue` 仅允许 `role === 'executor'`；`manual-pending` 与 `session-wait`
   允许 `executor` 与 `coordinator`。
4. `threadId`：`kind === 'codex-queue'` 时必填，匹配 `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`
   （**不限定 v4**：实测 Codex 为 UUIDv7），规范化转小写。**全仓唯一**：`validateTeamworkConfig` 在汇总
   `agents` / `machines[].agents` 后检查所有 `codex-queue` 的规范化 `threadId` 不得重复，重复抛 `TeamworkConfigError`。
5. `binaryPath`：可选。未提供或 `""`（空字符串）均视为自动解析，规范化对象**不含** `binaryPath` 键、不报错。
   非空值：与宿主平台无关的绝对路径语法——以 `/`、盘符 `^[A-Za-z]:[\\/]` 或 UNC `\\\\` 开头；拒绝其它相对路径、`\0` 与控制字符（`<0x20`）；
   扩展名（小写后）不得为 `.cmd`/`.bat`/`.ps1`。存在性只在运行/体检时检查。
6. `extraArgs`：可选字符串数组（仅当非空时写入规范化对象），元素为非空字符串且不含 `\0`；任一元素匹配
   `/^(--thread|--message|-t|-m)(=|$)/i` 或等于 `'--'` 一律报错（允许 `--resume`、`--remote <url>` 等，手册注明 `--remote` 禁含 token/凭据）。
7. `timeoutMs` / `minIntervalMs`：仅 `codex-queue` 可配；整数区间校验（默认 `15000` / `10000`），规范化写入对象。
8. **显式拷贝规范化结果**：`validateAgent` 从零构造返回对象（`:139` 起），仅当 `raw.wake !== undefined` 时设置
   `agent.wake`（键序固定 `{ kind, threadId?, binaryPath?, extraArgs?, timeoutMs?, minIntervalMs? }`，省略不适用/空值键）；
   `raw.wake === undefined` 时返回对象不含 `wake` 键，旧配置规范化结果与 v0.5.0 深相等。

### 1.3 `threadId` 跨机与换会话

- worker 只解析本机机器域身份，不会跨机器代推；运行前与 doctor 的「本机线程存在性预检」（§4.2）兼作跨机误推闸。
- 换会话需改名册 `threadId` 并 commit、重跑 `init`。worker 每次投递换代（`spawnWatcher`）重读配置，新 `threadId` 下次
  换代生效；需立即生效可 `stop` → `ensure`。

## 2. 布防分层与 `doctor` 契约（`scripts/doctor.mjs`）

### 2.1 三种模式的 `armed` / `status` / `warning` 矩阵

`doctor.mjs` 的 `collectWatchers` / `addIdentity`（`:584`、`:664-685`）改为传入完整 `agent` 对象（或 `wakeKind`），
通过 `resolveWakeKind(config, mode, agentId)` 与 `WAKE_KIND_META` 判定模式。通道预检在 **doctor 进程内同步只读调用**
`scripts/lib/wake.mjs`（不经 `cleanSubprocessEnv` 子进程，避免 `ProgramFiles`/`LOCALAPPDATA`/`CODEX_HOME` 被剥；`wake.mjs`
不 import `mailbox-watch.mjs`/`doctor.mjs`，无循环依赖）。doctor 单次运行内对二进制解析结果与线程预检结果各做一次进程内缓存
（缓存键含 `binaryPath, threadId, env.ProgramFiles, env.LOCALAPPDATA, env.CODEX_HOME, homeDir, platform, arch`），并对
`wake/records/` 只做**一次**目录读取与 JSON 解析缓存（供所有 push 身份分组取数，不逐身份重复扫盘解析）。

- `session-wait`：`waitExpected:true`，`status`/`armed`/warning **完全沿用现有** `:619-638` 代码。
- `manual-pending`（`mode==='task'` 的 executor 或 `mode==='report'` 的 coordinator）：
  - `status`：`!workerRunning → 'stopped'`；否则 `'manual-armed'`。**永不输出 `worker-only` / `wait-only`**。
  - `armed = workerRunning`；`!workerRunning` 时发 `WATCH_WORKER_NOT_RUNNING`（沿用 `:633` 现有文案与格式）。
- push（`category === 'push'`，当前即 `codex-queue`）：`waitExpected: false`，**永不输出 `worker-only` / `wait-only`**。
  按以下**顺序**判定 `status` 与 `armed`：
  1. 只读预检：`resolvedBinary`（§4.1）与 `threadPrecheck.found`（§4.2），`wakeReady = Boolean(resolvedBinary) && threadPrecheck.found`。
  2. `!workerRunning`：`status = 'stopped'`、`armed = false`，发 `WATCH_WORKER_NOT_RUNNING`；若 `!wakeReady` 另发 `WAKE_CHANNEL_NOT_READY` warning。
  3. `workerRunning && !wakeReady`：`status = 'wake-blocked'`、`armed = false`，发 `WAKE_CHANNEL_NOT_READY` warning
     （detail 指明 `WAKE_BINARY_NOT_FOUND`（附 `tried` 摘要与 `binaryPath` 指引）或 `WAKE_THREAD_NOT_FOUND`（附 `threadId` 前缀与
     `checked` 路径），均做 `~` 主目录脱敏）。
  4. `workerRunning && wakeReady`：只读检查当前 `status` JSON 的 `pending` 与对应记录（§3.3）：
     若 `pending?.id` 存在且对应记录满足 `status === 'failed'` **或**（`status === 'inflight'` 且 `now - record.spawnAt > timeoutMs + 15_000`）→
     `status = 'push-failed'`、`armed = false`，发 `WAKE_PUSH_FAILED` warning（陈旧 `inflight` 的 detail 写 `WAKE_CLAIM_STALE_INFLIGHT` 并附 `rc`/`durationMs`）；
     否则 `status = 'push-armed'`、`armed = true`。

正交 warning / info（在 push 与 manual 上叠加；**warning 使 `warnings>0`、`summary.ok:false`、exit 1**（有 error 则 exit 2，
沿用 `:786-791`）；`addIssue('info', ...)` 只进 `auditNotes`，**不走 `addAuditNote`**，不受 `--audit` 升级影响）：

- **残留 `wait`**：push / manual 模式下 `waitObserved === true` → `addIssue('warning', 'WATCH_UNEXPECTED_WAIT', ...)`；
  `armed` 不因此改 false，但 `summary.ok` 变 false 触发主脑介入。
- **`WAKE_UNCONSUMED`（仅 push）**：`wakeReady && workerRunning && pending?.id` 且该批次记录 `status === 'ok'`，且年龄超
  `WAKE_UNCONSUMED_INFO_MS = 600_000`（年龄基准：`Date.parse(pending.firstNotifiedAt)` 有效则取之，否则退回该批次记录 `record.at`，
  两者都无效则不发）→ `addIssue('info', 'WAKE_UNCONSUMED', ...)`，不影响 `armed`/`summary.ok`/exitCode。
- **`WAKE_PENDING_UNACKED`（仅 manual）**：`workerRunning && pending?.id` 且 `Date.parse(pending.firstNotifiedAt)` 有效且
  `now - 该时间 > 600_000`（解析失败不发，不误报）→ `addIssue('info', 'WAKE_PENDING_UNACKED', ...)`，不影响 `armed`/`summary.ok`/exitCode。
- **记录目录不可读**：`wake/records/` 存在但读取抛非 ENOENT 错误（如 `EPERM`）→ 相关 `lastWake*` 字段记 `null` 并发
  `addIssue('info', 'WAKE_LEDGER_UNREADABLE', ...)`（仅 info，不改 `armed`/exitCode）。单条记录 JSON 损坏跳过该条，不发 warning、不阻断 doctor。
- **推送短锁健康检查（仅 push 身份，纯只读，不删不改任何锁文件）**：若 `<watchStateDir>/wake/<mode>-<agent>.push.lock` 存在，
  读文件内容与 `statSync`——若文件不可解析 JSON / 缺合法 `token` 或数值 `at`，或 `now - lockRecord.at > 30_000`（锁龄超 30s 未被接管）→
  发 **`addIssue('warning', 'WAKE_LOCK_STALE_OR_CORRUPT', ...)` warning**（影响 `summary.ok:false` 与 exit 1；detail 含**锁文件绝对路径**（`os.homedir()` 替换为 `~` 脱敏）并注明
  「若刚经历系统休眠唤醒/长卡顿可能为瞬时窗口，请稍后重跑 doctor 复核；确认无在跑推送临界区后再人工核查/删除该锁文件」）；
  若 `<watchStateDir>/wake/wake-lock-error.json` 标记文件存在（锁硬链接创建失败记录，见 §3.3——**这是 `watchStateDir/wake` 目录级共享标记（卷级问题），doctor 每次运行只做一次全局检查发一条 issue**）→
  发 **`addIssue('warning', 'WAKE_LOCK_UNSUPPORTED', ...)` warning**（detail 用共享标记路径（`~` 脱敏）+ 标记内最近一次的 `code`/`message`/`agent`/`mode`，内容对所有身份一致故不会重复造多条，提示 `stateDir` 须位于支持硬链接的本地卷）；同时 `wake/` 目录下若存在名称含 `.stale.` 或 `.release.` 且 `mtime` 距今超过 30s 的
  隔离副本文件 → 发 **`addIssue('info', 'WAKE_LOCK_ORPHAN', ...)`**（仅 info 供排障，detail 含脱敏路径，不自动回收 orphan；doctor 读锁时遇锁文件恰被释放的 ENOENT 按不存在跳过）。

**采集失败分支保留**：`mailbox-watch.mjs status` 失败时沿用 `:591-605` 的 `status:'blocked', blocked:true, armed:false` 与
`addIssue('error', result.code, ...)`（exit 2）；该分支对象同样补 `waitExpected` 与 `wake`（按上述规则计算或字段集 `null`）。
**doctor 严格只读**：绝不 `mkdir`、不创建 `wake/` 目录、不改写记录/压制文件。

### 2.2 输出 schema 与文本

- 正常与错误分支身份对象统一新增 `waitExpected: boolean` 与 `wake`：
  - `kind === 'session-wait'`（含未声明或显式 `session-wait`）：`wake` 为 `null`（`waitExpected:true`）。
  - `kind === 'manual-pending'`：`{ kind:'manual-pending', waitExpected:false, threadIdPrefix:null, binaryReady:null, threadReady:null, binaryResolved:null, lastWakeAt:null, lastWakeRc:null, lastWakeStatus:null }`。
  - `kind === 'codex-queue'`：
    `{ kind, waitExpected:false, threadIdPrefix: threadId.slice(0,8), binaryReady, threadReady, binaryResolved, lastWakeAt, lastWakeRc, lastWakeStatus }`
    - `binaryResolved` 为 `os.homedir()` 替换为 `~` 的路径（未解析到为 `null`）；`binaryReady`/`threadReady` 为布尔值；
    - `lastWake*` 从缓存的 records 中筛 `record.agent === agentId && record.mode === mode`（损坏/非对象跳过）后取 `at` 最大的一条：
      `lastWakeAt = record.at ?? null`、`lastWakeRc = record.rc ?? null`、`lastWakeStatus = record.status`（值域
      `'ok'|'failed'|'inflight'|'skip'|null`；无记录时三者全 `null`）。
- 文本输出 `doctor.mjs:894-896`：旧 `worker-only` 的 `（未完全布防）` 不变；新增 `wake-blocked → （推送通道未就绪）`、
  `push-failed → （最近推送失败）` 后缀，并打印 `waitExpected=`。
- `mailbox-watch.mjs status` JSON（`:1709-1737`）增量加 `wake: { kind: resolveWakeKind(config, mode, agent), waitExpected }`
  （所有身份返回该对象）；`pending` 输出结构不变。`docs/protocol.md` 与 `docs/cockpit-design.md` 登记增量字段
  （cockpit 现有投影 `:701-710` 不受影响，UI 展示 wake 列为非首期）。

### 2.3 主脑自动拉起 / 恢复闭环

主脑既有规则以 `doctor` 的 `armed:true` 跳过布防良好的成员；三种模式的 `armed:true` 均代表该模式闭环成立。

| 模式 | 主脑介入触发条件 | 按状态的恢复动作（按序执行） | 禁止动作 |
| --- | --- | --- | --- |
| `session-wait` | `armed === false` | 完全沿用现有恢复流程 | 不变 |
| push | ① `status === 'stopped'`；② `'wake-blocked'`；③ `'push-failed'`；④ `'blocked'`（采集失败）；⑤ `WATCH_UNEXPECTED_WAIT` warning、`WAKE_LOCK_STALE_OR_CORRUPT` warning 或 `WAKE_LOCK_UNSUPPORTED` warning；⑥ 手动巡检见 `WAKE_UNCONSUMED` info（可选补推，此时 `armed:true`） | ① 无 blocker 时 `ensure`；② 修 `binaryPath` 或核对 `threadId`/在桌面打开该会话（**报恢复卡给用户**，不盲目 `ensure`/`wake`）；③ 执行 `wake --agent <id>` 补推：判成功只认 `status==='pushed'`；收到 `already_pushed` 视为已有在队推送；收到 `in_progress`（含 `attempt_superseded` 或 `commit_deferred`）或 `throttled` 按返回 `retryAfterMs` 间隔重查/重调（若 `throttled.reason` 为 `'lock_corrupt'`/`'lock_error'` 则不盲目轮询、直接转恢复卡核处锁文件或所在卷硬链接支持情况），最多轮询 5 次仍不收敛报恢复卡；④ 先跑 `status`/`pending` 诊断（配置/身份/锁/状态损坏则停恢复保留现场上报），仅 worker 异常停时 `ensure`；⑤ `WATCH_UNEXPECTED_WAIT` 引导**成员结束其会话内残留 `wait` 任务**（不代杀不明 pid、不直接 `stop` 正常 worker）并复核 `waitObserved=false`；若是 `WAKE_LOCK_STALE_OR_CORRUPT` 先稍后重跑 doctor 复核（排除休眠瞬时窗口），仍报则确认无在跑推送临界区后人工处理该锁文件并重跑 doctor；若是 `WAKE_LOCK_UNSUPPORTED` 先重跑一次 doctor：告警消失说明是 NTFS 杀软/索引瞬时 `EPERM` 已被后续成功取锁自愈；仍报再报恢复卡建议把 `config.stateDir` 迁到支持硬链接的本地卷（或修目录权限）后重跑；⑥ 执行 `wake` 补推并观察 `WAKE_UNCONSUMED` 是否消除 | 不得提醒或代挂 `wait`；不得默认用 CU 往输入框敲字（CU 仅在用户单独授权后作人工兜底，提醒内容只能是「跑 `pending` 读任务书干活」，不能提 `wait`） |
| manual | `armed === false` 或 `'blocked'` 或 `WATCH_UNEXPECTED_WAIT` 或 `WAKE_PENDING_UNACKED` info | worker 停 → `ensure`；`blocked` → 诊断；残留 `wait` → 引导成员结束 `wait`；`pending` 积压 info → 提醒人工成员 `pending → ack` 或请用户介入 | 不得催挂 `wait` |

## 3. 推送触发、时序、持久化与并发

### 3.1 精确挂点与 worker 主循环顺序（`scripts/mailbox-watch.mjs`）

worker 循环 `:2033-2040` 在 push（`mode==='task'` 且 `WAKE_KIND_META[kind].category === 'push'`）模式下改为：

```text
await writeOutput(output)
await delivery.confirm({ requireAck: true })   // 先提交 pendingNotification/outbox/notifiedSnapshot；失败走原异常路径，不推
try {
  await runWakeHook({
    config, agent, mode: 'task', event: delivery.event, mainRoot,
    watchStateDir: stateDir, workRoot, ackRetryMs,
    stopFilePath: stopPathFor(stateDir, mode, agent), // 传入 stop 文件绝对路径，锁内用同步 existsSync 检查（不在锁内 await）
    stateFilePath: statePathFor(stateDir, mode, agent), // 传入 state JSON 绝对路径（内部 statePathFor 单一来源，wake.mjs 不另拼）
    watchScriptAbsPosix,            // mailbox-watch.mjs 自身 fileURLToPath(import.meta.url) 转 posix（绝不用 wake.mjs 的 import.meta.url）
    passthrough: { configAbs, mailboxRootOverrideAbs }, // 见 §4.3，绝对 posix 路径或 null
    runner: defaultRunner,
  })
} catch { /* runWakeHook 内部已全 catch，此处双保险 */ }
rearmAfterRelease = autoRearm && !(await stopRequested(stateDir, mode, agent))
return 0                                       // finally 原有 stop 复查 + 继任者拉起不变
```

非 push 模式保持原循环代码不动（不调用 `runWakeHook`，零新增文件 IO）。
- `runWakeHook` 在互斥锁内写 `inflight` 前用同步 `fsSync.existsSync(stopFilePath)` 复查停止标记（`stopFilePath` 由 `mailbox-watch.mjs` 的 `stopPathFor` 生成传入，路径规则单一来源），为真则不推。
- 锁与时序：推送短互斥锁只在毫秒级文件读写临界区持有；worker 同身份 watcher 锁在 `runner` 执行期间仍持有，故 watcher 锁与
  换代最多延长约 `timeoutMs + 1s`（默认 15s，上限 30s，含 runner 收尾宽限）。`stop` 写 stop 文件立即返回；已在途 `runner` 在
  `timeoutMs` 被杀后收尾返回，随后 `finally` 复查 stop 不拉继任者 → stop 之后不再有新推送。

### 3.2 自动触发纯函数 `decideAutoWake`（`scripts/lib/wake.mjs` 导出，无文件 IO）

签名：
```js
decideAutoWake({ event, suppressionEntries, now = Date.now(), previousHasRecord = true })
// → { decision: 'push'|'skip', reason: 'direct'|'handoff'|'mixed'|'no_actionable_event',
//     targetFiles: string[], nextSuppressionEntries }
```
（调用方 `runWakeHook` 负责 `isRetry && 当前 notificationId 记录已存在` 的外层短路、`stopFilePath` 检查、限流与计算
`previousHasRecord` 由 `runWakeHook` 读 `records/<event.previousPending>.json` 后用第 0 步的 `hasHandledRecord(record, now, timeoutMs)` 计算后传入（**不是 `existsSync`**）；
`event.previousPending` 由 `createDelivery` 在 `mailbox-snapshot.mjs:1217` 提供（上一未 ack pending 的 id 或 `null`）。
`decideAutoWake` 对 fresh 与 `isRetry` 共用同一套算法，仅事件源 `srcEvents` 按 `previousHasRecord` 选择。）

已核实的字段事实：
- `event.actionableTasks`（`string[]`）是**完整文件名**（如 `task-beta-kimi@codex.md`），含链状态 `待实施`/`返工中` 的非 cancel 链
  （**排队的 `task_appended` 也在内**，`mailbox-snapshot.mjs:871-881`）。
- `event.freshEvents` 是未注解原始差分事件（`isRetry:true` 时为空数组）；`event.events` 是每次扫描经 `taskSchedulingSummary`
  **重新注解**后的合并列表（含旧 pending 未 ack 事件，`schedulable`/`blockingChains` 反映本次扫描状态，`mailbox-snapshot.mjs:883-904`）。
  `mergeEvents`（`:1127-1140`）按 `kind:chain` 去重且 fresh 覆盖旧 pending 事件，故同一 `chain` 在 `event.events` 中至多一条；
  `annotatedFor(e)` = `event.events.find(x => x.chain === e.chain && x.action === e.action) ?? e`（fresh 时取注解副本，retry 时 `srcEvents` 即注解项本身）。
- `event.currentAssignments` 元素为 `{ chain, version, baseline, state, file }`；非 cancel 活跃分配
  `activeAssignments = (event.currentAssignments ?? []).filter(a => a.state !== 'cancel_requested')`。
- `actionableNames = new Set(event.actionableTasks ?? [])`；`actionableChains` = `new Set(activeAssignments.filter(a => actionableNames.has(path.basename(a.file))).map(a => a.chain))`。

**统一算法（顺序严格固定）**：

0. **事件源选择**（防「上一批未成功推送 + 插队 fresh 事件」丢唤醒，也防已推/已决旧批重复推）：
   `previousHasRecord` 入参的含义是「上一 pending **已被妥善处理**」，由 `runWakeHook` 用纯同步助手
   `hasHandledRecord(record, now, timeoutMs)` 计算（`previousPending` 为空时直接传 `false`，不用存在性 `existsSync` 笼统判定）：
   - `hasHandledRecord(record, now, timeoutMs)`：仅当 `record` 为可解析对象且满足下列之一才返回 `true`：
     ① `record.status === 'ok'`（已成功入队）；② `record.status === 'skip'`（已主动决定不推）；
     ③ `record.status === 'inflight'` 且 `Number.isFinite(record.spawnAt)` 且 `now - record.spawnAt <= timeoutMs + 15_000`（正在新鲜在途推送中，不重复推）。
     **`record.status === 'failed'`、陈旧 `inflight`、记录缺失或 JSON 损坏一律返回 `false`**（未成功送达）。
   - 据此选源：`event.previousPending && previousHasRecord === true` → `srcEvents = event.freshEvents ?? []`（只看本次新增事件）；
     否则（无上一 pending；`isRetry` 走到这里；上一 pending 无记录、`failed`、陈旧 `inflight`）→ `srcEvents = event.events ?? []`（合并事件集重算旧批 direct/handoff 补推）。
   `WORK_ACTIONS = ['new_task', 'task_appended', 'task_rework', 'task_updated', 'task_reopened']`。
   双层防风暴保证：① **同一 pending 的周期 `isRetry` 重投**在外层只要 `records/<当前 id>.json` 存在任何记录（含 `failed`/`skip`）就短路不再推，
   绝不按 60s 周期重试 `failed`；② 跨批次补推只发生在**新的 fresh 事件形成新批次**（`isRetry:false`）且 `previousHasRecord === false` 时（受 `minIntervalMs`
   约束），成功推送落 `ok` 或主动 `skip` 后下一批 `previousHasRecord` 即变 `true` 不再重算；若补推又 `failed`，只在再有新 fresh 事件到达时才再试一次（无新活动即停）。
1. 基础压制表 `nextSup = new Map()`：`suppressionEntries` 中只保留同时满足
   「`activeAssignments.some(a => a.chain === entry.chain)`」与「`actionableChains.has(entry.chain)`」的项
   （存 `{ chain: entry.chain, blockingChains: Array.isArray(entry.blockingChains) ? entry.blockingChains : [], suppressedAt: entry.suppressedAt ?? now }`，按 `chain` 入 Map；不存易过期的 `name`）。
2. 遍历 `srcEvents` 中 `e.action ∈ WORK_ACTIONS` 的 `e`：
   - `assign = activeAssignments.find(a => a.chain === e.chain)`；无则跳过。
   - 若 `e.action === 'task_appended'` 且 `annotatedFor(e)?.schedulable === false`：
     `nextSup.set(e.chain, { chain: e.chain, blockingChains: annotatedFor(e)?.blockingChains ?? [], suppressedAt: now })`（记/更新压制），**不进** `readyMap`。
   - 否则（候选直接开工）：查 `nextSup.get(e.chain)`——若存在且 `entry.blockingChains.some(bc => bc !== e.chain && actionableChains.has(bc))`
     （仍被其它 `needsWork` 链阻塞）→ 保留压制项、不进 `readyMap`；否则若 `actionableNames.has(e.name)` 或 `e.action === 'task_updated'`：
     `readyMap.set(e.chain, assign.file)`，`nextSup.delete(e.chain)`。
   （`readyMap` 初始化为空 Map。）
3. **接棒解阻计算**（与 direct 并行算完再合并）：
   `releasedChains = srcEvents.filter(e => e.action === 'task_archived' || e.action === 'cancel_requested').map(e => e.chain)`。
   （**不含 `task_vanished`**：未归档突然删文件属异常，A 可能仍在执行，不自动释放队列，交由链异常/doctor 与主脑核查。）
   `handoffMap = new Map()`。遍历 `nextSup` 当前所有 `entry`（用 `[...nextSup.values()]` 快照迭代）：
   - **硬前提**：`entry.blockingChains.some(bc => releasedChains.includes(bc))`（本次确有该任务被压制的 blocker 离场；notice/无关归档/新追加不满足）；
   - `remainingBlockers = entry.blockingChains.filter(bc => bc !== entry.chain && !releasedChains.includes(bc) && actionableChains.has(bc))`；
   - 若 `remainingBlockers.length === 0` 且 `actionableChains.has(entry.chain)`：
     `handoffMap.set(entry.chain, activeAssignments.find(a => a.chain === entry.chain).file)`，`nextSup.delete(entry.chain)`。
4. `pushChains = [...new Set([...readyMap.keys(), ...handoffMap.keys()])].sort((a,b)=>a.localeCompare(b))`；
   `targetFiles` 为按此顺序取对应 Map `file` 的数组。
   - `pushChains.length > 0`：`reason = readyMap.size && handoffMap.size ? 'mixed' : (readyMap.size ? 'direct' : 'handoff')`，
     返回 `{ decision:'push', reason, targetFiles, nextSuppressionEntries: [...nextSup.values()] }`。
   - 否则返回 `{ decision:'skip', reason:'no_actionable_event', targetFiles: [], nextSuppressionEntries: [...nextSup.values()] }`。

**关键闭环性质（对应测试锁定）**：
- B 被压制 → 当轮 `skip` 写 `status:'skip'` 记录 + 落压制表 → 60s 重投 `isRetry` 外层短路 → **0 推送**。
- A 交报告未归档（`待复审`）：归档无关 D 或 notice 批次与 B 的 `blockingChains` 无交集 → **0 推送**；A 归档/撤回后 handoff 推 B 一次。
- handoff 或 mixed 批次被 `minIntervalMs` 限流：不写本批记录、`saveMergeKeep` 保留旧压制项（含 B）→ 下次 `isRetry` 时记录不存在，
  以 `srcEvents = event.events`（仍含 `task_archived(A)` 等原 pending 事件）走同一算法重算出 handoff B → **推 1 次并正常消费压制项**。
- `confirm` 后、写 `skip` 记录前崩溃（含被压制的 `task_appended` B）：重投无记录，统一算法在 `srcEvents` 中重算注解 `schedulable:false`
  把 B 重新放入 `nextSup`（而非 `readyMap`）→ 返回 `skip` 并落盘压制表与 `skip` 记录 → **不会提前推 B**。
- `throttled` 未 spawn 的真实 push 尝试（direct/handoff/mixed）因无记录，在后续 `isRetry` 也会经同一算法重算再试，直至成功或失败落记录。
- **限流/无记录后插队 fresh 事件（不丢唤醒）**：P1（direct C 或 handoff B）因限流未推且无记录，随后主脑发一条 `notice` 形成新批次 P2
  （`isRetry:false`、`previousPending = P1.id`、P1 无记录 → `previousHasRecord:false`）→ `srcEvents` 取合并后的 `event.events`（含 P1 的事件），
  同一算法仍算出 C 的 direct 或 B 的 handoff 并推送落 P2 记录；而若 P1 已有 `ok` 记录（`previousHasRecord:true`）→ `srcEvents` 只取 `freshEvents`（`notice`）→ `skip` 不重复推 P1。

### 3.3 持久化、短互斥锁、限流与自动/手动编排

统一基准 `watchStateDir` = `mailbox-watch.mjs:1573` 的代码变量 `stateDir`（默认 `<主仓>/<config.stateDir>/mailbox-watch`，gitignored）。
所有本特性文件直接在 `watchStateDir` 下（不重复拼 `mailbox-watch`）：

- 记录：`<watchStateDir>/wake/records/<notificationId>.json`（`notificationId` 匹配 `^nf-[a-f0-9]{20}$` 无路径穿越）。
- 压制表：`<watchStateDir>/wake/<mode>-<agent>.suppression.json`（**仅自动路径读/写**；手动 `wake` 绝不读写）。
- 短互斥锁：`<watchStateDir>/wake/<mode>-<agent>.push.lock`（`fs.linkSync` 原子发布，见下）。
- 审计：`<watchStateDir>/wake/wake-audit.jsonl`（滚动备份 `wake-audit.1.jsonl`）。

**记录 schema 与 `spawnAt` 不变量**：
```json
{
  "v": 1, "notificationId": "nf-...", "agent": "codex", "mode": "task",
  "status": "skip | inflight | ok | failed",
  "decisionReason": "direct | handoff | mixed | no_actionable_event | manual | manual_force",
  "spawnAt": null, "lastSpawnAt": null, "at": 1767..., "attemptId": "uuid-or-null", "pid": 123,
  "rc": null, "durationMs": null, "binaryResolved": "...", "errorCode": null
}
```
- **`spawnAt` 不变量**：`spawnAt` 非空数值 **当且仅当**本记录本身发起了真实 spawn（`inflight`/`ok`/真实 spawn 后的 `failed`）；
  未发起 spawn 的记录（`skip`、预检失败直接写的 `failed`）`spawnAt: null`。
- **`lastSpawnAt` 传递不变量**：本 agent 最近一次真实 spawn 的时间戳记忆（防预检失败写 `failed` 覆盖 `ok` 记录时丢掉刚发生的 `spawnAt`）。
  统一用纯函数 `mergeLastSpawnAt(prevRecord, newSpawnAt)`：收集 `prevRecord?.lastSpawnAt`、`prevRecord?.spawnAt`、有限数值 `newSpawnAt` 中的全部有限数值，
  返回最大值；三者均无限定数值时返回 `null`。所有写记录处一律通过它计算 `lastSpawnAt`（写新 `inflight` 传 `newSpawnAt = now`，写 `skip`/预检失败 `failed` 传 `newSpawnAt = null`）。
  限流以 `lastSpawnAt` 为准，旧记录被覆盖也不丢限流记忆。
- 记录文件写入一律 `tmp+rename`（写 `<target>.<pid>.<rand>.tmp` 后 `fs.renameSync` 覆盖），绝不用记录文件自身 `wx` 限制复推。

**短互斥锁 `acquirePushMutex(watchStateDir, mode, agent, { maxWaitMs = 0, fsImpl = fsSync, hooks = {} } = {})`**（纯同步实现，**临界区无任何 `await`**）：

设计目标：消除「半写锁被当损坏删掉」与「陈旧接管 ABA 误删他人新锁」，同时保持代码紧凑。采用**完整内容硬链原子发布 + 隔离名 rename 接管/释放**纪律（仓库已有 `fs.link` 原子创建先例见 `writeAcknowledgement`（`mailbox-snapshot.mjs:495-508`），隔离复核思想与 `acquireWatchLock`（`mailbox-watch.mjs:377-470`）一致）：

**整体不抛承诺**：`acquirePushMutex` 整个函数体外层包 `try { ... } catch (err) { best-effort stderr 告警；return { ok:false, reason:'lock_error', code: err?.code ?? 'WATCH_FAILED' }; }`——
任何内部未预期 fs 异常（含写临时文件失败 `ENOSPC`/`EROFS`）都归一为 `{ ok:false, reason:'lock_error' }` 返回，绝不向调用方抛出；`release()` 同样内部 best-effort 不抛。

1. **创建（零半写窗口 + 临时文件必清理）**：先确定同目录临时文件路径 `tmpPath = <lockPath>.tmp.<pid>.<rand>`，把「写完整 JSON `payload`（`{ pid: process.pid, token, at: now }`）到 `tmpPath` → 关闭 fd → `fsImpl.linkSync(tmpPath, lockPath)`」整体放进
   **`try { 写 tmp + closeSync(fd)（fd 若打开须确保 close）+ linkSync } finally { try { fsImpl.unlinkSync(tmpPath) } catch {} }`**：
   - `linkSync` 在 NTFS/POSIX 上是**原子独占创建且内容完整可见**（不存在 0 字节可见窗口，目标已存在抛 `EEXIST`）；`finally` 覆盖**写临时文件、`closeSync`、`linkSync` 全部阶段**——无论成功、`EEXIST` 还是其它错误都不留 `.tmp` 文件（成功时删的只是临时目录项，根锁硬链 inode 仍在）。
   - `linkSync` 抛 **`EEXIST`** → 走第 2 步已有锁分支；抛**非 `EEXIST` 错误**（如 `EPERM`/`ENOTSUP`/`EXDEV`/`ENOSYS`——卷不支持硬链接或权限拦截）→
     **fail-closed 返回 `{ ok:false, reason:'lock_error', code: err.code }`**（所有获取失败统一返回 `{ ok:false, reason }` 对象，调用方只判 `res.ok`），
     同时 best-effort 原子写标记文件 `<watchStateDir>/wake/wake-lock-error.json`（内容 `{ at: now, agent, mode, code: err.code, message: String(err.message) }`，供 doctor 发 `WAKE_LOCK_UNSUPPORTED` warning），
     并 `console.error` 打 `wake_warning=WAKE_LOCK_LINK_FAILED:<code>`（含 `wake/` 绝对路径），**绝不回退非原子 `openSync('wx')`**，不再进入等待空转。手册注明 `stateDir` 须位于支持硬链接的本地卷（NTFS/ext4/APFS）。
     （标记文件是 `wake/` 目录级共享文件，任一 push 身份成功取锁都会清除它——因为任何一次成功取锁都证明该卷硬链接创建已恢复可用。）
   - 创建成功并**读回根锁复核** `token` 仍等于本 `token`（`hooks.afterCreateVerify?.(lockPath, token)` 供测试交错注入）后：best-effort 删除 `wake-lock-error.json` 标记文件（若存在），返回 `{ ok:true, release }`；复核不符返回 `{ ok:false, reason:'lock_lost' }` 保守失败（不删根锁）。
2. **`EEXIST` 分支处理（绝不直接 `unlinkSync` 根锁）**：
   - 读取锁文件 JSON：若**解析失败/非 plain object/缺字符串 `token` 或有限数值 `at`** → 视为损坏锁：**按忙处理返回 `{ ok:false, reason:'lock_corrupt' }`**（不自动删、不接管），
     并 best-effort `console.error` 打 `wake_warning=WAKE_LOCK_CORRUPT:<锁文件绝对路径>`（含完整路径供人工核处，与 doctor 的 `WAKE_LOCK_STALE_OR_CORRUPT` warning 对应）；
   - 若可解析且 `now - lockRecord.at <= 30_000`（未陈旧）→ 返回 `{ ok:false, reason:'lock_busy' }`（供外层按预算等待重试）；
   - 若可解析且 `now - lockRecord.at > 30_000`（陈旧锁候选，记录 `observedToken = lockRecord.token`）→ 走**隔离接管**（单次 `acquirePushMutex` 调用内最多尝试 5 轮）：
     a. `fsImpl.renameSync(lockPath, isolatePath)`（`isolatePath = `${lockPath}.stale.${randomUUID()}``）原子把「当前根锁」移到唯一隔离名：根锁 `ENOENT` 说明已被别人先移走 → 回外层重试创建；遇 **`EPERM`/`EBUSY`**（Windows 杀软/索引器瞬时占用）→ 返回 `{ ok:false, reason:'lock_busy' }`（归入可重试忙，预算内由外层重试一次更稳）；其它 rename 错误返回 `{ ok:false, reason:'lock_error', code }`；
     b. 读并解析 `isolatePath` JSON：**若隔离副本也无法解析/非对象/无字符串 `token`（异常态，绝不当匹配删除）** → **保留 `isolatePath` orphan 不删**并 best-effort `linkSync(isolatePath, lockPath)` 尝试归位（根已占用则保留 orphan）→ 返回 `{ ok:false, reason:'lock_corrupt' }`；
        若正常解析且 `moved.token === observedToken`（证明移走的是刚观察的陈旧锁）→ `fsImpl.rmSync(isolatePath, { force: true })` 删隔离副本 → 回第 1 步重新 `linkSync` 创建；
     c. 若正常解析但 `moved.token !== observedToken`（移走的是别人新写入的锁）→ **原子不覆盖归位**：`fsImpl.linkSync(isolatePath, lockPath)`：
        **仅当归位成功（未抛错）后才 `fsImpl.rmSync(isolatePath, { force: true })` 删隔离副本；若 `linkSync` 抛错（如 `EEXIST`）保留 `isolatePath` orphan 不删** → 随后无论归位成败，本次获取返回 `{ ok:false, reason:'lock_busy' }`（外层在预算内可再重试整轮）。
3. **释放（同样隔离 + token 校验，绝不直接 unlink 根锁）**：
   - `release()`（`try/catch` best-effort 不抛）：`fsImpl.renameSync(lockPath, `${lockPath}.release.${token}`)`（ENOENT 无可释放直接返回；其它错误直接返回保留现场）→ 读隔离副本：
     - 可解析且 `moved.token === token`（确为本锁）→ `fsImpl.rmSync(isolatePath, { force: true })`；
     - 其它情况（token 不符或隔离副本不可解析）→ 调 `fsImpl.linkSync(isolatePath, lockPath)` 尝试归位：**仅当归位成功后才删隔离副本；失败则保留 orphan 不删**。全程绝不直接删根锁或不可证明归属的隔离副本。
4. **等待预算与纯同步约束**：
   - 锁内所有操作必须同步 fs（包括手动锁内重读 `pending` 使用下文定义的 `readPendingStateSync`，`stop` 用 `fsSync.existsSync(stopFilePath)`）；锁临界区不含网络、不含子进程 spawn、**不含任何 `await` 或 Promise**。
   - 仅当单次结果为 `{ ok:false, reason: 'lock_busy' }` 且已过时间 `< maxWaitMs` 时才继续重试（`lock_corrupt`/`lock_error`/`lock_lost` **立即返回不重试**，把原因原样带给调用方）；
     重试间隔用 `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(15, 剩余预算ms))` 短等后再试：
     - 自动路径传 `maxWaitMs: 0`（单次尝试立即返回，忙则跳过本次）；
     - 手动 `wake` 初始取锁传 **`maxWaitMs: 150`**（避开赢家毫秒级临界区；仍 `lock_busy` 或遇 `lock_corrupt`/`lock_error` 则按下方规则返回 `throttled` 带对应 `reason`）；
     - `completePushAttempt` 传 `maxWaitMs: 500`（遇 `lock_corrupt`/`lock_error` 立即返回 `{ committed:false, reason:'lock_timeout' }` 等价结果——统一记为 `{ committed:false, reason:'lock_timeout' }` 让上层走 `commit_deferred` 兜底，诊断信息已在 stderr/锁文件 doctor 检查中体现）。

**限流 `lastSpawnAt`（按 `(agent, mode)` 隔离，基于真实 spawn）**：
- 在临界区内、**写本次 `inflight` 之前**计算：遍历 `records/` 下 `.json` 文件（不预筛 mtime），对每条取 `t` 并归入「本身份候选」或「全局保守候选」：
  - 文件内容为可解析的 plain object **且**同时含字符串 `agent` 与字符串 `mode`（可归因身份）：
    仅当 `record.agent === agent && record.mode === mode` 时，取 `Number.isFinite(record.lastSpawnAt) ? record.lastSpawnAt : (Number.isFinite(record.spawnAt) ? record.spawnAt : null)`，非 null 加入候选（无历史 spawn 的 `skip`/预检失败 `failed` 其 `lastSpawnAt` 为 null 自然不计入；若极端复用旧 id 使 `skip` 记录带了历史 `lastSpawnAt` 则保守计入，方向安全）；
  - **其余一切情况**（JSON 解析失败、`null`/数组/非 plain object、缺 `agent` 或 `mode` 字段的可解析 JSON）：一律按不可归属损坏文件处理，用 `statSync(file).mtimeMs` 加入**全局保守候选**（对任何身份都计入限流）；
  - 目录不存在（ENOENT）→ 无候选 `lastSpawnAt = 0`；目录存在但 `readdirSync` 抛非 ENOENT 错误（如 `EPERM`）→ 视为不可写（自动按 `throttled` 审计 `WAKE_LEDGER_UNREADABLE` 返回；手动返回 `failed` exit 1 `code:'WAKE_LEDGER_UNREADABLE'`）。
- `lastSpawnAt` = `max(本身份候选..., 全局保守候选..., 0)`；`now - lastSpawnAt < minIntervalMs` → `throttled`（`retryAfterMs = minIntervalMs - (now - lastSpawnAt)`）。

**压制表写入铁律与两种形式**（`tmp+rename` 写文件，**返回布尔值 `true/false` 表示写盘成功/失败**）：
**消费压制项只发生在「主动决定不推（`skip` 成功落盘）」或「真实 spawn 且结果提交为 `ok`（`res.committed && res.ok`）」**；其余任何失败/未送达路径一律 `saveMergeKeep` 保守保留。
- `saveReplace(nextList)`：覆盖写 `nextList`，成功返回 `true`、失败返回 `false`（仅用于上述 `skip` 与 `ok` 两处）。
- `saveMergeKeep(oldList, nextList)`：保留 `oldList` 全部项（按 `chain`），仅补入 `oldList` 没有的 `chain`（用于未推送/未提交的限流、锁忙、预检失败或未完成提交路径），返回布尔成功标志。写失败额外 `console.error('wake_warning=WAKE_SUPPRESSION_WRITE_FAILED:...')`（best-effort 不抛）。**失败处理不对称是有意的**：`saveMergeKeep` 调用处失败仅告警并继续后续审计/返回，不阻断记录或流程（尤其已完成真实 spawn 的路径不能因为补写旧压制表失败而把结果改判失败）；只有 `skip` 分支用 `saveReplace` 的返回值门控是否写 `skip` 记录（门控原因见 §3.3 第 5 步）。

**共享完成函数 `completePushAttempt`（自动与手动 spawn 后唯一更新入口，保证绝不向外抛异常）**：
输入 `{ watchStateDir, mode, agent, notificationId, attemptId, binaryResolved, stateFilePath, outcome: { rc, timedOut, spawnError, durationMs }, fsImpl = fsSync, now = Date.now() }`（`stateFilePath` 由 `mailbox-watch.mjs` 用 `statePathFor` 算好传入）：
1. 整个函数体（含 `acquirePushMutex` 调用本身）包在 `try { ... } catch (err) { return { committed:false, reason:'commit_error', code: err?.code ?? 'WATCH_FAILED', message: String(err?.message ?? err) }; }` 内。
   `acquirePushMutex(..., { maxWaitMs: 500 })` 若 `!lockRes.ok` → 返回 `{ committed: false, reason: 'lock_timeout' }`（不改记录）。
2. 拿到锁后临界区用 `try { ... } catch (err) { return { committed:false, reason:'commit_error', code: err?.code ?? 'WATCH_FAILED', message: String(err?.message ?? err) }; } finally { lockRes.release(); }`（锁内全同步）：
   - 锁内读旧记录：`ENOENT` 视为 `record = null`（无记录 → `record?.attemptId !== attemptId` 成立，按被接管返回）；其它读错误/JSON 解析异常由本段内层 `catch` 捕获归一为 `commit_error`（**不把损坏记录当接管、不覆盖原文件**）。
     记录存在且 `record?.attemptId === attemptId` 才往下走，否则 `record` 非空时返回 `{ committed: false, reason: 'attempt_superseded', currentStatus: record?.status ?? null }`（不覆盖记录）。
   - 匹配则计算 `ok = (outcome.rc === 0 && !outcome.timedOut && !outcome.spawnError)`，`errorCode = outcome.timedOut ? 'WAKE_TIMEOUT' : (!ok ? 'WAKE_SPAWN_FAILED' : null)`，
     用 `tmp+rename` 写 `{ ...record, status: ok ? 'ok' : 'failed', lastSpawnAt: mergeLastSpawnAt(record, null), rc: outcome.rc ?? null, durationMs: outcome.durationMs, at: now, binaryResolved, errorCode }`
     （**记录写盘若抛错 → 被本段 catch 捕获返回 `commit_error`，记录保持原 `inflight` 状态，绝不谎报已提交**）。
   - **写记录成功之后，仅 `!ok` 时再做「清理后继批次遗留的自动 `skip` 记录」——单独包一层自己的 best-effort `try/catch`**：
     `try { const cur = readPendingStateSync(stateFilePath).pendingNotification; if (cur && cur.id !== notificationId && /^nf-[a-f0-9]{20}$/.test(cur.id)) { 读 records/<cur.id>.json；若可解析且 status==='skip' 则 fsImpl.unlinkSync(该文件) } } catch (err) { if (err?.code !== 'ENOENT') best-effort stderr 打 wake_warning=WAKE_SKIP_CLEANUP_FAILED:<message> }`
     —— 清理失败（含 state 损坏抛 `WATCH_STATE_CORRUPT`、`unlinkSync` 抛错）只告警，**绝不影响已经写成功的记录提交结果**（`ENOENT` 完全静默）。
   - 返回 `{ committed: true, ok, errorCode }`（由 `finally` 放锁后生效）。

**runner 异常映射统一规则**（自动与手动共用）：调用处包 `try/catch` 包住 `await runner(...)`——若注入的 runner throw/reject，捕获转为
`outcome = { rc: null, timedOut: false, spawnError: err?.code || String(err?.message ?? err), durationMs: Date.now() - spawnStartedAt }`（默认 runner 自身只 resolve 不 reject），随后照常走 `completePushAttempt` 落 `failed`（`WAKE_SPAWN_FAILED`），**绝不因 runner throw 让记录卡在 `inflight`**。

**锁内执行统一写法（硬契约）**：所有 `const lockRes = acquirePushMutex(...)` 判 `lockRes.ok` 为真后，锁内代码一律包在
`try { ... } finally { lockRes.release(); }` 内（`return` 直接写在 `try` 里由 `finally` 负责放锁，禁止手工在部分分支放锁漏掉异常分支；`release()` 本身 best-effort 不抛）。

**`runWakeHook` 自动路径完整编排**（参数含 `stopFilePath`、`stateFilePath`；外层 `try/catch` 全包：异常只写审计与 stderr `wake_warning=<code>:<msg>`，不向外抛）：

1. 非 push / `mode!=='task'` → return；同步 `fsSync.existsSync(stopFilePath)` 为真 → return（不写文件）。
2. 读压制表得 `oldSuppression`（ENOENT → `[]`；JSON 损坏 → `[]` 并审计提示 `suppression_corrupt`）。
3. 计算 `currentHasRecord = existsSync(records/<event.notificationId>.json)`；`previousHasRecord`：
   - `event.previousPending` 为空 → `false`；
   - 非空则读 `records/<event.previousPending>.json`（`readFileSync`+`JSON.parse` try/catch；若记录可解析且带 `agent`/`mode` 但与当前身份不符视为 `false`），
     用 `hasHandledRecord(record, now, timeoutMs)` 计算；
   - 若 `event.isRetry && currentHasRecord` → **立即短路 return**（`isRetry` 时 `previousPending === notificationId`）；
   - 若 `!event.isRetry && !event.freshEvents?.length` → 防御性 return。
4. 调 `decideAutoWake({ event, suppressionEntries: oldSuppression, now, previousHasRecord })` 得 `d`。
5. 若 `d.decision === 'skip'`（`skip` 分支在锁内原子完成「先写压制表、后写 skip 记录」）：
   - `lockRes = acquirePushMutex(..., { maxWaitMs: 0 })`；若 `!lockRes.ok` 则不写任何文件，写审计 `result:'throttled'`（附锁 `reason` 字段）并 return。
   - 取到锁后在内部同步函数里执行：
     `try { let okSup = saveReplace(d.nextSuppressionEntries); if (okSup) { try { 写 skip 记录(status:'skip', spawnAt:null, lastSpawnAt: mergeLastSpawnAt(当前 id 旧记录, null), decisionReason:d.reason); } catch (err) { okSup = false; 记录 errorCode='WAKE_SKIP_RECORD_WRITE_FAILED'; best-effort stderr 告警 } } return { okSup, errorCode: okSup ? null : (errorCode ?? 'WAKE_SUPPRESSION_WRITE_FAILED') }; } finally { lockRes.release(); }`
     （`saveReplace` 自身也 `try/catch` 写盘异常返回 `false` 并打 `WAKE_SUPPRESSION_WRITE_FAILED`；`finally` 保证任何情况放锁）。
   - 锁外按返回写审计（`okSup` → `result:'skip'`；否则 `result:'failed'` 并带上面 `errorCode`）并 return。`skip` 分支不查限流、不做预检（即使写 `skip` 记录失败导致 `saveReplace` 已更新压制表，下次无记录重投也会重算出同一 `skip`，幂等安全）。
6. 若 `d.decision === 'push'`：
   - a. 先在互斥锁外做只读预检 `precheck`（`resolveCodexBinary` + `precheckCodexThread`）；`lockRes = acquirePushMutex(..., { maxWaitMs:0 })`。
     若 `!lockRes.ok` → best-effort `saveMergeKeep(oldSuppression, d.nextSuppressionEntries)`（写失败仅 stderr 告警）+ 审计 `result:'throttled'`（附锁 `reason`）并 return。
   - b. 取到锁后在内部同步函数里 `try { ... return 动作对象 ... } catch (err) { return { type:'write_failed', code: err?.code ?? 'WATCH_FAILED' }; } finally { lockRes.release(); }` 执行（锁内全同步 fs）：
     按顺序尝试返回以下动作对象（第 3、4 步若写记录抛 IO 异常会被 `catch` 捕获改返回第 5 种 `write_failed`）：
     1) `existsSync(stopFilePath)` 为真 → 不改文件，返回 `{ type: 'abort_stop' }`；
     2) 限流命中或记录目录不可写（EPERM 等非 ENOENT）→ 不写记录，返回 `{ type: 'throttled', unreadableLedger: <是否目录不可写> }`；
     3) 预检未通过（`!precheck.binaryOk || !precheck.threadOk`）→ 写 `status:'failed', spawnAt:null, attemptId:null, lastSpawnAt: mergeLastSpawnAt(当前 id 旧记录, null), errorCode: <对应码>` 记录，返回 `{ type: 'precheck_failed' }`；
     4) 预检通过且未限流 → 写 `inflight` 记录（新 `attemptId`、`spawnAt: now`、`lastSpawnAt: mergeLastSpawnAt(当前 id 旧记录, now)`、`at: now`），返回 `{ type: 'spawn', binaryPath: precheck.binaryPath, attemptId }`；
     5) （由 catch 产生）写记录 IO 异常 → 返回 `{ type: 'write_failed', code }`（锁已由 `finally` 释放，记录未确认写成）。
   - c. `try/catch/finally` 已放锁后，在锁外按动作对象 `action` 分支执行：
     - `action.type === 'abort_stop'` → 审计固定写 `result:'skipped'`（`triggerReason` 仍按自动来源规则）后 return；
     - `action.type === 'throttled'` → `saveMergeKeep(oldSuppression, d.nextSuppressionEntries)` → 审计 `result:'throttled'`（`unreadableLedger` 为真时附 `detail:'WAKE_LEDGER_UNREADABLE'`）→ return；
     - `action.type === 'write_failed'` → `saveMergeKeep(oldSuppression, d.nextSuppressionEntries)`（记录未确认写成，不消费压制项）→ 审计 `result:'failed'` 并带 `errorCode: action.code` → return；
     - `action.type === 'precheck_failed'` → `saveMergeKeep(oldSuppression, d.nextSuppressionEntries)`（未推送不消费压制项）→ 审计 `result:'failed'` → return。
       该批次记录已存在，后续周期 `isRetry` 被外层短路不再重试；若后续被新 fresh 批次取代成 `previousPending`，因 `failed` 使 `hasHandledRecord=false` 新批次会自动补推一次；doctor `wake-blocked`/`push-failed` 同时可见；
     - `action.type === 'spawn'` → 锁外 `outcome`（按 runner 异常映射规则 `await runner(action.binaryPath, argv, { timeoutMs })`，其中 `argv` 用 `action` 对应构造好的指针文本与 `precheck.binaryPath`）→ 调 `completePushAttempt`（传入 `stateFilePath`）：
       - **`res.committed && res.ok`** → `saveReplace(d.nextSuppressionEntries)`（**唯一消费压制项的推送路径**，写失败 stderr 告警）→ 审计 `result:'pushed'`；
       - **`res.committed && !res.ok`** → `saveMergeKeep(oldSuppression, d.nextSuppressionEntries)`（**spawn 失败保留 B 的压制项不消费**，供后续插队 fresh 批次重算补推或手动恢复）→ 审计 `result:'failed'`；
       - **`!res.committed`** → `saveMergeKeep(oldSuppression, d.nextSuppressionEntries)`（未提交，保守不消费接棒压制项）→ 审计：`res.reason === 'attempt_superseded'` 记 `result:'superseded'`；其余（`lock_timeout` 或 `commit_error`）统一记 `result:'commit_deferred'`。

**手动 `wake` 路径编排**（绝不读写 `suppression` 文件）：

1. 解析身份（`resolveContext` 后）校验 `mode==='task'` 且 `category==='push'`（否则 `fail('WAKE_NOT_CONFIGURED', ...)` exit 1）。
2. 预先在锁外做只读 `precheck`（纯同步 fs）。
3. 锁外先粗读一次 `pending`（`await readDeliveryState` + `await filterAcknowledgedPending`，锁外允许 async）→ 无则写审计 `result:'nothing_pending'` 并输出 `{ status:'nothing_pending' }` exit 0（快速路径省一次取锁）。
4. `lockRes = acquirePushMutex(..., { maxWaitMs: 150 })`：
   - 若 `!lockRes.ok` → 输出 `{ status:'throttled', reason, retryAfterMs }`（exit 0，审计 `result:'throttled'`）：`reason` 为 `lockRes.reason`（`'lock_lost'` 或空映射为 `'lock_busy'`），`retryAfterMs` 在 `reason === 'lock_busy'` 时取 200、其余取 500；CLI `throttled.reason` 枚举固定为 `'min_interval'|'lock_busy'|'lock_corrupt'|'lock_error'` 四值。
   - 取到锁后在内部同步函数 `runManualCriticalSection()` 里执行 `try { ... } finally { lockRes.release(); }`（内部各分支直接 `return` 结果对象，`finally` 保证放锁；锁内全同步 fs、零 `await`，`stateFilePath` 由 `mailbox-watch.mjs` 经 `statePathFor` 传入；**`runManualCriticalSection()` 在调用处再包一层 `try/catch`**，捕获锁内 `readPendingStateSync` 抛错或写 `inflight`/`failed` 记录 IO 异常 → 统一返回 `{ kind:'result', out:{ status:'failed', code: err?.code ?? 'WATCH_STATE_CORRUPT' }, exit:1, audit:'failed', errMessage: String(err?.message ?? err) }`）：
     1. 若 `fsSync.existsSync(stopFilePath)` → `return { kind:'result', out:{ status:'skipped', code:'WAKE_STOPPED' }, exit:0, audit:'skipped' }`；
     2. 用 `readPendingStateSync(stateFilePath)` 同步重读 `pending`（抛错交给外层 `try/catch` 归一为上面的 `failed` 结果）：
        - 若 `pending` 为空 → `return { kind:'result', out:{ status:'nothing_pending' }, exit:0, audit:'nothing_pending' }`；后续一律以此锁内 `pending` 为准：
        - `pending.id` 的记录 `status==='inflight'` 且新鲜（`now - record.spawnAt <= timeoutMs + 15_000`）→ `return { kind:'result', out:{ status:'in_progress', reason:'inflight', notificationId: pending.id, retryAfterMs: Math.max(500, record.spawnAt + timeoutMs + 15_000 - now) }, exit:0, audit:'in_progress' }`（`--force` 也不抢新鲜在途推送）；
        - `status==='ok'` 且 `!force` 且 `now - record.at < ackRetryMs`（`--ack-retry-ms` 默认 60000）→ `return { kind:'result', out:{ status:'already_pushed', notificationId: pending.id }, exit:0, audit:'already_pushed' }`；
        - （`skip`/`failed`/陈旧 `inflight`/超窗 `ok`/损坏记录不拦截，手动允许越过自动 `skip` 补推。）
     3. 预检未通过（不 spawn，无需限流）→ 锁内写 `status:'failed', spawnAt:null, attemptId:null, lastSpawnAt: mergeLastSpawnAt(当前 id 旧记录, null)` 记录（`at: now`、`errorCode` 对应码）→
        `return { kind:'result', out:{ status:'failed', code: <对应码>, notificationId: pending.id }, exit:1, audit:'failed' }`；
     4. 真实 spawn 限流检查（`--force` 不越过）：记录目录 EPERM 不可写 → `return { kind:'result', out:{ status:'failed', code:'WAKE_LEDGER_UNREADABLE', notificationId: pending.id }, exit:1, audit:'failed' }`；
        命中限流 → `return { kind:'result', out:{ status:'throttled', reason:'min_interval', retryAfterMs }, exit:0, audit:'throttled' }`（不写记录）；
     5. 通过 → 锁内写 `inflight`（新 `attemptId`、`spawnAt: now`、`lastSpawnAt: mergeLastSpawnAt(当前 id 旧记录, now)`、`decisionReason: force ? 'manual_force' : 'manual'`）→
        `return { kind:'spawn', binaryPath: precheck.binaryPath, attemptId, notificationId: pending.id, pendingSnapshot: pending }`。
   - 放锁后按 `runManualCriticalSection()`（含其外层 catch 包装）返回值统一处理，返回值只有 `result` 与 `spawn` 两种 `kind`：
     - `kind === 'result'` → stdout 输出 `out` JSON、记审计 `result: audit`；`exit === 1` 时同时 stderr 打 `watch_error=<code>: <errMessage 或 code>` 并设 `process.exitCode = 1`（exit 0 直接返回 `out`）；
     - `kind === 'spawn'` → 锁外用 `pendingSnapshot` 计算手动 `targetFiles` 并构造指针 → 按 runner 异常映射规则 `await runner(...)` → 调 `completePushAttempt`（传 `stateFilePath`、`attemptId` 等；`completePushAttempt` 自身保证不抛，此处仍套一层 `try/catch` 纯防线：catch 转 `{ committed:false, reason:'commit_error' }`）：
       - `res.committed && res.ok` → 输出 `{ status:'pushed', notificationId, rc:0, durationMs, binaryResolved: maskHome(...) }`（exit 0，审计 `result:'pushed'`）；
       - `res.committed && !res.ok` → 输出 `{ status:'failed', code: res.errorCode, notificationId, rc }` 到 stdout，stderr `watch_error=<code>: ...`，`process.exitCode = 1`（审计 `result:'failed'`）；
       - `!res.committed && res.reason === 'attempt_superseded'` → 输出 `{ status:'in_progress', reason:'attempt_superseded', notificationId, recordStatus: res.currentStatus ?? null, retryAfterMs: 1000 }`（exit 0，审计 `result:'superseded'`），绝不报 `pushed`/`failed`；
       - `!res.committed`（`res.reason` 为 `'lock_timeout'` 或 `'commit_error'`）→ 立即重调一次 `completePushAttempt`（同样参数与 catch 防线）：重调返回 `res.committed && res.ok` 则按上面 `pushed` 输出，返回 `res.committed && !res.ok` 则按上面 `failed` 输出，返回 `!res.committed`（无论 `lock_timeout`/`commit_error`/`attempt_superseded`）→
         统一输出 `{ status:'in_progress', reason: <仍 attempt_superseded 则 'attempt_superseded' 否则 'commit_deferred'>, notificationId, retryAfterMs: 1000 }`（exit 0，审计对应记 `superseded` 或 `commit_deferred`），不谎报 `pushed`/`failed`（若记录仍 `inflight`，超 `timeoutMs+15s` 后 doctor 按 `push-failed` 提示补推收敛）。

| 手动 `status` | exit | 含义与关键字段 |
| --- | --- | --- |
| `pushed` | 0 | 本次尝试成功提交 `ok`（`rc=0` 未超时）到记录；`notificationId, rc, durationMs, binaryResolved(脱敏~)` |
| `nothing_pending` | 0 | 当前无未 ack `pending`；不 spawn |
| `already_pushed` | 0 | 当前批次 `ok` 且 `now-record.at < ackRetryMs` 且未 `--force`（**在限流之前判断，刚推完立即调用也返回它**） |
| `in_progress` | 0 | 已有新鲜 `inflight` 在推（`reason:'inflight'`），或本次尝试被接管/完成锁暂忙（`reason:'attempt_superseded'`/`'commit_deferred'`）；附 `retryAfterMs`；不重复 spawn、不谎报结果 |
| `throttled` | 0 | `reason` ∈ `'min_interval'`（触发 `minIntervalMs`，含 `--force`）/ `'lock_busy'` / `'lock_corrupt'`（损坏锁按忙）/ `'lock_error'`（卷不支持硬链接、写锁临时文件失败等非 `EEXIST` 锁错误，含 `acquirePushMutex` never-throw 归一结果）：附 `retryAfterMs`，不 spawn、不写本批 `inflight` 记录 |
| `skipped` | 0 | `stopRequested` 为真，附 `code:'WAKE_STOPPED'`；不 spawn |
| `failed` | 1 | `WAKE_BINARY_NOT_FOUND`/`WAKE_THREAD_NOT_FOUND`/`WAKE_SPAWN_FAILED`/`WAKE_TIMEOUT`/`WAKE_LEDGER_UNREADABLE`/`WATCH_STATE_CORRUPT`/`WATCH_ACK_CORRUPT`/`WATCH_ACK_MISMATCH`，**以及锁内读/写 state、读 ack、写记录文件抛出的原始 fs errno**（如 `EACCES`/`EPERM`/`ENOSPC`/`EROFS`/`EIO`——与 `pending` 现有 `error.code ?? 'WATCH_STATE_CORRUPT'` 惯例一致：有 `err.code` 用原值，无 `code` 的解析/schema 错误归 `WATCH_STATE_CORRUPT`）：stdout JSON `{ status:'failed', code, notificationId?, rc? }`，stderr `watch_error=<code>: ...`，`process.exitCode=1` |

`--force` 只越过 `already_pushed` 窗口判断；不越过 `stopRequested`、新鲜 `in_progress`、`minIntervalMs`、线程/二进制预检。

**手动 `targetFiles` 与兜底 `directory`**（供 `buildPointerText`）：
`targetFiles` = `pending.events` 中 `action ∈ WORK_ACTIONS` 的 `chain` 对应的 `pending.currentAssignments` 非 cancel 项里（`path.basename(file)` ∈ `pending.actionableTasks` 或该事件 `action==='task_updated'`）的 `file`（按 chain 排序去重）；
空则取 `currentAssignments` 中 `path.basename(file)` ∈ `pending.actionableTasks` 的 `file`；再空则 `[]`。兜底 `directory = path.join(context.mailboxRoot, 'task')`（与 `scan.directory = path.join(mailboxRoot, mode)` 一致）。

**记录清理与其它 CLI 契约**：
- 每次 `completePushAttempt` 成功提交或自动写 `inflight` 后 best-effort 清理：删 `at < now - 7天` 的记录；文件数 >500 时按
  `at ?? statSync().mtimeMs`（`at` 非数值时取 `mtimeMs`）最旧删多余（**排除本次 `notificationId` 与当前 `pending?.id` 对应文件**，`try/catch` 忽略 ENOENT）。
  因此正常路径下当前未 ack `pending` 的记录不会被清理删除；「记录不存在」只来自写记录前崩溃/限流未写或外部删档（测试模拟外部删档验证：删记录后下一次重投补推至多一次并重建记录，不风暴）。fresh 自动路径在锁内直接覆盖旧记录为 `inflight` 不因旧 `ok` 跳过。
- 手动 `wake` 命令在主仓根（或任一 git 工作树目录内）执行（`resolveContext` 依赖 `locateMainRoot` 跑 git；手册写明 cwd 前提）。
- `CLI` 白名单（`mailbox-watch.mjs:1596`）加 `'wake'`，`KNOWN_FLAGS`（`:1517-1521`）加 `'force'`（`--mailbox-root` 已核实存在于 `:1518`，无需改动），
  `wake` 分支放在默认 worker 分支（`:1968` 起）**之前**；`assertKnownFlags` 后加：`--force` 仅在 `command === 'wake'` 允许，
  其它命令出现 `--force` 一律 `fail('WATCH_BAD_ARGS', '--force 仅 wake 子命令支持')`（测试 `status --force`/`pending --force`）。
- 审计 JSONL（`fs.appendFileSync` best-effort 单行；>1MB 时 best-effort `rename` 为 `wake-audit.1.jsonl` 覆盖旧 `.1`，并发 ENOENT 忽略，不重写原文件）：
  手动 `wake` 的**所有**返回结果（含 `already_pushed`/`in_progress`/`throttled`/`nothing_pending`/`skipped`）与自动路径每次决定结果各写一行：
  `{ at, agent, mode, notificationId, trigger: 'auto'|'manual', triggerReason, result, binaryResolved, rc, durationMs, messagePreview, errorCode: string|null, detail: string|null }`
  （`errorCode` 与 `detail` 为固定 schema 键、无错误/补充原因时填 `null`：写记录/压制表失败、spawn 失败码放 `errorCode`；锁忙/锁失败 `reason` 与 `WAKE_LEDGER_UNREADABLE` 等补充说明放 `detail`——前面正文「附锁 reason」「附 errorCode」「detail/result 行」均统一落在这两个字段上，不另造键）；
  - `result` 枚举：`'pushed'|'failed'|'skip'|'throttled'|'already_pushed'|'in_progress'|'nothing_pending'|'skipped'|'superseded'|'commit_deferred'`；
  - `triggerReason`（只表示触发来源，与 `result` 正交）：手动为 `'manual'` / `'manual_force'`；自动为 `event.isRetry ? 'retry_unrecorded' : d.reason`（`d.reason` 为 `direct`/`handoff`/`mixed`/`no_actionable_event`，全部是 `decideAutoWake` 的真实 `reason` 枚举）；
  - `messagePreview` ≤300 字符（仅真实构造了指针时填，未推送可 `null`）。

### 3.4 同步 `pending` 读取助手（`scripts/lib/mailbox-snapshot.mjs` 导出 `readPendingStateSync`）

为保证手动 `wake` 短互斥锁内「纯同步、零 `await`」且**不与异步读取逻辑双轨漂移**：

- 在 `scripts/lib/mailbox-snapshot.mjs`（`validateState`（`:133`，纯同步）、`stripBom`、`ackDirectoryFor` 同文件所在处）新增并导出同步函数
  `readPendingStateSync(statePath)`，内部全部用 `node:fs` 同步 API（`readFileSync`/`existsSync` 或 `readFileSync` 捕获 `ENOENT`）实现：
  - `statePath` 不存在（`ENOENT`）→ 返回 `{ version: 2, pendingNotification: null, sequence: 0 }`（调用方与对拍测试只读取/比对 `pendingNotification` 字段，`sequence` 等其它字段不在对拍契约内）；
  - 存在 → 读文件（非 ENOENT 读错误原样抛）并 `JSON.parse(stripBom(raw))`（解析失败或 `validateState` 失败抛出的 Error 本身可能无 `code`，与 `readDeliveryState`（`:196`）一致；**调用方与对拍比较统一按 `err.code ?? 'WATCH_STATE_CORRUPT'` 归一**，手动 `wake` 锁内捕获时同样按此归一映射 `failed`）；
    解析后先判 `parsed?.version === 1 && Array.isArray(parsed.files)`（legacy v1，同 `readDeliveryState:197-204`）→ 是则返回 `{ version:2, pendingNotification:null, sequence:0 }`；否则过**同一个** `validateState(parsed, statePath)`；
  - 然后对该 `state.pendingNotification` 做与 `filterAcknowledgedPending`（`:373-377`）完全相同的隐藏判定，同步读取 ack 文件
    `<ackDirectoryFor(statePath)>/<pending.id>.json`：`ENOENT` 不存在 → 未 ack 原样返回；**非 `ENOENT` 读错误（如 `EISDIR`/`EACCES`）→ 与异步 `readAcknowledgement`（`:340-344`）同码同文案抛 `code:'WATCH_ACK_CORRUPT'`（「ack 文件不可读」）**（state 文件非 `ENOENT` 读错误则与 `readDeliveryState` 一致原样抛原始 errno `err.code`）；
    读到 `raw` 后调共享纯函数 `parseAckRecord(raw, file, pending.id)`（JSON 解析/`sequence` 非法 → `WATCH_ACK_CORRUPT`；`notificationId` 不符 → `WATCH_ACK_MISMATCH`）；
    已存在有效 ack → 返回 `{ ...state, pendingNotification: null }`（**不修改磁盘 state 所有权**）。
  - 为避免 `readAcknowledgement` 异步版与这里的同步校验规则日后各改一处漂移，实现时**应**把 `readAcknowledgement` 里的「读回 `raw` 之后的解析与字段校验」抽成一个纯同步函数
    `parseAckRecord(raw, file, notificationId)`，让异步 `readAcknowledgement` 和同步 `readPendingStateSync` **共同调用同一个纯校验函数**（对既有异步调用零行为变化）。
  - `mailbox-watch.mjs` 的 `status`/`pending`/`ack` 等现有路径继续走原异步函数不动；`readPendingStateSync` 供手动 `wake` 锁内与测试使用。
  - `stateFilePath`（state JSON 的绝对路径）由 `mailbox-watch.mjs` 用内部现有 `statePathFor(watchStateDir, mode, agent)`（`:186`）计算后作为参数传给需要它的辅助函数，`wake.mjs` 不另拼 state 文件名。

## 4. `codex-queue` 后端契约（`scripts/lib/wake.mjs`）

### 4.1 二进制解析 `resolveCodexBinary`（同步只读 fs、参数可注入、doctor 与 worker 共用）

签名：`resolveCodexBinary({ wake, env = process.env, homeDir = os.homedir(), platform = process.platform, arch = process.arch, fsImpl = fsSync })`
→ `{ ok: boolean, path: string|null, tried: Array<{ source: string, detail: string }> }`。
`codexHome = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(homeDir, '.codex')`。

统一候选检验 `isRealExecutableFile(p, fsImpl, platform)`（**不用 `lstat().isSymbolicLink()` 判 AppExecLink**）：
- `statSync` 须为普通文件且 `size > 0`（排除 0 字节 AppExecLink stub）；扩展名 `.cmd`/`.bat`/`.ps1` 直接 false；
- win32 下尝试 `openSync`/`readSync` 读前 2 字节：读到须为 `'MZ'`（非 `MZ` 拒绝）；打开/读取抛 `EACCES`/`EPERM` 且 `size>0` → 放行并在 `tried` 记备注；其它读错误拒绝。非 win32 只要求普通文件 `size>0`。

按固定顺序取第一个合格候选（全只读，不执行 codex）：
1. **显式 `wake.binaryPath`**（非空）：只查该路径；过检即返回，失败立即 `{ ok:false, path:null, tried }` **不回退**。
2. **`config.toml` 的 `CODEX_CLI_PATH`**：读 `<codexHome>/config.toml`（`size <= 1MB` 才读），行级正则 `/^\s*CODEX_CLI_PATH\s*=\s*(?:"([^"]*)"|'([^']*)')/m`：
   单引号组（字面串，本机 `config.toml:79` 即此）原样用；双引号组先 `JSON.parse('"' + raw + '"')` 反转义（失败回退 `raw.replace(/\\\\/g,'\\')`），候选依次过检。
3. **PATH 原生可执行文件**：遍历 `env.PATH || env.Path` 目录（Windows 大小写不敏感取非空者）：win32 先试 `codex.exe`（过 MZ 检）；
   只有 `codex.cmd`/`codex.bat` 不执行，记 `tried`（写明路径与「请将 `wake.binaryPath` 指向真实 `codex.exe`」）继续；非 win32 找 `codex`。
4. **MSIX WindowsApps（反馈实证 19 单来源，优先于未实证的用户 bin）**：根 `path.join(env.ProgramFiles || 'C:/Program Files', 'WindowsApps')`，
   只一次浅层 `fsImpl.readdirSync(root)`（非递归）；根读取本身包 `try/catch`（EPERM/EACCES 等记 `tried` 后跳到源 5）。
   过滤：架构段按 `arch`（`x64`/`arm64`）匹配 `^OpenAI\.Codex_(\d+(?:\.\d+){3})_(x64|arm64)__` 且架构段等于本机架构映射值，目录名不含 `~`/`neutral`；
   四段版本按数值逐段降序；取第一个 `<pkg>/app/resources/codex.exe` 过检路径（单包权限失败跳过继续）。
5. **桌面用户目录 CLI（兜底，注明 `queue` 未经本契约实测）**：`env.LOCALAPPDATA` 非空时浅层 `readdirSync(<LOCALAPPDATA>/OpenAI/Codex/bin)`，
   子目录按 `mtimeMs` 降序逐一查 `<dir>/codex.exe` 过检者。不使用 `%LOCALAPPDATA%\Microsoft\WindowsApps\codex.exe`（本机不存在且易为 stub）。

全部失败 `{ ok:false, path:null, tried }` → `WAKE_BINARY_NOT_FOUND`，错误文案列出全部 `tried` 来源与原因并提示配置 `wake.binaryPath`。

### 4.2 线程存在性预检 `precheckCodexThread`（同步只读、参数可注入）

签名：`precheckCodexThread({ threadId, env = process.env, homeDir = os.homedir(), fsImpl = fsSync })`
→ `{ found: boolean, via: 'index'|'sessions'|'archived_sessions'|null, codexHome: string, checked: string[] }`（`threadId` 调用前已转小写）。

1. **索引快路径**：`<codexHome>/session_index.jsonl`：`statSync` 为普通文件且 `size <= 16MB` 才读（超限在 `checked` 注明跳过原因走目录扫描）；
   逐行 `JSON.parse`（坏行跳过），任一 `row.id` 字符串 `toLowerCase() === threadId` → `via:'index'`。
2. **`sessions/` 树**：`walk(sessionsDir, 3)`：`walk` 列目录条目，文件匹配 `'rollout-'` 前缀且小写以 `` `-${threadId}.jsonl` `` 精确后缀结尾；
   目录仅当 `depthLeft > 0` 时递归 `depthLeft - 1`。`sessions(3)→年(2)→月(1)→日(0)`，在 `日` 层（`0`）仍查文件、不进第 4 层目录 → 恰好覆盖
   `sessions/<年>/<月>/<日>/rollout-*.jsonl`。命中 `via:'sessions'`。
3. **`archived_sessions/` 平铺层**：只查一层文件，同样前缀+后缀匹配 → `via:'archived_sessions'`。
（所有目录/文件读取 `try/catch` 跳过 EPERM/ENOENT，不崩溃。）找不到 `found:false`；`checked` 含索引、`sessions`、`archived_sessions` 三路径。
**绝不按 mtime 挑最新 rollout、绝不回退其它 UUID。**

### 4.3 runner、默认 argv、短指针模板与代码级护栏

- 默认 runner `createDefaultRunner()`：签名 `runner(binary, argsArray, { timeoutMs }) => Promise<{ rc:number|null, timedOut:boolean, spawnError?:string, durationMs:number, stderrTail?:string }>`。
  `spawn(binary, argsArray, { shell:false, windowsHide:true, stdio:['ignore','pipe','pipe'] })`（不传自定义 `env`，默认继承 `process.env`）：
  - 收集 stdout/stderr 尾部各 ≤4KB；内部状态 `settled = false, exited = false, exitCode = null, timedOut = false`，统一 `finish(partial)` 做 once-settle（只 resolve 一次并清除全部定时器）；
  - `exit` 事件回调：置 `exited = true`、记 `exitCode = code`，并启动 **500ms drain 定时器**：若 500ms 内未收到 `close`，`destroy()` 掉 `stdout/stderr`
    后调 `finish({ rc: exitCode, timedOut, durationMs })`（**`timedOut` 用内部状态变量**：正常退出路径其为 `false`，若先前已触发 `timeoutMs` kill 则保持 `true` 不误报 `WAKE_SPAWN_FAILED`）；若 500ms 内 `close` 先到则由 `close` 正常 `finish`；
  - `timeoutMs` 定时器回调**开头先判 `if (settled || exited) return;`**（已观测到子进程 `exit` 即绝不置 `timedOut`、绝不 kill——消除「`exit(0)` 已发生但 `close` 拖到 drain 窗口，恰被 `timeoutMs` 误判 `WAKE_TIMEOUT`」的竞态）：
    未退出才置 `timedOut = true` 并 `child.kill('SIGKILL')`，并启动 `timeoutMs` 后额外 **2000ms** 硬兜底定时器（到点若仍未 settle 则 `finish({ rc: null, timedOut: true, durationMs })`）；
  - `close` 事件回调（未 settle 时）：`finish({ rc: exited ? exitCode : code, timedOut, durationMs })`；
  - `child.on('error', err)`（如 ENOENT）：若未 settle 则 `finish({ rc:null, timedOut:false, spawnError: err.code || err.message, durationMs })`；
  - 所有定时器回调开头均检查 `settled` 为真即直接 return，杜绝任何延迟触发覆盖已 settle 结果。

- 默认 argv（**不含 `--resume`**）：`['queue', '--thread', threadId, '--message', pointerText, ...extraArgs]`。
- `watchScriptAbsPosix` 与透传参数（在 **`mailbox-watch.mjs`** 侧计算并传给 `runWakeHook`/`buildPointerText`；`wake.mjs` 内**禁止**用自身 `import.meta.url` 充当脚本路径）：
  - `watchScriptAbsPosix = toPosix(fileURLToPath(import.meta.url))`（在 `mailbox-watch.mjs` 模块顶层算一次常量，如 `WATCH_SCRIPT_ABS_POSIX`）；
  - `configAbs`：worker `args` 中显式 `--config`（`arg(args,'config',null)`）非空时取 `toPosix(path.resolve(该原始值))`（以 worker 进程 cwd 解析成绝对路径），未传为 `null`；
  - `mailboxRootOverrideAbs`：worker `args` 中显式 `--mailbox-root`（`arg(args,'mailbox-root',null)`）非空时取 `toPosix(path.resolve(该原始值))`（注意传**原始覆盖值解析后的绝对路径**，因为 `resolveContext` `:1570-1572` 会对它再拼 `machine.id`，不能传已拼过 `machine.id` 的 `context.mailboxRoot`），未传为 `null`。
  - 指针命令透传串 `passthroughText`：`--config` / `--mailbox-root` 非空部分拼成 `--config "<absPosix>"` 与 `--mailbox-root "<absPosix>"`（无则 `''`）。
  - `buildPointerText` 为 `wake.mjs` 导出的纯函数，参数 `{ agentId, watchScriptAbsPosix, watchStateDirPosix, workRootPosix, passthroughText, targetFiles, directory, notificationId }`：
    - `workRootPosix = toPosix(context.workRoot)`（worker 身份树根）；`watchStateDirPosix = toPosix(watchStateDir)`；
    - 模板（纯文本，路径 `toPosix` 正斜杠）：

      ```
      [agentTeamWork 新任务推送] 本批相关任务 <N> 个（批次 <notificationId 前8位> 仅展示用，不能传给 ack）
      相关任务书（先用读文件工具读全文；完整任务与顺序以 pending 输出为准）：
      - <targetFiles[0] 绝对路径 posix>
      - <targetFiles[1]>（最多列 3 条；targetFiles 为空则写：读取目录 <directoryPosix> 中 @本人的活跃任务书）
      第 1 步（查询本批）：node "<watchScriptAbsPosix>" pending --mode task --agent <agentId> --work-root "<workRootPosix>" --state-dir "<watchStateDirPosix>" <passthroughText>
        若返回 {"status":"empty"}，等 2 秒重试一次；仍 empty 说明批次已被确认，核对后直接结束回合即可。
      第 2 步（保存计划后确认已读）：从第 1 步输出 JSON 顶层 "id" 字段复制完整值（nf- 加 20 位十六进制），执行：
        node "<watchScriptAbsPosix>" ack --mode task --agent <agentId> --work-root "<workRootPosix>" --state-dir "<watchStateDirPosix>" --notification <完整id> <passthroughText>
        （若返回 superseded，按返回的 supersededBy 读取新批次再 ack；already_acknowledged 表示已确认。）
      执行规则：以 pending 的 actionableTasks 与 currentAssignments 为准；actionHint 非空时参考其顺序，无 actionHint 时按任务书优先级执行；前序未交报告不要并发多链。
      严格按任务书基线与边界施工，报告原子写入主仓 report/ 后正常结束回合。本会话由队列推送唤醒，无需也不应在会话内运行 mailbox-watch.mjs wait（该命令在本模式会被拒并返回 WATCH_WAIT_NOT_EXPECTED，属预期）。
      ```
    （`passthroughText` 为空时避免命令尾部多余空格无影响；模板中不得再出现重复占位尖括号使读者误解——实现时用 `replace` 直接拼字符串。）
  - 已核实 `KNOWN_FLAGS`（`mailbox-watch.mjs:1517-1521`）已含 `mode`、`agent`、`work-root`、`state-dir`、`notification`、`config`、`mailbox-root`（`:1518`）——**全部无需改动白名单**（仅新增 `force`）。`arg()`（`:317-328`）支持 `--flag value` 与 `--flag=value`，模板空格形式合法。

**代码级护栏**：
- `wait` 拒绝：`if (command === 'wait') {`（`:1741`）之后第一行，用 `resolveWaitExpected(context.config, context.mode, context.agent)`；
  为 `false` 立即 `fail('WATCH_WAIT_NOT_EXPECTED', '该身份 wake 模式不要求会话内挂 wait（push/manual 模式）；如需挂 wait 请将名册 wake 改为 session-wait')`（exit 1）。
  **优先级声明**：对 push/manual 身份，此错误刻意优先于 `--after-sequence` 格式校验与 `stopRequested`（因为该身份运行 `wait` 本身即非法，
  统一 exit 1 报错码明确）；默认 `session-wait` 身份 `waitExpected` 恒 true，原有 `wait` 顺序与测试零影响。
- `ensure` 的 `next` 兼容写法（精确保住 `watcher-review.test.mjs:934-943` 三个断言）：
  - `ensureNextHint(sequence, pendingId, pendingSequence)` 签名、函数体、文案**一字不改**；新增导出 `ensurePassiveHint(sequence, pendingId, pendingSequence)`
    （文案说明 worker 运行不会唤醒会话；有 pending 批次 `<id>` 先 `pending` 读批并 `ack --notification <完整id>`，push 后续等外部推送 / manual 手动轮询，**不挂 `wait`**）。
  - `ensureReport(statePath, baselineState, delivered = null, waitExpected = true)`（现 `:1112-1141`）：仅把末尾 `return { ... }` 改为先赋 `const result =`：
    ```js
    const result = {
      sequence,
      pendingNotificationId: pendingId,
      pendingSequence,
      next: ensureNextHint(sequence, pendingId, pendingSequence),
    };
    if (!waitExpected) result.next = ensurePassiveHint(sequence, pendingId, pendingSequence);
    return result;
    ```
    并在 `mailbox-watch.mjs` 注释/其它代码中**不得再次写出** `next: ensureNextHint(sequence, pendingId, pendingSequence)` 连续字面量，
    从而 `:938` 的 `src.split('next: ensureNextHint(sequence, pendingId, pendingSequence)').length - 1 === 1` **精确等于 1**（多行三元会把 `next:` 与调用拆开导致计数 0，明确禁止用三元写法）。
  - `ensure` 三个调用点（`:1935`、`:1950`、`:1959`）均保持 `...(await ensureReport(statePath, baselineState` 前缀（计数仍 3）：前两处传 `null, waitExpected`，第三处在原 `delivered` 对象后加 `, waitExpected`；`waitExpected` 在 `ensure` 开头由 `resolveWaitExpected(config, automatic.mode, automatic.agent)` 计算。默认 `waitExpected=true` 与现有 3 参测试（`:945-1029`）输出完全不变。

### 4.4 唤醒后成员侧闭环

收到 `[agentTeamWork 新任务推送]` → 读指针任务书 md 全文 → 跑消息中的 `pending` 完整命令 → 保存计划/TODO → 对已读批次用 `pending`
顶层 `id` 执行 `ack --notification <完整id>`（`already_acknowledged` 幂等、`superseded` 读 `supersededBy` 再 ack、未知 id `WATCH_ACK_MISMATCH` 不乱 ack）→
按任务书施工与 `gate-lock` 验收 → 原子 `os.replace` 交报告到主仓 `report/` → **正常结束回合，不挂 `wait`**。

## 5. `init.mjs`、模板与文档契约

### 5.1 配置保留、签名改造与确定性

- `mergeLocalSegmentAgents`（`:1908` 等）`{ ...old }` 展开保留 `wake`，写回不擦（§7 测试）。
- 首期 `wake` 不进 `ANSWER_KEYS`（`:1617-1621`）。手册顺序：**`stop --agent <id>`（切模式时）→ 编辑 `wake` → 运行 `init` 落盘 → commit 配置与 AGENTS → `ensure`**；强调改 `wake` 不重跑 `init` 会被旧文案催挂 `wait`。
- `agentsSection` 与 `computeWakePlan(config)` 均增加 `export` 供单测直接调用；`agentsSection` 加第 6 参 `wakePlan = { hasPush: false, hasManual: false }`。
  `computeWakePlan(config)` 统一实现 `allAgents = config.agents ?? (config.machines ?? []).flatMap(m => m.agents)` 及按
  `WAKE_KIND_META[a.wake?.kind]?.category` 汇总 `hasPush`/`hasManual`（单一计算入口，不散落各调用点）。
  五处调用点（`:1547`、`:2522`、`:2702`、`:2883`、`:2990`）与 `buildAgentsBlockBudget` 同步调 `computeWakePlan(各自 finalConfig/existingConfig)`。
  - **确定性精确口径**：`wakePlan` 只依赖全仓所有机器段名册，因此「监控布防」小节的模式分层分支只依赖 `wakePlan`；段内既有 `modeLabel`/`scopeRel`/`statusHint` 仍按本机段正常生成。
    此外，分层版「监控布防」小节文本本身**不嵌入 `modeLabel`/`scopeRel`/`statusHint`**（命令示例沿用 `${run('mailbox-watch.mjs')}` 等只依赖 `scriptRel` 的形式）。
  - `wakePlan` 全 `false`：走原代码路径，生成 AGENTS 受管段与 `nextActions`（`:3086`）与 v0.5.0 **逐字节相同**。
  - `wakePlan` 含 push 或 manual：输出分层版「监控布防」段与对应 `nextActions`（按模式表述，不再对所有成员写「还需挂受跟踪 wait」）。

### 5.2 AGENTS 受管段、模板、手册与测试锁清单

1. **生成 AGENTS 受管段**：`integration-review.test.mjs:27-42` `assertConciseAgentsSection`（≤50 行、≤4500 字节）。
   分层版通过**替换精简**原「自动模式必须 ensure+wait」段实现（不追加行数），保留 `concise-agents-and-readme-entry` 关键规则：
   `ensure` 幂等与游离不唤醒、`session-wait` 挂受跟踪 `wait`（`nextAfterSequence`）、push/manual 不挂 `wait`（会被拒 `WATCH_WAIT_NOT_EXPECTED`）、
   push 收推送闭环（读任务书 → `pending` → 保存计划 → `pending` 顶层 `id` `ack` → 原子报告到主仓 `report/` → 结束回合）、
   ack 幂等（`already_acknowledged`/`supersededBy`/`WATCH_ACK_MISMATCH`）、取消现场保护、临时文件不得入信箱、链归档≠事项完成、
   CU 恢复须用户单独授权及安全边界、`roadmap.md` 入口（如启用）、跨树脚本与 `--state-dir`/`--agent` 规则。§7 对 push/manual 的
   flat / 联邦 / roadmap / 联邦+roadmap 组合全跑 `assertConciseAgentsSection` 通过。
2. **模板与协议测试**：`integration-review.test.mjs:748-763`（模板）与 `:765-775`（protocol）。模板 `templates/AGENTS.teamwork.md` 与 `docs/protocol.md`
   同步改分层表述：优先保留原测试子串（`人工 \`pending\` 轮询模式不挂 \`wait\``、`继续手动 \`pending\` 轮询，不挂 \`wait\``、`受跟踪后台任务`、
   `自动模式下缺 alive \`wait\` 才触发` 等）；确需把「自动模式以该成员 `armed` 闭合」改为按模式闭合的，同步更新 `:748-775` 对应正则。
3. **手册 `docs/agent-onboarding.md`**：改写 `:141-151`、`:146`、`:180-181`、`:193`、`:198` 并合并新增「外部推送唤醒模式（以 Codex 桌面版为例）」
   （`turn_trigger` 实证、`配置→init→commit→ensure` 顺序、固定单线程短指针+交报告结束回合、休眠断网 queued≠consumed、下线 `stop` 流程、
   `wake-blocked`/`push-failed`/`WAKE_UNCONSUMED` 排障），并写明未声明 `wake` 的旧人工散文约定仍 `worker-only`（兼容），显式 `manual-pending` 得 `manual-armed`。
   - 行数锁 `:918-920` **不改**（150–220 行），最终目标 **≤218 行**。
   - 必留子串 `:944-975` 全部保留（含 `:966-968` 的 `'armed: true'`、`'worker-only'`、`'wait-only'`、`'未完全布防'`、`'人工 \`pending\` 轮询模式'`、
     `'已配置、人工 pending 轮询'` 及 `:944-965` 的 `'受跟踪后台任务'`、`'自动唤醒'`、`'waitObserved'` 等），不放宽断言。
4. **`watcher-review.test.mjs:934-943`、`:945-964`、`:966-1029`** 按 §4.3 写法**不修改且原样通过**；新增 `ensureReport` 第 4 参 `false` 测试与 `wait` 拒绝测试。
5. **协议文档**：`docs/protocol.md` 改写 `:283-302`（含 `:285-286`、`:301`）为按模式 `armed` 闭合，登记 `wake` 配置、`status.wake`、`doctor` `waitExpected`/`wake` 摘要、新 `status` 枚举与错误码；`docs/cockpit-design.md` 登记 `status.wake`。

## 6. 第一期范围裁剪（明确不做）

- 不做 `command-argv` 通用占位符后端；不做指数退避自动重试状态机或驻留重试定时器（自动补推只限「记录不存在」的 `isRetry` 经统一算法重算）。
- 不做 `codex app-server` JSON-RPC / Stop hook / `remote-control` 后端；不做机器级 `wake` 默认；不放开主脑 `codex-queue`；`subagent` 禁配 `wake`。
- 不做 cockpit UI wake 展示；不做无 worker 直扫信箱版 `pending`/`ack`。

## 7. 测试契约与发布一致性记账

注入与隔离（硬要求）：
- `scripts/lib/wake.mjs` 导出 `decideAutoWake`、`runWakeHook`（可注入 `runner`、`now` 等）、`completePushAttempt`（可注入锁/时间参数便于测试）、
  `buildPointerText`、`resolveCodexBinary` / `precheckCodexThread`（可注入 `{ env, homeDir, fsImpl }`）。测试 ESM `import` 进程内调用，生产代码**不留测试专用环境变量后门**。
- **`scanMailboxOnce` 已自带 `now` 参数**（`mailbox-watch.mjs:193` `ackRetryMs = 60_000, now = Date.now()`），测试直接传 `now` 控制重投时间，无需改签名
  （`runWakeHook` 同样接受并传递一致的 `now`）。
- **CLI 子进程端到端 fake 二进制（`process.execPath` + 受控 `NODE_OPTIONS` preload，不编译 exe、不改生产代码）**：
  - `wake.binaryPath` 在测试里设为 `process.execPath`（真实 `node.exe`，过 MZ 检查）。preload 文件放 `fs.mkdtempSync(path.join(os.tmpdir(), 'atw-wake-'))` 下 `preload.cjs`；
  - 仅在 **spawn `mailbox-watch.mjs` CLI 子进程时传入的 `env` 对象**里设置 `NODE_OPTIONS`（**绝不修改测试主进程全局 `process.env.NODE_OPTIONS`**）：
    `[process.env.NODE_OPTIONS, \`--require "${preload.replace(/\\/g, '/')}"\`].filter(Boolean).join(' ')`（与现有 `integration-review.test.mjs:2610` 格式一致，双引号 + 正斜杠防空格路径截断）；
  - `defaultRunner` 默认继承 `process.env` 故被 spawn 的 `node.exe queue ...` 会带上该 `NODE_OPTIONS` 并预加载 `preload.cjs`；而 `mailbox-watch.mjs` CLI 本身与 `spawnWatcher` 继任 worker 的 `process.argv[1]` 是 `...mailbox-watch.mjs`，靠 preload 首行守卫跳过：
    ```js
    // preload.cjs 契约（测试生成）：
    if (process.argv[1] !== 'queue') return;          // 只拦截 fake codex 调用，绝不干预 CLI / worker 进程
    // 1) 将 process.argv.slice(1)（含首元素 'queue'）作为一行 JSON 追加写入日志文件（同步 appendFileSync）；
    // 2) 按环境变量 FAKE_MODE（仅 preload 内部读取，由测试 env 传入）分支：
    //    'ok' → process.exit(0)；'fail' → process.exit(1)；
    //    'hang' → Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)（同步阻塞、可被 kill，绝不返回去加载 'queue' 模块）；
    //    'slow' → 同步 Atomics.wait(..., 200ms) 后 process.exit(0)（供并发接管/去重测试）。
    ```
    原理：`NODE_OPTIONS --require` 在 Node 加载入口模块 `'queue'` **之前**同步执行（`loadPreloadModules` 先于 `executeUserEntryPoint`），`exit` 分支不会触发 `MODULE_NOT_FOUND`，`Atomics.wait` 不交出事件循环故不会进入 `'queue'` 解析。
    日志文件行数 = 真实被拉起的 `queue` 子进程次数（测试断言 CLI 与 worker 运行本身产生 0 条日志）。

用例清单：

1. **配置校验**：三种 `kind` 合法；未声明 `wake` 与 v0.5.0 深相等（无 `wake` 键）；`session-wait`/`manual-pending` 规范化 `wake` 恰 `{ kind }`；
   `binaryPath:""` 通过且无该键；`threadId` 转小写与 UUIDv4/v7 通过、非法 UUID 拒绝、`threadId` 全仓重复（同段或跨机器段）抛错；
   未知键、非 push 带专属键、`subagent` 配 `wake`、非 `executor` 配 `codex-queue`、`binaryPath` 相对/控制字符/`.cmd` 等扩展名、`extraArgs` 黑名单项
   与 `'--'`、数值越界均抛 `TeamworkConfigError`；盘符/UNC 语法跨平台通过。
2. **doctor 矩阵与只读**：覆盖 §2.1 全部状态（`push-armed`/`wake-blocked`/`push-failed`（含预检失败 `failed` 记录修复后转换、`ok` 恢复、陈旧 `inflight` 超阈值）/`stopped`/
   `blocked` 分支字段、manual 的 `manual-armed`（executor 与 coordinator report 身份）与 `stopped`）；`WATCH_UNEXPECTED_WAIT` warning 影响 `summary.ok:false`、
   `armed` 仍 true；`WAKE_UNCONSUMED`/`WAKE_PENDING_UNACKED`/`WAKE_LEDGER_UNREADABLE` 在普通与 `--audit` 下均为 `info` 在 `auditNotes`、不影响 `summary.ok`/exitCode；
   多 push 身份共享 records 缓存时 `lastWake*` 归因各自 `agent/mode` 正确；默认未声明 `wake` 身份 `worker-only` 不变；doctor 运行前后无新文件/目录且 mtime 不变；
   - **push.lock 健康检查**：伪造 `<mode>-<agent>.push.lock` 为不可解析文件或 `at = now - 60_000` 的锁 → doctor 输出 `WAKE_LOCK_STALE_OR_CORRUPT` warning（`summary.ok:false`、exit 1，且**锁文件字节未变未被删**）；
     伪造 `.stale.` 或 `.release.` 超龄隔离文件 → 出现 `WAKE_LOCK_ORPHAN` info（`auditNotes`，不影响 exitCode，文件仍在）；正常未陈旧锁文件 → 无这两条 issue；
   `status` JSON 含 `wake.kind`/`wake.waitExpected`；installed 模式复制含 `scripts/lib/wake.mjs`（`RUNTIME_REQUIRED` 同步加入）不报 `RUNTIME_FILES_MISSING`。
3. **自动触发 `decideAutoWake` 与 `runWakeHook`（含重投统一算法）**：
   - 直接开工各 action 触发（`e.name ∈ actionableTasks` 用文件名；`task_updated` 在 `待复审·版本落后` 也触发）；多事件一批一条消息；`task_updated` 在链仍被压制阻塞时不误推。
   - 压制 → `skip` 写 `status:'skip'` 记录与压制表 → 用 `scanMailboxOnce({ ..., now: t0 + 61_000 })` 触发 `isRetry:true` → **0 次 runner**；notice skip 且 A 在途 → 重投 0 次 runner。
   - A `待复审` 未归档时 notice / 归档无关 D / 追加 C → B 均 0 push；归档 A / `cancel_requested(A)` → handoff B 1 次且清压制；后续归档 D/E → 0 次；`task_vanished(A)` → **0 次 handoff**（异常删文件不解阻）。
   - **handoff 限流后重投**：`minIntervalMs` 内设刚推过其它批次，handoff B 触发 `throttled` → 不写记录、压制表经 `saveMergeKeep` 仍含 B；`now` 推进过 `ackRetryMs` 重投 `isRetry`（无记录）→ 统一算法从 `event.events` 里的 `task_archived(A)` 重算 handoff → **推 1 次 B 且清 B 压制**。
   - **mixed 限流后重投**：`mixed(B handoff + C direct)` 被限流（C 用 `task_updated` 或 `task_rework` 构造——**不用 `task_appended`**，因 B 在 `workRows` 时 appended 的 C 也会被注成 `schedulable:false`）→
     重投推 1 次 `targetFiles` 同时含 B、C；**崩溃窗口含 `schedulable:false` 追加**：直接调 `runWakeHook`（模拟无记录 `isRetry` 且 `event.events` 含 B 的 `task_appended` 注解 `schedulable:false`）→ 返回 `skip` 并把 B 落压制表与 `skip` 记录，0 spawn。
   - **无记录重投与插队合并测试**：无记录的 `isRetry`（`previousHasRecord:false`）含 direct C → 推 1 次写 `ok`（`d.reason==='direct'`，审计 `triggerReason==='retry_unrecorded'`）后再次重投 0 spawn。
     **插队 notice 防丢测试**（真实 `scanMailboxOnce` 构造 `previousPending`）：① direct C 因 `minIntervalMs` 被 `throttled`（P1 无记录）→ 拨 `now` 后投递一条 `notice` 形成 P2（`isRetry:false`、P1 无记录）→ 仍推 1 次含 C 的指针并落 P2 记录；② handoff B 被 `throttled`（P1 无记录）→ 插队 notice → 仍 handoff B 一次并清 B 压制；③ P1 已有 `ok` 记录 → 插队 notice → P2 `skip` 写 `skip` 记录、0 次额外 spawn；
     ④ **P1 `failed` 记录后插队 notice（N5-1）**（测试配置 `minIntervalMs: 0` 或拨快 `now` 超 `minIntervalMs`）：P1 真实 spawn 失败（或预检失败）落 `status:'failed'` 记录 → 插队 notice 形成 P2（`hasHandledRecord(failed)` 为 false）→ P2 以 `event.events` 重算并推 C 1 次、P2 记录为 `ok`，P1 不被标记误推，后续再重投 0 次；⑤ P1 为**陈旧 `inflight`**（`spawnAt` 拨老超 `timeoutMs+15s`）→ 插队 notice 同样补推 C；⑥ P1 为**新鲜 `inflight`**（正在推）→ 插队 notice 不重推 P1 的在途任务（只评估 P2 新 fresh 事件，notice 本身不触发 → P2 `skip`）；
     ⑦ **无定时风暴验证**：P1 已落 `failed` 记录后无新 fresh 事件、仅过 `ackRetryMs` 触发 `isRetry:true` → 外层短路 0 次额外 spawn。
     ⑧ **handoff spawn 失败不消费压制项（N6-1）**（测试 `minIntervalMs: 0` 或推进 `now` 超窗口）：P0 中 B 因 `schedulable:false` 被压制且 P0 已被 ack（pending 清空，B 不在后续 pending.events 里）→ A 归档形成 P1（fresh 只有 `task_archived(A)`，`decideAutoWake` 算 handoff B）→ runner 返回 `rc=1` 且 `completePushAttempt` 提交 `ok:false`（`committed:true`）→ 断言记录为 `failed`、压制表里 **B 仍在**（走了 `saveMergeKeep` 而非 `saveReplace`）→ 随后插队 notice 形成 P2（无新工作事件，`previousPending=P1` 为 `failed` → `previousHasRecord:false`）→ P2 重算仍 handoff 推出 B 1 次并清压制、落 P2 `ok` 记录；同时对比验证 `res.committed && res.ok` 成功路径才会 `saveReplace` 清 B。
     ⑨ **P1 在途期间 P2 写 skip、P1 后失败的 `skip` 记录清理**：P1（含 `new_task C`）写 `inflight` 未返回时形成 P2（含 C + notice，P2 得 `skip` 记录）→ P1 runner 返回 `rc=1` 调 `completePushAttempt`（传 `stateFilePath`）→ 断言 P1 记录 `failed` 且 **当前 P2 的自动 `skip` 记录已被同锁删除** → 把 `now` 推进超过 `max(ackRetryMs, minIntervalMs)`（默认 60s 已覆盖两者）触发 P2 `isRetry`（此时 `currentHasRecord` 因 P2 的 `skip` 记录被删而为 false，`previousHasRecord` 因 `isRetry` 时 `previousPending` 即 P2.id 且无记录也为 false）→ 自动补推 C 一次。
   - **`readPendingStateSync` 对拍测试**：同一临时 `statePath` 与 ack 目录下覆盖 ENOENT（无 state 文件）、legacy `version:1` state、有 `pending` 未 ack、已落有效 ack（两侧 `pendingNotification` 均为 null 且磁盘 state 未改）、损坏 ack JSON（`WATCH_ACK_CORRUPT`）、ack `notificationId` 不匹配（`WATCH_ACK_MISMATCH`）、**ack 路径放一个目录触发 `EISDIR`（跨平台非 ENOENT 读错误，无需权限注入）**（两侧均抛 `code === 'WATCH_ACK_CORRUPT'`）、state 非 ENOENT 读错误（把 `statePath` 也做成目录触发读目录错误 → 断言两侧原始 `err.code` **相等**（各平台通常均为 `'EISDIR'`，以两侧相等为准））、坏 state schema 与坏 JSON →
     正常用例断言两侧 `.pendingNotification` **深等**（不比 `sequence` 等其它字段）；异常用例断言 state 类两侧 `(err.code ?? 'WATCH_STATE_CORRUPT')` 相等、ack 类直接比 `.code`；另断言 `readPendingStateSync` 返回普通对象非 `Promise` 且源码无 `await`。
   - **时序证明**：fake runner 被调时立即读 `statePath` 断言 `pendingNotification.id === event.notificationId`；fake runner **throw/reject**、非零、超时 → `runWakeHook` 均不外抛、记录落 `status:'failed'`（`spawnAt` 保留真实 spawn 时间）而非停留 `inflight`、不代 ack；源码顺序断言 `confirm` 在 `runWakeHook` 前。
   - 指针文本断言：`includes('mailbox-watch.mjs')` 且不含 `lib/wake.mjs`，命令含 `--work-root`、`--state-dir` 与绝对路径透传 `--config`/`--mailbox-root`；`buildPointerText` 用 `targetFiles` 而非 `task_archived` 归档文件。
4. **短互斥锁、限流、接管与手动 CLI（含端到端 preload）**：
   - 路径无 `<watchStateDir>/mailbox-watch` 双重嵌套；空 `records/` 首次 push 不被 throttle；间隔内第二次真实 spawn 立即 `throttled`（自动路径 `maxWaitMs:0` 不等待）且不写本批记录；
     不同 `agent` 的 `inflight`/`ok` 记录**不互相限流**；`skip` 与预检失败 `failed`（`lastSpawnAt` 沿用前值）在无历史 spawn 时不产生限流；
     可解析但缺 `agent`/`mode` 的 JSON（如 `{}`、`null`、数组）与损坏 JSON 一样按 `mtimeMs` 保守计入限流；预检失败覆盖刚写的 `ok` 后 `lastSpawnAt` 字段保留原 spawn 时间使紧接的真实 spawn 仍被限流。
   - **短互斥锁交错测试（用 `hooks`/`fsImpl` 注入，仿 `acquireWatchLock` 测试手法）**：
     a) 锁创建后读回验证 `token` 一致；锁文件全程无半写态（模拟并发在写临时文件与 `linkSync` 之间读根锁 → 根锁 `ENOENT` 或完整 JSON，绝不出现空文件）；
     b) 预置一个不可解析的锁文件 → `acquirePushMutex` 返回 `{ ok:false, reason:'lock_corrupt' }` 且**该锁文件字节不变**（绝不删除）；
     c) **陈旧锁并发接管只一个赢家**：预置 `at = now - 60_000` 的陈旧锁（token T0），两个模拟竞争者同时进入接管——在 `renameSync` 前用 `hooks` 交错让 B 先接管建自己的新锁（token T1）再放行 A：
        A `rename` 移走的若是 B 的新锁（token T1 ≠ T0）→ A 必须 `linkSync` 归位并返回 `{ ok:false }`、不删 T1；最终 `push.lock` 里有效锁 token 唯一且 T1 未被误删（无 ABA 双持有）；
     d) 释放时 token 不符不删他人新锁（同样隔离归位）；接管/释放中隔离副本本身不可解析时保留 orphan 不 `rmSync`；
     e) **临时文件与非 `EEXIST` 失败及标记闭环（含 `acquirePushMutex` never-throw 测试）**：连续多次 `EEXIST` 尝试后临时目录下无 `*.tmp.*` 残留（`finally` 清理）；注入 `linkSync` 抛 `EPERM`/`ENOTSUP`（非 `EEXIST`）→ 立即返回 `{ ok:false, reason:'lock_error' }`、不重试空转、stderr 含 `WAKE_LOCK_LINK_FAILED`、**写入 `wake/wake-lock-error.json` 标记文件**、绝不回退创建非原子锁；随后 doctor 只读检查报 `WAKE_LOCK_UNSUPPORTED` warning（单条不重复）；再解除注入让 `acquirePushMutex` 成功取锁一次 → 标记文件被自动删除、重跑 doctor `WAKE_LOCK_UNSUPPORTED` 消失；注入接管 `renameSync` 抛 `EPERM`/`EBUSY` → 返回 `lock_busy`（预算内可重试），而 `linkSync` 非 `EEXIST` 仍 `lock_error` 不重试；**额外注入写临时文件 `writeFileSync`/`openSync` 抛 `ENOSPC`** → `acquirePushMutex` 本身不抛而返回 `{ ok:false, reason:'lock_error' }` 且 `.tmp` 文件零残留，手动 `wake` 遇到该注入时输出 `{ status:'throttled', reason:'lock_error' }`（exit 0 契约 JSON）；自动 push 锁内写 `inflight` 的 `renameSync` 抛错 → 返回 `write_failed` 动作、放锁、`saveMergeKeep` 保留压制表且审计写 `result:'failed'` 带 `errorCode` 一行；
     f) 损坏锁返回 `{ ok:false, reason:'lock_corrupt' }` 时手动 `wake` CLI 返回 `{ status:'throttled', reason:'lock_corrupt' }`（exit 0）；真实限流返回 `reason:'min_interval'`（断言枚举四值内）。
   - 手动锁内顺序断言：成功 `pushed` 后**立即**（不等待）再调手动 `wake` → 返回 `already_pushed`（不是 `throttled`）；并发两手动（preload `'slow'` 延迟 200ms，手动初始锁 `maxWaitMs:150`）→
     preload 日志行数**恰为 1**，另一返回值 ∈ `in_progress | throttled | already_pushed`（`already_pushed` 覆盖高负载下第二进程晚于赢家提交才读到记录的情形；核心断言是日志恰 1 行、无双推，避免高负载 CI 抖动；常规负载下应得 `in_progress`）；
     预置 `status:'failed'` 记录（其 `spawnAt` 显式设为 `now - minIntervalMs - 1000` 或测试 `minIntervalMs:0`，保证已过限流窗口）→ 手动无 `--force` 返回 `pushed` 且记录 `ok`；
     预置 `ok` 超 `ackRetryMs` 窗口但在 `minIntervalMs` 内（显式传 `--ack-retry-ms 5000` 与配置 `minIntervalMs:60000`，因默认 `ackRetryMs:60000 ≥ minIntervalMs` 下该组合本不可达）→ 返回 `throttled`；
     `--force` 越过 `already_pushed` 但不越过 `minIntervalMs`；预置陈旧 `inflight` / 损坏 JSON / `skip` 记录 → 手动 `wake` 均可重推 `pushed`；手动全程不写 suppression（字节不变）；
     手动在锁外读 pending 与锁内重读之间模拟 worker 换成新批次 → 推送与记录针对**锁内新 `pending.id`**（可用注入 hook 在取锁后替换 state 文件验证）。
   - 预检失败手动 `wake` → 立即返回 `failed`（exit 1，`WAKE_BINARY_NOT_FOUND`）而非 `throttled`，且记录为 `failed` 且 `spawnAt:null`；随后立即修复二进制再调手动（不等限流窗口）→ 直接 `pushed`（证明预检失败 `failed` 不占真实 spawn 限流）。
   - **接管与晚到旧尝试测试（进程内 + 注入延迟 runner）**：尝试 A 写 `inflight(attemptId1)` 后 runner 延迟返回（记录 `spawnAt` 先拨老模拟陈旧接管）；
     尝试 B 接管写 `attemptId2` 并先提交 `ok(attemptId2)` → A 随后 rc=0 返回 → A 的 `completePushAttempt` 返回 `{ committed:false, reason:'attempt_superseded' }`、记录仍 `ok(attemptId2)`；
     手动 A 输出 `in_progress` + `reason:'attempt_superseded'`（exit 0）非 `pushed`；另注入完成锁持续被占使两次 `completePushAttempt` 均 500ms 超时 → 手动返回 `in_progress` + `reason:'commit_deferred'`（exit 0）、审计含 `commit_deferred`（非 `superseded`）；自动未提交时不 `saveReplace` 而 `saveMergeKeep`。
   - **锁内抛错 `finally` 释放与异常归一输出测试（覆盖 `completePushAttempt` 与手动 CLI 全路径）**：
     ① 手动 `wake` 锁内写 `inflight` 记录 `renameSync` 注入抛错（经 `fsImpl` 注入）→ `push.lock` 已释放（文件不存在）且 CLI **stdout 输出可解析 JSON `{status:'failed', code:...}`、exit 1**（不是顶层无 JSON 异常）；
     ② `completePushAttempt` 锁内写记录 `tmp+rename` 注入抛错 → 函数**不向外抛**而返回 `{ committed:false, reason:'commit_error' }`、记录保持 `inflight`、`push.lock` 已释放：手动路径第一次遇此返回后自动重调一次仍失败 → CLI 输出 `{status:'in_progress', reason:'commit_deferred'}` exit 0（审计含 `commit_deferred`）；自动路径走 `saveMergeKeep`（压制表保留）且审计写 `result:'commit_deferred'` 一行；
     ③ `completePushAttempt` 提交 `!ok`（`failed`）后清理后继 `skip` 记录块注入 `readPendingStateSync` 抛 `WATCH_STATE_CORRUPT`（构造坏 state）→ 清理异常被 best-effort 吞掉只打 stderr `WAKE_SKIP_CLEANUP_FAILED` 告警，**函数仍返回 `{ committed:true, ok:false }`** 且不破坏已写 `failed` 记录，手动正常输出 `status:'failed'`（code `WAKE_SPAWN_FAILED`）；
     ④ 自动 `skip` 分支 `saveReplace` 成功但写 `skip` 记录 `renameSync` 注入抛错 → `okSup` 被置 false，锁已释放，审计写 `result:'failed'`（附 `WAKE_SKIP_RECORD_WRITE_FAILED`）而不抛错；⑤ 自动 `skip` 分支 `saveReplace` 本身写压制表失败返回 `false` → **不写 `skip` 记录**（记录文件不存在，下次重投仍会重试保存）且 stderr 含 `WAKE_SUPPRESSION_WRITE_FAILED`；所有手动用例额外断言 `push.lock` 均已释放。
   - 真实子进程失败/超时 e2e：preload `FAKE_MODE='fail'` → 手动 `failed` exit 1 `WAKE_SPAWN_FAILED` 且记录 `failed`；`FAKE_MODE='hang'`（`Atomics.wait`）且 `timeoutMs:1000` → 记录 `failed` `errorCode:'WAKE_TIMEOUT'`、手动 exit 1；
     preload 日志不含任何 `argv[1]` 为 `mailbox-watch.mjs` 的行。
   - `nothing_pending`/`WAKE_NOT_CONFIGURED`/`skipped WAKE_STOPPED`（按表 exit）；`status --force`/`pending --force` → `WATCH_BAD_ARGS`；
     `wait` 对 push/manual 首行返回 `WATCH_WAIT_NOT_EXPECTED`（即使 `--after-sequence bad` 或 stop 存在）；手动删除当前 `pending` 的 `records/<id>.json` 后触发 `isRetry` → 补推至多 1 次并重建记录，再次重投 0 spawn（验证外部删档不风暴）。
5. **argv 与 runner**：默认 argv 精确 `['queue','--thread',id,'--message',text]`（无 `--resume`）；`extraArgs` 原序末尾；特殊字符作为单 argv 元素且 `shell===false`、`windowsHide===true`；
   用 fake child EventEmitter 测 runner：① `exit(0)` 先于 `close` 且 `close` 延迟超 `timeoutMs`（如 `exit` 在 `timeoutMs - 100ms` 发出、`close` 永不发）→ 定时器回调见 `exited=true` 不误置 `timedOut`，500ms drain 后以 `{ rc:0, timedOut:false }` 结束（映射 `ok`，不误判 `WAKE_TIMEOUT`）；② 孙子继承管道导致 `close` 悬挂 → 500ms drain 销毁 stdio 后 resolve；③ 拆两子情形：a) `timeoutMs` 到点 `kill` 后子进程发了 `exit(code=null)` 但 `close` 不发（管道被占）→ 500ms drain 定时器以 `{ rc:null, timedOut:true }` 结束（`errorCode` 映射为 `WAKE_TIMEOUT` 而非 `WAKE_SPAWN_FAILED`）；b) `kill` 后连 `exit` 也不发 → `timeoutMs + 2000ms` 硬兜底以 `{ rc:null, timedOut:true }` resolve；两子情形均验证后续迟到事件不二次 settle。
6. **二进制解析与线程预检（全临时目录 + 注入 env/fsImpl）**：覆盖 §4.1 全部 5 个源顺序、显式无效不回退、单/双引号 `config.toml` 反转义、PATH 只有 `codex.cmd` 跳过含指引、MSIX 优先于用户 bin、
   MSIX 根 EPERM 捕获落源 5、MSIX 多版本数值降序与 `neutral`/`~`/非本机架构排除、0 字节与非 MZ 排除、MZ 读取 `EACCES` 放行备注、全失败 `tried` 完整；
   §4.2 索引命中/>16MB 降级、`sessions` 年/月/日深度边界、`archived_sessions` 平铺命中、guardian 新 mtime 诱饵不选、缺失 `found:false` 拒推。
7. **init / AGENTS / 模板 / 手册 / 发布一致性**：
   - `init` 重跑保留 `wake`；改 `wake` 重跑 `init` 更新 AGENTS；`agentsSection` 与 `computeWakePlan(config)`（均已 `export`）确定性断言：
     (a) 构造两份全仓配置 C1/C2：固定本机段与 `answers/scriptRel/scopeRel/machineId/roadmap` 相同，只改其它机器段非类别字段（如 `title`、同类别 `threadId` 或 `session-wait`↔省略 `wake`）→ 先断言 `computeWakePlan(C1)` 与 `computeWakePlan(C2)` 深相等，再用各自 `computeWakePlan` 结果传给 `agentsSection` 断言输出逐字节相同（非空断言）；
     (b) 相同 `scriptRel`/`roadmap` 输入、同一含 push 的全仓名册，模拟两台不同 `machineId`/`scopeRel` 本机输入调用 `agentsSection` → 各自输出的 `### 监控布防` 到 `### 任务与交付` 之间小节文本**逐字节相同**；
     远端段从无 push 改为 `codex-queue` 时，两台机器生成的该小节同步变为同一分层文案。
   - push/manual 全组合过 `assertConciseAgentsSection`（≤50 行/≤4500 字节）与关键规则子串；`wakePlan` 全 false 与 v0.5.0 逐字节相同；`nextActions` 分层。
   - 跑通未放宽的锁：`integration-review.test.mjs:918-920`（150–220 行不改）、`:944-975`（onboarding 必留子串全在）；按 §5.2 同步 `:748-775` 必要正则；
     `watcher-review.test.mjs:934-943`、`:945-964`、`:966-1029` 不改且通过；`ensurePassiveHint` 新测试覆盖 push/manual。
   - **发布一致性**：新增顶层 `test(`/`check(` 同步 `scripts/test/smoke.mjs:40` `EXPECTED_CHECKS` 与 README 徽章、验证表四行、`# N 例`、正文计数，保 `integration-review.test.mjs:1546-1584` 通过。

## 8. 发布门禁

遵循仓库既有规则（`memory/rules/atw-review-until-closed-before-release` 与 `macos-ci-required-for-release`）：
设计稿经原三位独立评审 `resume` 复审至全部明确「无未闭合项」；实现完成后对代码 diff 再走独立 sub 评审并 `resume` 复审至无未闭合项；
本地四套件（smoke / lifecycle / watcher / integration）全绿且 README 计数自洽；GitHub macOS CI 通过后随下一正式版本发布。

## 附：v0.7.0 指针与信息契约变更注记

- **push 指针最小化**：唤醒文本改为「唤醒头 `[agentTeamWork 新任务推送]` + 完整 `notificationId` 与批次 `sequence` + 一行可执行 `pending` 命令（含 `--work-root`/`--state-dir`/非默认 `--config`/`--mailbox-root` 透传）+ 至多一行极短提醒」；任务书路径列表不再列在指针中，改由 `pending` 返回的事件 `file` 获取。
- **成员侧闭环**：由「读任务书 → `pending`」改为「先运行 `pending`（推荐 `pending --brief`，需完整字段用 `pending`）→ 读任务书全文 → 保存计划 → `ack --notification <完整id>` → 施工 → 原子报告到主仓 `report/` → 结束回合不挂 `wait`」；v0.6.0 指针里的 empty 重试（双格式）、`superseded`/`already_acknowledged`、执行顺序与「不挂 `wait`」规则已完整迁入 `docs/protocol.md` §5。
- **默认文本紧凑化**：`formatMailboxEvent` 默认输出改为紧凑重排（异常/取消在前、去 64 位 hash、结构化 `next: ack=<id>|none wait_after=<seq>`）；`pending --brief`、`ensure.nextAction`、`status.lastAck` 为新增增量能力；`chain-status`/`doctor` 默认文本即紧凑视图，全量用 `--json`（`--json` 默认全量不变）。
- 现行契约以 `docs/protocol.md` 与 `docs/anti-accumulation-design.md` 为准；本文档 §3/§4 的 v0.6.0 指针模板与成员闭环顺序保留作历史记录。

## 附：v0.7.1 泛化推送后端与探测选层变更注记

- **驱动白名单与 `backend` 事实源**：§1.1 的 `WAKE_KIND_META.backend` 自 v0.7.1 起成为驱动注册表查找事实源（`scripts/lib/wake-drivers.mjs` 的 `WAKE_DRIVERS`/`getWakeDriverForKind`，内置白名单仅 `codex-queue` 与 `command-argv`，不加载用户任意 JS）；`codex-queue` 向后兼容不变，`command-argv` 复用 `push` 全部护栏（`category:'push'`、`waitExpected:false`、`shell:false`、账本去重/限流/短锁/压制接棒与 `pending`/`ack` 流程），并受显式绝对 `binaryPath`、`argvTemplate`（`2..24` 元素、`{threadId}`/`{message}` 各恰 1 个）、`extraArgs` 仅 `-` 开头且不覆盖模板静态 flag、大小写敏感 token `threadId` 与按规范化 `binaryPath`+`threadId` 判重等强约束限制。
- **§6 裁剪项解除**：§6「不做 `command-argv` 通用占位符后端」自 v0.7.1 起在**强约束受控白名单驱动**前提下解除开放（不做任意 argv 模板执行/任意 JS 驱动）；以下继续不做：`codex app-server` JSON-RPC、`remote-control`、Stop hook、机器级 `wake` 默认、主脑 push（push 仍仅 `task` 模式 `executor`）、`subagent` wake。
- **探测与显式选层**：新增 `mailbox-watch.mjs probe-wake`（严格只读选层探测，不发试推、不改名册、不写任何文件/目录/锁，稳定无时间戳 JSON，输出各本机 executor 的 `current`/`runtime`/`health`/`switchPreview`/`capabilities`/`advisory`，`keepCurrent` 恒 `true`）与 `bind-wake`（主脑显式绑定/切层：只改 flat `agents` 或联邦本机机器段 `machines[i].agents`，`config-bind.lock` + 身份 `push.lock` 固定锁序、锁内重读重建防丢更新、共享切换互锁、运行 worker 涉及 push 切换须 `--restart` 先停后写再启、与 `init` 同函数同源同步 AGENTS 核心/治理段、失败回滚与恢复规则）。push 失败不自动降级挂 `wait`，worker 不自动升降层，端点须成员自报 `threadId` 不按最新文件猜。
- **运行与可观测性增量**：`runWakeHook`/`executeManualWake` 增加磁盘 `agent.wake` 与内存规范化值一致性兜底（`config_changed`/`WAKE_CONFIG_CHANGED`，不写账本记录、不改压制、不 spawn）；`doctor --json` 的 push `wake` 摘要只增 `targetCheck`/`targetVerified` 两键、`WATCH_UNEXPECTED_WAIT` 对 push 用实际 `kind` 展示；安装运行文件新增 `scripts/lib/wake-drivers.mjs`（旧安装副本升级需重跑 `init`）。
- 现行契约以 `docs/protocol.md` 与 `docs/wake-backend-generalization-design.md` 为准；本文档 §1.1、§6 及其余历史正文保留作 v0.6.0/v0.7.0 历史记录。
