# 换代交接状态机 · 实现契约（handover state）

> 本文件是 `mailbox-watch` 换代交接（handover）的**实现契约**，属协议 §5「信箱监控」的模块正文。
> 规则语义以 `docs/protocol.md` 为准；本文件只定义**状态、接口、读者契约、迁移与测试契约**，
> 不新增第二份状态正本。
>
> 现状（v0.2.6）：worker 每次事件退出后靠继任者接手，交接期存在无锁窗口；`ensure` / `wait`
> 靠**三种迹象**（锁文件 / 交接标记 / 状态文件）推断「是否正在换代」，并用时间窗口兜底。
> v0.2.6 已把「标记新鲜期」与「轮询上限」同源，但推断本身仍是竞态来源，且换代失败**静默**。
>
> 本契约把「换代进行中 / 换代失败」从**迹象推断**升级为**标记里的显式状态**。锁语义、投递 / ack /
> outbox 语义一律不动。
>
> **版本沿革**
> - v1（已废弃）：独立 `<mode>-<agent>.phase` 四态文件 + `generation` 假 CAS。两轮审查判定过度设计
>   （假 CAS 覆盖更新状态且删除后不单调；marker / phase 双文件需同 `at` 口径与投影清理；持久 `running`
>   会让旧读者把常驻文件误判为换代中；持久 `stopped` 与 stop 文件是双事实源）。
> - v2（已废弃）：复用 `.handover` 标记、只加 `state`（`handing-over` / `failed`）+ `reason` + `writer`。
>   架构问题已消除，但契约精度不足。
> - v3（已废弃）：补齐写 `failed` 查锁、`failed` 沿用原 `at`、半写重试、字段校验、告警通道、
>   `wait` 运行期细则、`ensure` 撤销顺序、矩阵补行、阶段切分，并砍掉 `writer`。
> - v4（已废弃）：按第三轮复核收敛——删掉「写后查锁删回标记」（会误删新一轮 `handing-over`）、
>   优先级 4 / 6 / 7 改为互斥精确条件、`corrupt` 与「legacy 过期」的告警口径分开、信号退出措辞修正、
>   决策拆成启动 / 运行期两个纯函数、阶段 1 明确函数边界与静默 best-effort。
> - **v5（本稿）**：按第四轮复核收敛（两位审者确认前三轮阻断项全部闭合、阶段 1 无阻断）——
>   `legacy` 到期静默接管（保持 v0.2.6）、`wait` 运行期顺延引入 `extension` 状态并删掉「legacy 过期即失效」
>   的矛盾、等待循环补动作表、纯函数返回改为可表达多警告与致命码（`warnings[]` + `code`）。

## 0. 设计边界（红线）

- **锁仍是唯一所有权事实源**。标记只表达「换代过渡态」，**只在锁不 running 时才有决策意义**。
- **决策优先级固定**：`stop` 文件 > 锁 running > **锁损坏（fail-closed）** > 标记 `state` > 冷启动迹象。
  锁损坏必须继续 `WATCH_LOCK_CORRUPT` fail-closed，**标记不得绕过**；`ensure` 的 stop 等待路径同样
  fail-closed（不因优先级 1 命中而绕过）。
- **不新增第二个状态文件**：复用 `<stateDir>/<mode>-<agent>.handover`，只加字段；旧读者（v0.2.x）
  只读 `at`，天然兼容（§5）。
- **不持久化 `running` / `stopped`**：`running` 由锁表达、`stopped` 由 stop 文件表达。
- **不改锁语义**（wx 原子创建 + token 所有权 + 陈旧 CAS 接管 + 隔离窗口）；**不改投递语义**
  （快照差分、pending / ack、outbox 对账、序号、`wait` 交付判定）。
- **不引入 `fs.watch`**；等待仍是轮询。**不假定宿主形态**（标记里除 pid 外不带宿主 / 会话标识）。
- 标记写入**全程 best-effort**：任何失败不阻断落锁、换代、接管、`stop`、`ensure`。
- **不做并发 CAS、不做写后删回**：标记写入是「写前查锁 + 前态 + 尽力而为」，并发写同值视为幂等，
  最终由锁仲裁兜底（§1）。

## 1. 标记文件：语法、校验、写入与读取

路径不变：`<stateDir>/<mode>-<agent>.handover`。

```json
{"v":2,"state":"handing-over","at":1766620000000,"pid":4242,"reason":null,"failedAt":null}
```

| 字段 | 类型 | 必填 | 语义 |
|---|---|---|---|
| `v` | `2` | v2 格式必填 | 语法版本；**缺失 = v0.2.x 旧格式**；未知值 → `corrupt` |
| `state` | `handing-over` / `failed` | v2 必填 | 换代过渡态；缺失或未知值 → `corrupt` |
| `at` | epoch ms 整数 | 是 | **本次换代开始的锚点**（写 `handing-over` 时取定，`failed` **沿用同一个值不改写**）；超时锚点；允许最多超前 2s |
| `pid` | 正整数或 `null` | 否 | 写 `handing-over` 的旧 worker pid；**仅排障线索，不参与活性判定** |
| `reason` | 字符串或 `null` | 否 | `failed` 原因（当前枚举：`handover-timeout`） |
| `failedAt` | epoch ms 或 `null` | 否 | 判定超时的时刻；仅排障 / 展示 |

**归一化与校验**（实现与夹具都必须按此表）

| 输入 | 判定 |
|---|---|
| 文件不存在 | `none` |
| 无 `v`（旧格式）且 `at` 为整数、不超前 2s | `legacy`（`state` / `reason` / `failedAt` 一律忽略，`pid` 保留） |
| 无 `v` 且 `at` 非法 / 超前 2s 以上 | `corrupt` |
| `v:2` 且 `state ∈ {handing-over, failed}` 且 `at` 合法 | `handing-over` / `failed` |
| `v:2` 但 `state` 缺失 / 未知，或 `at` 缺失 / 非法 / 超前 2s 以上 | `corrupt` |
| 未知 `v` | `corrupt` |
| JSON 解析失败（**先做半写重试**，见下） | `corrupt` |
| **读取错误**（非 `ENOENT`：如标记路径被建成目录、无权限） | `corrupt`（`status` 不得因此崩溃，fail-soft） |
| 可选字段（`pid` / `reason` / `failedAt`）类型非法 | **容忍**：忽略该字段，不判 `corrupt` |
| 多余字段 | 容忍（忽略） |

`ageMs = max(0, now - at)`。**必填字段非法才判 `corrupt`**；可选字段只影响展示与排障。

**读取：半写重试**。旧写者用非原子 `fs.writeFile`（先截断后写），新读者可能读到空文件或半截 JSON。
读取解析失败时**短重试 2–3 次（25–50ms）**再判 `corrupt`（对齐 `readWorkerLockWithRetry` 对半写锁的处理）；
`ENOENT` 不重试；**重试不重置也不延长 `deadline`**（超时可能越界至多约 250ms，仍在 5s 上界内）。
读取函数必须是**异步**的（测试如需构造「半写后补完」必须用子进程协作或异步读取）。

**写入**

- 原子写：`<file>.<pid>.<uuid>.tmp` → `rename` 覆盖；`rename` 对 `EPERM` / `EBUSY` / `EACCES`
  做短退避重试（对齐 `scripts/cockpit.mjs` 的 5 次退避——本仓已知 Windows 上目标被占用会瞬态失败）。
- **写 `failed` 的前置条件**（不满足即**放弃写入**，但**不跳过接管**）：
  1. 锁不 running（无锁文件或 pid 已死）；
  2. 当前标记归一化为 `handing-over`（含 `legacy`）。
  前态不符 → 放弃写标记（幂等，不发写失败告警），**仍按转移 #3 发 `WATCH_HANDOVER_TIMEOUT` 并拉起候选**。
- **不做写后删回、不做读回比对、不引入 `writer`**：两个读者并发写 `failed`（`at` / `reason` 等价）
  视为幂等；`failed` + 锁 running 的瞬态由读者优先级 2 忽略、由 `status` 原样展示（§2 / §4）。
- **best-effort**：mkdir / 写 tmp / rename 任一失败 → `watch_warning=WATCH_HANDOVER_WRITE_FAILED:<detail>`
  （**阶段 2 才启用**，阶段 1 保持现状静默 best-effort，见 §6），**继续执行**。
- 一次换代**只取一次 `at`**（写 `handing-over` 时），标记是唯一写入点，不存在双文件口径问题。
- **已知残余竞态**：「写前复核 → rename」不是原子操作，极端调度延迟下 `failed` 可能覆盖下一轮
  `handing-over`；后果是提前接管 / 多拉一个候选，由锁仲裁兜底。**不为此引入 CAS**（§0）。
- `.tmp` 残留**不读取**；阶段 1/2 **不做** `.tmp` 清理（残留无害）；若将来清理，必须加年龄门槛
  （`mtime` 超过 60s），避免删掉在途写入。

## 2. 状态与转移

**有效组合**（标记 × 锁）

| 标记 | 锁 | 含义 |
|---|---|---|
| `none` | running | 正常运行 |
| `none` | 无锁文件 | 冷启动 / 未布防 |
| `none` | stale（锁文件在但 pid 已死） | worker 已退出且无换代标记（诊断：`WATCH_WORKER_VANISHED`） |
| `handing-over`（v2） | running / 无锁 / stale | 换代进行中（stale = 旧 worker 写标记后崩溃，或继任者落锁后删标记前崩溃） |
| `legacy` 新鲜（`now - at < HANDOVER_TIMEOUT_MS`） | 任意 | v0.2.x 写者的换代中，等价 `handing-over` |
| `legacy` 已过期 | 任意 | **等价「无有效标记」**：走现有迹象逻辑，不写 `failed`、不告警 |
| `failed` | 无锁 / stale | 上次换代失败，可接管（诊断痕迹） |
| `failed` | running | **瞬态**：读者写 `failed` 与继任者落锁竞态的产物；读者按优先级 2 忽略，`status` 原样展示 |
| `corrupt` | 锁非 running（无锁 / stale） | 标记不可用 → 发 `WATCH_HANDOVER_CORRUPT` 后按「无有效标记」处理（锁 running 时按优先级 2 直接返回，不读标记、不告警） |

**转移表**

| # | 触发 | 写入 | 顺序约束 |
|---|---|---|---|
| 1 | worker 事件退出且将换代（`rearmAfterRelease` 为真） | 写 `handing-over`（`at` 一次取定） | **先写标记 → spawn 继任者 → 释放锁**（与现状一致）。写标记前的 stop 检查是 check-then-act，竞态由优先级 1 + 继任者自身的 stop 检查兜底 |
| 2 | 继任者 / 冷启动 worker 落锁成功 | **删除标记** | 落锁后立即删（现状不变）；删除失败时残留，由下一次换代覆盖或 `stop` / `ensure` 撤销删除 |
| 3 | 读者判定换代超时 | 写 `failed`（`at` **沿用原值**，`failedAt = now`，`reason='handover-timeout'`） | 写前查锁 + 前态（§1）；写失败 / 前态不符不阻断 → 发 `WATCH_HANDOVER_TIMEOUT` → 拉起候选（`wait` 运行期为非零退出） |
| 4 | worker 退出但**不**换代（`stop` / `--no-auto-rearm` / 信号退出 / 异常） | 不写 | 锁正常释放 → 无标记无锁 → 冷启动。信号退出走 `releaseOnSignal`（绕过 `finally`）只保证**不主动写标记**；信号正常释放锁后落「`none` + 无锁」（优先级 7，不告警），只有进程被强杀或释放未完成才落「`none` + stale」（优先级 6）；若信号落在 `finally` 已写标记之后，按 §4 矩阵对应行自愈 |
| 5 | `stop` 命令 | 不写状态字段（stop 文件即事实），删标记 | 现状不变（先写 stop 文件、再删标记） |
| 6 | `ensure` 撤销 stop 请求 | 不写状态字段；**删除标记** | **顺序改为：先删标记 → 再删 stop 文件**（stop 文件仍在时并发读者走优先级 1，不会误接管）；删除失败不阻断，下次 `ensure` 重试 |

不变式：

- 标记只表达换代过渡态；**任何时刻锁 running 都直接判 `already_running`**（标记说什么都不影响）。
- `failed` 是可接管的诊断痕迹，由下一个落锁者（#2）或 `stop` / `ensure` 撤销（#5 / #6）删除——
  **写方不删回**（§1）。
- 「worker 已退出且无换代标记」不需要持久 `running` 就能识别：锁 stale + 标记 `none` / `corrupt`。
  信号退出（正常释放锁）与崩溃（stale 残留）**可能落在不同的行**，文案保持中性、不断言来源。
- 若磁盘上留有竞态写下的 `failed`（例如写 `failed` 与继任者落锁竞态后 worker 无换代退出），下一次读者
  走优先级 5 直接接管、**不会**发 `WATCH_WORKER_VANISHED`——此时诊断痕迹显示 `failed` 而非 vanished
  属预期。

## 3. 读者契约

### 3.1 启动路径决策表（`ensure` 与 `wait` 共用）

自上而下，命中即停。**判定在进入等待前做一次并固定分支到 `deadline`**；等待循环只轮询
「锁是否出现 / 标记是否被删除或变更」，**不重新选分支**（`legacy` 中途越过新鲜期不改变已选分支）。

等待循环中的动作（仅这四种情况触发，其余继续等到 `deadline`）：

| 观察到 | 动作 |
|---|---|
| 锁出现（running） | 优先级 2 返回（`already_running` / `wait` 不拉起） |
| 标记变为 `failed` 且锁不 running | 提前按优先级 5 接管 |
| 标记被删除 / 变为 `corrupt` / `at` 变化（出现另一枚标记） | 结束等待，按当前组合**重新判定一次** |
| 同一枚 `legacy` 自然越过新鲜期 | **不算变更**：继续按入口分支等到 `deadline` |

| 优先级 | 条件 | 动作 |
|---|---|---|
| 1 | `stop` 文件存在 | 沿用现有 stop 语义（`ensure`：等锁清 → 撤销 stop 并继续；`wait`：退出；worker 在自身循环检查 stop）。等待路径遇锁损坏同样 fail-closed |
| 2 | 锁 running | `ensure` → `already_running`（`spawned:false`）；`wait` → 不拉起 worker |
| 3 | 锁损坏（`readWorkerLockWithRetry` 稳定失败） | `WATCH_LOCK_CORRUPT` **fail-closed**；标记不得绕过 |
| 4a | 标记为 v2 `handing-over`（**不看新鲜度**） | 不拉起；轮询锁；`deadline = min(at + T, now_入口 + T)`（**入口算一次，不随 `now` 重算**）；到期 → 转移 #3 |
| 4b | 标记为 `legacy` **且** `now - at < HANDOVER_TIMEOUT_MS`（与 v0.2.6 新鲜判据一致） | 同 4a 的等待与 `deadline`，但**到期静默接管**：不写 `failed`、不发 `WATCH_HANDOVER_TIMEOUT`（`wait` 运行期到点仍非零 `WATCH_WORKER_DEAD`）——保持 v0.2.6 对旧写者的行为 |
| 5 | 标记为 `failed` | 可接管（拉起）；不清标记（留诊断痕迹） |
| 6 | 锁 stale **且**标记为 `none` 或 `corrupt`（**不含 `legacy`**） | `WATCH_WORKER_VANISHED:pid=<pid>`（中性诊断）+ 可接管；`corrupt` 另发 `WATCH_HANDOVER_CORRUPT` |
| 7a | 标记为 `legacy` 且 `at` 已过期 | 现有迹象逻辑（状态文件存在 → 约 1s 轮询；否则立即）；**不写 `failed`、不告警**（不得改变 v0.2.6 行为） |
| 7b | 标记为 `corrupt`（锁非 stale） | 发 `WATCH_HANDOVER_CORRUPT`（进程内去重）后走现有迹象逻辑；不写 `failed` |
| 7c | 标记为 `none`（锁非 stale） | 现有迹象逻辑 |

`wait` 额外不变项：`!sawRunning && Date.now() - startedAt > 5000` → `WATCH_WORKER_DEAD` 不变；
`startedAt` 仍在宽限等待**之后**取。

### 3.2 `wait` 运行期监控（阶段 2 行为变更）

现状：循环内 `sawRunning && Date.now() - missingSince > 2000` → 非零 `WATCH_WORKER_DEAD`。正常换代时锁
合法缺席，继任者高负载下 2–5s 才落锁，运行中的 `wait` 会被误杀。

改为：

- **顺延条件**：`sawRunning` 已为真（`!sawRunning` 分支不变），且**本轮入口判定**为
  「v2 `handing-over`」或「`legacy` 且当时未过期」。首次命中时调用方记录
  `extension = { kind: 'handing-over' | 'legacy', at, deadline }`，其中
  `deadline = min(at + T, now_入口 + T)`（**入口算一次，不随 `now` 重算**，防止沿 `at + T` 漂移）。
- **超时**（按 `extension.kind` 分）：
  - `handing-over` → 转移 #3（写 `failed`，best-effort + 写前查锁与前态）+ `WATCH_HANDOVER_TIMEOUT`
    → **非零退出 `WATCH_WORKER_DEAD`**（不拉起候选、不改唤醒语义）；
  - `legacy` → **静默**非零退出 `WATCH_WORKER_DEAD`（不写 `failed`、不告警，保持 v0.2.6 行为）。
- **顺延失效**（清空 `extension`，回到 2s 判据，**不重新计时**）：标记被删除 / 变为 `failed` /
  变为 `corrupt` / **`at` 变化（出现另一枚标记）**。**同一枚 `legacy` 自然越过新鲜期不算失效**——
  它继续按入口 `deadline` 到期（走上面 `legacy` 的静默分支）。清空后若下一轮标记仍是 v2 `handing-over` /
  新鲜 `legacy`，按**新标记**续出新的 extension（新的 deadline）；若标记已消失 / 变 `failed` / 变 `corrupt`，
  则按既有 2s 判据处理。
- 运行期读标记同样做半写重试（§1）。

### 3.3 `status` 输出（只增不改）

| 字段 | 类型 | 语义 |
|---|---|---|
| `handover` | 对象或 `null` | `{ state, at, ageMs, reason, failedAt, legacy }`；无标记 / 损坏时 `null`；**`legacy` 标记时 `state` 取 `'handing-over'` 且 `legacy: true`**（不把 `'legacy'` 塞进 `state`） |
| `handoverCorrupt` | 布尔 | 标记文件存在但不可用（§1） |

- `status` 保持**纯只读**、**不写 stderr**（问题只通过 `handoverCorrupt` 暴露）。
- **展示优先级**：`stop` 文件 > 锁 running > `handover`。`status` 输出**原始字段不做掩盖**
  （可能同时出现 `running:true` + `handover.state:"failed"`），由消费方按此优先级解释；
  `handover.ageMs > HANDOVER_TIMEOUT_MS` 时消费方应标注「超时未落锁」，避免长期显示「换代中」。
- 驾驶舱：`watcher_changed` 事件**纳入 `handover.state` 变化**（需同步 `scripts/cockpit.mjs` 事件签名与
  `docs/cockpit-design.md`）；新增投影字段**不升 `snapshotSchemaVersion`**（只增可选字段，旧消费者忽略）；
  `handover.state = failed` **不判红**（沿用「本地运行态不判红」）。

### 3.4 超时常量与警告码

- `HANDOVER_TIMEOUT_MS`：阶段 1/2 **必须 `= HANDOVER_FRESH_MS = 5000`**——旧读者只认 `at` 且只等 5s。
  放宽需要「无旧读者」的机械判据（当前没有：`waitPresences` 不带版本号），因此**阶段 3 默认不做**（§6）。
- 警告：**一律 stderr**；`ensure` / `wait` / worker 的 stdout 保持纯 JSON；`status` 不写 stderr；
  **同 code 同摘要只打一次，摘要变化可再打**（进程内去重；`WATCH_WORKER_VANISHED` 的摘要取锁记录内容）。

| 码 | 触发 | 处置 |
|---|---|---|
| `WATCH_HANDOVER_TIMEOUT` | 换代等待超过 `HANDOVER_TIMEOUT_MS` | 转移 #3（写 `failed`，best-effort）→ 接管 / `wait` 非零退出 |
| `WATCH_WORKER_VANISHED` | 锁 stale 且标记 `none` / `corrupt` | 中性诊断（`worker 已退出且无换代标记 pid=<pid>`）+ 接管 |
| `WATCH_HANDOVER_CORRUPT` | 标记半写重试后仍不可解析 / 必填字段非法 / `v` 未知 / `at` 超前 | 视为无有效标记，退化 |
| `WATCH_HANDOVER_WRITE_FAILED` | 标记写入任一环节失败（**阶段 2 启用**） | 告警，不阻断 |

**不新增致命错误码**；锁损坏仍 fail-closed（§0）。

## 4. 崩溃一致性矩阵（含 stale 锁）

读者按 §3.1 判定；下表覆盖各 kill 点。**必须区分「锁文件存在且 pid 存活（running）」与
「锁文件存在但 pid 已死（stale）」**：

| kill 点 / 组合 | 观察到的组合 | 读者动作 |
|---|---|---|
| 写标记前 | `none` + running / stale | running → 优先级 2；stale → 优先级 6 告警 + 接管 |
| 写标记后、spawn 前 | `handing-over` + running / stale | running → 优先级 2；stale → 优先级 4a 等到期 → #3 + 接管 |
| spawn 后、release 前 | 同上 | 同上 |
| release 后、继任者落锁前 | `handing-over` + 无锁 | 优先级 4a：等锁；到期 → #3 + 接管 |
| 继任者落锁后、删标记前被杀 | `handing-over` + **stale** | 优先级 4a：等到期 → #3 + 接管（**不是**立即接管） |
| 继任者落锁后、删标记前（未被杀） | `handing-over` + running | 优先级 2（标记残留由下一次换代覆盖，或由 `stop` / `ensure` 撤销删除） |
| 继任者落锁失败并退出 | `handing-over` + 无锁 | 优先级 4a：到期 → #3 + 接管 |
| 写 `failed` 与继任者落锁竞态 | `failed` + running（瞬态） | 优先级 2 忽略；`status` 原样展示；**写方不删回**（下一次换代覆盖 / `stop` 删除） |
| 标记写入失败且旧 worker 已释放锁 | `none` + 无锁 | 优先级 7c 冷启动迹象（退化 v0.2.6 行为） |
| 标记写入失败且旧 worker 已崩溃 | `none` + stale | 优先级 6 告警 + 接管 |
| 标记损坏 + stale 锁 | `corrupt` + stale | 优先级 6（`WATCH_WORKER_VANISHED` + `WATCH_HANDOVER_CORRUPT`）+ 接管 |
| 标记损坏 + 无锁 / running | `corrupt` | running → 优先级 2；无锁 → 优先级 7b（corrupt 告警 + 旧迹象） |
| `legacy` 新鲜进入等待、到期 | `legacy`（同一 `at`） | 优先级 4b 到期：**静默接管**（不写 `failed`、不告警；`wait` 运行期为静默非零 `WATCH_WORKER_DEAD`）——保持 v0.2.6 行为 |
| `legacy` 已过期（**无论锁为无锁还是 stale**） | `legacy` 过期 | 优先级 7a：走现有迹象（状态文件存在 → 约 1s 轮询；否则立即返回）；**不写 `failed`、不告警** |

**与继任者落锁重试预算的关系**：`acquireForWorker` 最多重试约 5s，与 `HANDOVER_TIMEOUT_MS`（5s）相等——
两者同时到期时可能出现两个候选并发抢锁，**由锁仲裁兜底**（输家 `WATCH_ALREADY_RUNNING`）。本契约
**不改**该参数，只要求实现不得假设「超时后一定只有一个候选」。

## 5. 兼容与迁移

- **同文件加字段**：v0.2.x 读者只读 `at`（`readHandoverMarker`），新字段被忽略；v0.2.x 写者只写
  `{pid, at}`（无 `v` / `state`），新读者归一化为 `legacy`。
- **旧写者非原子写**：新读者读取做半写重试（§1），避免混跑期误报 corrupt 并提前接管。
- **`failed` 沿用原 `at`**：旧读者看到的是「已过期标记」→ 约 1s 迹象接管，**不会**把失败标记当成新的
  新鲜换代标记再等 5s。（原 `at` 允许最多超前 2s，旧读者最坏额外等约 2s，不是 5s。）
- **混跑四象限**：

| 写者 \ 读者 | 旧读者（v0.2.x，只读 `at`） | 新读者 |
|---|---|---|
| 旧写者（`{pid, at}`，非原子写） | 现状 | `legacy` 新鲜 → 优先级 4b；`legacy` 过期 → 优先级 7a（不告警）；半写重试后仍损坏才发 corrupt |
| 新写者（`v:2` + `state`） | 只读 `at`，行为等同现状；`failed` 的 `at` 已过期 → 约 1s 接管 | 完整状态机 |

- **无投影清理阶段**：标记就是同一个文件。
- **回滚矩阵**：阶段 2 → 阶段 1（回退读者逻辑，文件格式不变，旧读者忽略新字段；若磁盘留有 `failed`，
  阶段 1 读者读 `at` 已过期 → 旧迹象约 1s 接管，不阻塞回滚）；阶段 1 → v0.2.6（回退代码，旧读者忽略
  新字段；`handing-over` 的 `at` 语义与现状一致，无额外等待）。两向都可回滚。
- `stateDir` 整体清空 = 无标记（协议「整体清空即重置」补一句：标记属可清空状态）。
- 身份删除后标记滞留：文件名带身份，不影响其他身份；同身份重新登记时按 `at` 锚定自愈。

## 6. 分阶段落地

| 阶段 | 内容 | 行为变更 | 交付物与验收 |
|---|---|---|---|
| 1（0.3.0） | **写方只做转移 #1**（`handing-over` 带 `v` / `state` / `reason` / `failedAt` 字段，**静默 best-effort，不发写失败告警**）+ `status` 新增 `handover` / `handoverCorrupt` + 驾驶舱展示；**读者决策完全不变** | 无（只增文件字段与输出字段） | **函数边界（必须加源码守卫固化）**：新的归一化 / 半写重试读函数**仅 `status` 分支调用**；`ensure` / `wait` / worker 的决策路径继续使用旧 `readHandoverMarker`（只读 `at`、异常静默 `null`、不发新告警），不切换。**同步清单**：`docs/protocol.md` §5、`docs/cockpit-design.md`（status 字段表 / `watcher_changed` 触发字段 / 快照示例 / 本地运行态不判红 / `snapshotSchemaVersion` 结论）、`scripts/cockpit.mjs`（投影 + 事件签名）、`assets/cockpit.ui.js`（状态条与标题）、`assets/cockpit.core.js`（夹具）、`assets/cockpit.html`（title）、`FRAMEWORK_VERSION`、CHANGELOG、README 计数与 `smoke.mjs` 的 `EXPECTED_CHECKS`、源码守卫（`writeHandoverMarker` 签名/位置 + 上述函数边界）。**验收**：真实换代 8 轮 `status.handover.state` 与锁观测一致、结束时无残留标记；真实运行中 `status.handover.state` 只会是 `handing-over`（含 `legacy`），`failed` 仅由手写夹具覆盖（阶段 2 才产生）；`decideHandover*` 纯函数是阶段 2 交付物；四套件全绿；驾驶舱实测。**断言形态示例**：`ensure` 返回 `already_running` 时 `status.running === true` 且 `handover === null`；换代窗口内允许 `handover.state === 'handing-over'` 与 `running === true` 并存；`stopAndWait` 之后 `handover === null` |
| 2（0.3.1，**已实现**） | 读者按 §3.1 决策（含 #3 写 `failed` 与四个警告码，**`WATCH_HANDOVER_WRITE_FAILED` 在此启用**，含 worker 写 `handing-over` 失败）+ §3.2 `wait` 运行期顺延 + #6 删除顺序调整 + 两个决策纯函数与单测 | **有**，逐条：① v2 `handing-over` 过期标记从「约 1s 旧逻辑」变为「立即 #3 + 告警 + 拉起」；② **仅**「标记 `none` / `corrupt` + 锁 stale」从约 1s 轮询变为「立即告警 + 接管」；③ `corrupt` 新增 stderr 告警；④ `wait` 运行期行为改变（v2 `handing-over` 到期写 `failed` + 告警；**`legacy` 到期静默**——后者保持 v0.2.6，不计入变更）；⑤ `ensure` / `wait` / worker 开始向 stderr 输出告警（含写失败）；⑥ `ensure` 撤销 stop 的删除顺序改变；⑦ 7 分支轮询条件只看**状态文件**（v0.2.6 还会因「锁记录存在」轮询约 1s），因此「legacy 过期 / 无标记 + stale 锁 + 无状态文件」由约 1s 轮询变为**立即接管** | 单独派审；§7 全部确定性用例 + 混跑四象限（含旧写者半写、新写者 `failed` + 旧读者）；四套件全绿 |
| 3 | 放宽 `HANDOVER_TIMEOUT_MS`（5s → 10s） | 有 | **默认不做**：缺「无旧读者」的机械判据；仅在能给出判据（或接受发布说明式人工确认）时另立阶段 |

## 7. 测试契约

- **两个决策纯函数**（库级导出，进程内单测；**worker 不调用决策表**——它只做落锁后删标记、退出前写标记）：

  ```js
  // 启动路径（§3.1）
  decideHandoverStart({
    caller: 'ensure' | 'wait',
    stopRequested, stateExists,
    lock: { kind: 'none' | 'running' | 'stale' | 'corrupt', pid },
    marker: { kind: 'none' | 'legacy' | 'handing-over' | 'failed' | 'corrupt', at, reason, failedAt, pid },
    now, timeoutMs,
  }) => { action, code?, warnings, writeMarker, waitMs }

  // wait 运行期（§3.2）——caller 固定为 'wait'；不需要 stopRequested / stateExists
  decideWaitRuntime({
    lock, marker, now, timeoutMs,
    wait: {
      sawRunning, missingSince, startedAt,
      extension: { kind: 'handing-over' | 'legacy', at, deadline } | null,  // 首次命中顺延时由调用方写入
    },
  }) => { action, code?, warnings, writeMarker, waitMs }
  ```

  返回形态（**必须能表达多条警告与致命码**）：

  | 字段 | 形态 | 说明 |
  |---|---|---|
  | `action` | `already_running` / `wait` / `takeover` / `fail` / `exit` / `noop`（`decideWaitRuntime` 另含 `running` / `extend` / `hold` / `reset`） | `wait` 表示继续等（带 `waitMs`）；`fail` 为致命；`exit` 为 `wait` 非零退出或 stop 退出 |
  | `code` | 字符串或缺省 | `action: 'fail'` 时**必填**（如 `WATCH_LOCK_CORRUPT`）；`action: 'exit'` 的退出码由调用方按 `caller` 决定（如 `wait` 的 `WATCH_WORKER_DEAD`） |
  | `warnings` | `Array<{ code, detail }>` | 可为空数组；`corrupt` + stale 等场景需要**两条**（`WATCH_WORKER_VANISHED` + `WATCH_HANDOVER_CORRUPT`） |
  | `writeMarker` | `'failed'` 或 `null` | 前态不符时为 `null`（放弃写入但**不跳过接管**） |
  | `waitMs` | 整数或 `null` | `action: 'wait'` 时的下次轮询间隔 |
  | `deadline` | epoch ms 或 `null` | **实现补充**：入口判定的截止时刻（`min(at + T, now + T)`），调用方据此固定分支、不随 `now` 重算 |
  | `branch` | `4a` / `4b` / `7` 或 `null` | **实现补充**：入口选定的分支，决定到期行为（4a 写 `failed` + 告警；4b / 7 静默接管） |
  | `extension` | `{ kind, at, deadline }` 或缺省 | **实现补充**（仅 `decideWaitRuntime`）：`action: 'extend'` 时返回，调用方写入并在失效时清空 |

  写 `failed` 的函数额外接受 `hooks.beforeRename`（测试故障注入点，生产零传入 = 零行为差异），
  与 `acquireWatchLock(..., hooks)` 的先例一致。

  期望返回示例（测试直接对照）：

  ```js
  // corrupt + stale 锁：两条警告 + 接管，不写标记
  { action: 'takeover', warnings: [
      { code: 'WATCH_WORKER_VANISHED', detail: 'worker 已退出且无换代标记 pid=4242' },
      { code: 'WATCH_HANDOVER_CORRUPT', detail: '...' } ], writeMarker: null, waitMs: null }

  // legacy 新鲜进入等待、到期：静默接管，不写 failed、不告警（保持 v0.2.6）
  { action: 'takeover', warnings: [], writeMarker: null, waitMs: null }
  ```

  **stop 分支不在纯函数内**：`ensure` 的「等锁清 → 撤销 stop → 继续」与 `wait` 的「退出」由调用方按现有
  逻辑处理（集成用例覆盖）；纯函数只在 `stopRequested = false` 时给出 §3.1 优先级 2–7 的判定。
  用**假时钟**覆盖 §3.1 每一行、§3.2 顺延 / 失效 / 超时（含 `extension` 的写入与清空）、§4 矩阵每一行
  （对齐现有 `ensureNextHint` / `ensureReport` 纯函数先例）。
- **CLI 层观测**（hooks 跨不过 `spawnSync` 子进程）：用**预老化 `at`**（`at = now - 4900`）缩短真实等待，
  观测 stderr 警告与标记落盘；端到端断言在 `stopAndWait` **之后**轮询确认无残留标记。
- **确定性夹具**：手写标记（现有先例）、手写 pid 存活锁记录（现有先例）、stop 文件、把标记路径建成目录
  模拟写失败（现有先例）。**半写场景**需子进程协作或异步读取函数（§1）。
- **端到端**（沿用 v0.2.6 不变量）：真实换代 8 轮——`ensure` 全部成功返回、同一条未 ack 的 pending
  只有一个 id、序号单调不减，**且无 `WATCH_HANDOVER_TIMEOUT` 警告、结束时无残留标记**（不采样瞬时态）。
- **混跑四象限**：旧写者半写（先截断写半截 JSON）→ 新读者不误报 corrupt、仍等宽限；新写者 `failed`
  （`at` 沿用原锚点）+ 旧读者（只读 `at`）→ 不多等 5s；`legacy` 过期 + 新读者 → 优先级 7a 且不告警
  （含锁 stale 的组合）。
- **源码守卫**：保持「先写标记、再 spawn、最后释放锁」；阶段 1 增加「新归一化函数仅 status 调用」守卫；
  阶段 2 增加「超时锚点与标记同构」守卫。
- 计数同步：新增用例后必须同步 README 验证表 / 徽章 / 命令注释与 `EXPECTED_CHECKS`
  （`scripts/test/integration-review.test.mjs` 机检）。

## 8. 明确不做的事

- 不新增 `.phase` 第二状态文件（v1）；不引入 `generation` / `writer` 之类并发 CAS 字段（v1 / v2）；
  **不做写后删回**（v3，会误删新一轮 `handing-over`）。
- 不持久化 `running` / `stopped`。
- 不把状态写进锁记录（需重写陈旧判定：交接中的锁 pid 属旧 worker，不能按 pid 死判陈旧）——留作 0.4 备选。
- 不合并 stop 文件与标记；不改锁仲裁；不改 `wait` 唤醒语义（仅允许 §3.2 的监控判据顺延）。
- 不做自适应超时；阶段 1/2 不做 `.tmp` 清理。

## 9. 已定结论（原「待决问题」；阶段 2 派审时按此核对）

1. 标记损坏 **fail-soft**（§1 / §3.1 7b）：旁路事实源损坏不应让布防整体不可用，退化行为等同
   v0.2.6（已有界）且 `status.handoverCorrupt` 可见。**结论**。
2. `wait` 换代超时后**维持非零退出**（不拉起候选，不改唤醒语义）。**结论**。
3. 阶段 3（放宽超时）**不做**，除非先给出「无旧读者」的机械判据。**结论**。
4. 继任者落锁重试预算（~5s）与 `HANDOVER_TIMEOUT_MS`（5s）相等：**只写明并发抢锁由锁仲裁兜底，不改参数**
   （改锁获取参数属锁语义边缘）。**结论**。

## 10. 变更摘要（v3 → v4 → v5）

**v3 → v4**（第三轮复核）：删掉「写后查锁删回标记」；优先级 4 拆 4a/4b、6 精确为 `none`/`corrupt`、
7 拆 7a/7b/7c；信号退出措辞修正；决策拆两个纯函数并删 `caller:'worker'`；阶段 1 明确静默 best-effort
与「新函数仅 `status` 调用」；字段校验补可选字段容忍；前态不符仍告警并接管；去重与摘要口径；矩阵补行；
§9 升为已定结论。

**v4 → v5**（第四轮复核，两位审者确认前三轮阻断项全部闭合、阶段 1 无阻断）：

- §3.2「顺延失效」删除「变为 `legacy` 已过期」（与「中途越过新鲜期不改变已选分支」矛盾）；
  失效条件改为「标记被删除 / 变为 `failed` / 变为 `corrupt` / **`at` 变化**」，并明确
  **同一枚 `legacy` 自然越过新鲜期不算失效**（继续按入口 `deadline` 到期）（11-B1 / 12-B4）。
- `decideWaitRuntime` 的 `wait` 状态补 `extension: { kind, at, deadline } | null`（入口算一次、
  不随 `now` 重算；标记变更时清空），并显式列出运行期入参（不含 `caller` / `stopRequested` /
  `stateExists`）（11-B1 / 12-B4 / 12-O4）。
- **4b 到期改为静默接管**（不写 `failed`、不发 `WATCH_HANDOVER_TIMEOUT`；`wait` 运行期静默非零退出），
  与 7a / §2 / §4 / §5 / §6 ② 的「`legacy` 保持 v0.2.6 行为」全文一致（11-B2）。
- §3.1 补「等待循环中的动作」表：锁出现 → 优先级 2；标记变 `failed` 且锁不 running → 提前按优先级 5
  接管；标记被删 / 变 `corrupt` / `at` 变化 → 结束等待并重新判定一次；`legacy` 自然过期不算变更（11-B1）。
- §7 纯函数返回形态改为 `{ action, code?, warnings: Array<{code, detail}>, writeMarker, waitMs }`
  （可表达 `corrupt` + stale 的**两条**警告与 `WATCH_LOCK_CORRUPT` 致命码），补两个期望返回示例，
  并写明 **stop 分支不在纯函数内**（11-B3 / 12-O2）。
- 措辞与示例：`corrupt` 组合行限定「锁非 running」；`status.handover` 对 `legacy` 取
  `state='handing-over'` + `legacy:true`；半写重试改为「不重置也不延长 `deadline`（可能越界至多约 250ms）」；
  §4 矩阵补「`legacy` 新鲜进入等待、到期 → 静默接管」行、7a 行补「取决于状态文件」；
  §2 不变式补「留有竞态 `failed` 时诊断显示 failed 而非 vanished 属预期」；§6 阶段 1 验收补断言形态示例
  （12-O1 / 12-O3 / 12-O5 / 12-O6 / 11-可选）。
