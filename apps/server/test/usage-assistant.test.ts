import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { pages, users, workspaceOwnership, workspaces } from "../src/db/schema.js";
import { HttpError } from "../src/http.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { createPluginUsage, periodUsage } from "../src/usage-limits.js";
// @ts-expect-error plain JavaScript plugin
import { activate, events } from "../plugins/assistant/server.js";

const alice = { kind: "account", id: "alice" } satisfies PolicyScope;
const month = new Date().toISOString().slice(0, 7);

let db: Db;
let dir: string;
/** What the fake model was sent, and how it answers. */
let sent: { url: string; body: any }[];
let answer: () => { ok: boolean; status: number; stream: Readable } | Promise<never>;
/** Counts of Alice's requests as the model was reached (a request is counted before it is sent). */
let countedWhenSent: number[];

const openAiAnswer = (usage?: { prompt_tokens: number; completion_tokens: number }) => ({
  ok: true,
  status: 200,
  stream: Readable.from(
    [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Bonjour" }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
      ...(usage ? [`data: ${JSON.stringify({ choices: [], usage })}\n\n`] : []),
      "data: [DONE]\n\n",
    ].map((c) => Buffer.from(c)),
  ),
});

function start(settings: Record<string, unknown>, withUsage = true) {
  const routes = new Map<string, (req: any) => any>();
  const api = {
    id: "assistant",
    settings: { provider: "openai", apiKey: "sk-test", ...settings },
    dataDir: dir,
    log: { info() {}, warn() {}, error() {} },
    route: (method: string, path: string, handler: (req: any) => any) => routes.set(`${method} ${path}`, handler),
    locale: () => "en",
    pages: { role: () => "editor" },
    usage: withUsage ? createPluginUsage(db) : undefined,
    HttpError,
    markdown: () => [],
    stream: (data: AsyncIterable<string>) => data,
    net: {
      request: async (url: string, opts: { body: string }) => {
        sent.push({ url, body: JSON.parse(opts.body) });
        countedWhenSent.push(periodUsage(db, alice, month).ai.requests);
        return answer();
      },
    },
  };
  activate(api);
  const call = (path: string, body: Record<string, unknown>, userId = "alice") => routes.get(`POST ${path}`)!({ user: { id: userId, role: "member" }, body });
  const run = (extra: Record<string, unknown> = {}, userId = "alice") =>
    call("/run", { action: "summarize", text: "Un texte.", pageId: "page-alices", ...extra }, userId);
  const info = (userId = "alice") => routes.get("GET /info")!({ user: { id: userId, role: "member" } });
  return { run, info, call };
}

const drain = async (stream: AsyncIterable<string>) => {
  let out = "";
  for await (const chunk of stream) out += chunk;
  return out;
};
const problem = async (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: HttpError) => ({ status: error.statusCode, code: error.code, message: error.message }),
  );

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "nibloft-assistant-usage-"));
  sent = [];
  countedWhenSent = [];
  answer = () => openAiAnswer();
  db = openDb(join(dir, "usage.sqlite"));
  db.insert(users)
    .values(["alice", "bob"].map((id) => ({ id, name: id, email: `${id}@example.test`, passwordHash: "unused" })))
    .run();
  db.insert(workspaces).values({ id: "alices", name: "alices", kind: "shared", createdBy: "alice" }).run();
  db.insert(workspaceOwnership).values({ workspaceId: "alices", accountId: "alice" }).run();
  db.insert(pages).values({ id: "page-alices", workspaceId: "alices" }).run();
});
afterEach(() => {
  db.$client.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the assistant with the server's usage counters", () => {
  it("counts a request before the model is reached and settles the tokens it reports", async () => {
    const assistant = start({ dailyLimit: 5 });
    answer = () => openAiAnswer({ prompt_tokens: 42, completion_tokens: 7 });
    expect(await drain(await assistant.run())).toBe("Bonjour");
    expect(countedWhenSent).toEqual([1]);
    expect(periodUsage(db, alice, month).ai).toEqual({ requests: 1, inputTokens: 42, outputTokens: 7 });
    expect(await assistant.info()).toMatchObject({ limit: 5, used: 1 });
    // OpenAI itself is asked for the tokens it used; a model at another address is not.
    expect(sent[0]!.body.stream_options).toEqual({ include_usage: true });
    const local = start({ address: "http://localhost:1234/v1" });
    await drain(await local.run());
    expect(sent[1]!.body.stream_options).toBeUndefined();
  });

  it("lets only as many parallel requests through as the cap allows", async () => {
    const assistant = start({ dailyLimit: 3 });
    const results = await Promise.all(Array.from({ length: 10 }, () => problem(assistant.run().then(drain))));
    expect(results.filter((r) => r === null)).toHaveLength(3);
    expect(results.filter((r) => r !== null)).toEqual(
      Array(7).fill({ status: 429, code: "daily_limit", message: "You have used today's 3 requests. The count starts again at midnight." }),
    );
    expect(sent).toHaveLength(3);
    expect(periodUsage(db, alice, month).ai.requests).toBe(3);
    // The owner's policy also holds under concurrency, with a different reset period.
    patchPolicy(db, alice, 0, { limits: { aiRequestsPerDay: 4 } });
    const more = await Promise.all(Array.from({ length: 5 }, () => problem(start({}).run().then(drain))));
    expect(more.filter((r) => r === null)).toHaveLength(1);
    expect(more.filter((r) => r !== null)).toEqual(
      Array(4).fill({ status: 429, code: "daily_limit", message: "The daily request limit was reached. Try again after it resets." }),
    );
    expect(sent).toHaveLength(4);
  });

  it("gives the request back when the model could not be reached or refused it", async () => {
    const assistant = start({ dailyLimit: 1 });
    answer = () => Promise.reject(new Error("connection refused"));
    expect(await problem(assistant.run())).toMatchObject({ status: 502, code: "unreachable" });
    answer = () => ({ ok: false, status: 429, stream: Readable.from([Buffer.from('{"error":{"message":"Rate limit"}}')]) });
    expect(await problem(assistant.run())).toMatchObject({ status: 502, code: "provider_error" });
    expect(periodUsage(db, alice, month).ai.requests).toBe(0);
    expect(await assistant.info()).toMatchObject({ used: 0 });
    answer = () => openAiAnswer();
    expect(await drain(await assistant.run())).toBe("Bonjour");
    expect(await problem(assistant.run())).toMatchObject({ status: 429, code: "daily_limit" });
  });

  it("keeps what the model reported when the reader leaves early", async () => {
    const assistant = start({ provider: "anthropic" });
    answer = () => ({
      ok: true,
      status: 200,
      stream: Readable.from([
        Buffer.from('data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":2}}}\n\n'),
        Buffer.from('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Bonjour"}}\n\n'),
        Buffer.from('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}\n\n'),
      ]),
    });
    const stream = (await assistant.run())[Symbol.asyncIterator]();
    expect((await stream.next()).value).toBe("Bonjour");
    await stream.return!();
    expect(periodUsage(db, alice, month).ai).toEqual({ requests: 1, inputTokens: 10, outputTokens: 2 });
    expect(await assistant.info()).toMatchObject({ used: 1 });
  });

  it("refuses without calling the model when the AI switch is off, in the server's words", async () => {
    patchPolicy(db, alice, 0, { features: { ai: false } });
    const assistant = start({});
    expect(await problem(assistant.run())).toMatchObject({ status: 403, code: "ai_off" });
    expect(await problem(assistant.call("/chat", { pageId: "page-alices", messages: [{ role: "user", content: "Quoi ?" }] }))).toMatchObject({
      status: 403,
      code: "ai_off",
    });
    expect(sent).toHaveLength(0);
    expect(periodUsage(db, alice, month).ai.requests).toBe(0);
  });

  it("counts the chat too, and nothing sets a cap for people on a server without a limit", async () => {
    const assistant = start({});
    for (let i = 0; i < 3; i++)
      await drain(await assistant.call("/chat", { pageId: "page-alices", text: "Page", messages: [{ role: "user", content: "Quoi ?" }] }));
    expect(periodUsage(db, alice, month).ai.requests).toBe(3);
    expect(await assistant.info()).toMatchObject({ limit: 0, used: 3 });
    expect(await assistant.info("bob")).toMatchObject({ limit: 0, used: 0 });
    expect(await problem(start({ dailyLimit: 3 }).run())).toMatchObject({ status: 429, code: "daily_limit" });
  });

  it("still keeps its own count in a file on a server without the counters", async () => {
    const assistant = start({ dailyLimit: 1 }, false);
    const first = assistant.run();
    expect(await problem(assistant.run())).toMatchObject({ status: 429, code: "daily_limit" });
    expect(await drain(await first)).toBe("Bonjour");
    const restarted = start({ dailyLimit: 1 }, false);
    expect(await restarted.info()).toMatchObject({ used: 1 });
    expect(await problem(restarted.run())).toMatchObject({ status: 429, code: "daily_limit" });
  });

  it("brings current-day file counts forward once across a database restart and preserves later requests", async () => {
    const legacy = start({}, false);
    await drain(await legacy.run());
    await drain(await legacy.run());
    await drain(await legacy.run({}, "bob"));
    const file = join(dir, "usage.json");
    const saved = readFileSync(file, "utf8");

    const upgraded = start({ dailyLimit: 3 });
    expect(await upgraded.info()).toMatchObject({ used: 2 });
    expect(await upgraded.info("bob")).toMatchObject({ used: 1 });
    expect(periodUsage(db, alice, month).ai.requests).toBe(0);
    await drain(await upgraded.run());

    db.$client.close();
    db = openDb(join(dir, "usage.sqlite"));
    const restarted = start({ dailyLimit: 3 });
    expect(await restarted.info()).toMatchObject({ used: 3 });
    expect(await restarted.info("bob")).toMatchObject({ used: 1 });
    expect(await problem(restarted.run())).toMatchObject({ status: 429, code: "daily_limit" });
    expect(periodUsage(db, alice, month).ai.requests).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(saved);
  });

  it("ignores stale or malformed legacy files and releases a fallback request that failed to start", async () => {
    const file = join(dir, "usage.json");
    writeFileSync(file, JSON.stringify({ day: "2000-01-01", counts: { alice: 10 } }));
    expect(await start({ dailyLimit: 1 }).info()).toMatchObject({ used: 0 });
    writeFileSync(file, "null");
    const legacy = start({ dailyLimit: 1 }, false);
    answer = () => Promise.reject(new Error("connection refused"));
    expect(await problem(legacy.run())).toMatchObject({ status: 502, code: "unreachable" });
    expect(await legacy.info()).toMatchObject({ used: 0 });
    answer = () => openAiAnswer();
    expect(await drain(await legacy.run())).toBe("Bonjour");
  });
});

describe("the tokens each service reports", () => {
  const read = async (lines: string[], format: string) => {
    const out = [];
    for await (const e of events(Readable.from(lines.map((l) => Buffer.from(l))), format)) out.push(e);
    return out;
  };

  it("reads Anthropic's, with cached input included and the last output count winning", async () => {
    expect(
      await read(
        [
          'data: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":5,"cache_creation_input_tokens":1,"output_tokens":1}}}\n\n',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ],
        "anthropic",
      ),
    ).toEqual([{ usage: { inputTokens: 26, outputTokens: 1 } }, { text: "Hi" }, { stop: "end_turn", usage: { outputTokens: 9 } }]);
  });

  it("reads OpenAI-like services' last chunk and Ollama's final line", async () => {
    expect(
      await read(
        ['data: {"choices":[{"delta":{"content":"a"}}]}\n\n', 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n', "data: [DONE]\n\n"],
        "openai",
      ),
    ).toEqual([{ text: "a" }, { usage: { inputTokens: 3, outputTokens: 4 } }]);
    expect(await read(['{"message":{"content":"a"}}\n', '{"message":{"content":""},"done":true,"prompt_eval_count":11,"eval_count":6}\n'], "ollama")).toEqual([
      { text: "a" },
      { usage: { inputTokens: 11, outputTokens: 6 } },
    ]);
    // Nothing reported, nothing invented.
    expect(await read(['{"done":true}\n'], "ollama")).toEqual([]);
    expect(await read(['data: {"choices":[],"usage":{"prompt_tokens":"x"}}\n\n'], "openai")).toEqual([]);
  });
});
