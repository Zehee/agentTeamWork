# 更新日志

本项目的所有重要变更记录于此文件。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)（1.0 前为 0.x，API/协议
不保证兼容）；版本事实源 = git tag `v<semver>`（不另设 VERSION 文件，避免漂移）。

## [Unreleased]

### 文档与品牌

- README 品牌化重写：新增 `assets/logo.svg`、`assets/hero.svg`、`assets/architecture.svg`（自带深色底板，亮/暗主题通用），首屏、特性、原理、快速开始与验证各节重排。
- `init` 复制清单新增 `assets`：装入目标仓的框架副本 README 图片不再断链（源目录缺失时跳过，向后兼容）。

## [0.2.0] - 2026-12-22

### 版本化信箱与可靠 watcher

- 任务/报告支持 R 返工轮、v 内容修订与 cancel 撤回；chain-status 支持版本落后、取消竞争和取消回执。
- watcher 以已通知快照替代永久 seen，综合返回新增、追加、更新、取消、归档与当前任务总表。
- 新增批次 ack/pending、自动继任、幂等 ensure/status/stop；持久通知 outbox 与 wait 后台唤醒保证继任后的通知可见；收信改为异步可取消。
- 支持同基线兼容任务组成执行批次，其他任务进入 TODO；报告仍按任务链独立验收。
- 修复 init 复制 `.git`、路线模板待澄清、Windows worktree 冲突、自定义 stateDir 忽略、身份 gitignore 自愈及缺失信箱换基假绿。
- 配置拒绝未知字段与路径逃逸；依赖钩子增加超时和输出上限，首次 switch 纳入回滚保护。

## [0.1.0] - 2026-12-01

### 首个开源版本

多 Agent 协作框架：**主脑-执行者角色制 + 文件信箱派单 + 固定工作树换基 +
门禁互斥锁 + 任务链状态推导**。零依赖（Node ≥ 18 内置模块 + git），
248 例端到端冒烟全绿（临时仓真跑 + 故障注入）。

#### 机制

- 花名名册配置（唯一身份事实源）+ 主脑机器绑定 + 本机身份文件（fail-closed）
- 文件信箱派单：`mailbox-watch` 单实例监控 + at-least-once 投递，宁重投不丢唤醒
- 固定工作树换基：`worktree-sync` 安全阻塞（活跃任务/脏树/未合入/缺失或与主树同名一律拒绝）
- 门禁互斥锁：`gate-lock` token + 活性通道握手，Windows/Linux/macOS 统一（含 macOS 嵌套重入）
- 任务链状态推导：`chain-status` 信箱即状态，异常显式红，无第二事实源
- 联邦多机结对：机器域信箱 + 跨机委派单 + Git PR；轻量自动收信（`transport.mode='fetch'`）
- 路线治理可选模块：三层模型（大事项/里程碑/事项）+ 任务坐标三行 + 双轴事项态 +
  open_questions 闸 + `check-roadmap` 机检（可挂门禁）+ `roadmap-status` 只读查询；
  设计文档默认外置（`roadmap.designDir`，默认 `../design`）
- `init` 开箱即用：名册/信箱骨架/框架随仓分发/AGENTS 注入/设计目录惰性模板

[Unreleased]: https://github.com/Zehee/agentTeamWork/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Zehee/agentTeamWork/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Zehee/agentTeamWork/releases/tag/v0.1.0
