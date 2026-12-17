# RindTest：`notify=manual` 任务长等待问题归档与兜底方案（2026-12-16）

> 状态：档 1（观察）已实现、已测试，随本文在 RindTest 仓库本地提交；2026-12-17 20:49 上线（第 8 节已定第 14 条）。界面上的六项决定已在 2026-12-16 拍板，见第 6 节。档 2 的设计于 2026-12-17 备案（5.3 节），未实现，同日决定留档、不做；档 3 未开始，相关段落仍是提案。深度验证三项里，第 1 项（三段接起来的全链路真实测试）和第 2 项（慢节奏、长距离）已做，第 3 项等上线完成后做，见第 7 节；2026-12-17 复盘查出的四个缺口里，前两个（真实路径上的打断、「输入一句话」）当天补上了（第 7 节第 10 项），后两个决定留档、不补。

## 1. 问题

受派成员在一个回合里，对同一个 `notify=manual` 后台任务反复调用 `task_control(action="wait")`，一跳最长 300 s，持续几十次到上百次，回合被占住数小时。

触发场景（2026-12-15 晚）：派单把「等某个条件成立」当成交付内容派下去，成员写了一个有界的轮询脚本并按 `manual` 启动，之后只能用阻塞的 `wait` 在回合内取结果。

## 2. 证据

口径：`/home/wesley/.rind/sessions` 下会话名不早于 `20261001`、且至少有一次真实 `manual` 启动（`bash` 调用的 `args.notify === "manual"`，输出带 task id）的 526 个会话。读它们的 `tool_calls.jsonl` 和 `tasks.jsonl`，只统计真正转到后台的任务。扫描时间 2026-12-16 11:10（UTC+8）。`on_exit` 一列不是全量，是同一批会话里的对照样本。

| 指标 | `on_exit`（同样本对照） | `manual` |
|---|---|---|
| 任务数 | 7089 | 1897 |
| 从未被 `wait` | 29.8% | 26.9% |
| 每任务 `wait` 次数 P50 / P90 / P95 / P99 | 1 / 6 / 8 / 22 | 1 / 10 / 18 / 48 |
| 被等 ≥11 次 | 173（2.4%） | 179（9.4%） |
| 被等 ≥30 分钟 | 35（0.5%） | 33（1.7%） |
| 被等 ≥60 分钟 | 9 | 14（0.7%） |
| 累计等待时长 | 212 小时 | 120 小时 |

- **集中度**：`manual` 车道里，「≥11 次」的任务占 58% 的等待调用，「≥30 分钟」的任务占 30% 的等待时长。
- **`manual` 不是服务车道**：1897 个任务的最终状态为完成 1485（78.3%）、取消 155、超时 139、失败 113、丢失 2、仍在运行 3（0.16%）；命令像服务的只有 5 个。
- **「≥30 分钟」那 33 个的成色**：全部是会结束的作业（25 完成、5 超时、2 失败、1 取消）；30 个是模型正坐在 `wait` 里时拿到结果的；作业寿命中位数 60 分钟。
- **同一回合**：最长的 7 个案例，任务都在同一回合启动，启动到最后一次等待之间没有真实用户输入。
- **当晚样本**：会话 `20261215_190236_317a384c`，`wait_r3_gate.py --bound-min 150`，一个任务上 25 次等待共 122 分钟，另一个 17 次共 84 分钟；两个任务最终都是 `failed`，寿命 150 分钟和 90 分钟。
- **单次往返的代价**（该会话 `meta.json` 的 `latest_sampling_usage`）：input 96,844，其中缓存命中 95,680（98.8%），output 932。该会话此时已压缩过 2 次，上下文占用 48%。每次交互在上下文里留两行，约 300 token（粗估）。

## 3. 起因

不是近期回归，是 2026-09-22 上游一次修复的设计产物。

| 日期 | 提交 | 加进了什么 |
|---|---|---|
| 09-22 | `b6459d60` feat(shell): unify managed execution and explicit task control | `task_control` 和它的 `wait` |
| 09-22 | `41bd51cd` fix(tasks): finalize process ownership delivery and bounded recovery | 「do not repeatedly poll」「Use `notify="manual"` for servers/watchers」「no independent daemons」三句话首次出现 |
| 10-16 | `c99a152f` fix(shell): … clarify task wait | 运行提示「or end your turn and rely on notify=on_exit」，不区分 notify |
| 10-29 | `7f3d181e` feat(runtime): implement native TypeScript runtime kernel | 以上原样移植进 TS 内核 |
| 12-15 | `332f89fe`（Commit 20） | `wait_ms` 上限 60000 → 300000；`on_exit` 任务 `WaitBudgetExceeded` |

`41bd51cd` 里的原话：

> The default `on_exit` policy delivers completion without model polling and can continue an idle session. Use `manual` for services/watchers.

已排除：Commit 20（只改了每跳长度）；本周分支的提交；Plan-Guard（12-07 至 12-14 的 20 个重等待会话里只有 3 个出现过，1 个在循环之前）。

## 4. 约束：不破坏特性

这个设计是为了让 agent 不频繁和后台任务交互，它在生产上是生效的，要保护的是：

- `on_exit` 退出后自动续跑：等待期间模型不采样。
- 阻塞式 `wait` 取代轮询：从未被 `wait` 的 `manual` 任务，`read` 次数 P50 为 0、P90 为 1。
- `manual` 不唤醒、不占 request。
- 300 s 一跳：每小时等待的往返从 60 次降到 12 次。

因此以下改法**不做**：改写 `bash` 描述里的「servers/watchers」；给 `notify` 参数加 description；全局改运行提示。三者的作用面都是所有启动。

## 5. 方案

### 5.1 共用底座（三档都要）

已实现。

- `ProcessRecord`（[shell-tools.ts](../runtime/src/infrastructure/tools/shell-tools.ts) `:329`，两个字段在 `:358-359`）加两个内存字段 `wait_timed_out_ms`、`wait_timed_out_count`，两条车道都计，按任务累计。
- `taskControl` 的 wait 分支（`:1018-1041`）在 `waitRecord` 返回 `yield_timeout` 时累加这次真正阻塞的时长（`:1033-1035`）。等到结果而返回的等待不算。现有的 `wait_timeouts` 和预算判断（`:1019-1021`、`:1036-1037`）不动。
- 阈值常量 `LONG_WAIT_MS`（`:321`），默认 60 分钟。注入口：`ProcessSupervisor` 构造函数（`:588`）、`ShellTools` 构造函数（`:1617`）、`RuntimeWorker` 构造选项 `longWaitMs`（[worker.ts](../runtime/src/server/worker.ts) `:229-230`、`:252`），以及环境变量 `RIND_LONG_WAIT_MS`（`:195-200`）。不是正数的值一律忽略，照 `RIND_RUNTIME_IDLE_TTL_MS` 的先例（[shared-server.ts](../runtime/src/client/shared-server.ts) `:57`）；共享宿主以子进程启动 worker，环境变量靠继承传下去。生产不设，就是 60 分钟。
- 两条车道都计，但只有 `manual` 任务够得到阈值：`on_exit` 任务第 3 次超时的等待就被预算规则拒了（`WAIT_TIMEOUT_BUDGET = 2`，`:313`、`:1019-1021`），一生最多累计 2 跳、10 分钟。第 2 节里 `on_exit` 被等 ≥60 分钟的 9 个任务全部启动于 12-12 或更早，早于这条规则。代码不特判车道，将来规则变了，观察仍然成立。
- 不落盘（运行时重启后计数清零）、不改 schema、不改文案，阈值以下的行为逐字节不变。

### 5.2 档 1：观察

已实现。目的：让人看见，模型看到的任何东西都不变。

数据只走一条通路：运行时把过阈值的任务经一个新事件 `long_wait_changed` 写进 live 表；共享宿主随 `sessions_changed` 推给 agent-management，原样透传；frontend-cli 自己派生显示。成员的状态值仍然是 `Working`：没有新增状态，筛选、排序、`teamStatus`、`branchStatus`、`statusOk`、`STATUS_FILTERS` 都没改，行模型只是多挂一个 `longWait` 属性，画法由渲染处决定。没改到的界面照旧显示 `Working`，不会回落成 `Idle`。

> 和最初设想的差别一：最初打算经 `session/replay` 对账把 `longWait` 记在 run 上。核对后发现 Background 页读的是 live 表，不走对账；而且 `background_wait` 按设计只收 `on_exit` 任务（[execution.ts](../runtime/src/server/execution.ts) `:424`），被等的 `manual` 任务永远不在里面，一跳 `wait` 超时也不发任何事件。所以改为直接给 live 表加字段，agent-management 不再有逻辑改动。
>
> 差别二：`long_wait_changed` **必须**进 `OBSERVE_EVENTS` 白名单（[runtime-protocol.ts](../runtime/src/protocol/runtime-protocol.ts) `:247-264`，条目在 `:257`）。共享宿主对没人订阅的会话只放行白名单事件（[dispatcher.ts](../runtime/src/server/dispatcher.ts) `:1928`、shared-server.ts `:202`），而长等待成员的会话恰恰是没人打开的那一种。不进白名单，这个功能在真实部署里就是死的。这一点做过变异验证：拿掉白名单条目，真实路径的测试变红。

| 位置 | 改什么 |
|---|---|
| `shell-tools.ts` | 见 5.1。另加只读查询 `longWaitingTasks(sessionId)`（`:1048`）：该会话里仍在跑、累计等待过阈值的任务，`{task_id, waited_ms, timed_out_waits, command}`，最长的在前 |
| execution.ts `:83-91`、`:315-410` | 状态机。`longWaitPublished` 记 live 表实际收到的最后一份报告，`longWaitSetAside` 记被搁置的会话，`taskControlCalls` 记每个 `task_control` 调用是不是 `wait`，`publishLongWait` 发事件 |
| execution.ts 的钩子 | `trackLongWait`（挂在 `updateLiveEvent`，`:806`）：`task_control wait` 发起时把搁置的标签放回（`:380`），它的 `tool_result` 到来时重算；`task_control` 的其他动作（`list` / `read` / `cancel`）不改变标签（`:393`）；任何非 `task_control` 的工具调用、回合结束（completed / failed / cancelled）则搁置。`taskChanged`（`:308-311`）：任务变化时重算，结束的任务把它的等待带走。泵的送达点（`:505-511`）与 resync 分支（`:526-527`）。会话释放时清掉记录（`:1466`、`:1503`） |
| runtime-protocol.ts `:257` | `OBSERVE_EVENTS` 加 `long_wait_changed` |
| [live-sessions.ts](../runtime/src/client/live-sessions.ts) `:11-17`、`:32`、`:233-243` | `LiveLongWaitState`；`LiveSessionEntry.longWait?: … \| null`；`event()` 加一个分支：回合不在 running 就当迟到的报告丢掉，内容没变就不 `changed()`，不改 `updatedAt`。回合结束（`:264`）、`settle`（`:175`）、`reset`（`:163`）清空 |
| worker.ts `:195-200`、`:252` | `longWaitMs` 选项与 `RIND_LONG_WAIT_MS` |
| agent-management [projection.ts](../agent-management/src/projection.ts) `:8` | 类型 `LiveSession` 加可选字段 `longWait`。[service.ts](../agent-management/src/service.ts) `:561` 已把 live 表原样放进快照，[ipc.ts](../agent-management/src/ipc.ts) `:173-177` 已收 `sessions_changed`，`:181` 的对账触发清单不含这个事件，都不用改 |
| frontend-cli [agents-model.js](../frontend-cli/lib/agents-model.js) | `longWaitOf`（`:48`）、`waitLabel`（`:54`）。`teamSessions`（`:117`）给会话挂 `longWait`；`sessionRow`（`:135-139`）、成员行（`:195-199`）、`backgroundRows`（`:559`，取值在 `:570-574`）只在 `status === "Working"` 时带出去。`onlyWaiting`（`:291-299`）；`teamSummary`（`:301-308`）的 `working` 排除「只是在等」的成员，新增 `waiting` |
| frontend-cli [agents-view.js](../frontend-cli/lib/agents-view.js) | `WAIT_GLYPH`、`waiting`、`waitWord`（`:29-31`）；成员行、会话行、Background 行的字形与右列（`:74`、`:82-83`、`:95`、`:101`、`:110`、`:137-138`） |
| frontend-cli [agents-detail.js](../frontend-cli/lib/agents-detail.js) | 状态行、`Waiting` 事实、一句提示（`:14-17`；用在成员 `:77-92`、会话 `:111-114`、live 行 `:127-135`） |
| frontend-cli [agents-keys.js](../frontend-cli/lib/agents-keys.js) `:36` | 图例加一行 `◔` |

不改的：`session/replay`、agent-management 的 `ipc.ts` / `service.ts` / `model.ts`、`background_wait`、顶栏、Inbox、Manager 页与 Independent 页的行（`managerRows`、`independentRows`）。

刷新节奏（按实现）：

- 跨阈值时发一次；之后每次超时的等待结束发一次，间隔就是一跳（最长 5 分钟）；清除时发一次空报告。
- 同一会话同时只排队一份，新报告替换旧的（`queueTaskEvent` 的键是 `${sessionId}:long_wait_changed`，`:465`），live 表不会被告知一个离开时已经过期的状态。
- `longWaitPublished` 在泵里送达时才更新（`:505-511`）。队列满 128 条被挤掉的报告，由既有的 resync 分支补发（`:526-527`）；resync 分支只在队列为空时运行，不会循环。
- 每次是一个事件；agent-management 不因此对账。阈值以下，这条通路什么都不发（`:339`：没有已发布的、没有在路上的、也没有要显示的，直接返回）。

清除规则（按实现）：

- 会话里出现任何非 `task_control` 的工具调用，就清掉，搁置到这个会话下一次 `task_control wait`。
- `task_control` 里不是 `wait` 的动作（`list` / `read` / `cancel`）不改变标签：清着的不会被它找回来，显示着的也不会被它清掉。进程没见过请求记录的调用按 `wait` 处理，宁可多显示一次，也不让长等待因为漏了一个事件而被藏住。
- `wait` 一发起就把搁置的标签放回，因为从这一刻到结果到来，回合确实在等；结果到来时按新的累计重算。
- 回合结束（completed / failed / cancelled）清掉。
- 任务结束，它的等待随之消失；会话里再没有过阈值的任务就清空。
- 两跳之间显示的分钟数不走动，最多滞后一跳。

界面效果见第 6 节。

### 5.3 档 2：给出口

未实现。2026-12-17 备案：设计讨论了一轮，记在这里；同日决定档 1 上线、档 2 留档不做（第 8 节已定第 14、15 条）。目的不变：过阈值后告诉模型真相，再给一个带期限的动作，让它把任务原地换到 `on_exit`。模型不调用，就和现在完全一样。

来历：

- 「让模型把任务换成 `on_exit`」是本文第一版（2026-12-16，`5ea1765e`）随档 1 一起提出的三档方案里的第二档。它不是上游已有的功能，也不是生产提出的新需求，是从第 3 节的根因推出来的：任务放错了地方。
- 「期限」来自 2026-12-17 讨论时用户指出的洞：任务有 bug 一直不退出，换成 `on_exit` 之后就是一个在后台长期存在、自己不会退出的任务。

现状（2026-12-17 只读核查，未改文件）：

1. **后台任务默认没有期限。** `bash` 的 `timeout_ms` 默认 `null`（[shell-tools.ts](../runtime/src/infrastructure/tools/shell-tools.ts) `:1854`），为 `null` 时不挂定时器（`:916-925`）。期限只能在启动时给，启动后没有改它的入口。
2. **不退出的任务很少，但确实有。** 扫描时间 2026-12-17 14:22（UTC+8）：会话名 ≥ `20261001` 且有 `tasks.jsonl` 的 7,895 个会话，共 328,207 个任务（`on_exit` 325,732、`manual` 2,475），其中转到后台的 25,498 个。转到后台的任务里，到期被 `timeout_ms` 终止的 1,982 个（`on_exit` 1,835、`manual` 147）；设了期限但没到期就结束的任务从日志里认不出来，因为期限不落盘。日志里最后一条仍是 `running` 的 7 个，其中进程确实还活着的 3 个：`on_exit` 1 个（0.3 小时）；`manual` 2 个（约 66.7 小时；同日早一次核查确认它们是 12-14 晚启动的，从没被 `wait` 过）。口径见第 9 节。
3. **一个不退出的 `on_exit` 任务，今天只有四条路能停**：任务自己退出；人去 Background 页停它或打断；请求被放弃（`closeRequest`，`:1290-1297`）；Runtime 关闭（`close`，`:1316`）。期限只对启动时设了 `timeout_ms` 的任务生效。
4. **任务结束时通知模型的机制是现成的。** `save()` 在状态进入终态时写 `event_id`（`:1173-1175`）。`pendingNotification` 要求是 `on_exit`、已转后台、已提交、未送达，并且**不是 `cancelled`**（[context-manager.ts](../runtime/src/application/context-manager.ts) `:3309-3317`）。`deliver()` 把这些任务写成一条 `role: "user"` 的 `<runtime_notification kind="task_completed">` 消息，按 `event_id` 去重，然后跑一个续跑回合（`:3455-3501`）。没有「任务还在跑也能叫醒」的机制。
5. **现有的期限到期就是「先终止、再通知」。** 定时器到期调用 `terminateRecord(record, "timed_out", "Runtime deadline exceeded (N ms)")`（shell-tools.ts `:916-925`），终止后走第 4 条的通路。生产里 1,835 个被期限终止的 `on_exit` 后台任务，1,832 个的结果标记为已送达。
6. **`on_exit` 的自动续跑按请求过滤。** `backgroundWait` 只认 `request_id` 等于当前 scope 的任务（[execution.ts](../runtime/src/server/execution.ts) `:420-430`），续跑前的检查同样（`:954-958`）。`task_control` 的四个动作则对本会话的任何任务可用，只检查任务属于本会话（shell-tools.ts `:996-997`）。`_request_id` 对所有工具调用通用注入（[tool-processor.ts](../runtime/src/application/tool-processor.ts) `:779-790`），但 `task_control` 的 handler 现在不把它传下去（shell-tools.ts `:1906-1919`）。
7. **没有「延长」这个概念。** 同一笔 `bash` 调用重复发，返回的是同一个任务，不重开、不改期限（shell-tools.ts `:633-660`）。
8. **换车道并结束回合之后，页面上是 `↻`，不是 `◔`。** 成员显示 `↻ Running a job`（[projection.ts](../agent-management/src/projection.ts) `:11`、[agents-model.js](../frontend-cli/lib/agents-model.js) `:15`、`:27`、`:36`）；团队行尾的 `● N` 不数它，`working` 只数状态是 `Working` 的成员（`:306`）；顶栏的 `● N Working` 仍然数它（`runningCount`，`:548-554`）；详情栏显示「任务名 · continues by itself」（[agents-detail.js](../frontend-cli/lib/agents-detail.js) `:50-54`）。

已定（2026-12-17，用户）：

1. **堵这个洞用「给 `watch` 加期限」。** 另一个办法（不换车道，把 `manual` 每跳的上限从 5 分钟拉长）不采用。它的事实留档：`332f89fe` 的提交说明写明等待是事件驱动的、阻塞时不花任何东西、每 10 秒有一次进度事件、可以打断，所以拉长每跳在机制上可行；5 分钟这个上限的由来没有找到依据。
2. **期限由模型报，单个期限最长 6 小时。** 任务没完成，模型可以续跑，但不能无限时间留在后台。
3. **到期终止，终止后通知模型**，让它知道并处理。不另写「不终止、只叫醒」的机制：那要在所有 `on_exit` 任务共用的 `deliver()` 里加分支，再加一套独立的通知标记，风险落在全部叫醒上。
4. **期限不显示在页面上。**
5. **先备案，先做档 1。** 档 2 做不做、何时做另行决定。同日稍后定下：档 1 上线，档 2 留档不做（第 8 节已定第 14、15 条）。

设计（作者的建议；除了上面五条，都待用户确认）：

- **谁能被 `watch`**：同时满足四条。累计等待过了阈值（`wait_timed_out_ms` 达到 `LONG_WAIT_MS`）；仍在跑；`notify` 是 `manual`；是本请求启动的任务（`record.request_id` 等于本次调用的 `_request_id`）。不满足的调用返回错误，任务不变。
  - 过阈值的门槛让误用碰不到服务、监视器，它们不会被等上 60 分钟；它也让「一开始就是 `on_exit` 的任务能不能 `watch`」不需要再定。
  - 按请求限制比第一版写的「本回合」更严。理由是上面第 6 条：上一请求留下的任务换了车道之后怎么续跑，没有核实过；这条限制让它不会发生。
- **`watch` 做什么**：把 `record.notify` 改成 `"on_exit"`，`save(record, { notify: "on_exit", lane_switched: true, … })`，挂一个到期定时器。落盘的字段是 `lane_switched`、`watch_timeout_ms`、`watch_deadline_at`，名字实现时定。
  - 为什么改一个字段就够：唤醒路径的闸门全部读 `record.notify`，换车道后自动生效，不用新写唤醒逻辑。闸门清单：context-manager.ts `:3315`、execution.ts `:424`、`:570`、`:713`、[turn-runner.ts](../runtime/src/core/turn-runner.ts) `:1231`、shell-tools.ts `:1019-1021`。
- **期限**：必填。从调用 `watch` 那一刻起算。下限 60 秒，防止手滑报成 1 秒；上限 6 小时，是设置项。
- **同一个任务只定一次期限**：第二次 `watch` 不延长，只把现有期限告诉模型。「续跑」指被终止之后重新启动一个新任务，那时重新报期限。不这样定，模型一遍遍调 `watch` 就能把任务一直留在后台。
- **到期**：调用 `terminateRecord(record, "timed_out", …)`，终止进程树，状态记 `timed_out`，原因写明是它自己报的期限到了。不能记 `cancelled`，记成它就不触发通知（上面第 4 条）。任务自带的 `timeout_ms` 期限和 `watch` 期限并存时，先到的生效：`terminateRecord` 把先到的状态写进 `termination_status`，后来的不覆盖（shell-tools.ts `:1546-1551`）。
- **通知**：不新写。终止后 `save()` 写 `event_id`，`deliver()` 按现有通路写一条 `task_completed` 通知并续跑。终止那一刻模型正 `wait` 着这个任务的话，它直接从 `wait` 的返回里拿到结果。
- **返回给模型的**：`watch` 的结果里说明已换成 `on_exit`、期限到什么时候、现在可以结束回合。
- **换车道之后**：`on_exit` 的预算规则生效，再超时 2 次等待被拒，要求结束回合，此时是真话。
- **过阈值的那句话**：`manual` 且过阈值时，往这次 `wait` 结果的 `meta` 里放 `long_wait`；`projectShellForModel`（[result-normalizer.ts](../runtime/src/infrastructure/persistence/result-normalizer.ts) `:329-335`）仅当它存在时追加一句（见下）。这打破档 1「模型什么都看不到」，是有意的。
- **页面**：换车道成功后，该任务不再计入长等待，因为它是 `on_exit` 了，回合不再被它占着。`watch` 在清除规则（5.2）里按「不是 `wait` 的 `task_control` 动作」处理，不改变标签。回合结束后成员是 `↻ Running a job`。期限不显示。

改动位置：

| 位置 | 改什么 |
|---|---|
| shell-tools.ts `taskControl`（`:929-1042`） | 新分支 `action === "watch"`：条件检查、换车道、落盘、挂到期定时器 |
| shell-tools.ts `task_control` 的定义（`:1878-1920`） | `action` 枚举加 `"watch"`，加参数 `timeout_ms`，描述加两句；handler 加传 `_request_id`（`:1906-1919`） |
| shell-tools.ts wait 分支（`:1041` 之后） | `manual` 且过阈值时，往 `meta` 里放 `long_wait` |
| result-normalizer.ts `projectShellForModel`（`:329-335`） | 仅当 `meta.long_wait` 存在时追加一句 |
| shell-tools.ts `longWaitingTasks`（`:1048`） | 已换成 `on_exit` 的任务不再列出；按车道还是按 `lane_switched` 过滤，实现时定 |
| execution.ts `trackLongWait`（`:364-404`） | `watch` 按「不是 `wait` 的 `task_control` 动作」处理，现有代码已经如此，只需要测试钉住 |

过阈值后追加的那句话（草案，替代第一版）：

> You have waited 1h05 on this task over 13 timed-out waits. It was started with notify=manual, so it will not resume this session by itself. To be resumed when it exits, call task_control (action watch, task_id X, timeout_ms N; at most 21600000, and the task is terminated when that time runs out) and end your turn. You can also keep waiting as before.

模型在期限到了的时候收到的那条通知（按现有格式；字段取自 `taskReference` 和 `deliver()`）：

```
<runtime_notification kind="task_completed">
{"facts":[{"task_id":"task_…","status":"timed_out","notify":"on_exit","origin_tool_call_id":"…","event_id":"task_…:1",
           "exit_code":…,"elapsed_ms":…,"reason":"Watch deadline exceeded (21600000 ms): …",
           "output_path":…,"output_incomplete":false}],
 "untrusted_process_output":[{"task_id":"task_…","stdout":"…末尾 2000 字…","stderr":"…"}]}
</runtime_notification>
```

模型由此知道三件事：任务没跑完；是因为超过了它自己报的期限被终止的；输出末尾是什么。之后它可以重跑并报更长的期限、放弃并报告，或者做别的。

工具说明的变化（待用户决定）：`task_control` 的说明每个请求都发给模型（shell-tools.ts `:1881-1905`），现在的动作是 `list`、`read`、`wait`、`cancel`，`wait_ms` 是 1000..300000、默认 30000。档 2 要加三样：

- `action` 的枚举多一个 `watch`。
- 多一个参数 `timeout_ms`（整数，60000..21600000，`watch` 必填）。
- 描述多两句（草案）：`watch switches a task you have waited an hour on to notify=on_exit and bounds it: it is terminated when timeout_ms runs out. Watch: {action:"watch",task_id:"...",timeout_ms:3600000}.`

这份说明所有会话的模型都看得到，所以它是全局可见的 schema 变化，和第 4 节否掉的三处改法是同一类。模型不调 `watch`，行为就不变。

保证了的和没保证的：

- **保证了**：每个被看护的任务最晚在模型报的期限（不超过 6 小时）被终止，不会无限留在后台；正常情况下终止后模型一定收到通知。
- **没保证**：重跑多少次。每次重跑是一个新任务，和旧任务没有关联，系统数不了。作者建议先不设上限，上线后看数据再定；每一轮人都看得见（`↻`），也停得了。

风险，按重要程度：

1. **所有会话的模型都会看到改过的工具说明。** 最具体的坏情况是对服务、监视器误调 `watch`，到期限服务被终止。「等够 60 分钟才能 `watch`」这条门槛就是为它设的。
2. **真模型会怎么用它，现在测不出来**：会不会调、期限报多长、被终止后重跑还是放弃。测试里的假模型回答不了。
3. **误杀。** 期限报短了，正常的作业被终止，进度作废。第 2 节里那两个任务的寿命是 150 分钟和 90 分钟，等满 60 分钟后最多还要 90 分钟；上限 6 小时，提示里要求把时间给足，正常不太会碰到。
4. **重跑没有上限。**
5. **打破档 1「模型什么都看不到」的承诺。** 过阈值后每次超时的 `wait` 结果多一句话；上线后复扫时，等待的分布可能因此改变。
6. **实现上的坑**，都在新写的代码里：状态记 `timed_out`；和任务自带的期限并存；只允许本请求的任务。共用的投递路径 `deliver()` 不动。

实现时的测试计划，都走真实入口（AGENTS.md 第 6 条）：

1. **监督器级，真进程**（`shell-and-tasks.test.js` 的写法）：`watch` 换车道并落盘三个字段；到期后进程树被杀、状态 `timed_out`、原因文案对；与任务自带的 `timeout_ms` 并存时先到的生效；第二次 `watch` 不延长；没过阈值的、不是本请求的、已结束的任务都被拒，任务不变。
2. **真实共享宿主端到端**（`long-wait-observe.test.js` 的写法）：模型过阈值后调 `watch` 并结束回合，请求保持、会话不算空闲；任务自然结束，模型收到 `task_completed` 通知；任务不退出，到期被终止，模型收到的通知里 `status` 是 `timed_out`；模型收到的其余请求里没有多余的字段。
3. **三段接起来的全链路**（`agents-long-wait-e2e.test.js` 的 harness）：换车道前页面是 `◔ Waiting`，回合结束后是 `↻ Running a job`，页面上没有期限。
4. **变异验证**：把 `timed_out` 改成 `cancelled`（通知必须消失，测试变红）；去掉按请求的过滤；去掉过阈值的门槛；让第二次 `watch` 延长期限。

收益估计（只是量级）：被等 ≥60 分钟的 14 个任务合计 22.9 小时（补扫于 2026-12-16 12:22，占该车道 120 小时等待时长的 19.1%），其中超出 60 分钟的部分是 8.9 小时。按 60 分钟阈值，约 14 小时仍是忙等，约 8.9 小时变成零交互；按现在 300 s 一跳计，样本期内合计少约 107 次往返（8.9 × 12）。只计超时的等待是 8.7 小时、约 104 次，量级不变。

更正：2026-12-17 的讨论里说过「档 2 和拉长每跳只差往返次数」，不准确。换车道并结束回合之后，成员显示的是 `↻ Running a job`，不是 `Working ◔`。

### 5.4 档 3：自动兜底

未实现。在共用底座的 wait 分支里，`manual` 且累计等待过阈值且没换过，就执行和 `watch` 相同的切换。没有 schema 变化，没有文案变化；现有的「or end your turn and rely on notify=on_exit」从这一刻起变成真话。

待定：换车道后预算规则是否生效。生效则过阈值后约 10 分钟等待被拒，但有唤醒保证；豁免则等待永不被拒，只是多了一条安全出口，需要多一个标记字段。

期限带来的新问题（2026-12-17）：档 2 把期限定在 `watch` 上之后，档 3 的自动切换没有模型来报期限。期限取什么，随档 2 一起定。

## 6. 档 1 的界面效果

落点一句话：**只报告，不介入**。阈值以下，界面上没有任何痕迹；过了阈值，成员行和会话行把 `● Working` 换成 `◔ Waiting 1h00`，其余能不动就不动。不拒绝、不打断、不改等待的长度；要不要进去，由人决定。

六项决定（2026-12-16 拍板）：

| # | 问题 | 决定 |
|---|---|---|
| 1 | 阈值 | 60 分钟。300 s 一跳，即第 12 跳末尾 |
| 2 | 名称与字形 | `Waiting` + `◔`，色调 `notice` |
| 3 | 顶栏加不加 `◔ N Waiting` | 不加 |
| 4 | Inbox 列不列过阈值的成员 | 不列。Inbox 的语义是「等你」，这时成员并不等你 |
| 5 | 左侧栏团队行加不加 `◔ N` | 不加 |
| 6 | 团队行尾的 `● N` 数不数「只是在等」的成员 | 不数：`● 3` → `● 2` |

「只是在等」的判定（`onlyWaiting`，agents-model.js `:291-299`）：成员状态是 `Working`，它所有在跑的回合都是长等待，并且没有尚未被 Runtime 报告的 starting / running run。一个成员在一个会话里等、在另一个会话里干活，就算在工作。

下面是仓库里真实的 `frontend-cli/lib`（即这次提交的代码）用 `renderAgents` 在 130 列下渲染的结果。团队、成员和时间是按 2026-12-15 当晚情形构造的示例，不是当晚的截图：三个成员各一个任务，eval 和 eng-qa 都在 5 分钟一跳地等 round-5 上线，eval 从 19:20 等起，eng-qa 从 20:00 等起。每行文字取自渲染输出，只按区域（顶栏 / 左侧栏 / 主区 / 右侧面板）重新分组，`·` 是分组分隔；顶栏里面包屑与状态之间的空白做了压缩。

| 位置 | 现在 | 档 1 之后 |
|---|---|---|
| 顶栏 | `● 3 Working  ● Connected` | 不变 |
| 左侧栏 › Inbox | 无条目 | 不变。列表仍写「Nothing needs you right now」 |
| 左侧栏 › Background | `● 3` | 不变。它数的是还在跑的会话 |
| 左侧栏 › 团队行 | `› ● ResearchDesk  ● 3` | `› ● ResearchDesk  ● 2`。行首字形不变；行尾 `● N` 不再数「只是在等」的成员（决定 6） |
| 主区 › 成员行 | `eval    Eval  ● Working · 1 task` | `eval    Eval  ◔ Waiting 1h00 · 1 task` |
| 主区 › 会话行 | `● Run v1 acceptance once round-5 is live   Working    1h` | `◔ Run v1 acceptance once round-5 is li…   Waiting 1h00    1h`。末尾的 `1h` 仍是会话已运行时长 |
| 主区 › Tasks 标签 | — | 不变 |
| 右侧面板（选中该成员或该会话） | `● Working` | `◔ Waiting 1h50`；不加 callout；事实多一条 `Waiting`（第一行是超时了几跳，后面是命令）；一句提示「Rind only reports this and does not step in.」 |
| 左侧栏 › Background 页 | `● eval — Task: … · 2h` | `◔ eval — Task: … Waiting 1h50 · 2h` |
| 帮助（`?`） | — | Status 一组多一行 `◔  Waiting on a task; resumes by itself` |
| Manager 页、Independent 页 | `● Working` | 不变 |

动态过程：

1. 同一任务累计等待满 60 分钟（300 s 一跳，第 12 跳末尾；本例 20:20），运行时发一次 `long_wait_changed`，成员行和会话行同时变成 `◔ Waiting 1h00`，团队行尾 `● 3` 变 `● 2`。
2. 之后每一跳结束再发一次，数字跟着走：`1h00` → `1h50`（21:10）。两跳之间数字不动。
3. 成员转去干别的（任何非 `task_control` 的工具调用）、回合结束或任务结束，运行时发一次空报告，行回到 `● Working` 或 `· Idle`，团队行的数字跟着回来。
4. 想介入的时候：选中会话行按 Enter 进入对话，输入一句话。输入立刻释放正在进行的 `wait`（`submitInput` → `releaseWait`，execution.ts `:1187`），成员在下一个边界读到。之后标签怎样，取决于成员做什么：转去调用别的工具就清掉（见下面「输入一句话之后」那一帧）；只是用 `task_control` 列一下任务，标签不会因此回来；直接回到 `task_control wait`，标签在它发起时就回来，结果到来时按新的累计重算。档 1 不替人做这一步。这一段现在由一条真实路径的测试核对过（第 7 节第 10 项）。

阈值前（20:15，eval 已等 55 分钟）：

```
 Agents › ResearchDesk › Organization                    ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 3
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    1h
    ├─ eng-qa  QA                                 ● Working · 1 task
    │  └─ ● Re-verify the P0 fix once round-5 is l…    Working    1h
    └─ eval    Eval                               ● Working · 1 task
       └─ ● Run v1 acceptance once round-5 is live     Working    1h
```

跨过阈值（20:20，第 12 跳结束）：

```
 Agents › ResearchDesk › Organization                    ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 2
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    1h
    ├─ eng-qa  QA                                 ● Working · 1 task
    │  └─ ● Re-verify the P0 fix once round-5 is l…    Working    1h
    └─ eval    Eval                          ◔ Waiting 1h00 · 1 task
       └─ ◔ Run v1 acceptance once round-5 is li… Waiting 1h00    1h
```

一小时五十分钟后（21:10，eng-qa 也过了阈值）：

```
 Agents › ResearchDesk › Organization                    ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 1
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    2h
    ├─ eng-qa  QA                            ◔ Waiting 1h10 · 1 task
    │  └─ ◔ Re-verify the P0 fix once round-5 is… Waiting 1h10    2h
    └─ eval    Eval                          ◔ Waiting 1h50 · 1 task
       └─ ◔ Run v1 acceptance once round-5 is li… Waiting 1h50    2h
```

同一时刻的右侧面板（选中 eval 的成员行，面板宽 33 列）：

```
eval
Eval
◔ Waiting 1h50
Task
  Run v1 acceptance once round-5
  is live
  Working
Waiting
  22 timed-out waits
  python3 wait_r3_gate.py
  --bound-min 150
Folder
  /w/eval
Team
  1 conversation
Rind only reports this and does
not step in. Join the
conversation to watch or step
in.
```

选中 eval 的会话行：

```
Run v1 acceptance once round-5
is live
eval · ResearchDesk
◔ Waiting 1h50 · 2h
Task
  Run v1 acceptance once round-5
  is live
Waiting
  22 timed-out waits
  python3 wait_r3_gate.py
  --bound-min 150
Session
  r-eval
Rind only reports this and does
not step in. Join the
conversation to watch or step
in.
```

输入一句话之后（21:12，eval 读到输入，转去调用别的工具）：

```
 Agents › ResearchDesk › Organization                    ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 2
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    2h
    ├─ eng-qa  QA                            ◔ Waiting 1h12 · 1 task
    │  └─ ◔ Re-verify the P0 fix once round-5 is… Waiting 1h12    2h
    └─ eval    Eval                               ● Working · 1 task
       └─ ● Run v1 acceptance once round-5 is live     Working    2h
```

成员交回之后（21:25，eval 的回合结束）：

```
 Agents › ResearchDesk › Organization                    ● 2 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 2
 ─ TEAMS · 1 ────────────────
 › ● ResearchDesk         ● 1
   + New team
  ·
   Organization   Tasks 3
  › eng-ops    Leader                             ● Working · 1 task
    ├─ ● Watch the upgrade rollout                     Working    2h
    ├─ eng-qa  QA                            ◔ Waiting 1h25 · 1 task
    │  └─ ◔ Re-verify the P0 fix once round-5 is… Waiting 1h25    2h
    └─ eval    Eval                                    Idle · 1 task
       └─ · Run v1 acceptance once round-5 is live        Idle    2h
```

左侧栏 › Background 页（21:10）：

```
 Agents › Background                                     ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
 › ● Background           ● 3
 ─ TEAMS · 1 ────────────────
   ● ResearchDesk         ● 1
   + New team
  ·
  ─ RUNNING NOW · 3 ────────────────────────────────────────────────
    ● eng-ops — Task: Watch the upgrade rollout   ResearchDesk ·  2h
    ◔ eng-qa — Task: Re-verify th… Waiting 1h10 · ResearchDesk ·  1h
  › ◔ eval — Task: Run v1 accepta… Waiting 1h50 · ResearchDesk ·  2h
  ─ SERVICES ───────────────────────────────────────────────────────
    ● Agents management                             pid 4310 · up 2h
    ● Shared Runtime                    pid 4318 · up 2h · 3 running
    [ Stop all agents… ]  S
```

左侧栏 › Inbox 页（21:10）：两个成员都在长等待，Inbox 里什么都没有。

```
 Agents › Inbox                                          ● 3 Working  ● Connected
   ◆ Manager
   ◇ Independent
   ● Background           ● 3
 ─ TEAMS · 1 ────────────────
   ● ResearchDesk         ● 1
   + New team
  ·
      Nothing needs you right now
```

帮助（按 `?`，节选左栏 Status 一组）：

```
│ Status
│  !          Needs you
│  ●          Working
│  ◔          Waiting on a task; resumes by itself
│  ↻          Running a job; resumes by itself
│  ⋯          Delegated to its members
│  ◦          Queued
│  ?          Unconfirmed: check it stopped
│  ○          Open on a screen
│  ·          Idle
```

主区不足 90 列时（`DETAIL_AT`，agents-view.js `:13`），右侧面板显示在列表下方；行上的 `◔ Waiting 1h50` 不变。树宽不足 56 列时 `Working` 本来就只画 `●`，`Waiting` 同样只画 `◔`。

连带效果（需要知道；2026-12-16 已接受，见第 8 节）：

- 顶栏的 `● 3 Working` 不随团队行变。顶栏自己数 `memberships.status === "Working"`（agents-view.js `:380`），不读 `teamSummary`，而状态值一直是 `Working`。于是帧 B 里顶栏是 `● 3 Working`，团队行是 `● 2`：前者答「多少成员还在回合里」，后者答「多少成员在干活」。
- `teamSummary` 多了一个 `waiting` 计数，界面上不显示。唯一会列出 `working` 的是团队面板的 `Members` 行，而那个面板在生产界面里到不了（`view.entries` 只来自 `entriesFor`，里面没有团队行），往那里加等待数只在测试里看得到，所以 2026-12-16 决定不显示它。这个计数只用于核对团队行的 `● N`。

已知限制：

- 计数只在内存里。Runtime 重启后从零开始；任务记录不落盘，`tasks.jsonl` 没有新字段。
- `session/replay` 不带 `long_wait_changed`。晚加入的观察者要等下一跳（最长 5 分钟）才看到。
- 分钟数在两跳之间不走动，最多滞后一跳。
- 成员行取该成员所有会话里最长的一个等待；一个成员同时在几个会话里等，只显示最长的那个。
- 第 2 节的「≥60 分钟」是 14 个任务，那是扫描口径：所有 `wait` 调用的时长之和，含最后等到结果的那一次。运行时只累计超时的等待（`return_reason === "yield_timeout"`）。按这个口径重扫（第 9 节），14 个任务全部过线：超时等待合计 22.7 小时，其余 0.2 小时是因任务结束而返回的等待。触发集就是这 14 个。

## 7. 验证

已做的（2026-12-16，全部走真实入口）：

1. **真实共享宿主端到端**（[long-wait-observe.test.js](../runtime/test/long-wait-observe.test.js)）：真 `RuntimeWorker`、真 socket 观察者、`rind/session/deliver` 投递，会话没有任何窗口打开；`RIND_LONG_WAIT_MS=1500`，让真实的 1 s 等待在第二跳跨过阈值。
   - 阈值以下：一次超时的等待，零报告；`sessions_changed` 里的条目从不带 `longWait`。
   - 跨阈值：报告形状 `[[2],[3],[]]`，即第二次超时等待后报告，第三次后刷新，回合结束时的那份清空；live 表在回合 `running` 时带着它，回合 `idle` 后为空。
   - 回合转去干别的：`[[2],[]]`，清空发生在回合结束之前 800 ms 以上。
   - 转去干别的之后用 `task_control list` 列任务：仍是 `[[2],[]]`。清空属于那次别的工具调用，早于模型决定列任务的那个请求；`list` 的结果没有把标签找回来。
   - 转去干别的之后再次 `wait`：`[[2],[],[2],[3],[]]`。第三个报告在模型决定再次等待的请求之后 700 ms 以内到达（这一跳本身 1000 ms），第四个报告与这次 `wait` 的结果同步。
   - 模型什么都没被告知：fixture 收到的全部请求里没有 `long_wait`、`waited_ms`、`timed_out_waits`、`wait_timed_out`。
2. **真实进程的监督器级测试**（`shell-and-tasks.test.js`）：两条车道的超时等待按任务累加，过阈值才报告；`wait` 的返回和落盘的内容不变。
3. **live 表**（`live-sessions.test.js`）：`long_wait_changed` 的分支与清理时机；`long_wait_changed` 加进了「每个 createLiveSessions 会响应的事件都是 observer 事件」那条既有测试的清单。
4. **变异验证**（三次，各自让第 1 项的真实路径测试变红）：拿掉 `OBSERVE_EVENTS` 里的 `long_wait_changed`；让任意 `task_control` 的结果都触发重算；去掉「`wait` 发起时放回标签」。
5. **agent-management**：没有逻辑改动，只加了一个可选类型字段。现有用例 127 项，126 过；失败的那条（`rind.test.js:273`，「a leader conversation delegates work and the delivery returns as its own turn」）在改动前的基线里就是失败的，与 live 表无关。
6. **frontend-cli**（[agents-long-wait.test.js](../frontend-cli/test/agents-long-wait.test.js)，10 项）：阈值以下逐字不变，空报告和缺字段都回到原样；跨阈值后成员行、会话行、Background 行带 `longWait`，状态值与排序不变，`STATUS_FILTERS` 里没有 `Waiting`；团队行的 `● N` 排除「只是在等」的成员，其余字段逐项不变；Inbox 列表与整页逐字不变；顶栏逐字节不变；四种宽度（40 / 52 / 60 / 84 列）不越界；详情面板与图例；在 120 列终端给面板的宽度（29 格）下，计数独占一行、完整显示，长命令跟在后面、末尾截断。
7. **回归数字**：runtime 181 项全过；frontend-cli 823 项，814 过、0 失败、8 取消、1 跳过（取消的 8 条是 `cli-input-actions` 里基线就有的 `cancelledByParent`，跳过的 1 条是第 9 项，默认不跑；档 1 之前的基线 802 过 + 8 取消）。
8. **三段接起来的全链路**（[agents-long-wait-e2e.test.js](../frontend-cli/test/agents-long-wait-e2e.test.js)，2 项；深度验证第 1 项）。第 1 项和第 6 项各测一段，这里把共享 Runtime、管理服务和 Agents 页面真实接在一起，没有一层是替身：真 `runAgentsPage` 跑在 harness 的虚拟终端上，管理服务是 harness 在临时 home 里起的那个，Runtime 是真的共享宿主（`RIND_LONG_WAIT_MS=1500`，模型真实的 1 s 等待在第二跳过阈值），模型是会真启动作业、真调用阻塞 `wait` 的 fixture（[fixture-provider.mjs](../runtime/test/helpers/fixture-provider.mjs)）。等了多久、何时报告，都由 Runtime 自己算。
   - **页面一直开着**：两个成员各一个任务，Watcher 在等待循环里，Builder 真干活。成员行、会话行、详情面板、Background 页画 `◔ Waiting`；顶栏、侧栏、按键提示、Inbox 不画；团队行尾是 `● 1`（只有 Builder 在干活），顶栏同期是 `● 2 Working`，Builder 结束后分别是空和 `● 1 Working`；刷新后标签还在；面板里的计数随每一跳递增；作业结束后标签消失，两个任务都是 `done`；带报告的每一份快照里，成员和会话的状态仍是 `Working`；模型收到的全部请求里没有报告字段。
   - **服务重启之后才开页面**：窗口按 agents-session.js 的真实顺序打开成员会话（`attachSession` → `sessionTools` → `session/create` → `bindSession`），留一段历史后关闭；一次 `rind send` 式的投递让会话在等待里过阈值；服务停掉再启动，Runtime 没动，对应守护进程在长等待期间被杀掉或替换。没有任何页面打开时，新服务已经知道报告、也知道成员在工作，时间早于下一次可能的新报告（一跳 6 s）；之后页面画出团队的第一帧就带 `◔`。
   - 两条各约 15 s 和 8 s。单独连跑 13 轮（最后 6 轮是提交的版本），全过，stderr 没有一行输出。
9. **慢节奏、长距离**（同一个文件的第三条，默认跳过，`RIND_LONG_WAIT_SOAK=1` 才跑；深度验证第 2 项）。第 8 项为了 15 秒跑完，阈值压到 1.5 秒、每跳 1 秒，屏幕上的等待时长从头到尾都是 `0m`，一共只走了十几跳。这一条把节奏放慢：一跳 7 秒，阈值 90 秒（第 13 跳过线），数到 120 跳，约 14 分钟，屏幕上从 `1m` 走到 `14m`。120 跳高于第 2 节里生产任务的 P99（48 次等待），是 2026-12-15 那个任务（25 次）的近五倍。用 7 秒而不是 5 秒，是为了让分钟边界有时落在跳上、有时落在两跳之间，和真实情况一样。页面、服务、Runtime 和模型都和第 8 项一样是真的，另外接了一个观察者，记下 Runtime 发出的每一份报告和到达的时刻。核对五件事：
   - **Runtime 报了什么**：第 13 跳起每跳一份，13 到 120 连续 108 份，不漏不重；每份只含这一个任务，不会越积越长；第一份报告时已等了 90 秒以上、不到 100 秒；每一跳记的时长在 7 秒到 10 秒之间；两次报告之间、等待之外的时间不超过 3 秒；最后一份把它清空。
   - **屏幕显示了什么**：108 份都到了屏幕，计数逐个加一，顺序和 Runtime 报的一致，中间没有别的东西改变过屏幕；行上的分钟数等于 Runtime 的 `waited_ms` 取整分钟；第一份报告之前屏幕上没有 `◔`；每份报告 2 秒内上屏；分钟边界既有落在跳上的，也有落在两跳之间的；作业结束后 `◔` 消失，顶栏不再有 `Working`。
   - **服务转了什么**：服务推给订阅者的计数和 Runtime 报的逐个对应；带报告的每一份快照里，成员和会话的状态都是 `Working`；报告撤回后成员是 `Idle`，任务 `done`。
   - **模型看到了什么**：模型一共等了 121 次，前 120 次每次看到的都是「命令还在运行」，第 121 次看到的是作业已结束、没有新输出，之后它报告并结束；模型收到的全部请求里没有报告字段。
   - **进程攒了什么**：在第一份报告之后、一半、结尾各量一次。页面和服务所在的进程，句柄 14 → 14 → 14，进行中的请求 0 → 0 → 0。Runtime 的宿主和 worker 两个进程的常驻内存合计，两轮分别是 117 → 136 → 136 MB 和 126 → 143 → 135 MB：前一半涨 16 到 19 MB，后一半一轮持平、一轮回落，两轮的结尾相差不到 2 MB。这个进程回收之后的堆是 10.5 → 13.9 → 19.5 MB，同一时刻测试自己留下的记录（模型的每个请求连同全部历史、每一份快照）是 0.4 → 2.4 → 6.7 MB，两者是一个量级，分不出其中有多少属于页面和服务，所以堆只记录，不作断言。
   - 连跑两轮，各 847 秒，都通过，stderr 没有输出。报告到屏幕最快 3 和 4 ms、最慢 102 和 103 ms；两次等待之间最慢的一个回合 64 和 101 ms；749 秒的等待里，等待之外一共 4.5 秒和 4.1 秒。
10. **长等待中被打断、长等待中输入一句话**（2026-12-17 补；[long-wait-observe.test.js](../runtime/test/long-wait-observe.test.js) 的第 2、3 条，live 表的断言在 `live-sessions.test.js`）。补的是下面「没做的」里复盘缺口的前两个。搭法和第 1 项一样（真实共享宿主、没人打开的会话、`rind/session/deliver` 投递、阈值 1.5 s），输入那条每跳 4 s。
    - **打断**：过阈值的报告到了之后，照管理服务的做法（[ipc.ts](../agent-management/src/ipc.ts)）向共享宿主发 `session/cancel`。观察者收到 `turn_cancelled`，清空的报告和它同一毫秒到；一次运行里它在报告之后 19 ms。再等两个多跳，没有新的报告；模型没有被再请求；会话列表里回合是 `idle`、没有 `longWait`；模型的全部请求里没有报告字段。
    - **输入一句话**：照管理服务转交一句话的做法（[rind.ts](../agent-management/src/adapters/rind.ts)）发 `rind/session/steer`。先核对三件事：Runtime 发出 `wait_released`；成员在 1000 ms 以内读到这句话（那一跳当时还剩约 3 s，等待没被释放的话要等它走完）；从输入到成员行动之间没有任何报告。第 6 节动态过程第 4 步说的就是这一段，现在是跑出来的，不是读代码写出来的。之后标签跟着成员的动作走：
      - 转去调用别的工具：形状 `[[1],[]]`。清空发生在成员读到那句话之后，不在输入的那一刻；比回合结束早 800 ms 以上（那次调用持续 1.2 s；一次运行里是 1257 ms）。
      - 直接回到 `wait`：形状 `[[1],[2],[]]`，中间没有清空。第二份报告在成员读到那句话 3500 ms 之后才到；`waited_ms` 在 7700 到 8500 之间，一次运行里是 8002，正好两跳，被释放的那一跳（约 1 s）没有计入。最后一份清空和 `turn_completed` 同时。
      - 只用 `task_control list`：形状 `[[1],[]]`。成员看到 `list` 的结果时标签还在，清空和 `turn_completed` 同时。
    - **live 表**：原来那条用例补了三处断言：`turn_cancelled` 结束回合、`turn_failed` 结束回合、`reset`，三种情况下标签都清掉。
    - **变异验证**（八次，每次只改一处，跑完还原并核对文件，各自让对应的用例变红）：回合结束只在 `turn_completed` 时清标签，打断那条等不到清空；live 表里 `turn_cancelled` 或 `turn_failed` 不再映到 `idle`，或者 `reset` 不再清标签，各自是对应的那条断言变红；`submitInput` 不再调 `releaseWait`，等不到 `wait_released`；被释放的等待也计入累计，「转去干别的」的形状多出一份 `[2]`；不是 `wait` 的 `task_control` 调用也清标签，「标签比 `list` 活得久」那条断言变红；输入本身就清标签，「直接回到 `wait`」的形状多出一份 `[]`。
    - 两条单独连跑 5 轮，全过。第 2 条一轮约 30 s。补完后的回归：runtime 全量 183 项全过（原 181 加这两条）；frontend-cli 823 项，814 过、0 失败、8 取消、1 跳过，与第 7 项的基线相同（夹具改过，第 8 项的两条重跑通过）。

深度验证第 1 项查出并修掉了一处瑕疵。详情面板的 `Waiting` 事实里，「超时了几跳」在真实宽度下显示不全。面板给一条事实的值有行数上限，旧画法是命令在前、计数在后，上限 2 行；120 列的终端里面板 29 格、值区 27 格，命令超过 27 个字符就折行，计数那一行被挤掉。本文第 6 节原先的示例里，40 个字符的 `python3 wait_r3_gate.py --bound-min 150` 正好占满 2 行，计数已经不见了，行尾的 `…` 就是截断留下的，只是文字描述没跟着看。现在计数在前、独占一行（`22 timed-out waits`，5 位数也放得下），命令跟在后面、放不下时在末尾截断，上限 3 行；第 6 节的两处面板示例已按真实渲染更新。此前的面板测试用的是 46 格宽，命令也短，所以没暴露；现在第 6 项多了一条用例，固定 120 列终端的真实宽度和真实长命令。

同一次测试的早期版本在 stderr 里间歇出现 `Cannot change a running session's execution configuration`。追到每一次配置写入之后确认不是产品问题：测试里的「窗口」用不带工具的客户端开会话，管理服务随后带着成员该有的工具来核对（`reconcile` → `session/replay`），Runtime 按设计拒绝在回合运行中改配置。真实的窗口一律先向服务要 `sessionTools` 再开会话，两边命令和参数相同，Runtime 走的是合并分支。测试已按真实顺序重写，报错不再出现。

深度验证第 2 项查出并修掉了一处测试夹具的错。夹具（[fixture-provider.mjs](../runtime/test/helpers/fixture-provider.mjs)）有一句「作业一结束，剩下的等待就不再做」，靠的是在模型收到的 `wait` 结果里找 `return_reason`。但模型看到的从来不是 Runtime 的那份结果，而是 Runtime 交给它的一层投影（`result-normalizer.ts`）：作业的输出，加上作业还在运行时的一行 `Command is still running as task …`，再没有别的。所以这个判断从来没有成立过，夹具每次都把 `LOOP=` 的次数用完。第 8 项的两条没有露出来，是因为作业一结束，剩下的 `wait` 都是立刻返回的，多花的时间很短，断言看不出来。现在夹具按「一次 `wait` 返回了、却没有那一行」来认作业已结束；第 9 项里模型恰好等了 121 次，前 120 次都带着那一行。第 1 项的观察测试用的是同一个夹具，改动后仍通过。

另外记一条调试时踩到的既有约束，给以后写这类测试的人：`task_control wait` 的 `wait_ms` 下限是 1000 毫秒（`shell-tools.ts:1753`），测试的跳长不能再短，短了每次 `wait` 都被拒绝。

没做的：

- **历史回放**没有做。按运行时口径重扫，触发集就是第 2 节的 14 个任务（口径见第 6 节）。
- **按真实节奏的长跑**没有做。第 9 项是缩到 90 秒和 7 秒的版本，跳长不是生产的 5 分钟；一跳真的阻塞 5 分钟、一个回合持续一两个小时时，Runtime 和服务是什么情况，只有按真实节奏跑才知道。2026-12-17 决定不跑（已定第 17 条）。
- **上线后复扫**（深度验证第 3 项）：P50、P90、「≥30 分钟占比」三个数不变，才算没破坏。档 1 不改模型看到的任何东西，这一条是保险，不是证明。档 1 已于 2026-12-17 20:49:14 上线（已定第 14 条）；复扫何时做由用户定，数据取上线时间点之后的。
- **2026-12-17 复盘查出的四个缺口。** 前两个当天补上了（第 10 项），下面留作记录；后两个没有补，2026-12-17 决定留档不补（已定第 16 条）。
  - **真实入口上的打断**（已补，第 10 项）。长等待中被打断（`turn_cancelled`、`turn_failed`）之后标签清掉，代码上和「回合结束」是同一行（[live-sessions.ts](../runtime/src/client/live-sessions.ts) `:264`、execution.ts `:398-400`）。在那之前，真实路径只跑过 `turn_completed`，live 表的单测也只断言了 `turn_completed` 和 `settle`。
  - **真实入口上的「输入一句话」**（已补，第 10 项）。第 6 节动态过程第 4 步那一段原先是读代码写出来的：`submitInput` 调 `releaseWait`（execution.ts `:1187`），被释放的等待返回 `released`，不计入累计（shell-tools.ts `:1032`、`:1531`），标签保持到模型的下一个动作。在那之前没有测试驱动过一次真实的输入再核对标签。这是人用这个功能时唯一会做的动作。
  - **事件队列满 128 条之后的补发分支**（execution.ts `:465-489`、`:512-528`）。它是既有的机制，runtime 的测试里没有用例走到它；长等待只在报告被挤掉时经过它。失败时的表现是标签晚一跳，最长 5 分钟。
  - **长等待期间发生上下文压缩。** 按读代码，压缩不是工具调用，只发 `context_compacted`（[turn-runner.ts](../runtime/src/core/turn-runner.ts) `:738`、`:915`、`:1653`），`trackLongWait` 和 live 表都不处理它，标签不变。没有测试。

环境说明：runtime 的 `http-proxy.test.js`「routes via HTTP_PROXY and respects NO_PROXY」在本机 shell 里会失败，原因是 shell 里有小写的 `no_proxy=127.0.0.1,localhost,::1`，而测试只清空大写的 `NO_PROXY`；在 `env -u no_proxy` 下通过。与本次改动无关。

## 8. 已定与仍待定

已定（2026-12-16）：

1. 档 1 的六项界面决定（第 6 节）。
2. 状态值保持 `Working`，不给投影加新状态；行模型只挂 `longWait` 属性，画法由渲染处决定。
3. 清除规则（5.2）：非 `task_control` 的工具调用、回合结束、任务结束都会清掉；只有 `task_control wait` 能把标签找回来，发起时放回，结果到来时重算；`task_control` 的其他动作不改变它。
4. `long_wait_changed` 进 `OBSERVE_EVENTS`。
5. 阈值的注入口：`longWaitMs` 构造选项 + `RIND_LONG_WAIT_MS`；生产不设，即 60 分钟。
6. 团队面板的 `Members` 行不显示等待数（2026-12-16）：那个面板在生产界面到不了，加上去只在测试里看得到。
7. 顶栏 `● N Working` 与团队行 `● N` 的口径不同（第 6 节「连带效果」）：接受，不改（2026-12-16）。前者答「多少成员还在回合里」，后者答「多少成员在干活」。

已定（2026-12-17）：

8. 档 2 堵洞用「给 `watch` 加期限」，不拉长 `manual` 的每跳（5.3）。
9. 期限由模型报，单个最长 6 小时；没完成可以续跑，但不能无限时间留在后台。
10. 到期终止，终止后按现有机制通知模型；不另写「不终止、只叫醒」。
11. 期限不显示在页面上。
12. 档 2 先备案，档 1 先做。
13. 复盘缺口的前两个补上：真实路径上的打断、真实路径上的「输入一句话」，加 live 表的三处断言（第 7 节第 10 项）。后两个留档不补，见第 16 条。
14. 档 1 上线，2026-12-17 完成。生产原在 `332f89fe`，比 RindTest 少 8 个提交。20:41:50 同步到 `/home/wesley/rind`（`332f89fe` → `184a414a`）；20:42:03 重建完成，`runtime/dist` 202 个文件、`agent-management/dist` 38 个文件，与 RindTest 的干净构建逐字节一致，没有孤儿文件；20:48:40 切换。当时有 2 个后台任务在跑，用户选择强制切（`rind agents stop --all`），两个任务被取消；20:49:14 新进程起来，构建号 `346c00c3…`（管理服务）、`3b5aa9c5…`（宿主）与磁盘一致，停机 33 秒。**上线时间点：2026-12-17 20:49:14（+0800）**，深度验证第 3 项的复扫以它为准。同步、重建、切换由 agent 在用户当场授权下代做，步骤记在[把正在跑的服务换到新版本](guide/restart.zh-CN.md)。
15. 档 2 留档，不做。5.3 节的设计、工具说明的变化和作者的各条建议原样留档；原先待定的「档 2 是否做」「工具说明的变化是否接受」「设计建议是否确认」三条随之了结。
16. 复盘的后两个缺口留档，不补（第 7 节「没做的」）。
17. 不按真实节奏跑长跑（第 7 节「没做的」）。

仍待定：

1. 深度验证第 3 项的复扫（第 7 节「没做的」）：何时做由用户定；数据取已定第 14 条的上线时间点（2026-12-17 20:49:14）之后的。
2. 档 3：换车道后预算规则是否生效；自动切换时期限取什么。档 2 留档不做，这两条跟着留档。

## 9. 数字复现

会话名单：会话名前 8 位 ≥ `20261001`，且 `tool_calls.jsonl` 里存在 `name === "bash"`、`args.notify === "manual"`（`args` 缺失时解析 `raw_args`）、`model_content` 匹配 `task_[0-9a-f]{32}` 的行。

每个任务：`bash` 行给出 task id 和 notify（缺省为 `on_exit`）；`task_control` 行里 `args.action === "wait"` 的时长取 `ts_end - ts_start`；最终状态取 `tasks.jsonl` 里该任务的最后一条记录。

≥60 分钟的合计等待时长来自另一次补扫（2026-12-16 12:22，UTC+8）：同样的会话名单和逐任务口径，对每个任务把 `wait` 调用的时长相加。`manual` 车道被等 ≥60 分钟的 14 个任务合计 22.9 小时，超出 60 分钟的部分 8.9 小时，最终状态完成 10、超时 2、失败 2；`on_exit` 的 9 个任务合计 16.8 小时，全部启动于 2026-12-12 或更早，全部完成。同一次扫描里 `manual` 被等 ≥30 分钟的是 33 个 / 35.7 小时 / 29.7%，与第 2 节一致。

5.3 节的现状数字来自 2026-12-17 14:22（UTC+8）的一次扫描，只读、流式读取、每个任务只留几个小字段。会话名单是名字前 8 位 ≥ `20261001` 且有 `tasks.jsonl` 的会话（7,895 个，共 1,496,318 行，没有解析不了的行）；每个任务取它最后一条记录（没有任何任务在终态之后又出现非终态的记录）；「转到后台」是 `handoff === true`；「被期限终止」是 `reason` 以 `Runtime deadline exceeded` 开头；「进程还活着」是 `/proc/<pid>` 存在，且进程启动时间与任务的 `started_at` 相差不到 15 秒。

运行时口径的数字来自 2026-12-16 14:22（UTC+8）的重扫：会话名单和逐任务口径不变，只计 `result.data.return_reason === "yield_timeout"` 的 `wait` 调用。`manual` 车道被等 ≥60 分钟的 14 个任务全部过线，超时等待合计 22.7 小时；`on_exit` 的 9 个也全部过线，但它们都早于 2026-12-15 引入的 `WAIT_TIMEOUT_BUDGET`（`332f89fe`），在那条规则下一个 `on_exit` 任务最多累计 10 分钟超时等待。

注意 `wait_ms` 上限在 2026-12-15 18:37 从 60 s 改为 300 s，次数在前后不可比，时长可比。生产在跑，重扫时数字会略有出入；`manual` 车道的重等待计数（179 / 33 / 14）在 2026-12-16 的三次扫描里一致，其中 14（22.9 小时）在 14:22 的重扫里再次一致。
