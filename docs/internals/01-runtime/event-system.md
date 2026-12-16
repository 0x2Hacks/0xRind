# The event system: turning execution facts into interface updates

English | [简体中文](event-system.zh-CN.md)

The kernel produces RuntimeEvents; the protocol layer only wraps them uniformly. Interfaces subscribe to "what happened" instead of reading runtime objects or polling the session file again and again.

~~~mermaid
flowchart LR
    RUN["TurnRunner / ToolProcessor"] --> EV["domain RuntimeEvent"]
    TASK["Task observer"] --> EV
    EV --> DISP["RuntimeDispatcher"]
    DISP --> ENV["session/update<br/>sequence · durability · session_id · turn_id"]
    ENV --> UI["CLI / Desktop / Web / Gateway"]
    STORE[("Messages and tool records")] --> REPLAY["Durable event rebuild"]
    REPLAY --> ENV
~~~

Incremental events such as assistant_delta, tool_input_delta, and tool_progress are for immediate display; turn_started, assistant_message_completed, tool_requested, tool_result, and terminal states belong to the durable class. Task updates arrive across turns with an empty turn_id and the original origin_turn_id, and they do not reactivate an old turn. The Dispatcher maintains a sequence per connection and sends a session's content events only to connections that have subscribed.

Lifecycle events are the exception. `OBSERVE_EVENTS` (turn_started, the terminal states, user_question_requested and user_question_answered, background_wait_changed, long_wait_changed, session renames and deletes, …) plus the `ask_user_question` tool result pass the subscription gate, because a session the Worker wakes on its own—a team delivery, a queued follow-up, a continuation after a restart—is never subscribed, and the shared Runtime builds its session list and its idle check from exactly these events. Observers receive lifecycle events only; a window that opens the session rebuilds the content from `session/replay`. The list lives in the protocol package so the Dispatcher and the shared Runtime cannot drift apart. `long_wait_changed` reports the timed-out waits a running turn has added up to on a task, once they pass the long-wait threshold; it is reported and never stored, so `session/replay` does not carry it and the count starts over after a Runtime restart.

A client that counts durable events must only count the ones it asked for. The message gateway keeps its replay cursor as the number of durable envelopes it has received, and the lifecycle-only stream is a subset of that sequence, so `TurnPump.handleEvent` ignores a live event for a session the current connection has not subscribed to (`WorkerClient.hasSubscription`). The subscription is tracked per connection: a fresh process restores its routes from disk without subscribing, and a reconnect opens a connection that has subscribed to nothing until `catchUp()` runs. Replayed envelopes come from that catch-up and are unaffected.

Events are not a second persistence database. The session saves messages, tool records, and turn state; on reconnect, durable events are projected from these facts. This distinction lets the real-time interface be rich while the on-disk model stays simple.

## Similar names, three different roles

| Field or classification | The problem it solves | What it cannot replace |
| --- | --- | --- |
| sequence | The send order of events on the current connection | The conversation's durable cursor |
| event_id | The identity of a single event; a task completion notification can be deduplicated with a stable ID | The session or turn ID |
| durability | Whether it counts as recoverable key progress | Proof that every event is written to a separate event file |

For example, after a tool request is sent, the interface can expand the tool block immediately, but the real completion shows in tool_result and the persisted record. A Task's terminal state can also arrive after its original turn ends, so it keeps the source turn rather than marking an already finished turn as running again. Event wrapping is uniform; the business lifetime is still decided by the event type.

Code entry points: [event types](../../../runtime/src/domain/events.ts), [the protocol wrapper](../../../runtime/src/server/protocol.ts), [the replay projection](../../../runtime/src/server/protocol.ts). Verification: [event tests](../../../runtime/test/domain.test.js), [subscription tests](../../../runtime/test/server-protocol.test.js), [session list tests](../../../runtime/test/live-sessions.test.js), [shared Runtime observer tests](../../../runtime/test/shared-server-observe.test.js).

[Back to the series map](../README.md)
