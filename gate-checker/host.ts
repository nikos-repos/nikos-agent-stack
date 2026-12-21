import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";
import type { StopDecision, StopEvent } from "../stop-slot.ts";
import type {
  FrustrationInput,
  Level,
  MutationLease,
  ToolCall,
  ToolInput,
  ToolResult,
} from "./contract.ts";

// omp's zod validates each untrusted host event before a handler reads it.
type Schema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
// a content block as omp sends it: text, image, thinking, or tool call; only text blocks carry `text`.
type ContentBlock = { type: string; text?: string };
type Notice = "info" | "warning" | "error";

/**
 * What the gate root answers when omp calls. This file owns every omp event name, payload schema and
 * registration; the root sees only validated, typed values.
 */
export interface GateHost {
  /** the session's mutation lease; the hooks release it and answer `/gates lease` with it. */
  readonly mutationLease: MutationLease;
  subagentEvent(event: unknown): void;
  childEnded(sessionFile: string): void;
  sessionStart(context: ExtensionContext): void;
  restoreJournal(context: ExtensionContext): void;
  sessionSwitch(context: ExtensionContext): void;
  userInput(text: string, context: ExtensionContext): void;
  startRequest(context: ExtensionContext): void;
  /** the child instructions while the gate is enabled, else null. */
  childInstructions(): string | null;
  /** the block reason, or null when the call may run. */
  toolCall(call: ToolCall, context: ExtensionContext): Promise<string | null>;
  /** a notice to append to the result, or null. */
  toolResult(result: ToolResult, context: ExtensionContext): string | null;
  sessionStop(event: StopEvent, context: ExtensionContext): Promise<StopDecision>;
  gatesStatus(context: ExtensionContext): void;
  applyLevel(level: Level, context: ExtensionContext): void;
  applyVerify(command: string, context: ExtensionContext): void;
  notify(context: ExtensionContext, message: string, level: Notice): void;
  recordFrustration(
    params: FrustrationInput,
    context: ExtensionContext,
  ): { isError: boolean; text: string };
}

const gatesUsage =
  "usage: /gates [status] | enable lo|med|hi | disable | verify [<command>|off] | lease [status|on|off]";
const gatesSubcommands: Record<string, string> = {
  status: "show the active level",
  enable: "set the level: lo, med, or hi",
  disable: "turn every gate off",
  verify: "show, set, or clear (off) this repository's verify command",
  lease: "show or change this session's mutation lease",
};
const subcommandOptions: Record<string, string[]> = {
  enable: ["lo", "med", "hi"],
  lease: ["status", "on", "off"],
};

function parseEvent<T>(schema: Schema<T>, value: unknown): T | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
function extractText(content: string | ContentBlock[] | null | undefined): string {
  if (!Array.isArray(content)) return content ?? "";
  return content
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .join("\n");
}
const patchHeader = /^[ \t]*\[(.+)#[0-9a-f]{4}\][ \t]*\r?$/gim;
const expandHome = (path: string): string =>
  path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
/** a write or edit call's input with its target files spelled out; any other call's input as it came. */
function namedTargets(
  toolName: string,
  { input: patch, _input, ...input }: ToolInput & { input?: string; _input?: string },
): ToolInput {
  if (toolName === "write" && input.path) return { ...input, path: expandHome(input.path) };
  if (toolName !== "edit") return input;
  const headers = [...(patch ?? _input ?? "").matchAll(patchHeader)].map(([, path]) =>
    path.trim().replace(/^(?:'([^']*)'|"([^"]*)")$/, "$1$2"),
  );
  const paths = input.paths ?? (input.path ? [input.path] : headers);
  return paths.length ? { ...input, paths: paths.map(expandHome) } : input;
}
/** the text blocks of the last assistant message on the session branch, or null when there is none. */
export function lastAssistantText(context: ExtensionContext): string | null {
  const branch = context.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type === "message" && entry.message.role === "assistant")
      return extractText(entry.message.content);
  }
  return null;
}

function hostSchemas(zod: ExtensionAPI["zod"]) {
  const taskItem = zod.object({ task: zod.string().optional(), context: zod.string().optional() });
  const toolInput = zod.object({
    cwd: zod.string().optional(),
    path: zod.string().optional(),
    paths: zod.array(zod.string()).optional(),
    content: zod.string().optional(),
    input: zod.string().optional(),
    _input: zod.string().optional(),
    command: zod.string().optional(),
    task: zod.string().optional(),
    context: zod.string().optional(),
    tasks: zod.array(taskItem).optional(),
  });
  // results mix text with image and other blocks; one non-text block must not reject the whole event.
  const content = zod.union([
    zod.string(),
    zod.array(zod.object({ type: zod.string(), text: zod.string().optional() })),
  ]);
  const boolean = zod.union([zod.literal(true), zod.literal(false)]);
  const manifestData = zod.object({
    changed: zod.array(zod.string()).optional(),
    changedFiles: zod.array(zod.string()).optional(),
    changed_files: zod.array(zod.string()).optional(),
    manifest: zod.array(zod.string()).optional(),
  });
  const resultItem = zod.object({
    id: zod.string(),
    output: zod.string().optional(),
    structuredOutput: zod.object({ data: manifestData.optional() }).optional(),
  });
  const editedFile = { path: zod.string().optional(), diff: zod.string().optional() };
  const details = zod.object({
    ...editedFile,
    perFileResults: zod.array(zod.object(editedFile)).optional(),
    results: zod.array(resultItem).optional(),
  });
  return {
    toolCall: zod.object({
      toolName: zod.string(),
      toolCallId: zod.string(),
      input: toolInput,
      sessionId: zod.string().optional(),
    }),
    toolResult: zod.object({
      toolName: zod.string(),
      toolCallId: zod.string(),
      input: toolInput,
      content,
      details: details.optional(),
      isError: boolean,
    }),
    toolEnd: zod.object({ toolCallId: zod.string(), isError: boolean }),
    lifecycle: zod.object({
      id: zod.string(),
      status: zod.string().optional(),
      sessionFile: zod.string().optional(),
    }),
    subagentEvent: zod.object({
      id: zod.string(),
      event: zod.object({
        type: zod.string(),
        message: zod.object({ role: zod.string(), content }),
      }),
    }),
    agentEnd: zod.object({ willContinue: zod.literal(true).optional() }),
    event: zod.object({ stop_hook_active: boolean.optional() }),
    input: zod.object({
      text: zod.string(),
      source: zod.union([zod.literal("interactive"), zod.literal("rpc")]),
    }),
  };
}

function registerGatesCommand(pi: ExtensionAPI, gate: GateHost): void {
  pi.registerCommand("gates", {
    description:
      "show the gate level, or: enable lo|med|hi, disable, verify [<command>|off], lease [status|on|off]",
    getArgumentCompletions: (prefix: string) => {
      const space = prefix.indexOf(" ");
      if (space === -1) {
        const matches = Object.entries(gatesSubcommands)
          .filter(([name]) => name.startsWith(prefix.toLowerCase()))
          .map(([name, description]) => ({ value: `${name} `, label: name, description }));
        return matches.length ? matches : null;
      }
      const subcommand = prefix.slice(0, space).toLowerCase();
      const typed = prefix
        .slice(space + 1)
        .trim()
        .toLowerCase();
      const options = Object.hasOwn(subcommandOptions, subcommand)
        ? subcommandOptions[subcommand]
        : [];
      const matches = options
        .filter((option) => option.startsWith(typed))
        .map((option) => ({ value: `${subcommand} ${option}`, label: option }));
      return matches.length ? matches : null;
    },
    handler: async (args, context) => {
      const trimmed = args.trim();
      const subcommand = trimmed.split(/\s+/, 1)[0].toLowerCase();
      const rest = trimmed.slice(subcommand.length).trim();
      switch (subcommand) {
        case "":
        case "status":
          if (rest) break;
          gate.gatesStatus(context);
          return;
        case "enable": {
          const level = rest.toLowerCase();
          if (level === "lo" || level === "med" || level === "hi") gate.applyLevel(level, context);
          else gate.notify(context, "usage: /gates enable lo|med|hi", "error");
          return;
        }
        case "disable":
          if (rest) break;
          gate.applyLevel("off", context);
          return;
        case "verify":
          gate.applyVerify(rest, context);
          return;
        case "lease":
          await gate.mutationLease.command(rest, context);
          return;
      }
      gate.notify(context, gatesUsage, "error");
    },
  });
}

type Taxonomy = { types: string[]; severities: string[] };
function registerFrustrationTool(pi: ExtensionAPI, gate: GateHost, taxonomy: Taxonomy): void {
  const { zod } = pi;
  const { types, severities } = taxonomy;
  const parameters = zod.object({
    agent_id: zod.string().describe('your assigned id (e.g. "main" or the subagent id)'),
    primary_goal: zod.string().describe("the goal you were assigned for this request"),
    complaint: zod
      .string()
      .describe('what went wrong or what blocked you; use "none" with type "none"'),
    type: zod
      .string()
      .describe(
        `one of ${types.join(", ")}, or a type from the repo's .omp/gates-frustrations.json`,
      ),
    severity: zod.string().describe(`one of ${severities.join(", ")}; type "none" requires low`),
    evidence: zod
      .array(
        zod.union([
          zod.object({ kind: zod.literal("gate"), event_id: zod.string(), rule: zod.string() }),
          zod.object({
            kind: zod.literal("snapshot"),
            path: zod.string(),
            line: zod.number(),
            digest: zod.string(),
            claim: zod.string(),
          }),
          zod.object({
            kind: zod.literal("command"),
            command: zod.string(),
            exit_code: zod.number(),
            output: zod.string(),
          }),
        ]),
      )
      .min(1),
  });
  pi.registerTool({
    name: "record_frustration",
    label: "record frustration",
    description: "log friction from the current session. papercuts count even when nothing failed.",
    approval: "write",
    parameters,
    execute: async (_toolCallId, params, _signal, _onUpdate, context) => {
      const { isError, text } = gate.recordFrustration(params, context);
      const content = [{ type: "text" as const, text }];
      return isError ? { isError, content } : { content };
    },
  });
}

/**
 * register the /gates command, the record_frustration tool and every omp hook the gate answers.
 * `taxonomy` holds the fixed frustration types and severities the tool schema names.
 */
export function registerHost(pi: ExtensionAPI, gate: GateHost, taxonomy: Taxonomy): void {
  const schemas = hostSchemas(pi.zod);
  registerGatesCommand(pi, gate);
  registerFrustrationTool(pi, gate, taxonomy);
  pi.events.on("task:subagent:event", (payload: unknown) => {
    const parsed = parseEvent(schemas.subagentEvent, payload);
    if (parsed) gate.subagentEvent(parsed);
  });
  pi.events.on("task:subagent:lifecycle", (payload: unknown) => {
    const parsed = parseEvent(schemas.lifecycle, payload);
    if (parsed?.sessionFile && ["completed", "failed", "aborted"].includes(parsed.status ?? ""))
      gate.childEnded(parsed.sessionFile);
  });
  pi.on("agent_end", (event) => {
    if (!parseEvent(schemas.agentEnd, event)?.willContinue)
      gate.mutationLease.releaseAll("agent_end");
  });
  pi.on("session_start", (event, context) => {
    if (parseEvent(schemas.event, event)) gate.sessionStart(context);
  });
  pi.on("session_branch", (event, context) => {
    if (parseEvent(schemas.event, event)) gate.restoreJournal(context);
  });
  pi.on("session_tree", (event, context) => {
    if (parseEvent(schemas.event, event)) gate.restoreJournal(context);
  });
  pi.on("session_switch", (event, context) => {
    if (parseEvent(schemas.event, event)) gate.sessionSwitch(context);
  });
  pi.on("session_shutdown", (event) => {
    if (parseEvent(schemas.event, event)) gate.mutationLease.releaseAll("session_shutdown");
  });
  pi.on("input", (event, context) => {
    const parsed = parseEvent(schemas.input, event);
    if (parsed) gate.userInput(parsed.text, context);
  });
  pi.on("agent_start", (event, context) => {
    if (parseEvent(schemas.event, event)) gate.startRequest(context);
  });
  /**
   * @cc [label:ceiling] gate.child-contract-system-prompt
   * Every sub agent's system prompt carries the child instructions while the gate is enabled, whatever its task.
   * The contract rides the child's system prompt, not the parent's task arguments: a rewritten argument persists
   * in parent history, the model copies it into later spawns, and it compounds.
   * until: omp can send instructions to child agents only.
   */
  pi.on("before_agent_start", ({ systemPrompt }, context) => {
    const instructions = context.agent?.kind === "sub" ? gate.childInstructions() : null;
    if (instructions) return { systemPrompt: [...systemPrompt, instructions] };
  });
  pi.on("tool_call", async (event, context) => {
    const parsed = parseEvent(schemas.toolCall, event);
    if (!parsed) return;
    const input = namedTargets(parsed.toolName, parsed.input);
    const reason = await gate.toolCall({ ...parsed, input }, context);
    if (reason) return { block: true, reason };
  });
  pi.on("tool_result", (event, context) => {
    const parsed = parseEvent(schemas.toolResult, event);
    if (!parsed) return;
    const { toolName, toolCallId, details, isError } = parsed;
    const text = extractText(parsed.content);
    const input = namedTargets(toolName, parsed.input);
    const result = { toolName, toolCallId, input, text, details, isError };
    const notice = gate.toolResult(result, context);
    // append to the host's own content so non-text blocks such as images survive the notice.
    if (notice) return { content: [...event.content, { type: "text", text: notice }] };
  });
  // omp emits tool_execution_end for every prepared call, including denied, blocked, and skipped ones.
  pi.on("tool_execution_end", (event) => {
    const parsed = parseEvent(schemas.toolEnd, event);
    if (parsed) gate.mutationLease.onToolEnd(parsed);
  });
  pi.on("session_stop", async (event, context) => {
    const parsed = parseEvent(schemas.event, event);
    if (parsed) return gate.sessionStop(parsed, context);
  });
}
