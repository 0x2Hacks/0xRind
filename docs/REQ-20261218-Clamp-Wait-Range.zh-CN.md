# RindTest：等待时间超范围时截到边界，不再报错（2026-12-18）

> 状态：已实现，未上线。代码、测试、文档都改了，等下次重启生产才生效。对应共同问题清单第 5 节第 1 项、待优化清单第 17 条里的「超范围截到边界」。默认值、上限都不在本篇范围，见第 4 节。起草时留给用户定的两件事按默认做了，见第 9 节。

## 1. 问题

两个「等多久」的参数有上限：`bash` 的 `yield_time_ms`（默认 10000，上限 60000），`task_control(action="wait")` 的 `wait_ms`（下限 1000，上限 300000，2026-12-15 夜里起）。

模型写的整数超过上限时，rind 不执行，直接报错：

```
{"ok": false, "tool": "bash", "error": "yield_time_ms must be an integer in 0..60000.", "error_type": "InvalidArguments"}
```

命令没有启动。模型只能重发一遍。

## 2. 证据

口径：`/home/wesley/.rind/sessions` 下 `tool_calls.jsonl` 最后修改不早于 2026-12-10 00:00（UTC+8）的会话，逐行解析，取 `ts_start` 不早于该时刻、`ok === false` 且 `error_message` 含 `must be an integer in` 的调用。扫描时间 2026-12-18（UTC+8），只读。

| 指标 | `yield_time_ms` | `wait_ms` |
|---|---|---|
| 失败次数 | 208 | 84 |
| 错的值全是「整数超过上限」 | 是 | 是 |
| 写 120000 的 | 106 | 不适用 |
| 5 步内马上重发 | 207 | 81 |
| 重发成功 | 201 | 81 |
| 重发时写的就是上限 | 170 | 78 |
| 失败到重发 | 中位 4 秒，九成 18 秒内，合计 1.2 小时 | 中位 3 秒，合计 0.2 小时 |

- 8 天半里没有出现过小数、字符串、负数。
- `yield_time_ms` 重发成功的 201 次：153 次当场拿到结果，48 次转后台。转后台的命令用时中位 110 秒，26 个在 2 分钟内跑完。
- 报错唯一的额外收益是让模型重选。重发成功的 201 次里有 31 次选了更小的值（16 次写 10000，3 次写 0，其余零散）。其中 21 次命令其实 60 秒内就跑完，选小了反而转了后台；真正少等的只有另外 10 次。改成截到上限，这 31 次合计多等约 11 分钟。
- `wait_ms` 的 84 次里，82 次发生在上限还是 60000 的时候，上限改成 300000 之后只有 2 次（12-16）。
- 按队（首次扫描，两种参数合计 290 次）：Alpha_GROUP 96、Timing3 31、Gold 24、Idea2Test3 23、QiYuan2 20。

## 3. 起因

- 上限从第一版（2026-10-29，`7f3d181e`）起就是 60000，代码和提交说明里都没写为什么。
- 工具说明里写着范围（`0..60000`），模型没照着写。出错最多的 6 个席位的提示文件里，没有一处让它写 120000。
- 前后不一致：旧写法（`run_in_background`、`bash_output`）是悄悄截到上限照跑，见 [shell-tools.ts](../runtime/src/infrastructure/tools/shell-tools.ts) 的 `normalizeBashArguments`（`:1892-1894`）和 `bash_output`（`:1846`）。旧写法 12-10 以来用了 0 次。

## 4. 约束：不动的东西

- **默认值 10000 不改，两个上限不改。** 逐个核对过默认 10 秒转后台的 1,695 次：45% 命令超过一分钟，转后台是对的，其中 46% 到 65% 的席位在用这段时间干别的事；一次转后台的实际代价只有一次模型调用加 5 到 20 秒。默认值改 60 秒会多堵 10.6 小时，只换回 1 小时上下。上限提到 90 到 300 秒，每一档都亏。数字在共同问题清单第 6 节。
- `timeout_ms`、`notify`、等待预算（`WAIT_TIMEOUT_BUDGET`）、`WaitBudgetExceeded`、运行提示都不动。
- 不拒绝：超范围的整数不再被拒。
- AGENTS.md 的六条不变量都不涉及。这次只改工具参数的校验和返回里的一句说明，不碰请求视图、压缩、落盘分工。

## 5. 方案

### 5.1 规则

1. 值是整数、且超过上限：按上限执行，命令照常启动。
2. 其余一律照旧报错，报错文字一个字节不变：小数、负数、字符串、小于下限（`wait_ms` 的 1000）、类型不对。
3. 返回里加一句说明，放在现有提示的位置。
4. 工具说明里写明「超过上限的值按上限执行」。

### 5.2 模型看到什么

改后，命令 40 秒跑完（`exit_code` 为 0 时现在就没有别的话）：

```
（命令的输出）

yield_time_ms 120000 is above the 60000 maximum; used 60000 instead.
```

改后，命令 3 分钟才跑完：

```
（前 60 秒的输出）

yield_time_ms 120000 is above the 60000 maximum; used 60000 instead.
Command is still running as task task_937f… Continue it with task_control (action read, task_id …, cursor …), or end your turn and rely on notify=on_exit to deliver completion.
```

最后一句是现在的原文，不动。说明放在它之前，让「接下来怎么办」仍然是最后一行。

`task_control(action="wait")` 带 `wait_ms: 600000` 同理：

```
（输出）

wait_ms 600000 is above the 300000 maximum; used 300000 instead.
Command is still running as task …
```

写 `used … instead`，不写 `waited … ms`：命令可能没到上限就跑完了，那时并没有等满 60 秒。`instead` 对「跑完」和「转后台」两种情况都准确。

说明和现有提示一起，由 [result-normalizer.ts](../runtime/src/infrastructure/persistence/result-normalizer.ts) 的 `projectShellForModel`（`:311` 起，新加的一段在 `:321-333`）拼在输出之后。这些提示是在输出截断之后才拼上去的，不会被截掉。

### 5.3 改动位置

行号按 2026-12-18 改完后的代码。

| 位置 | 改了什么 |
|---|---|
| [shell-tools.ts](../runtime/src/infrastructure/tools/shell-tools.ts) `:315` | 新常量 `MAX_YIELD_MS = 60000` |
| 同上 `:1613` | 新函数 `clampToCap(value, cap)`：是整数且大于上限才截，返回截后的值和原值；其余原样返回 |
| 同上 `:1625` | 新函数 `tagClampedWait`：截取过、且结果成功时，在返回的 `data` 里加 `<参数名>_requested` 和 `<参数名>_effective`；其余原样返回 |
| 同上 `:1657` | 构造函数多一个可选项 `maxYieldMs`，默认 60000，没有环境变量，只在测试里调小 |
| 同上 `:1711`、`:1761` | `bash`：先 `clampToCap`，再照旧 `integer(…, 0, this.maxYieldMs)`；`supervisor.run` 返回后 `tagClampedWait` |
| 同上 `:1809`、`:1821` | `task_control`：同样两步，上限是 `MAX_TASK_WAIT_MS` |
| 同上 `:1914`、`:1957` | 两处工具说明补「超过上限的整数按上限执行，返回里会注明」 |
| [result-normalizer.ts](../runtime/src/infrastructure/persistence/result-normalizer.ts) `:321-333` | `projectShellForModel` 的提示列表最前面加这一句，只在 `data` 里有这两个字段时出现 |
| `docs/guide/background`、`docs/internals/04-tools/shell-tools`、`docs/internals/05-autonomy/managed-tasks`（各中英一份） | 各补一句 |

先判断类型再截，是为了让报错路径完全不变：对非数字做 `Math.min` 会把字符串 `"120000"` 变成 60000 放过去。

不改的：schema 里的 `maximum` 保留，严格校验 schema 的服务方仍然拦得住；`integer()` 本身、`normalizeBashArguments`、`bash_output` 不动。

原值只进这一次调用的返回结果，不进任务记录。`tagClampedWait` 只改 `supervisor.run`、`control` 返回之后的那一份字符串，`ProcessRecord` 和 `tasks.jsonl` 都没动。所以任务跑完后的通知、之后的 `read` 结果里没有这句，和现在一样。没发生截取的调用，`tagClampedWait` 在解析之前就返回，返回内容一个字节不变，也不多花时间。

### 5.4 和等待预算的关系

被截取的 `wait` 就是一次普通的 `wait`：等到点没结果，照常计入 `WAIT_TIMEOUT_BUDGET`，第三次照常被拒。不改。

## 6. 测试

### 6.1 第一轮：功能测试

按 AGENTS.md 第 6 条走真实入口：`runtime/test/tools.test.js` 那套真实的 registry、`ShellTools`、`ProcessSupervisor`，落盘走 `ToolCallProcessor` 和真实的 `JsonlSessionStore`。新增一条测试「an integer above the wait cap runs with the cap and the result says so」，覆盖：

1. 当场跑完：写 120000 不报错；状态、退出码、stdout、stderr 和同一条命令写 60000 的那次相同，多两个字段和一句说明。写 60000 的那次没有这两个字段。
2. 转后台：`maxYieldMs: 1200` 下跑 `sleep 4`，约 1.2 秒转后台（断言在 1 到 3.5 秒之间），说明在「还在运行」那句之前。之后任务照常跑完，`wait` 能拿到结果。
3. `task_control wait` 写 600000：不报错，`wait_ms_effective` 是 300000，有说明。
4. 照旧报错：`yield_time_ms` 的 `-1`、`1.5`、`"120000"`，`wait_ms` 的 `0`、`999`、`1.5`、`"600000"`，报错文字和改前逐字相同。
5. 真实落盘：`tool_calls.jsonl` 里这一行 `ok === true`，`result` 里带两个字段，`model_content` 里有这句说明；`messages.jsonl` 里的 `tool` 行 `content` 仍为空（不变量 1）。
6. 现有那条「契约」测试里，`300001`、`60001` 从「必须报错」挪到「通过校验、走到查任务那一步」。它们原来守的规矩就是「超上限要报错」，正是这次要改的行为。

第一轮有三条没有直接测到，只读了代码：「阻塞不超过 300000」「超时的等待照常计入预算」「照常通知」。第二轮把它们都测到了，见 6.2。

变异验证：把编译产物里的截取关掉，新旧两条测试都变红；重新构建后恢复。

### 6.2 第二轮：深度测试（2026-12-18，用户要求）

新文件 `runtime/test/wait-clamp-deep.test.js`，四条测试。前两条每次都跑；后两条要等满真实的上限，默认跳过，设 `RIND_DEEP_WAIT=1` 才跑，约 12 分钟：

```
cd runtime && RIND_DEEP_WAIT=1 node --test test/wait-clamp-deep.test.js
```

**每次都跑的两条**

- 边界九段（真实 registry、`ShellTools`、`ProcessSupervisor`）：
  1. 命令失败：说明在最前，其后是原有的 `Command status: failed.` 和 `Command exited with code 3.`。
  2. 只输出到错误流，写 300000。
  3. 长输出被截断：说明在截断之后才拼，不会被截掉，仍在两条截断提示之前。
  4. 中文、表情、JSON 样子的文本、反斜杠：命令输出一个字节不变，返回里只多末尾两个字段。
  5. 同一调用重发（同会话、同调用 ID）：从存下来的任务应答，同一个 `task_id`，两次都带字段；`tasks.jsonl` 里没有这两个字段。
  6. 被截的等待是真的等待：挂着时能被打断（`releaseWait`），返回 `released`，带字段。
  7. 等待预算不变：被打断的不算超时；两次 1000 毫秒的超时算；之后写 600000 的等待在阻塞前就被拒，没有返回数据也没有说明；`read` 照常可用。
  8. `maxYieldMs` 给 `0`、`1.5`、`-5`、`"1200"` 都回落到 60000。
  9. 工具定义里 `maximum` 还是 60000 和 300000，说明文字写了「超过按上限执行」。
- 端到端回合：真实的共享服务加一个假模型。假模型照生产日志里的习惯写 `wait_ms: 600000`、`yield_time_ms: 120000`，遇到旧报错就按上限重发。结果：三次调用都成功，没有重发，模型请求 4 次（3 次调用加 1 次收尾）。从发给模型的请求原文里读到的三段文字逐字正确。模型看不到 `_requested`、`_effective` 字段。`tool_calls.jsonl` 3 行全是 `ok`，字段和说明都在。`messages.jsonl` 的 3 条 `tool` 行 `content` 为空。

**深测两条量到的数**。预算那条跑了两遍，数都记在下面；端到端那条第一遍没跑通（原因见下），数来自跑通的那一遍：

- 真实的 60 秒转后台，加自动续跑。模型写 `yield_time_ms: 120000`，命令跑 75 秒：
  - 模型在 **60,096** 毫秒后拿到转后台的结果。是上限 60 秒，不是 120 秒，也早于命令自己结束的 75 秒。
  - 模型看到的原文：`yield_time_ms 120000 is above the 60000 maximum; used 60000 instead.`，空一行，然后是原来那句 `Command is still running as task …`。说明只出现一次。
  - 任务在 75 秒结束，模型在 **75,046** 毫秒收到跑完通知，会话自己续跑，模型请求一共 3 次。通知里是任务的结果（`exit_code` 0，输出 `deep-late`，`elapsed_ms` 75004），没有截取的说明。
  - 落盘：这一行 `ok`、`status: running`、`handoff: true`、带两个字段；`tool` 行 `content` 为空；`tasks.jsonl` 里没有这两个字段。
- 真实的 5 分钟阻塞，加预算。三段同时跑，第一遍：
  - `on_exit` 任务，`wait_ms: 900000`：第一次 **300,100** 毫秒超时，第二次 **300,099** 毫秒超时，都带字段和说明；第三次 **0** 毫秒被拒（`WaitBudgetExceeded`，报错文字不变，没有返回数据）。
  - `manual` 任务，`wait_ms: 900000`：**300,101** 毫秒超时，之后连等三次 1000 毫秒都超时，一次也没被拒。
  - `yield_time_ms: 120000`，命令跑 65 秒：**60,047** 毫秒转后台，带字段和说明，之后拿到输出。

第二遍：`on_exit` 的三次等待 300,101、300,100、0 毫秒；`manual` 300,101 毫秒；转后台 60,106 毫秒。这一遍多验证了两点：任务还在跑时第四次等待同样被拒；任务结束后 `read` 报 `completed`，等待拿到结果。

**变异验证**：故意关掉编译产物里的截取，两条常规测试都红；故意不让说明进给模型的文本，两条也都红；重建后恢复。

**深测中改过的两处**，都是测试自己写错，被测代码没动：`session/prompt` 默认等整个回合结束才应答，给它的超时要比 60 秒长；预算用完之后，任务还在跑时发的等待会被立刻拒，测试要等任务真的结束再验证「等待能拿到结果」。

**仍然不知道的一条**：真模型读到这句说明会怎么做。假模型只会照剧本走。上线后复扫时加看一项，见第 7 节。

提到 `yield_time_ms` 的 5 个测试文件里，为这次改动改过的有两个：`runtime/test/tools.test.js`（第一轮）和 `runtime/test/helpers/fixture-provider.mjs`（第二轮加了一个假模型 `startScriptedFixtureProvider`，原有内容没动）。其余 3 个没改：`runtime/test/server-protocol.test.js`、`frontend-cli/test/bash-task-e2e.test.js`、`frontend-cli/test/shared-runtime.test.js`。

## 7. 上线

- 生效要等下次重启生产。我不重启。
- 不迁移数据，没有开关。回退就是回退提交。
- 上线后按第 2 节的口径再扫一次：`must be an integer in` 的失败应只剩非整数的（预期 0）；带这句说明的返回数，应约等于原来会报错的那部分。
- 复扫时加看一项：带这句说明的返回之后，模型有没有马上原样重发同一个调用。有的话说明这句没被看懂，要改文字。

## 8. 风险

1. 模型不会因为被截而改掉写大数的习惯。无害，但说明必须在，否则它以为已经等了 2 分钟。转后台的返回里有 `elapsed_ms` 和 `started_at` 可以核对。
2. 约 15% 的情况（那 31 次）模型失去了重选的机会，代价约 11 分钟 / 8 天，全厂。
3. 收益确定，但量不大：每 8 天半少 292 次来回、约 1.4 小时。

## 9. 起草时留给用户定的两件事

用户说可以先做，两件事按默认做了，不合适随时改：

1. 说明的文字。用英文，和现有提示一致。草案里写的是 `waited 60000 ms`，实现时改成了 `used 60000 instead`，原因见 5.2。
2. 测试用的上限注入口。加了，叫 `maxYieldMs`，是 `ShellTools` 构造函数的可选项，默认 60000，没有环境变量。
