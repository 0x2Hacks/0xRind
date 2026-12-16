# 事件系统：把执行事实变成界面更新

English | [简体中文](event-system.md)

内核产出 RuntimeEvent；协议层只给它统一封装。界面订阅的是“发生了什么”，不需要读取运行时对象或反复轮询会话文件。

~~~mermaid
flowchart LR
    RUN["TurnRunner / ToolProcessor"] --> EV["domain RuntimeEvent"]
    TASK["任务观察者"] --> EV
    EV --> DISP["RuntimeDispatcher"]
    DISP --> ENV["session/update<br/>sequence · durability · session_id · turn_id"]
    ENV --> UI["CLI / Desktop / Web / Gateway"]
    STORE[("消息与工具记录")] --> REPLAY["durable 事件重建"]
    REPLAY --> ENV
~~~

assistant_delta、tool_input_delta、tool_progress 等增量事件用于即时展示；turn_started、assistant_message_completed、tool_requested、tool_result 和终态等属于 durable 类。任务更新跨回合到达，使用空 turn_id 和原始 origin_turn_id，不会把旧回合重新激活。Dispatcher 按连接维护序号，会话的内容事件只发给已订阅的连接。

生命周期事件是例外。`OBSERVE_EVENTS`（turn_started、各终态、user_question_requested 与 user_question_answered、background_wait_changed、long_wait_changed、会话改名与删除等）加上 `ask_user_question` 的 tool 结果不受订阅门限制：Worker 自行唤醒的会话——team delivery、排队的 follow-up、重启后的 continuation——从未被订阅，而共享 Runtime 的会话列表与空闲判定恰恰只依赖这些事件。观察者只收到生命周期事件；打开该会话的窗口通过 `session/replay` 重建内容。这份清单放在 protocol 包里，Dispatcher 与共享 Runtime 共用，不会漂移。`long_wait_changed` 报告运行中的回合在一项任务上累计的超时等待，越过长等待阈值后才发出；它只报告、不落盘，所以 `session/replay` 里没有它，Runtime 重启后计数从零开始。

按 durable 事件计数的客户端只能数它自己订阅来的事件。消息网关把 replay 游标记为已收到的 durable 信封数，而仅含生命周期事件的那条流只是这个序列的子集，所以 `TurnPump.handleEvent` 会忽略当前连接尚未订阅的会话的实时事件（`WorkerClient.hasSubscription`）。订阅按连接记录：新进程从磁盘恢复路由时并未订阅，重连打开的新连接在 `catchUp()` 运行之前也什么都没有订阅。replay 信封来自这次追赶，不受影响。

事件不是第二份持久数据库。会话保存消息、工具记录与回合状态；重连时从这些事实投影 durable 事件。这个区分让实时界面可以丰富，而磁盘模型仍简单。

## 相似名字，三种不同依据

| 字段或分类 | 解决的问题 | 不能代替 |
| --- | --- | --- |
| sequence | 当前连接中事件的发送顺序 | 对话持久光标 |
| event_id | 一次事件的身份；任务完成通知可用稳定 ID 去重 | 会话或回合 ID |
| durability | 是否属于可恢复的关键进度 | 证明每个事件都写入独立事件文件 |

例如工具请求发出后界面可立即展开工具块，但真正完成要看 tool_result 与持久记录。Task 的终态又可在原 turn 结束后抵达，所以它保留来源 turn，而不把已经结束的回合重新标成运行中。事件封装统一，业务寿命仍由事件类型决定。

代码入口：[事件类型](../../../runtime/src/domain/events.ts)、[协议封装](../../../runtime/src/server/protocol.ts)、[重放投影](../../../runtime/src/server/protocol.ts)。验证：[事件测试](../../../runtime/test/domain.test.js)、[订阅测试](../../../runtime/test/server-protocol.test.js)、[会话列表测试](../../../runtime/test/live-sessions.test.js)、[共享 Runtime 观察者测试](../../../runtime/test/shared-server-observe.test.js)。

[返回系列地图](../README.zh-CN.md)
