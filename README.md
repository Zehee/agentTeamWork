<div align="center">

<img src="assets/hero.svg" alt="agentTeamWork —— 让多个 AI Agent 像一支真正的工程团队，在同一仓库上协作而不互相踩踏" width="100%">

<br>

[![License](https://img.shields.io/badge/license-MIT-6366F1.svg?style=flat)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-22D3EE.svg?style=flat&logo=nodedotjs&logoColor=white)](#quick-start)
[![Dependencies](https://img.shields.io/badge/dependencies-0-FBBF24.svg?style=flat)](#features)
[![Tests](https://img.shields.io/badge/tests-401%20passed-22C55E.svg?style=flat)](#verification)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-8E9BD0.svg?style=flat)](#)
[![Tag](https://img.shields.io/github/v/tag/Zehee/agentTeamWork?label=tag&color=6366F1&style=flat)](https://github.com/Zehee/agentTeamWork/tags)

<br>

[**为什么需要它**](#why) · [**特性一览**](#features) · [**工作原理**](#how-it-works) · [**驾驶舱**](#cockpit) · [**快速开始**](#quick-start) · [**核心机制**](#mechanisms) · [**联邦多机**](#federation) · [**路线治理**](#roadmap) · [**验证**](#verification)

<br>

<sub>Multi-agent collaboration on a single Git repository — file mailboxes, coordinator/executor roles, fixed worktrees, gate mutex, chain status derivation.</sub>

</div>

---

> **🤖 被用户指派为主脑（coordinator）的 AI 看这里**
>
> 如果用户把本仓库地址发给你并任命你为主脑（例如「按本仓库地址初始化协作，你是主脑」）：**你就是本次初始化的负责人，不是讲解员。**
> 1. 把本仓库 clone 到**系统临时目录**（用户给本地路径则直接用），完整阅读并严格按 [`docs/agent-onboarding.md`](docs/agent-onboarding.md) 执行到底——它是一份主脑专用的一次性初始化手册（Runbook）。
> 2. 需要用户拍板的信息**集中一轮问清并给出默认值**：先跑只读 `--inspect`，在系统临时目录写 answers JSON 后跑 `--plan --answers` 核对 `blockers`/`warnings`/`commitPaths`/`commitCommands`/`worktrees`，无 blocker 才 `--yes --answers`；随后按 `commitCommands` 的结构化 `{cwd,argv}` 做本地路径限定提交、按 `worktrees.items[].commands` 的结构化 argv 建树写身份、主脑布防、分层拉起执行者并用 `doctor --json` 验收；**不要把一串命令列给用户让用户自己跑**。
> 3. 首次成功刷新仓内副本前用临时目录的 `<FW_TMP>/scripts/init.mjs`，之后所有运行期脚本与布防一律使用目标仓内的 `scripts/agentTeamWork/scripts/`；已完成接入的日常会话不要执行该手册或重跑 `init`。
>
> **给用户的极简用法**：在你的**目标业务项目**主脑对话框输入——「引入这个协作框架 `<本仓库地址>`，你是主脑，按它的文档完成初始化配置。」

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

> 从一个真实电商中台项目的多 Agent 协作实践中提炼而来。全部机制经 **401 项端到端测试**实测：临时仓真跑（不是 mock）+ 故障注入——破坏身份、删锁文件、伪造轮次、同名工作树，预期全部被显式拒绝。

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
<td>⚙️ <b>零依赖开箱即用</b><br>仅 Node ≥ 18 内置模块 + git；<code>init</code> 一条命令接入目标仓库，运行所需框架副本随仓分发、仓内自洽。</td>
<td>🧪 <b>测试即契约</b><br>401 项端到端测试：临时仓真跑（不是 mock）+ 故障注入——破坏身份、删锁文件、伪造轮次，预期全部显式拒绝。</td>
</tr>
</table>

<a id="how-it-works"></a>

## ⚙️ 工作原理

<img src="assets/architecture.svg" alt="协作闭环：主脑派单到文件信箱，watcher 唤醒执行者，执行者交报告与证据，主脑复审合入；三条护栏为门禁互斥锁、安全换基与状态推导" width="100%">

一次任务的完整闭环：

1. **主脑拆解** —— 把大任务写成任务书（含验收标准与路线坐标），投入本机信箱 `task/`。
2. **watcher 综合投递** —— 快照差分识别新增、追加、更新、取消与协调通知，通知写入有界 outbox；`wait` 作为受跟踪后台任务，在新通知落盘时输出并退出。
3. **执行者接收调度** —— `ensure` 拉起常驻 worker（布防还需会话内受跟踪的 `wait`），被 `wait` 唤醒后接住整批并 `ack`，再以本次序号重新 `wait`；旧 id 幂等返回已确认或已被取代，不会误 ack 新通知。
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

<a id="quick-start"></a>

## 🚀 快速开始

**前置条件**：[Node.js](https://nodejs.org) ≥ 18（仅内置模块，无需 `npm install`）+ [git](https://git-scm.com)。就这些。

### 方式 A：交给主脑一句话接入（推荐）

在**你的目标业务项目**的主脑对话框里发一句（把地址换成本仓库的本地路径或远端 URL）：

> 引入这个协作框架 `<框架地址>`，你是主脑，按它的文档完成初始化配置。

主脑会从 README 顶部的 AI 入口跳转 [`docs/agent-onboarding.md`](docs/agent-onboarding.md)，按一次性初始化手册替你完成宿主能力确认、`--inspect` 只读检查、一轮集中提问、answers 计划与执行、路径限定本地提交、工作树与身份、主脑布防、执行者分层拉起（具备能力且经你单独授权时还可代操作桌面窗口，否则给自助操作卡），最后用 `doctor --json` 验收待命并交付总结。

### 方式 B：手动命令行接入（inspect → plan → apply → doctor）

在**目标仓库根**执行（`<框架路径>` = 本框架本地路径或系统临时目录里的 clone；`<ATW_SCRIPTS>` = `<主仓>/scripts/agentTeamWork/scripts`）：

```bash
# 1. 只读检查：场景（fresh/join/existing/flat）、名册现值、roadmap/transport/upstream、blockers/warnings
node "<框架路径>/scripts/init.mjs" --inspect --dir "<目标仓>"

# 2. 在系统临时目录写 answers JSON（严格白名单，未知字段被 INIT_BAD_ANSWERS 拒绝）：
#    coordinator / executors / machine / host / remoteExecutors / subagents /
#    roadmap{mode:keep|disable|enable,...} / transport{mode:keep|disable|fetch} /
#    commitAuthorized / createWorktrees
#    已有名册省略 executors 表示沿用，显式 [] 才清空；布尔字段按授权显式写；驾驶舱不能写进配置

# 3. 只读计划（有 blockers 不得 apply，exit 1）
node "<框架路径>/scripts/init.mjs" --plan --answers "<ANSWERS>" --dir "<目标仓>"

# 4. 执行（首次成功前用外部框架路径；刷新后改用 <ATW_SCRIPTS>/init.mjs）。
#    init 不执行 git add/commit/worktree add/push：按 apply 输出 commitCommands 的结构化 {cwd,argv}
#    原样执行路径限定 git add/commit（commitPaths 已精确到受管文件，不拼 shell，不 push），
#    再按 worktrees.items[].commands 的结构化 argv（<INIT_SHA> 换真实 SHA）建树与写身份
node "<框架路径>/scripts/init.mjs" --yes --answers "<ANSWERS>" --dir "<目标仓>"

# 5. 只读体检：--json 机读，summary.ok 仅 status=ok 为 true，退出码 0=ok / 1=warnings / 2=errors
node "<ATW_SCRIPTS>/doctor.mjs" --dir "<目标仓>" --json
```

完整步骤（一轮集中提问默认值、宿主能力契约、答案字段、提交与建树、主脑布防、执行者分层拉起、验收与总结）见 [`docs/agent-onboarding.md`](docs/agent-onboarding.md)。

**旧 CLI 手动接入仍兼容**（非交互模式非 TTY 下缺 `--coordinator` 会显式报 `INIT_BAD_ARGS`）：

```bash
# --coordinator 主脑花名；--executor 本机固定树执行者；--remote-executor/--remote-host 他机执行者；
# --subagent 本地子代理；--machine 指定机器段；--force 非破坏合并（同名字段与未列出的 remote executor/subagent 保留，本机固定 executor 按显式列表增删）
# 或非交互一把梭
node "<框架路径>/scripts/init.mjs" --yes \
  --coordinator akira \
  --executor neko \
  --remote-executor tora \
  --remote-host OTHER-MACHINE \
  --subagent helper-a
```

真实终端里也可以跑交互式（逐项询问主脑/执行者花名；**仅限人类 TTY，AI 工具的非交互 shell 不要用它**）：

```bash
node "<框架路径>/scripts/init.mjs"
```

<details>
<summary><b>init 一次性完成的 7 件事</b>（点击展开）</summary>

1. 生成 `teamwork.config.json` 花名名册（主脑自动绑定当前机器名，重跑不覆盖）
2. 建信箱 `agentTeamWork/<机器id>/{task,report}/archive/`（单机 flat 为 `agentTeamWork/{task,report}/archive/`）
3. 复制运行所需框架副本进 `scripts/agentTeamWork/`（运行脚本与库、只读驾驶舱、`docs` 文档与初始化手册、模板与示例配置、LICENSE/CHANGELOG；不含开发测试与品牌资源，仓内自洽可随仓分发）
4. 向 `AGENTS.md` 注入协作规则段落（标记包裹，幂等更新）
5. `.gitignore` 登记身份文件与运行态目录
6. 自检并打印下一步（提交 / 布防监控 / 各机入场 / 仓内 doctor 体检）
7. （启用 `roadmap` 块时）在项目仓根建立设计目录骨架（默认 `design/`，位于仓内、框架目录之外，随项目 Git 同步）与惰性活路线图，绝不覆盖既有文件（`roadmap.designDir` 可指定其他仓内目录如 `docs` 或 `docs/design`）

</details>

之后（**在主仓根**执行；脚本一律用主仓绝对路径，避免跑成执行树里的副本）：

```bash
# 执行者：显式身份与状态目录（<主仓>/<config.stateDir>/mailbox-watch，默认 scripts/.run/mailbox-watch）
node <主仓>/scripts/agentTeamWork/scripts/mailbox-watch.mjs ensure --mode task --agent <花名> --state-dir <主仓>/scripts/.run/mailbox-watch
node <主仓>/scripts/agentTeamWork/scripts/mailbox-watch.mjs wait --mode task --agent <花名> --state-dir <主仓>/scripts/.run/mailbox-watch --after-sequence 0
node <主仓>/scripts/agentTeamWork/scripts/mailbox-watch.mjs ack --mode task --agent <花名> --state-dir <主仓>/scripts/.run/mailbox-watch --notification <id>
# 主脑：身份只能由主树/身份文件解析，不传 --agent
node <主仓>/scripts/agentTeamWork/scripts/mailbox-watch.mjs ensure --mode report --state-dir <主仓>/scripts/.run/mailbox-watch
```

<sub>上面显式写的 `--state-dir <主仓>/scripts/.run/mailbox-watch` 是默认路径（`<主仓>/<config.stateDir>/mailbox-watch`）的展开：省略 `--state-dir` 时默认值就是它，二者等价；若你在配置里自定义了 `stateDir`，把命令里的 `<主仓>/scripts/.run/mailbox-watch` 换成 `<主仓>/<你的 stateDir>/mailbox-watch` 或直接省略该参数用默认。`--agent` 若在执行者身上显式传入，其值会优先于本树身份文件被解析，因此跨树查状态可用它指定目标执行者，在本树布防务必填本人花名或省略 `--agent` 走身份文件。</sub>

跨机器布局时，**在各自执行树根**声明身份（切勿在主仓根执行，否则主树会被声明成执行者，主脑 `--mode report` 会报 `WATCH_BAD_ARGS`）：

```bash
node <主仓>/scripts/agentTeamWork/scripts/identity.mjs init --agent <花名>
```

<sub>`wait` 必须作为当前会话的受跟踪后台任务运行（游离进程不会唤醒会话）；`wait` 可能以非零退出并把 `watch_error=...` 写到 stderr，停止时以 exit 0 返回 `{"status":"stopped"}`——先看退出码与 stdout 是否为通知格式再处理。v0.3.1 起 `ensure` / `wait` / worker 还会向 stderr 输出 `watch_warning=WATCH_HANDOVER_TIMEOUT | WATCH_HANDOVER_CORRUPT | WATCH_HANDOVER_WRITE_FAILED | WATCH_WORKER_VANISHED`（换代交接可观测性），**不要假设 stderr 为空**——判断通知仍以退出码与 stdout 为准。</sub>

### 真实终端长这样

```text
$ node scripts/agentTeamWork/scripts/chain-status.mjs
待实施　 add-login（R0v0） → neko
待复审　 fix-cache（R0v0） → neko
取消待确认 old-api（R0v0-cancel） → neko

$ node scripts/agentTeamWork/scripts/mailbox-watch.mjs run --mode task --agent neko
notification=nf-70613be… sequence=1 agent=neko mode=task retry=false
new_task=2 total_task=3 updated_task=0 cancelled=1 active=3
action=cancel_requested chain=old-api version=R0v0-cancel reason=接口已由网关统一废弃
action=new_task chain=add-login version=R0v0 disposition=triage
action=new_task chain=fix-cache version=R0v0 disposition=triage
current=add-login version=R0v0 baseline=unknown state=active
current=fix-cache version=R0v0 baseline=unknown state=active
current=old-api version=R0v0-cancel baseline=unknown state=cancel_requested
next=读取当前任务列表并完成调度；接住整批后执行 mailbox-watch ack --notification nf-70613be…；随后 wait --after-sequence 1

$ node scripts/agentTeamWork/scripts/mailbox-watch.mjs ack --mode task --agent neko --notification nf-70613be…
{"status":"acknowledged","notificationId":"nf-70613be…","file":"…/task-neko.acks/nf-70613be….json"}
```

<sub>上为临时仓实跑输出：一条待实施、一条待复审、一条取消待确认的链同时在途。路径与通知 ID 已缩写；为简洁省略了 `--state-dir <主仓>/scripts/.run/mailbox-watch`（默认值即此）、脚本路径前缀 `<主仓>/scripts/agentTeamWork/scripts/`，以及 `run` 的 `--interval-ms` / `--no-auto-rearm` 等演示用参数——实际调用请按上面的规范显式传入。</sub>

同链临时协调使用原任务完整主名加 `-notice` / `-noticeN`，例如
`task-demo-boss@neko-notice.md`。notice 不改变验收合同，任务链终态后以 `notice_expired` 审计；
`task_appended` 则只表示非空信箱追加了新任务链。定点 `ack` 已确认返回 `already_acknowledged`，
旧批次被取代返回 `superseded` / `supersededBy`，不会顺带确认后继通知。

机间委派：独立目录 **`delegations/`**（init 自动建，含 `archive/`），委派单命名
`delegation-<taskname>-<委派方机器id>@<承接方机器id>.md`，模板见
`templates/delegation-template.md`，交付走 Git PR（协议 §10）。

<a id="mechanisms"></a>

## 🧩 核心机制

| 机制 | 脚本 | 一句话 |
|---|---|---|
| 花名名册 | `lib/teamwork-config.mjs` | agent id 即花名，名册是唯一身份事实源 |
| 主脑机器绑定 | 所有主脑入口 | 主脑只能是负责人机器上的那个 agent，强制核验 |
| 本机身份 | `identity.mjs` | 跨机器布局用身份文件声明「这棵树是谁」 |
| 版本化信箱 | `mailbox-watch.mjs` + `lib/task-protocol.mjs` | R/v/cancel + 非合同 notice；快照差分 + 综合列表 + 幂等 ack + 自动继任；换代交接走显式状态机（标记 `state`），换代失败显式告警并落 `failed`，`status` 暴露 `handover` / `handoverCorrupt` |
| 换基 | `worktree-sync.mjs` | 只接受 SHA；活跃任务/脏树/未合入/缺失或同名树一律阻塞 |
| 门禁互斥 | `gate-lock.mjs` | 同机跨树一把锁；活性通道 + token 握手，全平台统一（含 macOS 嵌套重入） |
| 状态推导 | `chain-status.mjs` | 信箱即状态；异常显式红，不猜测 |
| 只读体检 | `doctor.mjs` | 只读巡检 config / 运行文件 / chain / worktree / roadmap / 本机 watcher：区分 configured / workerRunning / waitObserved / blocked，`worker-only` 为未完全布防（`waitObserved` 只证明本机进程）；`summary.ok` 仅 `status=ok` 为 true，旧版复制残留以 warning+清单披露；退出码 0/1/2 |
| 路线治理（可选） | `roadmap` 配置 + `roadmap-status.mjs` / `check-roadmap.mjs` | 三层坐标、双轴事项态、open_questions 闸与坐标机检；只读不写回 |

<details>
<summary><b>gate-lock 命令参考</b>（点击展开）</summary>

```bash
node scripts/gate-lock.mjs run -- <command...>  # 推荐：自动获取、执行并释放
node scripts/gate-lock.mjs acquire <owner>      # 常驻持锁，打印含 token 的 JSON
node scripts/gate-lock.mjs release --token=<t>  # 通知 acquire 持有者自行释放
node scripts/gate-lock.mjs status               # 只读查看脱敏后的锁记录
```

`acquire` 必须保持进程常驻且不接受同源重入；`release` 通过认证通道通知持锁进程，
由其删除锁文件并关闭通道，两者完成后才返回 `released:true`。锁文件已被外部删除时，
也可通过旧代通道完成收尾。`release` 不用于 `run` 持有的锁。库层开启远程释放时会自动
安装释放处理器，重复释放共享同一终态。

相对锁路径统一按主仓根解析；锁身份经父目录 realpath 与平台路径规范化，锁文件、通道
前缀和旧代扫描共用该身份。每代通道按规范锁身份 + PID + token 独立派生。仓外执行
`release/status` 必须显式设置 `TEAMWORK_GATE_LOCK_PATH`。错误和 `status` 输出脱敏；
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
| `watcher-review.test.mjs` | 77 | 通知可见性 / notice 序号 / ack 幂等与竞态 / 多异常 / 扫描竞态 / stop / outbox 清理 / presence 严格匹配与清理 / 交接标记 v2 与 status handover / 换代状态机决策与 wait 运行期顺延 |
| `integration-review.test.mjs` | 56 | roadmap / init（inspect/plan/force/copy）/ chain / 换基 / doctor / 配置 / 文档与引导契约回归 / 发布一致性 |

```bash
node scripts/test/smoke.mjs              # 251 例端到端冒烟
node --test scripts/test/lifecycle.test.mjs        # 17 例生命周期
node --test scripts/test/watcher-review.test.mjs   # 77 例 watcher 审查回归
node --test scripts/test/integration-review.test.mjs   # 56 例集成审查回归
```

临时仓真跑（不是 mock），含故障注入：破坏身份、删锁文件、伪造轮次、同名工作树等，
预期全部被显式拒绝。CI（`.github/workflows/test.yml`）在 `pull_request` 与 `push main` 上以
`ubuntu-latest / windows-latest / macos-15-intel` × Node `18 / 24` 矩阵依次运行上述四套件
（无需 `npm install`，`GIT_TERMINAL_PROMPT=0`，单个 job 超时 30 分钟）。

<a id="docs"></a>

## 📚 文档

| 文档 | 内容 |
|---|---|
| [`docs/protocol.md`](docs/protocol.md) | 协作协议正文（规则唯一事实源） |
| [`docs/agent-onboarding.md`](docs/agent-onboarding.md) | 一次性初始化短手册（Runbook）：仅被任命为主脑的 AI 在首次接入时读取执行，覆盖 inspect → plan → apply → commitCommands 路径限定提交/结构化建树 → 布防 → `doctor --json` 验收 |
| [`.github/workflows/test.yml`](.github/workflows/test.yml) | CI：`pull_request` 与 `push main` 上三 OS × Node 18/24 矩阵运行四套测试，只读权限、无发布/提交步骤 |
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
