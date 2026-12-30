/**
 * Lets T3 Code drive a stock omp over ACP v2, with omp's `task` workers as native subagent cards.
 *
 *   T3 <-- ACP v2, stdio --> this process <-- ACP v1, stdio --> omp acp
 *                                  ^------ unix socket ------- reporter.ts, in every omp session
 *
 * @cc [label:architecture] t3.adapter-decides
 * Only this file starts turns or tells the client about state. The reporter only reports.
 *
 * @cc [label:product] t3.v1-passthrough
 * A client that asks for an ACP version below 2 gets omp's own v1 stream, byte for byte, and no worker cards.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { withOwnInstructions } from "./instructions.ts";
import type { Report, WorkerEvent } from "./reporter.ts";

type Fields = Record<string, unknown>;
type Id = string | number;
type RpcError = { code: number; message: string; data?: unknown };
type Option = Fields & { configId: string; category?: string };
type Update = Fields & { sessionUpdate: string };
type Command = Fields & { input?: { hint: string } | null };
interface Params extends Fields {
  sessionId?: string;
  protocolVersion?: number;
  prompt?: unknown[];
  mcpServers?: (Fields & { type?: string })[];
  update?: Update;
}
/** One JSON-RPC message: a request or notification has `method`, a response has `result` or `error`. */
interface Message {
  jsonrpc?: string;
  id?: Id;
  method?: string;
  params?: Params;
  result?: Fields;
  error?: RpcError;
}

/** One client-visible conversation, and what decides when it runs. */
interface Root {
  id: string;
  /** the request id of the one v1 prompt in flight, from the client or a wake. */
  open?: Id;
  /** the client was last told `running`. False with `open` set: omp's run waits for its workers. */
  running: boolean;
  turns: number;
  /** client prompts that arrived during `open`. omp cancels a running turn when another prompt arrives. */
  held: Message[];
  /** output that arrived while the run waits; the client would take it for a new turn. */
  waiting: Update[];
  /** a worker's result was saved and no turn has read it. */
  unanswered: boolean;
  /** the user stopped the session: no wake until they prompt again. */
  muted: boolean;
  options: Option[];
  reporter?: Socket;
  /** barriers sent to the reporter and not yet answered. */
  syncs: number;
  /** times omp's model started, to tell a pause from one that already ended. */
  starts: number;
}

interface Worker {
  root: Root;
  agentId: string;
  sessionId: string;
  parentId: string;
  agent: string;
  description?: string;
  model?: string;
  running: boolean;
  runs: number;
  /** this run's assignment: not seen yet, waiting for the model's name, or delivered. */
  assignment?: string | true;
  /** numbers the pieces its card shows. A thought counts too, so text after it starts a new message. */
  messages: number;
  /** a thinking card is open. */
  thinking: boolean;
  /** the current message has streamed text, so its end adds none. */
  streamed: boolean;
}

/** One omp session's connection. `backlog` holds a worker's reports until its own card exists. */
interface Reporter {
  socket: Socket;
  agentId: string;
  root?: Root;
  backlog: Report[];
}

const wakePrompt = [{ type: "text", text: "Background results were added above. Continue." }];
const cancelled: RpcError = { code: -32800, message: "Request cancelled" };
const stopReasons = { completed: "end_turn", failed: "error", aborted: "cancelled" };
const toolKinds: Record<string, string> = {
  read: "read",
  write: "edit",
  edit: "edit",
  bash: "execute",
  eval: "execute",
  grep: "search",
  glob: "search",
  web_search: "fetch",
};

/** Calls `onLine` for every complete line. Only `\n` ends one: JSON strings may hold other separators. */
function readLines(stream: Readable, onLine: (line: string) => void): void {
  let rest = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    const end = chunk.lastIndexOf("\n");
    if (end === -1) {
      rest += chunk;
      return;
    }
    const lines = (rest + chunk.slice(0, end)).split("\n");
    rest = chunk.slice(end + 1);
    for (const line of lines) if (line.trim()) onLine(line);
  });
}

function toV1Params(method: string | undefined, params: Params = {}): Params {
  if (method === "session/set_config_option") {
    const { type: _type, ...rest } = params;
    return rest;
  }
  const { replayFrom: _replayFrom, ...rest } = params;
  if (!rest.mcpServers) return rest;
  const mcpServers = rest.mcpServers.map(({ type, ...server }) =>
    type === "stdio" ? server : { type, ...server },
  );
  return { ...rest, mcpServers };
}

function toV1Method(method: string | undefined, params: Params | undefined): string | undefined {
  if (method === "auth/login") return "authenticate";
  return method === "session/resume" && params?.replayFrom ? "session/load" : method;
}

function toV2Options(options: unknown): Option[] {
  return (options as (Fields & { id: string })[]).map(({ id, ...option }) => ({
    ...option,
    configId: id,
  }));
}

function toV2Initialize({ agentInfo, authMethods = [] }: Fields): Fields {
  return {
    protocolVersion: 2,
    info: agentInfo,
    capabilities: {
      session: {
        prompt: { image: {}, embeddedContext: {} },
        mcp: { stdio: {}, http: {} },
        fork: {},
      },
    },
    authMethods: (authMethods as Fields[]).map(({ id, ...method }) => ({
      type: "agent",
      ...method,
      methodId: id,
    })),
  };
}

function toolTitle({ toolName, args, intent }: WorkerEvent & { type: "tool-start" }): string {
  const { command, path, pattern, query } = (args ?? {}) as Record<string, string | undefined>;
  if (toolName === "bash" && command) return `$ ${command}`;
  const subject = path ?? pattern ?? query;
  return intent ?? (subject ? `${toolName}: ${subject}` : toolName);
}

/** Translates between a v2 client and omp, and owns turn state and worker cards. */
class Bridge {
  #passthrough = false;
  #serial = 0;
  readonly #pending = new Map<Id, (response: Message) => void>();
  readonly #roots = new Map<string, Root>();
  readonly #workers = new Map<string, Worker>();
  readonly #reporters = new Set<Reporter>();
  readonly #toClient: (line: string) => void;
  readonly #toOmp: (line: string) => void;

  constructor(toClient: (line: string) => void, toOmp: (line: string) => void) {
    this.#toClient = toClient;
    this.#toOmp = toOmp;
  }

  // ---- client to omp

  fromClient(line: string): void {
    if (this.#passthrough) return this.#toOmp(line);
    const message: Message = JSON.parse(line);
    const { id, method, params } = message;
    const root = params?.sessionId ? this.#root(params.sessionId) : undefined;
    if (method === "initialize") {
      if ((params?.protocolVersion ?? 1) < 2) {
        this.#passthrough = true;
        return this.#toOmp(line);
      }
      return this.#initialize(message);
    }
    if (method === "session/prompt" && root) {
      if (root.open === undefined) this.#startClientPrompt(root, message);
      else {
        root.held.push(message);
        this.#stopWaiting(root);
      }
      return;
    }
    if ((method === "session/cancel" || method === "session/close") && root) {
      root.muted = true;
      for (const held of root.held.splice(0)) this.#send({ id: held.id, error: cancelled });
    }
    if (method !== undefined && id !== undefined)
      this.#pending.set(id, (response) => {
        if (method === "session/close" && root && !response.error) this.#closed(root);
        this.#send({ ...response, ...this.#sessionResult(response, params?.sessionId) });
      });
    if (method === undefined) return this.#toOmp(line);
    this.#ask({
      ...message,
      method: toV1Method(method, params),
      params: toV1Params(method, params),
    });
  }

  #initialize({ id, params }: Message): void {
    if (id === undefined) return;
    const { fs: _fs, ...clientCapabilities } = (params?.clientCapabilities ?? {}) as Fields;
    this.#pending.set(id, (response) =>
      this.#send(response.result ? { id, result: toV2Initialize(response.result) } : response),
    );
    this.#ask({
      id,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: { ...clientCapabilities, terminal: false },
        clientInfo: params?.clientInfo,
      },
    });
  }

  /** a session response without v1 modes: omp lists the mode among its options. */
  #sessionResult({ result }: Message, sessionId?: string): Pick<Message, "result"> {
    if (!result?.configOptions) return {};
    const { modes: _modes, ...rest } = result;
    const configOptions = toV2Options(result.configOptions);
    this.#root((result.sessionId as string | undefined) ?? sessionId ?? "").options = configOptions;
    return { result: { ...rest, configOptions } };
  }

  // ---- turns

  #root(id: string): Root {
    let root = this.#roots.get(id);
    if (!root) {
      root = {
        id,
        running: false,
        turns: 0,
        held: [],
        waiting: [],
        unanswered: false,
        muted: false,
        options: [],
        syncs: 0,
        starts: 0,
      };
      this.#roots.set(id, root);
    }
    return root;
  }

  #startClientPrompt(root: Root, { id, params }: Message): void {
    root.muted = false;
    const messageId = crypto.randomUUID();
    this.#send({ id, result: { messageId } });
    // T3 recognises its own message by equality, so the content goes back untouched.
    this.#update(root.id, { sessionUpdate: "user_message", messageId, content: params?.prompt });
    this.#startTurn(root, { ...params, prompt: withOwnInstructions(params?.prompt ?? []) });
  }

  /**
   * @cc [label:product] t3.one-idle-per-turn
   * Every `running` ends in exactly one `idle`, whatever ends the turn; otherwise the T3 thread stays busy.
   */
  #startTurn(root: Root, params: Params = {}): void {
    const id = this.#ownId();
    root.open = id;
    this.#pending.set(id, ({ result, error }) => {
      const { stopReason, usage } = result ?? {};
      const waited = !root.running;
      root.open = undefined;
      root.waiting = [];
      this.#idle(root, error ? { stopReason: "error", error } : { stopReason, usage });
      const next = root.held.shift();
      if (next) return this.#startClientPrompt(root, next);
      // The wait ended without another turn, so this idle takes back its background entry.
      if (waited) this.#update(root.id, { sessionUpdate: "state_update", state: "idle" });
      this.#settle(root);
    });
    this.#running(root);
    this.#ask({ id, method: "session/prompt", params: { ...params, sessionId: root.id } });
  }

  #running(root: Root): void {
    if (root.running) return;
    root.running = true;
    root.turns++;
    this.#update(root.id, { sessionUpdate: "state_update", state: "running" });
    for (const update of root.waiting.splice(0)) this.#update(root.id, update);
  }

  #idle(root: Root, outcome: Fields): void {
    if (!root.running) return;
    root.running = false;
    this.#update(root.id, { sessionUpdate: "state_update", state: "idle", ...outcome });
  }

  /**
   * @cc [label:product] t3.idle-while-workers-run
   * omp keeps one v1 prompt open until every background worker or job is done, and resumes it by itself for
   * each result. The client sees that as separate turns: idle when the model stops to wait, running when it
   * resumes. The wait's idle lists background work, without which T3 stops an idle omp after two minutes.
   */
  #waitForWorkers(root: Root): void {
    const { open, starts } = root;
    if (open === undefined || !root.running) return;
    const id = this.#ownId();
    // The report can overtake the turn's last text. omp refuses this unknown method, after that text.
    this.#pending.set(id, () => {
      if (root.open !== open || root.starts !== starts) return;
      this.#idle(root, { stopReason: "end_turn", background: [{ type: "omp_run" }] });
      this.#stopWaiting(root);
    });
    this.#ask({ id, method: "_omp_t3/flush", params: { sessionId: root.id } });
  }

  /** omp queues a prompt behind a waiting run. Cancelling the wait frees it, and the workers go on. */
  #stopWaiting(root: Root): void {
    if (root.running || !root.held.length) return;
    this.#ask({ method: "session/cancel", params: { sessionId: root.id } });
  }

  #ownId(): Id {
    return `omp-t3:${++this.#serial}`;
  }

  /** The turn's response can overtake its reports, so read those before deciding on a wake. */
  #settle(root: Root): void {
    if (!root.reporter) return this.#wakeIfOwed(root);
    root.syncs++;
    root.reporter.write("\n");
  }

  /**
   * @cc [label:product] t3.wake-once
   * A result saved while no prompt is open starts one turn, unless the user stopped the session or a turn has
   * since read it. T3 opens a continuation turn by itself, so a wake shows no user message.
   */
  #wakeIfOwed(root: Root): void {
    if (!root.unanswered || root.muted || root.open !== undefined || root.syncs > 0) return;
    // Cleared here too: a wake that fails before its turn starts must not repeat itself.
    root.unanswered = false;
    this.#startTurn(root, { prompt: wakePrompt });
  }

  #closed(root: Root): void {
    for (const [key, worker] of this.#workers) {
      if (worker.root !== root) continue;
      if (worker.running) {
        this.#endThought(worker);
        this.#workerState(worker, { state: "idle", stopReason: "cancelled" });
      }
      this.#workers.delete(key);
    }
    if (root.open !== undefined) this.#pending.delete(root.open);
    this.#idle(root, { stopReason: "cancelled" });
    this.#roots.delete(root.id);
  }

  // ---- omp to client

  fromOmp(line: string): void {
    if (this.#passthrough) return this.#toClient(line);
    const message: Message = JSON.parse(line);
    const { id, method, params } = message;
    if (method === undefined && id !== undefined) {
      const settle = this.#pending.get(id);
      this.#pending.delete(id);
      settle?.(message);
    } else if (method === "session/update" && params?.sessionId && params.update) {
      const root = this.#root(params.sessionId);
      const update = this.#toV2Update(root, params.update);
      if (update && !this.#withhold(root, update))
        this.#send({ ...message, params: { ...params, update } });
    } else if (method === "session/request_permission" && params) {
      const { toolCall, ...rest } = params;
      const { title = "Permission required" } = toolCall as Fields;
      const subject = { type: "tool_call", toolCall };
      this.#send({ ...message, params: { ...rest, title, subject } });
    } else this.#send(message);
  }

  /** New model output proves the run resumed, even before the reporter says so; the rest waits for that. */
  #withhold(root: Root, update: Update): boolean {
    if (root.open === undefined || root.running) return false;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
        this.#running(root);
        return false;
      case "tool_call_update":
      case "plan_update":
      case "user_message_chunk":
        root.waiting.push(update);
        return true;
      default:
        return false;
    }
  }

  #toV2Update(root: Root, update: Update): Update | undefined {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "agent_message_chunk":
      case "agent_thought_chunk":
        return { messageId: `${update.sessionUpdate}:${root.turns}`, ...update };
      case "tool_call":
        return { ...update, sessionUpdate: "tool_call_update" };
      case "plan": {
        const { entries } = update;
        return { sessionUpdate: "plan_update", plan: { type: "items", planId: "plan", entries } };
      }
      case "config_option_update":
        root.options = toV2Options(update.configOptions);
        return { ...update, configOptions: root.options };
      case "current_mode_update":
        if (!root.options.length) return undefined;
        root.options = root.options.map((option) =>
          option.category === "mode" ? { ...option, currentValue: update.currentModeId } : option,
        );
        return { sessionUpdate: "config_option_update", configOptions: root.options };
      case "available_commands_update": {
        const availableCommands = (update.availableCommands as Command[]).map((command) =>
          command.input ? { ...command, input: { type: "text", ...command.input } } : command,
        );
        return { ...update, availableCommands };
      }
      default:
        return update;
    }
  }

  // ---- reporter

  /**
   * @cc [label:security] t3.own-process-only
   * Reports count only when their first line names the omp process this adapter started. An `omp` run by the
   * agent's shell inherits `OMP_T3_SOCKET` and would otherwise pose as the main session. Worker threads
   * share the pid.
   */
  connect(socket: Socket, ompPid: number | undefined): void {
    let reporter: Reporter | undefined;
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (!reporter) return;
      this.#reporters.delete(reporter);
      const { root } = reporter;
      if (root?.reporter !== socket) return;
      root.reporter = undefined;
      root.syncs = 0;
      this.#wakeIfOwed(root);
    });
    readLines(socket, (line) => {
      const report: Report = JSON.parse(line);
      if (reporter) return this.#report(reporter, report);
      if (report.type !== "hello" || report.pid !== ompPid || this.#passthrough) {
        socket.destroy();
        return;
      }
      reporter = { socket, agentId: report.agentId, backlog: [] };
      this.#reporters.add(reporter);
      if (report.kind === "main") {
        reporter.root = this.#root(report.sessionId);
        reporter.root.reporter = socket;
      } else {
        reporter.root = [...this.#workers.values()].find(
          (worker) => worker.agentId === report.agentId,
        )?.root;
      }
    });
  }

  #report(reporter: Reporter, report: Report): void {
    const { root } = reporter;
    if (!root) {
      reporter.backlog.push(report);
      return;
    }
    switch (report.type) {
      case "turn-start":
        root.unanswered = false;
        root.starts++;
        if (root.open !== undefined) this.#running(root);
        return;
      case "turn-wait":
        return this.#waitForWorkers(root);
      case "result-saved":
        root.unanswered = true;
        return this.#wakeIfOwed(root);
      case "synced":
        root.syncs--;
        return this.#wakeIfOwed(root);
      case "worker":
        return this.#lifecycle(reporter, root, report);
      case "worker-model":
      case "worker-event": {
        const worker = this.#workers.get(`${root.id}/${report.id}`);
        if (!worker) return;
        if (report.type === "worker-event") return this.#workerEvent(worker, report.event);
        worker.model = report.model;
        this.#deliverAssignment(worker);
      }
    }
  }

  // ---- worker cards

  #lifecycle(reporter: Reporter, root: Root, report: Report & { type: "worker" }): void {
    const { id: agentId, agent, description, status } = report;
    const sessionId = `${root.id}/${agentId}`;
    let worker = this.#workers.get(sessionId);
    if (status !== "started") {
      if (!worker) return;
      this.#deliverAssignment(worker, false);
      this.#endThought(worker);
      worker.running = false;
      return this.#workerState(worker, { state: "idle", stopReason: stopReasons[status] });
    }
    if (!worker) {
      const parentId =
        reporter.socket === root.reporter ? root.id : `${root.id}/${reporter.agentId}`;
      worker = {
        root,
        agentId,
        sessionId,
        parentId,
        agent,
        description,
        running: true,
        runs: 0,
        messages: 0,
        thinking: false,
        streamed: false,
      };
      this.#workers.set(sessionId, worker);
    }
    worker.running = true;
    worker.runs++;
    worker.assignment = undefined;
    this.#workerState(worker, { state: "running" });
    for (const child of this.#reporters) {
      if (child.root || child.agentId !== agentId) continue;
      child.root = root;
      for (const waiting of child.backlog.splice(0)) this.#report(child, waiting);
    }
  }

  #workerState({ parentId, sessionId, agent, model, description }: Worker, state: Fields): void {
    // omp names a model `provider/model`, sometimes behind a routing prefix.
    const title = model ? `${agent} · ${model.slice(model.lastIndexOf("/") + 1)}` : agent;
    this.#update(parentId, {
      sessionUpdate: "subagent_update",
      sessionId,
      title,
      description,
      state,
    });
  }

  /** T3 makes the card, and fixes its title, on the assignment: so it waits for the model's name. */
  #deliverAssignment(worker: Worker, waitForModel = true): void {
    const { assignment, sessionId, parentId, runs, model } = worker;
    if (typeof assignment !== "string" || (waitForModel && !model)) return;
    worker.assignment = true;
    this.#workerState(worker, { state: "running" });
    this.#update(sessionId, {
      sessionUpdate: "session_message",
      messageId: `assignment:${sessionId}:${runs}`,
      senderSessionId: parentId,
      recipientSessionId: sessionId,
      content: [{ type: "text", text: assignment }],
    });
  }

  #workerEvent(worker: Worker, event: WorkerEvent): void {
    if (event.type === "assignment") {
      // Later agent messages in the same run are omp's own notices.
      worker.assignment ??= event.text;
      return this.#deliverAssignment(worker);
    }
    this.#deliverAssignment(worker, false);
    const { sessionId } = worker;
    // A tool from an earlier message can end mid-thought; everything else proves the thought is over.
    if (event.type !== "thought" && event.type !== "tool-end") this.#endThought(worker);
    switch (event.type) {
      case "message-start":
        worker.messages++;
        worker.streamed = false;
        return;
      case "thought":
        return this.#workerThought(worker, event.text);
      case "thought-end":
        return;
      case "text":
        worker.streamed = true;
        return this.#workerText(worker, event.text);
      case "message-end":
        if (!worker.streamed && event.text) this.#workerText(worker, event.text);
        return;
      case "tool-start":
        return this.#update(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId,
          name: event.toolName,
          title: toolTitle(event),
          kind: toolKinds[event.toolName] ?? "other",
          status: "in_progress",
          rawInput: event.args,
        });
      case "tool-end":
        return this.#update(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId,
          status: event.isError ? "failed" : "completed",
          content: [{ type: "content", content: { type: "text", text: event.text } }],
        });
    }
  }

  #workerText({ sessionId, messages }: Worker, text: string): void {
    this.#update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: `${sessionId}:${messages}`,
      content: { type: "text", text },
    });
  }

  /**
   * @cc [label:ceiling] t3.thoughts-as-tools
   * T3 ignores `agent_thought_chunk` on a subagent's session but stores its tool calls, so each thinking
   * block of a worker is sent as one "Thinking" tool call, and never as both.
   * until: T3 stores agent_thought_chunk for ACP subagent sessions
   */
  #workerThought(worker: Worker, text: string): void {
    const { sessionId } = worker;
    if (!worker.thinking) {
      worker.thinking = true;
      worker.messages++;
      this.#update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: `thought:${worker.messages}`,
        title: "Thinking",
        kind: "think",
        status: "in_progress",
      });
    }
    this.#update(sessionId, {
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: `thought:${worker.messages}`,
      content: { type: "content", content: { type: "text", text } },
    });
  }

  #endThought(worker: Worker): void {
    if (!worker.thinking) return;
    worker.thinking = false;
    this.#update(worker.sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: `thought:${worker.messages}`,
      status: "completed",
    });
  }

  // ---- wire

  #update(sessionId: string, update: Update): void {
    this.#send({ method: "session/update", params: { sessionId, update } });
  }
  #send(message: Message): void {
    this.#toClient(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }
  #ask(message: Message): void {
    this.#toOmp(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }
}

/** Runs `omp <args>` behind the adapter on this process's stdio until omp exits, then exits with its code. */
export async function run(args: string[]): Promise<void> {
  if (process.env.OMP_T3_SOCKET) {
    console.error("omp t3 adapter: it started itself. Set OMP_T3_BIN to the real omp.");
    process.exit(1);
  }
  const directory = mkdtempSync(join(tmpdir(), "omp-t3-"));
  const path = join(directory, "socket");
  const server = createServer().listen(path);
  // omp's reporter connects once and does not retry.
  await once(server, "listening");
  const omp = spawn(
    process.env.OMP_T3_BIN || "omp",
    [...args, "--extension", join(import.meta.dir, "reporter.ts")],
    { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, OMP_T3_SOCKET: path } },
  );
  const bridge = new Bridge(
    (line) => process.stdout.write(`${line}\n`),
    (line) => omp.stdin.write(`${line}\n`),
  );
  const exit = (code: number) => {
    rmSync(directory, { recursive: true, force: true });
    process.stdout.write("", () => process.exit(code));
  };
  server.on("connection", (socket) => bridge.connect(socket, omp.pid));
  omp.on("error", (error) => {
    console.error(`omp t3 adapter: could not start omp: ${error.message}`);
    exit(127);
  });
  // "close" comes after omp's last output has been read.
  omp.on("close", (code, signal) => {
    server.close();
    exit(code ?? 128 + (signal ? constants.signals[signal] : 0));
  });
  // omp may exit before it has read everything; its exit code tells the client.
  omp.stdin.on("error", () => omp.stdin.destroy());
  readLines(omp.stdout, (line) => bridge.fromOmp(line));
  readLines(process.stdin, (line) => bridge.fromClient(line));
  process.stdin.on("end", () => omp.stdin.end());
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => omp.kill(signal));
}
