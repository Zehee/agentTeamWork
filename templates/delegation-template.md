# 委派单：<里程碑/模块标题>

- 委派方机器域：`<from-machine-id>`（主脑 <from-coordinator>）
- 承接方机器域：`<to-machine-id>`（主脑 <to-coordinator>）
- 基线：`<40位提交SHA>`
- 交付方式：Git PR（承接方推分支 `feat/<taskname>-<to-machine-id>` → 委派方复审合并）
- 状态：open（open / in-progress / in-review / merged / rejected）

## 范围与边界

<委派的能力边界：做什么、不做什么；写入面约束；禁止触碰的区域。>

## 先读与事实边界

<必读文档、口径权威、依赖项。>

## 验收

<可独立验收的条目；必须真实运行的命令与门禁证据。>

## 交付硬要求

1. PR 必须附承接方机内任务链摘要：`chain-status --machine <to-machine-id>` 输出。
2. PR 必须附门禁证据（真实命令与结果，不以 skip 冒充绿）。
3. 承接方把本委派单拆成机内信箱任务执行；机内闭环不约束委派方过程，只看证据链。
4. 复审打回：在本文件追加 R<n> 轮（`delegation-<taskname>R1-<from>@<to>.md`），原文件归档。
