import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { connect, type Socket } from "node:net";

/** What one omp session tells the adapter. One JSON object per line, in the order things happened. */
export type Report =
  | {
      type: "hello";
      pid: number;
      agentId: string;
      kind: "main" | "sub";
      sessionId: string;
    }
  | {
      type: "worker";
      id: string;
      agent: string;
      description?: string;
      status: "started" | "completed" | "failed" | "aborted";
    }
  | { type: "worker-model"; id: string; model: string }
  | { type: "worker-event"; id: string; event: WorkerEvent }
  | { type: "turn-start" | "turn-wait" | "result-saved" | "synced" };

/** The parts of a worker's session events its card shows. */
export type WorkerEvent =
  | { type: "assignment"; text: string }
  | { type: "message-start" | "thought-end" }
  | { type: "text" | "thought"; text: string }
  | { type: "message-end"; text: string }
  | { type: "tool-start"; toolCallId: string; toolName: string; args?: unknown; intent?: string }
  | { type: "tool-end"; toolCallId: string; isError: boolean; text: string };

type Content = string | { type: string; text?: string }[];
/** The fields read from omp's session events; which are present depends on `type`. */
interface HostEvent {
  type: string;
  message?: { role: string; attribution?: string; content?: Content; errorMessage?: string };
  assistantMessageEvent?: { type: string; delta?: string };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  intent?: string;
  isError?: boolean;
  result?: { content?: Content };
}

function schemas(zod: ExtensionAPI["zod"]) {
  const text = zod.string().optional();
  const content = zod
    .union([zod.string(), zod.array(zod.object({ type: zod.string(), text }))])
    .optional();
  return {
    lifecycle: zod.object({
      id: zod.string(),
      agent: zod.string(),
      description: text,
      status: zod.enum(["started", "completed", "failed", "aborted"]),
    }),
    progress: zod.object({
      progress: zod.object({ id: zod.string(), resolvedModel: zod.string() }),
    }),
    event: zod.object({
      id: zod.string(),
      event: zod.object({
        type: zod.string(),
        message: zod
          .object({ role: zod.string(), attribution: text, content, errorMessage: text })
          .optional(),
        assistantMessageEvent: zod.object({ type: zod.string(), delta: text }).optional(),
        toolCallId: text,
        toolName: text,
        args: zod.unknown().optional(),
        intent: text,
        isError: zod.boolean().optional(),
        result: zod.object({ content }).optional(),
      }),
    }),
  };
}

function plainText(content: Content = ""): string {
  if (typeof content === "string") return content;
  return content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
}

function workerEvent(event: HostEvent): WorkerEvent | undefined {
  const { toolCallId = "", toolName = "", args, intent, isError = false } = event;
  const { role, attribution, content, errorMessage = "" } = event.message ?? {};
  const { type: part, delta } = event.assistantMessageEvent ?? {};
  switch (event.type) {
    case "message_start":
      return role === "assistant" ? { type: "message-start" } : undefined;
    case "message_update":
      if (delta && part === "text_delta") return { type: "text", text: delta };
      if (delta && part === "thinking_delta") return { type: "thought", text: delta };
      return part === "thinking_end" ? { type: "thought-end" } : undefined;
    case "message_end": {
      const text = plainText(content);
      if (role === "assistant") return { type: "message-end", text: text || errorMessage };
      return role === "user" && attribution === "agent" ? { type: "assignment", text } : undefined;
    }
    case "tool_execution_start":
      return { type: "tool-start", toolCallId, toolName, args, intent };
    case "tool_execution_end":
      return { type: "tool-end", toolCallId, isError, text: plainText(event.result?.content) };
    default:
      return undefined;
  }
}

const formatting = `## Formatting in T3 Code
Replies here show in T3 Code's chat, not a terminal. This overrides any earlier formatting advice.
- NEVER use \`$…$\` math, \\textcolor, \\colorbox or \\fcolorbox: they show as raw code. The theme colors headings, bold, inline code, lists and tables, so plain Markdown is enough.
- Put a risk, a blocker or a decision the user must make in a callout: \`> [!WARNING]\` or \`> [!IMPORTANT]\` on its own line, then the text on \`> \` lines. Use at most two per reply, and none when nothing needs attention.
- Show a short before and after of code or config in a \`\`\`diff block.`;

/**
 * Tells the T3 adapter what an omp session and its direct workers do. The adapter starts omp with this
 * extension; without `OMP_T3_SOCKET` it does nothing.
 *
 * @cc [label:architecture] t3.reporter-only-reports
 * It never starts a turn or picks what the client sees: the adapter alone does, or turns would be doubled.
 * Besides reporting, it only adds T3's formatting rules to the system prompt. It adds them here because
 * omp's `--append-system-prompt` flag would replace the user's `APPEND_SYSTEM.md`.
 * omp loads it into every worker session too, and each session's bus carries only its direct children, so
 * each instance reports its own children and nesting is known, never guessed.
 *
 * @cc [label:product] t3.reporter-is-harmless
 * A lost adapter never affects omp: reports are dropped and the session carries on.
 */
export default function reporter(pi: ExtensionAPI): void {
  const path = process.env.OMP_T3_SOCKET;
  if (!path) return;
  const schema = schemas(pi.zod);
  let socket: Socket | undefined;
  const report = (message: Report) => {
    if (socket?.writable) socket.write(`${JSON.stringify(message)}\n`);
  };

  pi.on("session_start", (_event, context) => {
    socket?.destroy();
    socket = connect(path);
    socket.unref();
    socket.on("error", () => socket?.destroy());
    // The adapter sends one byte to learn that it has read every report made so far.
    socket.on("data", (bytes) => {
      for (const _byte of bytes) report({ type: "synced" });
    });
    const { id: agentId, kind } = context.agent;
    const sessionId = context.sessionManager.getSessionId();
    report({ type: "hello", pid: process.pid, agentId, kind, sessionId });
  });
  pi.on("session_shutdown", () => {
    socket?.end();
  });

  pi.on("before_agent_start", ({ systemPrompt }) => ({
    systemPrompt: [...systemPrompt, formatting],
  }));
  pi.on("agent_start", (_event, context) => {
    if (context.agent.kind === "main") report({ type: "turn-start" });
  });
  pi.on("agent_end", ({ awaitingAsyncWork }, context) => {
    if (awaitingAsyncWork && context.agent.kind === "main") report({ type: "turn-wait" });
  });
  pi.on("message_end", ({ message }, context) => {
    const late = message.role === "custom" && message.customType === "async-result";
    // Inside a running turn the model reads the result anyway.
    if (late && context.agent.kind === "main" && context.isIdle()) report({ type: "result-saved" });
  });

  pi.events.on("task:subagent:lifecycle", (payload) => {
    const parsed = schema.lifecycle.safeParse(payload);
    if (parsed.success) report({ type: "worker", ...parsed.data });
  });
  pi.events.on("task:subagent:progress", (payload) => {
    const parsed = schema.progress.safeParse(payload);
    if (!parsed.success) return;
    const { id, resolvedModel: model } = parsed.data.progress;
    report({ type: "worker-model", id, model });
  });
  pi.events.on("task:subagent:event", (payload) => {
    const parsed = schema.event.safeParse(payload);
    const event = parsed.success && workerEvent(parsed.data.event);
    if (event) report({ type: "worker-event", id: parsed.data.id, event });
  });
}
