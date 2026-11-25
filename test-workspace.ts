/**
 * `bun test` preload: every test runs in its own empty workspace, away from the developer's live state.
 *
 * @cc [label:security] test-workspace
 * Before each test, every environment variable that locates this stack's state (gate-checker config, ledger,
 * frustrations and replay records, the omnipotence database and blueprints, the omp agent directory) points into
 * `<workspace>/state` in a fresh temp directory, git reads no user or system config and commits as a fixed
 * identity, and the variables in `unset` are cleared. After the test the directory is removed and the process
 * environment is put back as the preload found it. Two things this cannot do, both probed on Bun 1.3.14: a child
 * process sees the changed environment only when it is spawned with `env: process.env`, so a test that spawns
 * without it runs the child against the live state; and `os.homedir()` ignores a changed HOME, so a state path
 * with no variable in `state` still resolves under the real home. Add its variable here before testing the code
 * that reads it.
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
};
const git = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "test",
	GIT_AUTHOR_EMAIL: "test@example.invalid",
	GIT_COMMITTER_NAME: "test",
	GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const unset = ["OMP_GATE_MUTATION_LEASE", "OMP_GATE_MUTATION_LEASE_WAIT_MS", "CLAUDE_PROJECT_DIR"];
const environment = { ...process.env };

/** The current test's temp directory. State lives in `<workspace>/state`; the rest is the test's to fill. */
export let workspace = "";

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "nas-test-"));
	mkdirSync(join(workspace, "state"));
	for (const [name, path] of Object.entries(state)) process.env[name] = join(workspace, "state", path);
	Object.assign(process.env, git);
	for (const name of unset) delete process.env[name];
});

afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
	for (const name of Object.keys(process.env)) if (!(name in environment)) delete process.env[name];
	Object.assign(process.env, environment);
});
