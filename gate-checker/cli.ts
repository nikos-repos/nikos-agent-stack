import { existsSync } from "node:fs";
import type {
  AuditOptions,
  CliIo,
  Finding,
  GateCliModules,
  LeaseRecord,
  LedgerRow,
  ReplayRule,
  RunGateCli,
  StoredFrustration,
} from "./contract.ts";
import { git } from "./git.ts";

type Args = Record<string, string | true>;

const booleanFlags = new Set(["json", "stale-only", "force"]);
const isText = (value: unknown): value is string => typeof value === "string";
const nonempty = (value: unknown): value is string => isText(value) && value.trim().length > 0;

/** `--key value`, `--key=value` and bare `--flag`; positional words are skipped. */
function parseArgs(argv: readonly string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const separator = arg.indexOf("=");
    const key = separator === -1 ? arg.slice(2) : arg.slice(2, separator);
    const next = argv[i + 1];
    if (separator === -1 && (next === undefined || next.startsWith("--"))) {
      out[key] = true;
      continue;
    }
    if (booleanFlags.has(key)) throw new Error(`--${key} does not take a value`);
    const value = separator === -1 ? argv[++i] : arg.slice(separator + 1);
    if (value === "") throw new Error(`--${key} requires a nonempty value`);
    out[key] = value;
  }
  return out;
}

function cutover(args: Args, { scope, rules }: GateCliModules, io: CliIo): number {
  const cwd = String(args.cwd ?? ".");
  const markers = isText(args.markers) && existsSync(args.markers) ? args.markers : null;
  const gitOptions = { maxBuffer: 64 * 1024 * 1024 };
  let failures: Finding[];
  try {
    if (args.base === true) throw new Error("--base requires a commit ref");
    const ref = String(args.base ?? "HEAD~1");
    let base: string;
    try {
      const verify = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`];
      base = git(cwd, verify, gitOptions).trim();
    } catch (error) {
      if (!(error instanceof Error && "status" in error) || error.status !== 1) throw error;
      if (args.base !== undefined)
        throw new Error(`--base ${JSON.stringify(ref)} does not resolve to a commit`);
      base = git(cwd, ["rev-list", "--max-parents=0", "HEAD"], gitOptions).trim().split("\n")[0];
    }
    if (!base) throw new Error("no git baseline is available");
    const added = scope.audit({ kind: "request", cwd, base }).added;
    failures = rules.inline(new Map(Object.entries(added)), cwd, markers);
  } catch (error) {
    io.err(`cutover gate: ${String(error)}`);
    return 2;
  }
  if (!failures.length) {
    io.out("cutover gate: clean (no forbidden markers in added lines)");
    return 0;
  }
  io.out(`cutover gate: ${failures.length} forbidden marker(s) added`);
  for (const failure of failures) io.out(`  ${failure.detail}`);
  return 1;
}

function auditOptions(args: Args, io: CliIo): AuditOptions | null {
  const cwd = String(args.cwd ?? ".");
  const kind = String(args.kind ?? "uncommitted");
  const folder = isText(args.folder) ? { folder: args.folder } : {};
  if (kind === "request" || kind === "base") {
    if (isText(args.base)) return { kind, cwd, ...folder, base: args.base };
    io.err(`audit: ${kind} scope requires --base <ref>`);
  } else if (kind === "commit") {
    if (isText(args.commit)) return { kind, cwd, ...folder, commit: args.commit };
    io.err("audit: commit scope requires --commit <ref>");
  } else if (kind === "uncommitted") return { kind, cwd, ...folder };
  else io.err(`audit: unknown scope kind "${kind}"`);
  return null;
}

function audit(args: Args, { scope, auditRisks }: GateCliModules, io: CliIo): number {
  const options = auditOptions(args, io);
  if (!options) return 2;
  try {
    const resolved = scope.audit(options);
    const risks = auditRisks(resolved);
    const riskOutcome = risks.length ? "advisory_findings" : "clean";
    if (args.json)
      io.out(JSON.stringify({ ...resolved, risk_outcome: riskOutcome, risks }, null, 2));
    else {
      io.out(`gate audit: ${resolved.kind} (${resolved.files.length} files)`);
      io.out(`  digest  ${resolved.digest}`);
      for (const file of resolved.files) io.out(`  ${file.type.padEnd(12)} ${file.path}`);
      for (const finding of risks) {
        const { path, line } = finding.evidence;
        io.out(`  advisory     ${finding.id} ${path}${line ? `:${line}` : ""}`);
      }
    }
    return 0;
  } catch (error) {
    io.err(`audit: ${String(error)}`);
    return 2;
  }
}

function stats(args: Args, { ledger, frustrations }: GateCliModules, io: CliIo): number {
  const path = isText(args.ledger) ? args.ledger : ledger.path;
  let read: { records: LedgerRow[]; malformedLines: number };
  let scratch: StoredFrustration[];
  try {
    read = ledger.read(path);
    scratch = frustrations.read().records;
  } catch (error) {
    io.err(`stats: ${String(error)}`);
    return 2;
  }
  const { records } = read;
  const summary = ledger.summarize(read);
  const byType: Record<string, number> = Object.create(null);
  const bySource = { agent: 0, auto: 0, legacy: 0 };
  for (const record of scratch) {
    byType[record.type] = (byType[record.type] || 0) + 1;
    bySource[record.source === "agent" || record.source === "auto" ? record.source : "legacy"]++;
  }
  const cleanUnderErrors = records.filter((record) => record.event === "clean_under_errors").length;
  const tally = (values: Record<string, number>) =>
    Object.entries(values).sort((left, right) => right[1] - left[1]);
  const printFrustrations = () => {
    io.out(
      `  frustrations     ${scratch.length}  (agent ${bySource.agent}, auto ${bySource.auto}, legacy ${bySource.legacy})`,
    );
    const types = tally(byType);
    if (!types.length) return;
    io.out("  frustration types:");
    for (const [type, count] of types) io.out(`    ${String(count).padStart(5)}  ${type}`);
  };
  if (args.json) {
    const frustrationTotals = { records: scratch.length, byType, bySource };
    const output = {
      ledger: path,
      records: records.length,
      ...summary,
      clean_under_errors: cleanUnderErrors,
      frustrations: frustrationTotals,
    };
    io.out(JSON.stringify(output, null, 2));
    return 0;
  }
  io.out(`gate-checker ledger: ${path}`);
  io.out(`  records          ${records.length}`);
  io.out(`  malformed lines  ${summary.malformedLines}`);
  if (!records.length) {
    io.out(
      summary.malformedLines ? "  (no valid gate records)" : "  (no gate activity recorded yet)",
    );
    io.out(`  clean under errors ${cleanUnderErrors}`);
    printFrustrations();
    return 0;
  }
  io.out(
    `  chains           ${summary.chains}  (resolved ${summary.resolved}, released with failures ${summary.releasedWithFailures})`,
  );
  io.out(
    `  cap-hit rate     ${(summary.capHitRate * 100).toFixed(1)}%  <- high means gates too strict`,
  );
  io.out(`  forced retries   ${summary.continuations}`);
  for (const [reason, count] of tally(summary.releasedByReason))
    io.out(`  released         ${String(count).padStart(5)}  ${reason}`);
  io.out(`  inline flags     ${summary.inlineFlags}  <- caught early, no retry needed`);
  io.out(`  low: no git runs ${summary.no_git_runs}`);
  io.out(`  clean under errors ${cleanUnderErrors}`);
  const tallies: Array<[string, Record<string, number>]> = [
    ["fires by rule:", summary.byRule],
    ["inline flags by rule:", summary.inlineByRule],
  ];
  for (const [title, values] of tallies) {
    const entries = tally(values);
    if (!entries.length) continue;
    io.out(`  ${title}`);
    for (const [rule, count] of entries) io.out(`    ${String(count).padStart(5)}  ${rule}`);
  }
  printFrustrations();
  return 0;
}

function leaseCwd(args: Args): string {
  if (Object.hasOwn(args, "cwd") && !isText(args.cwd))
    throw new Error("lease: --cwd requires a path");
  return String(args.cwd ?? ".");
}
// the lease is already released here: a failed ledger entry is reported without turning the release into a failure.
function appendManualRelease(
  { ledger, lease }: GateCliModules,
  io: CliIo,
  record: LeaseRecord,
  mode: string,
  reason: string,
): void {
  try {
    ledger.append("lease_manual_release", { ...lease.fields(record), mode, reason });
  } catch (error) {
    io.err(`lease release: ledger entry failed: ${String(error)}`);
  }
}
/** null when the flags do not form a status call, so the caller prints usage. */
function leaseStatus(args: Args, { lease }: GateCliModules, io: CliIo): number | null {
  const releaseFlags = ["stale-only", "force", "owner-id", "tool-call-id", "reason"];
  if (releaseFlags.some((name) => Object.hasOwn(args, name))) return null;
  const cwd = leaseCwd(args);
  const status = lease.inspect(cwd);
  io.out(args.json === true ? JSON.stringify(status, null, 2) : lease.format(status, { cwd }));
  return 0;
}
/** null when the flags do not form a release call, so the caller prints usage. */
function leaseRelease(args: Args, modules: GateCliModules, io: CliIo): number | null {
  const { lease } = modules;
  const staleOnly = args["stale-only"] === true;
  const force = args.force === true;
  const has = (name: string) => Object.hasOwn(args, name);
  if (staleOnly === force || has("json")) return null;
  if (staleOnly && (has("owner-id") || has("tool-call-id") || has("reason"))) return null;
  const ownerId = args["owner-id"];
  const toolCallId = args["tool-call-id"];
  if (force && (!nonempty(ownerId) || !nonempty(toolCallId) || !nonempty(args.reason))) return null;
  const cwd = leaseCwd(args);
  const status = lease.inspect(cwd);
  if (status.status !== "held") {
    io.err(`lease release: ${staleOnly ? "stale-only" : "force"} refused`);
    io.err(lease.format(status, { cwd }));
    return 1;
  }
  const record = status.record as LeaseRecord;
  if (staleOnly) {
    if (status.stale !== true) {
      io.err("lease release: stale-only refused; heartbeat is fresh");
      io.err(lease.format(status, { cwd }));
      return 1;
    }
    if (!lease.releaseStale(record)) {
      io.err("lease release: stale-only refused; holder changed");
      io.err(lease.format(lease.inspect(cwd), { cwd }));
      return 1;
    }
    appendManualRelease(modules, io, record, "stale-only", "stale heartbeat");
    io.out("lease release: released stale lease");
    return 0;
  }
  if (record.owner_id !== ownerId || record.tool_call_id !== toolCallId) {
    io.err("lease release: force refused; identity mismatch");
    io.err(lease.format(status, { cwd }));
    return 1;
  }
  if (!lease.release(record)) {
    io.err("lease release: force refused; holder changed");
    io.err(lease.format(lease.inspect(cwd), { cwd }));
    return 1;
  }
  appendManualRelease(modules, io, record, "force", String(args.reason).trim());
  io.out("lease release: released lease");
  return 0;
}
function lease(
  subcommand: string | undefined,
  args: Args,
  modules: GateCliModules,
  io: CliIo,
): number {
  try {
    const result =
      subcommand === "status"
        ? leaseStatus(args, modules, io)
        : subcommand === "release"
          ? leaseRelease(args, modules, io)
          : null;
    if (result !== null) return result;
  } catch (error) {
    io.err(`lease ${subcommand ?? ""}: ${String(error)}`);
    return 2;
  }
  io.err("usage: gate-checker lease status [--cwd <path>] [--json]");
  io.err("       gate-checker lease release [--cwd <path>] --stale-only");
  io.err(
    "       gate-checker lease release [--cwd <path>] --force --owner-id <id> --tool-call-id <id> --reason <text>",
  );
  return 2;
}

async function replayCommand(
  [rule, ...options]: readonly string[],
  args: Args,
  { replay }: GateCliModules,
  io: CliIo,
): Promise<number> {
  if (
    !/^\w[\w-]*$/.test(rule ?? "") ||
    (options.length &&
      (!nonempty(args.cases) ||
        Object.keys(args).length !== 1 ||
        options.length !== (options[0] === "--cases" ? 2 : 1)))
  ) {
    io.err("usage: gate-checker replay <rule> [--cases <file>]");
    return 2;
  }
  // any word reaches replay: a rule outside its catalog has no predicate and never passes.
  const cases = isText(args.cases) ? args.cases : undefined;
  return (await replay.run(rule as ReplayRule, io, cases)).code;
}

/**
 * `argv` is the arguments after the script, so `argv[0]` is the subcommand. Every line goes through `io`;
 * the result is the exit code: 0 clean, 1 findings or a refused lease release, 2 a usage or read error.
 */
export const runGateCli: RunGateCli = async (argv, modules, io) => {
  const [command, ...rest] = argv;
  let args: Args;
  try {
    args = parseArgs(rest);
  } catch (error) {
    io.err(`${command ?? "gate-checker"}: ${String(error)}`);
    return 2;
  }
  if (command === "cutover") return cutover(args, modules, io);
  if (command === "audit") return audit(args, modules, io);
  if (command === "stats") return stats(args, modules, io);
  if (command === "lease") return lease(rest[0], args, modules, io);
  if (command === "replay") return replayCommand(rest, args, modules, io);
  io.out("usage: gate-checker <audit|cutover|stats|lease|replay> [options]");
  io.out("  audit   [--kind uncommitted|request|base|commit] [--base <ref>]");
  io.out("          [--commit <ref>] [--folder <path>] [--cwd <dir>] [--json]");
  io.out("  cutover [--base <ref>] [--cwd <dir>] [--markers <file>]");
  io.out("  stats   [--json] [--ledger <path>]");
  io.out("  lease   status [--cwd <path>] [--json]");
  io.out("          release [--cwd <path>] --stale-only");
  io.out(
    "          release [--cwd <path>] --force --owner-id <id> --tool-call-id <id> --reason <text>",
  );
  io.out("  replay  <rule> [--cases <file>]");
  return command ? 2 : 0;
};
