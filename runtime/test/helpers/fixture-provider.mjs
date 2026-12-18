import { writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

// Writes a bounded job that ends once the file at `doneFile` exists, and names the two.
export async function writeHeldJob(script, doneFile) {
  await writeFile(
    script,
    [
      'import { existsSync } from "node:fs";',
      `const doneFile = ${JSON.stringify(doneFile)};`,
      "const timer = setInterval(() => {",
      "  if (existsSync(doneFile)) {",
      "    clearInterval(timer);",
      "    process.exit(0);",
      "  }",
      "}, 25);",
    ].join("\n"),
    "utf8",
  );
  return { script, doneFile };
}

// Writes the settings/auth/provider files that point a RIND_HOME at a fixture
// provider served on `baseUrl` (an OpenAI-chat-compatible SSE endpoint).
export async function configureFixtureHome(rindHome, baseUrl) {
  await writeFile(
    path.join(rindHome, "settings.json"),
    JSON.stringify({ provider: "custom-gw", model: "fixture-fast", reasoningEffort: "low" }),
    "utf8",
  );
  await writeFile(
    path.join(rindHome, "auth.json"),
    JSON.stringify({ "custom-gw": { type: "api_key", key: "test-key" } }),
    "utf8",
  );
  await writeFile(
    path.join(rindHome, "providers.json"),
    JSON.stringify({
      providers: {
        "custom-gw": {
          name: "Custom Gateway",
          api: "openai-chat",
          baseUrl,
          models: {
            "fixture-fast": {
              contextWindow: 128000,
              reasoningEfforts: ["low", "medium", "high"],
            },
            "fixture-pro": {
              contextWindow: 256000,
              reasoningEfforts: ["low", "medium", "high"],
            },
          },
        },
      },
    }),
    "utf8",
  );
}

export const FIXTURE_QUESTION = {
  header: "Scope",
  question: "Which scope should the pilot use?",
  options: [
    { label: "Narrow (Recommended)", description: "One rule, one window" },
    { label: "Full", description: "Every rule, every window" },
  ],
};

// An OpenAI-chat-compatible SSE fixture. The completion for request number
// `questionAtRequest` (1-based) asks the user a question through
// ask_user_question (tool call `call-question-1`); every other completion is a
// plain reply, so a turn that follows an answered question finishes normally.
export async function startQuestionFixtureProvider({ questionAtRequest = 1 } = {}) {
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "fixture-fast" }, { id: "fixture-pro" }],
        }),
      );
      return;
    }
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      seenRequests.push(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = payload =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...payload }] })}\n\n`);
      const finish = reason => {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: reason }],
            usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 },
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      };
      if (seenRequests.length === questionAtRequest) {
        chunk({
          delta: { role: "assistant", content: "Decision brief: one rule is cheap to test." },
          finish_reason: null,
        });
        chunk({
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call-question-1",
                type: "function",
                function: {
                  name: "ask_user_question",
                  arguments: JSON.stringify({ questions: [FIXTURE_QUESTION] }),
                },
              },
            ],
          },
          finish_reason: null,
        });
        finish("tool_calls");
      } else {
        chunk({ delta: { content: `Answer noted: ${seenRequests.length}` }, finish_reason: null });
        finish("stop");
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  return {
    baseUrl,
    seenRequests,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// An OpenAI-chat-compatible SSE fixture whose model behaves like the members in the
// long-wait cases: it starts one bounded job with notify=manual (the script at `script`),
// then collects the result with blocking task_control waits. The prompt says what it
// does next: how many waits to make at most (LOOP=n) and how long each one blocks before
// it times out (HOP=ms, 1000 unless said; a wait that returns because the job ended is the
// last), whether it then moves on to other work (OTHER),
// whether it then waits again and how many times (AGAIN=m), whether it then lists its
// tasks through task_control (LIST), and whether it finishes with a delivery report
// (REPORT). WORK=s is a member that only works: its first reply comes s seconds later,
// as a model that thinks for that long. A prompt with none of LOOP, OTHER and WORK gets
// a plain reply at once. A line that says STEPIN=OTHER, STEPIN=WAIT or STEPIN=LIST is a
// person stepping in while the member waits: once the member has read it, it moves on to
// other work, goes straight back to one wait, or lists its tasks through task_control, and
// then it is done. Every decision is read off the conversation itself, never off a
// request count, so each session is independent.
export async function startWaitLoopFixtureProvider({ script }) {
  const seenRequests = [];
  // When each request arrived: the observer only gets lifecycle events, so the model's own
  // requests are the clock for what the member did and when.
  const requestTimes = [];
  // Replies a WORK member is still waiting for, so that closing the fixture ends them.
  const thinking = new Set();
  const plan = msgs => {
    const prompt = JSON.stringify(msgs.filter(m => m.role === "user"));
    const count = name => Number(new RegExp(name + "=(\\d+)").exec(prompt)?.[1] || 0);
    return {
      waits: count("LOOP"),
      again: count("AGAIN"),
      hop: count("HOP") || 1000,
      work: count("WORK"),
      movesOn: prompt.includes("OTHER"),
      lists: prompt.includes("LIST"),
      reports: prompt.includes("REPORT"),
      stepIn: /STEPIN=(OTHER|WAIT|LIST)/.exec(prompt)?.[1] || "",
    };
  };
  const nextCall = (msgs, { waits, again, hop, movesOn, lists, reports, work, stepIn }) => {
    if (waits === 0 && !movesOn && !work) return null;
    const calls = msgs
      .filter(m => m.role === "assistant" && Array.isArray(m.tool_calls))
      .flatMap(m => m.tool_calls);
    const argsOf = call => {
      try {
        return JSON.parse(call.function?.arguments || "{}");
      } catch {
        return {};
      }
    };
    const holds = calls.some(c => c.function?.name === "bash" && /HELD_JOB/.test(String(argsOf(c).command || "")));
    const isOther = c => c.function?.name === "bash" && !/HELD_JOB/.test(String(argsOf(c).command || ""));
    const isWait = c => c.function?.name === "task_control" && argsOf(c).action === "wait";
    const isList = c => c.function?.name === "task_control" && argsOf(c).action === "list";
    const waitsDone = calls.filter(isWait).length;
    const movedOn = calls.some(isOther);
    const listed = calls.some(isList);
    // What the waits got back. A wait shows the model the job's output and, while the job runs,
    // a line saying the command is still running (result-normalizer.ts); once a wait came back
    // without that line the job has ended, and the member waits no more, whatever the count
    // left. The Runtime's own reason for a wait's return is not something the model is shown.
    const shown = m => String(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")).replace(/\\/g, "");
    const waitResults = msgs.filter(m => m.role === "tool" && /^call-wait-\d+$/.test(String(m.tool_call_id || "")));
    const jobEnded = waitResults.some(m => !/^Command is still running as task/.test(shown(m)));
    if (!work) {
      if (!holds) {
        return {
          id: "call-hold",
          name: "bash",
          arguments: {
            command: `"${process.execPath.replace(/\\/g, "/")}" "${script.replace(/\\/g, "/")}"`,
            yield_time_ms: 0,
            notify: "manual",
          },
        };
      }
      const waitCall = () => ({
        id: `call-wait-${waitsDone}`,
        name: "task_control",
        arguments: {
          action: "wait",
          task_id: (JSON.stringify(msgs.filter(m => m.role === "tool")).match(/task_[0-9a-f]{32}/) || [])[0],
          wait_ms: hop,
        },
      });
      // Other work that takes over a second, so the turn is still running well after it began.
      const otherCall = () => ({
        id: "call-other",
        name: "bash",
        arguments: {
          command: `"${process.execPath.replace(/\\/g, "/")}" -e "setTimeout(() => console.log('moved on'), 1200)"`,
        },
      });
      const listCall = () => ({ id: "call-list", name: "task_control", arguments: { action: "list" } });
      // A person stepped in. What the member does about it is said on the line, once; calls
      // made before the member read the line do not count as doing it.
      if (stepIn) {
        const lineAt = msgs.findIndex(m => m.role === "user" && /STEPIN=/.test(shown(m)));
        const since = predicate =>
          msgs.slice(lineAt + 1).some(m => m.role === "assistant" && (m.tool_calls || []).some(predicate));
        if (stepIn === "OTHER" && !since(isOther)) return otherCall();
        if (stepIn === "WAIT" && !jobEnded && !since(isWait)) return waitCall();
        if (stepIn === "LIST" && !since(isList)) return listCall();
        return null;
      }
      if (!jobEnded && (waitsDone < waits || (movedOn && waitsDone < waits + again))) return waitCall();
      if (movesOn && !movedOn) return otherCall();
      if (lists && !listed) return listCall();
    }
    if (reports && !calls.some(c => c.function?.name === "report")) {
      return {
        id: "call-report",
        name: "report",
        arguments: { outcome: "The job finished.", summary: "Waited for the job to end and collected its result.", evidence: ["The wait returned once the job exited."] },
      };
    }
    return null;
  };
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture-fast" }, { id: "fixture-pro" }] }));
      return;
    }
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      seenRequests.push(body);
      requestTimes.push(Date.now());
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const asked = plan(msgs);
      const call = nextCall(msgs, asked);
      const answer = () => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = payload =>
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...payload }] })}\n\n`);
        const finish = reason => {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: {}, finish_reason: reason }],
              usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 },
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
        };
        if (call) {
          chunk({
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                },
              ],
            },
            finish_reason: null,
          });
          finish("tool_calls");
        } else {
          chunk({ delta: { content: "Nothing more to do." }, finish_reason: null });
          finish("stop");
        }
      };
      // A member that only works answers its first request once it has thought that long.
      if (asked.work && !msgs.some(m => m.role === "assistant")) {
        const timer = setTimeout(() => {
          thinking.delete(timer);
          answer();
        }, asked.work * 1000);
        thinking.add(timer);
        return;
      }
      answer();
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    seenRequests,
    requestTimes,
    async close() {
      for (const timer of thinking) clearTimeout(timer);
      thinking.clear();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

// An OpenAI-chat-compatible SSE fixture with no behaviour of its own: for each request it
// asks `decide(messages)` for the next tool call ({ id, name, arguments }) or null for a
// plain reply. The conversation is the only input, so sessions stay independent, as in the
// wait-loop fixture. `replies` records when each answer went out and which call it carried
// (null for a plain reply): the caller only gets lifecycle events, so these times are the
// clock for what the model did and when.
export async function startScriptedFixtureProvider({ decide, reply = "Nothing more to do." }) {
  const seenRequests = [];
  const replies = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "fixture-fast" }, { id: "fixture-pro" }],
        }),
      );
      return;
    }
    let raw = "";
    req.on("data", chunk => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {
        body = {};
      }
      seenRequests.push(body);
      let call = null;
      try {
        call = decide(Array.isArray(body.messages) ? body.messages : []);
      } catch (error) {
        replies.push({ at: Date.now(), callId: null, error: String(error?.message || error) });
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(String(error?.stack || error));
        return;
      }
      replies.push({ at: Date.now(), callId: call ? call.id : null });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = payload =>
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...payload }] })}\n\n`);
      const finish = reason => {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: reason }],
            usage: { prompt_tokens: 24, completion_tokens: 8, total_tokens: 32 },
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      };
      if (call) {
        chunk({
          delta: {
            tool_calls: [
              {
                index: 0,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              },
            ],
          },
          finish_reason: null,
        });
        finish("tool_calls");
      } else {
        chunk({ delta: { content: reply }, finish_reason: null });
        finish("stop");
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    seenRequests,
    replies,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
