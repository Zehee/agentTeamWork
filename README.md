<div align="center">

<img src="assets/hero.svg" alt="agentTeamWork —— 让多个 AI Agent 像一支真正的工程团队，在同一仓库上协作而不互相踩踏" width="100%">

<br>

[![License](https://img.shields.io/badge/license-MIT-6366F1.svg?style=flat)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-22D3EE.svg?style=flat&logo=nodedotjs&logoColor=white)](#mechanisms)
[![Dependencies](https://img.shields.io/badge/dependencies-0-FBBF24.svg?style=flat)](#features)
[![Tests](https://img.shields.io/badge/tests-528%20passed-22C55E.svg?style=flat)](#verification)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-8E9BD0.svg?style=flat)](#)
[![Tag](https://img.shields.io/github/v/tag/Zehee/agentTeamWork?label=tag&color=6366F1&style=flat)](https://github.com/Zehee/agentTeamWork/tags)

<br>

[**快速开始**](#quick-start) · [**当前版本**](#whats-new) · [**为什么需要它**](#why) · [**特性一览**](#features) · [**工作原理**](#how-it-works) · [**驾驶舱**](#cockpit) · [**核心机制**](#mechanisms) · [**联邦多机**](#federation) · [**路线治理**](#roadmap) · [**验证**](#verification)

<br>

<sub>Multi-agent collaboration on a single Git repository — file mailboxes, coordinator/executor roles, fixed worktrees, gate mutex, chain status derivation.</sub>

</div>

---

> **🤖 被用户指派为主脑（coordinator）的 AI 看这里**
>
> 完整阅读并严格执行 [`docs/agent-onboarding.md`](docs/agent-onboarding.md)。

<a id="quick-start"></a>

## 🚀 快速开始

在**你的目标业务项目**的主脑对话框里，复制并发送：

```text
引入这个协作框架 https://github.com/Zehee/agentTeamWork，你是主脑，按它的文档完成初始化配置。
```

---

<a id="why"></a>

## 🧭 为什么需要它

> 多个 Agent 同时改一个仓库，缺的不是一个调度器，而是一套**故障时敢显式失败**的纪律。

agentTeamWork 把多 Agent 协作压缩成一句话：**任务书是文件，报告是文件，状态是文件的函数。**
没有数据库、没有消息队列、没有常驻服务——Git 既是传输层，也是唯一事实源。

| 你会撞上的问题 | 框架给出的答案 |
|---|---|
| 谁有资格派单与合入？ | 每机恰好一个主脑，且绑定物理机器；身份不明即拒绝 |
| 任务与报告怎么传递？ | 按机器域分目录的文件信箱；Git 就是传输层 |
| 身份怎么识别？ | 花名名册（唯一事实源）+ 本机身份文件；核验只信 `os.hostname()`，环境变量不可伪造 |
| 基线怎么统一？ | 换基工具 + 安全阻塞：活跃任务、脏树、未合入、缺失或同名树一律拒绝 |
| 重负载怎么互斥？ | 门禁锁：token + 活性通道握手，不依赖进程启动时刻，跨平台语义统一 |
| 进度怎么查询？ | 信箱即状态，只读推导，不写第二份状态 |
| 多台机器怎么结对？ | 里程碑委派单 + Git PR；机内闭环，断网不阻塞 |
| 路线怎么治理？ | 可选三层模型 + 任务坐标 + 归档撤出（见[路线治理](#roadmap)） |

**适合你，如果：** 你有多个 Agent 会话、多台机器要并行改同一个仓库；你要每一次派单、每一份报告、每一条命令证据都留在 Git 里可审计；你不接受「Agent 说它做完了」这种自述。

> 从一个真实电商中台项目的多 Agent 协作实践中提炼而来。全部机制经 **528 项端到端测试**实测：临时仓真跑（不是 mock）+ 故障注入——破坏身份、删锁文件、伪造轮次、同名工作树，预期全部被显式拒绝。

<a id="whats-new"></a>

## 🆕 当前版本：v0.8.0

- **v0.8.0 · 主脑 report push 与初始化提前选信道**：`coordinator` 在名册显式声明 push 驱动（`codex-queue`/`command-argv`）时，报告投递后自动推送 3 行短指针唤醒主脑（主树 `pending --mode report`，不带 `--agent`；纯归档等非动作新批次免 ack 不推）；`init --answers` 支持顶层 `wake` 映射，Runbook 写盘前一次定好主脑与成员信道并写入名册（分层 AGENTS 与布防提示同步主脑 push 规则）；新增主树手动补推 `wake --mode report` 与 `codex-queue --resume` 假成功的 `WAKE_RESUME_FAILED` 识别；`bind-wake`/`probe-wake` 仍仅面向本机执行者（主脑换层按协议 §5 主脑换层 SOP）。
- **v0.7.1 · 泛化推送后端与主脑选层**：push 从 Codex 专属扩展为内置驱动白名单——保留 `codex-queue`，新增 `command-argv`（显式绝对 `binaryPath` + 受控 `argvTemplate`，始终 `shell:false`）接入其它支持 CLI 投递的智能体；新增严格只读探测 `probe-wake` 与显式绑定/换层 `bind-wake [--restart]`（成员自报端点、互锁校验、自动同步 AGENTS 受管段）。
- **v0.7.0 · 长程抗信息堆积**：push 指针精简为批次 id/序号 + 一行 `pending` 命令；新增 `pending --brief` 三问视图与 `fresh` 变化标记、`ensure.nextAction`、`status.lastAck`；`chain-status` / `doctor` 默认紧凑行动文本（`--json` 全量不变）；新增运行态安全清理 `gc` 与热路径减负。
- **v0.6.0 · 唤醒通道分层**：名册 `wake.kind` 支持 `session-wait`（默认，`worker` + 会话 `wait`）、`codex-queue`、`manual-pending`（v0.7.1 增 `command-argv`）；push / manual 成员不挂 `wait`，推送失败不自动降级挂 `wait`。

完整变更记录见 [`CHANGELOG.md`](CHANGELOG.md)。注意：`command-argv` 端点只做格式预检（`targetVerified:false`），首次绑定后建议用一次真实派单验证投递；已接入的下游项目升级框架版本需重跑一次 `init` 同步仓内框架副本（含 `scripts/lib/wake-drivers.mjs`），否则会收到 `doctor` 的 `RUNTIME_FILES_MISSING` 提示。

<a id="features"></a>

## ✨ 特性一览

<table>
<tr>
<td>🧠 <b>主脑收敛</b><br>主树写入、派单、合入、推送、删树收敛于唯一主脑，且绑定物理机器；身份不明、锁损坏、轮次冲突一律显式红。</td>
<td>📮 <b>版本化文件信箱</b><br>任务/报告就是信箱里的 Markdown 文件，Git 就是传输层；R 返工轮、v 内容修订、cancel 撤回；同链 notice 传递非合同协调信息，终态自动失效。</td>
</tr>
<tr>
<td>👁️ <b>快照差分 watcher</b><br>不维护永久 seen；一次返回新增、追加、更新、取消、归档与当前任务总表，批次 ack + at-least-once 重投，事件退出自动继任。</td>
<td>🌳 <b>固定工作树换基</b><br>执行树一人一棵、不按任务重建；换基前强制安全检查：活跃任务、脏树、未合入、缺失或与主树同名的树一律阻塞。</td>
</tr>
<tr>
<td>🔒 <b>门禁互斥锁</b><br>同机跨树一把锁；token + 活性通道握手，不依赖任何 OS 进程启动时刻，Windows / Linux / macOS 语义统一（含 macOS 嵌套重入）。</td>
<td>📊 <b>信箱即状态</b><br><code>chain-status</code> 从信箱文件只读推导任务链，异常显式红；不写状态文件、不建第二事实源。</td>
</tr>
<tr>
<td>🌍 <b>联邦多机结对</b><br>每机一个小队：1 个人类开发者 + 1 个本机主脑 + N 个执行者；机内信箱闭环，机间委派单 + Git PR，任何机器可看全局进度。</td>
<td>🗺️ <b>路线治理（可选）</b><br>三层路线模型（大事项/里程碑/事项）+ 任务坐标三行 + 双轴事项态 + open_questions 闸；机检可直接挂上门禁。</td>
</tr>
<tr>
<td>🔔 <b>分层唤醒与选层</b><br>四种 <code>wake.kind</code>：<code>session-wait</code>（worker + <code>wait</code>）、<code>codex-queue</code> / <code>command-argv</code> 推送唤醒（执行者 task 与主脑 report 均可配，<code>subagent</code> 禁配；主脑报告推送后主树 <code>pending --mode report</code> 复审合入）、<code>manual-pending</code> 手动轮询；<code>probe-wake</code> 只读建议，<code>bind-wake</code> 仅本机执行者显式换层（主脑换层按协议 §5 SOP）。</td>
<td>🪶 <b>长程抗信息堆积</b><br>最小推送指针 + <code>pending --brief</code> 三问视图 + <code>fresh</code> 变化标记；<code>chain-status</code> / <code>doctor</code> 默认紧凑行动视图，<code>gc</code> 安全清理运行态残留。</td>
</tr>
<tr>
<td>⚙️ <b>零依赖开箱即用</b><br>仅 Node ≥ 18 内置模块 + git；<code>init</code> 一条命令接入目标仓库，运行所需框架副本随仓分发、仓内自洽。</td>
<td>🧪 <b>测试即契约</b><br>528 项端到端测试：临时仓真跑（不是 mock）+ 故障注入——破坏身份、删锁文件、伪造轮次，预期全部显式拒绝。</td>
</tr>
</table>

<a id="how-it-works"></a>

## ⚙️ 工作原理

<img src="assets/architecture.svg" alt="协作闭环：主脑派单到文件信箱，watcher 唤醒执行者，执行者交报告与证据，主脑复审合入；三条护栏为门禁互斥锁、安全换基与状态推导" width="100%">

一次任务的完整闭环：

1. **主脑拆解** —— 把大任务写成任务书（含验收标准与路线坐标），投入本机信箱 `task/`。
2. **watcher 综合投递** —— 快照差分识别新增、追加、更新、取消与协调通知并落盘投递：`session-wait` 模式由受跟踪 `wait` 在新通知落盘时输出并退出；`codex-queue` / `command-argv` push 模式由常驻 worker 在投递确认后向固定会话推送最小唤醒指针（成员侧不挂 `wait`）。
3. **执行者接收调度** —— `ensure` 拉起常驻 worker，以 `doctor` 对应模式的 `armed:true` 闭环（`session-wait` 还需会话 `wait`，push / `manual-pending` 为 `push-armed` / `manual-armed`）；被 `wait` 唤醒、收到推送指针或主动轮询后，统一用 `pending`（或 `pending --brief`）读取当前未 ack 批次并 `ack`，再按返回的 `nextAfterSequence` 继续（`session-wait` 据此重新 `wait`）；旧 id 幂等返回已确认或已被取代，不会误 ack 新通知。
4. **执行者实施** —— 在自己的固定工作树上干活，交回报告 + **真实命令证据**（不以自述代替证据）。
5. **主脑复审合入** —— 看实际差异复审；通过则在 gate-lock 互斥保护下换基、合入、推送。
6. **进度随时可查** —— `chain-status` 从信箱文件推导全局任务链；异常显式红。

<details>
<summary><b>主脑如何不漏接消息？</b>（内置轻量收信，可选）</summary>

启用 `transport.mode='fetch'` 后，watcher 内置轻量收信：`git fetch` 只进对象库，比对 `HEAD..@{upstream}`——
**无变化零动作不碰工作区**，有更新才 `merge --ff-only`（不可快进则报告 diverged，不勉强），
快进后按 `transport.watchPaths`（默认 `delegations/` 与 `agentTeamWork/`）报告关注路径变更。

仅各机主脑按 `transport.pullIntervalMs`（默认 5 分钟，与扫描节奏解耦）执行；
失败降级为警告继续用本地快照扫描，不杀 watcher；`mode='custom'` 可换自定义 `pullCommand`。

</details>

<a id="cockpit"></a>

## 🖥️ 驾驶舱（只读观测面）

<figure>
  <img src="assets/cockpit-runtime.webp" alt="驾驶舱运行状态：左侧路线图时间轴，中间拓扑与投递动画，右侧工作树任务时间线，底部为数据源健康度、门禁锁与 watcher 状态条" width="100%">
  <figcaption>运行状态页：左＝路线图时间轴（里程碑与事项），中＝拓扑与投递动画（派单环 / 报告环 / notice / 在办），右＝工作树任务时间线；底部状态条含数据源健康度、门禁锁与 watcher（含「换代中 / 换代超时未落锁 / 上次换代失败」）。</figcaption>
</figure>

- **只读、零持久化**：对框架与仓库只读——不写信箱与状态目录、不取 gate-lock、不触发 fetch/pull、不 spawn watcher、不调 `ensure` / `wait` / `stop` / `ack`；除进程退出即删的实例记录与可选 `--log` 外不落盘。
- **三大页签**：**运行状态**（上图）、**控制台**（控制面，**尚未实现**）、**项目介绍**（渲染项目根 `README`）。
- **启动**：`node scripts/cockpit.mjs --launch`（或仓库根的 `cockpit.cmd` / `cockpit.sh`）——启动或 attach 并打开页面，幂等唯一（`--replace` 换新）；页面关闭且无订阅者后服务按 `--idle-exit` 自行退出（`--no-idle-exit` 可关闭）。经 `init` 接入的目标项目仓内已自带驾驶舱：在仓内目录运行 `node scripts/agentTeamWork/scripts/cockpit.mjs --launch` 即可；`cockpit.cmd` 与 `cockpit.sh` 会自动切到自身所在目录，从任意目录调用（或 `bash .../cockpit.sh`）也能定位主仓。
- **数据来源**：全部走现有只读 CLI 的子进程采集（`config` / `chain` / `roadmap` / `worktree` / `gateLock` / `files` / 各身份 `mailbox-watch status`）；事件检测用 `(key, area, contentHash)`，红项仅来自机检结论并带 2 帧滞回。
- 设计契约见 [`docs/cockpit-design.md`](docs/cockpit-design.md)；换代交接的状态机见 [`docs/watch-handover-design.md`](docs/watch-handover-design.md)。

<a id="mechanisms"></a>

## 🧩 核心机制

| 机制 | 脚本 | 一句话 |
|---|---|---|
| 花名名册 | `lib/teamwork-config.mjs` | agent id 即花名，名册是唯一身份事实源 |
| 主脑机器绑定 | 所有主脑入口 | 主脑只能是负责人机器上的那个 agent，强制核验 |
| 本机身份 | `identity.mjs` | 跨机器布局用身份文件声明「这棵树是谁」 |
| 版本化信箱 | `mailbox-watch.mjs` + `lib/task-protocol.mjs` | R/v/cancel + 非合同 notice；快照差分 + 综合列表 + 幂等 ack（返回 `nextAfterSequence`，`status`/`pending` 即时隐藏已落盘 ack 批次）+ 自动继任；`pending --brief` 紧凑三问视图、`ensure.nextAction`、`status.lastAck`；`task_appended` 显式 `schedulable` 与归档 `actionHint`；换代交接走显式状态机 |
| 分层唤醒 | `lib/wake.mjs` + `lib/wake-drivers.mjs` + `mailbox-watch.mjs` | `wake.kind` 四种模式；push 内置白名单驱动、`shell:false`、先 confirm 落盘后推送、账本去重/限流/短锁与 `config_changed` 拒推；主脑 `report` 域显式配 push 后自动推 3 行报告指针（无 `--agent`），纯归档等非动作新批次免 ack 不推；`probe-wake` 只读探测、`bind-wake` 加锁换层并同步 AGENTS（均仅本机执行者）；补推执行者 `wake --agent`、主脑主树 `wake --mode report` |
| 换基 | `worktree-sync.mjs` | 只接受 SHA；活跃任务/脏树/未合入/缺失或同名树一律阻塞；与链推导共用 `chain.blocking` 单一事实源 |
| 门禁互斥 | `gate-lock.mjs` | 同机跨树一把锁；活性通道 + token 握手；`--wait` 等待预算与 `--max-hold-seconds` 自我超时杀整棵进程树；`script_sha` 与 `gate.history.jsonl` 旁路审计 |
| 状态推导 | `chain-status.mjs` | 信箱即状态；`blocking` 显式导出活跃异常、同基名多执行者活跃收件人判阻断；默认紧凑文本折叠纯归档链（`--active` / `--compact-warnings` / `--json` 查全量明细），纯归档历史仅作审计 |
| 撤回与归档 | `mailbox-task.mjs` | 主脑 `cancel` / `archive` 原子计划：默认 dry-run，`--apply` 落盘并复核/回滚，`--stage` 精确入暂存（不误用裸 `git add -u`） |
| 运行态治理 | `mailbox-watch.mjs gc` | 默认 dry-run 零写盘，`--apply` 清理已核实的超龄锁隔离残留；worker 持锁后自动 best-effort 清理死 pid presence 与受限 `.tmp`；配 `doctor` 的 `WATCH_LOCK_ISOLATE_ORPHAN` 提示 |
| 只读体检 | `doctor.mjs` | 只读巡检 config / 运行文件 / chain / worktree / roadmap / 本机 watcher：区分 configured / workerRunning / waitObserved / blocked 与各模式 `armed`；默认紧凑行动文本（`--json` 全量不变）；纯归档审计归入 `auditNotes`（info，不计默认 warnings 与退出码，`--audit` 可升级）；push `wake` 摘要带 `targetCheck`/`targetVerified`；`summary.ok` 仅 `status=ok` 为 true，退出码 0/1/2 |
| 路线治理（可选） | `roadmap` 配置 + `roadmap-status.mjs` / `check-roadmap.mjs` | 三层坐标、双轴事项态、open_questions 闸与坐标机检；只读不写回 |

### 初始化与配置如何工作

运行要求是 [Node.js](https://nodejs.org) ≥ 18 + [git](https://git-scm.com)，仅使用 Node 内置模块，无需 `npm install`。
`init.mjs` 把目标仓现状与 answers 转成确定性计划，主流程为 **inspect → plan → apply → doctor**：

| 阶段 | 读取与写入 | 核心产出 |
|---|---|---|
| `--inspect` | 只读目标仓，不写文件、不动 Git index | fresh/join/existing/flat 场景、名册、roadmap/transport、warnings/blockers |
| `--plan --answers` | 与执行共用计划器，只读预览 | 配置差异、文件动作、`commitPaths`、`commitCommands`、worktrees |
| `--yes --answers` | 重新预检后写入受管文件 | 配置、信箱、框架副本、AGENTS 段、.gitignore 与可选路线图骨架 |
| 提交与建树 | 由主脑按结构化 argv 执行 | 精确路径本地提交、固定执行树与树内身份 |
| `doctor --json` | 只读验收 | config/runtime/chain/worktree/roadmap/watcher 健康状态，退出码 0/1/2 |

初始化落地的内容分为四类：

1. `teamwork.config.json`：花名名册、机器域、信箱/状态目录、可选 transport 与 roadmap。
2. `scripts/agentTeamWork/`：运行所需框架副本，包含脚本、文档、模板与驾驶舱，不含开发测试与品牌资源。
3. 项目协作骨架：机器域信箱、`delegations/`、AGENTS.md 受管段和 `.gitignore` 身份文件与运行态目录条目。
4. 可选路线治理：启用时推荐仓内 `design/roadmap.md` 与 `design/milestones/`（answers 须显式写入路径）；已有文件和显式旧路径受迁移预检保护。

Git 边界由计划显式表达：`init` 只生成文件与计划，`commitPaths` 限定可提交文件，
`commitCommands` 和 `worktrees.items[].commands` 使用结构化 `{ cwd, argv }`，避免拼接 shell 和裹挟用户改动。
当前 HEAD 已包含计划产物时可直接建树；未授权提交且 HEAD 未包含计划产物时进入 `awaiting-commit`，
无初始提交则由 `INIT_NO_INITIAL_COMMIT` 阻塞。旧 CLI 参数仍兼容，
`--force` 采用非破坏合并：保留同名字段与未列出的 remote/subagent，本机固定 executor 按显式列表增删。

运行时的身份与布防也分层：执行树用 `.teamwork-identity.json` 声明「这棵树是谁」；`ensure` 维持常驻 worker，
当前会话的受跟踪 `wait` 负责唤醒，两者齐全才是自动布防闭环。`worker-only` 对默认 `session-wait` 表示未完全布防（对 push / `manual-pending` 属预期，按各自 `armed` 判定），
名册可选 `wake.kind` 分层唤醒通道：默认 `session-wait`（上述 worker + `wait`）；push 驱动（`codex-queue` 走 `codex queue` 队列推送、`command-argv` 走显式绝对 `binaryPath`+受控 `argvTemplate`；`executor`（task）与 `coordinator`（report）均可配，`subagent` 禁配）由常驻 worker 投递确认后推送唤醒固定会话、成员侧不挂 `wait`（主脑 report push 收推送后在主树 `pending --mode report` 复审合入；Codex 桌面版自动收报告还需桌面运行、线程已加载且队列无积压，未满足时选 `manual-pending` 过渡），`manual-pending`（执行者/主脑）手动 `pending` → `ack` 轮询不挂 `wait`（两者会话内挂 `wait` 会被 `WATCH_WAIT_NOT_EXPECTED` 拒绝），闭环以 `doctor` 的 `push-armed`/`manual-armed`（`armed:true`；`push-armed` 仅表示通道就绪）为准，推送失败可补推（执行者 `mailbox-watch.mjs wake --agent <花名>`、主脑主树 `mailbox-watch.mjs wake --mode report` 不带 `--agent`；配置与预检见 `docs/protocol.md` §5），
`doctor` 的 `summary.ok` 仅在无行动 warning/error 时为 true（纯归档审计在 `auditNotes` / `auditNotesCount` 中透明保留，默认不影响退出码；`--audit` 可升级为告警）。
默认 watcher 状态目录是 `<主仓>/<config.stateDir>/mailbox-watch`；执行者显式 `--agent` 优先于身份文件，主脑身份只能由主树/身份文件解析。

**本机执行者**的选层与显式换层走 `mailbox-watch.mjs probe-wake`（严格只读的选层探测：看本机可用 push 驱动、`advisory` 建议与 `switchPreview` 互锁 blockers，不发试推、不改名册，只列本机执行者不含主脑）
→ 成员在自己会话自报 `threadId`（不按最新文件猜）→ `mailbox-watch.mjs bind-wake --agent <花名> --kind <kind> [--thread-id <ID>] [--binary-path <绝对路径|auto>] [--argv-template '<JSON数组>'] [--extra-args '<JSON数组>'] [--restart]`
（只改本机名册槽位，自动做预检/互锁并按需同步 `AGENTS.md`；涉及 push 且 worker 在跑须加 `--restart`，先停后写再启）。**主脑 `report` 域换层不用 `bind-wake`**，按 `docs/protocol.md` §5 主脑换层 SOP（停旧 `wait` → `stop --mode report` → 改 `wake` → 用仓内 `init.mjs --plan --answers` / `--yes --answers`（含本机 `host`）重跑同步 AGENTS → 路径限定 commit → `ensure --mode report` + `doctor` 验收）。push 失败不自动降级挂 `wait`，worker 也不会自动升降层；
`status`/`pending` 默认 JSON 不变，`doctor --json` 的 push `wake` 摘要新增 `targetCheck`/`targetVerified`，以区分 `codex-queue` 文件系统精确预检与 `command-argv` 仅格式预检。

下游项目治理规则无需再 patch `init.mjs`：`teamwork.config.json`（或 `--answers`）支持 `governanceProfile: "default" | "review-strict"`
与 `extraGovernanceRules: [...]`。它们生成在核心精简段之外的**独立受管治理段**，不挤占核心段 4500B/50 行预算；`init --inspect` 与 `--plan`
输出 `agentsBlockBudget` 预检（含 `available` 标志，配置不可用时为 `false` 而非假绿），治理段超预算（`INIT_GOVERNANCE_BUDGET_EXCEEDED`）、非法字符或受管标记损坏（`INIT_AGENTS_MARKERS_CORRUPT`）在写盘前阻断，绝不静默截断，段外手写规则与原 EOL 空白完整保留。
完整规则定义见 `docs/protocol.md` §3「治理扩展与 review-strict profile」。

这些工具都返回机读状态。例如 `chain-status` 从文件信箱推导任务队列，watcher 输出通知和当前任务总表，
`ack` 只确认已接住批次：

```text
待实施  add-login（R0v0） → neko
待复审  fix-cache（R0v0） → neko
notification=nf-… sequence=1 agent=neko mode=task retry=false
new_task=1 total_task=1 updated_task=0 cancelled=0 active_count=1 actionable_tasks=task-add-login-boss@neko.md notices=0 expired_notices=0
action=new_task chain=add-login version=R0v0 schedulable=true
task_file=…/task/task-add-login-boss@neko.md taskname=add-login
next: ack=nf-… wait_after=7
{"status":"acknowledged","notificationId":"nf-…","nextAfterSequence":7}
```

长程运行后 `chain-status` 与 `doctor` 默认文本即紧凑行动视图（纯归档链与归档审计折叠计数，明细用 `--json` 查看全量且 `--json` 默认全量不变）；已确认投递用 `pending --brief`（或 `pending --brief --json`）只看未 ack 待办增量。

初始化 answers 字段、手工命令、提交/建树与初始化异常恢复见
[`docs/agent-onboarding.md`](docs/agent-onboarding.md)；日常协作与运行期异常处理见
[`docs/protocol.md`](docs/protocol.md)。

### 门禁锁命令参考

<details>
<summary><b>gate-lock 命令参考</b>（点击展开）</summary>

```bash
node scripts/gate-lock.mjs run -- <command...>  # 推荐：自动获取、执行并释放
node scripts/gate-lock.mjs run --wait 300 --max-hold-seconds 1800 -- <command...>  # 预算内等锁 + 自我超时杀整棵子进程树（--max-hold 请设在最外层根命令，POSIX 重入内层拒绝单独设此参数）
node scripts/gate-lock.mjs acquire <owner>      # 常驻持锁，打印含 token 的 JSON
node scripts/gate-lock.mjs release --token=<t>  # 通知 acquire 持有者自行释放
node scripts/gate-lock.mjs status               # 只读查看脱敏锁记录与 script_sha
node scripts/gate-lock.mjs history --limit 50   # 只读查看最近锁事件（acquire/release/timeout/reenter）
```

`acquire` 必须保持进程常驻且不接受同源重入；`release` 通过认证通道通知持锁进程，
由其删除锁文件并关闭通道，两者完成后才返回 `released:true`。锁文件已被外部删除时，
也可通过旧代通道完成收尾。`release` 不用于 `run` 持有的锁。库层开启远程释放时会自动
安装释放处理器，重复释放共享同一终态。

相对锁路径统一按主仓根解析；锁身份经父目录 realpath 与平台路径规范化，锁文件、通道
前缀和旧代扫描共用该身份。每代通道按规范锁身份 + PID + token 独立派生。仓外执行
`release/status/history` 必须显式设置 `TEAMWORK_GATE_LOCK_PATH`。`--max-hold-seconds` 是持有者对自己子进程的自我上限（非锁 TTL），
POSIX 按独立进程组（含 SIGHUP/SIGQUIT 转发）、Windows 按进程树终止，确认子进程退出后再释放本持有者锁；历史文件按锁名派生（默认 `gate.lock` 对应 `gate.history.jsonl`，256 KiB 滚动）只作旁路审计不参与仲裁。错误和 `status` 输出脱敏；
只有 `acquire` 在创建持有关系时输出一次释放所需 token。

生产数据回填/激活等长业务窗口应使用项目自身的数据写锁与窗口标志，不长占 `gate-lock`；
测试包装需同时等待数据写窗口结束，避免撞仓库根数据哈希金丝雀。

</details>

<a id="federation"></a>

## 🌍 联邦多机结对

名册 `teamwork.config.json` 的 `machines[]` 逐机登记（单机项目可用 flat `agents[]`）。

- **机内**：主脑 → 执行者走信箱派单，闭环与单机完全一致
- **信箱本机域**：`agentTeamWork/<机器id>/{task,report}/`——各机只写自己的子目录，
  watcher 只扫本机域；文件照常入仓同步，任何机器 `chain-status` 可看全局进度
- **机间**：大里程碑/模块委派走委派单 + Git PR（不走信箱），详见 `docs/protocol.md` §10
- **他机加入**：在另一台机器的本仓克隆上运行
  `node "<框架路径>/scripts/init.mjs" --coordinator <他机主脑花名>`，自动追加机器段
  （保留既有段），提交推送名册即可

<a id="roadmap"></a>

## 🗺️ 路线治理（可选模块）

启用配置中的 `roadmap` 块即开启，不启用则框架行为与从前完全一致：

- **三层模型**：`大事项 → 里程碑 → 事项`，外加独立任务集；活路线图只记待完成目标
- **任务坐标三行**：任务书/报告必录 `- 大事项：\`x\`` 等三行坐标，机检强制
- **双轴事项态**：路线事实（开放）+ 拆任务资格（可拆任务/待澄清），执行推导不坍缩
- **open_questions 闸**：待澄清事项禁止派活，机检显式红
- **机检挂门禁**：`gate-lock run -- node check-roadmap.mjs`；`roadmap-status` 只读查询事项态
- **完成 = 撤出**：验收全绿后归档证据并从活路线图撤出事项，工具只读、绝不写回
- **设计目录在仓内、随 Git 同步**：默认位于项目仓根下 `design/`（`roadmap.designDir`，在项目仓内、框架目录 `scripts/agentTeamWork/` 之外；也可指定 `doc`/`docs` 等已有仓内目录），随项目 Git 一起提交和同步；代码兼容显式配置的仓外路径，但仓外目录不受本仓 Git 跟踪、多机不共享，新配置不推荐

详见 `docs/roadmap.md`（模块正文）与 `docs/roadmap-design.md`（工具契约：语法/接口/错误码）。

<a id="principles"></a>

## 🧭 设计红线

| 维度 | 框架的选择 | 换来什么 |
|---|---|---|
| 事实源 | 名册在配置、状态在信箱、锁在 stateDir | 脚本不藏第二份词表，状态不会漂移 |
| 失败姿态 | fail-closed：身份不明、锁损坏、轮次冲突一律显式红 | 宁可停下让人看，不静默降级、不猜测 |
| 证据 | 报告必须附真实命令与真实结果 | 主脑看实际差异复审，不以自述代替证据 |
| 写入权 | 主树只有主脑能写，执行者只写自己的树 | 并行不踩踏，合入路径唯一 |
| 状态 | 只读推导，绝不写回 | 状态永远不会和信箱不一致 |
| 依赖 | Node ≥ 18 内置模块 + git | 复制即用，不引入新的运维面 |

<a id="verification"></a>

## ✅ 验证

| 套件 | 数量 | 覆盖 |
|---|---|---|
| `smoke.mjs` | 251 | 身份 / 监控 / 锁 / 换基 / 链状态 / init / roadmap / fail-closed |
| `lifecycle.test.mjs` | 17 | 版本更新 / notice 生命周期 / 取消 / 归档 / 快照 / ack / 自动继任 / 异步收信 |
| `watcher-review.test.mjs` | 170 | 通知可见性 / ack 游标 / 排队与撤回后报告分类 / `--work-root` 身份解耦 / 并发 wait 租约接管 / 扫描竞态 / presence / 交接状态机 / wake 决策与短锁互斥 / `probe-wake` / `bind-wake` / report 主脑推送与免 ack 状态机 |
| `integration-review.test.mjs` | 90 | roadmap / init（治理 profile、`answers.wake` 提前选层与标记安全）/ chain blocking / doctor 审计 / gate-lock 超时与历史 / mailbox-task 撤回归档 / 推送通道 doctor 与手动/自动 wake 端到端 / 驱动泛化、主脑 `wake --mode report` 与 `bind-wake` 端到端 / 发布一致性 |

```bash
node scripts/test/smoke.mjs              # 251 例端到端冒烟
node --test scripts/test/lifecycle.test.mjs        # 17 例生命周期
node --test scripts/test/watcher-review.test.mjs   # 170 例 watcher 审查回归
node --test scripts/test/integration-review.test.mjs   # 90 例集成审查回归
```

临时仓真跑（不是 mock），含故障注入：破坏身份、删锁文件、伪造轮次、同名工作树等，
预期全部被显式拒绝。CI（`.github/workflows/test.yml`）在 `pull_request` 与 `push main` 上以
`ubuntu-latest / windows-latest / macos-15-intel` × Node `18 / 24` 矩阵依次运行上述四套件
（无需 `npm install`，`GIT_TERMINAL_PROMPT=0`，单个 job 超时 30 分钟）。

<a id="docs"></a>

## 📚 文档

| 文档 | 内容 |
|---|---|
| [`docs/protocol.md`](docs/protocol.md) | 协作协议正文（规则唯一事实源；§5 含 `wake` schema、`probe-wake` / `bind-wake`、`gc` 完整契约） |
| [`CHANGELOG.md`](CHANGELOG.md) | 版本变更记录（v0.7.1 / v0.7.0 / v0.6.0 等完整变更、兼容性与升级说明） |
| [`docs/agent-onboarding.md`](docs/agent-onboarding.md) | 一次性初始化短手册（Runbook）：仅被任命为主脑的 AI 在首次接入时读取执行，覆盖 inspect → plan → apply → commitCommands 路径限定提交/结构化建树 → 布防（含执行者 `probe-wake` → `bind-wake` 选层与主脑换层 SOP）→ `doctor --json` 验收 |
| [`.github/workflows/test.yml`](.github/workflows/test.yml) | CI：`pull_request` 与 `push main` 上三 OS × Node 18/24 矩阵运行四套测试，只读权限、无发布/提交步骤 |
| [`docs/wake-backend-generalization-design.md`](docs/wake-backend-generalization-design.md) | v0.7.1 泛化 push 驱动白名单（`command-argv`）、`probe-wake` / `bind-wake` 与 `config_changed` 设计契约 |
| [`docs/wake-channels-design.md`](docs/wake-channels-design.md) | 唤醒通道分层与 Codex 队列推送设计契约（含 v0.7.1 演进注记） |
| [`docs/anti-accumulation-design.md`](docs/anti-accumulation-design.md) | v0.7.0 长程抗信息堆积（热路径减负、`pending --brief`、紧凑文本与 `gc`）设计契约 |
| [`docs/watch-handover-design.md`](docs/watch-handover-design.md) | 换代交接状态机实现契约（状态、读者契约、迁移与测试契约） |
| [`docs/cockpit-design.md`](docs/cockpit-design.md) | 驾驶舱（只读观测面）设计契约（数据源、快照 schema、事件与展示边界） |
| [`docs/roadmap.md`](docs/roadmap.md) | 可选路线治理模块（三层模型/活路线图/归档撤出） |
| [`docs/roadmap-design.md`](docs/roadmap-design.md) | 路线治理工具契约（语法/接口/错误码/推导规则） |
| [`config/teamwork.config.example.json`](config/teamwork.config.example.json) | 名册与机制配置示例（含可选 roadmap 块） |
| [`templates/`](templates/) | AGENTS 段落 / 任务书 / 报告 / 协调通知 / 路线图 / 委派单模板 |
| [`assets/`](assets/) | 品牌标记 `logo.svg`、首屏 `hero.svg`、协作闭环图 `architecture.svg` |

<a id="license"></a>

## 📄 许可证

[MIT](LICENSE) © 2026 Zehee
