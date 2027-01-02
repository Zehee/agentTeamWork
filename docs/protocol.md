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

- **官方撤回与归档工具 `mailbox-task.mjs`（推荐主脑使用，替代手写 `mv` + `git add -u`）**：
  - `node scripts/agentTeamWork/scripts/mailbox-task.mjs cancel --task <纯基名> --to <执行者> --reason <单行原因> [--version R0v0] [--apply [--stage]]`：
    `--version` 是版本标签（`R0v0`、`R1v2`），脚本自动生成合法文件名后缀（R0/v0 省略，`-cancel` 紧跟版本后缀，如 `task-fooR1-v2-cancel-kimi@neko.md`，
    绝不会生成非法的 `R0`/`v0` 文件名）。预检无已有活跃撤回、唯一活跃原任务（多活跃版本报 `TASK_ACTIVE_AMBIGUOUS` 不猜选）、目标不覆盖，
    **遇到该基名任意活跃报告（含旧版本报告）一律报 `TASK_REPORT_CONFLICT` 不撤回**（不制造取消竞争或旧报告残留），且该基名无活跃未解析/notice 异常（否则 `TASK_BASE_PROBLEM`）。
    内容从原任务书保留坐标三行/基线/执行者/分支等元数据并改写任务版本、替代版本、修订原因、执行影响、取消原因，并附停止/现场/回执要求。
    落盘先在已确保存在的 `task/archive/` 写非 `.md` 临时文件（`finally` 强制清理临时文件）再原子改名为 `-cancel` 任务，随后把
    原普通任务移入 `archive/`（单次同卷原子 `renameSync`，无「活跃与归档双份并存」窗口，复核目标不存在且带瞬态锁重试），复核状态 `取消待确认` 且唯一活跃项为 `-cancel` 文件；移动与复核阶段任何失败逆序回滚。
  - `node scripts/agentTeamWork/scripts/mailbox-task.mjs archive --task <纯基名> [--to <执行者>] [--version <label>] [--apply [--stage]]`：
    仅当链当前状态为 `待复审`（普通链）或已回执的 `已取消`（撤回链）且活跃区恰有唯一任务书、唯一精确同 R/v/lifecycle 配对报告、无其他活跃残留时执行（链归属判定按文件名解析 `entry.base` 精确相等 + 放宽版本段与 agent 词表/单段发件人 + 收件人 token 锚定正则回退，不误伤相邻基名也不漏本基名 `task-bare.md`、`R0`/`R01`/`-v0` 或未知收发件人等畸形文件）；
    移动顺序严格为**先 report 再 task**（消除活跃孤儿报告中间态），随后把该链活跃 notices **按 `sequence` 数值升序**移入 `task/archive/`（预检目标均不存在，
    任一移动或执行后复核失败即逆序回滚已移动文件），执行后复核链达 `归档完成`/`已取消`、无活跃残留且无新增 `problems`。
  - `archive` 额外预检：该链关联的任何活跃 `problems`（含无效 notice `CHAIN_NOTICE_INVALID` 与不可解析活跃文件 `CHAIN_UNPARSED_FILE`）报 `ARCHIVE_ACTIVE_PROBLEM` 拒绝，
    **绝不借归档把活跃异常降级隐藏或留下未解析活跃残留**；执行后复核也要求本基名相关活跃 `problems` 为 0。
  - **严格参数与新鲜度**：空内联值（`--version=`、`--to=`、`--mailbox-root=` 等）、布尔 flag 带值、前导零版本标签（如 `R01v0`）一律报 `TASK_BAD_ARGS`；
    `--version` 标签仅接受无前导零的 `R<n>v<m>`（含 R0v0）及 `-cancel` 后缀（`-cancel` 在正则第 3 组判定，合法 `R0v0` 为普通 `active`）；重建参数一律以 `--name=value` 内联形式传递，`--reason=--前缀` 也不会被误判成 flag。
    `applyTaskPlan` 执行前会用当前磁盘参数重建计划并比对内容/移动/notices 指纹，**包括重建本身因状态漂移失败在内的所有漂移统一报 `TASK_PLAN_STALE`**（未写盘，需重新 dry-run）。
    文件移动在主脑单写者前提（`archive/` 仅主脑写入）下用单次同卷原子 `renameSync`（移动前紧邻检查目标不存在、遇 EPERM/EBUSY/EACCES 短退避重试，无 `link+unlink` 双份窗口）；回滚时若原路径已被外部重建则显式列入失败清单而不静默跳过。
  - **默认 dry-run 零写盘**（不改文件也不改 git 索引），输出 JSON `status:'planned'`、创建内容、移动清单与 `gitAddCommand`；`--apply` 才写盘。
    `gitAddCommand` 在 dry-run 与 `--apply`（无论是否 `--stage`）中都一致：**模拟移动完成后的精确暂存集合**（`git ls-files` 中 tracked 的旧源删除路径 + 全部新目标路径），
    形如 `{ cwd, argv: ['git','add','-A','--',...], env: { GIT_LITERAL_PATHSPECS: '1' } }`——未跟踪就被移走的旧源不在列表里，因此落盘后手动执行该命令绝不报 `pathspec did not match`。
  - **`--stage` 边界**：必须搭配 `--apply`（单独加报 `TASK_BAD_ARGS`）。仓内性/索引预检在移动前完成：路径不在仓内或索引读取失败时在**零文件移动**时报 `TASK_STAGE_OUTSIDE_REPO` / `TASK_STAGE_GIT_FAILED`。
    落盘与链复核成功后执行 `git add -A -- <精确路径>`（`GIT_LITERAL_PATHSPECS=1`，`-A` 仅作用于精确路径列表）：若此步失败（如 `.git/index.lock` 被占）**不回滚已复核文件**，
    报 `TASK_STAGE_FAILED` 并在 stderr 第二行 JSON 给出 `{ moved, createdFiles, gitAddPaths, gitAddCommand, gitStaged:false }`——**只重新执行返回的 `gitAddCommand` 完成暂存**（文件已落盘，不要重跑已完成的 `cancel`/`archive` 子命令，那会被前置状态预检拒绝）；`gitAddPaths` 为空时拒绝执行裸 `git add -A`。
    CLI **绝不执行 `git commit`**。已分发入仓（在 `init` 复制清单与 `doctor` `RUNTIME_REQUIRED` 中）。
- **链身份与同基名多执行者约束**：链身份仍是去掉 R/v/cancel 的基名（本版不把执行者塞进链 key，也不改变 `task_appended`/notice 归属）。
  同一基名不得同时存在两个不同执行者收件人的活跃任务书——出现这种半撤回/改派重叠时 `chain-status` 判为 `异常`、`blocking:true` 并给出
  「多个执行者收件人」错误，阻断换基与门禁。跨执行者改派必须先完成前一执行者链的回执与归档（或另用带执行者区分的新 taskname），不得手写部分移动留下重叠。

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

### 治理扩展与 review-strict profile（governanceProfile / extraGovernanceRules）

项目级治理规则通过 `teamwork.config.json` 配置（也可在 `init --answers` 同名给出）声明，**不需要改 `init.mjs` 或模板**：

- `governanceProfile`：`'default'`（默认）或 `'review-strict'`。`review-strict` 官方规则完整定义如下：
  1. **发布前事实核查**：任务书每条基线事实断言须标明 `主脑读码核实（文件:行号）` 或 `主脑实测（探针构造与落点）`；
     读码不可定论项（终态可达性、精确异常类型、精确计数等）主脑发布前先在临时目录跑探针核实（重负载经 gate-lock、用完清理），
     与基线冲突先修订任务书条款再派单，不留给执行者停工兜底。
  2. **测试分级**：执行者只跑与改动直接相关的针对性测试文件/用例（经 gate-lock 互斥）；全量回归由主脑在合入验收时统一执行。
     纯代码单元测试与项目要求的快速门禁不受全量测试限制，全量门禁的具体命令由项目任务书/协议指定。
- `extraGovernanceRules`：单行纯文本规则数组（缺省 `[]`）。元素须非空、写盘前 trim、不得含换行/控制字符（含 C0/C1、U+0085、
  U+2028、U+2029）或 `<!--`、`-->` 标记；以纯文本 bullet 渲染，不执行任何命令。`answers` 中省略这两个字段 = 保留既有配置；
  显式 `governanceProfile:"default"`、`extraGovernanceRules:[]` = 清空对应定制。
- **双受管段隔离与标记 fail-closed**：核心段 `<!-- agentTeamWork:START/END -->` 保持精简约束（标准夹具 ≤50 行、≤4500 字节），
  自定义/扩展规则写入紧随核心段 END 之后的独立受管段 `<!-- agentTeamWork:governance:START/END -->`（上限：20 条规则、单条 ≤200
  Unicode 码点、总计 ≤6000 字节、≤40 行）。默认 `default` + 空数组时不生成治理扩展段；配置清空后重跑 init 精确还原（按原文件多数 EOL
  渲染核心段与治理段（CRLF/LF 多数决），段外手写规则、连续空行乃至核心 END 后紧接无换行文字的边界均逐字保留）。init 在 `--inspect`/`--plan`/`--yes`
  校验两套标记各自至多一对、成对且 START 在 END 前、治理段必须依附核心段存在且位于核心 END 之后、不与核心段重叠；孤立、重复、逆序、交叉或「只有治理段
  无核心段」标记一律在 `blockers` 返回 `INIT_AGENTS_MARKERS_CORRUPT` 并零写盘阻断。`--plan`/`--yes` 还会同时检查 **HEAD 与索引（`:AGENTS.md`）** 中的
  标记完整性：任一位置标记损坏即报 `INIT_AGENTS_MARKERS_CORRUPT` 拒绝覆盖暂存区或历史版本，绝不猜测配对或误删段外内容。
- **预算预检不静默截断**：`init --inspect` 与所有 `--plan` 结果（含 blocked）输出 `agentsBlockBudget` 对象：核心指标为
  `available / bytes / maxBytes / lines / maxLines / coreOk`（不可计算时 `available:false` 且 `bytes/lines/coreOk` 为 `null`，如配置损坏或
  本机段未登记）；`governance` 含 `available / bytes / maxBytes / lines / maxLines / rules / maxRules / maxRuleChars / ok / issues`
  （配置不可用时 `available:false`、`ok:null` 与数值 `null`）。只有 `governance.available && governance.ok === false` 才在 `blockers`
  返回 `INIT_GOVERNANCE_BUDGET_EXCEEDED` 并在 `--yes` 写盘前拒绝；核心段指标仅透明披露（不阻断正常长路径/host）。治理规则含非法字符或未知字段
  按 `INIT_CONFIG_INVALID` 阻断。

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
  **同身份仅一份**；`ensure` 幂等：健康实例返回 `already_running`；缺失或陈旧实例重新布防；`ensure` 只拉起常驻 worker，**不会直接唤醒会话**（游离 `wait` 也不唤醒）。
  唤醒通道分层（名册 agent 的 `wake.kind`，`WAKE_KIND_META` 单一事实源）：`session-wait`（默认）布防闭环还需要会话内受跟踪的 `wait`（见下）；`codex-queue`（push；v0.7.1 起含 `command-argv` 等其他 push 驱动）与显式 `manual-pending` 不挂也不运行 `wait`（`wait` 会被拒 `WATCH_WAIT_NOT_EXPECTED`），仍要求 worker `ensure`（`pending`/`ack` 依赖 worker `confirm` 落盘的 `pendingNotification` 与 `notificationId`）。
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
  再以 `ack` 返回的 `nextAfterSequence` 重新运行 wait。收到 `stop` 后 watcher 与 wait 均退出；若 `wait` 的租约被另一条
  `--takeover-wait` 接管，旧 `wait` 在输出通知前自检到令牌失效，会以 exit 0 输出 `{"status":"superseded","reason":"wait_takeover"}` 退出（非通知）。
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
  静默跳过新通知；恢复流程优先用 `--after-sequence 0`（`wait` 会跳过不可投递旧文件并交付当前 pending）或先处理 pending。
- `wait` 必须作为**宿主 Agent 会话的受跟踪后台任务**运行：游离/脱管的 node 进程即使收到通知
  退出也不会唤醒会话。自检：确认 `wait` 由当前会话的后台任务工具启动、且在任务列表中可见。
- `status` 的 `waitPresences` 数组列出**本 stateDir 内**落了 presence 的 `wait` 进程
  （`pid / mode / agent / afterSequence / startedAt / ageMs / alive`）：**只反映本机存在该进程，
  无法证明它挂在哪个宿主会话下**；正常情况下 `alive=false` 或空列表说明 `wait` 没在跑或已退出未重挂，
  但这不是绝对保证——时钟回拨、pid 复用、机器休眠与并发读写都可能造成短暂误判，只作排障线索。
  数组含本 stateDir 内**全部身份**的标记，调用方必须按 `mode` + `agent` 过滤后再判断。
  presence 是旁路观测文件（`<mode>-<agent>.wait-presence.<pid>.json`，按 pid 分文件：在显式 `--allow-concurrent-wait`
  共存时也不互删，退出只清自己那一份），不参与锁或租约仲裁。读取是**严格匹配**：文件名 pid 必须与内容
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
  `ensure` 变成失败。重读后的值仍可能与随后发生的并发变化有偏差：拿到 pending 就先读、先 ack，再按 `ack` 返回的
  `nextAfterSequence` 重挂；`ack` 返回 `superseded` 时改查 `pending` 取新批次。`ensure` 与 `status`/`pending` 同样
  过滤已落盘 ack 的 pending。`ensure` 成功返回另新增结构化只增键 `nextAction`（不替换 `next` 原字符串与文案）：
  `waitExpected === false`（push/manual）为 `{ action: 'passive_poll' }`（不带 `afterSequence` 键）；`waitExpected === true` 时为
  `{ action: 'rearm_wait', afterSequence: <整数或 null> }`——有未确认批次且 `pendingSequence` 为整数时取该批次序号，
  无 pending（idle/刚 ack）或批次序号非整数时为 `null`（**严禁填 `sequence` 最大值**，以免跳过未处理并发批次）。
- **同身份 `wait` 单活跃租约（短互斥临界区 + token fence，v0.5.0 起）**：默认同一 `(mode, agent, stateDir)` 只允许一条活跃 `wait` 租约。
  租约文件 `<mode>-<agent>.wait-lease.json`（`pid/token/mode/agent/afterSequence/startedAt/updatedAt`），短互斥文件 `<mode>-<agent>.wait-lease.mutex`（`wx` 独占创建）：
  **所有「读租约→活性/令牌判定→写租约」与「核对 token→写 stdout 通知」都在同一互斥临界区内执行**——互斥锁本身**年龄绝不参与活进程判定**：只有解析出的持有者 pid 确证已死
  （或锁文件不可解析/非对象 JSON 且 mtime 超 30s 疑似写入前崩溃残留）才按 quarantine 隔离回收（rename 前紧邻同步复核 mtime/size 未变且无该锁 `.active` 标记保护，隔离后逐字复核原始内容，内容已换则交自恢复扫描）；临界区活性由显式标记 `${mutexBasename}.active.<pid>.<token>`（`wx` 建根锁后写入，释放时先删根锁再删标记）唯一表达：每次 `wx` 建锁后、进入临界区前 sleep 30ms 复查目录无 `${mutexBasename}.reclaim.` 隔离残留（readdir 失败也视为未闭合）且根锁 token 仍属自己，否则先释放自身根锁与标记、再在无自身根锁占用时同步自恢复 `.reclaim.`（内层 pid+token 对应 `.active` 标记仍存活的不覆盖 `link` 归还根位后删隔离名或清理同 token 双副本；原持有者 pid 已死或无 `.active` 标记的僵尸/孤儿锁直接清理；不可解析内容隔离超 30s 清理）并退避重试，绝不带着隔离窗口入区；释放全程同步无 await、只在标记保护期内核根 token 后 unlink；
  活 pid 的互斥锁即使输出阻塞也绝不按 mtime 强抢——若 `stdout` 长时间阻塞超 10s，互斥等待方 fail-closed 报 `WATCH_LEASE_MUTEX_TIMEOUT`（非零错误）而非并发进入临界区。
  因此多个并发 `wait` 启动不可能双通过 acquire，`--takeover-wait` 也不可能与旧心跳写回互相覆盖，接管完成后旧 `wait` 不可能再写出通知。
  `status.waitLease` 只读视图：无文件 `null`、正常 `{pid, afterSequence, startedAt, ageMs, alive}`（不暴露 token）、损坏/不可解析 `{alive:false, corrupt:true}`（不写 stderr、不清理文件）。
  - 存活判定：pid 存活、`updatedAt` 时钟偏差 ≤2s、心跳年龄 ≤15s（独立 2s `unref` 定时器续租，`awaitSuccessor` 换代等待期间也持续心跳，退出时清定时器）。
    默认遇到存活租约时第二条 `wait` 立即非零退出：stderr 首行 `watch_error=WATCH_CONCURRENT_WAIT_ACTIVE`、第二行 JSON（`existingPid`/`afterSequence`/`startedAt`），stdout 空、不启动 worker。
  - 显式 `--takeover-wait`：在互斥内替换租约令牌，旧 `wait` 每轮自检（对非 ENOENT 瞬态读失败重试 3 次×25ms，仍不可读时**不误退**）且在输出前互斥核验，
    确认失去令牌后以 exit 0 输出 `{"status":"superseded","reason":"wait_takeover",...}` 返回；退出钩子以非阻塞 `wx` 尝试拿互斥后只删自己 token+pid 匹配的租约，绝不删新持有者租约。
    心跳写失败只在下一拍重试，写盘用 `renameWithRetry`，不把健康 wait 因单次瞬态 IO 打挂或误判 `superseded`；输出前互斥内核验若租约 `unreadable` 同样重试 3 次，
    仍持续不可读则非零报 `WATCH_LEASE_READ_TRANSIENT`（不冒充 `superseded` exit 0、不消费通知，通知仍保留在 outbox 供后续重试）。
  - `--allow-concurrent-wait`：完全不读写租约与互斥文件，仅供显式诊断/测试共存；与 `--takeover-wait` 互斥检查在 `assertKnownFlags` 对**所有子命令**统一生效（同给或带 `=值` 均报 `WATCH_BAD_ARGS`）。
- `wait` 可能以非零退出并把 `watch_error=...` 写到 **stderr**（如 `WATCH_WORKER_DEAD`、
  `WATCH_STATE_CORRUPT`、`WATCH_CONCURRENT_WAIT_ACTIVE`）；收到 `stop` 时以 exit 0 输出 `{"status":"stopped"}`，被 `--takeover-wait`
  接管时以 exit 0 输出 `{"status":"superseded","reason":"wait_takeover"}`。这些都**不是通知**：消费者必须先检查退出码与 stdout 是否为通知格式（非 `{status:...}` 对象）再处理。
- 脚本路径与参数：始终用**主仓绝对路径**脚本，并显式传 `--mode` 与
  `--state-dir <主仓>/<config.stateDir>/mailbox-watch`（默认 `<主仓>/scripts/.run/mailbox-watch`，
  注意是状态目录下的 `mailbox-watch` 子目录，不是 `config.stateDir` 本身）；**执行者**再显式传
  `--agent <花名>`，**主脑不得传 `--agent`**（主脑身份只能由主树/身份文件解析，CLI 指定会被
  `WATCH_BAD_ARGS` 拒绝）。参数语义：`--state-dir` 省略时默认即 `<主仓>/<config.stateDir>/mailbox-watch`，
  故显式传默认值与省略等价；`--mode` 若显式传必须与当前解析角色模式一致（主脑 `report`、执行者 `task`），
  不一致才报 `WATCH_BAD_ARGS`；执行者显式 `--agent` 会**优先于树内身份文件**解析（不会与身份文件比对报错），
  适合跨树查状态，但在本树布防若填错花名会静默指向他人信箱，务必填本人花名。从执行树调用与从主仓调用
  解析到的身份与默认参数可能不同，混用会形成同身份两条 worker 链互踢。
  **`--work-root <工作树路径>`（身份根与进程 cwd 解耦）**：显式指定用于身份解析（`.teamwork-identity.json`、树目录名映射、主树判定）的工作树目录，
  而 `mainRoot` 仍由该树的 Git 主仓定位（用于配置、默认信箱与默认 stateDir）；执行者 shell `cd` 到主仓根工作时若需执行 watcher 命令，应显式传
  `--agent <本人花名>`（或 `--work-root <本人执行树根>`），不要靠当前目录隐式落到主脑 `identity-file` / `main-tree`（v0.4.1 实测 zcode 因此误挂 `report-kimi`）。
  `--work-root` 缺值或指向不存在目录报 `WATCH_BAD_ARGS` 不静默回落 cwd；worker 继任与子进程透传保留该参数。`status` 返回 `workRoot`（本次身份根解析结果）
  与 `identityVia`（`cli`/`env`/`identity-file`/`worktree-dir`/`main-tree`）供排障一眼核对身份来源（为保持 stdout/stderr 干净与只读，`status` 不向 stderr 打印身份行）。
  **未采用强制 `--coordinator` 双钥匙**：主脑正常 `ensure`/`wait`/`ack` 命令契约不变，跨身份误挂与并发交叉消费由「显式 `--agent`/`--work-root` + 同身份单活跃租约」机制封堵。
- 发现同身份多实例时的标准收敛：`stop`（显式 `--state-dir`）→ 核实无同身份残留 node 进程 →
  `ensure` → `pending`/`ack` → `wait --after-sequence <ack 返回的 nextAfterSequence 或最近已处理序号>`（有 pending 先按上文
  处理，不要用「当前最大序号」）。worker 换代时先写交接标记
  （`<mode>-<agent>.handover`，继任者落锁即清除）、再拉起继任者、最后释放锁；继任者落锁前仍有约
  0.2–1 秒无锁窗口——**v0.3.1 起的等待与接管规则见下文「读者按 `state` 决策」条目**（v0.2.6 的
  「见新鲜标记 / 锁文件 / 状态文件迹象短轮询」已由标记 `state` 决策取代）。`ensure` 输出带 `spawned`
  字段：未拉起候选时为 false；拉起后若落锁者不是自己拉起的进程，如实报 `already_running`
  （`spawned: true`）。锁仲裁保证不会永久双持；锁文件半写按瞬态重试，稳定损坏才 `WATCH_LOCK_CORRUPT`。
- **本机成员 watcher 异常的会话级兜底闭环（主脑负责）**：
  ① 先跑 `doctor --json`，结合 `mailbox-watch status` / `pending` 按 `mode + agent` 过滤，区分
  `worker-only` / `wait-only` / `stopped` / `blocked` / `wake-blocked` / `push-failed` / `manual-armed` / `push-armed`；无 blocker 的 worker 缺失可先 `ensure`。
  各模式以 `doctor` 该成员 `armed` 为闭环判据：自动模式下缺 alive `wait` 才触发会话恢复（session-wait）；push（`codex-queue`/`command-argv` 等 push 驱动）与人工 `pending` 轮询模式不挂 `wait`，`worker-only` 属预期（显式 `manual-pending` 为 `manual-armed`），
  仅 worker 缺失/不运行或 pending 无人消费时触发；push 的 `wake-blocked` 修 `binaryPath`/核对 `threadId`（必要时在桌面打开该会话），
  `push-failed` 执行者用 `mailbox-watch.mjs wake --agent <花名>` 补推、主脑在主树用 `mailbox-watch.mjs wake --mode report`（不带 `--agent`）补推（只认 `status==='pushed'`；`in_progress`/`throttled` 按 `retryAfterMs` 重查最多 5 次），`WAKE_UNCONSUMED` info 可补推；
  `manual` 的 `WAKE_PENDING_UNACKED` info 提醒人工成员 `pending → ack`。需要恢复时优先定位该成员的原 Agent 会话。
  ② 仅在用户单独明确授权桌面 GUI 自动化后（不包含在任何「全部默认」或初始化总授权中），主脑可使用
  Computer Use 或同等「能看屏 + 模拟键鼠」能力定位该成员已有会话，按模式提醒：
  自动模式（session-wait）执行 `ensure` → 读取 `pending` 整批并保存计划/TODO 后 `ack` → 以 ack 返回的 `nextAfterSequence`
  重挂当前会话受跟踪 `wait`；人工模式执行 `ensure` → `pending` → 保存计划 → `ack`
  → 继续手动 `pending` 轮询，不挂 `wait`；push 模式只提醒「跑 `pending` 读任务书干活」，不催挂 `wait`。随后核对 `currentAssignments` 与工作树现状再继续原任务。
  优先恢复原会话，不开重复窗口；主脑不得代成员 ack，也不得借「继续」扩任务、改 R/v、重置、强制换基、
  重做已完成报告或推送。
  ③ 配置/身份/锁/状态损坏（尤其 `WATCH_LOCK_CORRUPT` / `WATCH_STATE_CORRUPT`）或原因不明时停止自动
  恢复、保留现场并上报，不反复 `ensure` 或注入消息。GUI 每步核对成员花名、工作树与输入框焦点，仅向已确认的
  目标 Agent 对话输入区输入；不得向非目标成员会话的 shell/编辑器、不明窗口或终端 shell 提示符输入。
  无能力、未授权、找不到原会话、约 2 分钟或连续 3 次动作无进展时，退为
  一成员一张恢复卡或请用户介入。
  ④ 发送提醒不等于恢复完成。主脑必须重跑 `doctor --json` / `status` 复核：自动模式（session-wait）以该成员
  `workerRunning && waitObserved`（`armed`）闭合；push 以 `push-armed`（`armed:true`、`waitExpected:false`，worker 运行 + 通道就绪 + 最近推送无失败）闭合且无 `WATCH_UNEXPECTED_WAIT`；
  人工 `pending` 轮询模式核对 `workerRunning` 与人工轮询已恢复（显式 `manual-pending` 以 `manual-armed` 闭合，未声明 `wake` 的旧人工约定仍 `worker-only`）。
  仍异常就报告具体状态与错误，不得以消息已发送、窗口仍开着或 worker 存在冒充闭环。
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
  `stop` 文件 > 锁 running > `handover`（`status` 输出原始字段、不做掩盖）。v0.6.0 起另增量输出只读 `wake`（`{ kind, waitExpected }`，
  所有身份均返回，取自 `resolveWakeKind`/`WAKE_KIND_META`；`pending` 输出结构不变，旧消费方可忽略）。
  v0.7.0 阶段 B 起 `status` JSON 另只增键 `lastAck`：从 `state.acknowledgementHistory` 合法元素（`notificationId` 为字符串、`sequence` 为非负整数）中
  取 `sequence` 最大者输出 `{ notificationId, sequence }`（并列取数组中位置更靠后者），无合法项为 `null`；**纯 state 派生、不做额外文件读取**，
  因此 `ack` 落盘到 worker 消费落盘 state 之间存在读时滞后窗口（`pending` 已过滤该批次而 `lastAck` 仍是上一批），协议接受该窗口。
- `ack` 定点操作幂等：已确认 id 返回 exit 0 + `already_acknowledged`；本 watcher 发出过但已被后继批次
  取代的 id 返回 exit 0 + `superseded` 与 `supersededBy`，**不会顺带 ack 后继通知**，主脑读取后继后仍须
  显式 ack 新 id。确认与取代记录各有界保留最近 100 条（`ack` 文件的非当前 pending 副本也会在消费/取代后按约 300s 清理），
  超出该有界窗口后才重放的旧 id 可能按未知 id 报 `WATCH_ACK_MISMATCH`（非零退出）；此时改查 `pending`，不要盲目循环 ack。
  worker 在 consume 之后、confirm 之前收到旧 pending 的迟到 ack 落盘时，`confirm` 会把它并入确认历史（不记 superseded）。
  为彻底消除「检查后才落盘」与「先删文件后写 state 崩溃」两类窗口，常驻 worker 每次扫描 `consumeAcknowledgements` 会把超过 300s 的
  非当前 ack 先解析并入内存 `acknowledgedNotifications`/`acknowledgementHistory` 并登记到 `pendingAckCleanup` 待删清单，**真正删除文件
  （在 `finalizeAcknowledgement` 中执行）推迟到 state（或含新投递批次的 state）成功 `writeDeliveryState` 提交之后**；未 confirm 或写盘失败
  时文件不删、下轮重新入库。非当前 ack 文件只走这条路径清理，因此任何有效 ack 在被删除前必然已进入持久磁盘历史，300s 清理后重放仍返回
  `already_acknowledged` 与正确批次游标。
  **ack 游标返回**：三种 exit 0 结果（`acknowledged` / `already_acknowledged` / `superseded`）都带整数 `nextAfterSequence`。
  确认类取「被确认目标批次自身的 `sequence`」（写入 ack 文件，worker 消费后也保存在有界 `acknowledgementHistory`），
  **绝不取重读后的 `state.sequence` 最大值**——ack 后若已并发产生新 pending，最大值会跳过新批次；`superseded` 返回被取代旧批次
  序号，以其重挂 `wait` 会立即交付仍未确认的后继批次。极旧记录已超出有界历史时安全退回 `0`（`wait` 跳过不可投递旧文件，
  不漏当前 pending）。`status.sequence` 仍是当前最大序号，不等于已处理游标。
- **ack 读时一致性**：`status.pending`、子命令 `pending` 输出以及 `ensure` 观测都会在内存只读副本中调用 `hasAcknowledgement`
  过滤已落盘 ack 的 pending；磁盘 `state` 文件的所有权仍归常驻 worker（消费 ack 后才清 `pendingNotification`）。因此 `ack`
  同步落盘返回后立刻查 `pending` 即得 `{"status":"empty"}`（无需 sleep 等 worker），`status` 顶层 `sequence` 仍是最大序号。
- **执行者排队与清场提示（task 模式）**：投递事件与 `pendingNotification` 在 task 模式附带 `remainingActiveTasks`
  （当前非取消活跃任务书文件名全集）、`actionableTasks`（其中状态为「待实施/返工中」、即尚未交报告的子集）与 `actionHint`。
  `task_appended` 单项事件另带 `schedulable`、`blockingChains`、`blockingTasks`、`triageHint`：`task_appended` 是前序活跃链已存在时
  追加投递的新链，只要除自身外仍有「待实施/返工中」的活跃任务链（即尚未交报告的链），`schedulable=false` 并列出阻塞任务。
  已交报告处于「待复审」的链不算执行者未完成实现工作（但主脑仍应按串行纪律复审收尾）。`wait` 文本逐事件打印
  `schedulable=` / `blocking_tasks=`，并在有明确提示时输出 `action_hint=` 一行：含 `task_archived` 的批次若 `actionableTasks`
  非空会明确列出可直接开工的文件名，若为空则明确提示无待实施任务、勿重做已交报告任务。`actionHint` 只在 task 模式非空时有值。
  子命令 `pending` 与 `status.pending` 的返回还会**按当前信箱链状态实时重算只读调度注解副本**（不改写磁盘 state），因此前序在重试等待窗口内
  刚交报告时，查询结果立即反映 `schedulable:true` 与最新 `actionHint`，无需等到下次重投。该重算只统计 `entry.to === agent` 的本执行者活跃
  任务链（与 `buildMailboxSnapshot` 的 `acceptsEntry` 同口径，排除角色非法条目），同链多个活跃文件按 `compareTaskVersions` 加文件名平局序取最高版本，不会把他机/他执行者
  任务算入本执行者的 `remainingActiveTasks` 或 `blockingTasks`。
  大批阻塞展示截断（v0.7.0 阶段 A，默认输出唯一例外）：`blockers.length < 10` 时本项所有输出与旧版逐字节一致、无 `blockingTasksTotal` 键；
  `blockers.length === 10` 时 `blockingTasks` 保留完整 10 项、`triageHint` 文案不变，注解事件仅新增整数键 `blockingTasksTotal: 10`；
  `blockers.length > 10` 时 `blockingTasks` 截前 10 项、`blockingTasksTotal` 为完整阻塞数，`triageHint`/`actionHint` 附「等 N 个任务」（N=`blockingTasksTotal`）。
  **`blockingChains` 任何情况下始终全量不截断**（功能输入，不得截断）；`wait` 文本在带 `blockingTasksTotal` 的事件上紧邻 `blocking_tasks=` 之后追加 `blocking_tasks_total=<N>`（无该键不输出，文本逐字节同旧）。
- **`pending --brief` 紧凑三问视图（v0.7.0 阶段 B，显式 flag；默认无 flag `pending` JSON 保持原键与语义不变）**：
  - 参数守卫：`--brief` 仅 `pending` 子命令支持；任一子命令（含 `pending`）出现 `--brief=...`，或非 `pending` 子命令出现 `--brief`，一律报 `WATCH_BAD_ARGS`（封死 `--brief=true` 被静默忽略）；`--brief --json` 合法。默认无 flag `pending` 仍是全量兼容通道（不新增 `--full`）。
  - 数据源与默认 `pending` 同为 `pendingForRead` 实时重算视图（含 task 模式 `taskSchedulingSummary` 重算，不直读原始 `pendingNotification`）；`--brief` 输出紧凑文本，`--brief --json` 输出单行紧凑 JSON。三问顺序固定：① 异常 `anomaly` → ② 全部未 ack 待办事件 `do` 与阻塞 `blocked` → ③ 结构化下一步 `next`。
  - 文本格式（行序固定；`do` 行缩进两空格）：
    ```text
    pending id=<完整id> seq=<批次sequence> retry=<true|false> mode=<task|report>
    anomaly: none | <每条异常独立一行 anomaly: ...>
    do:
      action=<...> chain=<...> version=<...> name=<...> file=<...> fresh=<true|false> [cancelReason=<...>] [baselineRelation=<...>] [supersedes=<...>] [notice_sequence=<n> expired=<bool>]
    blocked: none | <全量 blockingChains 空格分隔>
    active: <currentAssignments 条数> actionable: <actionableTasks 逗号分隔或 ->
    next: ack=<完整id> [wait_after=<批次sequence>] file=<可执行任务文件路径或 ->
    ```
    细节：`retry` 取 `Boolean(p.isRetry ?? (p.attempts > 1))`（持久化 `pendingNotification` 只带 `attempts`，缺省 false）；`anomaly` 收 `mailbox_problem` 的 `problem.code/detail` 与 `abnormal === true` 事件摘要（`<action> <chain> <version>`），`cancel_requested` 不进 `anomaly` 段而是排在 `do:` 第一行；`do` 内排序为 `cancel_requested`（`action === 'cancel_requested'` 或 `lifecycle === 'cancel_requested'`）最前 → `*_updated`/`*_rework` → `*_appended`/`new_*` → 其余（含 `*_archived`），同组按 `chain` 再按 `name` 的 `localeCompare`；`do` 始终列出全部未 ack 事件，绝不按 `fresh` 过滤；`fresh` 为 additive 可选布尔字段，仅表示相对上一批是否新引入/变化，旧 state 事件缺 `fresh` 键时文本显示 `fresh=true`、JSON `fresh` 为 `true`（不按 `freshEvents` 重算）；`cancelReason` 单行化（换行替换为空格）且非空非 null 才附，`baselineRelation` 非空且非 `unknown` 才附；`blocked` 为本批全部事件 `blockingChains` 去重保序并集（全量不截断，R5）；`active` 取 `currentAssignments.length`（report 模式同），report 模式 `actionable` 写 `-`；`next` 行仅在 `resolveWaitExpected` 为 true（session-wait）时输出 `wait_after=<批次 sequence>`，push/manual 省略该项；`next.file`：task 模式优先取批内 `name` 或文件名等于 `actionableTasks[0]` 的事件 `file`，无则取 `currentAssignments` 中同名项的 `file`，仍无则 `-`（不以归档或无关事件顶替，由 `pending` 全量输出为准）；report 模式取批内报告事件的 `file`（排除 `mailbox_problem` 等非报告事件，优先未归档且非取消回执的报告，其次未归档报告，再次其余报告事件，无则 `-`，绝不拿目录或无关事件顶替）；文本 `do` 行省略 64 位 `hash`。
  - `--brief --json` schema（单行 `JSON.stringify`，与文本同源）：`{ id, sequence, retry, mode, anomaly: string[], do: Array<{ action, kind, chain, version, name, file, hash, fresh, ... }>, blocked: { chains: string[] } | null, active: number, actionable: string[], next: { ack, wait_after?, file } }`；`do` 元素保留全量 `hash` 并附该事件真值表中非空必需字段（`round`/`revision`/`lifecycle`/`previousVersion`/`previousFile`/`previousArchived`/`supersedes`/`baseline`/`baselineRelation`/`disposition`/`changeReason`/`impact`/`cancelReason`/`schedulable`/`blockingChains`/`blockingTasks`/`blockingTasksTotal`，不适用键省略而非 null；`cancel_requested` 即便 `cancelReason` 为 null（含事件本身缺该键时补 `null`）也恒保留该键）以及 notice 的 `sequence`/`expired`，另在 `abnormal === true` 时附 `abnormal: true` 并保留非 null/undefined 的 `problem`/`taskname`；notice 的 `excerpt`/`truncated` 不在 `--brief` 重复附带，需完整摘录时读默认无 flag `pending`（其中 `excerpt` 上限 1000、`hash` 始终为全文 sha256）；`blocked` 无阻塞链时为 `null`；`next.wait_after` 仅 session-wait 输出（push/manual 省略该键）。
  - **empty 与非空硬规则（fail-safe）**：仅当 `pendingForRead` 无未 ack 批次时，文本输出单行 `status=empty`、`--brief --json` 输出 `{"status":"empty"}`；只要存在未 ack 批次（含 `retry=true` 且全部 `fresh=false`），就绝不输出 `status=empty`，`do` 绝不因 `fresh:false` 为空，必须逐行列全量未 ack 事件并给出 `next: ack=<完整id>`。`fresh:false`/`retry:true` 的未 ack 事件仍是必须接住、施工/回执并 `ack` 的待办：`fresh` 只是变化标记，不是过滤/跳过依据；只有 empty 才可结束回合且无需 `ack`。该约束同时适用于 `--brief`、`wait` 文本与 `pending` JSON 三种通道。
  - notice `excerpt` 上限（v0.7.0 阶段 B）：存储与事件共用的 `NOTICE_EXCERPT_LIMIT` 由 `4000` 下调为 **`1000` 字符**（超出 `truncated:true`）；`hash` 仍对全文 sha256 计算，不影响 `notice_mutated` 判定。
- **`wait` 文本紧凑格式（`formatMailboxEvent`，v0.7.0 阶段 B；`wait --json` 默认 JSON 不删键）**：
  首行 `notification=<id> sequence=<seq> agent=<agent> mode=<mode> retry=<bool>`；第二行汇总 `new_<mode>=.. total_<mode>=.. updated_<mode>=.. cancelled=.. active_count=<N> actionable_tasks=<逗号分隔或 -> notices=.. expired_notices=..`（`current=` 不再逐行全量打印）；`warning=<code>:<detail>` 前移到汇总行之后、事件行之前（保留全部 problems）；事件按「异常 → 取消 → 更新/返工 → 新增/追加 → 其余（`notice_expired` 最末）」排序（同组按 `chain`、`name` 排序），每个事件一行关键字段
  `action=/chain=/version=[/lifecycle=][/supersedes=][/baseline=][/baseline_relation=][/disposition=][/schedulable=][/blocking_tasks=][/blocking_tasks_total=][/change=][/impact=][/reason=][/notice_sequence=][/expired=]`（仅非空/已定义可选键输出；**不再打印 64 位 `hash`/`notice_hash`**）；任务/报告事件另起一行 `<mode>_file=<绝对路径> taskname=<任务名>`，notice 事件另起一行 `notice_file=<路径> taskname=<任务名>` 与 `notice_excerpt=<JSON 字符串>`（`truncated=true` 时紧跟 ` truncated=true`）；`action_hint=` 非空时保留；末尾不再输出长句 `next=`，改为结构化参数行 `next: ack=<notificationId> wait_after=<批次sequence>`（`ackRequired === false` 的通知为 `next: ack=none wait_after=<sequence>`；`wait_after` 即该批次序号，与 `ack` 返回的 `nextAfterSequence` 同源游标）。
- **撤回后的新普通报告不误判版本倒退**：`compareTaskVersions` 让同 R/v 的 `cancel_requested` 排序高于普通版，这适用于挑当前任务文件，
  但若直接拿来比报告版本，会把前一条取消回执之后的新普通报告误判为 `version_regressed`（`abnormal:true`、`new_report=0`）。
  两层防护：① report 快照构建时若活跃 `report/` 中普通 `active` 报告与 cancel 回执并存，优先取最高普通 `active` 报告作为当前投递记录（不再被 cancel 的高排序遮蔽成 `null`）；
  ② 差分遇到上一份活跃报告为 cancel 回执、当前为普通 `active` 报告时，产出 `new_report`（附 `afterCancelReport` 与 `previousReporter` 溯源字段，不置 `abnormal`，不填误导性的 `supersedes`），
  保证文本摘要 `new_report=1` 不漏真实交付报告；同基名多执行者任务/回执重叠由 `chain-status` 显式报活跃异常供主脑清理。
  快照链记录另带内部 `otherActiveNames`（除所选 `active` 外仍并存的活跃文件名）：若后续该普通报告先归档导致快照回退到**此前就并存且已通知过**的 cancel 回执，
  差分会跳过该回退（不重播旧的 `cancel_requested` 事件），直到下一次真实任务/报告变化再推进。
- `task_archived` / `report_archived` 属终态生命周期通知：先看 `action_hint` / `currentAssignments`；确无待实施或新任务时
  只需 ack 并以 `ack` 返回的 `nextAfterSequence` 重新 `wait`，无需再做实现工作。
- **名册 `wake` 配置契约（`teamwork.config.json` 的 agent 可选键，v0.6.0 起；v0.7.1 起泛化为驱动白名单注册表）**：四种 `kind` 由 `WAKE_KIND_META`（`scripts/lib/teamwork-config.mjs`）与内置驱动表 `WAKE_DRIVERS`（`scripts/lib/wake-drivers.mjs`）单一事实源定义（`WAKE_KIND_ORDER = ['session-wait','codex-queue','manual-pending','command-argv']`）：
  `session-wait`（category `session-wait`、`waitExpected:true`、默认）、`codex-queue`（category `push`、`waitExpected:false`、后端 `codex-queue`、`targetCheck:'filesystem-exact'`）、
  `manual-pending`（category `manual`、`waitExpected:false`）、`command-argv`（category `push`、`waitExpected:false`、后端 `command-argv`、`targetCheck:'format-only'`）。省略 `wake` 的旧名册规范化结果不含 `wake` 键，与 v0.5.0 深相等；`kind` 一旦发布不改名，
  消费方按 `category`/`waitExpected` 分派。push 驱动只内置白名单（`codex-queue`/`command-argv`，不加载用户任意 JS）；`codex-queue` 向后兼容不变；`command-argv` 完整复用 push 全部护栏（category `'push'`、`waitExpected:false`、除 `subagent` 禁配外 `executor`（task）与主脑 `coordinator`（report）均可声明、`wait` 被拒 `WATCH_WAIT_NOT_EXPECTED`、`ensure.nextAction` 为 `passive_poll`、账本去重/限流/短锁/压制接棒与 `pending`/`ack` 流程），`argv` 始终 `shell:false`。
  校验规则（违规 `TeamworkConfigError`）：`wake` 为 plain object；公共允许键 7 个 `WAKE_KEYS = kind`/`threadId`/`binaryPath`/`extraArgs`/`timeoutMs`/`minIntervalMs`/`argvTemplate`（另放行 `$comment`）；
  `kind` 必须合法，`session-wait`/`manual-pending` 仅允许 `kind`（规范化恰为 `{kind}`），非 push 携带专属键（含 `argvTemplate`）报错；`subagent` 禁配任何 `wake`；
  所有 push 驱动（`codex-queue`/`command-argv`）允许本机 `executor`（task）与主脑 `coordinator`（report），`subagent` 禁配任何 `wake`；`manual-pending`/`session-wait` 允许 `executor` 与 `coordinator`；
  `timeoutMs` 默认 `15000`、`minIntervalMs` 默认 `10000`，**push 驱动（`codex-queue`/`command-argv`）均可配**并有整数区间校验（`timeoutMs` 1000..30000、`minIntervalMs` 0..60000）；非 push kind 仍仅允许 `kind`。
  - `codex-queue` 驱动实例（原规则原样保留）：必填 `threadId`，匹配 `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`（**不限定 v4**，实测 Codex 为 UUIDv7），规范化转小写且**全仓唯一**（跨 `agents` 与 `machines[].agents` 重复抛错，保留原报错消息）；拒绝 `argvTemplate`；
    `binaryPath` 未给或 `""` 等价自动解析（规范化无该键；`bind-wake --binary-path auto` 同义回退五源自动解析），非空须绝对路径语法（`/`、盘符或 UNC），拒绝相对路径、`\0`/控制字符与 `.cmd/.bat/.ps1` 扩展名（存在性仅运行/体检时检查）；
    `extraArgs` 为非空字符串数组（**不要求 `-` 前缀**），任一元素匹配 `/^(--thread|--message|-t|-m)(=|$)/i` 或等于 `'--'` 一律报错（允许 `--resume`、`--remote <url>` 等，`--remote` 须由用户保证不含 token/凭据）。
  - `command-argv` 驱动 schema（v0.7.1 新增，完整规则）：
    - `threadId` 必填，匹配 token 正则 `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/`（首字符字母数字、长 1..128、天然无路径分隔/空白/引号/前导 `-`），**保留原大小写、区分大小写、不 trim 字符内容**（原值本身必须匹配正则）；失败消息含 `.threadId 必填且须匹配`。
    - `binaryPath` 必填非空字符串（空串报错，不等同省略），须绝对原生可执行文件路径，禁用 `.cmd/.bat/.ps1`（忽略大小写后缀）与 `\0`/控制字符，**不扫 PATH 自动解析**（显式指定；PATH/MSIX/CODEX_HOME 回退仅 `codex-queue` 五源解析拥有）。
    - `argvTemplate` 必填数组，长度 `2..24`；元素为非空字符串、长度 `1..1024`、不含 `\0`/`\r`/`\n`、不精确等于 `'--'`；凡含 `{`/`}` 的元素必须精确为 `{threadId}` 或 `{message}`（禁部分插值如 `x{message}`、禁其它 `{foo}`），全数组 `{threadId}` 恰 1 个、`{message}` 恰 1 个；允许静态 `'--flag=value'` 与含空格静态参数（`shell:false` 下作为单个 argv 元素不拆分）。
    - `extraArgs` 可选数组：元素为非空字符串、不含 `\0`/`\r`/`\n`、不精确等于 `'--'`、不含 `{`/`}`，且**必须以 `-` 开头**（禁裸位置参数追加在 `{message}` 后覆盖 CLI 位置参数语义）；不得命中由模板静态 flag 生成的 `forbiddenExtraArgRe`——取 `argvTemplate` 中以 `-` 开头且不含花括号的静态元素，截取**第一个 `=` 之前的前缀**（`--session=abc` → `--session`；无 `=` 原样）去重、长度降序 `escapeRegExp`、拼 `^(<flags>)(=|$)`（无 `g`、**区分大小写**），故模板已固定的 `--session`/`--session=other` 均不可再追加覆盖；短 flag `-s` 只匹配 `-s` 与 `-s=...`、**不粘连匹配 `-sfoo`**（明确取舍）；模板无静态 flag 时仍受上述前缀/花括号/`--` 禁令。
    - 唯一性规则：`command-argv` 按规范化 `binaryPath`（`path.resolve` 词法归一，win32 小写、统一 `/`）+ `threadId` 判重，同 `binaryPath` 同 `threadId` 重复抛 `wake 端点绑定重复（同 binaryPath 同 threadId）：<重复的 threadId 列表>`；不同 `binaryPath` 同 `threadId` 允许；若 `command-argv` 的 `binaryPath` 文件 basename 小写为 `codex`/`codex.exe`，其 `threadId` 并入 Codex `threadId` 命名空间查重（与 `codex-queue` 或另一指向 codex 二进制的 `command-argv` 冲突按 `wake.threadId 全仓重复` 报错）。
  ```jsonc
  { "id": "codex", "role": "executor", "worktree": "SGXMB-codex",
    "wake": { "kind": "codex-queue", "threadId": "01a2cb88-d06a-7960-8b8c-864dbeaf6afd", "binaryPath": "", "extraArgs": [], "timeoutMs": 15000, "minIntervalMs": 10000 } }
  { "id": "tool", "role": "executor", "worktree": "SGXMB-tool",
    "wake": { "kind": "command-argv", "threadId": "MySession_A", "binaryPath": "/opt/tools/notify-cli",
      "argvTemplate": ["--session", "{threadId}", "--body", "{message}"], "extraArgs": ["--json"], "timeoutMs": 15000, "minIntervalMs": 10000 } }
  ```
- **执行者模式切换（仅本机 executor）与跨机语义**：本小节切换流程只适用于**本机 `executor`**；主脑 `report` 域换层不用 `bind-wake`，按下文「主脑 report 域换层 SOP」执行。执行者首选 `bind-wake`（`mailbox-watch.mjs bind-wake --agent <本机executor> --kind <kind> [--thread-id <ID>] [--binary-path <绝对路径|auto>] [--argv-template '<JSON数组>'] [--extra-args '<JSON数组>'] [--restart] [--host <host>]`）——自动做配置校验、切换互锁、与 `init` 同源同步 AGENTS 核心/治理段（详见下文「主脑选层探测与显式换层」）；也可手工编辑名册后重跑 `init` 更新 `AGENTS.md`。**手工直接编辑名册**而不重跑 `init` 时，AGENTS 会继续按旧文案催挂 `wait`（`bind-wake` 自动同步则无此问题）。
  执行者切模式顺序 `stop --agent <花名>`（涉及 push 的切换若 worker 在跑必须 `--restart` 或先 `stop` 待退出）→ 绑定/编辑名册（切回 `session-wait` 只留 `kind` 或删 `wake`）→ `init`（或 `bind-wake` 自动同步 AGENTS）→ commit 配置与 AGENTS → `ensure`（`session-wait` 按指引挂回 `wait`）。主脑换层顺序为 `stop --mode report`（不带 `--agent`）→ 改 `wake` → `init` → commit → `ensure --mode report`（见主脑换层 SOP）。
  **配置生效语义**：常驻 worker 进程只在**启动时**读一次 `config`（整个 `while(true)` 循环沿用该闭包里的 `wake`/`threadId`/`binaryPath`/`extraArgs`；对 report worker 同样适用）；默认 `autoRearm` 下**下次投递换代**（`spawnWatcher` 派生的继任进程）重读配置，故新 `wake`/`threadId` 在下一次换代生效；需立即生效用 `stop` → `ensure` 或（仅执行者）`bind-wake --restart`。
  worker 只解析本机机器域身份，不会跨机器代推；运行前与 `doctor` 的本机线程存在性预检兼作跨机误推闸。执行者换会话需改 `threadId`（`bind-wake --thread-id`）并 commit、必要时重跑 `init`；主脑换层按主脑换层 SOP。
  **`config_changed` 磁盘一致性兜底**：自动 `runWakeHook` 与手动 `executeManualWake` 都在持 `push.lock` 后的临界区内、写 `inflight` 前，把磁盘上规范化后的目标 `agent.wake` 与内存规范化值比较（整体 JSON 含 `argvTemplate` 与大小写敏感 `threadId`，两侧用同一驱动 `validateConfig` 规范化，`resolveWakeKind` 亦比对）；不一致时：自动返回 `result:'ignored', reason:'config_changed'` 并打 stderr `wake_warning=WAKE_CONFIG_CHANGED`、审计 `skipped`；手动返回 `{ status:'failed', code:'WAKE_CONFIG_CHANGED', notificationId }`、退出码 1（走 `kind:'result'` 出口）；两者均**不写 wake 账本记录、不改压制表、不 spawn**（手动 stale 判定**优先于**预检失败写 `failed` 账本）。被拦批次保留未确认 pending，由新 worker 随后按既有 `ackRetryMs` 重投或下一事件换代补推；立即恢复用 `stop` → `ensure` 后必要时显式补推（执行者 `wake --agent <花名>`，主脑在主树 `wake --mode report`，不传 `--agent`；`bind-wake --restart` 仅执行者）；磁盘配置不可读时**保守拒推**；删除配置文件本身不触发该检查（`existsSync` 跳过，为兼容合成单测的取舍）。
- **分层布防与 `doctor` 判定（各模式 `armed` 定义）**：`session-wait` 完全沿用既有 `worker-only`/`wait-only` 判定与 warning；`manual-pending`（task 执行者或 report 主脑）`!workerRunning → stopped`，
  否则 `manual-armed`（`armed = workerRunning`），**永不输出 `worker-only`/`wait-only`**，worker 缺失发 `WATCH_WORKER_NOT_RUNNING`；
  push（`codex-queue` / `command-argv` 等 push 驱动）永不输出 `worker-only`/`wait-only`，按序判定：只读预检二进制与线程得 `wakeReady` → `!workerRunning` 为 `stopped`/`armed:false`（另 `!wakeReady` 发 `WAKE_CHANNEL_NOT_READY`）
  → `workerRunning && !wakeReady` 为 `wake-blocked`/`armed:false`（`WAKE_CHANNEL_NOT_READY`，detail 指 `WAKE_BINARY_NOT_FOUND` 或 `WAKE_THREAD_NOT_FOUND`）
  → 当前 `status` JSON 的 `pending.id` 有记录 `status==='failed'` 或陈旧 `inflight`（`now - spawnAt > timeoutMs + 15000`）为 `push-failed`/`armed:false`（`WAKE_PUSH_FAILED`；陈旧在途 detail 记 `WAKE_CLAIM_STALE_INFLIGHT`）
  → 否则 `push-armed`/`armed:true`。正交告警/提示（`armed` 不变）：push/manual 出现 `waitObserved===true` 发 `WATCH_UNEXPECTED_WAIT` warning（对 push 用实际 `wake.kind` 插值展示，`codex-queue` 渲染文案不变；使 `summary.ok:false`、exit 1）；
  仅 push 在 `wakeReady && workerRunning && pending.id && record.status==='ok'` 且年龄超 10 分钟发 `WAKE_UNCONSUMED` info（年龄取 `pending.firstNotifiedAt` 否则记录 `at`）；
  仅 manual 在 `pending.firstNotifiedAt` 有效且超 10 分钟发 `WAKE_PENDING_UNACKED` info；`wake/records` 不可读发 `WAKE_LEDGER_UNREADABLE` info；
  push 身份只读检查 `wake/<mode>-<agent>.push.lock` 卡死/不可解析发 `WAKE_LOCK_STALE_OR_CORRUPT` warning，卷级标记 `wake/wake-lock-error.json` 发 `WAKE_LOCK_UNSUPPORTED` warning，
  超龄 `.stale.`/`.release.` 隔离副本发 `WAKE_LOCK_ORPHAN` info；info 只进 `auditNotes` 不影响 exitCode。`doctor` 严格只读（不建目录、不改锁/记录）。
  `stateDir` 根目录超龄（>30s）的 worker 锁隔离副本（`task/report-*.lock.stale.*|release.*`）按 `stateDir` 聚合发 `WATCH_LOCK_ISOLATE_ORPHAN` warning（计入 `issues`/`summary`/退出码；detail 含数量与 `maskHome` 后最多前 5 个路径，超出写 `等 N 个`，提示先 `mailbox-watch.mjs gc` dry-run 核对再用 `gc --apply` 清理或人工核处；`wake/` 下隔离副本仍只由 `WAKE_LOCK_ORPHAN` info 报告，不重复计入）。
  `doctor` 身份对象统一新增 `waitExpected` 与 `wake` 摘要（`session-wait` 为 `null`；`manual-pending` 与 push 驱动（`codex-queue`/`command-argv`）含 `kind/waitExpected/threadIdPrefix/binaryReady/threadReady/binaryResolved/lastWakeAt/lastWakeRc/lastWakeStatus`，v0.7.1 只增两键 `targetCheck` 与 `targetVerified`）：`kind` 取真实解析出的驱动 kind（不再硬编码 `codex-queue`）；`threadReady` 即端点预检结果（等价 `targetReady`：`codex-queue` 为 `filesystem-exact` 精确文件系统线程预检 `thread.found`；`command-argv` 仅 `format-only` 格式/形态预检通过）；`targetVerified` 表示会话存在性是否已被文件系统精确核验（`codex-queue` 为 `thread.found === true`，`command-argv` **恒为 `false`**）；三者与二进制维度正交：`binaryReady`（二进制预检是否通过）与 `threadReady`/`targetReady` 独立计算（如 binary 缺失但格式合法时 `binaryReady:false` 而 `threadReady:true`），整体 push 预检就绪 = `binaryReady && targetReady`（doctor 中 `threadReady` 即端点维度 `targetReady`，`wakeReady = binaryReady && threadReady`）；`targetCheck` 取驱动静态标签 `filesystem-exact`/`format-only`（`command-argv` 如需确认会话存在性用 `probe-wake` 或一次真实派单验证），
  文本输出新增 `wake-blocked`（推送通道未就绪）、`push-failed`（最近推送失败）后缀与 `waitExpected=`；`mailbox-watch.mjs status` JSON 增量加只读 `wake: { kind, waitExpected }`（所有身份返回，`pending` 结构不变）。
  未声明 `wake` 的旧配置与默认 `session-wait` 的既有字段取值、`status` 字符串、warning 文案与 `summary.ok`/exitCode 规则保持不变。
- **外部推送（push 驱动：`codex-queue` / `command-argv`）触发与补推**：工作事件在 `delivery.confirm({ requireAck: true })` 成功落盘后触发推送；report push 下 `noWorkFreeAck` 纯非动作批次以 `requireAck:false` 落盘且不调用 `runWakeHook`（先落盘后推送，保证醒来后第一次 `pending` 读到本批 `id`）；
  推送只是叫醒铃：入队成功（queued）不等于已消费（consumed），休眠/断网恢复后队列自消费，极端超时/接管允许至多一条重复短指针（`pending`/`ack` 幂等收敛）；push 失败**不自动降级挂 `wait`**、不改名册 `wake.kind`、不改 `computeWakePlan`、`ensure.nextAction` 仍为 `passive_poll`；
  **指针最小化内容（v0.7.0 阶段 B）**：唤醒头 `[agentTeamWork 新任务推送]` + **完整 `notificationId` 与批次 `sequence`** + 一行可执行 `pending` 入口命令（`node "<watchScriptAbsPosix>" pending --mode task --agent <id> --state-dir <...> --work-root <...>`，并透传非默认 `--config`/`--mailbox-root`，确保执行树/主仓 cwd 都读到同一信箱）+ 至多一行极短提醒（如「以 pending 输出为准」）；目标约 0.4–0.7k 字符。**任务书路径列表不再列在指针文本中**（`decideAutoWake`/`manualTargetFiles` 内部 `targetFiles` 计算保留不动），成员改由 `pending`（或 `pending --brief` 的 `file`/`next: file=`）返回的当前权威 `file` 获取任务书路径；
  推送异常绝不阻断 `confirm`、不改 worker 换代/退出路径、绝不代 agent `ack`，失败不伤信箱 `pending`。**`codex-queue` 驱动实例**默认 argv `['queue','--thread',threadId,'--message',pointerText, ...extraArgs]`（不含 `--resume`）；**`command-argv` 驱动实例**按 `argvTemplate` 逐元素替换 `{threadId}`（保留原大小写）/`{message}`（指针文本，作为单个 argv 元素）并拼接 `extraArgs`；`spawn(binary, argv, { shell:false, windowsHide:true })` 永不拼 shell、不 spawn `.cmd/.bat/.ps1`（含空格静态参数与指针各为单一 argv 元素，不被 shell 拆分）；
  **`codex-queue` 驱动实例**的二进制按 `wake.binaryPath` → `config.toml` 的 `CODEX_CLI_PATH` → PATH 原生 exe → MSIX WindowsApps → 桌面用户 bin 顺序只读解析（win32 校验 `MZ`，PATH 仅 `.cmd/.bat` 跳过并提示改配 `binaryPath`）；其线程预检只认 `session_index.jsonl` 或 `sessions/`/`archived_sessions/` 中精确 `-<threadId>.jsonl`，绝不按 mtime 猜 guardian；
  **`command-argv` 驱动实例**显式 `wake.binaryPath` 预检（须绝对原生可执行文件，**不扫 PATH 自动解析**、不回退 MSIX/CODEX_HOME），端点仅做 token 格式与 `argvTemplate`/`extraArgs` 形态预检（`format-only`，会话存在性未做文件系统核验，`targetVerified:false`）；统一预检入口 `precheckDriverTarget`（单对象入参，`tried` 恒为 `{ source, detail }` 对象数组）返回 `binaryOk`/`threadOk`/`binaryPath`/`resolved`/`thread`/`errorCode`/`driverId`/`targetCheck`，预检错误码 `WAKE_BINARY_NOT_FOUND`（二进制不可用）/`WAKE_THREAD_NOT_FOUND`（端点格式或会话不存在）/`WAKE_NOT_CONFIGURED`（驱动 `argvTemplate`/`extraArgs` 形态非法）按固定优先级且满足不变式 **`binaryOk && threadOk` ⟺ `errorCode === null`**（`binaryOk` 恒为二进制真实结果，`threadOk` 含端点与参数形态；预检失败走既有 `failed` 记录分支，不写 `inflight`、不 spawn）；
  按 `notificationId` 落盘记录去重、压制接棒、真实 spawn 限流（`minIntervalMs`）与每身份短互斥锁（`fs.linkSync` 原子发布，不删改他人锁）；`stateDir` 须位于支持硬链接的本地卷（NTFS/ext4/APFS），
  锁错误写 `wake/wake-lock-error.json` 标记对 `doctor` 可见。补推命令在主仓根 cwd 执行：`node scripts/agentTeamWork/scripts/mailbox-watch.mjs wake --agent <花名> [--force]`，输出单行 JSON：
  `pushed`/`nothing_pending`/`already_pushed`/`in_progress`/`throttled`/`skipped` 为 exit 0，`failed` 为 exit 1（stderr `watch_error=<code>`）；判成功只认 `status==='pushed'`；`already_pushed` 视为已有在队推送；
  `in_progress`（`reason` 为 `inflight`/`attempt_superseded`/`commit_deferred`）与 `throttled`（`reason` 为 `min_interval`/`lock_busy`/`lock_corrupt`/`lock_error`）按 `retryAfterMs` 重查/重调，最多 5 次仍不收敛报恢复卡，
  `lock_corrupt`/`lock_error` 不盲轮询而转恢复卡核处锁文件或卷硬链接支持；`skipped` 带 `code:'WAKE_STOPPED'`。`--force` 只越过 `already_pushed` 窗口判断，不越过 `stopRequested`、新鲜 `in_progress`、`minIntervalMs` 与二进制/线程预检；
  `--force` 仅 `wake` 子命令允许，`status --force`/`pending --force` 等报 `WATCH_BAD_ARGS`。
  **主脑 report push 补充（v0.8.0）**：report push 指针同样 3 行：`[agentTeamWork 新报告推送] id=<notificationId> seq=<sequence>`、`node "<script>" pending --mode report --state-dir "<...>" --work-root "<...>"<passthrough>`（**不带 `--agent`**）、`以 pending 输出为准，按 AGENTS 流程 ack 后复审合入。`（task 指针逐字节不变）。report 决策走 `decideReportAutoWake`：可推事件白名单为工作动作 `new_report`/`report_appended`/`report_reopened`/`report_updated`/`report_rework`、`cancel_requested` 与任何 `abnormal:true` 事件（含 `report_vanished`/`version_regressed`/`mailbox_problem`）；纯 `report_archived`/`mailbox_problems_resolved` 非动作批次不推。`srcEvents` 规则：存在 `previousPending` 且 `previousHasRecord:true` 时只看 `freshEvents`，否则看 `allEvents`（真实重投事件 `isRetry:true` 且 `previousPending` 等于自身 `notificationId`，记录缺失/`failed`/过期 `inflight` 时 `previousHasRecord:false` 走全量合并补推不漏）。`isReportNonActionableDelivery` 为真（`isRetry !== true`、无 `previousPending`、`freshEvents` 非空且全部非动作）时 worker 以 `confirm({ requireAck:false })` 落盘、不调用 `runWakeHook`（`pending`/`status` 只读 `pendingNotification`，不会把 outbox 的 `ackRequired:false` 文件捞为待办）；异常未 ack 先归档（`previousPending` 非空）走 `requireAck:true` 普通路径，主脑纪律为「先 `ack` 再合入归档」，恢复可手动 `ack` 或显式 `wake --mode report`。report 路径完全不读写 suppression 文件（`persistSuppression` 对 report 直接成功），`minIntervalMs` 节流只写审计不落 records。手动补推：执行者在主仓根 cwd 运行 `wake --agent <花名> [--force]`，主脑在主树 cwd 运行 `mailbox-watch.mjs wake --mode report`（不带 `--agent`；传 `--agent <主脑>` 报 `WATCH_BAD_ARGS`）；`already_pushed` 只认 `status==='ok'`（`skip` 记录不挡手动补推），`--force` 仅越过 `already_pushed`，不越过 `in_progress`、新鲜 `inflight`、`minIntervalMs` 节流、`config_changed` 与 stop。`codex-queue` 以 `--resume` 运行且 stderr 含 `could not resume thread`（退出码仍 0）判 `failed` / `WAKE_RESUME_FAILED`（queued ≠ consumed）。
- **主脑选层探测与显式换层（`mailbox-watch.mjs probe-wake` / `bind-wake`，v0.7.1 起；v0.8.0 仍仅本机 executor）**：两个 CLI 子命令在 `resolveContext` 之前分派、**不依赖调用者身份冒名**，同时支持 flat（`agents`）与联邦（`machines`）名册。`bind-wake`/`probe-wake` 在 v0.8.0 **仅服务本机 `executor`、不支持主脑 coordinator 目标**（`bind-wake --agent <主脑>` 与 `probe-wake --agent <主脑>` 均报 `WATCH_BAD_ARGS`，无 `--agent` 的 `probe-wake` 只列本机 executor 不含主脑）；主脑 `report` 域换层不用它们，按「主脑 report 域换层 SOP」执行。`--agent` 在 `probe-wake` 是**查询过滤参数**（主脑在主树传 `--agent <成员>` 合法）；在 `bind-wake` 是**目标本机 executor 参数**。`probe-wake` 探测本机机器域内的本机执行者（`skipped` 只列本机域内远端 executor；其它机器域成员不进 `items` 也不进 `skipped`），`bind-wake` 只写 flat 的 `raw.agents[idx].wake` 或联邦本机机器段 `raw.machines[localIdx].agents[idx].wake`（只改本机段，他机段原始 JSON 逐字节不动；本机 host 未在 `machines` 登记时 `bind-wake` 报 `WATCH_BAD_ARGS`、`probe-wake` 不带 `--agent` 报 `WAKE_PROBE_CONFIG_INVALID` 而非返回空 `items`）。本机机器域判定固定用 `os.hostname()`（不读 `TEAMWORK_HOST`）；flat 直接取 `machinesOf(config)[0]` 不做 host 匹配，仅联邦按 `hostKey` 匹配；`bind-wake` 目标必须属本机 executor（coordinator/subagent/远端/未知均拒）。
  - **参数与 `configPath` 解析**：`configPath` 解析顺序 `--config` → `process.env.TEAMWORK_CONFIG`（truthy 原值**不 trim**）→ 默认 `<mainRoot>/teamwork.config.json`，得到绝对 `configPath` 后恒以 `loadTeamworkConfig({ mainRoot, explicitPath })` 加载，且所有 `status`/`stop`/`ensure` 子进程**恒显式传 `--config <该绝对路径>`** 并删子进程 env `TEAMWORK_CONFIG`。`bind-wake` 要求 `configPath` 在 `mainRoot` 内（相对路径越出 `mainRoot` 报 `WAKE_BIND_CONFIG_INVALID`），且目标 `config`/`AGENTS.md` 非符号链接（`lstat` 检出即 `WAKE_BIND_CONFIG_INVALID`）。两者拒绝未知/非允许/重复 flag、空值或缺值、`--restart=`/`--json=` 赋值：`probe-wake` 仅允许 `--config`/`--state-dir`/`--work-root`/`--agent`/`--json`；`bind-wake` 仅允许 `--agent`/`--kind`/`--thread-id`/`--binary-path`/`--argv-template`/`--extra-args`/`--state-dir`/`--config`/`--work-root`/`--restart`/`--host`/`--json`（带值 flag 由 `strictArgValue` 解析：同名重复 >1 次、缺值或下值以 `--` 开头、空串均 `WATCH_BAD_ARGS`；改/清参数用 `--extra-args '[]'`/`--binary-path auto`）；条件必填与互斥：`bind-wake` 的 `--agent`/`--kind` 必填，push kind 必填 `--thread-id`，非 push kind 携带 `--thread-id`/`--binary-path`/`--argv-template`/`--extra-args` 任一即 `WATCH_BAD_ARGS`；`--kind` 值必须在 `WAKE_KIND_META`；`--binary-path auto` 仅 `codex-queue` 合法（回五源），`command-argv` 传 `auto` 报 `WATCH_BAD_ARGS`；`--argv-template` 仅 `command-argv` 合法且须为 JSON 数组；`--extra-args` 仅 push 且须为 JSON 数组；`--host` 可选且须匹配 `HOST_TEXT_RE = /^[^\s\u0000-\u001f\u007f-\u009f\u2028\u2029*]{1,255}$/`（不含空白/控制字符/U+2028/U+2029/`*`，防换行注入 AGENTS 标记；`--host` 只作 AGENTS 文本 host 回退，不改写名册 host 字段）。`--restart`/`--json` 为布尔 flag。
  - **`probe-wake` 严格只读不变式**：不发试推、不改名册、不写任何文件或目录、不取任何锁、不调 `cleanupRecordsBestEffort`；对每个本机 executor 以**顺序 `spawnSync`** 调只读 `status`（`process.execPath` + `status --mode task --state-dir <stateDir> --config <绝对configPath> --agent <id>`，`cwd: mainRoot`，白名单 env `cleanSubprocessEnv({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', TEAMWORK_WATCH_NO_REARM: '1' })`，`timeout: 30s`、`maxBuffer: 64MB`、`shell:false`、`windowsHide:true`）；单项 `status` 失败（非 0/超时/非 JSON）时该项 `runtime` 写固定 5 键 `{ workerRunning:null, waitObserved:null, aliveWaitCount:null, statusOk:false, error:<摘要> }` 并继续其余成员，**整体仍退出 0**。成功恒退出 0 并输出 pretty JSON；只有参数/配置错误才 `watch_error=<code>` 退出 1 且 `stdout` 为空。**顶层无时间戳、同一状态两次输出逐字节一致**，`items`/`skipped` 按 `agent` 字典序。互锁的存活 `wait` 检测用 `readWaitPresences(stateDir, { withPidAlive:true })` 增补 `pidAlive` 字段——`pidAlive` 只看 OS pid 是否存活、**不看心跳新鲜度**（休眠/卡顿致心跳超 15s 但进程仍活的 `wait` 仍阻断），与 `status` 的 `alive` 口径（心跳判活）分别用于互锁与运行时观测。
  - **`probe-wake` stdout JSON**：顶层固定键 `{ status:'ok', readOnly:true, mainRoot, configPath, stateDir, probed, items, skipped }`。每个 `item` 固定键：
    `agent`、`mode:'task'`、`current:{ kind, category, backend, waitExpected, explicit, threadIdPrefix }`、`runtime:{ workerRunning, waitObserved, aliveWaitCount, statusOk, error }`、`health`（`current.category==='push'` 时非 null：`{ binaryReady, binaryPath(脱敏), threadIdPrefix, targetCheck, targetReady, targetVerified }`）、`switchPreview`（四个候选 kind 各 `{ allowed, blockers }`，`allowed = blockers.length === 0`，仅反映共享互锁 blockers、**不含** `bind-wake` 额外的「运行中 worker 须先停/`--restart`」运行时门禁，主脑见 `runtime.workerRunning===true` 时涉及 push 的切换直接选带 `--restart` 的命令）、`capabilities`（固定顺序 `['session-wait','manual-pending','codex-queue','command-argv']` 4 项，每项 `{ kind, category, driver, hostCapable, needsEndpointSelfReport, requiresExplicitBinaryPath, currentlyBound, detail }`，push 项 `needsEndpointSelfReport:true`、`requiresExplicitBinaryPath` 取驱动静态能力，codex 未绑定时提示宿主二进制可用仍需成员自报 threadId 经 `bind-wake` 绑定，`command-argv` 未配 `binaryPath` 时 `hostCapable:false` 提示需显式绝对 `binaryPath` 与 `argvTemplate`，**绝不列出目录里发现的候选 threadId**）、`advisory:{ recommendedKind, recommendedCategory, keepCurrent, reasonCode, reason, fallbackKind, upgradeOptions, nextCommands }`。`keepCurrent` 在 v0.7.1 **恒为 `true`**（框架不自动违背名册改层）；`reasonCode` 枚举 `unconfigured-default-session-wait` / `explicit-session-wait` / `explicit-manual-pending` / `explicit-push-ready` / `explicit-push-not-ready`（显式 push 预检未过时 `recommendedKind` 仍保持该 push kind、`fallbackKind:'session-wait'`）；`upgradeOptions` 仅当当前非 `codex-queue` 且本机 codex 二进制可用时给 `codex-queue` 单项（`prerequisite` 为「成员会话自报 threadId，并用 `bind-wake --kind codex-queue --thread-id <THREAD_ID>` 绑定」），否则 `[]`；`nextCommands` 恒非空、含可执行命令（绑定/回切命令均带 `--restart`），所有生成命令含 `--work-root "<mainRoot>"`、绝对 `--config`/`--state-dir` 且路径用双引号 `"..."` 包裹、threadId 占位统一字面量 `<THREAD_ID>`。
  - **`bind-wake` 候选继承/覆盖与幂等写回**：push 候选 `{ kind, threadId }` 另按规则继承/覆盖：`binaryPath` 显式 `--binary-path` 非 `auto` 用之、显式 `auto` 不写键（codex 回五源）、未传且同 kind 沿用旧非空 `binaryPath`；同 kind 重绑时 `extraArgs` 显式传非空用该值、传 `'[]'` 清空（不写键）、未传且旧非空沿用，`timeoutMs`/`minIntervalMs` 非 undefined 沿用，`command-argv` 的 `argvTemplate` 未传且同 kind 沿用旧值（首次跨 kind 切入 `command-argv` 必须传 `--argv-template`）；跨 kind **不继承** `extraArgs`/`argvTemplate`/`timeoutMs`/`minIntervalMs`；同 kind 保留非空旧 `$comment`、跨 kind 不继承旧 `$comment`。写盘 `threadId` 规范化：`codex-queue` 小写 UUID、`command-argv` **保留原大小写**。回写统一 `JSON.stringify(prospectiveRaw, null, 2) + '\n'`（**无 BOM、LF、2 空格**），原 BOM/CRLF/缩进归一化。**`unchanged` 定义**：规范化比较 `currentValidatedAgent.wake ?? { kind:'session-wait' }` 与目标 wake 一致即 `changed:false`（因此未配置 `wake` 的成员显式绑定 `--kind session-wait` 视为 `unchanged`、不写显式键）；`unchanged` 路径**零写盘**、config/AGENTS 字节与 `mtime` 不变（幂等）。`--restart` 即使内容相同也**不**走乐观快路径（确保把运行中的旧内存 worker 重启到新配置）；乐观 `unchanged` 快路径仅 `!restartFlag` 时生效且**只读不取锁**。
  - **锁与并发（`config-bind.lock` + `push.lock`）**：`bind-wake` 固定顺序获取两把文件互斥锁——**① 全局配置锁 `acquireConfigMutex(stateDir, { maxWaitMs: 5000 })`（`wake/config-bind.lock`，所有 agent 共享）→ ② 本身份 push 锁 `acquirePushMutex(stateDir, 'task', agentId, { maxWaitMs: 2000 })`**，释放严格逆序（先 `push.lock` 后 `config-bind.lock`），无死锁（push 路径只取自己 `push.lock`、永不取配置锁）。**锁内重读重建防丢更新**：在双锁内重新读取 config 原文并重跑 `validateTeamworkConfig`/定位/重建候选，杜绝跨 agent 并发覆盖。锁内不 spawn 任何子进程、不跑 `stop`/`ensure`（预停 `stop` 在锁外所有锁获取之前执行，写后 `ensure` 在锁释放之后执行）。config rename 前用原始文本做一次 **CAS 原文复核**（与锁内读到的原文不同则放弃写盘报 `WAKE_BIND_WRITE_FAILED`）。**不要与并发 `init` 或手工保存名册同时执行 `bind-wake`**（`init` 不持 `config-bind.lock`，CAS 仅收窄窗口不能替代约定）。`config-bind.lock` 若因进程被强杀留下超 30s 的 `.stale.`/`.release.` 隔离副本不纳入 v0.7.1 自动 `gc`，由 `doctor` 锁残留观测提示与人工核查清理；崩溃强杀若在 `mainRoot` 留下 `<config/AGENTS>.<pid>.<uuid>.tmp` 孤儿 tmp（不在 `stateDir` gc 范围）需人工核查清理。
  - **运行 worker 门禁与切换互锁**：涉及 push 的切换（`previousCategory==='push' || nextCategory==='push'`）若持 `push.lock` 后重读发现 worker 仍在运行且未 `--restart` → 拒绝写盘报 `WAKE_LAYER_SWITCH_BLOCKED`（message 含 `WAKE_SWITCH_WORKER_STALE`），必须先 `--restart` 或先手工 `stop` 待退出后再 `bind-wake`；纯 `session-wait ↔ manual-pending`（两者均非 push）允许 worker 在跑时切换。共享互锁 blockers 由 `evaluateLayerSwitchBlockers` 同源产出（`probe-wake` 的 `switchPreview` 与 `bind-wake` 共用）：① `WAKE_SWITCH_RECORDS_UNREADABLE`（仅当涉及 push 且 `wake/records` 有不可读/非对象 `.json` 时阻断；纯 `session-wait↔manual-pending` 不受无关损坏记录卡死；处理办法：核查/清理 `wake/records/` 或 `gc` dry-run 确认后 `gc --apply`）；② `WAKE_SWITCH_INFLIGHT_PUSH`（涉及 push 且存在本 agent 新鲜 `inflight` push 记录，`now - spawnAt <= timeoutMs + 15000`，未来 `spawnAt` 亦保守阻断）；③ `WAKE_SWITCH_ALIVE_WAIT`（`targetWaitExpected === false`（覆盖 push 与 `manual-pending`）且有存活 `wait` presence：`alive === true || pidAlive === true`，`pidAlive` 不看心跳新鲜度）。三种 blocker 命中即 `WAKE_LAYER_SWITCH_BLOCKED`（message 含对应 blocker 码）。锁获取失败映射：`config-bind.lock` 忙/竞态丢失 → `WAKE_LAYER_SWITCH_BLOCKED`（含 `WAKE_SWITCH_CONFIG_LOCK_BUSY`）；`push.lock` 忙/丢失 → `WAKE_LAYER_SWITCH_BLOCKED`（含 `WAKE_SWITCH_PUSH_LOCK_BUSY`）；锁损坏/错误 → `WAKE_BIND_WRITE_FAILED`（含 `WAKE_SWITCH_CONFIG_LOCK_CORRUPT`/`WAKE_SWITCH_CONFIG_LOCK_ERROR` 或 `WAKE_SWITCH_PUSH_LOCK_CORRUPT`/`WAKE_SWITCH_PUSH_LOCK_ERROR`）。
  - **原子写盘与回滚（`commitBindWakeFiles`）**：先写两个 tmp（`<目标>.<pid>.<randomUUID()>.tmp`，同目录同卷，POSIX 尝试保留原文件权限位）→ **先 rename AGENTS 后 rename config**（config 最后生效）；config rename 失败时用写前基线回滚 AGENTS 并尽力清理未 rename 的 tmp，抛出带 `code:'WAKE_BIND_WRITE_FAILED'` 与 `agentsRestored` 布尔（回滚成功/AGENTS 未动为 `true`，回滚失败为 `false`）的错误。若进程在两次 rename 之间被强杀（极小跨进程窗口）留下「AGENTS 新/config 旧」，由**重跑 `init` 按 config 重建受管段修复**（`--restart` 路径此刻 worker 已停止不会按旧 config 推送）。外层恢复助手：`agentsRestored:false` 时**保持 worker 停止、绝不 `ensure`**（防双通道），note 提示先 `init`/手工恢复 AGENTS 后再 `ensure`；恢复 note 只拼进 `err.message` 的 `[worker_restore]` 行，**不抢 stderr 首行**（首行恒为原始 `watch_error=<code>`）。`commitBindWakeFiles` 与锁内读写支持 `options.fsImpl` 注入点（仅供单测替身，不进 CLI flags）。
  - **AGENTS 与 `init` 同源同步**：`bind-wake` 与 `init` 用**同一 `init.mjs` 纯函数**（`coreAgentsSectionForConfig`/`renderFullAgentsForConfig`）渲染核心段与治理段（`renderFullAgentsMd`），段外手写文本逐字节保留、按原文件 EOL 渲染；`wakePlan`（`hasPush`/`hasManual`）不变则不动 `AGENTS.md`（`agentsUpdated:false`）。host 解析链：名册声明 host（flat `coordinator.host` / 联邦本机 `targetSection.host`，须匹配 `HOST_TEXT_RE`）→ 显式 `--host`（须匹配 `HOST_TEXT_RE`）→ 现有 AGENTS 核心受管切片 `AGENTS_START..AGENTS_END` 内 `/只能在 ([^\s*]+) 上行动/g` 去重恰 1 个且匹配 `HOST_TEXT_RE` → 回退 `os.hostname()`（也须匹配 `HOST_TEXT_RE`）；核心段超出参考预算（4500 字节 / 50 行）**不硬阻断、不截断**，仅往 `warnings` push 一条预算提示（与 `init` 核心段非硬阻断政策一致）；损坏的受管标记报 `WAKE_BIND_AGENTS_MARKERS_INVALID` 且零写盘。
  - **`--restart`（先停后写再启）与失败恢复**：带 `--restart` 时在锁外先调 `stop` 并轮询 `readWorkerLock`（100ms 间隔）确认 `running:false`，预算默认 `15000ms`、可由整数环境变量 `TEAMWORK_BIND_STOP_WAIT_MS`（区间 `[200,15000]`ms，越界忽略）覆盖；预停失败或超时报 `WAKE_BIND_RESTART_FAILED`（message 含「配置未变更」，配置零写盘）。写盘成功、两锁全释放后在锁外调 `ensure` 重启 worker。失败恢复三分支：① 原本无 worker（`workerRunningAtStart===false`）→ 只清本次 `stop` 标记、不拉起 worker；② 恢复时已有外部 running worker → 不 `ensure`、清残留 `stop` 标记并提示核对运行中 worker 的配置版本；③ 原本有 worker 且被我们停且现在无 worker → 调一次 `ensure` 恢复（恢复 note 只进 `message` 的 `[worker_restore]` 行）。`ensure` **三态成功判据**：退出码 0 且 JSON 可解析且 `status === 'started'`、`status === 'delivered'`，或 `status === 'already_running' && spawned === true` 判成功；`already_running` 且 `spawned !== true`（含缺失/false）判失败（提示「已有非本次拉起的 worker，请 stop 后手工 ensure」）。
  - **`bind-wake` 成功 stdout JSON**：所有成功路径（`unchanged`/`switched`/`bound`，带或不带 `--restart`）键集与键序完全一致：`{ status, agent, mode:'task', previousKind, kind, category, waitExpected, previousThreadIdPrefix, threadIdPrefix, targetCheck, targetVerified, changed, configPath, agentsUpdated, wakePlanBefore, wakePlanAfter, workerRunningBefore, workerRestartRequired, restart, nextCommands, warnings }`。`status`：`!changed` → `'unchanged'`；`changed && previousKind !== kind` → `'switched'`；否则 `'bound'`。`workerRunningBefore` 是**命令开始（预停前）**观测值；`restart` 未执行 `ensure` 时 `null`，成功执行时为 `{ ran:true, stopped:<命令开始是否有运行中 worker>, ensured:true, ensureStatus:<started|delivered|already_running> }`（固定四键）；`workerRestartRequired` 为**结束态**语义（`unchanged` 或成功 `--restart` 后为 `false`；不带 `--restart` 且 `changed` 且写后 worker 仍在跑为 `true`，提示按 `nextCommands` 先 `stop` 再 `ensure`）；`targetCheck`/`targetVerified` 对非 push 为 `null`，push 取驱动静态标签与只读预检快照（`command-argv` `targetVerified` 恒 `false`）；`nextCommands` 所有命令含 `--work-root "<mainRoot>"`、绝对 `--config`/`--state-dir` 且路径双引号包裹，`unchanged` 为 `[]`，`targetCheck==='format-only'` 时 push 提示含「端点仅格式预检、会话存在性未核验（targetVerified=false）」；`warnings` 无警告为 `[]`。
  - **错误码与 stderr 标记总表（`probe-wake` / `bind-wake`）**：失败统一 `fail(code, message)` → stderr **首行恒为 `watch_error=<code>`**、其后为 message（含恢复 note 时末段行以 `[worker_restore]` 开头），退出码 1、`stdout` 为空；`probe-wake` 成功恒退出 0，`bind-wake` 仅成功（`switched`/`bound`/`unchanged`）退出 0。顶层码：`WATCH_BAD_ARGS`（非法/未知/非允许/重复 flag、空值或缺值、`--restart=`/`--json=` 赋值、`--host` 不匹配 `HOST_TEXT_RE`、条件字段冲突、目标非 executor/非本机 executor、raw 本机槽位 0 条未知 agent、联邦本机 host 未登记时 bind）、`WAKE_PROBE_CONFIG_INVALID`（仅 `probe-wake`：config 读取/解析/校验失败，或不带 `--agent` 时联邦本机 host 未登记）、`WAKE_BIND_CONFIG_INVALID`（`bind-wake`：config 读取/解析/校验失败含各驱动字段与唯一性冲突、raw 目标重复 id >1、`machines` 同 id 异常、`configPath` 越出 `mainRoot`、名册 host 不匹配 `HOST_TEXT_RE`、`config`/`AGENTS` 符号链接）、`WAKE_BIND_AGENTS_MARKERS_INVALID`（需刷新 AGENTS 且标记损坏）、`WAKE_BINARY_NOT_FOUND`（锁内 push 预检二进制未过，脱敏原因）、`WAKE_THREAD_NOT_FOUND`（锁内 push 预检端点格式/存在未过，绝不 mtime 回退）、`WAKE_NOT_CONFIGURED`（锁内 `command-argv` 的 `argvTemplate`/`extraArgs` 形态预检失败）、`WAKE_CONFIG_CHANGED`（手动 `wake` 锁内检测到磁盘 `agent.wake` 与启动配置不一致：输出 `{ status:'failed', code:'WAKE_CONFIG_CHANGED', notificationId }` 退出 1、走 `kind:'result'` 出口；自动路径返回 `result:'ignored', reason:'config_changed'` 并打 stderr `wake_warning=WAKE_CONFIG_CHANGED`）、`WAKE_LAYER_SWITCH_BLOCKED`（message 含 `WAKE_SWITCH_CONFIG_LOCK_BUSY`/`WAKE_SWITCH_PUSH_LOCK_BUSY`/`WAKE_SWITCH_WORKER_STALE`/`WAKE_SWITCH_RECORDS_UNREADABLE`/`WAKE_SWITCH_INFLIGHT_PUSH`/`WAKE_SWITCH_ALIVE_WAIT` 之一）、`WAKE_BIND_WRITE_FAILED`（message 含 `WAKE_SWITCH_CONFIG_LOCK_CORRUPT`/`WAKE_SWITCH_CONFIG_LOCK_ERROR`/`WAKE_SWITCH_PUSH_LOCK_CORRUPT`/`WAKE_SWITCH_PUSH_LOCK_ERROR`，或 CAS 检出外部并发修改，或 `commitBindWakeFiles` 写/rename/回滚失败含 `agentsRestored` 说明）、`WAKE_BIND_RESTART_FAILED`（`--restart` 预停失败/超时「配置未变更」、锁内 `unchanged` 恢复 `ensure` 失败「配置未变更（unchanged）」、写盘后 `ensure` 失败「配置已写入成功」并提示手工恢复）。内部标记 `WAKE_SWITCH_CONFIG_LOCK_CORRUPT`/`WAKE_SWITCH_CONFIG_LOCK_ERROR`/`WAKE_SWITCH_PUSH_LOCK_CORRUPT`/`WAKE_SWITCH_PUSH_LOCK_ERROR` 随上述 `WAKE_BIND_WRITE_FAILED` message 呈现。
- **唤醒后成员侧闭环与错误码**：`session-wait`：通知 → `ensure` → 读取整批并保存计划 → `ack` → 按 `ack` 返回的 `nextAfterSequence` 重挂受跟踪 `wait`（不按最大序号猜）；交报告/结束回合前确认有 alive `wait`。
  push：收到 `[agentTeamWork 新任务推送]` 短指针 → 运行 `pending`（推荐 `pending --brief`，需完整字段用 `pending`；两者读同一权威批次）→ 读任务书全文（路径取事件 `file`）→ 保存计划 → `ack --notification <完整id>` → 按任务书施工与 `gate-lock` 验收
  → 原子 `os.replace` 交报告到主仓 `report/` → **正常结束回合，不挂 `wait`**（同线程固定 `threadId` 滚动多轮）。manual：手动 `pending` → 保存计划 → `ack` 轮询。
  report 主脑 push：收到 `[agentTeamWork 新报告推送]` 短指针 → 在主树运行 `pending --mode report`（或 `pending --brief`；**不带 `--agent`**）→ 读报告全文 → 保存计划 → `ack --notification <完整id>` → 复审合入与归档 → **正常结束回合，不挂 `wait`**（先 `ack` 再合入归档；不要反序）。`pending --brief` 对 report 现状同样适用：push/manual 下 `next` 省略 `wait_after`，`actionable` 行为 `-`，`next.file` 取批内报告事件文件，报告暂无时输出 `status=empty`；`pending` 默认 JSON 结构与 task 同源。
  push 指针精简后**成员侧行为规则完整落在本段**（指针只做叫醒铃）：① 批次完整 id 直接取自指针（或 `pending --brief` 的 `next: ack=<完整id>` / `--brief --json` 的 `next.ack`），`ack --notification <完整id>`；② 当 `pending` 返回 `{"status":"empty"}` 或 `pending --brief` 返回 `status=empty` 时，等 2 秒重试一次；仍 empty 说明批次已被确认，核对后直接结束回合即可；③ 若返回 `superseded`，按 `supersededBy` 读取新批次再 `ack`；`already_acknowledged` 表示已确认（仅未知/伪造 id 报 `WATCH_ACK_MISMATCH`，不盲目循环 ack）；④ 执行顺序以 `pending`（或 `pending --brief` 的 `actionable`（文本 `actionable:`）/`blocked` 与 `active` 计数）的当前权威批次与任务书为准：`actionableTasks`/`currentAssignments` 与 `actionHint` 给出顺序，前序未交报告不要并发多链；⑤ 严格按任务书基线与边界施工，报告原子写入主仓 `report/` 后正常结束回合，本会话内不挂也不应运行 `mailbox-watch.mjs wait`（会被拒 `WATCH_WAIT_NOT_EXPECTED`；`--brief`/`pending` 的 empty 才可结束回合且无需 `ack`）。
  `ack`：`already_acknowledged` 幂等；`superseded` 读 `supersededBy` 并显式 `ack` 新 id；仅未知/伪造 id 报 `WATCH_ACK_MISMATCH`，不盲目循环 ack。
  错误码：push/manual 身份运行 `wait` 首行即 `WATCH_WAIT_NOT_EXPECTED`（exit 1，优先于 `--after-sequence` 校验与 stop 检查）；`wake` 子命令非 push 身份报 `WAKE_NOT_CONFIGURED`（CLI 直接 stderr `watch_error=WAKE_NOT_CONFIGURED`、exit 1、stdout 为空且不写推送审计；库函数 `executeManualWake` 返回结构化 `failed` 并写审计；文案含 `codex-queue` 与 `command-argv`）；
  `WAKE_BINARY_NOT_FOUND`/`WAKE_THREAD_NOT_FOUND`/`WAKE_SPAWN_FAILED`/`WAKE_TIMEOUT`/`WAKE_RESUME_FAILED`/`WAKE_LEDGER_UNREADABLE`/`WATCH_STATE_CORRUPT`/`WATCH_ACK_CORRUPT` 等进入 `failed`（exit 1）；
  stderr 告警 `WAKE_LOCK_LINK_FAILED`/`WAKE_LOCK_CORRUPT:<锁文件路径>`/`WAKE_SKIP_CLEANUP_FAILED`/`WAKE_SUPPRESSION_WRITE_FAILED` 仅诊断不改变契约 JSON。
- **`--resume` 假成功与 `WAKE_RESUME_FAILED`（v0.8.0）**：`codex queue --resume` 在无本地 daemon 时退出码仍为 0，但 stderr 末尾含 `could not resume thread`（消息仅入队未消费）。`createDefaultRunner` 仅在非空时返回 `stderrTail`（保留末尾 4096 字符）；`completePushAttempt` 仅在 `rc===0 && !timedOut && !spawnError` 且 `stderrTail` 含该串时判 `failed` / `errorCode:'WAKE_RESUME_FAILED'`（记录保留 `rc:0`、不落 `stderrTail` 全文），`rc!==0`/超时仍分别 `WAKE_SPAWN_FAILED`/`WAKE_TIMEOUT`。不鼓励使用 `--resume`（默认 argv 不含）；手动 `wake` 遇该情形 stderr 以 `watch_error=WAKE_RESUME_FAILED` 开头、exit 1，stdout 为 `status:'failed'` JSON。该 `failed` 记录按既有契约 `isRetry` 不自动风暴重试。
- **`init --answers` 顶层 `wake` 映射（v0.8.0）**：answers 可含可选 `wake` 对象，key 只能匹配 `AGENT_ID_RE` 且必须是**本机目标段**的 `coordinator` 或本机固定 `executor`（不含远端执行者与 `subagent`、不改他机段）；值为 `agent.wake` 同 schema 的对象（**整对象替换**，不深度合并旧 `extraArgs` 等）或 `null`（清除 `wake` 回默认）。`--plan` 的 `answers.wake` 原样回显（未传或传空对象 `{}` 时不出现该键，空对象等价于未传）；落盘 `teamwork.config.json` 写入**规范化后的 `wake`**（`codex-queue` 的 `threadId` 小写、补齐 `timeoutMs`/`minIntervalMs` 默认值、`null` 不留 `wake`，规范化会剥离的 `$comment` 不随 `answers.wake` 落盘），其余成员原样保留。错误通道区分：形状/目标不合法（`wake` 非对象、非法 key、值非对象/`null`、未知成员、远端或 `subagent`）报 `INIT_BAD_ANSWERS` 硬错（stderr `init_error=INIT_BAD_ANSWERS`、exit 1、零写盘）；`wake` 内容字段非法（如非法 UUID、重复 `threadId`、未知字段）进 `--plan` JSON 的 `blockers`（`INIT_CONFIG_INVALID`）并阻断 `--yes` 写盘。`bind-wake`/`probe-wake` 在 v0.8.0 不含主脑目标（仅本机 executor），主脑换层见下条 SOP。
- **`push-armed` 口径与 Codex 桌面前提（v0.8.0）**：`push-armed`（`armed:true`、`waitExpected:false`）表示**通道就绪**（worker 运行 + 二进制/端点预检通过 + 最近推送无失败），不等于已保证目标会话开启新回合。`codex-queue` 自动收报告/任务还要求：Codex 桌面版运行中、目标线程已被桌面加载、该线程 Codex 队列无历史积压（外部 `codex queue` 退出码 0 只表示入队成功；忙时入队不 steer，断网/休眠恢复后自消费）。不满足前置时保持 `manual-pending` 或先整理队列再切 push。
- **主脑 report 域换层 SOP（v0.8.0，不用 `bind-wake`）**：`bind-wake`/`probe-wake` 仅服务本机 executor；主脑 `report` 域换层按固定 6 步：
  1. **停旧 `wait`**（当前为 `session-wait` 时）：结束当前会话受跟踪 `wait`，跑 `status --mode report` 确认 `waitPresences` 中本主脑 `mode:'report'` 且无 alive 项（切换前已启动的旧 `wait` 循环不复查配置，残留会交付 `ackRequired:false` 通知）；
  2. **停 report worker**：在主树 cwd 执行 `node <scripts>/mailbox-watch.mjs stop --mode report`（**不带 `--agent`**），确认 `doctor` 该主脑 worker `running:false` 或 `status.running:false`；
  3. **改配置**：编辑 `teamwork.config.json` 本机段主脑条目的 `wake`（第 4 步 `<ANSWERS>` 中省略 `wake` 即保留本次修改；或直接把目标 `wake` 写进第 4 步 `<ANSWERS>` 的 `wake` 字段统一落盘）；
  4. **同步 AGENTS**（必须非交互传齐参数，禁止裸跑 `init --dir <REPO>` 省略 `--coordinator`/`--answers`——非 TTY 会报 `INIT_BAD_ARGS`）：准备最小 `<ANSWERS>` JSON（含 `coordinator`、本机段真实 `host`（名册 `host` 与 `os.hostname()` 不同时必须写名册原 `host` 否则会被判 `join`）、可选 `wake`、`createWorktrees:false`；省略 `executors` 沿用既有成员），先跑 `node "<ATW_SCRIPTS>/init.mjs" --plan --answers "<ANSWERS>" --dir "<REPO>"` 确认 `blockers` 为空，再跑 `node "<ATW_SCRIPTS>/init.mjs" --yes --answers "<ANSWERS>" --dir "<REPO>"`（或等价 `node "<ATW_SCRIPTS>/init.mjs" --plan --coordinator <主脑花名> [--host <名册本机host>] --dir "<REPO>"` 与对应 `--yes` 命令）。常规换层直接用仓内 `<ATW_SCRIPTS>/init.mjs`（`skip-self` 跳过自复制但正常更新 `AGENTS.md`/配置）；仅当同时要把 `scripts/agentTeamWork/` 升级到新版框架时，才改用新框架源根目录的 `scripts/init.mjs` 重跑；
  5. **提交**：主脑按路径限定提交 `teamwork.config.json` 与 `AGENTS.md`（不裹挟用户无关改动）；
  6. **重新拉起与验收**：主树执行 `ensure --mode report`（不带 `--agent`）拉起 report worker；跑 `doctor --json` 按目标模式验收（push → `push-armed` 且 `waitExpected:false`，并人工确认 Codex 桌面已打开主脑线程且队列无积压；`session-wait` → 挂受跟踪 `wait` 后 `armed:true`；`manual-pending` → `manual-armed`）。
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
- **运行态安全 GC（`mailbox-watch.mjs gc`，v0.7.0 阶段 A）**：显式清理运行态残留，不取 `gate-lock`、不发 `stop`/`ensure`、不动信箱。参数：`--state-dir`（默认 `<主仓>/<config.stateDir>/mailbox-watch`）、`--config`、可选成对 `--mode`/`--agent`（前缀过滤；只给其一或值非法报 `WATCH_BAD_ARGS`）、`--apply`（仅 `gc` 子命令允许，且不接受赋值形式，否则报 `WATCH_BAD_ARGS`）；空 `--state-dir`/`--config` 报 `WATCH_BAD_ARGS`（不回落 cwd）。默认 dry-run 零写盘零删文件；stdout 单行 JSON：`{ command:'gc', apply, removed, removedFiles, removedWakeRecords, wouldRemove, candidates, skippedCount, skippedReasons, failed, recordsPresent }`，`candidates` 为执行前评估候选（相对 `stateDir` 的 POSIX 路径），`wouldRemove === candidates.length` 两种模式恒成立，`failed` 非空 exit 1 否则 0。候选分三类：A 类受限 `.tmp` 白名单（死 pid 且超龄 >5 分钟的 `*.pid.uuid.tmp` / `*.tmp.pid.uuid` 与超龄 >30 分钟的 `*.json.tmp`，存活 presence pid 跳过）及死 pid 的 `*.wait-presence.<pid>.json`；B 类 worker/push 锁隔离副本（`*.lock.stale.*`/`*.lock.release.*` 与 `wake/*.push.lock.*`），仅记录合法（`token` 非空、`pid` 为正整数）、pid 确证已死、超龄 ≥600s 且根锁不存在时才删除，`--apply` 删除前重读内容与 mtime 一致才 `unlinkSync`；C 类仅在 `--apply` 时对 `wake/records` 做目录级整体清理（保护全部身份当前 pending，不受 `--mode`/`--agent` 前缀收窄影响；A/B 类受前缀限制；dry-run 只报整数 `recordsPresent`，任一投递 state 文件不可读则整体跳过并计 `skippedReasons.state_unreadable`，`removedWakeRecords` 为实际删除数）。不匹配 B 类正则的隔离文件（含 `.reclaim.`/`.mutex`/`.active.`）不自动删除、不进候选。`gc` 只使用 `--state-dir`/`--config`/`--mode`/`--agent`/`--apply`，其余无关参数忽略。

## 6. 工作树模型

- 固定执行树一人一树（名册 `worktree` 声明目录名，与主仓同级），不按任务建树。
- 空闲树保持 detached；有任务才建 `feat/<task>-<agent>` 分支，无改动不建空分支。
  同基线兼容任务可共享一个执行批次和分支，但每条任务链独立提交报告与验收证据。
- **主树仅主脑写入**；基线/全局性改动只能由主脑在主树实施、验证并提交，再同步执行树，
  禁止在执行树直接改基线。
- 换基只走 `worktree-sync.mjs sync <花名> --to <稳定SHA>`：有活跃任务/报告、取消待确认、
  脏树、未合入提交或本机信箱缺失一律拒绝；`--to` 只接受提交 SHA。禁止裸 pull、禁止任务中换基。
  推荐顺序：**上一链归档 → `worktree-sync` → 发布下一任务书**，避免先派单再把换基拦截。
- **同一执行者串行派单纪律**：推荐「上一链合入验收 → 归档 task/report → 再投递下一任务书」。若在前序任务书
  仍留在 `task/`（含已交报告待复审）时连投下一单，会产生 `task_appended`（视基线关系给 `merge_triage`/`todo_triage`）；
  执行者须结合事件 `schedulable`/`blockingTasks` 与批次 `action_hint` 调度，前序未交报告时不要并发开工，前序已交报告则提醒主脑复审归档，
  归档到达后按 `action_hint` 处理剩余活跃任务。注意 `disposition` 的 `merge_triage`/`todo_triage` 表达的是基线合并分诊关系，
  `schedulable` 才表达当前是否有未交报告的前序实现链。
- 执行树目录名不得与主仓目录名相同（会被解析为主树）；已注册但目录缺失（prunable）
  或与主仓同名的树，`status` 显式标记（`missing` / `conflictsMain`），`sync` 一律拒绝。
- 执行者本地提交并自审后报告、停写；主脑复审后 `git merge --no-ff` 合主树，
  全量验证全绿才推送、归档；内容修订归档旧 v，报告后返工在原分支加新 R 轮。
- 删树前四核：报告归档；`git cherry` 零未合入；脏树无独有内容；跨树链接不指向待删树。

## 7. 门禁互斥（gate-lock）

- 同机跨工作树共享一把锁（主仓 `<stateDir>/gate.lock`）：主脑跑全量门禁/长管线时，
  执行者的域门禁与针对性测试必须经 `node gate-lock.mjs run -- <命令>` 互斥，
  禁止并发重负载。
- 验收命令若用管道查看尾部输出（如 `pytest | tail`），必须先 `set -o pipefail`，或改为无管道直接执行并用包装器检查
  `returncode`；严禁让 `tail`/`grep` 的退出码掩盖测试失败退出码。报告首部路线坐标三行（`路线图事项` / `大事项` / `里程碑`）
  必须各占独立一行（`templates/report-template.md` 已按此预置），不要合并成一行汇总。
- **`run` 等待预算与自我持锁上限**：`run [--wait <秒>] [--max-hold-seconds <秒>] -- <命令...>`（`--name=value` 亦可，参数必须放在 `--` 前）：
  - 参数严格十进制解析（拒绝十六进制 `0x`、科学计数、首尾空白与重复 flag；非零秒数最小 0.001 秒，单定时器上限 `2147483647` ms ≈ 24.8 天）。
  - `--wait` 缺省 `0`（立即失败原样 `GATE_LOCK_BUSY`，不记 `wait_timeout`）；>0 时只在等待预算内重试可恢复的 `GATE_LOCK_BUSY`
    （含上一代正常收尾通道未关闭），超时抛 `GATE_LOCK_WAIT_TIMEOUT`、exit 1 且**绝不执行子命令**并记一条 `wait_timeout`。
    配置损坏（`GATE_LOCK_UNAVAILABLE`）与锁损坏（`GATE_LOCK_CORRUPT`）不重试。
  - `--max-hold-seconds` 缺省 `0`（不设上限）；>0 是**本持有者对自己启动子进程的自我上限**，不是按锁年龄抢占他人锁的 TTL。
    到期先向子进程组发 SIGTERM（Windows 直接强杀树）并在约 1.5s 后升级 SIGKILL；若直接子进程先响应 SIGTERM 退出，退出时立即向同进程组
    补发 SIGKILL 清掉忽略信号的孙进程。**只有确认直接子进程退出（`exit`）才在 `finally` 释放本持有者根锁**——若子进程持续未退出则每 2s
    持续补发 SIGKILL 并继续持有锁，绝不在子进程存活未确认时放锁放行并发。随后抛 `GATE_LOCK_HOLD_TIMEOUT`、exit 1。
    POSIX 下非重入根子进程以独立进程组启动（`detached:true`），按负 pid 杀整组（含 pytest 多 worker 孙进程）；Windows 用 `taskkill /PID /T /F`
    （返回码非零时回退 `child.kill`）。**同源重入边界**：为让嵌套 run 的子进程留在外层根进程组内由外层整组回收，重入子进程在 POSIX 不另建进程组；
    为防止「内层只杀直接子进程却退出、残留孙进程在共享根锁外继续跑」的部分杀树缺口，**POSIX 同源重入 run 显式传入非零 `--max-hold-seconds` 会在
    子命令启动前直接拒绝**（`GATE_LOCK_REENTRANT_HOLD_LIMIT`、exit 1、共享根锁保持不变，且拒绝校验在 `reenter` 历史写入之前，不产生 reenter 审计或轮转），调用方须把 `--max-hold-seconds` 统一设在最外层根
    `gate-lock run` 上（外层整组超时回收覆盖嵌套子进程）或不设内层上限。Windows 重入可用 `taskkill /T /F` 完整杀树且不释放共享根锁。
  - **信号边界**：POSIX 除转发 `SIGINT`/`SIGTERM` 外，还对 `SIGHUP`/`SIGQUIT` 注册处理器代为向子进程组转发并在 2s 后升级 SIGKILL，
    避免 detached 子进程在终端断开/SSH 掉线时成为孤儿继续跑任务；子进程退出后父进程正常释放锁退出。不可捕获的 `SIGKILL`/断电无法执行清理钩子，
    此时锁仍靠活性通道关闭与陈旧接管机制保护后续获取。`history --limit` 只接受十进制 `1..1000` 整数（默认 50）且禁止重复。
- **锁指纹与旁路历史（只观测，不仲裁）**：锁记录含 `script_sha`（本脚本 sha256 前 12 位），`status` 顶层输出 `scriptSha` 并在
  `record.script_sha` 给出当前持有者指纹。多工作树若 `script_sha` 不一致，应在链归档后通过 `worktree-sync` 对齐脚本——框架**不做**
  按哈希隐式 re-exec 另一工作树脚本（避免隐式替换执行代码与破坏单文件隔离测试），锁路径本身始终锚定主仓。
  每次获取/同源重入/释放及正等待预算超时、持锁超时按锁文件名派生历史文件（锁同目录：默认 `gate.lock` → `gate.history.jsonl`，其他如
  `custom.lock` → `custom.history.jsonl`，避免同目录多锁混写）：记录 `acquire/release/reenter/wait_timeout/hold_timeout`、`owner`、`pid`、
  `held_ms` 或 `waited_ms`、`script_sha` 与 `lock`（锁文件名），绝不记录 token；单文件达 256 KiB 滚动到 `<同名>.1`。
  历史写入全部 best-effort try/catch，**绝不阻塞或改变锁仲裁与释放**；多进程并发触发轮转属 best-effort，可能少留一代或读到轻微重复/遗漏，
  不影响互斥正确性。只读命令 `history [--limit N]`（N 默认 50、范围 1..1000，受仓内或显式绝对 `TEAMWORK_GATE_LOCK_PATH` 约束）
  按 `.1` → 当前文件顺序合并后取末 N 条输出 `{ path, count, scriptSha, events }`，跳过损坏尾行。
- 配置完整性：`teamwork.config.json` 存在但 JSON/字段校验失败时 `resolveLockPath` 抛 `GATE_LOCK_UNAVAILABLE`（`config-invalid`），
  不静默退回默认 `scripts/.run`；`stateDir` 经配置层统一拒绝绝对路径、反斜杠与 `..` 段。
- `gate-lock` 服务测试/门禁与框架写操作互斥。业务项目 10–30 分钟的生产数据回填/激活长窗口不宜长占
  `gate-lock`，否则短 `--wait` 的针对性测试会排队超时；长业务窗口应持有项目自身的生产数据写锁。
- 若测试通过仓库根数据哈希金丝雀等机制与生产数据写互斥，项目应另维护**数据写窗口标志文件**及测试包装：
  维护任务独占置标志，测试进入前在自身等待预算内等标志清除，结束清理；这与 `gate-lock` 分层，不能用
  “门禁锁空闲”推断“测试可以安全触碰生产数据根”。
- **唯一锁身份**：相对路径以主仓根为基准；创建父目录后取 realpath，再拼规范化锁文件名。
  Windows 路径大小写归一，锁文件、通道前缀、旧代扫描和诊断共用该身份。不得用会随接管
  变化的 dev/ino 作长期锁身份。父目录被替换（junction/软链换指）会改变路径型锁身份并
  遗留旧代持有，替换前必须确认无持有者，禁止在持锁期间替换。仓外使用相对
  `TEAMWORK_GATE_LOCK_PATH` 一律拒绝；仓外 `release/status/history` 必须显式设置绝对锁路径，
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
  - **同基名活跃任务收件执行者必须唯一**：若活跃 `task/` 中同一 `base` 存在两个不同 `to`（执行者收件人）的任务文件，
    即使 lifecycle 不同（如一方 `-cancel`、另一方新普通任务）也计入致命 `errors`（`status:'异常'`、`blocking:true`），阻断换基与门禁。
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
- **阻断性单一事实源**：每条链 JSON 显式带 `blocking: boolean`（等价于 `status === '异常'`，即存在涉及活跃条目的致命 `errors`）；
  `collectChains` 汇总 `blockingCount`（阻断链数）与 `hasBlockingAbnormal`（`blockingCount > 0`，仅指链级阻断）。
  `chain-status` 退出码、`worktree-sync` 异常链过滤、`check-roadmap` / `roadmap-status` / 路线事项异常推导均同源消费 `blocking`；
  `worktree-sync` 另把活跃区未解析文件 `problems` 计入 `localMailbox.abnormal`。`--chain` 过滤后会重算该 scope 的阻断计数。
  由于纯归档链在 `deriveChain` 中已不可能产出 `errors`/`status:'异常'`，消费方**无需**再叠加自造的 `area === 'active'` 过滤补丁。
- **`doctor` 行动项与归档审计分流**：默认只把 `archiveWarnings`（链 `CHAIN_ARCHIVE_*` 与路线图自身的归档审计项，去掉已由 chain 覆盖的重复项）
  作为 `severity:"info"` 审计备注放入 `auditNotes` 与 `issues`（全量数组），另提供纯行动项数组 `actionIssues`（仅 error/warning）；
  `summary.warnings`、`summary.errors`、`summary.status`、`summary.ok`、`exitCode` **只由行动项计算**，另给 `summary.auditNotesCount`。
  因此纯历史归档噪音不再让 `doctor` 常态化 exit 1，也不再让 `summary.ok` 因历史审计为 false；`worker-only` 等真实告警立即可见。
  `ROADMAP_ARCHIVED_BUT_OPEN` 属于活路线图上仍需主脑收尾清理的非归档 warning（在普通 check-roadmap 中非 strict 不红，但确属待办），
  默认**保留为 warning** 不塞入审计桶。需要把归档审计也升级为告警时显式加 `doctor --audit`（审计项按 warning 计入 summary 与退出码）。
  对只读的旧版仓内 `chain-status` 缺 `blocking` 字段时，`doctor` 回退按 `status === '异常'` 兼容解释。
- **默认紧凑文本与紧凑查询 flag（v0.7.0 阶段 A 引入 flag、阶段 B 默认文本翻转；`--json` 默认全量不变）**：
  - **`chain-status` 默认文本（v0.7.0 阶段 B）**：只逐行打印含活跃条目（`entries` 中有 `area === 'active'`）的链，纯归档链折叠为一行 `（纯归档链 N 条已折叠；全量列表用 --json）`（N>0 时），`archiveWarnings` 默认折叠为一行 `~ CHAIN_ARCHIVE_SUMMARY: 共 N 条归档审计提示（明细用 --json 查看全量）`；`problems` 与非归档 `warnings` 仍逐条输出；退出码逻辑不变。全量链列表与全量 `archiveWarnings` 用 `chain-status --json`（**`--json` 默认全量输出永远不变**：`chains` 含纯归档链、`archiveWarnings` 全量、无默认新增字段；不新增 `--all`）。
  - `chain-status --active`：只保留含活跃条目（`entries` 中有 `area === 'active'`）的链，每个 scope 过滤后重算 `blockingCount`/`hasBlockingAbnormal`；`--json` 下 `chains` 为子集而 `archiveWarnings` 数组不变（`scope.problems`/`warnings` 也不动），`hasError` 与退出码与不加 `--active` 一致；先执行 `--chain` 过滤，`--active --chain <纯归档链>` 报 `CHAIN_NOT_FOUND`。**显式 `--active` 保持旧版文本输出**（归档审计提示仍逐条明细，除非同时加 `--compact-warnings`）。`--active=...` 赋值形式报 `CHAIN_BAD_ARGS`。
  - `chain-status --compact-warnings`：仅文本输出有效，跳过逐条归档审计提示，若该 scope 的 `archiveWarnings` 非空则输出一行 `` ~ CHAIN_ARCHIVE_SUMMARY: 共 N 条归档审计提示（去掉 --compact-warnings 查看明细） ``（显式 `--active` 旧行为）／默认紧凑文本为 `（明细用 --json 查看全量）`；N 为当前 scope 输出 `archiveWarnings` 数组条数（`--active` 不缩小它，与 `--chain` 组合时按 `--chain` 过滤后计）。与 `--json` 同用报 `CHAIN_BAD_ARGS`；`--compact-warnings=...` 同样报 `CHAIN_BAD_ARGS`。
  - `--chain <基名>`：文本打印该链（不折叠被 `--chain` 选中的链，即使纯归档），与 `--active` 组合无结果仍按既有 `CHAIN_NOT_FOUND`。
  - 参数范围：`chain-status` 不接受 `--audit` 参数（该参数仅属于 `doctor`）。
- **`doctor` 默认文本即紧凑行动视图（v0.7.0 阶段 B；`doctor --compact` 仍接受且与默认输出逐字节一致，与 `--json` 互斥报 `DOCTOR_BAD_ARGS`；允许 `--compact --audit`）**：在 `report.chain.state === 'ok'` 时只打印 `hasActive === true` 的链行（某 scope 过滤后 0 行不留占位；全部 scope 合计 0 行且链总数 >0 时输出一行 `  （纯归档链已折叠；全量列表用 --json 或去掉 --compact）`）；`auditNotes` 非空时折叠为一行 `auditNotes: N 条（仅审计，不计入默认退出码；明细请去掉 --compact 或用 --json 查看全量）`，不展开明细，空时不输出；头部 `chain:` 汇总行、`issues`/`watchers`/`note:` 段、`summary` 与 `exitCode` 均不变。全量链列表与 `auditNotes` 明细用 `doctor --json`（**`doctor --json` 默认全量不变**、只增键：每条链只增布尔键 `hasActive`，旧版 `chain-status` 输出缺 `entries` 时回落 `true` fail-visible；注意移除 `--compact` **不会**展开默认文本，上述折叠提示中的「去掉 --compact」仅为阶段 A 兼容保留字样，查全量一律用 `--json`）。`--audit` 是把归档审计升级为 warning 计入 `issues`/`summary`/退出码（文本 `issues` 块显示），与 `--compact` 组合时剩余 info 审计仍折叠；`--audit` 不用于展开 `auditNotes` 明细——查看明细请用 `doctor --json`。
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
