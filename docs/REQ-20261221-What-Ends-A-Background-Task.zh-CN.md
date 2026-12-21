# RindTest：什么会结束一个后台任务——四处自动判断的核实与处置（2026-12-21）

> 状态：已实现，未上线。代码（版本不一致时先问再替换）与文案、文档都改了，和 `e758a538` 一起等下一轮上线。接[上一份需求](REQ-20261218-Agents-Stop-Counts-Background-Tasks.zh-CN.md)第 9 节②留下的四处判断；核实记录在 `TempData/rind自动停止判断核实与风险分析-20261218.md`，本文的数字都出自那里。

## 1. 问题

共享 Runtime 的 worker 一停，它名下的后台任务全部被取消，任务记录写 `cancelled / Worker shutting down`。所以「任务会不会被停」等于「主机会不会停」。有三条自动路径会让主机停，三处用的是同一个「忙」的定义（`busyCount()`：回合在跑，或有会话在等 `on_exit` 任务），都不认 `notify: "manual"` 的任务——恰恰是工具说明让模型用来起服务器、监视器的那一类。

同时，产品文字和代码不一致：界面和文档写着「离开后 Agent、任务和共享 Runtime 继续运行，直到你在这里停它们」，代码只对 `on_exit` 任务兑现。

生产上的实际情况（只读计数）：

- 空闲退出：两个月里 **0 次**。
- 自动替换：**至少 1 次**（11-02 16:07:30），停掉了一个从 10-30 起已经跑了 259,430 秒（约 3 天）的 `manual` 任务。
- 33 万多个任务里，最后记录为 `Worker shutting down` 的 17 个，其中 `manual` 3 个。

总量很小。但其中自动替换那一次，用户什么都没要求，任务却没了，而且主机日志分不出是哪条路径（都记成 `reason=shutdown`）。

## 2. 四处判断与核实结果

| # | 路径 | 什么时候停主机 | 对 `manual` 任务 | 怎么核实的 |
| --- | --- | --- | --- | --- |
| ① | `runtime/shutdown { if_idle: true }`：`rind run` 收尾时对它自己拉起的主机发；管理服务以 `shutdown` 为原因关闭、且主机是它拉起的时候发（空闲到期退出不碰主机） | 没有别的非旁观连接、不忙 | 结束。全新环境里 `rind run` 起的任务只活了 44 毫秒；主机已在跑、任务属于别的会话时不动它 | 实验，真实 `rind run` |
| ② | 主机空闲退出（默认 15 分钟，`RIND_RUNTIME_IDLE_TTL_MS`） | 没有非旁观连接、不忙，持续一个期限 | 结束。关掉最后一个窗口后 **15 到 30 分钟**：管理服务先到期退出时，它断开会重置主机的计时 | 实验，期限缩到 3 秒 |
| ③ | 版本不一致时自动替换旧主机（`shared-runtime.ts` 的 `checked()`） | 旧主机不忙、没有窗口连着 | **当场结束**。实验里任务被停前跑了 855 毫秒，日志只留 `reason=shutdown` | 实验，加 1 次生产实例 |
| ④ | `rind update` 没有管理服务时（`update.js` 的 `quiesceBackgroundServices`） | 看 `runtime/info` 的 `busy` | 会结束，但它只对 npm 和便携安装生效，源码安装在走到它之前就返回 | 读代码加实验；对生产不可达 |

四处里 `on_exit` 任务都受保护（①②③ 有实验对照，④ 是读代码）：有会话在等它，主机就不停。

## 3. 决定（2026-12-21）

- **做 B（③）**：替换旧主机之前先问 `rind/tasks/running`，有任务在跑或答不上来就不替换，页面说明原因。有生产实例，是四处里最该堵的一条，改动也小。
- **做 A（①②的文字）**：行为不变，把文案对齐事实——写清 `rind run` 退出会结束它自己拉起的 Runtime 里的 `manual` 任务，以及主机空闲退出的边界。
- **不做 C（①②）**：不把「有 `manual` 任务在跑」算作忙。否则一个长期服务器会让主机永不退出、一次性运行起的服务器会留下来，这正是 15 分钟退出和 `rind run` 收尾想避免的，会产生孤儿常驻进程和僵尸主机。
- ④ 对生产不可达，只记录。
- 上线节奏：`f3ab4bd3`、`e758a538` 和本项都不单独上线，打包一起走下一轮。

## 4. 改动

### 4.1 B：先问再替换

- `runtime/src/client/shared-runtime.ts` 的 `checked()`：旧主机不忙、没有窗口连着时，先问 `rind/tasks/running`（`e758a538` 加的）。有任务在跑或答不上来（`unknown`）→ 不替换，连接上带 `stale = { reason: "tasks", pid, busy, attached, tasks, unknown }`；都没有 → 照旧替换。回合在跑或窗口连着 → 和以前一样保留，原因 `busy`，不用问。
- `start: false` 的连接（管理服务附着主机用的就是它，`attachHost(false)`）以前完全跳过版本比对，所以页面的「update waiting」只可能来自带启动许可的连接。现在也比对，但**只报告不替换**：`busy` / `tasks` / `idle`；答不上 `runtime/info` 的主机照用，不接管、不杀。
- `agent-management/src/ipc.ts` 的 `serviceInfo`：`runtime.stale` 从布尔改为透传上面的对象。原因原来一定下来就不变：`checked()` 在管理服务附着时定一次，而服务是在第一个新客户端出现时附着的，那时窗口多半还开着，于是页面一直显示 `busy`，直到主机消失都没说出它在跑什么（B 提交之后于 2026-12-21 发现）。现在每次请求都按主机的现状推导：`runtime/info` 报回合在跑或窗口连着 → `busy`；否则不阻塞地问主机在跑什么（`askingTasks`，同时只有一问在途）→ 有任务或答不上来是 `tasks`，都没有是 `idle`。答案从下一次请求起生效，`serviceInfo` 仍然立刻应答。这里什么都不决定：每个新连接各走一遍 `checked()`，停止时也重新问主机，所以原因旧了最多让更新晚一点，不会结束任何任务。
- 页面（`frontend-cli/lib/agents-model.js`、`agents-detail.js`）：Shared Runtime 行带 `held`（原因 `tasks`，且 `unknown` 或 `tasks > 0`）和 `idle`（原因 `idle`）。面板写更新在等什么——「the current version stays while N background task(s) run」「…because this Runtime cannot say what it runs」「updates at the next Rind start」（没有东西留住主机）或「updates when every window has closed」（窗口或回合）；前两种再写怎么才更新（任务结束后下次启动 Rind 加载 / 停掉后台服务）。行上的 `note` 不变，避免「0 running」和「N background task running」并排。

### 4.2 A：文案对齐事实

| 位置 | 改了什么 |
| --- | --- |
| `bash` 工具说明（`runtime/src/infrastructure/tools/shell-tools.ts`） | 加一句：worker 随 Runtime 结束——一次性命令（`rind run`）退出时，和最后一个窗口断开 15 到 30 分钟后（没有回合在跑、没有会话在等任务）；`manual` 任务不会让 Runtime 留着 |
| `rind run` 帮助（`frontend-cli/lib/one-shot.js`） | 加一句：提示词起的后台任务（`notify=manual`）在命令退出时结束，如果 Runtime 是这条命令自己拉起的 |
| Agents › Background 面板（`frontend-cli/lib/agents-detail.js`） | 「Agents, tasks and the shared Runtime keep working until you stop them here」→ Agent 一直跑到你在这里停；共享 Runtime 在关窗 15 到 30 分钟后退出，没人等的任务随之结束 |
| `docs/agents-management.{md,zh-CN.md}` | 「离开 Rind」一行、Background 页一段、「Agent、任务与共享 Runtime 常驻运行」一句；更新一节加「运行时有后台任务在跑」一条。更正英文版「被管理服务观察着的 Runtime 永不会被换掉」：观察连接不算窗口，空闲时照样会被换 |
| `docs/guide/background.{md,zh-CN.md}` | 新增「后台任务能跑多久」一节 |
| `docs/guide/restart.{md,zh-CN.md}` | 第 2 条：B 落地后，构建之后、停机之前运行 `rind` 命令不再结束后台任务；第 0 步：第三个盲区，以及不分构建都能用的只读办法（看 worker 的子进程）；第 4 步：第一次换到这批构建时旧主机不认识这一问，用 `--all`。第 4 步又一处（2026-12-21 深验时发现）：退出页面再进来不算重启，但留在旧版本的是共享 Runtime 和它的 worker，旧构建的管理服务在没有 Agent 干活时会被第一个新客户端替换 |
| [上一份需求](REQ-20261218-Agents-Stop-Counts-Background-Tasks.zh-CN.md)第 7、9 节 | 第 7 节「不要运行任何 `rind` 命令」改为只对早于 2026-12-21 的客户端成立；第 9 节更正管理服务发 `if_idle` 的条件，记录决定和 11-02 实例 |

没改的两句：「ctrl+c again to leave Rind · agents keep running」和「Left Rind · N agents keep working in the background」——说的都是 Agent，属实。

## 5. 测试

都走真实入口。

- `runtime/test/outdated-host.test.js`（新，6 条，连子测试 8 条）：真实主机以另一个 `runtimePath` 拉起（指纹不同），真实对话的模型起一个占位任务。
  - `manual` 任务在跑、窗口已关 → 连接得到 `{ reason: "tasks", …, tasks: 1, unknown: false }`，同一台主机，任务仍 `running`，日志里没有 `host stopped`；任务结束后下一次连接照旧替换。
  - `on_exit` 任务在跑，或窗口没关 → `busy`，不问。
  - 没有任务 → 照旧替换。
  - 脚本主机（`runtime/info` 答过期构建，其余方法答 `METHOD_NOT_FOUND`，即更早构建的主机）→ `{ reason: "tasks", tasks: 0, unknown: true }`，只被问了这两个方法，没被叫停。
  - `start: false` 的连接依次报 `busy`、`tasks`、`idle`，主机始终不被替换；对答不上的主机不接管。
- `agent-management/test/ipc.test.js`（新 1 条，2026-12-21 扩成跟随原因变化的全流程）：真实 `startServer`，客户端 `subscribe`（触发 `watchRuntime` → `executionHost(false)`），发的时候对话的窗口还开着。`serviceInfo().runtime.stale` 依次报：`busy`（`attached: 1`）→ 窗口关闭 → `{ reason: "tasks", tasks: 1, unknown: false }` → 另一个窗口订阅这个对话 → `busy` → 它关闭 → 又是 `tasks` → 任务结束 → `idle`。全程主机 pid 不变，日志里没有 `host stopped`。
- `frontend-cli/test/agents-model.test.js`、`agents-panel.test.js`：`held`、`idle`、四句面板文案，Background 面板的新文案在 28 和 46 列下完整显示。
- `agent-management/test/ipc.test.js`（深验时于 2026-12-21 再加 1 条，为第一次切换而设）：真实 `startServer` 附着一台脚本写的早期构建主机——它答 `runtime/info`、`runtime/observe`、`runtime/sessions`，其余一律拒绝，正如生产主机 `184a414a` 对 `rind/tasks/running` 的反应（它的 worker 立刻答 `MethodNotFound`）。`serviceInfo` 每次都报 `{ reason: "tasks", tasks: 0, unknown: true }`，每次都重新问、不等答案；不带 `stopAgents` 的 `serviceShutdown` 被拒（`background_tasks: null`）；主机从未被叫停，管理服务自己退出时也没有。构建产物上的变异：让停机放行 `unknown` → 失败（Missing expected rejection）；让 `serviceInfo` 不再问这种主机 → 失败（没有问句到达主机）。
- 变异验证：去掉 `checked()` 里的任务询问 → 运行时 3 条、管理服务 1 条失败；让 `start: false` 的连接也替换 → 运行时 2 条失败；`serviceInfo` 只给布尔、不再问任务数、只在原因已是 `tasks` 时才问、或不再回到 `busy` → 管理服务测试失败；`idle` 文案退回旧句 → 面板测试失败。
- 深验时发现（2026-12-21）：[上一份需求](REQ-20261218-Agents-Stop-Counts-Background-Tasks.zh-CN.md)的「拒绝停止」测试在 `serviceShutdown` 答完 `stopping` 后就结束，第一个钩子去删目录时管理服务还在往里写最后的记录。这是测试里的竞态，机器有负载时 8 次全现，修复前的构建同样如此；测试现在等 `onShutdown`，并断言确实停了。
- 三个包全量测试在最终构建上又跑了一遍（2026-12-21，P2 补修和上面新增的测试之后），对照基线失败名单没有变化：运行时 199 条 0 失败（需要 `RIND_DEEP_WAIT` 的 2 条可选项在全量里跳过，单独带上该变量跑 4/4，684 秒，60.1 秒交还、每次钳制后的等待 300.0 秒）；管理服务 134 条，1 条既有失败（`/tmp/.git`：「environment context missing Git Repository status」）；命令行 829 条 0 失败，8 条既有的挂起和连带取消（`cli-input-actions.test.js`，自 `e6dcf2ff` 起，这批改动没碰这个文件），1 条可选的浸泡测试跳过（`RIND_LONG_WAIT_SOAK`，没跑）。

## 6. 上线时要知道的

1. **这次要换掉的主机（`184a414a`）不认识 `rind/tasks/running`。** 新代码连上它，问不到答案，就保留它，页面 Shared Runtime 行写「this Runtime cannot say what it runs」。所以它不会被自动换成新的；不带 `--all` 的停止一律被拒（「The Runtime did not say…」）。先按重启指南第 0 步看 worker 的子进程，再用 `--all`。
2. **构建之后、停机之前运行 `rind` 命令不再结束后台任务。** 新客户端问过旧主机才决定，答不上来就保留。旧指南那条「这期间不要运行任何 `rind` 命令」只对早于 2026-12-21 的客户端成立。
3. **主机自己的空闲退出没变。** 最后一个窗口关闭后 15 到 30 分钟，如果没有回合在跑、没有会话在等任务，主机照样退出，`manual` 任务照样结束——这是②，决定不改。
4. **之后的更新由 B 兜住**：有后台任务在跑的 Runtime 不会被换，页面写明原因和数量；任务都结束后，下一次启动 Rind 才换。
5. 上线后回头看：主机日志里 `shutdown` 仍分不清是哪条路径（共同问题清单第 5 节第 3 项，失败原因留痕），本轮没做。

## 7. 没做的

- C 没做，理由见第 3 节。以后如果要让某个服务器长期活着，需要产品层面的决定（比如一个显式的「保持」标记），而不是把三处判断改成认 `manual`。
- ④ `rind update` 对生产不可达，没有改。
