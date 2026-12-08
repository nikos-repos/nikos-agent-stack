/**
 * s2 — Gate CLI audit, stats and lease
 * observes: j2.1–j2.3, c1
 * setup: manifest gate-checker bin, clean state and a synthetic Git change to package.json.
 * steps: audit uncommitted, read stats and lease status, then supply an unknown replay flag.
 * pass when:
 * - j2.1: audit lists the changed file with an advisory `risk.dependencies` finding.
 * - j2.2, c1: stats and lease print the legacy JSON keys and report an empty ledger and free lease.
 * - j2.3: replay rejects an unknown flag with exit 2 and usage on stderr.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { createRepo, git, runBin, statePath, write } from "./host.ts";

test("gate CLI audits dependencies, prints stats and free lease JSON, and rejects a replay flag", () => {
  const repo = createRepo(workspace);
  const manifest = join(repo, "package.json");
  write(manifest, '{"name":"example"}\n');
  git(repo, "add", "package.json");
  git(repo, "commit", "-qm", "add manifest");
  write(manifest, '{"name":"example","dependencies":{"example-lib":"1.0.0"}}\n');

  const audit = runBin("gate-checker", repo, "audit", "--kind", "uncommitted", "--json");
  expect(audit).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(audit.stdout)).toMatchObject({
    kind: "uncommitted",
    files: [{ path: "package.json", type: "modified" }],
    risk_outcome: "advisory_findings",
    risks: [{ id: "risk.dependencies", severity: "advisory", evidence: { path: "package.json" } }],
  });

  const stats = runBin("gate-checker", repo, "stats", "--json");
  expect(stats).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(stats.stdout)).toEqual({
    ledger: statePath("OMP_GATE_LEDGER"),
    records: 0,
    chains: 0,
    resolved: 0,
    capHits: 0,
    capHitRate: 0,
    continuations: 0,
    releasedWithFailures: 0,
    releasedByReason: {},
    inlineFlags: 0,
    no_git_runs: 0,
    byRule: {},
    inlineByRule: {},
    malformedLines: 0,
    clean_under_errors: 0,
    frustrations: { records: 0, byType: {}, bySource: { agent: 0, auto: 0, legacy: 0 } },
  });

  const lease = runBin("gate-checker", repo, "lease", "status", "--json");
  expect(lease).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(lease.stdout)).toEqual({
    status: "free",
    stale: false,
    record: null,
    reason: null,
    data_path: expect.stringMatching(/\/\.git\/omp-gates\/leases\/[0-9a-f]{24}\/lease\.json$/u),
    age_ms: null,
    heartbeat_age_ms: null,
    pid_alive: false,
  });
  expect(runBin("gate-checker", repo, "replay", "raw_commit", "--unknown")).toEqual({
    code: 2,
    stdout: "",
    stderr: "usage: gate-checker replay <rule> [--cases <file>]\n",
  });
});
