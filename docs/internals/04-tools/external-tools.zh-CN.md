# 外部工具：请求出去、回复回来，Worker 不倒

[English](external-tools.md) | 简体中文

外部工具是模型可以调用、活却由 Rind 不拥有的程序或 HTTP 服务来干的工具：SregDesk 这类注册台的 `sreg_*` 查询，一个团队内部的服务。`ExternalTool` 就是全部机制：配置文件点名服务和它的工具；每次调用发一个请求、等一条 JSON 回复；`{ok:false}` 的回复变成模型读得懂、能据此再试的错误。工具的代码一行都不在 Worker 里跑，所以传输层有一条高于其余的规则：工具做的任何事，包括在读到请求之前就死掉，都不能把 Worker 拖倒。

~~~mermaid
sequenceDiagram
    participant S as 会话工具目录
    participant T as ExternalTool
    participant B as 桥接进程（stdio）
    S->>T: 会话 X 调用 call(tool, params)
    T->>B: spawn；stdin 写 {method, params, runtimeSessionId: X}；EOF
    alt 退出码 0
        B-->>T: stdout：一条 JSON
        T-->>S: {ok:true} 成为结果，{ok:false} 成为工具错误
    else 退出码非 0
        B-->>T: stderr：工具自己的原因
        Note over T: stdin 关闭时仍在队列里的请求以 EPIPE 失败：记下，绝不抛出
        T-->>S: 这次调用失败；下一次调用起一个新桥接进程
    end
~~~

## 一个槽位从哪里来

配置槽位是写在代码之外的服务。运行时先读用户级的 `<rind home>/external-tools.json`，再从工作区最远的祖先一路读到工作区自己的每一份 `.rind/external-tools.json`，所以 `<Team>/.rind/` 会被它下面每个 `<Team>/agents/<seat>` 工作区继承。各层由外向内合并，同名的服务整条替换前一层的那条。每个文件都是 `{"version":1,"services":[…]}`；`mount.cwd_prefixes` 让一个服务不出现在所列目录之外的工作区里（`mount.mode` 只为兼容而接受，不改变任何结果）。文件坏了、某个服务不合法、工具名撞车，都只是跳过并在 stderr 上留一句警告，绝不会挡住会话启动；但也不会止于这一句，见下文「配置被拒时会发生什么」。

一个服务要装得进的限额：名字匹配 `^[a-z][a-z0-9_-]{0,15}$`；最多挂 8 个服务、每个服务 16 个工具；每个工具都叫 `<service>_<leaf>`，且不能和内建工具或主槽位的工具同名；描述至多 500 字符，`instructions` 至多 2000 字符；文件不能对其他人可写。`${VAR}` 和 `${VAR:-default}` 在 `command`、`base_url`、`instructions` 和 `env` 的值里展开，`args` 里不展开。配置里的服务不能声明 `lifecycle` 或 `skill_files`：这两样属于主槽位，也就是 agent-management 的桥。

## 配置被拒时会发生什么

配置被拒不沉默，也不致命。加载器不抛异常，也不挡会话启动；每个问题都变成一条带稳定代码的 *issue*（`file_version`、`service_command_invalid`、`tool_description_too_long`……），同一份有序清单会到达三个地方。issue 分两种。**rejected（被拒）** 表示配置的一部分没有生效。**note（提示）** 表示符合预期的行为：带目录门控的服务其 `mount.cwd_prefixes` 与本工作区不匹配，或者向上发现到了深度上限。note 既不会让校验失败，也不会引发会话内的告警块。

一条 issue 能就出问题的值说什么是封闭的清单：版本号、长度及其上限、JSON 类型名、错误码、短标识符。值本身的文字绝不离开加载器：没有 `env`、`command`、`args`、`base_url`、`auth_env` 的值，也没有 `instructions` 或 `description` 的内容。`version must be 1 (got 3)` 就是最具体的程度。

**stderr。** 会话容器构建时，每个问题一行，顺序与加载器一致：`[external-tools] skipped config <Team>/.rind/external-tools.json: version must be 1 (got 3)`。

**会话内。** 只要有东西被拒，这些被拒项同时也是最后一条运行时 system 消息 `<external_tools_notice>`：至多 1500 字符，按配置文件分组，点名每个文件和每条原因。它告诉模型这些工具在本会话里不可用、不要声称用过、要报告给用户、未经用户要求不要改配置文件。它从不写进会话，也从不进入压缩摘要：摘要器的语料不含 system 消息，压缩交接之后告警块会重新发送。每个回合开始前，会话对它读过的配置文件做 stat（异步，至多 2 秒），只有其中一个变了才重载，所以配置没变时告警块跨回合逐字节相同，变了就替换告警块并打印新的 stderr 行。配置修好后，告警块缩成一行，说明工具在新会话里才会加载——事实也正是如此。启动时配置就是干净的会话没有告警块，也从不重查。

**rind home 之下。** 每次构建容器时，以及运行中的会话发现配置变化时，execution 还会为每个被拒的配置文件发布一个小文件 `<rind home>/external-tools-warnings/<hash>.json`（hash 取自文件路径），权限 `0600`：路径、被拒项的指纹、时间戳，以及不带文字的被拒 issue。被拒项首次出现或发生变化时写入，该配置加载干净或文件消失时删除；写失败不改变任何行为。健康的配置不建目录、不写任何东西。

**命令行。** `rind external-tools check [dir] [--file <path>]... [--json]` 在不启动任何东西的前提下校验配置：没有 Worker、没有管理服务、没有状态文件。给目录时，它读一个位于该目录的会话会读的内容（用户级配置和每一份祖先文件）；给 `--file` 时只读这些文件，各自独立加载，带目录门控的服务记为 note，因为没有工作区可供匹配。退出码 0 表示没有被拒，1 表示有，2 表示用法错误或某个 `--file` 读不到。`--json` 打印结构化结果。该命令在自己的函数体内动态加载 runtime 的入口，是唯一这样做的 CLI 命令；其它命令只通过 `client/`、`protocol/`、`remote/` 触及 `runtime/dist`，[架构测试](../../../runtime/test/architecture.test.js) 把这一点钉死。

## 请求是契约

| | stdio | HTTP |
| --- | --- | --- |
| 怎么发 | 每次调用 spawn `command args…`；往 stdin 写一条 JSON，然后 EOF | `POST {base_url}/tool/{method}`，带 `content-type: application/json` |
| 请求体 | `{ "method": "<工具名>", "params": {…}, "runtimeSessionId": "<会话号>" }` | `{ "params": {…}, "runtime_session_id": "<会话号>" }` |
| 装会话号的字段 | `runtimeSessionId` | `runtime_session_id` |
| 方法名在哪 | 在请求体里 | 在 URL 路径里 |

两个会话号字段的写法不一样，而两者都是稳定的契约，不会被改名：`runtime_session_id` 是 HTTP 请求体的字段，`runtimeSessionId` 是 SregDesk 的桥接脚本读来记录「哪个席位做了查询」的那个。每种传输只发自己的那个名字——HTTP 请求体里没有 `runtimeSessionId`，stdio 请求体里没有 `runtime_session_id`——所以桥接脚本读自己这条传输发来的那一个。两边的值相同：发起调用的 Runtime 会话的号，形如 `20261221_102543_d67a24cf`，在为该会话构建工具规格时绑定。[stdio 的测试](../../../runtime/test/external-tool-stdio.test.js)按名字锁死了两种请求体，stdio 那一种是穿过真实的 Worker 和真实的会话号验的。

stdio 桥接进程带着 Worker 的环境变量加上服务的 `env` 运行。参数在发出任何东西之前先按工具的 schema 检查，所以错误的参数在本地就以 `INVALID_ARGS` 得到回答，不产生流量。

## 回复

一条 JSON：`{"ok":true,"result":…}` 或 `{"ok":false,"error":{"code":…,"message":…}}`，stdio 写在 stdout 上并以退出码 0 结束，HTTP 以 2xx 状态返回。`ok:false` 是带着原有 code 和 message 的工具错误，不是崩溃。stderr 归日志，除非退出码非 0，否则到不了模型。HTTP 的重定向会被拒绝；非 2xx 状态是 `External tool HTTP <code>.`，除非响应体本身就是一份 `ok:false`，那就原样作为工具的错误传下去。

`max_response_bytes`（默认 16 KiB，最多 1 MiB）限制原始回复的大小。超限的 `ok:true` 回来时是一个自己说明被截断的结果；超限的 `ok:false` 仍是错误，消息有界。两者谁也不会变成对方。

## 失败长什么样

**工具非零退出。** 消息是它 stderr 的最后 2000 个字符，原文照录。stderr 为空时，是请求写不进去的原因，如果有（`write EPIPE`）；否则是 `External tool failed.` 这一次调用失败，别的什么都不碰，下一次调用起一个新桥接进程。

**为什么写失败排在后面。** 大于管道缓冲（Linux 上是 64 KiB）的请求没法一次写完：装不下的部分留在队列里，等桥接进程来读。桥接进程先关掉 stdin、提前退出或一启动就崩，就会在这段写操作还挂着的时候关掉读端，于是写以 EPIPE 失败，错误发在 `proc.stdin` 上——一个自己没有错误处理器的流。传输层把错误记下、绝不从它抛出，然后让退出码来裁决，因为工具已经说明了发生的事：非零表示它的 stderr 就是原因，零表示它答了。反过来在写错误上拒绝，会用 `write EPIPE` 盖掉桥接进程真正的报错栈，还会让一个答了的工具失败。在 2026-12-21 的修复之前，这个错误没人处理，一个桥接进程死在一个大请求下，就会把共享的 Worker 连同里面每个会话一起带走。

**工具退出码 0，但没读请求。** 它的回复算数，请求写没写得进去都一样。

**超时与取消。** `timeout_ms`（默认 30 秒，最多 120 秒）到点时以 `External tool timed out.` 结束调用，并杀掉桥接进程的整个进程组；被取消的调用同样杀进程组，以取消收场。

## 边界

HTTP 服务必须在环回地址上（`127.0.0.1`、`localhost`、`[::1]`）；加载器拒绝其它地址，调用时再查一次。请求走原生套接字而不是全局 `fetch`，所以任何代理设置都没法把它引出这台机器，也看不到 `auth_env` 指名的那个 bearer 令牌。stdio 的 `command` 必须是绝对路径。

代码入口：[工具与两种传输](../../../runtime/src/infrastructure/tools/control-tools.ts)、[配置加载器与校验](../../../runtime/src/infrastructure/external-tool-config.ts)、[回合前的重查](../../../runtime/src/infrastructure/external-tool-config-watch.ts)、[rind home 下的提醒文件](../../../runtime/src/infrastructure/external-tool-warnings.ts)、[会话内的告警块](../../../runtime/src/prompts.ts)、[槽位进入会话工具目录的地方](../../../runtime/src/server/execution.ts)、[校验命令](../../../frontend-cli/lib/external-tools-commands.js)。测试：[stdio 契约与失败](../../../runtime/test/external-tool-stdio.test.js)、[配置加载器与传输](../../../runtime/test/external-tool-config.test.js)、[告警块、重查与提醒文件](../../../runtime/test/external-tools-notice.test.js)、[同一套路径经真实 Worker](../../../runtime/test/external-tools-notice-e2e.test.js)、[校验命令](../../../frontend-cli/test/external-tools-commands.test.js)。

[返回系列地图](../README.md)
