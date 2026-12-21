# Switch the Running Services to a New Build (Update and Restart)

English | [简体中文](restart.zh-CN.md)

There are new commits and the background services should run them, with as little interruption to working Agents as possible. This page is for an installation that **runs from source**. A packaged installation uses `rind update`; for a source checkout it only says to pull and build (`runUpdate` in `frontend-cli/lib/update.js`).

`AGENTS.md` forbids changing the production directory and restarting production by default. The steps below are for the user's own terminal. An agent takes them only when the user authorizes it there and then, and records that authorization.

## Three things to know first

1. **Three processes stay in the background; the page is only a window onto them.** The management service (`agent-management/dist/server.js`) starts the shared Runtime host (`runtime/dist/client/shared-server.js`), which starts the worker (`runtime/dist/cli.js app-server --stdio`). They keep running when the `rind agents` page is left ([Back, leave and stop](../agents-management.md#back-leave-and-stop)).
2. **Sync and build can be done at any time; they do not touch running processes.** Code a process has loaded does not change. From then on the old processes are a version behind the build on disk, and the page shows "update waiting". A `rind` command run from the new code in between does not end a background task: every new connection compares fingerprints, asks the shared Runtime what it runs, and keeps it while a background task runs; it keeps it as well when the Runtime cannot answer, which is the case for every host from before 2026-12-21, and the page says so on the Shared Runtime row. The old Runtime then goes only by the stop in step 4, or by its own idle exit. (A client from before that build replaced an idle old host on the spot, tasks included, which is why this guide used to say to run no `rind` command in between.)
3. **Switching waits by default until nothing is working.** While an Agent is working, the product keeps the old processes ([Updates and background services](../agents-management.md#updates-and-background-services)), and `rind agents stop` refuses as well, as it does while the Runtime runs a background task in any conversation. With `--all` it stops the Agents too: on shutdown the worker terminates every task process it owns, the journal records `cancelled` (`User interrupted` or `Worker shutting down`), and the Agents concerned are then told the task ended and start a new turn.

## Steps

Two names: the **development directory** is where code is changed and committed, and the **production directory** is where the services actually run. Run the commands in the production directory, in your own terminal. Do not run them in the shell of a Rind session; `rind agents` refuses there.

### 0. Look first (read-only)

~~~sh
git status --porcelain --untracked-files=no     # must print nothing
node frontend-cli/bin/rind.js agents list --json | node -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  const j = JSON.parse(s);
  for (const l of j.live) console.log(l.id, "turn=" + l.turn, "background=" + (l.background ? l.background.count : 0));
  for (const r of j.runs.filter(r => r.status === "running")) console.log("run", r.id, "session", r.sessionId);
});'
~~~

Both kinds count as "something is working": a session whose turn has not ended (`turn=running`), and a session whose turn has ended but that keeps a background task (`turn=idle background=1`). Looking only at whether session files were written recently misses the second kind. The listing has a third blind spot: `background=` holds only what the Runtime counts to call itself busy, a conversation waiting on a task, and not a task that nobody waits on (`notify: "manual"`, a dev server for instance). `rind agents stop` does count those: before it stops anything it asks the Runtime which background tasks are running, and it stops nothing when the Runtime is up and does not answer. When the build being replaced is older than that question (before 2026-12-18), the service that decides is still the old one and counts no background task, so `turn=idle background=0` on every line is then no promise that the stop is safe. The same held for the automatic replacement of an outdated Runtime (thing 2 above) before the build of 2026-12-21: such a client replaced a host without asking what it runs. From that build on the client asks first and keeps a host that cannot answer.

This listing cannot show a task nobody waits on, and the host to be replaced on the first switch to these builds is older than the question. What the worker runs can be seen whatever the build: every task it owns is a child process of the worker.

~~~sh
pgrep -f '<production directory>/runtime/dist/cli.js app-server'   # the worker's pid
ps -o pid,etime,args --ppid <that pid> | cut -c1-150
~~~

A line that has run for a while and is a server or a watcher (`npm run dev`, `python -m http.server`, a `watch` command) is a task nobody waits on, and it ends at the switch. From the build of 2026-12-18 on, `rind agents stop` in step 4 asks the host instead and names them.

### 1. Sync

~~~sh
git fetch <development directory> <branch>
git checkout -B <branch> FETCH_HEAD
git log -1 --format='%h %s'                     # must equal the HEAD of the development directory
~~~

Commit in the development directory first. Every earlier update has this shape in the reflog: `branch: Reset to FETCH_HEAD`, then a `checkout: moving from … to …` with the same name on both sides.

### 2. Build

~~~sh
npm --prefix runtime run build
npm --prefix agent-management run build
~~~

`frontend-cli` has no build step; it loads `runtime/dist` directly. Do not run `npm install` in the production directory.

### 3. Check the build (before switching)

All three must hold before going on.

**Fresh**: no `.js` older than the moment the sync began; the result is 0.

~~~sh
find runtime/dist agent-management/dist -type f -name '*.js' ! -newermt '<date and time the sync began>' | wc -l
~~~

**No orphan files** (output without a source): `comm -23` prints nothing.

~~~sh
for p in runtime agent-management; do
  comm -23 <(cd $p/dist && find . -type f \( -name '*.js' -o -name '*.d.ts' \) | sed -E 's/\.(js|d\.ts)$//' | sort -u) \
           <(cd $p/src && find . -type f \( -name '*.ts' -o -name '*.tsx' \) | sed -E 's/\.(ts|tsx)$//' | sort -u)
done
~~~

**Byte for byte the same as the development directory**: hash the "file list with hashes" once more; the value is the same for both directories. This assumes the `dist` of the development directory is a clean rebuild from the same commit. Run it again with `agent-management` in place of `runtime`.

~~~sh
p=runtime
for d in <production directory> <development directory>; do
  (cd $d/$p/dist && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum)
done
~~~

### 4. Switch

~~~sh
node frontend-cli/bin/rind.js agents stop
~~~

- `Stopped the background services.`: stopped.
- `N agents are still working. Wait for them, or stop all agents.`: an Agent is working.
- `N background tasks are still running. Wait for them, or stop all agents.`: the Runtime runs a background task in some conversation. When both are true the two are joined with `and`.
- `The Runtime did not say whether background tasks are still running. Nothing was stopped.`: the Runtime is up and did not answer.

On the first switch to a build from 2026-12-18 or later, the host still runs the older build and does not know the question, so every stop without `--all` ends with the last line above, whether or not a task runs. Look with step 0, then use `--all`.

All three exit with code 1 and stop nothing. Come back when the work finishes, or add `--all` once interrupting it is explicitly accepted.

Leaving the `rind agents` page and opening it again is **not** a restart: the page has loaded its own new code, and the shared Runtime and its worker are still the old ones; a management service from the old build is replaced by the first new client only when no agent is working, and that stops nothing.

To confirm everything has stopped, this must print nothing:

~~~sh
pgrep -af '<production directory>/(runtime|agent-management)/'
~~~

### 5. Start

Open the `rind agents` page; the first client to connect brings the services up. Without a terminal, the equivalent is:

~~~sh
node <production directory>/frontend-cli/bin/rind.js agents list
~~~

**Run it from your own terminal environment.** The service inherits the environment variables of the process that starts it, and passes them on to the worker and to every Agent's tool shell. Starting it from inside another tool (an agent session, for example) brings that tool's variables into production. When it has to be done on the user's behalf: before stopping, copy the old management service's `/proc/<pid>/environ` to a private file (in a directory with mode 0700 under `/run/user/$(id -u)/`, for example), use it as the environment to start with, compare after the start, then delete it.

### 6. Check after the switch

- `pgrep -af` shows three processes, with the chain management service → host → worker.
- The build ids match the disk: the buildId each service reports equals the value computed from the code on disk.

~~~sh
node --input-type=module -e '
const { connectManagement } = await import("./agent-management/dist/client.js");
const { managementBuildId } = await import("./agent-management/dist/build.js");
const { runtimeBuildId } = await import("./runtime/dist/client/build-id.js");
const m = await connectManagement({ repoRoot: process.cwd(), start: false });
const i = await m.request("serviceInfo"); m.close();
console.log(i.buildId === await managementBuildId(), i.runtime?.buildId === await runtimeBuildId({ repoRoot: process.cwd() }));'
~~~

`true true` is what you want.

- The logs hold only the stop and the start: `~/.rind/agents-management/state/service.log` has `service stopped` and `service started`; `~/.rind/runtime/runtime.log` has `host stopped`, `host started` and `worker started`; nothing reports an error.
- An Agent whose task was cancelled starts a new turn soon afterwards; that is normal.
- Record the shipping time in the requirement document it belongs to.

## One run of it on this machine (2026-12-17)

| Time | What happened |
| --- | --- |
| 20:41:50 | Sync: production `332f89fe` → `184a414a`, 8 commits |
| 20:42:03 | Build finished. `runtime/dist` 202 files, `agent-management/dist` 38 files, byte for byte the same as RindTest, no orphan files |
| 20:48:40 | `rind agents stop --all`. Two background tasks were running; the user chose to force the switch, and both tasks were cancelled |
| 20:49:14 | New processes up. Build ids `346c00c3…` (management service) and `3b5aa9c5…` (host) match the disk; 33 seconds down |
| 20:49:15 | The two Agents concerned start new turns; from 20:50:33 each hands out a new task |

Authorization: the user said "I have left rind agents; you do the rest", and when asked whether to interrupt chose "force the switch now".

[Back to the scenario index](README.md)
