# External Tools: One Request Out, One Reply Back, and the Worker Stays Up

English | [简体中文](external-tools.zh-CN.md)

An external tool is a tool the model can call whose work is done by a program or an HTTP service that Rind does not own: the `sreg_*` lookups of a registry such as SregDesk, a team's internal service. `ExternalTool` is the whole mechanism. A config file names the service and its tools; each call sends one request and expects one JSON reply; a reply of `{ok:false}` becomes an error the model can read and act on. None of the tool's code runs inside the Worker, so the transport has one rule above the rest: nothing the tool does, dying before it reads the request included, may take the Worker down.

~~~mermaid
sequenceDiagram
    participant S as session catalog
    participant T as ExternalTool
    participant B as bridge (stdio)
    S->>T: call(tool, params) for session X
    T->>B: spawn; stdin: {method, params, runtimeSessionId: X}; EOF
    alt exit code 0
        B-->>T: stdout: one JSON document
        T-->>S: {ok:true} becomes the result, {ok:false} a tool error
    else exit code not 0
        B-->>T: stderr: the tool's own reason
        Note over T: a request still queued when stdin closed failed with EPIPE: recorded, never thrown
        T-->>S: this call failed; the next call starts a new bridge
    end
~~~

## Where a slot comes from

Config slots are services declared outside the code. The runtime reads the user-level file `<rind home>/external-tools.json`, then every `.rind/external-tools.json` from the workspace's farthest ancestor down to the workspace itself, so a `<Team>/.rind/` file is inherited by every `<Team>/agents/<seat>` workspace under it. Layers merge from the outside in, and a same-named service replaces the whole earlier one. Each file is `{"version":1,"services":[…]}`; `mount.cwd_prefixes` keeps a service away from workspaces outside the listed directories (`mount.mode` is accepted for compatibility and changes nothing). A broken file, a bad service or a colliding tool name is skipped with a warning on stderr; it never blocks a session from starting, and it is not left at that one line either: see "When a config is rejected" below.

The limits a service has to fit: a name matching `^[a-z][a-z0-9_-]{0,15}$`; at most 8 services mounted and 16 tools per service; every tool named `<service>_<leaf>` and never the name of a builtin or of the main slot's tool; a description of at most 500 characters and `instructions` of at most 2000; a file that is not writable by others. `${VAR}` and `${VAR:-default}` are expanded in `command`, `base_url`, `instructions` and `env` values, not in `args`. Config services cannot declare `lifecycle` or `skill_files`: those belong to the main slot, the agent-management bridge.

## When a config is rejected

A rejected config is never silent and never fatal. The loader does not throw and does not keep a session from starting; every problem becomes one *issue* with a stable code (`file_version`, `service_command_invalid`, `tool_description_too_long`, …), and the same ordered list reaches three places. Issues come in two kinds. **Rejected** means part of the config did not take effect. **Note** means expected behaviour: a directory-gated service whose `mount.cwd_prefixes` do not match this workspace, or ancestor discovery stopping at its depth cap. Notes never fail a check and never raise the in-session notice.

What an issue may say about the offending value is a closed list: a version number, a length with its limit, a JSON type name, an error code, a short identifier. The value's own text never leaves the loader: no `env`, `command`, `args`, `base_url` or `auth_env` values, and no `instructions` or `description` content. `version must be 1 (got 3)` is as specific as it gets.

**stderr.** One line per issue, in the loader's order, when a session's container is built: `[external-tools] skipped config <Team>/.rind/external-tools.json: version must be 1 (got 3)`.

**Inside the session.** While something is rejected, the rejections are also the last runtime system message, `<external_tools_notice>`: at most 1500 characters, grouped by config file, naming each file and each reason. It tells the model that those tools are not available in this session, not to claim it used them, to report it to the user, and not to edit the config files unless the user asks. It is never written to the session, and it never reaches a compaction summary: the summariser's corpus leaves system messages out, and the notice is sent again after the compaction handoff. Before each turn the session stats the config files it read (asynchronously, 2 seconds at most) and reloads only when one of them changed, so an unchanged config leaves the notice byte-identical across turns and a changed one replaces it and prints the new stderr lines. When the config loads cleanly the notice shrinks to one line saying the tools load in a new session, which is what happens. A session whose config loaded cleanly at startup gets no notice and is never re-checked.

**Under the rind home.** Each time a container is built, and again when a running session finds the config changed, execution publishes one small file per rejected config file at `<rind home>/external-tools-warnings/<hash>.json` (the hash is of the file's path), mode `0600`: the path, a fingerprint of the rejections, a timestamp, and the rejected issues without their text. It is written when those rejections first appear or change and removed when that config loads cleanly or is gone; failing to write it changes nothing. A healthy config creates no directory and writes nothing.

**From the command line.** `rind external-tools check [dir] [--file <path>]... [--json]` validates a config without starting anything: no Worker, no management service, no state file. Given a directory it reads what a session there would read (the user config and every ancestor file); given `--file` it reads only those files, each on its own, and a directory-gated service is a note because there is no workspace to match it against. Exit code 0 means nothing was rejected, 1 that something was, 2 a usage error or a `--file` that could not be read. `--json` prints the structured result. The command loads the runtime's entry point from inside itself and is the only CLI command that does; the others reach `runtime/dist` through `client/`, `protocol/` and `remote/` only, and [the architecture test](../../../runtime/test/architecture.test.js) keeps it that way.

## The request is a contract

| | stdio | HTTP |
| --- | --- | --- |
| How it is sent | `command args…` is spawned per call; one JSON document is written to stdin, then EOF | `POST {base_url}/tool/{method}` with `content-type: application/json` |
| Body | `{ "method": "<tool name>", "params": {…}, "runtimeSessionId": "<session id>" }` | `{ "params": {…}, "runtime_session_id": "<session id>" }` |
| Field that carries the session id | `runtimeSessionId` | `runtime_session_id` |
| Where the method is | in the body | in the URL path |

The two session-id fields differ in style, and both are stable contracts that nothing renames: `runtime_session_id` is the HTTP body's field, and `runtimeSessionId` is what SregDesk's bridge reads to record which seat made a lookup. Each transport sends only its own name, the HTTP body has no `runtimeSessionId` and the stdio body has no `runtime_session_id`, so a bridge reads the one its transport sends. The value is the same on both sides: the id of the Runtime session that made the call, `20261221_102543_d67a24cf` in shape, bound when that session's tool specs are built. [The stdio tests](../../../runtime/test/external-tool-stdio.test.js) pin both bodies by name, the stdio one through a real Worker and a real session id.

The stdio bridge runs with the Worker's environment plus the service's `env`. Its arguments are checked against the tool's schema before anything is sent, so a wrong argument is answered locally with `INVALID_ARGS` and costs no traffic.

## The reply

One JSON document: `{"ok":true,"result":…}` or `{"ok":false,"error":{"code":…,"message":…}}`, on stdout with exit code 0 for stdio, with a 2xx status for HTTP. `ok:false` is a tool error with the code and message kept; it is not a crash. stderr belongs to logs and never reaches the model unless the exit code is non-zero. An HTTP redirect is refused, and a non-2xx status is `External tool HTTP <code>.` unless its body is itself an `ok:false` document, which is passed on as the tool's error.

`max_response_bytes` (16 KiB by default, 1 MiB at most) caps the raw reply. An oversized `ok:true` comes back as a truncated result that says so; an oversized `ok:false` stays an error with a bounded message. Neither is turned into the other.

## What a failure looks like

**The tool exits non-zero.** The message is the last 2000 characters of its stderr, as written. When stderr is empty, it is the reason the request could not be written, if there is one (`write EPIPE`); otherwise `External tool failed.` That call fails, nothing else is touched, and the next call starts a new bridge.

**Why the failed write comes second.** A request larger than the pipe buffer (64 KiB on Linux) cannot be written at once: what does not fit stays queued until the bridge reads. A bridge that closes stdin first, exits early or crashes on start, closes the read end under that queued write, and the write fails with EPIPE on `proc.stdin`, a stream with no error handler of its own. The transport records the error and never throws from it, then lets the exit code decide, because the tool has already told what happened: non-zero means its stderr is the reason; zero means it answered. Rejecting from the write error instead would replace a bridge's real stack trace with `write EPIPE` and would fail a tool that answered. Until the fix of 2026-12-21 that error was unhandled, and one bridge dying under a large request took the shared Worker down with every session in it.

**The tool exits 0 without reading the request.** Its reply stands, whether or not the request could be written.

**Timeout and cancellation.** `timeout_ms` (30 seconds by default, 120 at most) ends the call with `External tool timed out.` and kills the bridge's whole process group; a cancelled call ends as cancelled the same way.

## Boundaries

An HTTP service must be on the loopback interface (`127.0.0.1`, `localhost`, `[::1]`); the loader refuses anything else and the call checks again. The request goes through a raw socket, not the global `fetch`, so no proxy setting can route it away from the machine or see the bearer token that `auth_env` names. A stdio `command` must be an absolute path.

Code entry points: [the tool and its two transports](../../../runtime/src/infrastructure/tools/control-tools.ts), [the config loader and the check](../../../runtime/src/infrastructure/external-tool-config.ts), [the re-check before a turn](../../../runtime/src/infrastructure/external-tool-config-watch.ts), [the reminder under the rind home](../../../runtime/src/infrastructure/external-tool-warnings.ts), [the in-session notice](../../../runtime/src/prompts.ts), [where slots enter a session's catalog](../../../runtime/src/server/execution.ts), [the check command](../../../frontend-cli/lib/external-tools-commands.js). Tests: [stdio contract and failures](../../../runtime/test/external-tool-stdio.test.js), [config loader and transports](../../../runtime/test/external-tool-config.test.js), [notice, re-check and reminder file](../../../runtime/test/external-tools-notice.test.js), [the same through a real Worker](../../../runtime/test/external-tools-notice-e2e.test.js), [the check command](../../../frontend-cli/test/external-tools-commands.test.js).

[Back to the series map](../README.md)
