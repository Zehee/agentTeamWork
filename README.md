# agentTeamWork · 多 Agent 协作框架

从一个真实电商中台项目的多 Agent 协作实践中提炼的可复用框架：
**主脑-执行者角色制 + 文件信箱派单 + 固定工作树换基 + 门禁互斥锁 + 任务链状态推导**。
全部机制经 248 例端到端冒烟实测（`scripts/test/smoke.mjs`）。

## 框架回答的问题

多个 AI Agent（分布在多台机器、多个 Git 工作树）如何在同一个仓库上协作而不互相
踩踏：谁有资格派单与合入（每机一个主脑 + 机器域绑定）、任务与报告怎么传递
（按机器域分目录的文件信箱，调度只管本机，经 Git 同步形成全局进度视图）、
身份怎么识别（花名名册 + 本机身份文件）、基线怎么统一（换基工具 +
安全检查）、重负载怎么互斥（门禁锁）、进度怎么查询（信箱态推导，无第二事实源）、
机间怎么结对（里程碑委派单 + Git PR）、路线怎么治理（可选三层模型 + 任务坐标 +
归档撤出、机检与只读查询，不绑定项目设计内容，见 `docs/roadmap.md`
（工具契约 `docs/roadmap-design.md`）。

## 联邦模型（多机结对）

每台机器 = 一个结对小队：**1 个人类开发者 + 1 个本机主脑 + N 个执行者**。
名册 `teamwork.config.json` 的 `machines[]` 逐机登记（单机项目可用 flat `agents[]`）。

- **机内**：主脑 → 执行者走信箱派单，闭环与单机完全一致
- **信箱本机域**：`agentTeamWork/<机器id>/{task,report}/`——各机只写自己的子目录，
  watcher 只扫本机域；文件照常入仓同步，任何机器 `chain-status` 可看全局进度
- **机间**：大里程碑/模块委派走委派单 + Git PR（不走信箱），详见 `docs/protocol.md` §10
- **他机加入**：在另一台机器的本仓克隆上运行
  `node <框架路径>/scripts/init.mjs --coordinator <他机主脑花名>`，自动追加机器段
  （保留既有段），提交推送名册即可

## 目录（框架即本文件夹，自包含）

```
agentTeamWork/
├── README.md                        本文件
├── docs/protocol.md                 协作协议正文（规则唯一事实源）
├── docs/roadmap.md                  可选路线治理模块（三层模型/活路线图/归档撤出）
├── docs/roadmap-design.md           路线治理工具契约（语法/接口/错误码/推导规则）
├── config/teamwork.config.example.json 名册与机制配置示例（含可选 roadmap 块）
├── templates/                       AGENTS 段落 / 任务书 / 报告 / 路线图 / 委派单模板
├── mailbox/                         信箱目录骨架（task/ report/ 各含 archive/）
├── delegations/                     机间委派单目录骨架（含 archive/）
└── scripts/
    ├── init.mjs                     初始化：开箱即用（见下）
    ├── lib/teamwork-config.mjs      配置加载与校验（所有脚本共享，唯一词表）
    ├── lib/transport.mjs            轻量收信（fetch + 比对 + 按需 ff-only 快进）
    ├── lib/mailbox-scopes.mjs       信箱域目录解析（chain-status/roadmap 工具共用）
    ├── lib/roadmap.mjs             路线图解析与事项态推导（唯一实现）
    ├── identity.mjs                 本机身份声明：init / whoami
    ├── mailbox-watch.mjs            信箱监控（单实例锁 + at-least-once 投递）
    ├── worktree-sync.mjs            固定执行树换基（主脑专属，安全阻塞）
    ├── gate-lock.mjs                门禁/测试互斥锁（token + 活性通道（系统无关））
    ├── chain-status.mjs             任务链状态只读推导
    ├── roadmap-status.mjs           路线治理事项态只读查询（双轴推导）
    ├── check-roadmap.mjs            路线治理机检（坐标/闸/任务图；供门禁）
    └── test/smoke.mjs               端到端冒烟（临时仓真跑，248 例）
```

## 开箱即用

零依赖（Node ≥ 18 内置模块 + git）。在目标仓库根执行：

```bash
# 交互式（逐项询问主脑/执行者花名）
node <框架路径>/scripts/init.mjs

# 或非交互一把梭
node <框架路径>/scripts/init.mjs --yes \
  --coordinator akira \          # 主脑花名（唯一，自动绑定当前机器）
  --executor neko \              # 本机固定树执行者（可逗号多个）
  --remote-executor tora \       # 他机无固定树执行者（状态中只读可见）
  --remote-host OTHER-MACHINE \  # 他机执行者所在机器名（必填）
  --subagent helper-a            # 本地子代理（不配信箱）
```

init 一次性完成：

1. 生成 `teamwork.config.json` 花名名册（主脑自动绑定当前机器名，重跑不覆盖）
2. 建信箱 `agentTeamWork/<机器id>/{task,report}/archive/`（单机 flat 为 `agentTeamWork/{task,report}/archive/`）
3. 框架整体复制进 `scripts/agentTeamWork/`（仓内自洽，可随仓分发）
4. 向 `AGENTS.md` 注入协作规则段落（标记包裹，幂等更新）
5. `.gitignore` 登记身份文件与运行态目录
6. 自检并打印下一步（提交 / 布防监控 / 各机入场 / 冒烟）
7. （启用 `roadmap` 块时）建立设计目录骨架（默认项目外平级 `../design`）与惰性路线图，
   绝不覆盖既有文件（`designDir: "."` 可改用仓内布局）

自动收信（可选）：`transport.mode='fetch'` 启用内置轻量收信——`git fetch` 只进对象库，
比对 `HEAD..@{upstream}`，**无变化零动作不碰工作区**，有更新才 `merge --ff-only`
（不可快进报告 diverged 不勉强）；快进后按 `transport.watchPaths`（默认
`delegations/` 与 `agentTeamWork/`）报告关注路径变更。**仅各机主脑**按
`transport.pullIntervalMs`（默认 5 分钟，与扫描解耦）执行；执行者不 pull；
失败降级为警告不杀 watcher。`mode='custom'` 可换自定义 `pullCommand`。

机间委派：独立目录 **`delegations/`**（init 自动建，含 archive/），委派单命名
`delegation-<taskname>-<委派方机器id>@<承接方机器id>.md`，模板见
`templates/delegation-template.md`，交付走 Git PR（协议 §10）。

之后：

```bash
git add -A && git commit -m "chore: 接入 agentTeamWork 协作框架"
node scripts/agentTeamWork/scripts/mailbox-watch.mjs   # 主脑/执行者各自后台常驻
# 每台参与机器在其工作树根：node scripts/agentTeamWork/scripts/identity.mjs init --agent <花名>
```

## 核心机制一览

| 机制 | 脚本 | 一句话 |
|---|---|---|
| 花名名册 | `lib/teamwork-config.mjs` | agent id 即花名，名册是唯一身份事实源 |
| 主脑机器绑定 | 所有主脑入口 | 主脑只能是负责人机器上的那个 agent，强制核验 |
| 本机身份 | `identity.mjs` | 跨机器布局用身份文件声明「这棵树是谁」 |
| 文件信箱 | `mailbox-watch.mjs` | 任务/报告唯一载体；单实例 + 宁重投不丢唤醒 |
| 换基 | `worktree-sync.mjs` | 只接受 SHA；活跃任务/脏树/未合入/缺失或同名树一律阻塞 |
| 门禁互斥 | `gate-lock.mjs` | 同机跨树一把锁；活性通道 + token 握手，全平台统一（含 macOS 嵌套重入） |
| 状态推导 | `chain-status.mjs` | 信箱即状态；异常显式红，不猜测 |
| 路线治理（可选） | `roadmap` 配置 + `roadmap-status.mjs` / `check-roadmap.mjs` | 三层坐标、双轴事项态、open_questions 闸与坐标机检；设计文档默认外置（designDir 可配）；只读不写回 |

## gate-lock 命令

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

## 设计红线（提炼自源项目）

- **单一事实源**：名册在配置、状态在信箱、锁在 stateDir——脚本不藏第二份词表。
- **fail-closed**：身份不明、锁损坏、轮次冲突一律显式红，不静默降级、不猜测。
- **证据闭环**：执行者交证据（真实命令与结果），主脑看实际差异复审，不以自述代替证据。
- **主脑收敛**：主树写入、任务派发、合入推送、删树都收敛于主脑，且主脑绑定机器。

## 验证

```bash
node scripts/test/smoke.mjs   # 248 例端到端冒烟：身份/监控/锁/换基/链状态/init/roadmap 配置/fail-closed 故障注入
```
