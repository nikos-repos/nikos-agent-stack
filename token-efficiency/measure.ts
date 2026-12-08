// per-task token cost from omp's stats.db. a task is one user message in a main session; it owns
// every main, subagent, and advisor request of that session tree until the next user message.
// unless OMP_STATS_DB names another database, it first runs `omp stats -s` to sync session files into omp's stats.db.
// the last block is a time-window score over each main session's jsonl file: a task takes the outcome of the last
// gate-checker terminal journal entry (customType omp.gate-checker.journal, data.kind terminal) whose entry timestamp
// falls in [its user message, the next user message), or `ungated` without one; entries outside [--since, --until)
// are ignored. it prints count, share, and mean and median cost per outcome, then the gate pass rate over adjudicated
// tasks: passed plus passed_with_warnings over those plus released_with_failures, or n/a when there are none.
// the verify pass rate uses the same window over the gate's verify runs (data.kind verify with outcome passed or
// failed; interrogation entries share the kind but run nothing): tasks whose last run passed over tasks with a run,
// or n/a when there are none. it shows whether the work was green even while every gated task passes the gate.
// an unreadable session file leaves its tasks ungated and is counted, so the score never silently drops tasks.
// known limitation: a request still running when the user sends another message credits its outcome to the later task.
//
//   bun token-efficiency/measure.ts [--since 7d|YYYY-MM-DD] [--until YYYY-MM-DD] [--folder <session folder>]
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { getStatsDbPath } from "@oh-my-pi/pi-utils/dirs";

const { values: args } = parseArgs({
  options: {
    since: { type: "string", default: "30d" },
    until: { type: "string" },
    folder: { type: "string" },
  },
});
const toMs = (value: string): number => {
  const days = /^(\d+)d$/.exec(value);
  return days ? Date.now() - Number(days[1]) * 86_400_000 : Date.parse(value);
};
const since = toMs(args.since);
const until = args.until ? toMs(args.until) : Date.now();
const statsDb = process.env.OMP_STATS_DB;
if (statsDb === undefined)
  execFileSync("omp", ["stats", "-s"], { stdio: ["ignore", "ignore", "inherit"] });
const db = new Database(statsDb ?? getStatsDbPath(), { readonly: true });
db.exec("PRAGMA busy_timeout = 5000");
const folder = args.folder ?? null;

type Request = {
  session_file: string;
  agent_type: string;
  timestamp: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_input: number;
  cost_output: number;
  cost_cache_read: number;
  cost_cache_write: number;
};
const { requests, userMessages, tools, sessionCounts } = db.transaction(() => {
  const requests = db
    .query(
      `select session_file, agent_type, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       cost_input, cost_output, cost_cache_read, cost_cache_write
     from messages where timestamp >= ?1 and timestamp < ?2 and (?3 is null or folder = ?3) order by timestamp`,
    )
    .all(since, until, folder) as Request[];
  const userMessages = db
    .query(
      `select session_file, timestamp from user_messages where timestamp >= ?1 and timestamp < ?2 order by timestamp`,
    )
    .all(since, until) as { session_file: string; timestamp: number }[];
  const tools = db
    .query(
      `select agent_type, tool_name, count(distinct session_file) sessions, count(*) calls, sum(coalesce(is_error, 0)) errors
       from tool_calls where timestamp >= ?1 and timestamp < ?2 and (?3 is null or folder = ?3)
       group by 1, 2 order by 1, 3 desc`,
    )
    .all(since, until, folder) as {
    agent_type: string;
    tool_name: string;
    sessions: number;
    calls: number;
    errors: number;
  }[];
  const sessionCounts = db
    .query(
      `select agent_type, count(distinct session_file) n from messages
       where timestamp >= ?1 and timestamp < ?2 and (?3 is null or folder = ?3) group by 1`,
    )
    .all(since, until, folder) as { agent_type: string; n: number }[];
  return { requests, userMessages, tools, sessionCounts };
})();
db.close();
const mainSessions = new Set(
  requests.filter((r) => r.agent_type === "main").map((r) => r.session_file),
);
// a child session file lives in a directory named after its parent's stem:
// <stem>.jsonl owns <stem>/<child>.jsonl, which owns <stem>/<child>/<grandchild>.jsonl.
const rootOf = (file: string): string | null => {
  for (let current = file; ;) {
    if (mainSessions.has(current)) return current;
    const parent = `${dirname(current)}.jsonl`;
    if (parent === current) return null;
    current = parent;
  }
};
const starts = new Map<string, number[]>();
for (const row of userMessages)
  if (mainSessions.has(row.session_file))
    starts.set(row.session_file, [...(starts.get(row.session_file) ?? []), row.timestamp]);

type Task = { cost: number; mainTurns: number; outcome: string; verifyPassed?: boolean };
const tasks = new Map<string, Task>();
const billing = new Map<string, number[]>(); // agent type -> [$in, $out, $cacheRead, $cacheWrite, tokIn, tokCacheRead, tokCacheWrite]
let bigContextCost = 0;
let mainCost = 0;
for (const r of requests) {
  const cost = r.cost_input + r.cost_output + r.cost_cache_read + r.cost_cache_write;
  const b = billing.get(r.agent_type) ?? [0, 0, 0, 0, 0, 0, 0];
  [
    r.cost_input,
    r.cost_output,
    r.cost_cache_read,
    r.cost_cache_write,
    r.input_tokens,
    r.cache_read_tokens,
    r.cache_write_tokens,
  ].forEach((value, i) => (b[i] += value));
  billing.set(r.agent_type, b);
  if (r.agent_type === "main") {
    mainCost += cost;
    if (r.input_tokens + r.cache_read_tokens + r.cache_write_tokens > 200_000)
      bigContextCost += cost;
  }
  const root = rootOf(r.session_file);
  const taskStarts = root ? starts.get(root) : undefined;
  if (!root || !taskStarts) continue;
  const index = taskStarts.findLastIndex((ts) => ts <= r.timestamp);
  if (index < 0) continue;
  const task = tasks.get(`${root}#${index}`) ?? { cost: 0, mainTurns: 0, outcome: "ungated" };
  task.cost += cost;
  if (r.agent_type === "main") task.mainTurns += 1;
  tasks.set(`${root}#${index}`, task);
}

// stats.db fills user_messages.timestamp from the same entry field, so journal and task-start times compare directly.
const journalType = "omp.gate-checker.journal";
type JournalEntry = {
  customType?: string;
  timestamp: string;
  data?: { kind?: string; outcome?: string };
};
let unreadableFiles = 0;
for (const [root, taskStarts] of starts) {
  let entries: JournalEntry[];
  try {
    entries = readFileSync(root, "utf8")
      .split("\n")
      .filter((line) => line.includes(journalType))
      .map((line) => JSON.parse(line) as JournalEntry);
  } catch {
    unreadableFiles += 1;
    continue;
  }
  // the file is append-only, so a task's last matching entry is its latest decision or verify run.
  for (const { customType, timestamp, data } of entries) {
    const ts = Date.parse(timestamp);
    if (customType !== journalType || !data?.outcome || ts < since || ts >= until) continue;
    const run = data.kind === "verify" && (data.outcome === "passed" || data.outcome === "failed");
    if (data.kind !== "terminal" && !run) continue;
    const index = taskStarts.findLastIndex((start) => start <= ts);
    const task = index < 0 ? undefined : tasks.get(`${root}#${index}`);
    if (!task) continue;
    if (run) task.verifyPassed = data.outcome === "passed";
    else task.outcome = data.outcome;
  }
}

const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
const at = (values: number[], q: number) =>
  values[Math.min(values.length - 1, Math.floor(q * values.length))] ?? 0;
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
const costs = sorted([...tasks.values()].map((t) => t.cost));
const turns = sorted([...tasks.values()].map((t) => t.mainTurns));
const total = [...billing.values()].reduce((sum, b) => sum + b[0] + b[1] + b[2] + b[3], 0);
const usd = (value: number) => `$${value.toFixed(2)}`;
const pct = (value: number, of: number) => `${((100 * value) / Math.max(of, 1e-9)).toFixed(1)}%`;

console.log(
  `window ${new Date(since).toISOString().slice(0, 10)} .. ${new Date(until).toISOString().slice(0, 10)}${folder ? ` folder ${folder}` : ""}`,
);
console.log(
  `tasks ${tasks.size}  cost/task mean ${usd(mean(costs))} median ${usd(at(costs, 0.5))} p90 ${usd(at(costs, 0.9))}`,
);
console.log(
  `main turns/task mean ${mean(turns).toFixed(1)} median ${at(turns, 0.5)} p90 ${at(turns, 0.9)}`,
);
console.log(
  `total ${usd(total)}  main requests >200k context: ${pct(bigContextCost, mainCost)} of main cost`,
);
console.log("agent       share   $input  $output $cacheRd $cacheWr  cache-hit");
for (const [agent, b] of [...billing].sort((x, y) => y[1][2] + y[1][0] - (x[1][2] + x[1][0]))) {
  const spend = b[0] + b[1] + b[2] + b[3];
  const hit = pct(b[5], b[4] + b[5] + b[6]);
  console.log(
    `${agent.padEnd(10)} ${pct(spend, total).padStart(6)} ${[b[0], b[1], b[2], b[3]].map((v) => usd(v).padStart(8)).join(" ")} ${hit.padStart(10)}`,
  );
}
const sessionsBy = new Map<string, number>();
for (const row of sessionCounts) sessionsBy.set(row.agent_type, row.n);
console.log("agent      tool                 sessions%   calls  error%");
for (const t of tools)
  console.log(
    `${t.agent_type.padEnd(10)} ${t.tool_name.padEnd(20)} ${pct(t.sessions, sessionsBy.get(t.agent_type) ?? 1).padStart(9)} ${String(t.calls).padStart(7)} ${pct(t.errors, t.calls).padStart(7)}`,
  );

const byOutcome = new Map<string, number[]>();
for (const task of tasks.values())
  byOutcome.set(task.outcome, [...(byOutcome.get(task.outcome) ?? []), task.cost]);
console.log("outcome                  tasks   share     mean   median");
for (const [outcome, values] of [...byOutcome].sort((x, y) => y[1].length - x[1].length)) {
  const ordered = sorted(values);
  console.log(
    `${outcome.padEnd(22)} ${String(values.length).padStart(7)} ${pct(values.length, tasks.size).padStart(7)} ${usd(mean(ordered)).padStart(8)} ${usd(at(ordered, 0.5)).padStart(8)}`,
  );
}
const count = (outcome: string) => byOutcome.get(outcome)?.length ?? 0;
const passed = count("passed") + count("passed_with_warnings");
const adjudicated = passed + count("released_with_failures");
console.log(
  `gate pass rate ${adjudicated ? `${passed}/${adjudicated} (${pct(passed, adjudicated)})` : "n/a"}`,
);
const verified = [...tasks.values()].filter((task) => task.verifyPassed !== undefined);
const verifyPassed = verified.filter((task) => task.verifyPassed).length;
console.log(
  `verify pass rate ${verified.length ? `${verifyPassed}/${verified.length} (${pct(verifyPassed, verified.length)})` : "n/a"}`,
);
console.log(`unreadable session files ${unreadableFiles}`);
