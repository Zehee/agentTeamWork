# 多 Agent 协作协议（agentTeamWork 框架）

> 本文是协作规则的唯一正文；脚本只承载机制，不重复规则语义。
> 采用项目把本协议（或其节选）并入自己的 `AGENTS.md`，模板见 `templates/AGENTS.teamwork.md`。

## 1. 角色与名册

- **主脑（coordinator）**：全局决策、派单、集成、最终验收的角色。**每个协作域
  （每台机器）恰好一个**，且只能在该机器上行动——名册中机器段绑定 `host`，
  框架在所有主脑身份入口（信箱监控 report 模式、worktree-sync、identity init）
  强制核验机器名，他机的同仓克隆不得以主脑身份行动。
  **核验只信 OS 事实（`os.hostname()`），环境变量不可伪造**；`TEAMWORK_HOST`
  仅是库级测试注入缝，CLI 入口一律不读取。
  单机模式 = 一个隐式协作域，主脑即全仓唯一。
- **执行者（executor）**：边界清晰工作包的承接者。从本机信箱读 @自己 的任务，
  代码与测试在自己的工作树完成，报告写回本机信箱，等复审。
- **子代理（subagent）**：主脑/执行者本地用 Agent 工具拉起的临时代理，不配置信箱、
  不监控、不入固定执行树，结果由拉起方直接回收。
- **花名**：每个 agent 的 `id` 就是它的花名——用户自取（小写字母/数字/连字符），
  在名册（`teamwork.config.json`）登记后生效。**花名全局唯一**（跨机同步后的
  文件名锚不得歧义），是信箱文件名的解析锚，一经启用不改名；
  改名 = 全仓检索旧名清零后再登记新名。

名册即 `teamwork.config.json`，两种形态互斥：

- 单机 flat：`agents: [...]`——一个小队一台机器
- 联邦 machines：`machines: [{ id, host, agents: [...] }]`——每台机器一个结对小队
  （1 个人类开发者 + 1 个主脑 + N 个执行者），机器段 `id` 作信箱子目录名

名册是 Agent 身份的唯一事实源；脚本内不硬编码任何第二份词表。

**框架不预设名册**：没有 `teamwork.config.json` 时，所有依赖名册的工具一律显式失败，
不回退任何样例名册，也不对使用者做任何 agent 假设；
`config/teamwork.config.example.json` 仅作填写示例（复制到仓库根改名后按项目改写）。

## 2. 文件信箱：任务/报告与协调通知的载体

- 目录：主仓 `<mailboxDir>/`（默认 `agentTeamWork/`）。**联邦模式按机器域分目录**
  `<mailboxDir>/<machineId>/{task,report}/`，各含 `archive/`；单机模式不分域。
- **信箱只管理本机 agent 调度**：每台机器只写自己机器域目录（只有本机主脑写 task/，
  本机执行者写 report/），watcher 只扫描本机域——跨机放错位置的文件由 chain-status
  显式报异常，不得静默漏掉。
- **信箱仍随 Git 同步 = 全局进度视图**：各机信箱文件提交推送后，任何机器 pull 即可
  看到全部机器的任务链状态（`chain-status` 默认汇总所有机器域）。各机只写自己的
  子目录，Git 合并不产生冲突。他机域尚未初始化/同步时显示
  `CHAIN_PEER_MAILBOX_MISSING` 提示但不判红；本机域目录缺失仍是错误。显式
  `--machine <他机域>` 查询时，目标目录缺失属于本次查询失败，非零退出，不降级为提示。
- 命名（机器可解析，词表锚定）：
  - `task-<taskname>[R<n>][-v<n>][-cancel]-<发送方>@<接收方>.md`
  - `report-<taskname>[R<n>][-v<n>][-cancel]-<发送方>@<接收方>.md`
  - 协调通知由原任务完整主名追加 `-notice.md`（序号 1）或 `-noticeN.md`（N≥2，无前导零），
    例如 `task-demo-v1-boss@neko-notice.md`；`-notice1` 非法。agent id 不得以内置保留后缀
    `-notice` / `-notice<N>` 结尾，避免与普通任务地址双解析。
  - `taskname` 基名只用小写字母、数字、连字符。R 表示报告后的返工轮，v 表示当前轮
    任务书修订；首次派发为 R0v0，可省略标记。已派发任务不得原地修改：更新内容时
    生成完整的新 v 文件并归档旧 v；报告后返工使用新 R 且 v 归零。撤回在当前版本后
    追加 `-cancel`。报告的 v 指向实际执行的任务版本，`-cancel` 报告是取消回执。
    链身份 = 去掉 R/v/cancel 的基名。
- 执行树里的同路径副本不作领取依据；**唯一领取依据 = 主仓本机域信箱文件**。
- 一人一树；允许多任务链在途。Agent 先完成整批接收与调度，同基线且写入边界、
  依赖和验收兼容的任务可组成一个执行批次，其余进入本地 TODO；任务链与报告仍独立。
  文件、版本或轮次冲突即停，上报主脑。
- **自动收信**：`transport.mode='fetch'` 启用内置轻量收信——`git fetch` 只进对象库，
  比对 `HEAD..@{upstream}`：**无变化零动作不碰工作区**；有变化才 `merge --ff-only`
  （不可快进不勉强，报告 diverged 由人处理）；快进后按 `transport.watchPaths`
  （默认 `delegations/` 与 `agentTeamWork/`）报告关注路径变更。
  `mode='custom'` 可改用自定义 `pullCommand`。
  **仅各机主脑（report 模式 watcher）收信，执行者从不 pull**——本机域调度不依赖
  收信（本机写本机立即可见），收信只为刷新全局视图与接收机间委派文件。
  收信节奏由 `transport.pullIntervalMs` 独立控制（默认 5 分钟，与扫描节奏解耦）；
  收信失败记警告继续用本地快照扫描，不杀 watcher。

## 3. 任务书（主脑 → 执行者）

任务书必录（缺项不得派发）：

1. 标题、任务版本（R/v）与路线坐标：大事项 / 里程碑 / 路线图事项（独立行书写，独立任务标明类型；
   启用路线治理模块时坐标引用规则见 `docs/roadmap.md`）
2. 执行者花名、工作树路径、**基线 SHA**（7–40 位提交哈希，不用浮动分支名）、任务分支名
3. 先读与事实边界：必读文档、口径权威、明确不做什么
4. 目标：可独立验收的编号列表
5. 写入边界：允许写的文件清单 + 明确禁止的文件/目录
6. 实现约束：语义线、不得扩大的范围
7. 验收：必须先红后绿的测试要求、要跑的真实命令、门禁要求
8. 交付与自审：本地提交、不推送不合主不归档、报告写到哪里、报告必含内容

模板见 `templates/task-template.md`。

任务书派发后可以复用原文编辑，但落地时必须形成新文件名：内容修订递增 v，撤回追加
`-cancel`，旧版同批归档。更新版必须写明替代版本、修订原因与执行影响；执行者开工和
提交报告前都要核对当前最高版本。取消通知需写明取消原因、停止要求、现场处理和回执要求；
执行者停止新操作、保留分支与改动并提交取消回执，不自行删除现场。

### 协调通知（notice，主脑 → 执行者）

- notice 用于执行安全、节奏与资源协调，**不构成合同变更**：不得据此扩大/缩小范围或放宽验收；
  与当前最高 R/v 任务书冲突时以任务书为准并回报主脑。正式验收变更仍必须生成新 v。
- 仅允许放在原任务所在的 `task/`，仅允许本域主脑发给该任务执行者；不得放在 `report/`，不做域级通知。
  文件名保留原任务的 R/v/cancel 与收发地址，事件携带 `advisory:true`、关联版本、序号、正文摘录与 SHA-256。
- notice 在任务执行前、执行中与报告待复审期间有效。任务链验收完成并归档后失效；取消链也须回执完成且
  无活跃 task/report 后才失效。旧版本 notice 在链仍活跃时仍有效；失效事件为 `notice_expired`，只需审计与 ack。
  已输出通知无法撤回，执行者读取时发现链已终态即可忽略。失效对单个 notice 是粘性的：链 reopen 不恢复旧 notice，
  新协调内容必须使用新序号。
- notice 一次性完整写入且不得原地修改；追加内容用新 `-noticeN`。序号按原任务完整主名独立计算，允许缺号，
  但新序号必须大于活跃/归档已观测高水位；文件名不得复用。孤立、乱序、双挂与非法方向的活跃 notice 显式异常，
  合法 notice 不进入任务链版本比较，也不单独阻断换基。
- ack 只确认接住，不移动文件，已通知快照防止重投。主脑收尾时**先归档 task/report 使链达到终态，再按 notice
  序号数值升序逐条归档**，任一移动失败即停止该组后续移动；不得提前归档未 ack notice，不得删除归档历史。
  模板见 `templates/notice-template.md`。

## 4. 报告（执行者 → 主脑）

报告必录：

1. 与任务书相同的路线坐标三行
2. 实际执行的任务版本（R/v）与执行批次；基线 SHA → 本地提交 SHA（分支名；文件数与增删行；不推送不合主不归档）
3. 实际改动：逐文件/逐块说明，含越界行为的显式披露
4. 验收逐项对照：任务书每条验收 ↔ 真实命令与真实结果（不得用 skip 冒充绿）
5. 未验证项 / 阻塞 / 剩余问题
6. 自审：对照任务书逐项自审目标、边界、语义线与收尾检查

报告在 EV/工作目录审校定稿后**一次性完整写入**，用同文件系统临时文件一次 `os.replace` 移入 `report/`；
临时文件一律不得放在任何信箱目录内，禁止先交草稿再覆盖润色。同一活跃报告文件写后再改会触发
`mutated_without_version_bump` 异常事件。交报告后如需更正，用新 R 返工轮或新 v 修订文件名，不要原地覆盖活跃文件。

执行者交报告后停写、进入等待复审；**不以自述代替证据**，主脑逐树审查实际差异
与独立复验后才决定通过或返工。返工用原分支 + 新 R 轮文件。

模板见 `templates/report-template.md`。

## 5. 信箱监控（mailbox-watch）

- 主脑与执行者在首次启动和会话恢复时执行 `mailbox-watch.mjs ensure` 拉起**常驻 worker**，
  **同身份仅一份**；`ensure` 幂等：健康实例返回 `already_running`；缺失或陈旧实例重新布防。
  注意 `ensure` 只管 worker，**布防闭环还需要会话内受跟踪的 `wait`**（见下）。
- watcher 每次扫描分配给当前身份的任务及必要归档，比较「上一份已通知快照」推断新增、
  追加、更新、返工、取消、归档与异常消失；不维护永久 seen 名册。一次退出返回综合变化
  列表和当前任务总表，快照只保留活跃链、活跃 notice 与 pending 批次。`task_appended` 的真实含义是
  **信箱非空时追加投递一条新任务链**，不是向已有任务链追加说明；同链非合同协调使用 notice。
  notice 使用独立快照与事件，不进入 `currentAssignments` 或任务版本状态机；`notice_expired` 为正常低优先级终态事件。
- 综合通知成功输出后才推进快照；Agent 读取整批、保存执行计划/TODO 后执行
  `mailbox-watch.mjs ack --notification <id>`。未 ack 批次到期重投，ack 只表示接住，
  不表示实施完成。`pending` 查询待确认批次，`status` 查询实例与快照状态。
- watcher 正常事件退出前默认创建继任进程，并将每代综合通知原子写入有界 outbox。
  Agent 把 `mailbox-watch.mjs wait --after-sequence <已处理序号>` 作为受跟踪后台任务；
  新序号通知落盘时 wait 输出并退出，从而唤醒 Agent。收到唤醒后先 `ensure`，处理并 ack，
  再以本次序号重新运行 wait。收到 `stop` 后 watcher 与 wait 均退出。
  配置、身份、锁或状态损坏不自动重启；瞬时信箱错误有限退避重试。
- outbox 只保留**可投递**的通知：pending 存在时只保留当前 pending 的文件，pending 为空时只保留
  无需 ack 的通知；合并新事件取代旧 pending、`ack`（CLI 写入即清）、worker 消费 ack、以及每次扫描
  都会对账清理被取代/已 ack/升级遗留的旧 `notificationId` 文件。序号最大的那一个文件永远保留，
  作为序号兜底（状态文件被删后 sequence 仍从 outbox 接续）。`wait` 只交付**当前 pending（且其 ack
  尚未写出）**，pending 为空时只交付无需 ack 的通知；消费者不会再拿到必定 ack 失败的过期 id，也不会
  被同一通知反复唤醒。ack 文件损坏或与文件名不匹配时 `wait` 显式报 `WATCH_ACK_CORRUPT` /
  `WATCH_ACK_MISMATCH`，不会把 pending 当作已 ack 而永久跳过。
- **整体清空即重置**：状态文件与 outbox 同时被清空后序号从 1 重新开始（无其它隐式兜底）。持旧游标
  的 `wait --after-sequence <N>`（N 大于当前序号）会显式失败 `WATCH_AFTER_SEQUENCE_AHEAD`，不会
  静默跳过新通知；恢复流程应先 `status` 取 `sequence`（或用 `--after-sequence 0`）再重新起 `wait`。
- `wait` 必须作为**宿主 Agent 会话的受跟踪后台任务**运行：游离/脱管的 node 进程即使收到通知
  退出也不会唤醒会话。自检：确认 `wait` 由当前会话的后台任务工具启动、且在任务列表中可见。
- `status` 的 `waitPresences` 数组列出**本 stateDir 内**落了 presence 的 `wait` 进程
  （`pid / mode / agent / afterSequence / startedAt / ageMs / alive`）：**只反映本机存在该进程，
  无法证明它挂在哪个宿主会话下**；正常情况下 `alive=false` 或空列表说明 `wait` 没在跑或已退出未重挂，
  但这不是绝对保证——时钟回拨、pid 复用、机器休眠与并发读写都可能造成短暂误判，只作排障线索。
  数组含本 stateDir 内**全部身份**的标记，调用方必须按 `mode` + `agent` 过滤后再判断。
  presence 是旁路观测文件（`<mode>-<agent>.wait-presence.<pid>.json`，按 pid 分文件：同身份挂两条
  `wait` 时互不覆盖，退出只清自己那一份），不参与锁仲裁。读取是**严格匹配**：文件名 pid 必须与内容
  `pid` 一致、`<mode>-<agent>` 前缀必须与内容一致，v0.2.3 的单文件 `<mode>-<agent>.wait-presence.json`
  **不再被读取**（旧 `wait` 进程退出时自行清理）。`alive` 判定：pid 不存活立即 `false`；pid 存活但心跳
  超过 15s 判 stale；`updatedAt` 超前当前时间 2s 以上按时钟异常记 `false`。被杀/异常退出留下的陈旧文件
  会在**下一次 `wait` 启动时**清理（`status` 保持纯只读，不做清理）：本 stateDir 内**所有身份**的
  「pid 已死」按 pid 文件，以及**同身份**的 legacy 单文件（内容可解析且 pid 仍活即旧 `wait` 还在跑时保留，
  否则——含内容不可解析——删除）。pid 复用只会让陈旧文件晚清，不会误删活进程的标记。
- `ensure` 的成功返回（`started` / `already_running` / `delivered`）附带 `sequence`（**读取时的最大序号，
  不等于「已处理序号」**）、`pendingNotificationId`（未确认批次 id，无则 `null`）、`pendingSequence`
  （该批次序号，无 pending 时为 `null`）与条件化的 `next`：`ensure` 只保证常驻 worker 在跑，
  **不会唤醒会话**；有未确认批次时 `next` 直接给出 `ack --notification <id>` 与
  `wait --after-sequence <该批次序号>` 的**具体数值**（直接按当前最大序号起 `wait` 会跳过这条 pending；
  状态里该批次 `sequence` 缺失时退回占位符 `<该批次序号>`）；无 pending 时才提示用「你最后已处理的序号」
  起 `wait`。两种情况都要求每次 ack 后以**刚 ack 的那一批**的序号重挂（不要按当前最大序号去猜）、
  交报告结束回合前确认其仍在运行。这些字段在**输出前重读一次状态**后给出；重读失败退回 `ensure` 开头的
  快照（`delivered` 分支还会并入已投递事件自身的序号与通知 id，保证不低于它），**不会**让已布好防的
  `ensure` 变成失败。重读后的值仍可能与随后发生的并发变化有偏差：拿到 pending 就先读、先 ack，再按返回的
  `pendingSequence` 重挂；`ack` 返回 `superseded` 时改查 `pending` 取新批次。
- `wait` 可能以非零退出并把 `watch_error=...` 写到 **stderr**（如 `WATCH_WORKER_DEAD`、
  `WATCH_STATE_CORRUPT`）；收到 `stop` 时以 exit 0 输出 `{"status":"stopped"}`。两者都不是通知：
  消费者必须先检查退出码与 stdout 是否为通知格式再处理。
- 脚本路径与参数：始终用**主仓绝对路径**脚本，并显式传 `--mode` 与
  `--state-dir <主仓>/<config.stateDir>/mailbox-watch`（默认 `<主仓>/scripts/.run/mailbox-watch`，
  注意是状态目录下的 `mailbox-watch` 子目录，不是 `config.stateDir` 本身）；**执行者**再显式传
  `--agent <花名>`，**主脑不得传 `--agent`**（主脑身份只能由主树/身份文件解析，CLI 指定会被
  `WATCH_BAD_ARGS` 拒绝）。参数语义：`--state-dir` 省略时默认即 `<主仓>/<config.stateDir>/mailbox-watch`，
  故显式传默认值与省略等价；`--mode` 若显式传必须与当前解析角色模式一致（主脑 `report`、执行者 `task`），
  不一致才报 `WATCH_BAD_ARGS`；执行者显式 `--agent` 会**优先于树内身份文件**解析（不会与身份文件比对报错），
  适合跨树查状态，但在本树布防若填错花名会静默指向他人信箱，务必填本人花名。从执行树调用与从主仓调用
  解析到的身份与默认参数可能不同，混用会形成同身份两条 worker 链互踢。
- 发现同身份多实例时的标准收敛：`stop`（显式 `--state-dir`）→ 核实无同身份残留 node 进程 →
  `ensure` → `pending`/`ack` → `wait --after-sequence <本次已 ack 或最近已处理的序号>`（有 pending 先按上文
  处理，不要用「当前最大序号」）。worker 换代时先写交接标记
  （`<mode>-<agent>.handover`，继任者落锁即清除）、再拉起继任者、最后释放锁；继任者落锁前仍有约
  0.2–1 秒无锁窗口——**v0.3.1 起的等待与接管规则见下文「读者按 `state` 决策」条目**（v0.2.6 的
  「见新鲜标记 / 锁文件 / 状态文件迹象短轮询」已由标记 `state` 决策取代）。`ensure` 输出带 `spawned`
  字段：未拉起候选时为 false；拉起后若落锁者不是自己拉起的进程，如实报 `already_running`
  （`spawned: true`）。锁仲裁保证不会永久双持；锁文件半写按瞬态重试，稳定损坏才 `WATCH_LOCK_CORRUPT`。
- **本机成员 watcher 异常的会话级兜底闭环（主脑负责）**：
  ① 先跑 `doctor --json`，结合 `mailbox-watch status` / `pending` 按 `mode + agent` 过滤，区分
  `worker-only` / `wait-only` / `stopped` / `blocked`；无 blocker 的 worker 缺失可先 `ensure`。
  自动模式下缺 alive `wait` 才触发会话恢复；人工 `pending` 轮询模式不挂 `wait`，`worker-only` 属预期，
  仅 worker 缺失/不运行或 pending 无人消费时触发。需要恢复时优先定位该成员的原 Agent 会话。
  ② 仅在用户单独明确授权桌面 GUI 自动化后（不包含在任何「全部默认」或初始化总授权中），主脑可使用
  Computer Use 或同等「能看屏 + 模拟键鼠」能力定位该成员已有会话，按模式提醒：
  自动模式执行 `ensure` → 读取 `pending` 整批并保存计划/TODO 后 `ack` → 以实际已 ack 批次的
  `sequence` 重挂当前会话受跟踪 `wait`；人工模式执行 `ensure` → `pending` → 保存计划 → `ack`
  → 继续手动 `pending` 轮询，不挂 `wait`。随后核对 `currentAssignments` 与工作树现状再继续原任务。
  优先恢复原会话，不开重复窗口；主脑不得代成员 ack，也不得借「继续」扩任务、改 R/v、重置、强制换基、
  重做已完成报告或推送。
  ③ 配置/身份/锁/状态损坏（尤其 `WATCH_LOCK_CORRUPT` / `WATCH_STATE_CORRUPT`）或原因不明时停止自动
  恢复、保留现场并上报，不反复 `ensure` 或注入消息。GUI 每步核对成员花名、工作树与输入框焦点，仅向已确认的
  目标 Agent 对话输入区输入；不得向非目标成员会话的 shell/编辑器、不明窗口或终端 shell 提示符输入。
  无能力、未授权、找不到原会话、约 2 分钟或连续 3 次动作无进展时，退为
  一成员一张恢复卡或请用户介入。
  ④ 发送提醒不等于恢复完成。主脑必须重跑 `doctor --json` / `status` 复核：自动模式以该成员
  `workerRunning && waitObserved`（`armed`）闭合；人工 `pending` 轮询模式核对 `workerRunning` 与人工
  轮询已恢复。仍异常就报告具体状态与错误，不得以消息已发送、窗口仍开着或 worker 存在冒充闭环。
- 交接标记自 v0.3.0 起写 **v2 格式**（tmp + rename 原子替换）：`{v:2, state:'handing-over', at, pid,
  reason:null, failedAt:null}`；v0.2.x 写者只有 `{pid, at}`（无 `v` / `state`），新读者归一化为「旧格式」
  （忽略其 `state` / `reason` / `failedAt`，只保留 `pid`）。写失败 best-effort、不阻断换代；v0.3.1 起写失败
  发 `WATCH_HANDOVER_WRITE_FAILED`（stderr、去重）。
- **v0.3.1 起读者按 `state` 决策**（实现契约见 `docs/watch-handover-design.md` §3）：
  优先级为 `stop` 文件 > 锁 running > **锁损坏（`WATCH_LOCK_CORRUPT` fail-closed）** > 标记 `state` > 冷启动迹象。
  - `handing-over`（v2，**不看新鲜度**）或「旧格式且 `at` 新鲜」→ **不拉起**，等满
    `deadline = min(at + 5000, now + 5000)`（入口判定一次并固定分支；等待循环只在锁出现、标记变 `failed`、
    标记被删 / 损坏 / `at` 变化时动作）。
  - 到期：v2 标记 → 写 `failed`（`at` **沿用原值**、`failedAt` 记判定时刻、`reason='handover-timeout'`；
    写前查锁不 running 且前态仍为 `handing-over` / 旧格式，前态不符即放弃写入但**仍告警并接管**）+
    `WATCH_HANDOVER_TIMEOUT` 警告 → 接管；旧格式 → **静默接管**（不写 `failed`、不告警）。
  - `failed` → 立即接管（留诊断痕迹，由下一个落锁者或 `stop` 删除）。
  - 锁文件存在但 pid 已死 + 标记 `none` / `corrupt` → `WATCH_WORKER_VANISHED`（+ `WATCH_HANDOVER_CORRUPT`）警告 + 接管。
  - 旧格式已过期 / `corrupt` / 无标记 → 现有迹象逻辑（状态文件存在则约 1 秒轮询，否则立即）；`corrupt` 发
    `WATCH_HANDOVER_CORRUPT`，旧格式过期静默。
  - 警告一律 **stderr**、进程内按 `(code, detail)` 去重；`ensure` / `wait` / worker 的 stdout 保持纯 JSON。
    写 `failed` 失败发 `WATCH_HANDOVER_WRITE_FAILED`，不阻断接管。
- `wait` 运行期（v0.3.1）：已见过 worker 运行后锁缺席时，若标记为 v2 `handing-over` 或「旧格式且当时未过期」，
  把既有的 2 秒判死**顺延到入口 `deadline`**；到期按上面的分支处理（v2 写 `failed` + 警告，legacy 静默），
  随后仍以非零 `WATCH_WORKER_DEAD` 退出（不拉起候选、不改唤醒语义）；标记被删 / 变 `failed` / 变 `corrupt` /
  `at` 变化则顺延失效，回到 2 秒判据（不重新计时）；同一枚旧格式标记自然越过新鲜期**不算失效**。
- `ensure` 撤销 stop 请求时**先删标记、再删 stop 文件**（stop 仍在时并发读者走优先级 1，不会误接管）。
- `status` 自 v0.3.0 起新增两个**只读**字段：`handover`（`{state, at, ageMs, reason, failedAt, legacy}`，
  无标记或标记损坏时为 `null`；旧格式标记归一化为 `state:'handing-over'` + `legacy:true`）与
  `handoverCorrupt`（标记文件存在但不可用）。读取对半写做短重试（v0.2.x 写者用非原子 `writeFile`），
  读取错误（如标记路径被建成目录）按损坏处理、**`status` 不得因此崩溃**，且**不写 stderr**；展示优先级为
  `stop` 文件 > 锁 running > `handover`（`status` 输出原始字段、不做掩盖）。
- `ack` 定点操作幂等：已确认 id 返回 exit 0 + `already_acknowledged`；本 watcher 发出过但已被后继批次
  取代的 id 返回 exit 0 + `superseded` 与 `supersededBy`，**不会顺带 ack 后继通知**，主脑读取后继后仍须
  显式 ack 新 id。确认/取代历史在投递状态中各有界保留最近 100 条。完全未知或伪造 id 才以
  `WATCH_ACK_MISMATCH` 非零失败；此时改查 `pending` 取当前 `id`/`sequence`，不要盲目循环 ack。
  `status` 顶层也带 `sequence`，无 pending 时用它或最近一次 `event.sequence` 重新 `wait`。
- `task_archived` / `report_archived` 属终态生命周期通知：若 `currentAssignments` 为空且无新任务，
  只需 ack 并以本次 `event.sequence` 重新 `wait`，无需再做实现工作。
- 执行者身份解析链：CLI 参数 > `TEAMWORK_AGENT` 环境变量 > 树内 `.teamwork-identity.json`
  > 执行树目录名映射。主脑只能由身份文件或主树（强制 host 核验）解析，CLI/环境变量
  不得指定主脑。跨机器布局一律用 `identity.mjs init --agent <花名>` 写身份文件，不靠目录名猜。
- 收信为异步可取消任务，网络等待期间继续扫描本地信箱。worker 退出前若有 pull 在跑，**最多等 2 秒**
  决定是否取消它（等待发生在写交接标记之前，不拉长无锁窗口）；若取消落在 fetch 的合并阶段
  （`cancel` 只置标志不 abort），仍等当前 merge 结束（受 transport 自身超时约束）才退出，不半途丢下
  工作区。主脑（report 模式）在**正常退出、`stop` 与信号退出**时都会在 stderr 打印一行
  `pull_summary=attempts:N failures:M`——收信事实由 watcher 自己记，不依赖子进程是否来得及打印
  `pull_warning`。`failures` 计入本轮收信**未成功**的情形（`failed` / `diverged` / `dirty-worktree` /
  promise reject），退出时自身取消（`cancelled`）不计。
- watcher 单实例锁是轻量 PID 活性锁，与 gate-lock 的活性通道语义不同：持有者死亡可自动
  回收；PID 被复用时 fail-closed 并给出人工核处指引，不按年龄强抢。

## 6. 工作树模型

- 固定执行树一人一树（名册 `worktree` 声明目录名，与主仓同级），不按任务建树。
- 空闲树保持 detached；有任务才建 `feat/<task>-<agent>` 分支，无改动不建空分支。
  同基线兼容任务可共享一个执行批次和分支，但每条任务链独立提交报告与验收证据。
- **主树仅主脑写入**；基线/全局性改动只能由主脑在主树实施、验证并提交，再同步执行树，
  禁止在执行树直接改基线。
- 换基只走 `worktree-sync.mjs sync <花名> --to <稳定SHA>`：有活跃任务/报告、取消待确认、
  脏树、未合入提交或本机信箱缺失一律拒绝；`--to` 只接受提交 SHA。禁止裸 pull、禁止任务中换基。
  推荐顺序：**上一链归档 → `worktree-sync` → 发布下一任务书**，避免先派单再把换基拦截。
- 执行树目录名不得与主仓目录名相同（会被解析为主树）；已注册但目录缺失（prunable）
  或与主仓同名的树，`status` 显式标记（`missing` / `conflictsMain`），`sync` 一律拒绝。
- 执行者本地提交并自审后报告、停写；主脑复审后 `git merge --no-ff` 合主树，
  全量验证全绿才推送、归档；内容修订归档旧 v，报告后返工在原分支加新 R 轮。
- 删树前四核：报告归档；`git cherry` 零未合入；脏树无独有内容；跨树链接不指向待删树。

## 7. 门禁互斥（gate-lock）

- 同机跨工作树共享一把锁（主仓 `<stateDir>/gate.lock`）：主脑跑全量门禁/长管线时，
  执行者的域门禁与针对性测试必须经 `node gate-lock.mjs run -- <命令>` 互斥，
  禁止并发重负载。
- `gate-lock` 服务测试/门禁与框架写操作互斥。业务项目 10–30 分钟的生产数据回填/激活长窗口不宜长占
  `gate-lock`，否则短 `--wait` 的针对性测试会饿死；长业务窗口应持有项目自身的生产数据写锁。
- 若测试通过仓库根数据哈希金丝雀等机制与生产数据写互斥，项目应另维护**数据写窗口标志文件**及测试包装：
  维护任务独占置标志，测试进入前在自身等待预算内等标志清除，结束清理；这与 `gate-lock` 分层，不能用
  “门禁锁空闲”推断“测试可以安全触碰生产数据根”。
- **唯一锁身份**：相对路径以主仓根为基准；创建父目录后取 realpath，再拼规范化锁文件名。
  Windows 路径大小写归一，锁文件、通道前缀、旧代扫描和诊断共用该身份。不得用会随接管
  变化的 dev/ino 作长期锁身份。父目录被替换（junction/软链换指）会改变路径型锁身份并
  遗留旧代持有，替换前必须确认无持有者，禁止在持锁期间替换。仓外使用相对
  `TEAMWORK_GATE_LOCK_PATH` 一律拒绝；仓外 `release/status` 必须显式设置绝对锁路径，
  不得猜另一把锁。
- 锁记录 = pid + owner + token + **按代独立的活性通道**（unix socket / Windows
  named pipe，Node net 内置零依赖）。通道地址由规范锁身份 + PID + token 派生，跨代不共享；
  持有者判定走**通道握手**：token 一致 = 同代存活（可重入）；连接拒绝/通道不存在 =
  确证已死（含 PID 复用，可接管）；token 不符 = 其他持有者不可抢；超时不可判 =
  fail-closed。握手只返回 trusted/accepted，不向连接方泄露锁 token。
  **不依赖任何 OS 进程启动时刻，全平台语义统一**；陈旧接管走 CAS 隔离复核，
  年龄绝不参与判定。获取前扫描同锁前缀的旧代通道；即使锁文件被外部删除，旧代仍活跃
  或不可判时也拒绝新持有者，不允许并行双持。Unix 仅清理“连接 dead 且 PID 确证死亡”的
  残留 socket；PID 复用时保留垃圾而不冒险删除。
- **持有生命周期** = acquiring → held → releasing → released/lost；释放幂等并共享同一
  Promise。库层 `allowRemoteRelease:true` 自动安装默认释放处理器。CLI `acquire` 重入显式
  `GATE_LOCK_REENTRANT_ACQUIRE`；库内同源重入全平台可用，嵌套 `gate-lock run` 不受影响。
  旧版无通道记录按保守口径处理（仅死 PID 可接管）。
- 推荐 `run -- <command...>` 自动释放。`release --token` 只用于常驻 `acquire`：经认证通道
  请求持有者自己删锁并关通道，两者完成才报告成功；锁文件已删时可经旧代通道完成收尾。
  通道关闭有强制断连、超时 `unref` 兜底。
- 故障统一分为 BUSY / UNAVAILABLE / CORRUPT / RELEASE_FAILED / 用法错误，扫描不可判
  fail-closed 且不落锁。错误与 `status` 输出不泄露真实 token；`acquire` 只在创建持有
  关系时输出一次释放所需 token。损坏记录显式 `GATE_LOCK_CORRUPT`。
- 跨机器协作时每机一把锁，各自独立。

## 8. 任务链状态推导（chain-status）

- 状态唯一事实源 = 信箱目录（含 archive/），不读执行树副本，不维护第二状态正本。
- 推导态：待实施 / 返工中 / 待复审 / 待复审·版本落后 / 取消待确认 / 取消与报告竞争 /
  已取消 / 归档完成 / 异常。
  - 当前版本 = 最高 R、最高 v 及其生命周期；旧 v 归档是正常历史，不算同轮重复。
  - 报告存在 ≠ 验收通过（待复审就是待复审）；链归档 ≠ 路线事项完成。
  - 同版本任务书与报告同在活跃区 = 待复审；报告 v 低于当前任务 v = 待复审·版本落后。
  - 取消文件活跃且无回执 = 取消待确认；取消回执存在 = 已取消；取消与普通报告竞争需主脑裁决。
  - 取消链不等于事项完成；取消后事项仍开放，除非另有验收完成链。
  - 报告无对应版本任务书、R/v 缺号、同版本重复、当前版本活跃/归档双挂、报告版本高于
    任务书版本、执行者或角色地址不符 = 异常，显式非零退出，不得猜测。
  - **只有涉及活跃条目的不一致才致命**：活跃孤儿报告、活跃/归档双挂同版本、活跃取消缺基础版本、
    活跃角色与命名问题 = 异常，显式非零退出，阻断换基与门禁。轮次缺号按「缺口是否低于链内最小
    轮次」分级：链内确有归档任务书且缺口低于最小轮次（v0.1 从 R1 起步的历史前置缺口）仅审计；
    其余缺口（纯活跃链的任意缺口、归档与活跃之间的编号跳跃）致命。修订缺号按「该轮是否有活跃
    任务书」分级。
  - **纯归档来源的历史不一致不判异常**：归档区缺号、归档内同版本重复、归档配对与角色问题、归档孤儿
    报告等一律降级为 `archiveNotes`，以 `CHAIN_ARCHIVE_INCONSISTENT` 审计提示透出；归档区无法解析
    的文件以 `CHAIN_ARCHIVE_UNPARSED_FILE` 审计提示透出；纯归档链（活跃区无任何文件）的任何不一致
    都仅审计。两者都**不阻断换基与门禁（含 `check-roadmap --strict`）**，仅供审计；旧链续做
    （归档 R1 + 活跃 R2）因此不再被历史卡住。
- 事项完成只以出口验收并撤出活路线图为准。路线治理的三层模型、活路线图约定与
  归档撤出见可选模块 `docs/roadmap.md`（配置 `roadmap` 块启用）；不启用该模块的
  项目路线图治理自择，任务书/报告的路线坐标三行仍为必录。

## 9. 纪律红线（继承自源项目，与机制配套）

- 事实高于指令：指令与可验证事实冲突时以事实为准，如实上报。
- 执行者不得扩面、跳验收或以自述代替证据；主脑复审看实际差异不看报告措辞。
- 提交一个主题一个提交；评审修复引用 finding 编号。
- 密钥、token、客户账号信息严禁入仓；`.teamwork-identity.json` 等本机文件不入仓。
- Windows Git Bash 谨慎使用含 `..` / `:` 的 pathspec；禁止用 `2>/dev/null` 吞 Git 报错。

## 10. 联邦：多机结对与机间委派

- 每台机器 = 一个结对小队（1 人类开发者 + 1 主脑 + N 执行者）。机内闭环（信箱派单、
  换基、门禁锁）各机独立运行，断网不阻塞；联网只做两件事：同步信箱（看全局）、
  同步委派单与 PR（机间结对）。
- **机间委派不走信箱**：项目负责人与本机主脑把大里程碑/模块委派给另一台机器的
  小队，载体 = **独立目录 `delegations/`**（与信箱平级，含 archive/）+ Git PR。
  委派单命名 `delegation-<taskname>-<委派方机器id>@<承接方机器id>.md`
  （模板 `templates/delegation-template.md`；返工追加 R<n> 轮），状态在正文标注
  （open / in-progress / in-review / merged / rejected）。
  承接方在本机把委派单拆成若干机内信箱任务执行；交付 = 推分支 + 开 PR；
  委派方主脑按 PR 复审、合并，通过后归档委派单。
- **PR 交付的硬要求**：PR 必须附承接方机内任务链摘要（`chain-status --machine <id>`
  输出）与门禁证据——委派方不复制对方过程，但要能核验证据链。
- 机间合并冲突只可能来自代码与委派单，不会来自信箱（各机只写自己子目录）。
- 他机入场：在本仓克隆上运行 `init --coordinator <他机主脑花名>`，init 自动追加
  新机器段（保留既有机器段），提交推送名册后各机即可看到新小队。
