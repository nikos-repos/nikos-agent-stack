#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { loadForbiddenMarkers, checkAddedLines, isText, nonempty } from "./predicates.js";
import { append as appendledger, read, summarize, ledgerPath } from "./ledger.js";
import { frustrationPath, readRecords } from "./frustrations.js";
import { resolvescope } from "./scope.js";
import { auditscope } from "./risks.js";
import {
  formatleasestatus,
  inspectlease,
  leasefields,
  releaselease,
  releasestalelease,
} from "./lease.js";
import { replay } from "./replay.js";

const booleanFlags = new Set(["json", "stale-only", "force"]);
function parseArgs(argv) {
  const out = {};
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
function git(command, cwd) {
  return execFileSync("git", command, {
    cwd,
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function cutover(args) {
  const cwd = String(args.cwd ?? ".");
  const markerPath = isText(args.markers) && existsSync(args.markers) ? args.markers : null;
  let failures;
  try {
    if (args.base === true) throw new Error("--base requires a commit ref");
    const ref = String(args.base ?? "HEAD~1");
    let base;
    try {
      base = git(
        ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
        cwd,
      ).trim();
    } catch (error) {
      if (error.status !== 1) throw error;
      if (args.base !== undefined)
        throw new Error(`--base ${JSON.stringify(ref)} does not resolve to a commit`);
      base = git(["rev-list", "--max-parents=0", "HEAD"], cwd).trim().split("\n")[0];
    }
    if (!base) throw new Error("no git baseline is available");
    const scope = resolvescope({
      kind: "request",
      cwd,
      baseline_sha: base,
      baseline_dirty: new Set(),
    });
    failures = checkAddedLines(
      new Map(Object.entries(scope.added)),
      loadForbiddenMarkers(cwd, markerPath),
    );
  } catch (error) {
    console.error(`cutover gate: ${String(error)}`);
    return 2;
  }
  if (!failures.length) {
    console.log("cutover gate: clean (no forbidden markers in added lines)");
    return 0;
  }
  console.log(`cutover gate: ${failures.length} forbidden marker(s) added`);
  for (const failure of failures) console.log(`  ${failure.detail}`);
  return 1;
}
function audit(args) {
  const cwd = String(args.cwd ?? ".");
  const kind = String(args.kind ?? "uncommitted");
  const options = { kind, cwd };
  if (isText(args.folder)) options.folder = args.folder;
  if (kind === "request" || kind === "base") {
    if (!isText(args.base)) {
      console.error(`audit: ${kind} scope requires --base <ref>`);
      return 2;
    }
    if (kind === "request") {
      options.baseline_sha = args.base;
      options.baseline_dirty = new Set();
    } else options.base_ref = args.base;
  } else if (kind === "commit") {
    if (!isText(args.commit)) {
      console.error("audit: commit scope requires --commit <ref>");
      return 2;
    }
    options.commit_ref = args.commit;
  } else if (kind !== "uncommitted") {
    console.error(`audit: unknown scope kind "${kind}"`);
    return 2;
  }
  try {
    const scope = resolvescope(options);
    const risk = auditscope(scope);
    const output = { ...scope, risk_outcome: risk.outcome, risks: risk.findings };
    if (args.json) console.log(JSON.stringify(output, null, 2));
    else {
      console.log(`gate audit: ${scope.kind} (${scope.files.length} files)`);
      console.log(`  digest  ${scope.digest}`);
      for (const file of scope.files) console.log(`  ${file.type.padEnd(12)} ${file.path}`);
      for (const finding of risk.findings)
        console.log(
          `  advisory     ${finding.id} ${finding.evidence.path}${finding.evidence.line ? `:${finding.evidence.line}` : ""}`,
        );
    }
    return 0;
  } catch (error) {
    console.error(`audit: ${String(error)}`);
    return 2;
  }
}
function stats(args) {
  const path = isText(args.ledger) ? args.ledger : ledgerPath();
  let ledger;
  let scratch;
  try {
    ledger = read(path);
    scratch = readRecords(frustrationPath());
  } catch (error) {
    console.error(`stats: ${String(error)}`);
    return 2;
  }
  const { records } = ledger;
  const summary = summarize(ledger);
  const bytype = Object.create(null);
  const bysource = { agent: 0, auto: 0, legacy: 0 };
  for (const record of scratch) {
    bytype[record.type] = (bytype[record.type] || 0) + 1;
    const source = record.source === "agent" || record.source === "auto" ? record.source : "legacy";
    bysource[source]++;
  }
  const cleanundererrors = records.filter((record) => record.event === "clean_under_errors").length;
  const printfrustrations = () => {
    console.log(
      `  frustrations     ${scratch.length}  (agent ${bysource.agent}, auto ${bysource.auto}, legacy ${bysource.legacy})`,
    );
    const types = Object.entries(bytype).sort((left, right) => right[1] - left[1]);
    if (types.length) {
      console.log("  frustration types:");
      for (const [type, count] of types) console.log(`    ${String(count).padStart(5)}  ${type}`);
    }
  };
  if (args.json) {
    console.log(
      JSON.stringify(
        {
          ledger: path,
          records: records.length,
          ...summary,
          clean_under_errors: cleanundererrors,
          frustrations: { records: scratch.length, byType: bytype, bySource: bysource },
        },
        null,
        2,
      ),
    );
    return 0;
  }
  console.log(`gate-checker ledger: ${path}`);
  console.log(`  records          ${records.length}`);
  console.log(`  malformed lines  ${summary.malformedLines}`);
  if (!records.length) {
    console.log(
      summary.malformedLines ? "  (no valid gate records)" : "  (no gate activity recorded yet)",
    );
    console.log(`  clean under errors ${cleanundererrors}`);
    printfrustrations();
    return 0;
  }
  console.log(
    `  chains           ${summary.chains}  (resolved ${summary.resolved}, released with failures ${summary.releasedWithFailures})`,
  );
  console.log(
    `  cap-hit rate     ${(summary.capHitRate * 100).toFixed(1)}%  <- high means gates too strict`,
  );
  console.log(`  forced retries   ${summary.continuations}`);
  for (const [reason, count] of Object.entries(summary.releasedByReason).sort(
    (left, right) => right[1] - left[1],
  ))
    console.log(`  released         ${String(count).padStart(5)}  ${reason}`);
  console.log(`  inline flags     ${summary.inlineFlags}  <- caught early, no retry needed`);
  console.log(`  low: no git runs ${summary.no_git_runs}`);
  console.log(`  clean under errors ${cleanundererrors}`);
  /** @type {Array<[string, Record<string, number>]>} */
  const tallies = [
    ["fires by rule:", summary.byRule],
    ["inline flags by rule:", summary.inlineByRule],
  ];
  for (const [title, values] of tallies) {
    const entries = Object.entries(values).sort((left, right) => right[1] - left[1]);
    if (!entries.length) continue;
    console.log(`  ${title}`);
    for (const [rule, count] of entries) console.log(`    ${String(count).padStart(5)}  ${rule}`);
  }
  printfrustrations();
  return 0;
}
function hasarg(args, name) {
  return Object.prototype.hasOwnProperty.call(args, name);
}
function leasecwd(args) {
  if (hasarg(args, "cwd") && !isText(args.cwd)) throw new Error("lease: --cwd requires a path");
  return String(args.cwd ?? ".");
}
// the lease is already released here: a failed ledger entry is reported without turning the release into a failure.
function appendmanualrelease(record, mode, reason) {
  try {
    appendledger("lease_manual_release", { ...leasefields(record), mode, reason });
  } catch (error) {
    console.error(`lease release: ledger entry failed: ${String(error)}`);
  }
}
function leaseusage() {
  console.error("usage: gate-checker lease status [--cwd <path>] [--json]");
  console.error("       gate-checker lease release [--cwd <path>] --stale-only");
  console.error(
    "       gate-checker lease release [--cwd <path>] --force --owner-id <id> --tool-call-id <id> --reason <text>",
  );
}
function leasestatus(args) {
  if (
    hasarg(args, "stale-only") ||
    hasarg(args, "force") ||
    hasarg(args, "owner-id") ||
    hasarg(args, "tool-call-id") ||
    hasarg(args, "reason")
  )
    return null;
  const cwd = leasecwd(args);
  const status = inspectlease({ cwd });
  if (args.json === true) console.log(JSON.stringify(status, null, 2));
  else console.log(formatleasestatus(status, { cwd }));
  return 0;
}
function leaserelease(args) {
  const staleonly = args["stale-only"] === true;
  const force = args.force === true;
  if (staleonly === force || hasarg(args, "json")) return null;
  if (
    staleonly &&
    (hasarg(args, "owner-id") || hasarg(args, "tool-call-id") || hasarg(args, "reason"))
  )
    return null;
  if (
    force &&
    (!nonempty(args["owner-id"]) || !nonempty(args["tool-call-id"]) || !nonempty(args.reason))
  )
    return null;
  const cwd = leasecwd(args);
  const status = inspectlease({ cwd });
  if (status.status !== "held") {
    console.error(`lease release: ${staleonly ? "stale-only" : "force"} refused`);
    console.error(formatleasestatus(status, { cwd }));
    return 1;
  }
  const record = status.record;
  if (staleonly) {
    if (status.stale !== true) {
      console.error("lease release: stale-only refused; heartbeat is fresh");
      console.error(formatleasestatus(status, { cwd }));
      return 1;
    }
    if (!releasestalelease(record)) {
      console.error("lease release: stale-only refused; holder changed");
      console.error(formatleasestatus(inspectlease({ cwd }), { cwd }));
      return 1;
    }
    appendmanualrelease(record, "stale-only", "stale heartbeat");
    console.log("lease release: released stale lease");
    return 0;
  }
  if (record.owner_id !== args["owner-id"] || record.tool_call_id !== args["tool-call-id"]) {
    console.error("lease release: force refused; identity mismatch");
    console.error(formatleasestatus(status, { cwd }));
    return 1;
  }
  if (!releaselease(record)) {
    console.error("lease release: force refused; holder changed");
    console.error(formatleasestatus(inspectlease({ cwd }), { cwd }));
    return 1;
  }
  appendmanualrelease(record, "force", args.reason.trim());
  console.log("lease release: released lease");
  return 0;
}
function lease(subcommand, args) {
  try {
    if (subcommand === "status") {
      const result = leasestatus(args);
      if (result !== null) return result;
    }
    if (subcommand === "release") {
      const result = leaserelease(args);
      if (result !== null) return result;
    }
  } catch (error) {
    console.error(`lease ${subcommand ?? ""}: ${String(error)}`);
    return 2;
  }
  leaseusage();
  return 2;
}
function replayCommand([rule, ...options], args) {
  if (
    !/^\w[\w-]*$/.test(rule ?? "") ||
    (options.length &&
      (!nonempty(args.cases) ||
        Object.keys(args).length !== 1 ||
        options.length !== (options[0] === "--cases" ? 2 : 1)))
  ) {
    console.error("usage: gate-checker replay <rule> [--cases <file>]");
    return 2;
  }
  return replay(rule, args.cases);
}
const [, , command, ...rest] = process.argv;
let args;
try {
  args = parseArgs(rest);
} catch (error) {
  console.error(`${command ?? "gate-checker"}: ${String(error)}`);
  process.exit(2);
}
let code = 0;
if (command === "cutover") code = cutover(args);
else if (command === "audit") code = audit(args);
else if (command === "stats") code = stats(args);
else if (command === "lease") code = lease(rest[0], args);
else if (command === "replay") code = await replayCommand(rest, args);
else {
  console.log("usage: gate-cli.js <audit|cutover|stats|lease|replay> [options]");
  console.log("  audit   [--kind uncommitted|request|base|commit] [--base <ref>]");
  console.log("          [--commit <ref>] [--folder <path>] [--cwd <dir>] [--json]");
  console.log("  cutover [--base <ref>] [--cwd <dir>] [--markers <file>]");
  console.log("  stats   [--json] [--ledger <path>]");
  console.log("  lease   status [--cwd <path>] [--json]");
  console.log("          release [--cwd <path>] --stale-only");
  console.log(
    "          release [--cwd <path>] --force --owner-id <id> --tool-call-id <id> --reason <text>",
  );
  console.log("  replay  <rule> [--cases <file>]");
  code = command ? 2 : 0;
}
process.exit(code);
