# A turn is a loop of repeated sampling

English | [简体中文](turn-loop.zh-CN.md)

One user input produces a single turn_id but may request the model several times: the model proposes a tool call, the tool result enters history, and only the next sampling can see the result.

~~~mermaid
flowchart TD
    U["User input persisted"] --> B["Build the context"]
    B --> M["Model streaming sampling"]
    M --> A["Assistant message persisted"]
    A --> Q{"Any tool calls?"}
    Q -->|"Yes"| T["Execute and commit tool results"]
    T --> B
    Q -->|"No"| I{"Any accepted follow-up input?"}
    I -->|"Yes"| B
    I -->|"No"| E["Turn terminal state persisted"]
~~~

AgentRuntime holds the turn lock, input queues, turn_id, and running state for that session; TurnRunner handles building the context, sampling, parsing the model stream, and executing tool steps. A follow-up can continue the same turn once the previous sampling completes normally; steering is delivered before the next model sampling. Multiple samplings within one turn do not create multiple sessions.

Tool calls and assistant messages first become recoverable records; the terminal state is written only when the model fails, is cancelled, or completes. Before the model continues, the message boundary is validated so that the assistant's tool calls pair correctly with tool results. The incremental text a Surface sees is for display only; recovery ultimately relies on the persisted messages and the turn's terminal state.

## "One turn" is not "one model request"

Suppose the model first reads a file, then modifies it, and finally answers: within the same turn_id you will see "sampling -> read_file -> sampling -> edit_file -> sampling -> final text". Each sampling rebuilds the context, so freshly persisted tool results, already-delivered inputs, and a new compaction boundary only enter the next request.

| Boundary | Condition that must hold |
| --- | --- |
| Before executing a tool | The assistant tool call is saved, and its source can be found by call ID |
| Before requesting the model again | The previous call and result are closed, and the context view is valid |
| When reporting the terminal state | The persisted turn_state can explain completion, failure, cancellation, or interruption |

A follow-up can continue sampling within the same turn; background task notifications or Goals have the coordinator start a separate continuation. Only by keeping the two apart can one explain why a single UI submission can produce many incremental events yet should not be rendered as many repeated user requests.

## A turn outlived by its Worker

"running" claims that a Worker is driving the turn, and only a Worker can take that claim back. A Worker that stops in order (its stdin ends, or it receives SIGTERM, as an upgrade that signals host and Worker together does) first cancels the turns it runs, and they write `cancelled` themselves. A Worker that stops with a turn still unwinding (a tool call that never comes back), and the next Worker to open a session whose turn is still marked "running" (its Worker was killed outright), mark that turn `interrupted` instead and say why. `turn_id` and `recovery_attempt` are kept, so `resume` picks the turn up as it picks up one left "running". The event pagination of a replay ends such a turn with a `turn_cancelled` event built from the stored state, so a client catching up is not left waiting. A turn already ended is never rewritten. Nothing sweeps sessions that are never opened again: what a Worker killed outright leaves behind stays "running" until the session is next opened for work.

Code entry points: [ExecutionCoordinator.close](../../../runtime/src/server/execution.ts), [JsonlSessionStore.markTurnInterrupted](../../../runtime/src/infrastructure/persistence/session-store.ts). Verification: [turn interruption](../../../runtime/test/turn-interruption.test.js).

Code entry points: [AgentRuntime.run_turn](../../../runtime/src/core/turn-runner.ts), [TurnRunner.run_turn](../../../runtime/src/core/turn-runner.ts). Verification: [the async runtime](../../../runtime/test/context-and-turn.test.js), [user journey regression](../../../runtime/test/server-protocol.test.js).

[Back to the series map](../README.md)
