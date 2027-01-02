# agentTeamWork 一次性初始化手册（主脑专用 Runbook）

> **本文档适用声明（先读这里）**
> - **仅谁读**：仅当用户把本框架仓库地址（URL 或本地路径）交给一个 AI 会话，并明确任命它为「主脑（coordinator）」时，由该会话完整读取并严格执行。
> - **什么时候读**：仅在框架**首次引入目标项目**或**本机首次加入已有名册**的初始化阶段执行。执行者上岗、子代理、已完成初始化后的日常会话恢复，**都不要执行本手册**；日常布防与协作规则以目标项目仓根 `AGENTS.md` 的 agentTeamWork 段和 `docs/protocol.md` 为准。
> - **终点**：跑完第 12 节「交付总结」后本手册使命结束。后续任何会话不得因为读过本手册而重跑 `init`、重建工作树或重复初始化身份。
>
> **路径约定**：`<REPO>` = 目标业务项目主仓绝对路径；`<FW_TMP>` = 框架源码临时目录（本地路径或临时 clone）；`<ATW_SCRIPTS>` = `<REPO>/scripts/agentTeamWork/scripts`（仓内框架副本，**首次成功 `init` 之后**才使用）。把 `<...>` 占位替换为真实路径后，凡传给 shell 的路径参数一律用双引号包住。

---

## 1. 获取框架与写盘前宿主能力契约

- 用户给的是 **URL**：在系统临时目录（`os.tmpdir()`）新建唯一子目录并浅 clone：
  `git clone --depth 1 "<URL>" "<FW_TMP>"`；**不要把框架 clone 进 `<REPO>` 内部**。本地路径直接作为 `<FW_TMP>`（用户提供的本地框架目录必须保留，不得删除）。确认 `<FW_TMP>/scripts/init.mjs` 存在，且 `node --version` ≥ 18、`git --version` 可用。
- **记录来源**：`git -C "<FW_TMP>" rev-parse HEAD`（或后续 inspect 的 `sourceFramework.commit`）与版本（`sourceFramework.version` / `version`），在最终总结披露来源 URL/路径、SHA 与 version；若非 Git 目录导致取不到 SHA，如实说明。
- **宿主能力契约（写盘前确认，主脑与每个成员各自判定）**：
  - **两类能力分开看**：① 有受跟踪后台任务工具（挂 `wait` 用它）；② 后台任务退出会**自动开新模型回合**。`session-wait` 自动唤醒同时需要二者；Codex 桌面版等宿主虽有后台任务，但退出不自动开回合 → **写盘前**主脑应在名册选 `manual-pending`，或在成员已自报 `threadId` 时选 `codex-queue` push（`ensure` 后不挂 `wait`，见第 9 节），并把主脑与各成员的选择写入 `answers.wake`。
  - 缺受跟踪后台任务能力时，**必须在写盘前**明确告诉用户「本宿主不支持自动唤醒」：默认建议换用支持受跟踪 `wait` 的宿主；若用户明确接受**人工 `pending` 轮询**，则不挂 `wait`，仍用 `ensure` 拉起常驻 worker，由主脑与各执行者在各自会话手动执行 `pending`（读出整批 → 保存计划 → `ack`）并处理，交付口径只能是「已配置、人工 pending 轮询」，**不能写自动布防或「团队已就绪」**。
  - **可选能力**：桌面 GUI 控制（能看屏并模拟键鼠）、subagent、驾驶舱。
  - **桌面 GUI 自动化永远需要用户单独明确授权**，不包含在任何「全部默认」授权中；未授权就走第 9 节的第 3 档自助操作卡。

## 2. 定位目标仓与机器只读检查（先不问人）

1. 默认目标仓是当前工作目录的 git 顶层（`git rev-parse --show-toplevel`）。
   - 当前目录**不在任何 git 仓内**，或解析出的仓根**就是框架仓本身**时，停下询问目标业务仓路径：「请告诉我你要接入多 Agent 协作的业务项目仓库路径」，拿到后对其 `git rev-parse --show-toplevel` 复核并记为 `<REPO>`。
2. 在 `<REPO>` 上运行机器只读检查（不写盘、不需要 `--coordinator`）：
   `node "<FW_TMP>/scripts/init.mjs" --inspect --dir "<REPO>"`
   读懂输出：`repo.root/basename`、`git.head/hasInitialCommit/upstream/dirty.entries`、`host.hostname/candidateMachineId`、`scenario`、`local.machineId/machineIdSource/registered/hostConflict`、`config`（`exists/status/format/mailboxDir/stateDir/counts/roadmap/transport/governanceProfile/extraGovernanceRules`）、`roster.segments`、`executors`、`roadmap`（`enabled`；仅 `enabled: true` 时含 `migration`）、`transport`、`installedFramework`、`sourceFramework`、`agentsBlockBudget`（`available`/`governance.ok`）、`warnings`、`blockers`。
3. 检查结果处理：
   - `git.hasInitialCommit=false`（`INIT_NO_INITIAL_COMMIT`）：**不建树、不写盘**；告知用户工作树必须从包含项目代码的基线提交切出，请用户先完成「包含项目代码的初始 commit」后再继续（主脑不代做基线提交，避免只提交框架成为根提交）。
   - `config.status` 为 `corrupt`/`invalid` 或 `blockers` 非空：先把具体 `blockers` 原文与含义告诉用户，未解决前不进入写盘。
4. 按 inspect 输出给第 3 节提问准备默认值：
   - **场景**：`fresh` = 无名册（首次接入，新建）；`join` = 联邦 `machines` 名册本机未登记（追加本机机器段，保留他机段与共享配置）；`existing` = 本机已登记在名册（含 host 匹配到的自定义机器段）；`flat` = 旧 `agents` 平铺名册。
   - **现有名册**：`roster.segments` / `executors` 的现值作为默认（`fresh`/`join` 建议主脑花名与执行者如 `neko,tora`；`existing`/`flat` 默认保持现有成员不变）。花名规则：小写字母/数字/连字符，全名册跨机唯一、一经启用不改名。
   - **roadmap**：`roadmap.enabled` 为 true 时默认 `keep` 沿用现值（`designDir/file/milestonesDir`）；未启用时默认 `disable`，用户要启用则设计目录默认 `design`（位于仓内、随 Git 跟踪、不覆盖已有文件），也可选已有 `docs`/`doc` 或用户显式指定的仓内目录（不得落在 `scripts/agentTeamWork/` 内）。`roadmap.enabled: true` 且 `roadmap.migration.ok=false` 时把 blocker 原文留待第 4 节精准询问（未启用时无 `migration` 字段）。
   - **transport**：`config.transport` 已有 `mode`（尤其 `custom` + `pullCommand`）默认 `keep`；未配置时按 `transport.upstream` / `recommendation`：有 upstream（`fetch`）默认开启 `fetch`，无 upstream（`keep-disabled`）默认保持关闭。
   - **host 冲突**：`local.hostConflict` 非空或 `blockers` 报告 host/机器段冲突时，停下让用户确认本机 host 归属或换机器 id；确认沿用既有自定义机器段时才在 answers 显式写 `machine`。
   - 探测 `<REPO>` 根下已有的 `design`、`docs`、`doc` 目录，仅用于给设计目录建议（提示可复用 `docs`/`doc` 或 `design/`）。

## 3. 默认最多一轮集中提问

用一条消息一次问清，并给每一项明确默认值（用户原始指令里已明确的项直接采用，不再重复问）：

1. **成员花名**：本机主脑花名；本机固定树执行者花名（可增删，可为 0 个）。已有名册默认保持现值。
2. **路线治理与设计目录**：已启用默认沿用；未启用默认不启用，启用时设计目录默认 `design`，用户显式选择 `docs`/`doc` 或其他仓内目录时优先按用户选择（随 Git 跟踪，不覆盖已有文件）。
3. **transport（自动收信）**：沿用现有 / 开启 `fetch` / 关闭（按 inspect 的 `transport.recommendation` 给默认）。
4. **本地提交授权**：是否授权主脑按精确路径做一次本地 commit（**只提交不 push**）；默认建议授权（执行者工作树需要以该提交为基线）。不授权则不提交：若当前 HEAD 已完整包含本次计划产物（`base.kind=current-head`）仍按计划命令建树；仅在 `awaiting-commit` 或无 `scheduled` 条目时暂缓建树。
5. **驾驶舱**：完成后是否打开只读驾驶舱（默认打开）。驾驶舱没有任何配置字段，**不能写进 `teamwork.config.json`**（答案 JSON 里也没有）。
6. **执行者载体、成员唤醒信道（含主脑确认）与拉起方式**：执行者用什么运行（终端 CLI 如 Kimi Code CLI，还是桌面应用如 Codex 桌面端/Cursor），以及是否授权主脑代拉起；**桌面 GUI 自动化需要用户单独明确授权**，未明确授权一律不代点桌面。
   同时（写盘前）逐本机成员（含主脑）定 `wake.kind` 并入 `answers.wake`：默认 `session-wait`；Codex 桌面端且成员已在自己会话自报 `threadId` → `codex-queue`；其它支持 CLI 推送的宿主 → `command-argv`（绝对 `binaryPath` + `argvTemplate`）；人工轮询或 push 候选尚未拿到 `threadId` → `manual-pending` 过渡（`threadId` 必须成员在自会话自报，**不按 mtime 猜**；先写 `manual-pending` 不挂 `wait`，拿到 `threadId` 后再换层：执行者 `bind-wake`，主脑按 `docs/protocol.md` §5 主脑换层 SOP）。

- 用户回复「全部默认」或明确修改后**直接执行**；只有参数互相冲突、或需要额外高权限操作时才针对性追问。
- 用户明确说「全部默认、不用问我」时，采纳按场景给出的全部默认值（含授权本地路径限定 commit、打开驾驶舱）；桌面自动化仍不在其中。

## 4. 在临时目录生成 answers 并运行只读计划

在系统临时目录写严格 answers JSON（如 `<tmp>/atw-answers-<随机串>.json`；未知字段会被 `INIT_BAD_ANSWERS` 拒绝）。下面最小示例仅对应 **`fresh` + 无 upstream + 不启用路线治理 + 授权本地提交并建树**，不是通用模板，按实际场景替换：

```json
{
  "coordinator": "boss",
  "executors": ["neko"],
  "subagents": [], "wake": { "neko": { "kind": "session-wait" } },
  "roadmap": { "mode": "disable" },
  "transport": { "mode": "disable" },
  "commitAuthorized": true,
  "createWorktrees": true
}
```

| 场景 | 替换字段 |
|---|---|
| `fresh`（即上方示例） | `roadmap: { "mode": "disable" }`、`transport: { "mode": "disable" }` |
| `existing` / `flat` 保持现有成员 | **省略 `executors`**（仅显式 `[]` 才清空）；`coordinator` 用名册当前主脑花名；roadmap/transport 按现状改写 |
| `join`（他机加入） | 已有共享 `roadmap`/`transport` 保持 `keep`；只写本机 `coordinator` 与 `executors` |
| 有 upstream 且采纳默认收信 | `transport: { "mode": "fetch" }` |
| 启用路线治理 | `roadmap: { "mode": "enable", "designDir": "design", "file": "roadmap.md", "milestonesDir": "milestones" }` |
| 不授权本地提交 | `commitAuthorized: false`；若当前 HEAD 未完整包含计划产物，`createWorktrees` 写 `false` |

字段规则：

- `coordinator` 必填；`executors` 是本机固定树执行者：**已有名册省略该键表示沿用现有本机固定执行者，显式 `[]` 才清空**，显式列表按列表增删；`subagents` 可选字符串数组，只增改不删既有。
- `host` / `machine` 可选且默认省略：`host` 缺省 `os.hostname()`，机器段优先按 host 匹配；仅当用户确认沿用既有自定义机器段时才写 `"machine": "<机器段id>"`（不要填占位字符串）。
- `remoteExecutors` 可选：`[{ "id": "<花名>", "host": "<他机名>" }]`，只增改不删既有；花名在全名册（含 `executors`/`subagents`、跨机）唯一，不能与本机成员重名。
- `roadmap`：`{ "mode": "keep" | "disable" | "enable" }`；`enable` 必须同时显式写 `designDir`（相对项目主仓根，兼容旧配置的绝对/`..` 路径）、`file` 与 `milestonesDir`（后两者相对 `designDir`，推荐值分别为 `roadmap.md` / `milestones`，不可省略）；`file`/`milestonesDir` 不得含 `..` 或绝对路径，不重复叠 `design/` 前缀；`designDir` 不得位于 `scripts/agentTeamWork/` 内。
- `transport`：`{ "mode": "keep" | "disable" | "fetch" }`（关闭写 `disable`，严禁写 `mode: "none"`）。
- `governanceProfile`（`"default" | "review-strict"`）与 `extraGovernanceRules`（单行短规则数组）：可选；省略保留既有配置，显式 `"default"`/`[]` 清空；渲染在核心段外的独立治理受管段，超预算报 `INIT_GOVERNANCE_BUDGET_EXCEEDED`，标记损坏报 `INIT_AGENTS_MARKERS_CORRUPT`。
- `wake`（可选，v0.8.0）：对象映射，key 只能是本机目标段的 `coordinator` 或本机固定 `executor` id（不含远端执行者与 `subagent`、不改他机段），值为 `agent.wake` 同 schema 的对象（**整对象替换**，如行内示例 `wake: { "codex": { "kind": "codex-queue", "threadId": "<成员自报UUID>" } }`）或 `null`（清除回默认）。形状/目标不合法（非对象、非法 key、未知成员、远端或 `subagent`）报 `INIT_BAD_ANSWERS` 硬错（stderr `init_error=`、exit 1、零写盘）；内容字段非法（非法 UUID、重复 `threadId`、未知字段）进 `--plan` 的 `blockers`（`INIT_CONFIG_INVALID`）并阻断 `--yes` 写盘；落盘写规范化 `wake`（`codex-queue` 的 `threadId` 小写并补齐默认 `timeoutMs`/`minIntervalMs`；`$comment` 不落盘，空对象 `{}` 等价于未传）。
- `commitAuthorized`、`createWorktrees` 必须按用户授权**显式写布尔值**，不依赖默认值（无执行者写 `false`；有执行者且授权 commit 通常写 `true`；未授权 commit 但当前 HEAD 已完整包含计划产物可写 `true`，否则写 `false`）。
- 驾驶舱不能写进 `teamwork.config.json`，也不能作为 answers 字段。

先跑只读计划（**计划有 `blockers` 不得 apply**）：

```bash
node "<FW_TMP>/scripts/init.mjs" --plan --answers "<ANSWERS>" --dir "<REPO>"
```

检查 plan JSON：`blockers`、`warnings`、`config.action/changed/before/after`、`roster.changes`、`actions`、`worktrees.base/items`、`commitPaths`、`commitCommands`、`agentsBlockBudget`、`nextActions`。

- `blockers` 非空（exit 1）：逐条阅读并处理。`INIT_ROADMAP_MIGRATION` 等 roadmap blocker 必须**按输出精准问用户**：把输出里的真实路径与各选项原样展示，按用户选择改 answers（若用户选择迁移旧文件，由主脑经确认后先人工移动文件——不覆盖同名目标——再更新 answers 重跑 plan），**不凭记忆造方案**。
- `warnings` 逐条判断与说明（如无 upstream 却选了 `fetch` 的 warning 建议改用 `keep`/`disable`；`INIT_WORKTREE_*` 说明对应执行树不会创建；`INIT_LEGACY_COPY_RESIDUE` 列出仓内旧版复制残留，只告警清单、不自动删除，人工核对清理）。幂等无变更情形留到第 6 节。

## 5. 执行 apply 与切换脚本路径

计划无 `blockers` 后执行（首次成功前仍必须用 `<FW_TMP>`，因为仓内副本可能不存在或是旧版）：

```bash
node "<FW_TMP>/scripts/init.mjs" --yes --answers "<ANSWERS>" --dir "<REPO>"
```

- 首次成功会把 `<FW_TMP>` 的框架复制并刷新到 `<REPO>/scripts/agentTeamWork/`。核对返回的 `scriptsCopied.files` 是实际文件列表（不是 `["（仓内副本运行，跳过自复制）"]`）。
- **从第一次成功落盘起，所有命令（重跑 init、布防、身份、换基、doctor、驾驶舱）一律使用 `<ATW_SCRIPTS>`**；首次成功前任何失败重试的 `init` 仍用 `<FW_TMP>/scripts/init.mjs`。
- 记下 apply 输出：`scriptsCopied`、`roadmapScaffold`（`designDir/designRoot/file/milestonesDir/fileCreated/milestonesCreated`）、`worktrees`、`commitPaths`、`commitCommands`、`warnings`、`nextSteps`。
- `init` **不执行** `git add`、`git commit`、`git worktree add`、`git push`，只产出精确计划与文件。

## 6. 本地路径限定提交（授权时；不 push）

- `commitAuthorized: false`：不提交。若 `worktrees.base.kind` 为 `awaiting-commit` 或条目未 `scheduled`，本次暂缓建树并交付「主脑已就绪，执行树待补建」，告知用户之后可回复「提交并补建执行树」续跑；若 `base.kind === "current-head"` 且条目 `scheduled === true`（当前 HEAD 已完整包含本次计划产物），**无需 `INIT_SHA`**，直接按第 7 节执行计划中的真实 SHA 命令。
- `commitAuthorized: true`：**优先按 apply 输出 `commitCommands` 的结构化 `{ cwd, argv }` 在各自 `cwd` 下逐项原样执行**（两步分别为 `git add -- <精确文件...>` 与 `git commit -m "chore: 接入 agentTeamWork 协作框架" -- <精确文件...>`）；不能从 `nextActions` 文本猜命令，也不把用户路径拼进 shell；禁止 `git add -A`、`git add .`，不得裹挟用户已暂存或未提交的其他文件。
- `commitPaths` 已精确到受管文件集合（配置文件、`AGENTS.md`、`.gitignore`、信箱/委派 `.gitkeep`、框架副本文件清单、本次新建或变更纳入的活路线图与 `.gitkeep`；不含目录通配或用户文件）。执行前仍须核对 `commitPaths` 与用户原有暂存区（`git -C "<REPO>" diff --cached --name-only`）及未提交清单；执行后核对 `git -C "<REPO>" show --name-only --format= HEAD` 只含这些路径、用户原有暂存/未提交保持原样，并取 `INIT_SHA = git -C "<REPO>" rev-parse HEAD`。
- 幂等 `nothing to commit`（commit 退出非零且输出含该提示）：确认 `git -C "<REPO>" status --porcelain -- "<commitPaths...>"` 为空且当前 `HEAD` 已包含初始化产物（如 `git cat-file -e HEAD:teamwork.config.json` 与 `git cat-file -e HEAD:scripts/agentTeamWork/scripts/init.mjs` 成功），则 `INIT_SHA` = 当前 HEAD，不造空 commit；否则查明差异补提交后再继续。**绝不 push**。

## 7. 按结构化命令建树与写身份

- 遍历计划输出 `worktrees.items[]`（优先 apply 输出的 `worktrees`）：只执行 `scheduled === true` 的条目，按每条 `commands[]` 的结构化 `{ cwd, argv }` 原样执行（在 `cwd` 下执行 `argv`，不要根据 `nextActions` 文本猜命令）；`argv` 中的 `<INIT_SHA>` 替换为第 6 节取得的真实 SHA，若 `base.kind === "current-head"` 则计划命令已含真实 SHA，无需 `INIT_SHA`。每条命令成功后执行下一条，失败即停并报告。
- `status: "reuse"` 的复用树必须按计划命令顺序执行：先 `worktree-sync.mjs sync <花名> --to <SHA>`，再（身份文件缺失时）`identity.mjs init --agent <花名>`，不得颠倒或跳过计划给出的命令。
- `status` 为 `blocked`/`pending` 或 `scheduled=false` 的条目不执行；把 `reason`、`directory`/`path` 如实写入交付总结。计划已包含占用、脏树、身份冲突、缺失目录等预检；遇到 `blocked` 不要自行 `git worktree remove`、`git worktree prune`、`git worktree add -f`、`git reset` 或删除目录，交用户决定。
- 未授权 commit 时，只有 `worktrees.base.kind === "awaiting-commit"` 或条目未 `scheduled` 才暂缓建树并交付待补建；`base.kind === "current-head"` 且 `scheduled === true` 的条目按计划命令执行（无需 `INIT_SHA`）。

## 8. 主脑当前会话布防（cwd = `<REPO>`）

1. 拉起常驻 worker：`node "<ATW_SCRIPTS>/mailbox-watch.mjs" ensure --mode report`
2. **按主脑实际信道分派**：`session-wait`（默认，需受跟踪后台任务且后台退出会自动开新回合）→ 执行第 3～6 条并挂当前会话的受跟踪 `wait`；主脑 `push` → `ensure --mode report` 后以 `doctor` 验 `push-armed`（`waitExpected:false`），收到 `[agentTeamWork 新报告推送]` 在主树运行 `pending --mode report`（不传 `--agent`）→ 存计划 → `ack` → 复审合入归档，失败补推在主树运行 `wake --mode report`（不带 `--agent`；强推参数见 `docs/protocol.md` §5）；显式 `manual-pending` 与**人工 `pending` 轮询模式**见第 7 条（不挂 `wait`）。
3. 查看现状：`node "<ATW_SCRIPTS>/mailbox-watch.mjs" pending` 与 `node "<ATW_SCRIPTS>/mailbox-watch.mjs" status`
   - `pending` 无批次时输出 `{"status":"empty"}`；有批次时输出含 `id` 与 `sequence` 的通知对象。
   - 若有 pending：先读取整批通知并保存为计划/TODO，再 `node "<ATW_SCRIPTS>/mailbox-watch.mjs" ack --notification "<id>"`。
4. 若刚执行了 ack，用 ack 返回 JSON 的 **`nextAfterSequence`** 作为 `--after-sequence`；若 `pending` 原本为 `empty` 无批次要 ack，则用 `status.sequence`（**均不是 sequence + 1，也不要取 ack 后新出现的最大 sequence**）。把下面命令作为**当前会话的受跟踪后台任务**启动（任务列表中可见、正在运行）：
   `node "<ATW_SCRIPTS>/mailbox-watch.mjs" wait --mode report --after-sequence <SEQ>`
   - 不能用 `nohup`/游离进程代替；不能替执行者会话挂 `wait`；主脑不传 `--agent`。
5. 再跑 `status` 确认 `running: true` 且 `waitPresences` 存在 `mode === "report"`、`agent === "<主脑花名>"`、`alive: true`；随后跑 doctor 确认 report 身份按模式闭合（session-wait 为 `armed`，push 为 `push-armed` 且 `waitExpected:false`，显式 `manual-pending` 为 `manual-armed`）。
6. 后续循环以 `AGENTS.md` 为准：被 `wait` 唤醒后先 `ensure`，接住整批并保存计划、`ack`，再以 **ack 返回的 `nextAfterSequence`** 重挂受跟踪 `wait`；每轮回复结束前确认 `wait` 仍在运行。
7. **人工 `pending` 轮询模式**（写盘前用户明确接受、宿主无受跟踪后台任务能力，或名册显式声明 `manual-pending`）：`ensure` 后**不挂 `wait`**；主脑在当前会话每轮手动执行 `pending` → 接住整批并保存计划/TODO → `ack --notification "<id>"`（返回含 `nextAfterSequence`）→ 处理（`{"status":"empty"}` 表示无批次）；执行者在自己的会话同样每轮 `pending` → 保存计划 → `ack` → 处理（上岗指令见第 9 节）。doctor 呈 `worker-only` 属预期（显式 `manual-pending` 则 `manual-armed`），交付只能写「已配置、人工 pending 轮询」，不写自动布防或「团队已就绪」。

## 9. 拉起执行者（只处理未布防者；三层退阶）

先运行 `node "<ATW_SCRIPTS>/doctor.mjs" --dir "<REPO>" --json`，按 `watchers.identities` 对本机每个执行者分流（各模式以 `doctor` 该成员 `armed` 为闭环判据）：
- `armed: true`（`session-wait` 为 `workerRunning && waitObserved`；push 为 `push-armed` 且 `waitExpected:false`；显式 `manual-pending` 为 `manual-armed`）：**已布防**，跳过，不重开窗口、不重发操作卡。
- `worker-only`（worker 在跑但无 alive wait）/ `wait-only`（已有 alive wait 但 worker 未运行）：**自动模式**下优先在**已有会话/窗口**诊断并补挂受跟踪 `wait` 或补 `ensure`、不要重复开新窗口，两者均属**未完全布防**（`waitObserved` 只证明本机存在 alive `wait` 进程，不夸大为绑定具体窗口）；无法定位该窗口时给标准恢复卡并提示先在已有会话补 `ensure`。人工与 push 模式不挂 `wait`（见下段）。
- `wake-blocked` / `push-failed`（push 专属）：`wake-blocked` 修 `binaryPath`/核对 `threadId` 并在桌面打开该会话；`push-failed` 执行者用 `mailbox-watch.mjs wake --agent <花名>` 补推、主脑在主树执行 `mailbox-watch.mjs wake --mode report`（不带 `--agent`）补推（判成功只认 `status==='pushed'`；`nothing_pending`/`already_pushed`/`in_progress`/`throttled`/`skipped` 均为 exit 0、`failed` 为 exit 1；`already_pushed` 视为已有在队推送，`in_progress`/`throttled` 按 `retryAfterMs` 重查最多 5 次，`lock_corrupt`/`lock_error` 直接转恢复卡）。强推开关（仅 `wake` 子命令支持，语法见 `docs/protocol.md` §5）只越过 `already_pushed` 窗口，不越过 `minIntervalMs`、预检、`stop` 与新鲜 `in_progress`；补推在主仓 cwd（执行者）或主树 cwd（主脑）执行。
- `stopped` / `blocked`：按 `issues` 诊断并恢复（如 `ensure`、处理阻塞项）；需要用户操作时给恢复卡。

**外部推送唤醒模式（以 Codex 桌面版为例）**：先看该成员 rollout 的 `turn_trigger` 是否为 `queue`（而非 agent 自述）判断是否适用。配置示例（在 `teamwork.config.json` 该成员对象内加 `wake`）：
```json
{ "kind": "codex-queue", "threadId": "01a2cb88-d06a-7960-8b8c-864dbeaf6afd", "binaryPath": "" }
```
`threadId` 为通用 UUID（含 v7）且全仓唯一，`binaryPath` 建议留空自动解析；`session-wait`/`manual-pending` 只允许 `kind`（非 push 带专属键等非法字段会让整份配置报错），`subagent` 禁配 `wake`、`codex-queue`/`command-argv` 允许本机 `executor` 与主脑 `coordinator`。切模式执行者先 `stop --agent <花名>`、首选 `bind-wake`（自动校验/互锁/同步 `AGENTS.md`，涉及 push 且 worker 在跑时须加 `--restart`），或手工按 **改 `teamwork.config.json` → 重跑 `init` → commit `teamwork.config.json` 与 `AGENTS.md` → `ensure`** 执行——**手工直接编辑名册**改 `wake` 而不重跑 `init` 会继续按旧文案催挂 `wait`。**主脑不用 `bind-wake`**，主脑换层按 `docs/protocol.md` §5 主脑换层 SOP（`stop --mode report` 不带 `--agent` → 改 `wake` → `<ATW_SCRIPTS>/init.mjs` 以 `--plan --answers "<ANSWERS>"` 确认无 blockers 后 `--yes --answers "<ANSWERS>" --dir "<REPO>"` 重跑（`<ANSWERS>` 含 `coordinator` 与本机段真实 `host`）→ 路径限定 commit `teamwork.config.json` 与 `AGENTS.md` → `ensure --mode report` + `doctor` 验收）。
布防验收 = worker `ensure` + `doctor` 该成员 `push-armed`（`armed:true`、`waitExpected:false`）+ 受控 smoke 验证 `turn_trigger=='queue'`，不要求会话 `wait`；push 会话内 `wait` 会被代码护栏拒绝并返回 `WATCH_WAIT_NOT_EXPECTED`。推送只发最小短指针（唤醒头 + 完整 `notificationId` 与 `sequence` + 一行可执行 `pending` 命令），固定同一 `threadId` 滚动多轮自然积累上下文；成员先运行 `pending`（或 `pending --brief`）取完整批次 `id` 与任务书 `file` → 读任务书全文 → 保存计划 → 按完整 `id` 执行 `ack --notification` → 施工 → 原子报告到主仓 `report/` → **结束回合不挂 `wait`**。休眠/断网时 queued ≠ consumed，恢复后队列自消费；下线流程：`stop --agent codex` → 核对 `activeChains` 与最后链归档合入 → 名册保留不派单（worker 已停不再推）。
**执行者选层探测与显式绑推（v0.7.1，`codex-queue`/`command-argv` 等 push 驱动；v0.8.0 仍仅本机 executor）**：升级执行者 push 前主脑先跑 `node "<ATW_SCRIPTS>/mailbox-watch.mjs" probe-wake`（严格只读、不发试推、不改名册，看本机可用 push 驱动/建议与 `switchPreview` blockers；只列本机执行者、不含主脑）；push 端点必须由成员在**自己会话**自报 `threadId`（Codex 成员核对主会话 UUID，绝不按最新 rollout/文件猜）。
主脑再执行 `node "<ATW_SCRIPTS>/mailbox-watch.mjs" bind-wake --agent <成员> --kind codex-queue --thread-id <THREAD_ID>`（`command-argv` 另传 `--binary-path <绝对可执行文件>` 与 `--argv-template '<JSON数组>'`；worker 在跑时必须加 `--restart`，先停后写再启）写名册并同步 `AGENTS.md` 核心/治理段、重启 worker；`bind-wake` 不要与并发 `init`/手工保存名册同时执行，失败按 `watch_error=` 码处理并重试，push 失败不自动降级挂 `wait`。**主脑换层不用 `bind-wake`/`probe-wake`**，按 `docs/protocol.md` §5 主脑换层 SOP 执行。

人工 `pending` 轮询模式下不要求 `wait`：doctor 的 `worker-only` 属预期（显式声明 `manual-pending` 才报 `manual-armed`；未声明 `wake` 的旧「人工 pending 散文约定」仍为 `worker-only` 兼容），确认 worker 运行后按第 3 档操作卡或已有会话开始手动轮询即可（不挂 `wait`）。

其余未布防且无 alive wait 的执行者按以下三层退阶处理：

1. **命令行开独立终端（CLI 型首选）**：先确认 CLI 可用（`command -v`/`where` 与 `--help`，不臆造参数），为每个未布防执行者开独立终端窗口，工作目录 = `<WT_DIR>`，窗口标题带花名（如 `agentTeamWork-<花名>`）。
   - CLI 支持启动携带 prompt 时直接传入第 3 条上岗指令；否则若具备桌面能力且已获授权，按第 2 档找到该窗口输入。
   - 都不可用时做「半代拉起」：输出窗口对照清单（花名 ↔ 窗口标题 ↔ `<WT_DIR>`）加每个执行者的独立 `text` 代码块上岗指令，让用户粘贴回车。
2. **桌面 GUI 自动化（需用户单独明确授权）**：桌面控制能力按「**能看屏 + 能模拟键鼠**」的意图识别，不绑定 `computer use`、`SkyDrive`、Kimi CU 等具体名称；若属于需加载的 skill/工具，先加载并做只读探活（如截一张当前屏幕），无能力、探活失败或未授权即退第 3 档。
   - 定位并激活用户指定的目标应用（找不到就停下问用户，不找相似软件顶替）；打开/新建项目或会话，路径精确为 `<WT_DIR>`（不是主仓、不是上一级目录）；逐字核对后输入并发送上岗指令。
   - **每一步点击/输入/回车前先确认焦点窗口是刚操作的目标执行者会话**，发现焦点跑到别的窗口立即停止（防串窗），绝不盲打回车。
   - 仅可代确认针对 `<WT_DIR>` 的「信任此文件夹」常规弹窗；删除、付费/订阅、安装全局依赖、修改系统设置、`git push` 等高权限或不可逆操作一律不代点。
   - 单个执行者最多约 **2 分钟**或连续 **3 次动作仍无进展**即止损降级第 3 档；已输入但不确定是否发送时如实提醒用户检查输入框。
3. **标准自助操作卡（无能力/探活失败/自动化失败/未授权时的正式退阶）**：只对未布防执行者输出，**一执行者一卡**，包含：
   - 真实 `<WT_DIR>` 与按其载体写的「打开项目 / 新建会话」方法（CLI：打开终端并执行已展开真实路径的 `cd "<WT_DIR>" && <cli>`；桌面应用：打开文件夹选中 `<WT_DIR>` 或新建会话后把工作目录设为 `<WT_DIR>`；卡内醒目提示不是主仓或上级目录）；
   - **独立 ```text 代码块**的上岗指令（便于一键复制；路径、花名、工作目录等主脑已知值全部展开为真实值）；
   - 通知 `id` 与 `--after-sequence` 序号属于运行时值：上岗指令用自然语言要求执行者从 `pending`/`status` 实际输出读取后代入，不把占位符留给最终用户手工替换；
   - 告知用户发送后回一句「好了」即可，主脑会逐个机检验收。
   - 上岗指令统一使用仓内绝对脚本路径，内容必须包含：
     - 读 `<REPO>/AGENTS.md` 协作段；
     - 在 `<WT_DIR>` 运行 `node "<ATW_SCRIPTS>/identity.mjs" whoami` 确认执行者身份（未识别则运行 `node "<ATW_SCRIPTS>/identity.mjs" init --agent` 并传入本人花名）；
     - 运行 `node "<ATW_SCRIPTS>/mailbox-watch.mjs" ensure`；`pending` 查看并接住整批、`ack --notification` 传入实际输出中的 `id`（不因 `status.pending` 未刷新而重试）；
     - 自动模式下用刚 ack 返回的 `nextAfterSequence`（无批次可 ack 且已处理到最新时才用 `status.sequence`，均不 +1）把 `node "<ATW_SCRIPTS>/mailbox-watch.mjs" wait --after-sequence` 挂为**该会话自己的受跟踪后台任务**；人工 `pending` 轮询模式不挂 `wait`，每轮手动 `pending` → 保存计划 → `ack` → 处理；push 模式（`codex-queue`/`command-argv`）也不挂 `wait`，收到推送先跑 `pending`（或 `pending --brief`）取完整 id 与任务书 → 读任务书全文 → 保存计划 → `ack` → 施工 → 原子报告到主仓 `report/` → 结束回合；
     - 之后按 `AGENTS.md` 循环执行。

## 10. 验收：doctor 只读体检

- 在主仓或任意位置运行：
  `node "<ATW_SCRIPTS>/doctor.mjs" --dir "<REPO>" --json`
  退出码 `0` = ok、`1` = warnings、`2` = errors；`summary.ok` 仅在 `status: "ok"`（退出码 0）时为 `true`，有行动 warnings 时为 `false`（纯归档审计在 `auditNotes` 仅作 `severity:"info"`，看 `summary.auditNotesCount`，不影响默认退出码；加 `--audit` 才升级为 warning）；检查 `summary`、`actionIssues`（`issues` 含 info 审计项）与 `watchers.identities`。`RUNTIME_LEGACY_COPY_RESIDUE` 只列旧副本残留，不自动删除，人工核对清理。
- **布防验收口径（按模式）**：`session-wait`（自动模式默认）所有本机 `coordinator` 与 `executor` 需 `workerRunning && waitObserved`（`armed: true`）；push 需 `push-armed`（`armed:true`、`waitExpected:false`，worker 运行 + 通道就绪 + 最近推送无失败；**`push-armed` 仅表示通道就绪**，Codex 主脑自动收报告还需桌面打开、线程已加载、队列无积压），不要求 `wait`；显式声明 `manual-pending` 的主脑/执行者需 `manual-armed`（worker 运行）。`worker-only`（worker 运行但没有本机 alive wait）与 `wait-only`（有 alive wait 但 worker 未运行）都是**未完全布防**；`wake-blocked`/`push-failed`/`stopped`/`blocked` 未布防。`waitObserved` 只证明本机存在该身份的 alive `wait` 进程，**不夸大为绑定到某个具体窗口/会话**。
- **分层 `doctor` 新状态/告警与恢复**：`WATCH_UNEXPECTED_WAIT`（push/manual 残留会话 `wait`，使 `summary.ok:false`）应引导成员结束残留 `wait` 并复核 `waitObserved=false`；`WAKE_LOCK_STALE_OR_CORRUPT`（push 短锁卡死/不可解析）先稍后重跑 doctor 排除休眠瞬时窗口，仍报则确认无在跑推送临界区后人工核处锁文件再重跑；`WAKE_LOCK_UNSUPPORTED`（`stateDir` 所在卷不支持硬链接）先重跑一次，告警消失说明瞬时 `EPERM` 已自愈，仍报则建议把 `stateDir` 迁到支持硬链接的本地卷（NTFS/ext4/APFS）后重跑；`WAKE_UNCONSUMED`/`WAKE_PENDING_UNACKED` 为 info（不影响 `summary.ok`/退出码），分别可补推（执行者 `wake --agent <花名>`、主脑在主树 `wake --mode report` 不带 `--agent`）、提醒人工成员 `pending → ack`；`wake-blocked` 修配置/核对 `threadId`，`push-failed` 按第 9 节补推，配置/身份/锁/状态损坏即停恢复并保留现场上报。
- **人工 `pending` 轮询模式**（写盘前用户明确接受、宿主无受跟踪后台任务能力）：不要求 `armed`/`wait`，未声明 `wake` 的旧约定 doctor 呈 `worker-only` 属预期（显式声明 `manual-pending` 才报 `manual-armed`）；核查 `workerRunning` 与行动 `issues`/`actionIssues` 后只交付「已配置、人工 pending 轮询」（纯归档审计在 `auditNotes` 仅作 info 不影响 `summary.ok`/`exitCode`，需连归档审计一起收紧时加 `--audit`）。主脑在 `<REPO>`、执行者在 `<WT_DIR>` 各自会话手动执行 `pending` → 读整批并保存计划 → `ack` → 处理（同 `AGENTS.md` 循环，无 `wait`）。
- 远程执行者与 `subagent` 出现在 `watchers.notRequired`，**不要求本机 `wait`**。
- 用户正在按操作卡操作期间**不要原地阻塞空等**：正常交付总结并请用户发完后回「好了」（自动模式下结束本轮前确认主脑自己的 `wait` 仍在运行；人工模式按 `pending` 轮询）。用户回来后再跑一次 `doctor --json` / `mailbox-watch status` 复查；仍未上线时指出具体花名与常见原因（信任/权限弹窗未允许、指令未发送、`wait --after-sequence` 序号误填成 +1 导致启动失败）。

## 11. 驾驶舱

用户选择打开时，在 `<REPO>` 内运行 `node "<ATW_SCRIPTS>/cockpit.mjs" --launch`（幂等启动或 attach；只读、零持久化，不写配置；页面关闭且无订阅者后按空闲策略自退）。以后在仓内目录用同一命令，或 `cockpit.cmd` / `cockpit.sh`（自动切到脚本所在目录）启动。

## 12. 交付总结（简洁、据实）

最终总结必须包含：

- **团队各状态**：主脑 `<花名>`（worker 是否运行；自动模式写 doctor 是否 armed 与当前会话 `wait` 序号，人工模式写人工 `pending` 轮询）；每个执行者 `<花名>` → `<WT_DIR>`，状态写「doctor 确认 armed」/「push 已 `push-armed`（`waitExpected:false`，无会话 `wait`）」/「worker-only 或 wait-only 未完全布防」/「已发操作卡待你发送」/「已配置、人工 pending 轮询」/「工作树未创建（待授权 commit 后补建）」。
- **路线治理**：实际生效的 `designDir` 与 `file`；未启用则写未启用；本次新建空骨架（`roadmapScaffold.fileCreated` 且 0 事项）需说明是空模板。
- **transport**：实际 `mode`（`fetch` / 关闭 / 沿用自定义）。
- **驾驶舱**：已打开或未打开，以及后续启动方式。
- **来源与 Git**：来源 URL/本地路径、`sourceFramework.commit`（或实际 git SHA）与 `version`；本地 commit `<INIT_SHA>`（**未 push**）或「未 commit（`current-head` 直接建树、沿用当前 HEAD）/ 待补建」；用户原有未提交与已暂存改动保持原样、未被裹挟。
- **临时目录与下一步**：仅本次在 `os.tmpdir()` 新建的临时 clone 目录可安全删除；用户提供的本地框架目录必须保留；已接入后的日常会话只需按 `AGENTS.md` 布防，不重跑 init 或本手册。只有全部需布防的本机执行者按各自模式闭环（session-wait 为 `armed`、push 为 `push-armed`、显式 manual 为 `manual-armed`）才写「团队已就绪」；人工模式只能写「已配置、人工 pending 轮询」，不写自动布防或团队已就绪；有未完全布防或待补建则据实给出下一步（用户发卡后回「好了」复查，或回复「提交并补建执行树」）。

## 13. 异常与恢复原则

- 任何一步异常先停下，重跑只读 `inspect` / `plan` 或 `doctor --json` 看当前状态，依据当前状态从对应小节续跑；**不重跑整份手册**。
- 不 `git reset`、不 `git push`、不 `git worktree prune`、不强删或覆盖工作树与用户文件；需要破坏性处理时交用户决定。
- 计划受阻（`blocked`/`pending`/`awaiting-commit`）时只报告真实状态与所需用户动作，不绕过预检、不手写配置替代 answers。
