# 路线治理模块 · 工具设计契约（check-roadmap / roadmap-status）

> 本文件是 roadmap 模块第二批次（机检与只读查询）的实现契约，属 `docs/roadmap.md`
> 的可选模块正文。规则语义以 `protocol.md` 与 `roadmap.md` 为准；本文件只定义
> **语法、接口、错误码与推导规则**，不新增状态正本。
>
> 设计边界（红线）：
> - 路线图永不记状态：状态 = 活路线图 + 信箱（唯一事实源）+ chain-status 推导内核。
> - 完成 = 撤出（不写回、不勾选）；两个工具都只读。
> - 复用 `chain-status.mjs` 的 `collectChains` 与 `lib/mailbox-scopes.mjs` 的域解析，
>   不重写第二份链语义与第二份信箱定位逻辑。

## 1. 设计文档位置与活路线图语法（机器可解析）

设计文档默认落在**项目外平级 `design` 文件夹**（`roadmap.designDir` 默认 `../design`，
相对主仓根；可配置为绝对路径或任意相对路径）。`roadmap.file` 与 `roadmap.milestonesDir`
均相对 `designDir`，且不得再含 `..` 逃逸设计文件夹。`designDir: "."` 表示沿用仓内布局。

> **升级提示**：旧配置若形如 `{ "file": "design/开发路线图.md", "milestonesDir": "design/milestones" }`
> 且未配置 `designDir`，升级后会按默认 `../design` 解析（找不到文件 → `ROADMAP_FILE_MISSING`，
> 路径显式可见）。迁移二选一：① 设计文档迁至项目外平级 `design/`，改为
> `{ "file": "开发路线图.md", "milestonesDir": "milestones" }`；② 保留仓内布局，显式加
> `"designDir": "."`。

```markdown
# 开发路线图（只记待完成目标；完成 = 撤出本文件）

## 大事项：`initiative-kebab-id` 大事项标题

### 里程碑：`milestone-kebab-id` 里程碑标题

- `item-kebab-id` 事项标题
  - 待澄清：问题一（每条待澄清子行 = open_questions + 1）
  - 待澄清：问题二
- `another-item` 无待澄清即「可拆任务」

## 独立任务集

- `standalone-item` 独立小项标题
```

语法要点（解析器只认这个，不符合即显式红）：

| 元素 | 正则/规则 | 违规处理 |
|---|---|---|
| 大事项标题 | `` /^##\s*大事项：\s*`([^`]+)`\s*(.*)$/ `` | 以 `## 大事项：` 开头但不匹配 → `ROADMAP_PARSE_INVALID`（含行号） |
| 里程碑标题 | `` /^###\s*里程碑：\s*`([^`]+)`\s*(.*)$/ `` | 同上 |
| 独立任务集 | `/^##\s*独立任务集\s*$/` | 重复出现 → `ROADMAP_PARSE_INVALID` |
| 事项 | `` /^-\s+`([^`]+)`\s*(.*)$/ ``（列 0） | id 非法 → `ROADMAP_PARSE_INVALID`；重复 → `ROADMAP_DUP_ID` |
| 待澄清子行 | `/^\s{2,}-\s*待澄清：\s*(.+)$/`（缩进 ≥2） | 无前序事项 → `ROADMAP_PARSE_INVALID` |
| 其他正文 | 不匹配上述锚的行一律忽略（说明、空行、注释） | — |

- id 词表：`^[a-z0-9][a-z0-9-]*$`（与 agent/机器 id 同一幂等词表），**全局唯一**
  （大事项、里程碑、事项共用同一命名空间，跨小节/跨类型重复一律 `ROADMAP_DUP_ID`，
  避免引用歧义）。
- 出现在任何小节之前的事项 → `ROADMAP_PARSE_INVALID`（无归属）。
- 里程碑小节必须位于某个大事项小节之下；独立任务集内的事项 `initiative`/`milestone`
  记为空、`standalone=true`。
- 文件按 UTF-8 读取，容忍 BOM 与 CRLF（与 R8 全仓口径一致）。
- Markdown 四空格缩进代码块中的示例不是真实事项；无归属事项且缩进 ≥4 的“待澄清”示例行忽略。
  真实待澄清子行从模板启用后缩进两格，并紧跟有效事项。

## 2. 坐标三行（任务书 / 报告）

协议 §3/§4 已强制要求任务书与报告写路线坐标三行；本模块的机器解析只认反引号形式：

```
- 大事项：`<initiative-id>`
- 里程碑：`<milestone-id>`
- 路线图事项：`<item-id>`
```

- 独立任务：大事项与里程碑两行写 `独立任务`（不带反引号或带反引号均可，解析器取反引号
  内容，无反引号时取行尾文本），路线图事项指向独立任务集内的事项 id。
- 活跃任务书/报告缺任一坐标行 → `ROADMAP_COORD_MISSING`（error；协议本就要求必录）。
- 同链同轮的任务书与报告，三行坐标必须一致 → `ROADMAP_COORD_MISMATCH`（error）。
- 坐标的大事项/里程碑必须与事项在路线图中的实际归属一致（独立任务事项对应
  `独立任务`）→ `ROADMAP_COORD_ATTRIBUTION`（error）。
- **归档文件不参与校验**：仅归档的历史链，其坐标指向已撤出事项属正常，静默忽略。

## 3. 事项 → 任务链映射

- 唯一依据：任务书正文的「路线图事项」坐标行（不靠 taskname 猜）。
- 每条链取**最高轮次的任务书**（活跃优先；同轮活跃/归档双挂本身已被 chain-status 判异常）。
- 活跃任务书的坐标指向不存在的事项 → `ROADMAP_ITEM_UNKNOWN`（error）。
- 仅归档链的未知坐标 → 忽略（历史证据）。

## 4. 状态推导（双轴，不坍缩）

| 轴 | 取值 | 规则 |
|---|---|---|
| 路线事实 | 开放 | 在活路线图即开放（完成物已撤出，工具不可见） |
| 拆任务资格 | 可拆任务 / 待澄清 | openQuestions > 0 → 待澄清 |
| 执行推导 | 待拆任务 / 实施中 / 待出口验收 / 归档完成但仍开放 / 异常 | 见下 |

执行推导聚合（优先级从高到低）：

1. `异常`：任一关联链 chain-status 为异常；或该事项存在问题。
2. `待出口验收`：任一关联链为待复审（当前轮报告待主脑复审）。
3. `实施中`：任一关联链为待实施或返工中。
4. `归档完成但仍开放`：存在关联链且全部已归档（chain-status 归档完成）。
5. `待拆任务`：无关联链。

待澄清是**闸**而不是执行态：openQuestions > 0 且存在活跃链 → `ROADMAP_OPEN_QUESTIONS_GATE`（error）。

## 5. 工具接口

### `check-roadmap.mjs`（机检，供门禁）

```
node check-roadmap.mjs [--config <path>] [--mailbox-root <dir>] [--machine <id>] [--strict] [--json]
```

检查项与错误码：

| # | 检查 | 码 | 级别 |
|---|---|---|---|
| 1 | roadmap 块未启用 | —（文本输出「未启用」，`--json` 输出 `{enabled:false}`；exit 0，门禁友好） | info |
| 2 | `roadmap.file` 不存在/不可读 | `ROADMAP_FILE_MISSING` | error |
| 3 | 语法合规 | `ROADMAP_PARSE_INVALID` / `ROADMAP_DUP_ID` | error |
| 4 | open_questions 闸（待澄清事项不得有活跃链） | `ROADMAP_OPEN_QUESTIONS_GATE` | error |
| 5 | 活跃任务书/报告坐标必录 | `ROADMAP_COORD_MISSING` | error |
| 6 | 活跃任务书/报告坐标引用有效 | `ROADMAP_ITEM_UNKNOWN` | error |
| 7 | 同链同轮任务书与报告坐标一致 | `ROADMAP_COORD_MISMATCH` | error |
| 8 | 坐标归属与事项归属一致 | `ROADMAP_COORD_ATTRIBUTION` | error |
| 9 | 里程碑任务图文件缺失 | `ROADMAP_MILESTONE_FILE_MISSING` | warning |
| 10 | 任务图文件不对应任何里程碑 | `ROADMAP_ORPHAN_TASKGRAPH` | warning |
| 11 | 链全归档但事项仍开放 | `ROADMAP_ARCHIVED_BUT_OPEN` | warning（`--strict` 升 error） |
| 12 | 链级异常（报告无任务书/轮次缺号等，含未映射链） | `CHAIN_ABNORMAL` | error |
| 13 | 任务书不可读（无法核对坐标） | `ROADMAP_TASKBOOK_UNREADABLE` | error |
| 14 | 事项执行异常（含取消与报告竞争） | `ROADMAP_EXECUTION_ABNORMAL` | error |
| 15 | 纯归档历史不一致（归档缺号/重复/配对/角色/孤儿报告） | `CHAIN_ARCHIVE_INCONSISTENT` | 审计提示（不计入 `--strict`） |
| 16 | 归档区无法解析的文件 | `CHAIN_ARCHIVE_UNPARSED_FILE` | 审计提示（不计入 `--strict`） |
| — | 信箱层问题（chain-status 同源） | `CHAIN_*` | 原级别透传 |

退出码：0 = 无 error（warning 允许）；1 = 存在 error（或 `--strict` 下存在 warning）。
归档审计提示（`CHAIN_ARCHIVE_*`）只透出供审计，任何情况下都不影响退出码。
`--json`：`{ enabled, designDir, file, ok, strict, itemCount, problems, warnings, archiveWarnings }`
（`file` 相对 `designDir`；`itemCount` 为数字；事项明细以 `roadmap-status --json`
的 `items` 数组为准）。

### `roadmap-status.mjs`（只读查询）

```
node roadmap-status.mjs [--config <path>] [--mailbox-root <dir>] [--machine <id>] [--item <id>] [--json]
```

- 文本：每个事项一行 `<执行推导>　<item-id>（开放 · <拆任务资格>） → <assignee>`，
  其下缩进输出关联链（基名 + chain-status 状态）；末尾输出 problems（`!`）、warnings（`~`）
  与归档审计提示 `CHAIN_ARCHIVE_*`（`~`，不计入退出码）。
- `--json`：`{ enabled, designDir, file, milestonesDir, items: [{id, title, initiative,
  milestone, standalone, routeFact, dispatchEligibility, execution, openQuestions,
  chains:[{machine, base, status, assignee, active}]}], problems, warnings, archiveWarnings }`
  （`file`/`milestonesDir` 相对 `designDir`）。
- `--item <id>` 过滤；未知 id → `ROADMAP_ITEM_NOT_FOUND`（exit 1）。
- `--machine <id>` 过滤机器域；未知 id → `ROADMAP_MACHINE_NOT_FOUND`（exit 1）。
- 退出码：0 = 无异常；1 = 任一事态为异常或存在 problems（与 chain-status 同口径；
  warning 不影响）。

### 公共约定

- 参数解析：`--name value` 与 `--name=value` 等价；未知参数显式 `ROADMAP_BAD_ARGS`。
- 未启用 roadmap 块：两工具 exit 0 并明确输出「未启用」；`--json` 输出 `{enabled:false}`。
- 信箱域解析：`lib/mailbox-scopes.mjs`（与 chain-status 共用），联邦模式
  按 `mailbox-root/<machineId>` 下钻；`mailbox-root` 语义与 chain-status 一致。
- 零依赖、只读、不写任何文件。

## 6. 与既有工具的集成

- 门禁：`gate-lock.mjs run -- node scripts/check-roadmap.mjs`（CI/发布门禁一步）。
- 派单前：主脑跑 `roadmap-status` 确认事项为「可拆任务」且执行推导为「待拆任务」。
- 归档：验收全绿后同批归档证据 + 撤出事项；`check-roadmap` 的
  `ROADMAP_ARCHIVED_BUT_OPEN` 提示收尾遗漏。
- `init` 生成的 AGENTS 段落列出两条命令；`templates/roadmap-template.md` 供采用项目起步。
  `init` 在 roadmap 块启用且活路线图缺失时**自动拷入惰性模板**并创建任务图目录
  （模板示例缩进书写，解析为零事项；绝不覆盖既有文件，重跑幂等）。

## 7. 不做的事

- 不写回路线图、不自动勾选、不生成看板/图形。
- 不从 Git 历史推导完成历史（审计用 `git log -p <roadmap.file>`）。
- 不把 open_questions 或多轴状态存进独立文件（第二事实源）。
- 不解析里程碑任务图正文（任务图是派生文档，不作为事实源）。