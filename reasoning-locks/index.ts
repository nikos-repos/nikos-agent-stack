import type { BeforeSubagentSpawnEventResult, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { taskEfforts } from "../task-effort.ts";

type Level = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * @cc [label:product] allowed-levels
 * Reasoning levels each subagent profile may run at. An agent with one allowed level always runs at its
 * pin: any `effort` on its `task` item is dropped. An agent with several loses an `effort` that would put it
 * outside its set on the model its pin names, or whose level can't be known because the global config.yml
 * has no `task.agentModelOverrides` pin for it or omp doesn't list that model. Drops happen before anything
 * spawns, and the model gets a note naming each one. On the managed host, listed profiles use their pin or an
 * allowed hint independently of the parent's thinking level. Stock omp still applies its parent ceiling.
 * Unlisted agents and the main session are untouched. Project and session-only pins are not read. Assumes,
 * unchecked, that every pinned level sits inside its agent's set, and that a blank `agent` spawns `task`:
 * omp's default unless the session's spawn list names another agent first.
 */
const allowedLevels: Record<string, readonly Level[]> = {
  task: ["high", "xhigh"],
  "astra-reviewer": ["high"],
  "mythos-reviewer": ["high"],
  "opus-coder": ["xhigh"],
  "sol-coder": ["xhigh", "max"],
  fixer: ["high"],
  librarian: ["medium", "high", "xhigh"],
};

/**
 * @cc [label:architecture] rewrite-not-block
 * The hook revises the call's `input` and never returns `block` or throws: omp 19.2.1 turns a
 * handler throw into a block, saves a blocked call as `details: {}`, and its Task card then throws
 * on the next redraw or resume, killing the session and its subagents (can1357/oh-my-pi#20544).
 * `effort` needs no own-key guard because omp validates it against its `lo|med|hi` enum before the hook.
 */
export default function reasoningLocks(pi: ExtensionAPI): void {
  const independent: BeforeSubagentSpawnEventResult & { independentThinking: true } = {
    independentThinking: true,
  };
  pi.on("before_subagent_spawn", ({ agent }) => {
    if (Object.hasOwn(allowedLevels, agent)) return independent;
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "task") return;
    const { task } = pi.pi.settings.getGlobalSettings() as {
      task?: { agentModelOverrides?: Record<string, unknown>; maxEffort?: string };
    };
    const dropped: string[] = [];
    const clamp = (item: unknown): unknown => {
      const agent = text(item, "agent")?.trim() || "task";
      const effort = text(item, "effort");
      const allowed: readonly string[] | undefined = Object.hasOwn(allowedLevels, agent)
        ? allowedLevels[agent]
        : undefined;
      if (!allowed || !effort) return item;
      const name = text(item, "name") ?? agent;
      if (allowed.length === 1) {
        dropped.push(`${name}: ${agent} always runs at ${allowed[0]}; omit effort`);
      } else {
        const pin = text(task?.agentModelOverrides, agent);
        const model = pin && ctx.models.resolve(pin);
        const levels = model ? taskEfforts(model, task?.maxEffort) : {};
        if (allowed.includes(levels[effort])) return item;
        const ok = Object.keys(levels).filter((e) => allowed.includes(levels[e]));
        dropped.push(
          `${name}: effort "${effort}" would run ${agent} at ${levels[effort] ?? "an unknown level"}; allowed ${allowed.join("/")} (effort ${ok.join("/") || "none"}, or omit effort)`,
        );
      }
      const { effort: _, ...rest } = item as Record<string, unknown>;
      return rest;
    };
    // Mirrors omp's spawn resolution: a non-empty `tasks[]` batch, else the flat single-spawn call.
    const tasks: unknown = Reflect.get(event.input, "tasks");
    const input =
      Array.isArray(tasks) && tasks.length > 0
        ? { ...event.input, tasks: tasks.map(clamp) }
        : clamp(event.input);
    if (dropped.length)
      return {
        input: input as Record<string, unknown>,
        additionalContext: `reasoning lock removed \`effort\` from your last task call before it spawned, so the transcript shows the revised call; each item below runs at its configured default level: ${dropped.join("; ")}`,
      };
  });
}

function text(item: unknown, key: string): string | undefined {
  if (!item || typeof item !== "object") return undefined;
  const value: unknown = Reflect.get(item, key);
  return typeof value === "string" ? value : undefined;
}
