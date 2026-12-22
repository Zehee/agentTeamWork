<div align="center">

# agentTeamWork

**让多个 AI Agent 像一支真正的工程团队，在同一仓库上协作而不互相踩踏**

主脑-执行者角色制 · 文件信箱派单 · 固定工作树换基 · 门禁互斥锁 · 任务链状态推导

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A518-brightgreen.svg)](#quick-start)
[![Dependencies](https://img.shields.io/badge/dependencies-0-orange.svg)](#features)
[![Smoke Tests](https://img.shields.io/badge/smoke_tests-248%2F248-brightgreen.svg)](#verification)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](#)

[快速开始](#quick-start) · [工作原理](#how-it-works) · [联邦多机](#federation) · [路线治理](#roadmap) · [设计红线](#principles)

*Multi-agent collaboration framework on a single Git repository — file mailboxes, coordinator/executor roles, fixed worktrees, gate mutex, chain status derivation. Zero dependencies.*

</div>

---

<a id="why"></a>
## 为什么需要它

多个 AI Agent 分布在多台机器、多个 Git 工作树上，如何改同一个仓库而不互相踩踏？
这个框架用一组**可审计、可故障注入验证**的机制回答：

| 问题 | 答案 |
|---|---|
| 谁有资格派单与合入？ | 每机一个主脑 + 机器域绑定，身份不明即拒绝 |
| 任务与报告怎么传递？ | 按机器域分目录的文件信箱；Git 就是传输层 |
| 身份怎么识别？ | 花名名册（唯一事实源）+ 本机身份文件 |
| 基线怎么统一？ | 换基工具 + 安全阻塞检查 |
| 重负载怎么互斥？ | 门禁锁：token + 活性通道，全平台统一 |
| 进度怎么查询？ | 信箱即状态，只读推导，无第二事实源 |
| 机间怎么结对？ | 里程碑委派单 + Git PR |
| 路线怎么治理？ | 可选三层模型 + 任务坐标 + 归档撤出（见 [路线治理](#roadmap)） |

> 从一个真实电商中台项目的多 Agent 协作实践中提炼而来，全部机制经
> **248 例端到端冒烟实测**（`scripts/test/smoke.mjs`，临时仓真跑 + 故障注入）。

<a id="features"></a>
## ✨ 特性一览

- 🧠 **主脑收敛** —— 主树写入、任务派发、合入推送、删树收敛于唯一主脑，且主脑绑定物理机器；身份不明、锁损坏、轮次冲突一律显式红（fail-closed），不静默降级、不猜测。
- 📮 **版本化文件信箱** —— 任务/报告就是信箱里的 Markdown 文件，Git 就是传输层；R 返工轮、v 内容修订、cancel 撤回，旧版归档可审计。
- 👁️ **快照差分 watcher** —— 不维护永久 seen；一次返回新增、追加、更新、取消、归档及当前任务总表，批次 ack + at-least-once 重投，事件退出自动继任布防。
- 🌳 **固定工作树换基** —— 执行者树固定不重建；换基前强制安全检查：活跃任务、脏树、未合入、缺失或与主树同名的树一律阻塞。
- 🔒 **门禁互斥锁** —— 同机跨树一把锁；token + 活性通道握手，Windows / Linux / macOS 全平台统一（含 macOS 嵌套重入）。
- 📊 **信箱即状态** —— `chain-status` 从信箱文件只读推导任务链，异常显式红；不写状态文件、不建第二事实源。
- 🌍 **联邦多机结对** —— 每机一个小队：1 个人类开发者 + 1 个本机主脑 + N 个执行者；机内信箱闭环，机间委派单 + Git PR，任何机器可看全局进度。
- 🗺️ **路线治理（可选）** —— 三层路线模型（大事项/里程碑/事项）+ 任务坐标三行 + 双轴事项态 + open_questions 闸；机检可直接挂上门禁。
- ⚙️ **零依赖开箱即用** —— 仅 Node ≥ 18 内置模块 + git；`init` 一条命令接入目标仓库，框架整体随仓分发，仓内自洽。

<a id="how-it-works"></a>
## ⚙️ 工作原理

```
   主脑（每机 1 名）                      执行者（N 名，各占一棵固定工作树）
┌──────────────────┐   任务书    ┌──────────────────┐
│  拆解 · 派单      │ ──────────▶ │  认领 · 实施       │
│  复审 · 合入 · 推送│ ◀────────── │  交证据 · 报告     │
└────────┬─────────┘    报告     └────────┬─────────┘
         │            gate-lock 互斥        │
         ▼                                 ▼
   换基 worktree-sync ◀── 只接受 SHA；活跃任务/脏树/未合入一律阻塞

 信箱：agentTeamWork/<机器id>/{task,report}/
 文件即消息 · Git 即传输 · 信箱即状态
```

一次任务的完整闭环：

1. **主脑拆解** —— 把大任务写成任务书（含验收标准与路线坐标），投入本机信箱 `task/`。
2. **watcher 综合投递** —— 快照差分识别新增、追加、更新与取消，通知写入有界 outbox；`wait` 作为受跟踪后台任务，在新通知落盘时输出并退出。
3. **执行者接收调度** —— ensure 确认布防，被 wait 唤醒后接住整批并 ack，再以本次序号重新 wait；同基线且兼容的任务可组成执行批次，其余进入 TODO。
4. **执行者实施** —— 在自己的固定工作树上干活，交回报告 + **真实命令证据**（不以自述代替证据）。
5. **主脑复审合入** —— 看实际差异复审；通过则在 gate-lock 互斥保护下换基、合入、推送。
6. **进度随时可查** —— `chain-status` 从信箱文件推导全局任务链；异常显式红。

主脑如何不漏接消息？可选内置轻量收信（`transport.mode='fetch'`）：`git fetch` 只进对象库，
比对 `HEAD..@{upstream}`，**无变化零动作不碰工作区**，有更新才 `merge --ff-only`（不可快进
报告 diverged 不勉强），快进后按 `transport.watchPaths`（默认 `delegations/` 与
`agentTeamWork/`）报告关注路径变更。仅各机主脑按 `transport.pullIntervalMs`（默认 5 分钟）
执行，失败降级为警告不杀 watcher；`mode='custom'` 可换自定义 `pullCommand`。

<a id="quick-start"></a>
## 🚀 快速开始

**前置条件**：[Node.js](https://nodejs.org) ≥ 18（仅内置模块，无需 `npm install`）+ [git](https://git-scm.com)。就这些。

在**目标仓库根**执行（`<框架路径>` 换成本框架的本地路径）：

```bash
# 交互式（逐项询问主脑/执行者花名）
node <框架路径>/scripts/init.mjs

# 或非交互一把梭
# --coordinator        主脑花名（唯一，自动绑定当前机器）
# --executor           本机固定树执行者（可逗号多个）
# --remote-executor    他机无固定树执行者（状态中只读可见）
# --remote-host        他机执行者所在机器名（有 --remote-executor 时必填）
# --subagent           本地子代理（不配信箱）
node <框架路径>/scripts/init.mjs --yes \
  --coordinator akira \
  --executor neko \
  --remote-executor tora \
  --remote-host OTHER-MACHINE \
  --subagent helper-a
```

<details>
<summary><b>init 一次性完成的 7 件事</b>（点击展开）</summary>

1. 生成 `teamwork.config.json` 花名名册（主脑自动绑定当前机器名，重跑不覆盖）
2. 建信箱 `agentTeamWork/<机器id>/{task,report}/archive/`（单机 flat 为 `agentTeamWork/{task,report}/archive/`）
3. 框架整体复制进 `scripts/agentTeamWork/`（仓内自洽，可随仓分发）
4. 向 `AGENTS.md` 注入协作规则段落（标记包裹，幂等更新）
5. `.gitignore` 登记身份文件与运行态目录
6. 自检并打印下一步（提交 / 布防监控 / 各机入场 / 冒烟）
7. （启用 `roadmap` 块时）建立设计目录骨架（默认项目外平级 `../design`）与惰性路线图，
   绝不覆盖既有文件（`designDir: "."` 可改用仓内布局）

</details>

之后：

```bash
git add -A && git commit -m "chore: 接入 agentTeamWork 协作框架"
node scripts/agentTeamWork/scripts/mailbox-watch.mjs ensure   # 主脑/执行者各自幂等布防，事件退出自动继任
node scripts/agentTeamWork/scripts/mailbox-watch.mjs wait --after-sequence 0   # 作为受跟踪后台任务；新通知落盘即退出
# Agent 被 wait 唤醒并接住综合通知后：
node scripts/agentTeamWork/scripts/mailbox-watch.mjs ack --notification <id>
# 再以本次通知序号布防下一次唤醒：
node scripts/agentTeamWork/scripts/mailbox-watch.mjs wait --after-sequence <sequence>
# 每台参与机器在其工作树根：
node scripts/agentTeamWork/scripts/identity.mjs init --agent <花名>
```

机间委派：独立目录 **`delegations/`**（init 自动建，含 archive/），委派单命名
`delegation-<taskname>-<委派方机器id>@<承接方机器id>.md`，模板见
`templates/delegation-template.md`，交付走 Git PR（协议 §10）。

<a id="federation"></a>
## 🌍 联邦模型（多机结对）

名册 `teamwork.config.json` 的 `machines[]` 逐机登记（单机项目可用 flat `agents[]`）。

- **机内**：主脑 → 执行者走信箱派单，闭环与单机完全一致
- **信箱本机域**：`agentTeamWork/<机器id>/{task,report}/`——各机只写自己的子目录，
  watcher 只扫本机域；文件照常入仓同步，任何机器 `chain-status` 可看全局进度
- **机间**：大里程碑/模块委派走委派单 + Git PR（不走信箱），详见 `docs/protocol.md` §10
- **他机加入**：在另一台机器的本仓克隆上运行
  `node <框架路径>/scripts/init.mjs --coordinator <他机主脑花名>`，自动追加机器段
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
- **设计文档外置**：设计文档默认落项目外平级 `design/` 文件夹（`roadmap.designDir` 可配）

详见 `docs/roadmap.md`（模块正文）与 `docs/roadmap-design.md`（工具契约：语法/接口/错误码）。

<a id="mechanisms"></a>
## 🧩 核心机制一览

| 机制 | 脚本 | 一句话 |
|---|---|---|
| 花名名册 | `lib/teamwork-config.mjs` | agent id 即花名，名册是唯一身份事实源 |
| 主脑机器绑定 | 所有主脑入口 | 主脑只能是负责人机器上的那个 agent，强制核验 |
| 本机身份 | `identity.mjs` | 跨机器布局用身份文件声明「这棵树是谁」 |
| 版本化信箱 | `mailbox-watch.mjs` + `lib/task-protocol.mjs` | R/v/cancel 版本文法；快照差分 + 综合列表 + 批次 ack + 自动继任 |
| 换基 | `worktree-sync.mjs` | 只接受 SHA；活跃任务/脏树/未合入/缺失或同名树一律阻塞 |
| 门禁互斥 | `gate-lock.mjs` | 同机跨树一把锁；活性通道 + token 握手，全平台统一（含 macOS 嵌套重入） |
| 状态推导 | `chain-status.mjs` | 信箱即状态；异常显式红，不猜测 |
| 路线治理（可选） | `roadmap` 配置 + `roadmap-status.mjs` / `check-roadmap.mjs` | 三层坐标、双轴事项态、open_questions 闸与坐标机检；设计文档默认外置（designDir 可配）；只读不写回 |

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

</details>

<a id="principles"></a>
## 🧭 设计红线（提炼自源项目）

- **单一事实源** —— 名册在配置、状态在信箱、锁在 stateDir，脚本不藏第二份词表。
- **fail-closed** —— 身份不明、锁损坏、轮次冲突一律显式红，不静默降级、不猜测。
- **证据闭环** —— 执行者交证据（真实命令与结果），主脑看实际差异复审，不以自述代替证据。
- **主脑收敛** —— 主树写入、任务派发、合入推送、删树都收敛于主脑，且主脑绑定机器。

<a id="verification"></a>
## ✅ 验证

```bash
node scripts/test/smoke.mjs              # 248 例端到端冒烟：身份/监控/锁/换基/链状态/init/roadmap/fail-closed
node --test scripts/test/lifecycle.test.mjs        # 版本更新/追加/取消/归档/快照/ack/自动继任/异步收信
node --test scripts/test/watcher-review.test.mjs   # 通知可见性/迁移/ack 竞态/多异常/扫描竞态/stop
node --test scripts/test/integration-review.test.mjs   # roadmap/init/chain/换基/配置/文档集成回归
```

临时仓真跑（不是 mock），含故障注入：破坏身份、删锁文件、伪造轮次、同名工作树等，
预期全部被显式拒绝。

<a id="docs"></a>
## 📚 文档

| 文档 | 内容 |
|---|---|
| [`docs/protocol.md`](docs/protocol.md) | 协作协议正文（规则唯一事实源） |
| [`docs/roadmap.md`](docs/roadmap.md) | 可选路线治理模块（三层模型/活路线图/归档撤出） |
| [`docs/roadmap-design.md`](docs/roadmap-design.md) | 路线治理工具契约（语法/接口/错误码/推导规则） |
| [`config/teamwork.config.example.json`](config/teamwork.config.example.json) | 名册与机制配置示例（含可选 roadmap 块） |
| [`templates/`](templates/) | AGENTS 段落 / 任务书 / 报告 / 路线图 / 委派单模板 |

<a id="license"></a>
## 📄 许可证

[MIT](LICENSE) © 2026 Zehee
