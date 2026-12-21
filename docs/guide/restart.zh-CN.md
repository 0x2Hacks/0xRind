# 把正在跑的服务换到新版本（Update and Restart）

[English](restart.md) | 简体中文

代码有了新提交，想让后台服务跑上新版本，同时尽量不打断正在干活的 Agent。这篇适用于**从源码运行**的安装。打包安装的直接用 `rind update`；它对源码目录只会提示一句「自己拉取和重建」（`frontend-cli/lib/update.js` 的 `runUpdate`）。

`AGENTS.md` 默认禁止改生产目录、禁止重启生产。下面的步骤由用户在自己的终端里执行；agent 只有在用户当场明确授权时才代做，并把授权记进文档。

## 先知道三件事

1. **后台有三个常驻进程，页面只是观察口。** 管理服务（`agent-management/dist/server.js`）启动共享 Runtime 宿主（`runtime/dist/client/shared-server.js`），宿主再启动 worker（`runtime/dist/cli.js app-server --stdio`）。退出 `rind agents` 页面，它们继续运行（[返回、离开与停止](../agents-management.zh-CN.md#返回离开与停止)）。
2. **同步和重建随时可做，不影响正在跑的进程。** 进程已经加载的代码不会变。此后老进程相对磁盘上的新构建是「版本过期」，页面显示 update waiting。这期间用新代码运行 `rind` 命令不会结束后台任务：每个新连接都会比对指纹，先问共享 Runtime 在跑什么，有后台任务就保留；答不上来也保留（早于 2026-12-21 构建的主机都答不上来），页面 Shared Runtime 那一行会说明。旧 Runtime 之后只会在第 4 步被停掉，或者自己空闲退出。（更早构建的客户端会把空闲的旧主机当场换掉、连任务一起，所以本指南以前写着这期间不要运行 `rind` 命令。）
3. **换进程默认等没有活在跑。** 有 Agent 在干活时，产品保留老进程（[更新与后台服务指纹](../agents-management.zh-CN.md#更新与后台服务指纹)），`rind agents stop` 也会拒绝；运行时里有后台任务在跑时（不管在哪个会话）同样拒绝。带 `--all` 才连 Agent 一起停：worker 关闭时会终止自己名下的全部任务进程，日志里记为 `cancelled`（原因 `User interrupted` 或 `Worker shutting down`），相关的 Agent 随后收到「任务已结束」，开新回合。

## 步骤

两个代称：**开发目录**是改代码和提交的地方，**生产目录**是服务实际运行的地方。命令都在生产目录下、在你自己的终端里运行。不要在 Rind 会话的 shell 里运行，`rind agents` 会拒绝。

### 0. 预检（只读）

~~~sh
git status --porcelain --untracked-files=no     # 必须没有输出
node frontend-cli/bin/rind.js agents list --json | node -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  const j = JSON.parse(s);
  for (const l of j.live) console.log(l.id, "turn=" + l.turn, "background=" + (l.background ? l.background.count : 0));
  for (const r of j.runs.filter(r => r.status === "running")) console.log("run", r.id, "session", r.sessionId);
});'
~~~

两类都算「有活在跑」：回合没结束的会话（`turn=running`），以及回合结束了但留着后台任务的会话（`turn=idle background=1`）。只看会话文件最近有没有写入，会漏掉后一类。这份列表还有第三个盲区：`background=` 数的只是运行时判断自己忙不忙时算的那部分，也就是「有会话在等结果」的任务；没有人等的任务（`notify: "manual"`，比如一个开发服务器）不在里面。`rind agents stop` 会数这些：动手之前先问运行时有哪些后台任务在跑；运行时在运行却答不上来时，它什么都不停。如果要换掉的构建早于这一问（2026-12-18 之前），做决定的还是旧服务，它不数任何后台任务——这种情况下每一行都是 `turn=idle background=0`，也不能保证停下来是安全的。版本不一致时自动替换旧 Runtime（上面第 2 条）在 2026-12-21 的构建之前也是同样的道理：那时的客户端不问就替换旧主机。从那个构建起，客户端会先问，答不上来就保留。

这份列表看不到没有人等的任务，而第一次换到这批构建时要换掉的主机又早于这一问。worker 在跑什么却是不分构建都看得到的：它名下的每个任务都是它的子进程。

~~~sh
pgrep -f '<production directory>/runtime/dist/cli.js app-server'   # 得到 worker 的 pid
ps -o pid,etime,args --ppid <这个 pid> | cut -c1-150
~~~

已经跑了一会儿、又是个服务器或监视进程的行（`npm run dev`、`python -m http.server`、某个 `watch` 命令），就是没有人等的任务，切换时它会结束。从 2026-12-18 的构建起，第 4 步的 `rind agents stop` 会改为问主机，并把它们列出来。

### 1. 同步

~~~sh
git fetch <开发目录> <分支>
git checkout -B <分支> FETCH_HEAD
git log -1 --format='%h %s'                     # 应等于开发目录的 HEAD
~~~

开发目录里要先提交。此前每次更新在 reflog 里都是这个形状：`branch: Reset to FETCH_HEAD`，加一条同名的 `checkout: moving from … to …`。

### 2. 重建

~~~sh
npm --prefix runtime run build
npm --prefix agent-management run build
~~~

`frontend-cli` 没有构建步骤，它直接加载 `runtime/dist`。不要在生产目录 `npm install`。

### 3. 核对产物（切换之前）

三项都对再往下走。

**新鲜**：没有早于同步时刻的 `.js`，结果应为 0。

~~~sh
find runtime/dist agent-management/dist -type f -name '*.js' ! -newermt '<同步开始的日期 时间>' | wc -l
~~~

**没有孤儿文件**（有产物、没有源码）：`comm -23` 的输出为空。

~~~sh
for p in runtime agent-management; do
  comm -23 <(cd $p/dist && find . -type f \( -name '*.js' -o -name '*.d.ts' \) | sed -E 's/\.(js|d\.ts)$//' | sort -u) \
           <(cd $p/src && find . -type f \( -name '*.ts' -o -name '*.tsx' \) | sed -E 's/\.(ts|tsx)$//' | sort -u)
done
~~~

**与开发目录逐字节一致**：把「文件清单加哈希」再哈希一次，两个目录的值相同。前提是开发目录的 `dist` 是从同一提交干净重建的。`p` 换成 `agent-management` 再跑一遍。

~~~sh
p=runtime
for d in <生产目录> <开发目录>; do
  (cd $d/$p/dist && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum)
done
~~~

### 4. 切换

~~~sh
node frontend-cli/bin/rind.js agents stop
~~~

- `Stopped the background services.`：停了。
- `N agents are still working. Wait for them, or stop all agents.`：有 Agent 在干活。
- `N background tasks are still running. Wait for them, or stop all agents.`：运行时里有后台任务在跑（不管在哪个会话）。两种同时有时，用 `and` 连成一句。
- `The Runtime did not say whether background tasks are still running. Nothing was stopped.`：运行时在运行，但答不上来。

第一次换到 2026-12-18 及之后的构建时，主机跑的还是旧构建、不认识这一问，所以不带 `--all` 的停止都以最后一条收场，不管有没有任务在跑。先用第 0 步看一眼，再加 `--all`。

三种情况退出码都是 1，而且什么都没停。等它们结束再来；或者明确接受打断之后加 `--all`。

退出 `rind agents` 页面再进来**不算**重启：页面重新加载了自己的代码，共享 Runtime 和它的 worker 还是旧的；旧构建的管理服务只在没有 Agent 干活时才被第一个新客户端替换，这一步什么都不停。

确认都停了，下面这条应当没有输出：

~~~sh
pgrep -af '<生产目录>/(runtime|agent-management)/'
~~~

### 5. 启动

打开 `rind agents` 页面就行，第一个连上来的客户端会把服务拉起来。没有终端时等价于：

~~~sh
node <生产目录>/frontend-cli/bin/rind.js agents list
~~~

**从你自己的终端环境里运行。** 服务会继承启动它的那个进程的环境变量，再一路传给 worker 和每个 Agent 的工具 shell。从别的工具里启动（比如某个 agent 会话），会把那个工具的变量带进生产。不得已要代做时：停之前把老管理服务的 `/proc/<pid>/environ` 复制到一个私有文件（例如 `/run/user/$(id -u)/` 下权限 0700 的目录里），用它作为启动环境，启动后比对，然后删掉。

### 6. 切换后核对

- `pgrep -af` 能看到三个进程，父链是 管理服务 → 宿主 → worker。
- 构建号与磁盘一致：两个服务自报的 buildId 等于磁盘代码算出来的值。

~~~sh
node --input-type=module -e '
const { connectManagement } = await import("./agent-management/dist/client.js");
const { managementBuildId } = await import("./agent-management/dist/build.js");
const { runtimeBuildId } = await import("./runtime/dist/client/build-id.js");
const m = await connectManagement({ repoRoot: process.cwd(), start: false });
const i = await m.request("serviceInfo"); m.close();
console.log(i.buildId === await managementBuildId(), i.runtime?.buildId === await runtimeBuildId({ repoRoot: process.cwd() }));'
~~~

输出 `true true` 就对了。

- 日志里只有停和启：`~/.rind/agents-management/state/service.log` 有 `service stopped` 和 `service started`，`~/.rind/runtime/runtime.log` 有 `host stopped`、`host started`、`worker started`，没有报错。
- 被取消了任务的 Agent 很快会开新回合，这是正常的。
- 把上线时间记进对应的需求文档。

## 本机的一次（2026-12-17）

| 时刻 | 做了什么 |
| --- | --- |
| 20:41:50 | 同步：生产 `332f89fe` → `184a414a`，8 个提交 |
| 20:42:03 | 重建完成。`runtime/dist` 202 个文件、`agent-management/dist` 38 个文件，与 RindTest 逐字节一致，没有孤儿文件 |
| 20:48:40 | `rind agents stop --all`。当时有 2 个后台任务，用户选择强制切，两个任务被取消 |
| 20:49:14 | 新进程起来。构建号 `346c00c3…`（管理服务）、`3b5aa9c5…`（宿主）与磁盘一致；停机 33 秒 |
| 20:49:15 | 两个当事人 Agent 开新回合；20:50:33 起各自派出新任务 |

授权：用户先说「我退出 rind agents了，后边你去做吧」，被问到是否打断时选择「现在强制切」。

[返回场景索引](README.zh-CN.md)
