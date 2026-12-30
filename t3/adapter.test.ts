import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";

/**
 * Stands in for omp: relays what the adapter sends to the test, and what the test says to the adapter's two
 * inputs, omp's stdout and the reporter's socket. The test plays both, so it sets the order between them.
 */
const fakeOmp = `#!/usr/bin/env bun
import { connect } from "node:net";
const test = connect(process.env.FAKE_OMP_TEST);
const reporter = connect(process.env.OMP_T3_SOCKET);
const lines = async (stream, onLine) => {
  let rest = "";
  for await (const chunk of stream) {
    const parts = (rest + chunk).split("\\n");
    rest = parts.pop();
    parts.forEach(onLine);
  }
};
reporter.write(JSON.stringify({ type: "hello", pid: process.pid, agentId: "Main", kind: "main", sessionId: "S" }) + "\\n");
reporter.on("data", () => test.write("sync\\n"));
lines(test, (line) => (line[0] === "o" ? process.stdout : reporter).write(line.slice(1) + "\\n"));
await lines(process.stdin, (line) => test.write(line + "\\n"));
process.exit(0);
`;

/** Messages in arrival order; `next` waits for one that has not come yet. */
class Inbox<T> {
  readonly #items: T[] = [];
  readonly #waiting: ((item: T) => void)[] = [];
  push(item: T): void {
    const waiter = this.#waiting.shift();
    if (waiter) waiter(item);
    else this.#items.push(item);
  }
  next(): Promise<T> {
    const item = this.#items.shift();
    if (item !== undefined) return Promise.resolve(item);
    return new Promise((resolve) => this.#waiting.push(resolve));
  }
}

function splitter(onLine: (line: string) => void): (chunk: Uint8Array | string) => void {
  const decoder = new TextDecoder();
  let rest = "";
  return (chunk) => {
    const parts = (
      rest + (typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }))
    ).split("\n");
    rest = parts.pop() ?? "";
    parts.forEach(onLine);
  };
}

type Update = Record<string, unknown> & {
  sessionUpdate: string;
  sessionId?: string;
  state?: string | { state: string; stopReason?: string };
  stopReason?: string;
  title?: string;
  content?: { text?: string } | { text?: string }[];
  background?: unknown[];
};
type Message = {
  id?: string | number;
  method?: string;
  params?: { sessionId?: string; prompt?: unknown; update?: Update };
  result?: Record<string, unknown>;
  error?: { code: number };
};

/** One client-visible message as a short line, so a test can state a whole conversation. */
function label({ id, method, params, result, error }: Message): string {
  const update = params?.update;
  if (!update)
    return method ?? `answer ${id} ${error ? error.code : Object.keys(result ?? {}).join()}`;
  const who = params?.sessionId === "S" ? "main" : params?.sessionId;
  const state =
    typeof update.state === "string" ? { ...update, state: update.state } : update.state;
  const status = [state?.state, state?.stopReason].filter(Boolean).join(" ");
  const text = [update.content ?? []]
    .flat()
    .map((block) => block.text)
    .join();
  switch (update.sessionUpdate) {
    case "state_update":
      return `${who} ${status}${update.background?.length ? " +background" : ""}`;
    case "subagent_update":
      return `${who} card ${update.sessionId}: ${update.title}, ${status}`;
    case "agent_message_chunk":
      return `${who} says ${text}`;
    default:
      return `${who} ${update.sessionUpdate} ${text}`.trim();
  }
}

const text = (value: string) => [{ type: "text", text: value }];
const endTurn = { stopReason: "end_turn" };

/** T3 and omp on either side of the real adapter process. */
async function start() {
  const bin = join(workspace, "fake-omp");
  writeFileSync(bin, fakeOmp);
  chmodSync(bin, 0o755);
  const heard = new Inbox<string>();
  const connected = Promise.withResolvers<Socket>();
  const path = join(workspace, "test.sock");
  const server = createServer((socket) => {
    socket.on(
      "data",
      splitter((line) => heard.push(line)),
    );
    connected.resolve(socket);
  }).listen(path);
  const adapter = Bun.spawn([join(import.meta.dir, "bin", "omp"), "acp"], {
    cwd: workspace,
    env: { ...process.env, OMP_T3_BIN: bin, FAKE_OMP_TEST: path, OMP_T3_SOCKET: undefined },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const lines = new Inbox<string>();
  const reading = (async () => {
    const split = splitter((line) => lines.push(line));
    for await (const chunk of adapter.stdout) split(chunk);
  })();
  const fake = await connected.promise;
  let markers = 0;
  const t = {
    // the client's side
    write: (line: string) => {
      void adapter.stdin.write(`${line}\n`);
      void adapter.stdin.flush();
    },
    send: (message: object) => t.write(JSON.stringify({ jsonrpc: "2.0", ...message })),
    prompt: (id: number, value: string) =>
      t.send({ id, method: "session/prompt", params: { sessionId: "S", prompt: text(value) } }),
    line: () => lines.next(),
    async message(): Promise<Message> {
      return JSON.parse(await lines.next());
    },
    /** the next client-visible messages are exactly these. */
    async sees(...expected: string[]) {
      const seen: string[] = [];
      for (const _ of expected) seen.push(label(await t.message()));
      expect(seen).toEqual(expected);
    },
    // omp's side
    heard: () => heard.next(),
    /** the next thing omp gets is this request. */
    async asked(method: string): Promise<Message> {
      const message: Message = JSON.parse(await heard.next());
      expect(message.method).toBe(method);
      return message;
    },
    print: (line: string) => fake.write(`o${line}\n`),
    say: (message: object) => t.print(JSON.stringify({ jsonrpc: "2.0", ...message })),
    text: (value: string) =>
      t.say({
        method: "session/update",
        params: {
          sessionId: "S",
          update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: text(value)[0] },
        },
      }),
    answer: ({ id }: Message, result: object = endTurn) => t.say({ id, result }),
    report: (...reports: object[]) => {
      for (const report of reports) fake.write(`r${JSON.stringify(report)}\n`);
    },
    worker: (id: string, status: string) =>
      t.report({ type: "worker", id, agent: "fixer", status }),
    /** the adapter checks that it has read every report before it decides on a wake. */
    async syncs(answer = true) {
      expect(await heard.next()).toBe("sync");
      if (answer) t.report({ type: "synced" });
    },
    /** nothing else reached the client, and the adapter has read every report so far. */
    async noMoreAfterReports() {
      const id = `marker${++markers}`;
      t.worker(id, "started");
      await t.sees(`main card S/${id}: fixer, running`);
    },
    /** a prompt that omp has started to answer. */
    async promptRuns(id: number, value: string): Promise<Message> {
      t.prompt(id, value);
      await t.sees(`answer ${id} messageId`, `main user_message ${value}`, "main running");
      const open = await t.asked("session/prompt");
      t.report({ type: "turn-start" });
      return open;
    },
    /** the main turn stopped while workers go on: omp keeps its prompt open, and T3 must keep omp. */
    async pauses() {
      t.report({ type: "turn-wait" });
      t.say({
        id: (await t.asked("_omp_t3/flush")).id,
        error: { code: -32603, message: "unknown" },
      });
      await t.sees("main idle end_turn +background");
    },
    /** no prompt is open and the adapter has settled. */
    async ends(open: Message) {
      t.answer(open);
      await t.sees("main idle end_turn");
      await t.syncs();
    },
    /** past the handshake, as T3 does it. */
    async handshake() {
      t.send({
        id: 1,
        method: "initialize",
        params: { protocolVersion: 2, clientCapabilities: {} },
      });
      const { id } = await t.asked("initialize");
      t.say({ id, result: { protocolVersion: 1, agentInfo: { name: "omp" }, authMethods: [] } });
      await t.sees("answer 1 protocolVersion,info,capabilities,authMethods");
      // Shows that the adapter knows the reporter, which a real omp introduces before the first prompt.
      await t.noMoreAfterReports();
    },
    async stop() {
      void adapter.stdin.end();
      await adapter.exited;
      await reading;
      fake.destroy();
      server.close();
    },
  };
  return t;
}

let t: Awaited<ReturnType<typeof start>>;
beforeEach(async () => {
  t = await start();
});
afterEach(() => t.stop());

test("a prompt is accepted, echoed, run and settled once", async () => {
  await t.handshake();
  const request = "<user_request>\nhello\n</user_request>\n\n<t3_code_instructions>\n";
  const sent = `${request}T3's own rules\n</t3_code_instructions>`;
  t.prompt(2, sent);
  expect((await t.message()).result?.messageId).toBeString();
  const echo = await t.message();
  expect(echo.params?.update).toMatchObject({
    sessionUpdate: "user_message",
    content: text(sent),
  });
  await t.sees("main running");
  const open = await t.asked("session/prompt");
  const asked = JSON.stringify(open.params?.prompt);
  expect(asked).toContain(JSON.stringify(`${request}## T3 Code\n`).slice(1, -1));
  expect(asked).not.toContain("T3's own rules");
  t.report({ type: "turn-start" });
  t.text("hi");
  t.answer(open);
  await t.sees("main says hi", "main idle end_turn");
  await t.syncs();
  await t.noMoreAfterReports();
});

test("a failed prompt settles as an error, and a wake that fails is not repeated", async () => {
  await t.handshake();
  const fails = async ({ id }: Message) => {
    t.say({ id, error: { code: -32000, message: "no credit" } });
    const { params } = await t.message();
    expect(params?.update).toMatchObject({
      state: "idle",
      stopReason: "error",
      error: { code: -32000, message: "no credit" },
    });
    await t.syncs();
    await t.noMoreAfterReports();
  };
  await fails(await t.promptRuns(2, "hello"));
  t.report({ type: "result-saved" });
  await t.sees("main running");
  await fails(await t.asked("session/prompt"));
});

test("a client that asks for version 1 gets omp's stream unchanged", async () => {
  const request = '{"id":1, "jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":1}}';
  t.write(request);
  expect(await t.heard()).toBe(request);
  const answer = '{"jsonrpc":"2.0", "id":1,"result":{"protocolVersion":1,"agentInfo":{}}}';
  t.print(answer);
  expect(await t.line()).toBe(answer);
  const prompt = '{"id":2, "jsonrpc":"2.0","method":"session/prompt","params":{"sessionId":"S"}}';
  t.write(prompt);
  expect(await t.heard()).toBe(prompt);
});

test("a late worker shows as a card, and its result resumes the thread once", async () => {
  await t.handshake();
  const open = await t.promptRuns(2, "start a worker");
  const event = (value: object) => t.report({ type: "worker-event", id: "A", event: value });
  t.worker("A", "started");
  event({ type: "assignment", text: "fix it" });
  t.report({ type: "worker-model", id: "A", model: "lab/small-1" });
  await t.sees(
    "main card S/A: fixer, running",
    "main card S/A: fixer · small-1, running",
    "S/A session_message fix it",
  );
  t.text("started");
  await t.sees("main says started");
  await t.pauses();

  event({ type: "message-start" });
  event({ type: "text", text: "fixed" });
  t.worker("A", "completed");
  await t.sees("S/A says fixed", "main card S/A: fixer · small-1, idle end_turn");

  t.report({ type: "turn-start" });
  await t.sees("main running");
  t.text("it is fixed");
  await t.sees("main says it is fixed");
  await t.ends(open);
  await t.noMoreAfterReports();
});

test("a pause keeps text in its own turn, whichever stream is ahead", async () => {
  await t.handshake();
  const open = await t.promptRuns(2, "start a worker");
  // The report overtakes the turn's last text.
  t.report({ type: "turn-wait" });
  const { id } = await t.asked("_omp_t3/flush");
  t.text("started");
  t.answer({ id }, {});
  await t.sees("main says started", "main idle end_turn +background");
  // The resumed turn's first text overtakes its report.
  t.text("done");
  await t.sees("main running", "main says done");
  t.report({ type: "turn-start" });
  await t.ends(open);
  await t.noMoreAfterReports();
});

test("a worker that finishes during the main turn causes no wake", async () => {
  await t.handshake();
  const open = await t.promptRuns(2, "start a worker");
  t.worker("A", "started");
  t.worker("A", "completed");
  await t.sees("main card S/A: fixer, running", "main card S/A: fixer, idle end_turn");
  t.text("used it");
  await t.sees("main says used it");
  await t.ends(open);
  await t.noMoreAfterReports();
});

test("a result saved as the turn ends wakes omp once, whichever stream is ahead", async () => {
  await t.handshake();
  const wake = async () => {
    await t.sees("main running");
    const open = await t.asked("session/prompt");
    t.report({ type: "turn-start" });
    t.text("read it");
    await t.sees("main says read it");
    await t.ends(open);
    await t.noMoreAfterReports();
  };
  // The report comes first.
  const first = await t.promptRuns(2, "one");
  t.report({ type: "result-saved" });
  await t.noMoreAfterReports();
  t.answer(first);
  await t.sees("main idle end_turn");
  await t.syncs();
  await wake();
  // The response comes first.
  const second = await t.promptRuns(3, "two");
  t.answer(second);
  await t.sees("main idle end_turn");
  await t.syncs(false);
  t.report({ type: "result-saved" }, { type: "synced" });
  await wake();
});

test("a result the turn has read causes no wake, though its reports come after the response", async () => {
  await t.handshake();
  t.prompt(2, "hello");
  await t.sees("answer 2 messageId", "main user_message hello", "main running");
  t.answer(await t.asked("session/prompt"));
  await t.sees("main idle end_turn");
  await t.syncs(false);
  t.report({ type: "result-saved" }, { type: "turn-start" }, { type: "synced" });
  await t.noMoreAfterReports();
});

test("two results close together are both read and leave no turn open", async () => {
  await t.handshake();
  await t.ends(await t.promptRuns(2, "start two workers"));
  t.report({ type: "result-saved" });
  await t.sees("main running");
  const first = await t.asked("session/prompt");
  // The second is saved before the wake's turn starts, so that turn reads both.
  t.report({ type: "result-saved" }, { type: "turn-start" });
  await t.ends(first);
  await t.noMoreAfterReports();
  // A second one saved after the turn started gets its own wake.
  t.report({ type: "result-saved" });
  await t.sees("main running");
  const second = await t.asked("session/prompt");
  t.report({ type: "turn-start" }, { type: "result-saved" });
  await t.ends(second);
  await t.sees("main running");
  const third = await t.asked("session/prompt");
  t.report({ type: "turn-start" });
  await t.ends(third);
  await t.noMoreAfterReports();
});

test("a prompt that arrives during a wake is held, then answered", async () => {
  await t.handshake();
  await t.ends(await t.promptRuns(2, "start a worker"));
  t.report({ type: "result-saved" });
  await t.sees("main running");
  const wake = await t.asked("session/prompt");
  t.report({ type: "turn-start" });
  t.prompt(3, "and now?");
  // omp gets this one, sent after the prompt, but not the prompt.
  t.send({ id: 4, method: "session/list", params: {} });
  t.answer(await t.asked("session/list"), {});
  await t.sees("answer 4 ");
  t.answer(wake);
  await t.sees(
    "main idle end_turn",
    "answer 3 messageId",
    "main user_message and now?",
    "main running",
  );
  const held = await t.asked("session/prompt");
  expect(held.params?.prompt).toEqual(text("and now?"));
  await t.ends(held);
  await t.noMoreAfterReports();
});

test("a prompt is answered while a worker still runs", async () => {
  await t.handshake();
  const open = await t.promptRuns(2, "start a worker");
  await t.pauses();
  t.prompt(3, "are you there?");
  // omp would queue the prompt until the worker is done, so its wait is cancelled first.
  await t.asked("session/cancel");
  t.answer(open, { stopReason: "cancelled" });
  await t.sees("answer 3 messageId", "main user_message are you there?", "main running");
  const chat = await t.asked("session/prompt");
  t.report({ type: "turn-start" });
  t.text("yes");
  await t.sees("main says yes");
  await t.ends(chat);
  await t.noMoreAfterReports();
});

test("a wait that ends without another turn lets T3 stop omp again", async () => {
  await t.handshake();
  const open = await t.promptRuns(2, "start a worker");
  await t.pauses();
  t.answer(open);
  await t.sees("main idle");
  await t.syncs();
  await t.noMoreAfterReports();
});

test("after the user cancels, a finished worker waits for the next prompt", async () => {
  await t.handshake();
  const open = await t.promptRuns(2, "start a worker");
  t.send({ method: "session/cancel", params: { sessionId: "S" } });
  await t.asked("session/cancel");
  t.answer(open, { stopReason: "cancelled" });
  await t.sees("main idle cancelled");
  await t.syncs();
  t.report({ type: "result-saved" });
  await t.noMoreAfterReports();
  await t.ends(await t.promptRuns(3, "go on"));
  await t.noMoreAfterReports();
});
