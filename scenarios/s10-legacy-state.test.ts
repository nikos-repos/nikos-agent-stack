/**
 * s10 — Legacy state survives cutover
 * observes: j1–j4, c1
 * setup: a copy of the synthetic legacy v9 database, installed blueprint and gate state.
 * steps: relocate the database paths into the disposable copy; run list, doctor and stats through manifest bins.
 * pass when:
 * - j3–j4, c1: run list prints the same completed and waiting runs, including their recorded profile.
 * - j4, c1: doctor exits 0 with the same clean report, including validation of the installed manifest.
 * - j1–j2, c1: gate stats print the same ledger and frustration tallies with unchanged wire keys.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { cpSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { fixtures, pointFixtureState, recordedCommands } from "./generate-s10.ts";
import { runBin, statePath } from "./host.ts";

test("relocated v9 state retains the legacy run list, clean doctor and gate stats output", () => {
  const root = realpathSync(workspace);
  cpSync(join(fixtures, "state"), root, { recursive: true });
  pointFixtureState(root);
  const original = readFileSync(join(root, "ROOT"), "utf8").trimEnd();
  // These absolute paths belong to the copied fixture, not event payloads. Relocate
  // them before invoking the bins so the installed blueprint resolves without rewriting the hash chain.
  const db = new Database(statePath("OMNIPOTENCE_DB"));
  try {
    db.transaction(() => {
      db.run(
        "UPDATE blueprints SET source_path = replace(source_path, ?, ?), install_path = replace(install_path, ?, ?)",
        [original, root, original, root],
      );
      db.run("UPDATE profiles SET project_root = replace(project_root, ?, ?)", [original, root]);
    })();
  } finally {
    db.close();
  }

  for (const [file, bin, ...args] of recordedCommands) {
    const result = runBin(bin, root, ...args);
    expect({ ...result, stdout: result.stdout.replaceAll(root, "<ROOT>") }).toEqual({
      code: 0,
      stdout: readFileSync(join(fixtures, file), "utf8"),
      stderr: "",
    });
  }
});
