# RindTest：`rind agents stop` 不带 `--all` 时，运行时里的后台任务也算「有活在跑」（2026-12-18）

> 状态：已实现，未上线。代码、测试、文档都改了，等重启生产才生效。对应待优化问题清单第 12 条、共同问题清单第 5 节第 2 项。起草时发现的四处同类判断没有改，留给用户定，见第 9 节②。

## 1. 问题

`rind agents stop`（不带 `--all`）的约定是：没有活在跑才停；有活在跑就拒绝，而且什么都不动。实际有两条路径不数运行时里的后台任务：

- **管理服务在时**：命令把 `serviceShutdown` 发给管理服务（`agent-management/src/ipc.ts`）。服务只看自己登记的运行中 run（`workload().working`），运行时里的后台任务完全不数。
- **管理服务不在时**：命令行自己连运行时（`frontend-cli/lib/agents-commands.js` 的 `stopRuntimeAlone`），看 `runtime/info` 的 `busy`。`busy` 数的是「回合在跑」和「有会话在等 `on_exit` 任务」；`notify: "manual"` 的任务不算。清单第 12 条只写了前一处，这一处是做的时候发现的。

两条路停机的后果一样：worker 关闭时终止名下全部任务进程，任务记录写成 `cancelled`、原因 `Worker shutting down`。

打个比方：模型在一个普通会话里起了一个开发服务器，放在后台，由模型自己隔一阵去看一眼，没有哪个会话在「等」它。这时在终端敲 `rind agents stop`，rind 认为「没人干活」，把运行时停了，开发服务器跟着没了，命令还打印 `Stopped the background services.`。

## 2. 证据

只读扫描 `/home/wesley/.rind/sessions/**/tasks.jsonl`（2026-12-18，7,943 份文件，331,804 个任务，其中后台任务 25,964 个），流式读取，只保留状态、通知方式、起止时间。10-12 以来，最后一条记录是 `cancelled` / `Worker shutting down` 的后台任务共 **13 个**（10 个 `on_exit`、3 个 `manual`），落在 6 个时刻：

| 时刻（UTC，括号内为本地时间） | 主机日志里的停止原因 | 被停机杀掉的后台任务 |
| --- | --- | --- |
| 10-12 11:07（19:07） | 日志里最早的停止记录是 10-23，之前没有 | 6 个 `on_exit` |
| 10-14 05:49（13:49） | 同上 | 1 个 `on_exit` |
| 10-23 05:21（13:21） | `shutdown` | 1 个 `on_exit` |
| 11-02 08:07（16:07） | `shutdown` | 1 个 `manual` |
| 12-10 04:07（12:07） | `SIGTERM` | 2 个 `manual`、1 个 `on_exit` |
| 12-17 12:48（20:48） | `shutdown` | 1 个 `on_exit`（12-17 那次授权的重启，用户选了强制切换，见[重启指南](guide/restart.zh-CN.md)） |

这 13 个任务被停之前跑了多久：7 个不到 30 分钟，1 个 124 分钟，5 个在 303 分钟以上（303、883、1022、1157、4324）。

这份证据能说明什么、不能说明什么：

- **能说明**：停运行时确实杀过后台任务，其中 3 个是没有任何会话在等的 `manual` 任务（11-02 一个，12-10 两个）。
- **不能说明**这 13 个都该算到这个问题头上。`SIGTERM` 不是 `rind agents stop` 发的；12-17 那次是用户知情的 `--all`；主机日志分不清一次 `shutdown` 是显式停止，还是「版本不一致时自动替换」（第 9 节②）。
- 生产主机日志（`~/.rind/runtime/runtime.log`）一共 18 次停止：13 次 `SIGTERM`、4 次 `shutdown`、1 次 `superseded`、0 次 `idle_timeout`。机器上次开机是 10-15，所以这些 `SIGTERM` 不是重启机器；代码里没有给主机发 `SIGTERM` 的地方，来源不明。

磁盘上的任务记录不能拿来当判断依据：扫描时有 8 个任务的记录停在「未结束」，其中 6 个（10-13 到 12-14 起的）进程早就不在了，只是记录没写完。所以这次的判断问的是 worker 自己的进程表，不是日志。

## 3. 起因

「忙」在三个地方各算各的，而且都只认「有会话在等结果」：

- 主机的 `busyCount()`（`runtime/src/client/shared-server.ts`）：回合在跑，或有会话在等 `on_exit` 任务。
- 管理服务的 `workload().working`：管理服务登记的运行中 run。
- 命令行备用路径读的是第一种的 `busy`。

`manual` 任务是给服务器、监视进程用的（工具说明：Use notify=manual for servers/watchers），按设计永远不会唤起会话，要由模型自己去看。没有会话在等，所以三种算法都不认它。但任务进程属于 worker，worker 一停，进程就没了。

## 4. 约束：不动的东西

- `--all` 的含义不变：用户明确要全停，任务照常被终止，记录照常留痕。
- 拒绝的时候什么都不停。拿不准的时候也什么都不停。
- `serviceShutdown` 的 `ifIdle` 分支和 `restart` 分支不动。`restart` 只换管理服务，不停运行时。
- 不靠主机记事件（任务事件只发给订阅了那个会话的连接，主机看不到没开窗口的会话），也不读磁盘上的任务记录。
- 不改 `runtime/info` 的 `busy`。替换旧主机、空闲退出等好几处都读它，改它会连带改掉那些行为（那些留到第 9 节）。
- 不拉起任何进程：Worker 没起时不为这一问拉起它，主机没起时也不拉起。

## 5. 方案

### 5.1 规则

1. 新增运行时请求 `rind/tasks/running`，回答 `{ tasks: [...] }`：worker 此刻在后台跑着的任务，条件是「已转后台」且「状态不是终态」，不分 `notify`，跨所有会话。每一项和 `rind/task/list` 同形，不含 `pid` 等私有键。带参数报错。只有本机客户端能调（列进了 `localOnlyRuntimeMethods`）。
2. 主机收到这一问：Worker 已经起着的，转给 Worker；Worker 没起的，主机自己答 `{ tasks: [] }`，不拉起 Worker。
3. 问的人（管理服务、命令行）按三种结果处理：
   - 主机没在跑：算 0 个任务。
   - 主机答了：按答的个数算。
   - 主机在跑但没答上来（10 秒内没回答，或回答不是这个形状）：算「说不清」，按忙处理。
4. 管理服务的 `serviceShutdown`（不带 `stopAgents`）：管理服务手里没有 run，**并且**运行时后台任务为 0，才放行。否则回 `SERVICE_BUSY`，什么都不停。带 `stopAgents: true` 时不问，直接停。
5. 命令行备用路径同理。

### 5.2 用户看到什么

管理服务在时，拒绝的话（`SERVICE_BUSY`）：

- 只有 run：`N agent(s) is/are still working. Wait for them, or stop all agents.`（和原来逐字相同）
- 只有后台任务：`N background task(s) is/are still running. Wait for them, or stop all agents.`
- 两种都有：两句用 ` and ` 连起来。
- 运行时没答上来：`The Runtime did not say whether background tasks are still running. Nothing was stopped.`

错误详情多一个字段 `background_tasks`：个数；说不清时是 `null`。成功时（不带 `--all`）结果里带 `background_tasks: 0`；带 `--all` 时不问，结果里没有这个字段。

管理服务不在时，命令行退出码 1，文字同上（首字母大写），后面跟一句 `Run \`rind agents stop --all\` to stop them too.`；`--json` 给 `{ stopped: false, working, background_tasks }`。没有任务时（`working === 0`、任务 0 个）输出和原来逐字相同。

帮助文字改为：`stop [--all]    stop background services when idle; --all also stops running agents and background tasks`。

### 5.3 改动位置

| 位置 | 改了什么 |
| --- | --- |
| `runtime/src/protocol/runtime-protocol.ts:69`、`:139` | 方法名 `rind/tasks/running`；加进 `localOnlyRuntimeMethods` |
| `runtime/src/server/protocol.ts:69` | 常量 `RIND_TASKS_RUNNING` |
| `runtime/src/server/dispatcher.ts:451` | Worker 侧：回答 `shellTools.runningTasks()`；拒绝带参数的请求 |
| `runtime/src/infrastructure/tools/shell-tools.ts:1076`、`:1874` | `ProcessSupervisor.runningTasks()`：从进程表里取「已转后台且未终态」的记录，按 `rind/task/list` 的形状输出 |
| `runtime/src/client/shared-server.ts:526` | 主机侧：Worker 起着就转问，没起就答空；自己校验参数 |
| `runtime/src/client/shared-runtime.ts:544` | 导出 `runningBackgroundTasks()`，把「主机在不在、答没答」翻成 `{ count, unknown }`。管理服务和命令行共用这一个函数 |
| `agent-management/src/ipc.ts:389–406`、`:500` | `serviceShutdown` 停之前先问；`stillWorking()` 拼拒绝的话 |
| `frontend-cli/lib/agents-commands.js:15`、`:170–185` | 帮助文字；`stopRuntimeAlone` 停之前先问 |
| `frontend-cli/lib/agents-commands.js` 的 import | 多导入 `runningBackgroundTasks` |

### 5.4 文档同步

- [重启指南](guide/restart.zh-CN.md)：预检那一段说明了列表的第三个盲区（`background=` 不含 `manual` 任务）和换到这一版时的例外；第 4 步列出了全部三种拒绝文字。
- [Agents 管理](agents-management.zh-CN.md)：`rind agents stop` 那一段和「停止所有后台工作」那一行，写明后台任务也算、答不上来按忙处理。

## 6. 测试

都走真实入口：真的共享运行时加假模型，真的 `serviceShutdown`，真的命令行 `rind agents stop`，真的 `JsonlSessionStore` 落盘记录。后台任务用「等到文件出现才退出」的占位命令，两种 `notify` 各测一遍。

| 文件 | 测试 | 验证什么 |
| --- | --- | --- |
| `runtime/test/tasks-running.test.js` | 3 条 | 两种 `notify` 的后台任务都列出、回合内跑完的前台命令不列；字段和 `rind/task/list` 同形且没有私有键；逐个结束后变空；Worker 没起时答空且不拉起 Worker；带参数报错；主机不在算 0，主机在而答不上来算「说不清」 |
| `agent-management/test/ipc.test.js` | 3 条（其中 1 条两个子用例） | `manual`、`on_exit` 各一遍：运行时有后台任务时 `serviceShutdown` 回 `SERVICE_BUSY`、文字和 `background_tasks` 对、任务结束后同一条请求放行；`stopAgents` 停机后任务记录是 `cancelled` / `Worker shutting down`；运行时答不上来时什么都不停、`stopAgents` 仍然能停 |
| `frontend-cli/test/agents-commands.test.js` | 3 条 | 没有管理服务时：拒绝、退出码 1、文字、`--json`；任务结束后同一条命令停掉；`--all` 停掉且任务记录留痕；答不上来时什么都不停 |

测试先写、先在旧代码上跑过：不带 `--all` 的 `serviceShutdown` 对跑着后台任务的运行时直接放行（`Missing expected rejection`），问题复现。

故意弄坏，确认测试不是空测（每次弄坏后都恢复并核对过）：

- 去掉管理服务里的任务个数判断：`ipc.test.js` 里「运行时有后台任务时拒绝」那条（两个子用例）和「答不上来」那条变红，其余全绿。
- 去掉命令行里的任务个数判断：`agents-commands.test.js` 里对应的 2 条变红。
- 让运行时永远报「没有任务」：`tasks-running.test.js` 第 1 条变红。

三个包的全量（2026-12-18）：

| 包 | 条数 | 通过 | 失败 | 取消 | 跳过 |
| --- | --- | --- | --- | --- | --- |
| runtime | 191 | 189 | 0 | 0 | 2（深测，默认不跑） |
| agent-management | 132 | 131 | 1 | 0 | 0 |
| frontend-cli | 826 | 817 | 0 | 8 | 1 |

两处不是这次改动引起的，但如实记下：

- `agent-management/test/rind.test.js`「a leader conversation delegates work and the delivery returns as its own turn」失败，报 `environment context missing Git Repository status`。
- `frontend-cli/test/cli-input-actions.test.js` 12 条里 8 条被取消，报 `Promise resolution is still pending but the event loop has already resolved`。

这两处单独重跑 3 次结果都一样；在这次改动之前的提交上也是一样（另开临时目录检出 `587ffb5d`，即第 1 项之前，和 `9b9c9bfa` 各跑一遍）。原因没有查，不在这次范围。

## 7. 上线

- 涉及 runtime 和 agent-management（要构建），以及 frontend-cli（纯 JS，不用构建）。和[第 1 项](REQ-20261218-Clamp-Wait-Range.zh-CN.md)一起。
- **这次切换本身不受这个修复保护。** 重启指南第 4 步跑的是新命令行，但那一刻管理服务和主机还是旧代码，做决定的仍是旧服务，它不数后台任务。所以切换之前要另外核对一次：任务记录未结束、并且进程还在的，才算在跑。2026-12-18 中午核对的结果是 2 个，都是 `on_exit`（本地 09:22 和 11:25 起），没有 `manual` 的。到切换时要重新核对。
- 构建之后、停机之前不要运行任何 `rind` 命令，不只是开会话窗口——这一条对早于 2026-12-21 的客户端成立：`rind run`、`rind agents`、改名都会检查版本，旧主机不忙、没有窗口连着时就会被替换，而做决定的客户端不问后台任务（原因见第 9 节②的「自动替换」）。从那个构建起，客户端会先问旧主机在跑什么，有任务就保留，答不上来也保留（更早构建的主机都答不上来）；这条规则不再起保护作用，只作为尚未升到那个构建的安装的建议保留（见[什么会结束一个后台任务](REQ-20261221-What-Ends-A-Background-Task.zh-CN.md)）。
- 上线后回头看：下一次不带 `--all` 的停止被拒、文字是 `background task(s) are still running` 时，对照任务记录确认列出的确实在跑。

## 8. 风险

- 停之前多一次问答。运行时应答时很快；运行时在但不答时最多等 10 秒，然后拒绝。
- 新管理服务配旧主机的组合（页面上 Restart to load the update 只换管理服务，运行时继续跑旧代码）：旧主机不认识这一问，不带 `--all` 的停止会一直被拒，文字是「运行时没说」。用 `--all`，或者等主机也换新。版本不一致时的自动替换同理：旧主机答不上来就不替换，页面 Shared Runtime 行写明这个版本说不出自己在跑什么（2026-12-21 起）。
- Worker 起着但卡死不答：拒绝，需要 `--all`。
- worker 进程表以外的进程（比如 worker 被强杀后留下的孤儿进程）不在这一问的范围里。

## 9. 起草时留给用户定的事

① **是否批准两项一起上线 rind。**

② **四处同样只认「有会话在等」的自动判断，要不要一起改。** 这次都没改。

- **自动收尾（两处）**：`runtime/shutdown { if_idle: true }`（`rind run` 收尾时对它自己拉起的主机发；管理服务只在以 `shutdown` 为原因关闭、并且主机是它拉起的时候才发，空闲到期退出不碰主机）；主机自己的空闲退出（默认 15 分钟）和 `stopWhenIdle`。改了以后，一个永不结束的 `manual` 任务（比如开发服务器）会让主机一直留着。生产主机日志里 `idle_timeout` 是 0 次，不急。建议先不动。**2026-12-21 拍板：不改**，避免孤儿常驻进程与僵尸主机；改成把文案对齐事实。
- **版本不一致时自动替换旧主机（一处，新发现）**：`runtime/src/client/shared-runtime.ts` 的 `checked()`。构建之后打开一个会话窗口，如果旧主机「不忙」且没有会话窗口连着，就把它停掉换成新的。「不忙」用的正是漏掉 `manual` 的那个数。每次 `rind` 启动都会带 `repoRoot`（`frontend-cli-implementation.js:88`），所以生产上走得通；用户并没有要求停任何东西，任务却会被终止。主机日志分不清哪次 `shutdown` 是它。**建议改**：替换之前多问一句 `rind/tasks/running`，答不上来就不替换。这也是第 7 节「构建之后、停机之前不要运行任何 `rind` 命令」的原因。**2026-12-21 已改**，见[什么会结束一个后台任务](REQ-20261221-What-Ends-A-Background-Task.zh-CN.md)；核实记录见 `TempData/rind自动停止判断核实与风险分析-20261218.md`，生产实例是 11-02 16:07 那次替换，停了一个跑了 3 天的 `manual` 任务。
- **`rind update`（一处，新发现，对生产不可达）**：`frontend-cli/lib/update.js` 的 `quiesceBackgroundServices` 在没有管理服务时直接看 `runtime/info` 的 `busy`。它只对 npm 和便携安装生效，源码安装在走到它之前就返回了。建议单独记一条，不急。

③ **是否接着做共同问题清单第 5 节第 3 项（失败原因留痕）。**
