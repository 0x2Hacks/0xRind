import { writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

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
