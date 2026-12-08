#!/usr/bin/env node
/**
 * Oxlint with an exact per-file count for every @interfere/landmines rule. Run it from the project root instead of
 * `oxlint`, with the same arguments:
 *
 *   node landmines.mjs [oxlint args]              check; exit 1 on any oxlint error or count mismatch
 *   node landmines.mjs --baseline [oxlint args]   print today's counts as a package.json "landmines" entry to paste
 *
 * @cc [label:product] exact-allow
 * An allow entry is an exact count: a file over it fails, and a file under it fails too until the entry is lowered,
 * so the list only shrinks. A file with no entry is allowed zero. Other oxlint errors fail, and other warnings print
 * and fail past --deny-warnings or --max-warnings, as they would in oxlint; landmines findings never count as warnings.
 * The counts cover the files the oxlint arguments select; an entry for a file outside them reads as fallen to zero.
 *
 * @cc [label:architecture] one-allow-list
 * package.json "landmines.allow" is the only allow list. Upstream's per-rule `allow` options cover some rules but
 * not no-test-doubles, so leave them unset and let this file own every count.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const args = process.argv.slice(2);
const lint = args.filter((arg) => arg !== "--baseline");
const bin = join(
  root,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "oxlint.cmd" : "oxlint",
);
const run = spawnSync(bin, ["--format", "json", ...lint], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 1 << 28,
});
// Oxlint's warning policy, applied here because the child's exit status mixes in landmines errors.
const maxWarnings = lint.includes("--deny-warnings")
  ? 0
  : Number(lint.join(" ").match(/--max-warnings[= ](\d+)/)?.[1] ?? Infinity);
let diagnostics;
try {
  ({ diagnostics } = JSON.parse(run.stdout));
} catch {
  console.error(run.error?.message ?? `${run.stdout}${run.stderr}`);
  process.exit(2);
}

const found = {};
const errors = [];
const warnings = [];
for (const d of diagnostics) {
  const file = (d.filename ?? "").replaceAll("\\", "/");
  const at = `${file}:${d.labels?.[0]?.span.line ?? 0}: ${d.message}`;
  const rule = /^landmines\((.+)\)$/.exec(d.code ?? "")?.[1];
  if (rule) ((found[file] ??= {})[rule] ??= []).push(at);
  else (d.severity === "error" ? errors : warnings).push(`${at} [${d.code}]`);
}

if (args.includes("--baseline")) {
  const allow = Object.fromEntries(
    Object.keys(found)
      .sort()
      .map((file) => [
        file,
        Object.fromEntries(
          Object.entries(found[file])
            .sort()
            .map(([rule, hits]) => [rule, hits.length]),
        ),
      ]),
  );
  console.log(JSON.stringify({ landmines: { allow } }, null, 2));
  process.exit(0);
}

const allow = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).landmines?.allow ?? {};
if (warnings.length) console.log(warnings.join("\n"));
const problems = [...errors];
if (warnings.length > maxWarnings)
  problems.push(`${warnings.length} oxlint warnings; the limit is ${maxWarnings}.`);
for (const file of [...new Set([...Object.keys(found), ...Object.keys(allow)])].sort()) {
  for (const rule of [
    ...new Set([...Object.keys(found[file] ?? {}), ...Object.keys(allow[file] ?? {})]),
  ].sort()) {
    const hits = found[file]?.[rule] ?? [];
    const limit = allow[file]?.[rule] ?? 0;
    if (hits.length > limit)
      problems.push(
        `${file}: ${hits.length} ${rule} (allowed ${limit}):`,
        ...hits.map((hit) => `  ${hit}`),
      );
    else if (hits.length < limit)
      problems.push(
        `${file}: ${rule} fell to ${hits.length}; ${hits.length ? `lower its landmines.allow entry in package.json from ${limit} to ${hits.length}` : "remove its landmines.allow entry in package.json"}.`,
      );
  }
}
console.log(problems.join("\n") || "landmines: clean");
process.exit(problems.length ? 1 : 0);
