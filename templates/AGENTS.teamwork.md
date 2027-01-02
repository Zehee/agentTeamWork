# 多 Agent 协作闭环（agentTeamWork 段落模板 · 联邦口径）

> 把本节并入项目 `AGENTS.md`，将 `<占位>` 替换为项目实际值后生效。
> 协议正文见 scripts/agentTeamWork/docs/protocol.md；名册事实源 = `teamwork.config.json`
> （联邦 `machines[]`；单机 flat `agents[]` 为兼容变体）。
> 单机项目：把 `<mailboxDir>/<machineId>` 视为 `<mailboxDir>` 即可。

## 角色

- **<主脑花名> 是本机主脑**：本机全局决策、派单、集成与最终验收唯一角色，只能在
  <负责人机器名> 上行动（机器域绑定，框架强制）。执行者不得扩面、跳验收或以
  自述代替证据。每台机器 = 1 人类开发者 + 1 主脑 + N 执行者的结对小队。
- 执行者：从主仓本机域信箱读 @自己 的当前任务，代码、测试和本地提交回本树，
  报告写主仓本机域 `report/`。本地 subagent 使用 Agent 工具通知，不配置信箱监控。

## 文件信箱（任务/报告正文与协调通知）

- 主仓 `<mailboxDir>/<machineId>/{task,report}/` 各含 `archive/`——按机器域分目录，
  各机只写自己子目录；文件随 Git 同步，全局可读进度。只有主脑写 task/；
  执行者读主仓 task/ 中 @自己 的任务，报告写主仓 report/。执行树同路径副本
  不作领取依据。
- 命名：`task|report-<taskname>[R<n>][-v<n>][-cancel]-<发送方>@<接收方>.md`；
  R 为返工轮，v 为当前轮修订。更新任务书生成完整新 v 并归档旧版，撤回追加 -cancel；
  报告记录实际任务版本。`task_appended` 指非空信箱追加新任务链，不是同链补充说明。
- 非合同协调通知由原任务完整主名追加 `-notice` / `-noticeN`（N≥2），仅主脑在 task/ 发给执行者；
  不得修改或复用文件，不得据此放宽验收，冲突以最高 R/v 任务书为准。任务链终态后 notice 失效；
  收尾先归档 task/report，再按序号升序归档 notices。
- 机间委派：独立目录 `delegations/`（`delegation-<taskname>-<委派方机器id>@<承接方机器id>.md`），
  交付走 Git PR，不走信箱。
- 名册（花名）以 `teamwork.config.json` 为准，花名全局唯一。

## 监控布防

- **`session-wait`（默认）监控布防（闭环）= 常驻 worker（`ensure`）+ 当前会话受跟踪后台任务 `wait`（唤醒通道），两者缺一不可；
  仅执行 `ensure` 不算布防完成。** `wait` 必须由当前会话的后台任务工具启动（任务列表中可见），
  游离 node 进程不会唤醒会话。
  主脑与各执行者在首次启动和会话恢复时执行
  `node scripts/agentTeamWork/scripts/mailbox-watch.mjs ensure`，同身份仅一份且幂等。
  watcher 正常事件退出前自动创建继任者，并将通知写入持久 outbox。Agent 将
  `mailbox-watch.mjs wait --after-sequence <已处理序号>` 作为受跟踪后台任务；新通知使 wait
  输出并退出。收到通知后先 ensure，接住整批并保存计划/TODO，再 ack，随后以 ack 返回的 `nextAfterSequence` 重新 wait。
  人工 `pending` 轮询模式不挂 `wait`，按 pending → 保存计划 → ack 闭环，`worker-only` 属预期（未声明 `wake` 的旧约定）。
- **唤醒通道分层（名册 agent 的 `wake.kind`，`WAKE_KIND_META` 单一事实源）**：省略 `wake` 等价 `session-wait`；
  `codex-queue`（push，`executor`（task）与 `coordinator`（report）可配，必填全仓唯一 `threadId`；可选 `binaryPath`（建议留空自动解析）/`extraArgs`（安全黑名单）/`timeoutMs`/`minIntervalMs`）；`command-argv`（push，受控 argv 模板，`executor`（task）与 `coordinator`（report）可配，必填显式 `binaryPath`/`argvTemplate`/token `threadId`）；
  `manual-pending`（只允许 `kind`；`executor`/`coordinator` 可声明）；`subagent` 禁配 `wake`，校验细则见 `docs/protocol.md` §5。
- **push 与 manual-pending 成员不挂也不运行 `wait`**（该模式 `wait` 会被拒并返回 `WATCH_WAIT_NOT_EXPECTED`）：
  push 布防 = worker `ensure` + `doctor` 该成员 `push-armed`（`armed:true`、`waitExpected:false`），无需会话 `wait`；
  收到 `[agentTeamWork 新任务推送]` 后：先运行 `pending`（或 `pending --brief`）取完整批次 `id` 与任务书 `file`
  → 读任务书全文 → 保存计划 → 对已读批次 `ack --notification <完整id>` → 按任务书施工与 `gate-lock` 验收 → 原子 `os.replace` 交报告到主仓 `report/`
  → 正常结束回合不挂 `wait`。主脑 report push 同规：收到 `[agentTeamWork 新报告推送]` → 在主树运行 `pending --mode report`（不带 `--agent`）→ 读报告全文 → 保存计划 → `ack --notification <完整id>` → 复审合入归档 → 结束回合不挂 `wait`。
  推送只是叫醒铃（queued ≠ consumed，休眠/断网恢复后队列自消费）；改 `wake` 须按 `stop --mode report`（主脑）/`stop --agent <花名>`（执行者）→ 编辑名册
  → `init` → commit 配置与 AGENTS → `ensure` 顺序，否则旧文案会催挂 `wait`。`wake-blocked` 修配置/核对 `threadId`，
  `push-failed` 执行者用 `mailbox-watch.mjs wake --agent <花名>` 补推（主脑在主树运行 `mailbox-watch.mjs wake --mode report`，不带 `--agent`；只认 `status==='pushed'`，不盲轮询）；
  显式声明 `manual-pending` 后 `doctor` 报 `manual-armed`（不再 `worker-only`），按 pending → 保存计划 → ack 轮询，不挂 `wait`。
- **自动模式（`session-wait`）结束回合 / 交报告前必检**：在本轮回复结束前，确认会话任务列表里有一条正在运行的
  `mailbox-watch.mjs wait --after-sequence <已处理序号>`；刚处理完通知时必须用刚 ack 批次返回的
  `nextAfterSequence` 重挂新的 `wait`（不要按 status 最大序号猜，以免跳过 ack 后并发的新批次）。交完报告而会话内没有 `wait` 在等时，后续任务
  通知只会写进 outbox、不会唤醒会话——而 worker 进程仍然健康，外部健康检查全绿，极易误判为「布防正常」。
- 每台机器首次参与：在各自工作树根执行
  `node scripts/agentTeamWork/scripts/identity.mjs init --agent <花名>`。
- `wait` 必须是**当前会话的受跟踪后台任务**（游离 node 进程不会唤醒会话）；`wait` 以非零退出并把
  `watch_error=...` 写到 stderr、收到 stop 时以 exit 0 返回 `{"status":"stopped"}`——那都不是通知，
  先看退出码与 stdout 是否为通知格式。
- 本节相对命令仅在主仓根执行；跨树统一用**主仓绝对路径**脚本，并显式传 `--mode` 与
  `--state-dir <主仓>/<config.stateDir>/mailbox-watch`（默认 `<主仓>/scripts/.run/mailbox-watch`）；
  **执行者**再传 `--agent <花名>`，**主脑不得传 `--agent`**（主脑身份只能由主树/身份文件解析）。
  `--state-dir` 默认值就是 `<主仓>/<config.stateDir>/mailbox-watch`，省略与显式传默认值等价；显式 `--mode` 须与角色模式一致（否则 `WATCH_BAD_ARGS`）；执行者显式 `--agent` 会优先于树内身份文件被解析，本树布防须填本人花名（或省略 `--agent` 让本树身份文件解析），避免误监控他人信箱。
  同身份 worker 多实例按 `stop` → 核实无残留进程 → `ensure` → `pending`/`ack` → `wait` 收敛。同身份 `wait` 默认单活跃租约：遇 `WATCH_CONCURRENT_WAIT_ACTIVE`
  先查已有 waiter pid，不要盲目多挂；确需替换显式加 `--takeover-wait`（旧 wait 以 exit 0 输出 `{"status":"superseded","reason":"wait_takeover","agent":...,"mode":...}` 非通知退出）。执行者在主仓 cwd 调用须显式 `--agent <本人花名>` 或 `--work-root <执行树根>`。
- **本机成员 watcher 异常兜底闭环（主脑负责）**：先用 `doctor --json` 与 `status`/`pending`
  按 `mode + agent` 诊断，各模式以 `doctor` 该成员 `armed` 为闭环判据；`session-wait` 缺 alive `wait` 才触发会话恢复，
  `push`/`manual` 缺 `wait` 不触发恢复也不催挂 `wait`（`push` 另有 `wake-blocked`/`push-failed` 通道告警，`manual` 看 pending 积压）。
  无 blocker 的 worker 缺失先 `ensure`；`push` 通道 `wake-blocked` 修配置/核对 `threadId`，`push-failed` 执行者用
  `mailbox-watch.mjs wake --agent <花名>` 补推（主脑在主树 `mailbox-watch.mjs wake --mode report`，不带 `--agent`；判 `status==='pushed'`）；`manual` 积压提醒人工轮询。仅在用户单独明确授权
  桌面 GUI 自动化后（「全部默认」与初始化总授权均不包含），可用 Computer Use 或同等看屏+键鼠能力
  定位该成员已有会话，按模式提醒：自动模式（session-wait）`ensure` → 读取 pending 整批并保存计划后 `ack`
  → 以 ack 返回的 `nextAfterSequence` 重挂当前会话受跟踪 `wait`；人工模式 `ensure` → pending → 保存计划 → ack
  → 继续手动 pending 轮询，不挂 `wait`；push 模式提醒「跑 `pending` 读任务书干活」（不催挂 `wait`）。随后核对 `currentAssignments` 与工作树现状再继续原任务。
  不得代成员 ack、
  开重复窗口或借恢复扩任务。配置/身份/锁/状态损坏或原因不明时停止自动恢复、保留现场并上报，
  不反复 `ensure` 或注入消息；GUI 每步核对花名、工作树与焦点，仅输入目标 Agent 对话区，禁止非目标
  shell/编辑器、不明窗口或终端 shell 提示符。无能力、未授权、定位失败、约 2 分钟或连续 3 次动作无进展
  则退为一成员一张恢复卡或请用户介入。最后主脑必须重跑 `doctor --json`/`status`：自动模式以该成员
  `armed` 闭合（各模式 `armed` 定义：session-wait 为 `workerRunning && waitObserved`；push 为 `push-armed`（worker 运行、通道就绪且最近推送无失败）；显式 `manual-pending` 为 `manual-armed`（worker 运行）；未声明 `wake` 的旧人工 `pending` 约定仍 `worker-only`），人工轮询模式核对 `workerRunning` 与人工 pending；提醒已发送或 worker 存在均不等于恢复完成。
- 定点 ack 幂等：`already_acknowledged` 表示已确认；`superseded` 表示旧批次被取代且未确认后继，
  读取 `supersededBy` 对应批次后仍须显式 ack。只有未知/伪造 id 才报 `WATCH_ACK_MISMATCH`，不得盲目循环 ack。
  ack 返回 `nextAfterSequence`；已落盘 ack 的批次立即从 `pending`/`status.pending` 隐藏。`task_archived`/`report_archived`
  是终态通知：无新任务时只需 ack + 重新 wait；若 `action_hint` 列出剩余待实施任务（`actionableTasks`），直接按提示开工，勿重做已交报告任务。

## 任务书与报告

- 任务书必录：标题、任务版本（R/v）与修订字段（替代版本、修订原因、执行影响；
  取消时取消原因）、路线坐标（大事项/里程碑/路线图事项，独立行）、执行者、工作树、
  基线 SHA、任务分支、先读与事实边界、目标、写入边界、实现约束、验收、交付与自审。
- 报告必录：实际执行的任务版本（R/v）与执行批次、相同坐标三行、基线/HEAD SHA、
  实际改动（含越界披露）、真实命令与结果逐项对照、未验证项/阻塞、自审。
- 报告在 EV/工作目录审校定稿后一次性完整写入，用同文件系统临时文件一次 `os.replace` 移入 `report/`；
  临时文件不得放在任何信箱目录内，禁止先交草稿再覆盖润色。写后原地再改会触发
  `mutated_without_version_bump`。更正用新 R 轮或新 v 文件名，不覆盖活跃文件。
- 执行者本地提交并自审后报告、停写；内容修订使用新 v，返工使用新 R。
  多任务叠加时先读取并调度：同基线且边界、依赖、验收兼容可组成执行批次，其余进入 TODO；
  `task_appended` 带 `schedulable`/`blockingTasks`/`triageHint` 与批次 `action_hint` 时按其判断排队与剩余任务。
  不同基线不得自行换基。取消通知优先，停止新操作、保留现场并交取消回执。
  同一执行者串行派单推荐：上一链合入验收 → 归档 task/report → 再投递下一任务书，避免前序仍活跃时连投歧义；同基名不得并存两个不同执行者的活跃任务。
  主脑撤回用 `node scripts/agentTeamWork/scripts/mailbox-task.mjs cancel --task <基名> --to <执行者> --reason <原因>`，归档用 `node scripts/agentTeamWork/scripts/mailbox-task.mjs archive --task <基名>`（`cancel` 与 `archive` 是两个独立子命令，分别单独执行；默认 dry-run，`--apply` 才落盘，配 `--stage` 精确入暂存，切勿手写裸 `git add -u` 漏新归档路径）。
  主脑复审后 `git merge --no-ff` 合主树，全绿才推送、归档。

## 工作树与换基

- 固定执行树一人一树，不按任务建树。空闲树 detached；任务建 `feat/<task>-<agent>`，
  无改动不建空分支。主树仅主脑写入。
- 任务前主脑运行 `node scripts/agentTeamWork/scripts/worktree-sync.mjs sync <花名> --to <稳定SHA>`
  （`status` 查状态）；禁止裸 pull 和任务中换基。顺序：上一链归档 → worktree-sync → 发布下一任务书。
- 删树前四核：报告归档；`git cherry HEAD <branch>` 零未合入；脏树无独有内容；
  跨树链接不指向待删树。

## 路线治理（可选）

- 名册配置 `roadmap` 块启用（模型与约定见 `scripts/agentTeamWork/docs/roadmap.md`，
  工具契约见 `scripts/agentTeamWork/docs/roadmap-design.md`）：活路线图只记待完成目标，
  任务坐标引用其中有效事项 ID；open_questions 非空不得拆任务。
- 验收全绿后同批归档任务/报告并撤出活路线图；链归档 ≠ 事项完成。
- 机检与查询：`node scripts/agentTeamWork/scripts/gate-lock.mjs run --
  node scripts/agentTeamWork/scripts/check-roadmap.mjs`（门禁一步）；
  `node scripts/agentTeamWork/scripts/roadmap-status.mjs`（双轴只读查询）。

## 门禁互斥

- 门禁/长管线与针对性测试经 `node scripts/agentTeamWork/scripts/gate-lock.mjs run -- <命令>` 互斥，
  同机跨树共享一把锁；可用 `--wait <秒>` 预算等待、`--max-hold-seconds <秒>` 自我限时（超时会杀整棵子进程树；该上限设在最外层根命令，POSIX 重入内层单设会被拒绝），
  `status` 看 `script_sha`、`history --limit N` 看最近锁事件。门禁期间禁止并发重负载。生产数据长写窗口使用项目自身数据锁与窗口标志，
  不长占 gate-lock；测试包装须等待数据窗口结束，不能只看门禁锁空闲。
- 任务链状态只读查询：`node scripts/agentTeamWork/scripts/chain-status.mjs`。
- 日常紧凑巡检（不列全量历史）：`node scripts/agentTeamWork/scripts/chain-status.mjs --active --compact-warnings`；`node scripts/agentTeamWork/scripts/doctor.mjs --compact`（全量明细用 `--json` 查看；参数与语义见 `scripts/agentTeamWork/docs/protocol.md`）。
