# 更新日志

本项目的所有重要变更记录于此文件。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)（1.0 前为 0.x，API/协议
不保证兼容）；版本事实源 = git tag `v<semver>`（不另设 VERSION 文件，避免漂移）。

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

[0.1.0]: https://github.com/Zehee/agentTeamWork/releases/tag/v0.1.0
