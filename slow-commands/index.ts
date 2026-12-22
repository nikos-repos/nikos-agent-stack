import type { BashToolResultEvent, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/** A bash call the model waited on for longer than this is slow. */
export const slowMs = 15_000;
export const reminderType = "slow-commands.reminder";
const quietMs = 60_000;

// Anthropic's tested reminder for Claude Opus 5.6, word for word; only the tag, which says omp sent it, is ours:
// https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#slow-commands
const reminder = `<system-notice>
One of your commands was slow. From now on, make slow commands finish sooner. Still run every test and check you normally would, just as often, including the slow ones. Split slow commands, such as test suites, into parts that don't depend on each other and run them at the same time in one tool call. When you write a script to check or measure something, make it finish in about a minute, unless you need a longer run to get a reliable answer. Don't save time in a way that could overload the computer, damage the user's project, or make the results less reliable. Before deleting something you didn't create, look at what it contains, and ask first if it holds anything the user didn't mention. Still ask for authorization when you normally would, and keep working if the user asked you to.
</system-notice>`;

/**
 * @cc [label:product] slow-command-reminder
 * After a bash call the model waited on for more than 15 seconds, it gets one hidden reminder to make slow
 * commands finish sooner: at most one a minute, counted separately for the main session and each subagent, on
 * every model. The reminder arrives with the next step and stays in the history. A command omp moves to the
 * background counts for the wait before the move. `eval` cells, `wait` and commands started with `&` never
 * count. A cancelled command reports no duration, so stopping one never sends a reminder.
 */
export default function slowCommands(pi: ExtensionAPI): void {
  let last = -Infinity;
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash") return;
    const waited = (event as BashToolResultEvent).details?.wallTimeMs ?? 0;
    const now = performance.now();
    if (waited <= slowMs || now - last < quietMs) return;
    last = now;
    // "aside" joins the running turn at its next step; "steer" could cut off tool calls still in flight.
    pi.sendMessage(
      { customType: reminderType, content: reminder, display: false },
      { deliverAs: "aside" },
    );
  });
}
