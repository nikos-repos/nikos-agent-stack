// how much bash time goes to slow commands, from omp's session files, main sessions and subagents alike.
// it scores the slow-command reminder: compare a window from before it shipped with one from after.
// known limitation: a command omp moved to the background counts only for the wait before the move, so totals run low.
//
//   bun token-efficiency/slow-commands.ts [--since 30d|YYYY-MM-DD] [--until YYYY-MM-DD]
import { join } from "node:path";
import { parseArgs } from "node:util";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { reminderType, slowMs } from "../slow-commands/index.ts";

const { values: args } = parseArgs({
  options: { since: { type: "string", default: "30d" }, until: { type: "string" } },
});
const toMs = (value: string): number => {
  const days = /^(\d+)d$/.exec(value);
  return days ? Date.now() - Number(days[1]) * 86_400_000 : Date.parse(value);
};
const since = toMs(args.since);
const until = args.until ? toMs(args.until) : Date.now();

type Entry = {
  timestamp: string;
  customType?: string;
  message?: {
    role: string;
    model?: string;
    toolName?: string;
    details?: { wallTimeMs?: number };
  };
};
type Tally = { calls: number; slow: number; ms: number; slowMs: number };
const byModel = new Map<string, Tally>();
let reminders = 0;
let unreadableLines = 0;

const sessions = join(getAgentDir(), "sessions");
for await (const path of new Bun.Glob("**/*.jsonl").scan(sessions)) {
  const file = Bun.file(join(sessions, path));
  // the file is append-only, so one last written before the window holds nothing in it.
  if (file.lastModified < since) continue;
  let model = "unknown";
  for (const line of (await file.text()).split("\n")) {
    if (
      !line.includes('"assistant"') &&
      !line.includes("wallTimeMs") &&
      !line.includes(reminderType)
    )
      continue;
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      unreadableLines += 1;
      continue;
    }
    const { message } = entry;
    if (message?.role === "assistant") model = message.model?.split("/").at(-1) ?? model;
    const at = Date.parse(entry.timestamp);
    if (at < since || at >= until) continue;
    if (entry.customType === reminderType) reminders += 1;
    const waited = message?.details?.wallTimeMs;
    if (message?.role !== "toolResult" || message.toolName !== "bash" || waited === undefined)
      continue;
    const tally = byModel.get(model) ?? { calls: 0, slow: 0, ms: 0, slowMs: 0 };
    tally.calls += 1;
    tally.ms += waited;
    if (waited > slowMs) {
      tally.slow += 1;
      tally.slowMs += waited;
    }
    byModel.set(model, tally);
  }
}

const pct = (value: number, of: number) => `${((100 * value) / Math.max(of, 1e-9)).toFixed(1)}%`;
const row = (name: string, t: Tally) =>
  `${name.padEnd(24)} ${String(t.calls).padStart(7)} ${String(t.slow).padStart(6)} ${pct(t.slow, t.calls).padStart(7)} ${(t.slowMs / 3_600_000).toFixed(1).padStart(7)} ${pct(t.slowMs, t.ms).padStart(9)}`;

const all: Tally = { calls: 0, slow: 0, ms: 0, slowMs: 0 };
for (const t of byModel.values()) {
  all.calls += t.calls;
  all.slow += t.slow;
  all.ms += t.ms;
  all.slowMs += t.slowMs;
}
console.log(
  `window ${new Date(since).toISOString().slice(0, 10)} .. ${new Date(until).toISOString().slice(0, 10)}  slow = over ${slowMs / 1000} s`,
);
console.log("model                      calls   slow   slow%  slow h  of time");
for (const [model, tally] of [...byModel].sort((x, y) => y[1].slowMs - x[1].slowMs))
  console.log(row(model, tally));
console.log(row("all", all));
console.log(`reminders sent ${reminders}  unreadable lines ${unreadableLines}`);
