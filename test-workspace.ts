/**
 * `bun test` preload: every test runs in its own empty workspace, away from the developer's live state.
 *
 * @cc [label:security] test-workspace
 * Before each test, every environment variable that locates this stack's state (gate-checker config, ledger,
 * frustrations and replay records, the omnipotence database and blueprints, the omp agent directory, and the OS
 * temp directory, where the n-code-mode turn baseline lives) points into `<workspace>/state` in a fresh temp
 * directory, and the variables in `unset` are cleared. After the test the directory is removed and the process
 * environment is put back as the preload found it. Git reads no user or system config and commits as a fixed
 * identity because `.env.test` says so at launch; the preload refuses to load when that file was not read (run
 * `bun test` from the repo root) or when the launch environment routes git to another repository (a git hook
 * sets GIT_DIR), since the product starts git without an explicit `env` and such a child sees only the launch
 * environment. For the same reason, both probed on Bun 1.3.14: a child sees a test's variables only when it is
 * spawned with `env: process.env`, so a test that spawns without it runs the child against the live state; and
 * `os.homedir()` ignores a changed HOME, so a state path with no variable in `state` still resolves under the
 * real home. Add its variable here before testing the code that reads it.
 */
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = {
  OMP_GATE_CONFIG: "config.json",
  OMP_GATE_LEDGER: "ledger.jsonl",
  OMP_GATE_FRUSTRATIONS: "frustrations.jsonl",
  OMP_GATE_REPLAY: "replay",
  OMNIPOTENCE_DB: "omnipotence.sqlite",
  OMNIPOTENCE_BLUEPRINTS: "blueprints",
  PI_CODING_AGENT_DIR: "agent",
  TMPDIR: "",
};
const routing = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_NAMESPACE",
].filter((name) => name in process.env);
if (process.env.GIT_CONFIG_GLOBAL !== "/dev/null" || routing.length) {
  throw new Error(
    `test-workspace: refusing to run tests against live git state. ${
      routing.length
        ? `Unset ${routing.join(", ")} (set by a git hook?).`
        : "Run bun test from the repo root so .env.test is loaded."
    }`,
  );
}
const unset = ["OMP_GATE_MUTATION_LEASE", "OMP_GATE_MUTATION_LEASE_WAIT_MS", "CLAUDE_PROJECT_DIR"];
const environment = { ...process.env };

/** The current test's temp directory. State lives in `<workspace>/state`; the rest is the test's to fill. */
export let workspace = "";

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "nas-test-"));
  mkdirSync(join(workspace, "state"));
  for (const [name, path] of Object.entries(state))
    process.env[name] = join(workspace, "state", path);
  for (const name of unset) delete process.env[name];
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
  Object.assign(process.env, environment);
});
