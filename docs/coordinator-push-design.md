# v0.8.0 设计契约：主脑（report 域）主动推送唤醒与初始化提前选信道

- 状态：v1.2 定稿（三位独立设计评审 D1 `agent-35`、D2 `agent-34`、D3 `agent-33` 均明确「未闭合项：0 个，无未闭合项」）
- 目标版本：`0.8.0`（`scripts/init.mjs` `FRAMEWORK_VERSION = '0.8.0'`）
- 代码基线：HEAD `766b4c6`（下文 `文件:行号` 指该基线；实现时以语义锚点为准并校正引用）
- 前置演进注记修订：本文修订 `docs/wake-backend-generalization-design.md:33` 与 `docs/wake-channels-design.md` §6（含 `:732`、`:851`）中「不放开主脑 push」的历史非目标。自 v0.8.0 起，主脑 `coordinator`（`report` 域）在名册**显式声明** `wake.kind` 为已注册 push 驱动时可配置 push 唤醒；缺省仍为 `session-wait`，行为不变。

---

## 1. 背景、本机 Codex 实证与设计边界

### 1.1 业务痛点

- Codex 桌面版做主脑时，`session-wait` 无法跨回合叫醒：G10 实机反馈（`feedback/feedback-v0.5.0-codex-notification-channels-and-client-traits-sgxmb-20270101.md:29,38`）实测后台 PTY（`wait`）退出只注入 `<command_sessions>` 上下文事件，`turn_trigger` 仍为 `composer`，必须用户发话才开新回合；且单回合不结束循环挂 `wait` 会导致上下文膨胀与用户无法插话。
- v0.7.1 的 push（`codex-queue`/`command-argv`）仅允许 `role==='executor'`（`task` 域）；主脑 `report` 域只能 `session-wait` 或 `manual-pending`（人工轮询）。
- 初始化 Runbook（`docs/agent-onboarding.md`）当前在写盘前只检查主脑自身后台任务能力与「执行者载体」，未在初始化阶段决定各成员（含主脑）的 `wake` 信道；`init --answers` 的 `ANSWER_KEYS`（`scripts/init.mjs:1711-1715`）不含 `wake`。首次 `init` 默认全 `session-wait` 与非分层 AGENTS，事后再换 push 需要重写配置、重跑 `init` 同步 AGENTS 并停启 worker，且 Codex 会话可能先被误导去挂 `wait`。

### 1.2 本机 Codex 实测事实（MSIX `26.1218.14179.0` / `codex-cli 0.180.0-alpha.5.1`）

测试线程均已删除、`queue_1.sqlite` 队列清零、无残留进程；长期记忆 `memory/knowledge/codex-wake-channels-local-facts` 已存：

1. **空闲已加载线程 + 普通 `codex queue` 自动开新回合**：线程被 `app-server` 加载且空闲、`queue_1.sqlite` 该线程队列为空时，外部 `codex queue --thread <UUID> --message <文本>`（无 `--resume`/`--remote`）数秒内自动消费队列并开启回合，rollout `task_started` 的 `payload.turn_attribution.turn_trigger === 'queue'`。
2. **忙时入队不 steer；裸 app-server 中断回合后不自动排空队列**：回合 `inProgress` 时外部 `codex queue` 只写入 `queue_1.sqlite`（不插入当前回合 item、不开新 `turn/started`，尽管本机 `[desktop] followUpQueueMode = "steer"`）；`turn/interrupt` 后观察 15s，裸 app-server 未自动消费该队列项；队列已有积压时 `thread/resume` 与后续普通 `codex queue` 也不自动消费积压。结论：
   - 外部推送不会强插主脑正在合入的回合（对合入安全有利）；
   - 「CLI 退出码 0 入队成功」≠「已开启新回合」。启用 `codex-queue` 的前置条件必须写明：**Codex 桌面版运行中、目标线程已加载、该线程 Codex 队列无历史积压**。
3. **单 active writer 互斥**：同一 `threadId` 被进程 A 加载后，进程 B `thread/resume` 报 `-32600: thread <id> already has an active writer`。桌面端持有主脑线程时，外部不能另起 app-server 进程直连 `turn/start` / `thread/queue/*`；`codex queue` 经共享队列由持锁进程消费是正确桥梁。
4. **`codex queue --resume` 假成功**：无本地 daemon 时 stderr 打印 `Warning: message was queued, but could not resume thread <id>: start a local daemon or specify a server with --remote`（该 Warning 是 stderr 末尾行，约 150–160 字符），**退出码仍为 0**，消息留队列不开回合。`wake.mjs` 的 `createDefaultRunner` 已把字段 `stderrTail`（非空才返回该键，保留末尾 4096 字符，`wake.mjs:1296,1315-1320`）放入结果，足以容纳该 Warning。
5. **Windows 托管 daemon 与 Stop hook 不适配**：`app-server daemon start` 拒绝 elevated 终端启动，托管包本机未预装需联网下载；`Stop` hook 只在回合结束触发，无法叫醒 idle 主脑。
6. **身份与预检事实**：`precheckCodexThread` 对本机新线程 4/4 `found:true`（`session_index.jsonl` 或 `sessions/` rollout）。主脑 `report` 身份禁止 CLI `--agent`/环境变量指定（`mailbox-watch.mjs:180-184` → `WATCH_BAD_ARGS`）。`--mode` 在全局 `KNOWN_FLAGS`（`mailbox-watch.mjs:1777-1782`），`wake --mode report` 不触发 `WATCH_BAD_ARGS`；`--force` 仅 `wake` 允许（`:1809-1811`）。
7. **`pending`/`status` 数据源**：`pending`/`status` 只读 `state.pendingNotification`（`mailbox-watch.mjs:3885,3893`），不会把 outbox 里 `ackRequired:false` 的通知文件捞为待办。

### 1.3 未验证边界（如实披露）

探索时本机代理 `127.0.0.1:19828` 未监听、模型 API 超时。上述实验验证到「入队/消费 → 真实开启模型回合 `turn/started` → rollout `turn_trigger` 归因」（随后立即 `turn/interrupt`），**未验证模型真实生成文本并完成完整 `pending`/`ack` 复审**；Codex 桌面 GUI 在**自然回合完成**后对排队项的自动排空行为也未在真实窗口实测。设计在文档中如实标注此前提，发版前若本机代理恢复再做真机受控验收，并在交付总结如实汇报验证结果。

---

## 2. 评审汇总与裁决（第一轮三路元评审 + 第一轮设计评审）

- 前置元评审 M1/M2/M3 的关键采纳点：白名单同构覆盖 `new_report/report_appended/report_reopened`；节流不落盘记录；`cancel_requested`（执行者取消回执）需推主脑复核归档；异常事件 `abnormal:true` 需推；`bind-wake`/`probe-wake` 本版维持 executor-only；不与 SGXMB 模板/告警反馈混车（遵循 `atw-high-level-optimization-review`）。
- 第一轮设计评审 D1（`agent-35`）、D2（`agent-34`）、D3（`agent-33`）意见的裁决（全部已落实到下文精确条款）：
  - **采纳 D1 P0-1/P0-2**：用统一 `persistSuppression` 包装覆盖 `runWakeHookInner` 全部 **8 处** suppression 写点（`wake.mjs:1533,1606,1728,1748,1762,1831,1848,1866`）与读点（`:1470`）；report 下 `persistSuppression` 直接返回 `true` 不写文件，确保 skip 分支 `okSup=true` 正常写 `skip` 记录。
  - **采纳 D1 P0-3 精神但用更安全的零 `mailbox-snapshot.mjs` 改法**：免 ack 谓词与决策共用 `isReportActionableEvent`，只对**`!previousPending` 且全部 `freshEvents` 非动作事件**的新批次在 worker 调 `confirm({ requireAck:false })` 并跳过 `runWakeHook`——因 `previousPending` 为空，绝无旧 pending 可被吞掉，**完全不改 `mailbox-snapshot.mjs` 的 `confirm`**。正常流程主脑先 `ack` 再归档，`report_archived` 产生时 `pending` 已清空，恰好命中免 ack；异常未先 ack 而直接归档的边界（`previousPending` 非空）按普通 skip 路径处理并在协议写明恢复方式（见 §4.3）。
  - **否决 D1 改 `wake.mjs:1493` 让 `failed` 可自动重试**：`watcher-review.test.mjs:5122-5143` 明确锁定 `failed` 记录 `isRetry` 外层短路不风暴。本版保持 `:1478-1495` 完全不动。
  - **采纳 D1 P1-1 / P1-2 / P1-3**：`wake` 变量从名册记录兜底 `?? {}` 防 `options.agent` 对象无 `wake` 时 TypeError；`resumeRejected` 仅在 `rc===0 && !timedOut && !spawnError` 成立时判定；`stderrTail` 契约写死 4096 尾字符（不改 `createDefaultRunner` 返回键，避免深相等断言风险）。
  - **采纳 D1 P2-2 遗留 wait 修正**：修正「不会经 wait 送出」表述——新 `wait` 被 `WATCH_WAIT_NOT_EXPECTED` 拒绝，但切换前已启动的旧 `wait` 循环不复查配置、可能交付 `ackRequired:false` 通知；换层 SOP 必须先确认无遗留 `wait`。
  - **采纳 D2 P0-1**：`answers.wake` 目标段定位不依赖 `target.segmentIndex`（fresh/join 为 `-1`），按 `nextRaw` 形状 + `finalMachineId` 定位。
  - **采纳 D2 P1-1/P1-2/P2-1/P2-2**：`--plan` 可见性（`publicAnswers` 条件键、变更时 `rosterAction` 置 `'merged'`）；`wake` 回填规范化值落盘；key 用 `AGENT_ID_RE` 校验、克隆用 `cloneRaw`；错误通道明确区分 `INIT_BAD_ANSWERS` 硬错与 `INIT_CONFIG_INVALID` blocker。
  - **采纳 D2/D3 P0 AGENTS 行数顶格**：分层段当前恰好 38 行（上限 38），主脑 push 句**只在 `:720`（`身份与命令` bullet）行尾同行追加、不换行**。
  - **采纳 D3 测试/文档硬约束清单**：补全版本硬编码测试位置；`command-argv` 假二进制非空规则；preload `queue` basename 守卫与 `-e` 陷阱规避；README 2 处 `项端到端测试`；Runbook 全文禁 `--force` 与禁词清单、首个 JSON 块禁 `<`；补齐设计原缺失的 §6.4 换层 SOP 节。

---

## 3. 版本与范围

### 3.1 本版做（v0.8.0）

1. `coordinator` 在 `report` 域允许 `codex-queue` 与 `command-argv` push（`subagent` 仍禁配任何 `wake`；`executor` 仍仅 task push；push `threadId` 仍全仓唯一）。
2. report worker 投递后自动 push（统一走 `resolveWakeKind`）；新增纯函数 `isReportActionableEvent`、`isReportNonActionableDelivery`、`decideReportAutoWake`；report 三行指针（无 `--agent`）；无旧 pending 的非动作新批次免 ack 不推。
3. 手动补推：主树 cwd 不带 `--agent` 执行 `wake --mode report`（含 `--force` 既有语义）；`executeManualWake` 放开 report push；`doctor` 对 report 身份的补推提示给无 `--agent` 的命令。
4. `init --answers` 支持可选顶层 `wake` 映射；首次 `init` 即写入规范化 `wake`、生成含主脑 push 规则的分层 AGENTS 与分流提示。
5. Runbook 写盘前一次决定主脑与成员信道并写入 `answers.wake`；`docs/agent-onboarding.md` 保持 150–220 行（目标 ≤218 行）。
6. `codex-queue` `--resume` stderr 假成功识别为 `failed` / `WAKE_RESUME_FAILED`。
7. `docs/protocol.md`、`templates/AGENTS.teamwork.md`、`CHANGELOG.md`、`README.md` 与两份历史 wake 设计文档顶部注记同步；`FRAMEWORK_VERSION` → `'0.8.0'`。

### 3.2 本版明确不做

- `bind-wake` / `probe-wake` 的 coordinator 目标支持（仍仅本机 executor：`bind-wake` 传主脑报 `WATCH_BAD_ARGS`；`probe-wake --agent <主脑>` 报 `WATCH_BAD_ARGS`；无 `--agent` 的 `probe-wake` 只列本机 executor 不含主脑）。
- Codex 托管 daemon、app-server 常驻 sidecar、`turn/start` 直连、`codex exec resume`、Stop hook、读 `queue_1.sqlite` 预检。
- SGXMB 反馈的模板小节吸收、`createWorktrees:false` 告警降噪、`extraTemplateSections`（列为后续候选，在交付总结向用户单独列出）。

---

## 4. 运行时精确契约

### 4.1 配置、`resolveWakeKind` 与单一事实源

- `scripts/lib/wake-drivers.mjs`：
  - `validateCodexQueueWake`（`:145`）与 `validateCommandArgvWake`（`:209`）：
    ```js
    if (role !== 'executor' && role !== 'coordinator') {
      throw configError(`${where}：${kind} 仅允许 role=executor 或 coordinator`);
    }
    ```
    注：`validateTeamworkConfig` 的 `validateWake`（`teamwork-config.mjs:160-162`）会先拦截 `subagent`（报 `subagent` 专属错误），因此新文案只在直接调用 `driver.validateConfig(..., 'subagent', ...)` 时触达——测试负例相应直接调 `driver.validateConfig`。
  - `normalizeComparableWake`（`:475-482`）保持传 `'executor'`，不改。
- `scripts/lib/teamwork-config.mjs`：
  - 注释 `:593` 同步更新为「report 主脑可显式 `manual-pending` 或已注册 push 驱动，其余为 `session-wait`」。
  - `resolveWakeKind`（`:594-610`）只改 `mode === 'report'` 分支：
    ```js
    if (mode === 'report') {
      if (record.role !== 'coordinator') return 'session-wait';
      const kind = record.wake?.kind;
      if (kind === 'manual-pending') return 'manual-pending';
      if (typeof kind === 'string' && WAKE_KIND_META[kind]?.category === 'push') return kind;
      return 'session-wait';
    }
    ```
    **契约明确**：`resolveWakeKind` 按 kind 元数据解析，不在此处重校验 `threadId` 是否存在/合法（字段合法性归 `validateTeamworkConfig`）——因此未校验 raw 配置中 coordinator 带 `{kind:'codex-queue'}` 也返回 `'codex-queue'`（与 task 分支 `:600-604` 行为一致）；`mode==='task'` 分支逐字不动。
  - `resolveWaitExpected` 不改（report push 自动 `false`）。

### 4.2 共享谓词、`decideReportAutoWake` 与 `runWakeHookInner`

在 `scripts/lib/wake.mjs`（`decideAutoWake` 附近）新增导出：

```js
const REPORT_WAKE_WORK_ACTIONS = Object.freeze([
  'new_report', 'report_appended', 'report_reopened', 'report_updated', 'report_rework',
]);

export function isReportActionableEvent(item) {
  return Boolean(item && (
    REPORT_WAKE_WORK_ACTIONS.includes(item.action)
    || item.action === 'cancel_requested'
    || item.abnormal === true
  ));
}

export function isReportNonActionableDelivery(event) {
  const fresh = Array.isArray(event?.freshEvents) ? event.freshEvents : [];
  return Boolean(
    event && typeof event === 'object'
    && event.isRetry !== true
    && !event.previousPending
    && fresh.length > 0
    && fresh.every((item) => !isReportActionableEvent(item)),
  );
}

export function decideReportAutoWake({ event, previousHasRecord = true } = {}) {
  const allEvents = Array.isArray(event?.events) ? event.events : [];
  const freshEvents = Array.isArray(event?.freshEvents) ? event.freshEvents : [];
  const srcEvents = (event?.previousPending && previousHasRecord === true) ? freshEvents : allEvents;
  const shouldPush = srcEvents.some(isReportActionableEvent);
  return shouldPush
    ? { decision: 'push', reason: 'report_work', targetFiles: [], nextSuppressionEntries: [] }
    : { decision: 'skip', reason: 'report_no_actionable_event', targetFiles: [], nextSuppressionEntries: [] };
}
```

`runWakeHookInner`（`wake.mjs:1419-1885`）精确改法：

1. **`:1429-1438`（`agentRecord` / `wake` / `kind` / 门）**：
   - `agentRecord` 解析保持原逻辑；在其后定义 `const effectiveWake = (agentRecord?.wake ?? (config ? agentById(config, agentId)?.wake : null)) ?? {};`（**消除 `options.agent` 为无 `wake` 对象时的 TypeError**；下文所有原读 `wake.timeoutMs`/`wake.minIntervalMs`/`wake.extraArgs`/`wake.threadId`/`wake.binaryPath` 及 `buildArgv({...wake, ...})`/`buildPointerText`/`wake` 传给 stale 检查的位置统一改用 `effectiveWake`，或直接将原变量命名为 `const wake = ... ?? {};` 替换原 `const wake = agentRecord?.wake ?? null;`——**定稿直接复用原名 `const wake = (agentRecord?.wake ?? (config ? agentById(config, agentId)?.wake : null)) ?? {};`**）。
   - `const kind = config ? resolveWakeKind(config, mode, agentId) : (wake.kind || 'session-wait');`（`wake` 已保证非 null）。
   - 门：`if (WAKE_KIND_META[kind]?.category !== 'push') return { result: 'ignored', reason: 'not_push' };`（去掉 `mode !== 'task'`）。注意 `:1623` 的 `isDiskWakeConfigStaleSync`（调用点 `wake.mjs:1627`）传 `wakeFallback: wake`（现在是非 null 对象 `{}` 或真实 wake）：已核实 `{}` 与 `null` 经 `normalizeComparableWake` 都归一为 `{kind:'session-wait'}`，且 push 分支名册记录存在时走 `memAgent.wake`，行为一致无漂移。
2. **suppression 读与 8 处写的统一包装（report 完全不读不写 suppression 文件）**：
   - `:1470-1471` 替换为：
     ```js
     const suppression = mode === 'task'
       ? readSuppressionEntries(watchStateDir, mode, agentId, { fsImpl })
       : { entries: [], corrupt: false };
     ```
     （`suppression.corrupt` 在 `:1472`/`:1505` 引用恒有定义，无 ReferenceError。）
   - 在 `oldSuppression` 定义后加局部 helper：
     ```js
     const persistSuppression = (replace, nextList) => {
       if (mode !== 'task') return true;
       return replace
         ? saveReplace(watchStateDir, mode, agentId, nextList, { fsImpl })
         : saveMergeKeep(watchStateDir, mode, agentId, oldSuppression, nextList, { fsImpl });
     };
     ```
   - 全部 8 处统一替换（实现时 grep `runWakeHookInner` 函数体内 `saveReplace(`/`saveMergeKeep(` 确认恰好 8 处、函数体外 `executeManualWakeInner` 不写 suppression）：
     - `:1533`：`let okSup = persistSuppression(true, decision.nextSuppressionEntries);`（report 返回 `true` → 正常进入 `if (okSup)` 写 `status:'skip'` 记录，不会因 suppression 未写而误走 `skip_failed`；仅当 skip 记录本身写盘失败时才按既有逻辑报 `WAKE_SKIP_RECORD_WRITE_FAILED`）。
     - `:1606`、`:1728`、`:1748`、`:1762`、`:1848`、`:1866`：`persistSuppression(false, decision.nextSuppressionEntries);`（返回值忽略处保持忽略）。
     - `:1831`（`res.committed && res.ok`）：`persistSuppression(true, decision.nextSuppressionEntries);`。
3. **决策分派（`:1500`）**：`const decision = mode === 'report' ? decideReportAutoWake({ event, previousHasRecord }) : decideAutoWake({ event, suppressionEntries: oldSuppression, now, previousHasRecord });`
4. **保持不动的契约**：
   - `:1478-1495` `currentHasRecord = existsSync(recordPath)` 与 `if (event.isRetry && currentHasRecord) return ... 'retry_already_recorded'` 完全不改。
   - `:1496` `no_fresh_events` 守卫不改。
   - 节流（`minIntervalMs` / `WAKE_LEDGER_UNREADABLE`）只写审计 `result:'throttled'`、**不落 records 文件**（因此未 ack 批次到期 `isRetry` 重投时 `currentHasRecord=false` 不短路，`previousHasRecord` 读 `previousPending` 记录为 false → `srcEvents=allEvents` 全量合并事件 → 过 `minIntervalMs` 后补推）。**注意真实重投事件的 `previousPending` 等于自身 `notificationId`（`mailbox-snapshot.mjs:1247-1249,1277`），不是 null**——协议文档写明这一点。
   - `decision.reason` / `decision.targetFiles` 在两个 report 返回分支都有定义，`:1581,1777,1845` 等使用点安全。

### 4.3 worker 投递段与免 ack（`mailbox-watch.mjs`）

- 文件顶部从 `./lib/wake.mjs` 的 import 块（`:68-80`）**增补 `isReportNonActionableDelivery`**。
- 替换 `:4318-4357` 块（保持 `watcher-review.test.mjs:5476-5490` 顺序守卫：起始锚 `\n      if (delivery) {\n`、结束锚 `\n      await sleepUnlessStopped(`；块内 `delivery.confirm` < `try {` < `runWakeHook(` < `rearmAfterRelease =` < `return 0;`；且**第一个 `delivery.confirm` 之前与 `if` 判断中均不得出现 `runWakeHook(` 字面量（含注释）**）：

  ```js
      if (delivery) {
        const output = wantJson
          ? JSON.stringify(delivery.event, null, 2)
          : formatMailboxEvent(delivery.event);
        await writeOutput(output);
        const deliveryAgent = agentById(config, agent);
        const deliveryWakeKind = resolveWakeKind(config, mode, agent);
        const pushMode = WAKE_KIND_META[deliveryWakeKind]?.category === 'push';
        const noWorkFreeAck = pushMode && mode === 'report' && isReportNonActionableDelivery(delivery.event);
        await delivery.confirm({ requireAck: !noWorkFreeAck });
        if (pushMode && !noWorkFreeAck) {
          const rawConfigArg = arg(args, 'config', null);
          const rawMailboxRootArg = arg(args, 'mailbox-root', null);
          const wake = deliveryAgent?.wake ?? {};
          try {
            await runWakeHook({
              config,
              agent,
              mode,
              event: delivery.event,
              mainRoot,
              watchStateDir: stateDir,
              workRoot: context.workRoot,
              ackRetryMs,
              stopFilePath: stopPathFor(stateDir, mode, agent),
              stateFilePath: statePathFor(stateDir, mode, agent),
              watchScriptAbsPosix: WATCH_SCRIPT_ABS_POSIX,
              passthrough: {
                configAbs: rawConfigArg ? toPosix(path.resolve(rawConfigArg)) : null,
                mailboxRootOverrideAbs: rawMailboxRootArg ? toPosix(path.resolve(rawMailboxRootArg)) : null,
              },
              runner: createDefaultRunner(),
              timeoutMs: wake.timeoutMs,
              minIntervalMs: wake.minIntervalMs,
              extraArgs: wake.extraArgs,
              threadId: wake.threadId,
              binaryPath: wake.binaryPath,
            });
          } catch { /* runWakeHook 内部已全 catch，此处双保险 */ }
        }
        rearmAfterRelease = autoRearm && !(await stopRequested(stateDir, mode, agent));
        return 0;
      }
  ```
  （注：`watcher-review.test.mjs:5483-5490` 若有 `block.indexOf('try {', iConfirm) < iHook` 断言，`try {` 在 `if` 内 `runWakeHook` 之前，满足。）

- 效果与边界（写进协议）：
  - `noWorkFreeAck` 为 true 时：`confirm({ requireAck:false })` 令 `state.pendingNotification = null`（原本 `previousPending` 为 null 即无旧 pending），`notifiedSnapshot` 推进至 `scan.retained`（当前保留快照，含活跃链、活跃 notices 与 problems），`state.sequence` 取 `max` 推进，outbox 写入 `ackRequired:false` 通知（作为序号最大文件保留兜底序号），不调用 `runWakeHook`；`rearmAfterRelease` 与 `return 0` 照常（worker `finally` 按既有逻辑 `spawnWatcher` 继任，持续监听后续报告）。
  - `pending`/`status` 只读 `pendingNotification`，不会把 outbox 的 `ackRequired:false` 文件捞为待办。
  - **遗留 `wait` 边界**：push 配置下新启动 `wait` 被 `WATCH_WAIT_NOT_EXPECTED` 拒绝；但**切换前已启动的旧 `wait` 循环不复查配置**，可能在 `pendingNotification===null` 时按 `isDeliverable`（`:4048-4067`）交付该 `ackRequired:false` 通知。因此启用/换层 push 前必须确认主脑旧 `wait` 已退出（`status.waitPresences` 无本主脑 alive 项；`doctor` 的 `WATCH_UNEXPECTED_WAIT` 在残留期间持续 warning）。
  - **非典型「未 ack 先归档」边界**：若主脑未 ack P1（`previousPending` 非空）就归档产生纯归档 P2，P2 走 `requireAck:true`：当 P1 记录为 `ok`/`skip`/新鲜 `inflight`（`previousHasRecord:true`）时 `srcEvents=freshEvents` → 决策 `skip` 落 `skip` 记录，`pending` 保持至下次可推批次 supersede、主脑手动 `ack`、或主脑显式运行手动 `wake --mode report`（`already_pushed` 只认 `ok`，`skip` 记录不挡手动补推，此时会推送该 pending 指针）清理；若 P1 记录缺失/`failed`/过期 `inflight`（`previousHasRecord:false`），则 `srcEvents=allEvents` 合并补推（把未确认工作与新事件一起补推，不落 skip）。协议写明主脑纪律为「先 `ack` 再合入归档」。

### 4.4 `buildPointerText`（`wake.mjs:1371`）

新增可选参数 `mode = 'task'`：

- `mode !== 'report'`（task）：输出与 HEAD 逐字节相同的原 3 行（`[agentTeamWork 新任务推送] id=... seq=...`、`node "..." pending --mode task --agent <id> --state-dir "..." --work-root "..."<passthrough>`、`以 pending 输出为准，按 AGENTS 流程 ack 后施工交报告。`）。保护 `watcher-review.test.mjs:4177-4183,7463-7542,4179` 等精确断言。
- `mode === 'report'` 输出恰好 3 行：
  1. ``[agentTeamWork 新报告推送] id=${notificationId || '-'} seq=${seq}``
  2. ``node "${script}" pending --mode report --state-dir "${stateDirPosix}" --work-root "${workRoot}"${passthrough}``（**不含 `--agent`**；调用方传入 `workRootPosix` 在 report 路径恒为 `toPosixPath(mainRoot || workRoot)`）
  3. `以 pending 输出为准，按 AGENTS 流程 ack 后复审合入。`

`runWakeHookInner` 与 `executeManualWakeInner` 中所有 `buildPointerText` 调用都传 `mode` 与上述 `workRootPosix`（实现时 grep `buildPointerText(` 确认 `wake.mjs` 内两处调用点全部覆盖）。

### 4.5 手动补推 `wake` 与 `executeManualWake`

- `scripts/mailbox-watch.mjs:4148-4153`：
  - `wakeKind` 仍 `resolveWakeKind(config, mode, agent)`；守卫改为 `if (WAKE_KIND_META[wakeKind]?.category !== 'push')`；`fail('WAKE_NOT_CONFIGURED', `${agent}（mode=${mode}）未配置可推送的 wake 通道（需要 task 执行者或 report 主脑配置 push 驱动（codex-queue / command-argv））`)`（文案同时含 `codex-queue` 与 `command-argv`，满足 `watcher-review.test.mjs:8882-8884` 必留子串）。
  - 主脑在主树 cwd 运行 `node <script> wake --mode report`（不传 `--agent`，由 `main-tree` 解析主脑）；传 `--agent <主脑>` 仍 `WATCH_BAD_ARGS`。
- `scripts/lib/wake.mjs` `executeManualWakeInner`：
  - `:1971-1972` 改为 `const wake = (agentRecord?.wake ?? (config ? agentById(config, agentId)?.wake : null)) ?? {};` 与 `const kind = config ? resolveWakeKind(config, mode, agentId) : (wake.kind || 'session-wait');`。
  - `notConfiguredResult` 的 stderrMessage 改为 `` `watch_error=WAKE_NOT_CONFIGURED: 该身份未配置可推送的 wake 通道（需要 task 执行者或 report 主脑配置 push 驱动（codex-queue / command-argv））` ``。
  - `:2005` 门改为 `if (WAKE_KIND_META[kind]?.category !== 'push' || typeof agentId !== 'string')`。
  - `:2288-2290` `directory` 中 `'task'` 改为 `(mode === 'report' ? 'report' : 'task')`；`buildPointerText` 传 `mode` 与 report 对应的主仓 `workRootPosix`。
  - 既有语义明示（写入协议）：`--force` **只越过 `already_pushed`（`status==='ok'` 记录）**，不越过 `in_progress`、新鲜 `inflight`、`minIntervalMs` 节流、`config_changed` 与 stop；`already_pushed` 只认 `ok`（`skip` 记录不挡手动补推）；`already_pushed` 在 task 的行为不变。

### 4.6 `--resume` 假成功（`WAKE_RESUME_FAILED`）

- `runWakeHookInner`（`:1798-1804`）与 `executeManualWakeInner`（`:2310-2315`）构造 `outcome` 时传 `stderrTail: typeof result?.stderrTail === 'string' ? result.stderrTail : ''`（`catch` 分支 `stderrTail: ''`）。
- `completePushAttempt`（`:761-762`）改为：
  ```js
  const resumeRejected = outcome.rc === 0 && !outcome.timedOut && !outcome.spawnError
    && typeof outcome.stderrTail === 'string'
    && outcome.stderrTail.includes('could not resume thread');
  const ok = outcome.rc === 0 && !outcome.timedOut && !outcome.spawnError && !resumeRejected;
  const errorCode = resumeRejected
    ? 'WAKE_RESUME_FAILED'
    : (outcome.timedOut ? 'WAKE_TIMEOUT' : (!ok ? 'WAKE_SPAWN_FAILED' : null));
  ```
- `nextRecord` 保留 `rc: outcome.rc ?? null`（如实记录 0）与 `status:'failed'`、`errorCode:'WAKE_RESUME_FAILED'`；不落 `stderrTail` 全文（避免记录膨胀）。
- 手动 `emitFailed` 的 stderr 文案：`wake.mjs:2383` 附近生成 `watch_error=<code>: <message>`，若当前实现是 `watch_error=${code}: ${code}` 导致重复码，顺手把 message 参数传 `code === 'WAKE_RESUME_FAILED' ? 'codex queue --resume 未能恢复线程（消息仅入队未消费）' : (code)`（实现时先读 `:2375-2395` 按真实代码最小改，保证 `watch_error=WAKE_RESUME_FAILED` 前缀且 exit 1、`stdout` 为 `status:'failed'` JSON）。

---

## 5. `doctor` / `status` / `ensure` 与 `init` 契约

### 5.1 `doctor` / `status` / `ensure`

- `scripts/doctor.mjs`：
  - 身份循环 report 已用 `resolveWakeKind`（`:881`）与 `status --mode report`（无 `--agent`，`:884-885`），自动进入 push 分支（`push-armed`/`wake-blocked`/`push-failed`/`stopped`/`WATCH_UNEXPECTED_WAIT`/`WAKE_UNCONSUMED`）；`formatReport`（`:1275-1285`）无 `task` 硬编码，`doctor` 无 `fix` 字段（补推提示都在 issue `detail` 里）。
  - **文案改动只针对 report 身份、task 身份全部逐字节不变**：
    1. `:1007`（`WAKE_UNCONSUMED` detail）：`mode === 'report'` 时改为不含 `wake --agent` 的提示，**保留 `批次 ${pendingJson.id}` 片段**（与 task 诊断信息一致），如 `` `批次 ${pendingJson.id} 已推送超 10 分钟未确认消费（queued ≠ consumed；可在主树目录执行 mailbox-watch.mjs wake --mode report 补推）` ``——定稿要求含 `wake --mode report` 与 `pendingJson.id` 且**不含 `wake --agent`**（实现时先读 `:1000-1010` 上下文用最小替换保留原前缀）。
    2. `:990-991`（`WAKE_PUSH_FAILED` detail）：现有 `最近推送失败（${errorCode}）...` 原句保留，**仅在 `mode === 'report'` 时在末尾追加** `` `（补推：在主树目录执行 mailbox-watch.mjs wake --mode report，不带 agent 参数）` `` 或更简洁的 `` `；补推：主树执行 mailbox-watch.mjs wake --mode report` ``——统一用后者并同时满足「含 `wake --mode report`、不含 `wake --agent`」，不需要在文字里重复 `--agent`。task 分支 `:990-991` 保持原字符串逐字节不变。
  - `WAKE_UNCONSUMED` 保持 `severity:'info'`、10 分钟阈值、`summary.ok` 不变；`push-armed` 名字与 `armed` 布尔语义不改（文档定义其为「通道就绪」，不等于已保证开新回合）。
- `scripts/mailbox-watch.mjs`：
  - `status.wake`（`:3954`）自动返回 `{ kind, waitExpected:false }`。
  - `ensure` 的 `nextAction` 经 `resolveWaitExpected` 自动 `{ action:'passive_poll' }`。
  - `ensurePassiveHint`（`mailbox-watch.mjs:1171-1180`）精确签名与接线：
    - 签名改为 `ensurePassiveHint(sequence, pendingId, pendingSequence = null, mode = 'task')`（**不加 `waitExpected` 参数**——该函数原本就只在 `!waitExpected` 时被调用；`mode === 'task'` 时输出与现状逐字节不变，仅 `mode === 'report'` 时把「读取本批任务」改为报告口径「读取本批报告并保存计划」等，保留原提示中的 `不挂 wait`/`WATCH_WAIT_NOT_EXPECTED` 等既有子串，实现时先读原文最小替换名词）。
    - `ensureReport`（`:1187`）签名改为 `ensureReport(statePath, baselineState, delivered = null, waitExpected = true, mode = 'task')`，`:1216` 唯一调用改为 `ensurePassiveHint(sequence, pendingId, pendingSequence, mode)`。
    - `ensure` 的 3 处调用点（`:4213`、`:4228`、`:4237`）追加第 5 参 `automatic.mode`（直接以 `, automatic.mode)` 接在 `waitExpected` 参数之后，保持前缀字面量 `...(await ensureReport(statePath, baselineState` 全文件计数恰为 3，满足 `watcher-review.test.mjs:956,7292,9616`）；测试里直接调 `ensureReport(statePath, state, ...)` 不传第 5 参时走默认 `'task'` 不变。

### 5.2 `init --answers` 支持顶层 `wake` 映射

1. `ANSWER_KEYS`（`init.mjs:1711-1715`）加 `'wake'`。
2. `normalizeAnswers`（`:1729` 起）：
   - 省略时 `wake = {}`；非省略必须 `isPlainObject(raw.wake)`，否则 `badAnswers`。
   - 每个键必须匹配 `AGENT_ID_RE`（从 `./lib/teamwork-config.mjs` 导入 `AGENT_ID_RE`；若已导入直接用——天然排除 `__proto__`/空格/大写/连字符前缀违规）；值必须是 plain object 或 `null`，否则 `badAnswers('wake.<id> 必须是 wake 配置对象或 null')`。
   - 值用 `cloneRaw`（`init.mjs:1938` 已有 JSON 深拷贝函数）拷贝；返回 answers 对象含 `wake`（普通 `{}` 对象存放；因 key 已过 `AGENT_ID_RE` 不含 `__proto__`，赋值安全）。
3. 应用覆盖与规范化回填（变量与 helper 定义提升到 `:2925` `let finalConfig = existingConfig;` **之前的同一外层函数作用域**，不在内层 `if` 块内定义；覆盖逻辑在 `:2925` 前执行一次，回填在两个 `try` 内分别调用）：
   - 在外层作用域定义（`finalMachineId` 已在 `init.mjs:2836` 声明、`flatCoordinatorHost` 在 `:2773-2775` 可用、`hostKey` 已在 `:55` 导入、`AGENT_ID_RE` 已在 `:51` 导入；`rosterAction` 为 `:2841` 的 `let`）：
     ```js
     const wakeTargetSegment = Array.isArray(nextRaw.agents)
       ? null
       : (Array.isArray(nextRaw.machines)
           ? nextRaw.machines.find((m) => m && m.id === finalMachineId)
           : null);
     const localAgents = wakeTargetSegment
       ? wakeTargetSegment.agents
       : (Array.isArray(nextRaw.agents) ? nextRaw.agents : undefined);
     const localSegmentHost = wakeTargetSegment ? wakeTargetSegment.host : (flatCoordinatorHost ?? answers.host);
     const isLocalWakeTarget = (entry) => Boolean(entry) && (
       entry.role === 'coordinator'
       || (entry.role === 'executor'
         && !(typeof entry.host === 'string' && hostKey(entry.host) !== hostKey(localSegmentHost)))
     );
     const backfillNormalizedWake = (targetRaw, validatedConfig) => {
       const ids = Object.keys(answers.wake || {});
       if (!ids.length || !targetRaw) return;
       const validAgents = Array.isArray(validatedConfig.agents)
         ? validatedConfig.agents
         : (validatedConfig.machines ?? []).find((m) => m && m.id === finalMachineId)?.agents ?? [];
       const rawList = Array.isArray(targetRaw.agents)
         ? targetRaw.agents
         : (targetRaw.machines ?? []).find((m) => m && m.id === finalMachineId)?.agents ?? [];
       for (const id of ids) {
         const rawEntry = rawList.find((e) => e && e.id === id);
         if (!rawEntry) continue;
         if (answers.wake[id] === null) {
           delete rawEntry.wake;
         } else {
           const validEntry = validAgents.find((e) => e && e.id === id);
           if (validEntry?.wake) rawEntry.wake = cloneRaw(validEntry.wake);
         }
       }
     };
     ```
     注意 `localAgents` 在上述定位失败时可能为 `undefined`（仅当 `answers.wake` 非空时才报错，未传 `answers.wake` 的既有路径**绝不允许**因 `localAgents` 为 undefined 而报错！）。
   - 在 `:2925` 之前紧接着执行覆盖（仅当 `Object.keys(answers.wake).length > 0`）：
     - 若 `!Array.isArray(localAgents)` → `badAnswers('wake 无法定位本机目标名册段')`（fail-closed，抛 `INIT_BAD_ANSWERS`）。
     - 对每个 `Object.entries(answers.wake)`：在 `localAgents` 找 `e && e.id === id`；找不到 → `badAnswers`（`INIT_BAD_ANSWERS`）；`!isLocalWakeTarget(entry)`（subagent、远端 executor、非本机角色）→ `badAnswers`（`INIT_BAD_ANSWERS`）。
     - `wakeVal === null` → `delete entry.wake`；否则 `entry.wake = cloneRaw(wakeVal)`（整对象替换，不深度合并旧 `extraArgs` 等）。
     - 若覆盖改变了本机段 `agents` 的 JSON 序列化值且 `rosterAction === 'kept'`，把 `rosterAction` 置为 `'merged'`（`fresh` 的 `'created'` 保持不变，仍为 `'created'`）。
   - 候选 `validateTeamworkConfig(nextRaw, configInternal.path)` 的既有 try/catch（`:2928,2936`）统一校验：内部字段不合法 → `addBlocker('INIT_CONFIG_INVALID', ...)`（`--plan` JSON `blockers` 可见）。
   - **规范化回填插入两处 `try` 内部**（`prospectiveRaw = nextRaw` 赋值之后；`:2937` 之后无再读 `nextRaw`，且 `prospectiveRaw` 与 `nextRaw` 同引用、`applyPlan` 写 `prospectiveRaw`，安全）：
     - missing `try`（`:2929-2930` 附近）：在 `prospectiveRaw = nextRaw; changed = true;` 后调 `backfillNormalizedWake(prospectiveRaw, finalConfig);`（该分支无 `configAction` 计算）。
     - existing `try`（`:2937-2939` 附近）：在 `prospectiveRaw = nextRaw; changed = true; if (configAction === 'kept') configAction = force ? 'merged' : 'updated';` 后调 `backfillNormalizedWake(prospectiveRaw, finalConfig);`。
     效果：落盘 `teamwork.config.json` 只把 `answers.wake` 涉及成员写为**规范化 `wake`**（`codex-queue` `threadId` 小写、`timeoutMs`/`minIntervalMs` 默认值补齐，`null` 无 `wake`），其余成员原样保留；`changed` 在回填前已为 `true`。
4. `--plan` 可见性：
   - `publicAnswers`（`:1910-1936`）增加条件字段：`...(Object.keys(answers.wake ?? {}).length > 0 ? { wake: cloneRaw(answers.wake) } : {})`（未传 `wake` 时输出对象与现状逐字节一致，不破 deepEqual）。
   - 不改 `segmentSummary`/`rosterSummary`/`configSafeSummary` 形状（避免任何深相等风险）；`config.after` 为 `configSafeSummary` 时若不含 `wake` 也没关系，`plan.answers.wake`、`config.action`（`updated`/`merged`）与 `roster.changes.action`（`merged`）已能明确看到变更。实现时先 grep 测试对 `plan.answers` 的 `deepEqual` 全对象断言确认条件键安全。

### 5.3 AGENTS 受管段与 `nextActions`（预算硬约束）

- `computeWakePlan` 返回 `{ hasPush, hasManual }` 不变（`integration-review.test.mjs:6878-6886` 深等不动）。
- `agentsSection`（`init.mjs:714-721`）：
  - **非分层分支逐字不动**（`:6093,6095,6882-6888` 锁定）。
  - **分层分支恰好 38 行上限**（`watcher-review.test.mjs:7736-7752` `lines <= 38` 且 `bytes <= 4500`）→ **绝不新增换行/新 bullet**。只在 `:720`（`身份与命令` bullet）行尾把末尾 `。` 改为 `；` 并同行追加短句：
    `主脑 wake 为 push：不挂 wait，收推送主树 pending --mode report（无 --agent）→ 存计划→ack→复审合入归档→结束回合；补推主树 wake --mode report。`
    （该追加句按 UTF-8 实算约 183B。实现第一步先跑 `watcher-review.test.mjs:7736` 与 `integration-review.test.mjs:6055` 预算用例实测最坏夹具基线字节数并记录；要求 `lines <= 38`、`bytes <= 4500`。该句不含 `machineId`/`scopeRel`/`modeLabel`/`statusHint`（`integration-review.test.mjs:6088-6091`）。若实测超 4500B：第一刀先精简该追加句里的 `；补推主树 wake --mode report` 子句（补推说明已在模板/onboarding/protocol），或在 `:716-721` 其它分层行精简非锁定修饰词，**严禁改动**：`:718` 执行者 push 行（`watcher-review:7756-7778` 顺序子串全保留）、`:721` 的 `wake --agent <花名>`（`integration-review.test.mjs:6083-6087` 要求分层段含 `wake --agent`）以及全部 `integration-review.test.mjs:820-832` 必留子串。）
  - `:721` 中 `push-failed 用 wake --agent <花名> 补推` 保留不动（那是主脑对**执行者成员**做兜底恢复的正确命令；主脑自身的补推已由 `:720` 追加句说明）。
- `init.mjs` `wakeNotes`（`:3183-3189`）精确接线：
  - 在 `init.mjs:50-63` 的 `teamwork-config.mjs` 导入块中**增补 `resolveWakeKind,`**（`WAKE_KIND_META` 已在 `:62` 导入，`resolveWakeKind` 当前未导入；主脑花名变量用 `:3080` 已定义的 `finalCoordinator`，不用不存在的 `coordinatorId`）。
  - **保留 `:3186`、`:3187`、`:3188` 原文不动**（测试锁定 `队列推送唤醒`、`command-argv`（`integration-review.test.mjs:6134,8721-8723`）、`manual-pending 成员`（`:6144`）子串及 `:3188` 原句）。
  - 在 `if (wakePlan.hasPush || wakePlan.hasManual)` 分支内（`:3188` 之后）追加：
    ```js
    const mainCoordinatorKind = resolveWakeKind(finalConfig, 'report', finalCoordinator);
    if (WAKE_KIND_META[mainCoordinatorKind]?.category === 'push') {
      wakeNotes.push('主脑自身为 push：不挂 wait，收到报告推送在主树 pending --mode report（不带 --agent）→ 存计划 → ack → 复审合入；失败补推主树 wake --mode report');
    }
    ```
    （主脑为 `manual-pending` 时 `:3187` 已有 manual 提示，不必再叠加重复项。）`nextActions` 不得含 `&&`/`$( `（`integration-review.test.mjs:3230-3235`），首项仍为提交落地（`smoke.mjs:892`）。

---

## 6. 文档、模板、Runbook 与协议同步

### 6.1 `docs/agent-onboarding.md`（Runbook，150–220 行，目标 ≤218 行）

**精确硬约束（已由 D3 从测试源码核实）**：
- 行数：`integration-review.test.mjs:929-931` 与 `:9087-9090` 均为 `150..220`。
- 第一个 ` ```json\n...\n``` ` 块（只匹配全文第一个）：`JSON.parse` + `normalizeAnswers` 不抛、`executors` 深等 `['neko']`、`commitAuthorized===true`、`createWorktrees===true`、`roadmap.mode==='disable'`、`transport.mode==='disable'`、不含 `host`/`machine` 键、`JSON.stringify(sampleAnswers).includes('<') === false`（`:934-945,9091-9095`）。**不得在 answers 块之前插入其它 ` ```json ` 块**。含 `<...>` 占位的 push 示例放在正文行内代码（**禁止放在第一个 ` ```json ` 块内**），或直接用具体合法 UUID。
- **全文禁词/禁正则（必须为 false）**：`__MODIFY_ROSTER__`、`validateTeamworkConfig`、`pathToFileURL`、`stripBom`、`MACHINE_FLAG`、`INIT_HOST_TAKEN`、`INIT_MACHINE_HOST_CONFLICT`、`WATCH_ACK_MISMATCH`、`--yes --coordinator`、`--force`、`确认单`、`收敛确认单`、`第二次总确认`、`522 行`、`无尖括号占位符`、`或明确授权补一次基线 commit`、`不提交、不建树`、`与树内身份文件不一致触发`（正则 `/与树内身份文件不一致触发/`）。**Runbook 任何位置不得出现 `--force` 或 `validateTeamworkConfig` 或 `WATCH_ACK_MISMATCH` 字样**。
- **全文必留子串**：`integration-review.test.mjs:955-984` 全部字符串（重点含 `受跟踪后台任务`、`自动唤醒`、`人工 \`pending\` 轮询`、`ensure --mode report`、`wait --mode report --after-sequence`、`waitPresences`、`sequence`、`+ 1`、`armed: true`、`worker-only`、`wait-only`、`未完全布防`、`waitObserved`、`watchers.notRequired`、`人工 \`pending\` 轮询模式`、`已配置、人工 pending 轮询`、`不要原地阻塞空等`、`不 push`、`主脑不代做基线提交`、`不把占位符留给最终用户`、`按 \`AGENTS.md\` 循环`、`2 分钟`、`3 次动作`、`标准自助操作卡`、`一执行者一卡` 等，实现时直接对照测试数组逐条核对）。

**内容改写（通过合并/压缩现有句实现行数 ≤218，不靠删必留串）**：
1. **§1 宿主能力契约**：明确区分「有受跟踪后台任务工具」与「后台退出会自动开新模型回合」（`session-wait` 需后者；Codex 桌面版不满足 → 写盘前主脑选 `manual-pending` 或已知 threadId 的 `codex-queue` push）。写盘前把主脑 `wake` 写进 `answers.wake`。保留全部 §1 必留子串。
2. **§3 第 6 问**：扩展为「执行者载体与成员唤醒信道（含主脑确认）」：为每个本机成员定 `wake.kind`（默认 `session-wait`；Codex 桌面端且线程已自报 `threadId` → `codex-queue`；其它支持 CLI 推送宿主 → `command-argv` 带绝对 `binaryPath`+`argvTemplate`；人工轮询或 threadId 未拿到 → `manual-pending`）。写明 `threadId` 必须成员在自会话自报（禁按 mtime 猜）；**push 候选 threadId 未拿到时先写 `manual-pending` 过渡，拿到后按 §6.4 SOP 换层**，不先按 `session-wait` 挂 `wait`。保留「桌面 GUI 自动化…单独明确授权」子串。
3. **§4 answers 示例**：在第一个 ` ```json ` 块内加 `"wake": { "neko": { "kind": "session-wait" } }`（或紧凑合并到相邻行不占新行，确保无 `<` 且 `normalizeAnswers` 通过）；正文用行内代码给 push 示例：`wake: { "codex": { "kind": "codex-queue", "threadId": "<成员自报UUID>" } }`（正文行内允许 `<...>`，且 Runbook 其余地方本来就有 `<REPO>` 等）。说明：`wake` 的 key 只能是本机目标段的 coordinator/本机固定 executor id（不含远端与 subagent、不改他机段），值为对象（同 `agent.wake` schema，整对象替换）或 `null`（清除回默认）；形状/目标错报 `INIT_BAD_ANSWERS`（stderr `init_error=`，exit 1），`wake` 内容非法进 `--plan` 的 `blockers`（`INIT_CONFIG_INVALID`）并阻断 `--yes` 写盘。
4. **§8/§9/§10 按实际信道分派**：
   - §8 主脑布防：主脑 `session-wait` 走原 `ensure --mode report` + 受跟踪 `wait`；主脑 `manual-pending` → `manual-armed` 不挂 `wait`；主脑 push → `ensure --mode report` + `doctor` `push-armed`（`waitExpected:false`），收推送在主树 `pending --mode report`（不传 `--agent`）→ 存计划 → `ack` → 复审合入归档，失败补推在主树 `wake --mode report`（不带 `--agent`；强推参数见 `docs/protocol.md` §5，**不写 `--force` 字面量**）。
   - §9 `:148`、`:155`、`:190` 改写：
     - `:155` 同时改两处：「`codex-queue` 仅 `executor` 可声明」改为「`codex-queue`/`command-argv` 允许本机 `executor` 与主脑 `coordinator`，`subagent` 禁配」；「切模式先 `stop --agent <成员>`；首选 `bind-wake`」改为「切模式执行者先 `stop --agent <花名>`、首选 `bind-wake`；主脑不用 `bind-wake`，主脑换层按 `docs/protocol.md` §5 主脑换层 SOP（`stop --mode report` → 改 `wake` → `<ATW_SCRIPTS>/init.mjs` 重跑 → commit → `ensure --mode report`）」（指向协议 SOP，不指向不含换层步骤的 Runbook 第 8 节）。
     - `:148`、`:190` 的 `wake --agent <花名>` 保留执行者用法并补「主脑补推在主树执行 `wake --mode report`（不带 `--agent`）」（正文行内可写 `--agent`——Runbook 禁词里没有 `--agent`，只有 `--force`）。
   - §10 验收写明 `push-armed` = 通道就绪，Codex 主脑自动收报告还需桌面打开、线程已加载、队列无积压；含人工 `manual-pending` 成员时交付口径写清哪些成员人工轮询（`已配置、人工 pending 轮询` 必留串不删）。

### 6.2 `templates/AGENTS.teamwork.md` 与 `docs/protocol.md`

- `templates/AGENTS.teamwork.md`：
  - `:44` 两个驱动的「仅 `executor`」改为「`executor`（task）与 `coordinator`（report）可配」；`:50-51`「改 `wake` 须按 `stop --agent` → …」改为「`stop --mode report`（主脑）/`stop --agent <花名>`（执行者）→ 编辑名册 → `init` → commit → `ensure`」；`:52`、`:72-73` 补推处改为角色分句（执行者 `wake --agent <花名>`；主脑在主树 `wake --mode report` 不带 `--agent`）。
  - `:46-53` push 段补主脑 report push 流程一句（收 `[agentTeamWork 新报告推送]` → 主树 `pending --mode report`（无 `--agent`）→ 读报告 → 存计划 → `ack` → 复审合入归档 → 结束回合不挂 `wait`）。
  - 保留 `:65`「主脑不得传 `--agent`」以及测试必留串（`integration-review.test.mjs:759-774,6851-6855,9073-9085` 与 `smoke.mjs:914-918`：`command-argv`、`scripts/agentTeamWork/docs/protocol.md`、`人工 pending 轮询模式不挂 wait`、`单独明确授权`、`目标 Agent 对话`、`保留现场并上报`、`不反复 ensure`、`一成员一张恢复卡`、`继续手动 pending 轮询，不挂 wait`、正则 `自动模式以该成员\s+\`armed\`\s*闭合`、`监控布防（闭环）= 常驻 worker`、`仅执行 ensure 不算布防完成`、`结束回合 / 交报告前必检`、`本机成员 watcher 异常兜底闭环`、`Computer Use`）。模板无行数/字节预算测试。
- `docs/protocol.md`（全文共 653 行；测试中无锁定 `:406,409,427,448,453` 旧角色句的断言，可直接改写）：
  - 直接改写 `:406,409`（`wake` role 矩阵与 `command-argv` 角色）、`:427-430`（`:427` 标题改为「**执行者模式切换（仅本机 executor）**」，`:428` 的 `stop --agent` 与 `:430` 的 `bind-wake --thread-id` 随标题限定为仅执行者；写明主脑 `report` 域换层不用 `bind-wake`、按换层 SOP；worker 只解析本机机器域、`:429` 启动读一次 config 对 report worker 同样适用）、**`:431`**（`config_changed` 恢复句改为「立即恢复用 `stop` → `ensure`；执行者必要时 `wake --agent <花名>`，主脑在主树 `wake --mode report`（不传 `--agent`）；`bind-wake --restart` 仅执行者」）、**`:446-447`**（原句 `worker 在 delivery.confirm({ requireAck: true }) 成功落盘后才触发推送` 改为「工作事件在 `delivery.confirm({ requireAck: true })` 成功落盘后触发推送；report push 下 `noWorkFreeAck` 批次以 `requireAck:false` 落盘且不调用 `runWakeHook`」）、`:448-457`（补 report 指针 3 行格式、report 事件白名单与 `decideReportAutoWake` `srcEvents` 规则、`isReportNonActionableDelivery` 免 ack 规则、report 不读写 suppression、`previousPending` 在重投时等于自身 `notificationId` 的语义、`wake --mode report` 手动补推与 `--force` 边界、`skip` 记录不挡手动补推、`WAKE_RESUME_FAILED`）、`:291`（push 补推角色分句：执行者 `wake --agent` / 主脑主树 `wake --mode report`）、`:472-476`（report push 流程与 `bind-wake`/`probe-wake` 仅本机 executor 边界、`--answers.wake` schema 与错误通道、`push-armed` 含义与 Codex 桌面使用前置）。
  - **必留串与禁串核对清单**：`integration-review.test.mjs:776-786,951-952,6857-6868,9043-9053` 与 `watcher-review.test.mjs:7710-7731` 的全部必留串（实现时直接跑这几个测试验证），且不得出现禁串 `chain-status --audit`、`WAKE_BIND_FEDERATED_UNSUPPORTED`、`WAKE_BIND_AGENTS_HOST_UNKNOWN`（后两个也不得出现在任何非测试 `scripts/` 文件里，`integration-review.test.mjs:9065-9069` 扫描）。

### 6.3 历史设计文档、`CHANGELOG.md`、`README.md` 与版本号

- `docs/wake-channels-design.md`：**只在顶部 `:13` 既有 v0.7.1 演进注记块之后追加一行独立 blockquote**（`> **v0.8.0 演进注记**：自 v0.8.0 起按 docs/coordinator-push-design.md 放开主脑 coordinator report 域 push 与 answers.wake；bind-wake/probe-wake 在 v0.8.0 仍仅服务本机 executor。上文 v0.7.1 注记与 §6 历史裁剪原文保留备查，现行契约以 docs/protocol.md 与 docs/coordinator-push-design.md 为准。`）——**不得删除/改动 `:11-13` 原 v0.7.1 注记与 §6 原文**，保护 `integration-review.test.mjs:9102-9107` 的必留串（`'v0.7.1 演进注记'`、`'## 附：v0.7.1 泛化推送后端与探测选层变更注记'`、`'## 6. 第一期范围裁剪（明确不做）'`、`'- 不做 \`command-argv\` 通用占位符后端'`、`'现行契约以 \`docs/protocol.md\` 与 \`docs/wake-backend-generalization-design.md\` 为准'`）。
- `docs/wake-backend-generalization-design.md`：顶部状态引用块（`:1-7`）后追加 v0.8.0 演进注记（无测试读取此文件，同口径修订「不放开主脑 push」注记）。
- `CHANGELOG.md`：顶部加 `## [0.8.0] - 2027-01-02`（`FRAMEWORK_VERSION` 同步 `'0.8.0'`），并在底部 compare 链接区按版本降序在 `[0.7.1]` 链接上方补 `[0.8.0]: https://github.com/Zehee/agentTeamWork/compare/v0.7.1...v0.8.0`（先核对文件底部现有链接格式）。`## [0.7.1]` 段与链接保持原样且在 `[0.7.0]` 上方（满足 `integration-review.test.mjs:9113-9121`）。
- **版本硬编码测试必改清单（9 处全部同步 `'0.8.0'`）**：
  - `integration-review.test.mjs:1660`（`sourceFramework.version`）、`:6872`（`FRAMEWORK_VERSION` 正则）、`:6873`（`initI2.FRAMEWORK_VERSION`）、`:8968`（`W71I_FRAMEWORK_VERSION`）、`:9112`（CHANGELOG 首节版本）。
  - `watcher-review.test.mjs:9418`（**确定断言** `doctor mjs:1195` 动态输出 `agentTeamWork doctor v0.7.1（只读体检）`，必改为 `v0.8.0`）、`:9448`（doctor `report.version`）、`:9547`、`:9575`（`runtimeFiles.version`）。
  - `watcher-review.test.mjs:9557` 写死的旧副本 `'0.7.0'` mismatch 测试**不改**。
- `README.md`：
  - 「当前版本」小节主条改为 v0.8.0（主脑 report push、Runbook/`answers.wake` 初始化提前选信道、手动 `wake --mode report`、`WAKE_RESUME_FAILED`），保留 v0.7.1/v0.7.0/v0.6.0 简条；「分层唤醒与选层」卡与核心机制「分层唤醒」行补主脑 report push 并注明 `bind-wake`/`probe-wake` 仅本机执行者。
  - **清除其余过时 push 表述（角色化最小改写）**：
    - `README.md:196` 附近（核心机制运行布防段）：把「push 驱动（…均仅执行者）」改为「执行者（task）与主脑（report）均可配 push 驱动，`subagent` 禁配」，段内补推改为「执行者 `wake --agent <花名>`、主脑主树 `wake --mode report`」。
    - 同一「初始化与配置如何工作」段内另一处手动补推 `wake --agent` 提及处同样做角色分句（执行者 `wake --agent` / 主脑 `wake --mode report`）。
    - 「主脑选层与显式换层走 `probe-wake` / `bind-wake`」段：明确标注其适用于**本机执行者**，主脑换层按协议 §5 主脑换层 SOP（不用 `bind-wake`），保留 `targetCheck`/`targetVerified` 等既有说明。
    - 「文档」表 `docs/agent-onboarding.md` 行描述中的「含主脑 `probe-wake` → `bind-wake` 选层」改为「含执行者 `probe-wake` → `bind-wake` 选层与主脑换层 SOP」。
  - 计数位置精确为：**2 处 `(\d+) 项端到端测试`**（grep 当前 README 确认全部命中处）+ 徽章 `tests-(\d+)%20passed` + 验证表 4 行 + 4 行 `# N 例` 命令注释。新文案**禁止写出形如 `<非总数数字> 项端到端测试`**（需要描述新增用例写「新增 N 个测试用例」）；命令行块 `node ... scripts/test/...` 行注释只写表格对应总数。实现定稿后用脚本按实际 `^test(` 行数与 `EXPECTED_CHECKS` 计算并跑 `发布一致性`。

### 6.4 运行后主脑换层 SOP（本版不用 `bind-wake`，供协议与 Runbook 引用）

`bind-wake`/`probe-wake` 在 v0.8.0 仅支持本机 `executor`，主脑换层按以下固定 SOP（写入 `docs/protocol.md` §5 并在 Runbook 引用）：

1. **停旧会话 `wait`**（若主脑当前为 `session-wait`）：结束当前会话受跟踪 `wait`，跑 `status --mode report` 确认 `waitPresences` 中本主脑 `mode:'report'` 且无 alive 项。
2. **停 report worker**：在主树 cwd 执行 `node <scripts>/mailbox-watch.mjs stop --mode report`（**不带 `--agent`**），确认 `doctor` 该主脑 worker `running:false` 或 `status.running:false`。
3. **改配置**：编辑 `teamwork.config.json` 本机段主脑条目的 `wake`（或重跑带 `answers.wake` 的 `init`）。
4. **同步 AGENTS**（代码评审 C3 勘误：裸 `init --dir <REPO>` 在非 TTY 会报 `INIT_BAD_ARGS`、遇自定义 `host` 名册不带 `--host` 会误判 `join`，已同步修订本步与 `protocol.md`/Runbook/README）：必须带 `--plan --answers "<ANSWERS>"` → `--yes --answers "<ANSWERS>" --dir "<REPO>"`（`<ANSWERS>` 含 `coordinator` 与本机段真实 `host`），或等价 `--plan --coordinator <花名> [--host <名册host>]` 与 `--yes` 命令；**常规换层直接用仓内 `<ATW_SCRIPTS>/init.mjs`**（`skip-self` 正常更新 AGENTS/配置）；**仅升级框架副本时**才改用新框架源根目录的 `scripts/init.mjs` 重跑。
5. **提交**：主脑按路径限定提交 `teamwork.config.json` 与 `AGENTS.md`（不含用户无关改动）。
6. **重新拉起与验收**：主树执行 `ensure --mode report`（不带 `--agent`）拉起 report worker；跑 `doctor --json` 按目标模式验收（push → `push-armed` 且 `waitExpected:false`，并人工确认 Codex 桌面已打开主脑线程且队列无积压；`session-wait` → 挂受跟踪 `wait` 后 `armed:true`；`manual-pending` → `manual-armed`）。

---

## 7. 测试设计（精确断言与既有测试修改清单）

全部兼容 Node 18（禁 `import.meta.dirname`/`toSorted`）与三平台；测试用临时目录、`t.after` 清理、不碰真实 `~/.codex`、不执行真实 Codex CLI（`CODEX_HOME` 指向临时目录并写 `session_index.jsonl`）。新增测试顶格 `test(`。控制 CI 耗时（`timeout-minutes: 30` 不改，`.github/workflows/test.yml` 与 `integration-review.test.mjs:997-1010`、`README` 超时描述均不动）：决策/钩子/suppression/指针/`completePushAttempt` 全部走库级 fake runner 快测；CLI `wake` 真实 spawn 只做 1–2 次（用现有 `wkiWritePreload`/`wkiNodeOptions` 模式，`preload` 首行守卫 `if (require('node:path').basename(process.argv[1] || '') !== 'queue') return;`，只写 argv 文件并 exit 0，避免拦截 `mailbox-watch.mjs` 自身；`NODE_OPTIONS` 只传给 `mailbox-watch.mjs wake` CLI 子进程的 `env.NODE_OPTIONS`（不改全局 `process.env.NODE_OPTIONS`），并由 `createDefaultRunner` 的 spawn 继承到 push 子进程；`cleanSubprocessEnv` 只用于 `doctor`/`probe-wake` 的只读 `status` 子进程并会剥离 `NODE_OPTIONS`，不在 wake 推送路径上）；`doctor` 测试用预置 worker 锁文件/presence 文件（仿 `w71wSeedWorkerLock`）不真起 worker；`init` 每个测试场景最多 1 次 `--plan` + 1 次 `--yes`。

### 7.1 既有测试精确修改清单

1. **角色与 `resolveWakeKind`（`watcher-review.test.mjs`）**：
   - `:3071-3073`（`codex-queue` coordinator 原预期抛错）→ 改为 coordinator 合法不抛；subagent 仍抛（`:3066-3070` 保留）。直接测驱动新文案用 `driver.validateConfig(wake, 'subagent', ...)` 断言 `/仅允许 role=executor 或 coordinator/`（因为 `validateTeamworkConfig` 先报 subagent 错）。
   - `:8372-8374`（`command-argv` coordinator）同上。
   - `:3181-3223` 块：精读 `:3183`、`:3210-3215` 等——凡夹具为 **coordinator 且 `wake.kind` 为 push** 的旧预期 `'session-wait'`/`true` 改为对应 push kind/`false`（含 `:3214-3215` 无 `threadId` 的 rawCfg，因 §4.1 明确按 kind 元数据解析）；role 为 `executor` 却在 report 模式调用的（`:3183` 附近若是 executor 则**保持 `'session-wait'`**）与未声明 `wake`/`manual-pending`/`session-wait` 的预期**不改**。实现时逐行读该测试块精确修改，不盲改。
2. **版本硬编码 9 处**：按 §6.3 清单 9 处全部同步 `'0.8.0'`（含 `watcher-review.test.mjs:9418` 必改 `agentTeamWork doctor v0.8.0（只读体检）`）。
3. **`wake` `not_configured` 文案**：`watcher-review.test.mjs:8882-8884` 断言含 `watch_error=WAKE_NOT_CONFIGURED`、`codex-queue`、`command-argv`——我们的新文案同时含三者，无需改该测试；其余 grep `需要 task 模式 executor` 的断言同步为新文案子串。
4. **默认 task 指针/源码守卫/`computeWakePlan` 形状**：**不改**（由设计保证继续原样通过）。

### 7.2 新增测试清单（12 项顶格 `test(`）

1. **[watcher] config 与 `resolveWakeKind` report push 矩阵**：coordinator 两 push 驱动合法、规范化与 `resolveWakeKind('report')`/`resolveWaitExpected`；未声明/`session-wait`/`manual-pending` 不变；subagent 经 `validateTeamworkConfig` 拒配；两驱动 `validateConfig(..., 'subagent', ...)` 直接调用断言新文案；coordinator 与 executor 的 push `threadId` 跨域重复仍全仓判重抛错。
2. **[watcher] `decideReportAutoWake` / `isReportActionableEvent` / `isReportNonActionableDelivery` 纯函数矩阵**：5 个工作动作、`cancel_requested`、`abnormal:true`（`report_vanished`/`version_regressed`/`mailbox_problem`）→ push；纯 `report_archived`、`mailbox_problems_resolved`（非 abnormal）→ skip；`srcEvents` 规则覆盖 `previousPending && previousHasRecord:true`（只看 `freshEvents`）与 `false`/无 `previousPending`（看 `allEvents`）；真实重投形态（`isRetry:true`、`previousPending === notificationId`、`previousHasRecord:false`）看 `allEvents` 不漏推。`isReportNonActionableDelivery` 在 `previousPending` 非空、`isRetry:true`、含可推事件时均 false；返回结构字段齐全、不触 fs。
3. **[watcher] report 非动作免 ack 与后续同链报告不漏不重（`scanMailboxOnce` + 生产同款 `requireAck` 计算）**：主脑归档报告产生纯 `report_archived`（无 `previousPending`）→ 免 ack 后 `state.pendingNotification === null`、`state.sequence === event.sequence`、`pending` 读出为空、outbox 文件 `ackRequired:false`；随后同链 R1 重开或新链产生 `report_reopened`/`report_appended` → 新批次正常推送且不重播已归档事件；另覆盖 `mailbox_problems_resolved` 纯非动作批免 ack、含 `new_report` 混批不免 ack（`requireAck:true` 且推送）。
4. **[watcher] `runWakeHook` report push 与 task 指针零回归**：`mode:'report'` fake runner 捕获 argv（report 3 行指针、无 `--agent`、`--work-root` 为主仓根、含 `--config`/`--mailbox-root` 透传），记录 `status:'ok'`、`mode:'report'`、**无 `report-<agent>.suppression.json` 文件**；`options.agent` 传无 `wake` 键的对象 `{id, role:'coordinator'}` 也能正常推（验证 P1-1 兜底）；同批 `isRetry` 短路 `retry_already_recorded`（runner 仍 1 次）；默认 `buildPointerText` 与 `mode:'task'` 输出逐字节等于原 3 行。
5. **[watcher] report `minIntervalMs` 节流不落盘与真实 `scanMailboxOnce` 重投补推**：P1 推成 `ok` 后，`minIntervalMs` 内新报告产生 P2 → `runWakeHook` 返回 `throttled`、P2 record 文件不存在、**无 suppression 文件**；用 `scanMailboxOnce` 在过 `minIntervalMs` 且超过 `ackRetryMs` 后生成真实重投 delivery（断言 `event.isRetry === true && event.previousPending === event.notificationId`）→ `runWakeHook` 正常补推 `pushed`；再次重投短路 0 spawn。
6. **[watcher] report `failed` 不风暴、新事件补推与 report skip 收口**：report spawn `rc:1` 或预检失败 → 落 `failed` 记录（无 suppression 文件），`isRetry` 重投 `retry_already_recorded` 0 spawn；后续新报告产生新 `notificationId`（`previousPending` 为 failed id 且 `previousHasRecord:false`）→ 正常补推（合并批含新旧工作事件，只推一次指针）。另覆盖**report `skip` 端到端**：有 `previousPending` 且 `previousHasRecord:true` 但 `freshEvents` 纯归档 → 返回 `result:'skip'`、`record.status==='skip'`、审计 `skip`、**无 suppression 文件**、随后 `isRetry` `retry_already_recorded` 0 spawn。
7. **[watcher] `WAKE_RESUME_FAILED` 与 `completePushAttempt` 边界 + `createDefaultRunner` `stderrTail`**：fake runner `{rc:0, stderrTail:'Warning: ... could not resume thread ...'}` → 自动/手动均落 `status:'failed'`、`errorCode:'WAKE_RESUME_FAILED'`、`rc:0`，手动 `exitCode:1` 且 `stdoutObj.code === 'WAKE_RESUME_FAILED'`、`stderrMessage` 以 `watch_error=WAKE_RESUME_FAILED` 开头；`rc:1` 或 `timedOut:true` 带同串 → 仍 `WAKE_SPAWN_FAILED`/`WAKE_TIMEOUT`；普通 `stderrTail` 或省略 `stderrTail` + `rc:0` → `ok`；另用真实 `createDefaultRunner({ spawnImpl })`（或 `process.execPath -e` 写 stderr 后 exit 0 的小脚本）确认结果键 `stderrTail` 且包含 warning 文本（POSIX/Windows 均可跑 node 自身）。
8. **[watcher] coordinator `command-argv` report push**：`command-argv` 配 coordinator，假二进制用现有 `w71wFakeBinary` 规则（非空：win32 `MZ`+载荷，POSIX `#!/bin/sh\nexit 0\n` 并 `chmod 0o755`，文件名无 `.cmd/.bat/.ps1`）+ 注入 fake `runner` → `runWakeHook` 返回 `pushed`，捕获 argv 中 `{threadId}`/`{message}` 各 1 处且 `{message}` 为 report 3 行指针，`command-argv` 预检/大小写敏感 `threadId` 不被改小写（用混合大小写 token `MySession_A`）。
9. **[integration] CLI 手动 `wake --mode report` 与 `doctor` report push 矩阵**：临时 git 仓配置主脑 `codex-queue`（隔离临时 `CODEX_HOME` 写 `session_index.jsonl` 与 `binaryPath` 用 `process.execPath` 配 `queue` 守卫 preload，沿用现有 `wki*` 已验证环境隔离夹具）→ 预置/生成主脑 report `pending` 批次 → 主树 cwd 无 `--agent` 跑 CLI `wake --mode report` → exit 0、`status:'pushed'`；再跑不带 `--force` 二次 → `already_pushed`（exit 0）；带 `--agent <主脑>` → exit 1 `WATCH_BAD_ARGS`；主脑 `session-wait` 时 `wake --mode report` → exit 1 `WAKE_NOT_CONFIGURED` 且 stdout 空、stderr 含 `codex-queue`/`command-argv`。`doctor --json`（预置 worker 锁/presence 不真起 worker）：report push `push-armed`/`armed:true`/`waitExpected:false`；预置 `failed` 记录 → `push-failed` 且 detail 含 `wake --mode report`、不含 `wake --agent`；超龄 `ok` 记录 + 未 ack pending → `WAKE_UNCONSUMED` 为 `info` 且 detail 含 `wake --mode report`、不含 `wake --agent`、不影响 `summary.ok`。
10. **[integration] `init --answers` `wake` 多场景落位与错误通道**：覆盖 fresh（默认联邦 `machines`）、existing/join、flat（含 flat+`--force` 迁移联邦场景下 `nextRaw.agents` 已删时正确走 `machines`）中至少 3 个代表场景（fresh 联邦 + 既有 flat + join/force 转换可合并在一个测试内顺序跑 3 个独立临时目录，每个目录 1 次 `--plan` + 1 次 `--yes`）：断言 `teamwork.config.json` 落盘为**规范化 `wake`**（`threadId` 小写、默认 `timeoutMs`/`minIntervalMs` 补齐）、`--plan` 的 `plan.answers.wake` 与 `roster.changes.action`/`config.action` 反映变更（**fresh 场景 `roster.changes.action === 'created'`**；existing 变更为 `'merged'` 且 `config.action === 'updated'`）、首次 `AGENTS.md` 即分层且含主脑 push 句、主脑 push 时 `nextActions`/`nextSteps` 含主脑 push 提示且保留 `队列推送唤醒`/`manual-pending 成员`（有对应成员时）；`null` 清除既有 `wake`；省略 `wake` 的 `--plan` `answers` 不含 `wake` 键（向后兼容）；错误通道：非对象值/`__proto__` 或非法 key/未知成员/远端或 subagent 目标 → `INIT_BAD_ANSWERS`（exit 1，stderr 含码，零写盘）；非法 UUID/重复 UUID/未知 wake 字段 → `--plan` JSON `blockers` 含 `INIT_CONFIG_INVALID` 且 `--yes` exit 1 零写盘。
11. **[integration] AGENTS/Runbook/协议/历史注记/版本契约总检**：断言分层最坏夹具 `lines<=38`、`bytes<=4500` 且含主脑 push 关键句（`pending --mode report`、无 `--agent` 命令形态、复审合入）与所有旧必留子串；非分层块除版本号外与 HEAD 基线一致；Runbook 行数 `150..220`（目标 `<=218`）且既有必留/禁词全过（直接调用/复用现有断言逻辑不复制整表，检查新规则点：含 `answers.wake` 或 `"wake"` 选层说明、不含 `--force`）；`protocol.md` 含 `WAKE_RESUME_FAILED`、`wake --mode report`、主脑换层 SOP 关键字；`wake-channels-design.md` 同时含原 `v0.7.1 演进注记` 与新 `v0.8.0` 注记；`init.mjs` `FRAMEWORK_VERSION === '0.8.0'` 且 CHANGELOG 首节为 `[0.8.0]`（顺带满足既有 `发布一致性`）。
12. **[integration] `status`/`ensure`/`bind-wake`/`probe-wake` 边界回归**：主脑 push 下 `status`（`--mode report` 无 `--agent`）返回 `status.wake` `{ kind, waitExpected:false }` 与 `pending` 原结构；`ensure --mode report`（或库级 `ensurePassiveHint`）对 report push 返回 `nextAction.action === 'passive_poll'` 且提示不催挂 `wait`（`ensurePassiveHint` 旧调用签名输出逐字节不变）；`bind-wake --agent <主脑> ...` 仍 `WATCH_BAD_ARGS`；`probe-wake` 无 `--agent` exit 0 且 `items` 只含本机 executor 不含主脑 id，`probe-wake --agent <主脑>` 报 `WATCH_BAD_ARGS`。

---

## 8. 实现、验证与发版门禁

1. **实现纪律**：
   - 保持 `watcher-review.test.mjs:5476-5490` 块顺序守卫与 `:9613-9622` 七个源码字面量计数（`next: ensureNextHint(sequence, pendingId, pendingSequence)`=1、`...(await ensureReport(statePath, baselineState`=3、`writeHandoverMarker(`=2、`readHandoverMarker`=0、`waitForSuccessor(`=0、`await writeHandoverMarker(stateDir, mode, agent);`=1、`const KNOWN_FLAGS`=1）以及 `ensurePassiveHint` 旧签名兼容。
   - 跑全量四套件期间**不改源码、测试、README、CHANGELOG**（发布一致性从磁盘读数）。
   - 四套件串行后台跑，完整日志重定向到系统临时目录（Windows Bash `/tmp/x.log` 对应 Node `C:/Users/zehee/AppData/Local/Temp/x.log`），查退出码与失败明细：
     `node scripts/test/smoke.mjs`、`node --test scripts/test/lifecycle.test.mjs`、`node --test scripts/test/watcher-review.test.mjs`、`node --test scripts/test/integration-review.test.mjs`。
2. **代码评审闭合**：四套件本地干净全绿后，派三位独立只读评审（新派，不兼任本设计的自我评审也可沿用新上下文）审 `git diff`（含新增未跟踪文件内容）→ 主脑修复 → 用 `Agent(resume="<agent_id>", prompt=...)`（**不传 `subagent_type`**）拉回原批复审至三位均明确「无未闭合项」。评审后再改代码须重跑受影响套件并最终确认四套件全绿、README 计数同步。
3. **本机真机受控验收（代理可用时执行）**：在本机真实 Codex 桌面版新建隔离主脑测试线程自报 UUID → 临时 git 仓 `init` 配主脑 `codex-queue` → 触发受控报告投递观察主脑线程 `turn_trigger:'queue'` 新回合与 `pending --mode report` 行为 → 测试后停 worker、清理测试线程与临时目录。若代理仍不可用，模型生成文本与桌面自然回合消费端到端属于「未验证边界」，**不构成既有发版硬门禁的一部分**；发版硬门禁仍为四套件全绿 + 三位评审无未闭合项 + GitHub 六矩阵 CI（含 `macos-15-intel` Node 18/24）全 `success`，这些门禁不得因该边界未验证而跳过。硬门禁全部闭合后可发版，但必须在交付总结与 Release 说明中如实披露该验证边界（控制面入队/开回合/`turn_trigger:'queue'` 已在本机实证），不得以 CI 全绿替代披露。若用户明确要求先补做真机端到端再发版，以用户指示为准。
4. **提交、推送、CI、Tag 与 Release**（遵循 `memory/rules/atw-review-until-closed-before-release`、`memory/rules/macos-ci-required-for-release`、`memory/knowledge/github-push-tls12-on-this-host`）：
   - 提交前 `git status` 核查只含本任务文件（不含 gitignored 的 `feedback/`、临时日志、`.tmp` 草稿）。用户已明确授权「开发-再派审，直到发版」，包含 commit、push `main`、打注解 tag、推 tag 与创建 GitHub Release。
   - git 远端命令一律 `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never git -c http.sslVersion=tlsv1.2 ...` 加外层 `timeout`。
   - 推 `main` 后用临时 Node `https` 脚本（`minVersion/maxVersion: 'TLSv1.2'`、`node --use-system-ca`、token 进程内 `git credential fill` 读取不打印、5 次重试）监听该 commit SHA 对应 `test.yml` run 的六矩阵（`ubuntu-latest`/`windows-latest`/`macos-15-intel` × Node `18`/`24`）全部 `conclusion === 'success'`。失败则拉日志定性修复重推；CI 未全绿绝不打 tag。
   - CI 六矩阵全绿后：二次 API 核验 → `git tag -a v0.8.0 -m "v0.8.0 ..." <SHA>` → `git -c http.sslVersion=tlsv1.2 push origin refs/tags/v0.8.0` → API `POST /repos/Zehee/agentTeamWork/releases`（body 取 CHANGELOG `[0.8.0]` 段，`draft:false, prerelease:false`）→ API 核验 Release `draft:false, prerelease:false` 且 tag commit 为发版 SHA → 清理临时脚本/日志 → 更新长期记忆 → 向用户汇报发版结果与遗留边界。
