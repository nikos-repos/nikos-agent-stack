/**
 * s7 — Advisor installation
 * observes: j7.1–j7.2
 * setup: manifest advisor bin and extensions, with a synthetic WATCHDOG.yml in the fake agent directory.
 * steps: install terra alongside another advisor, rerun, try malformed YAML, and invoke /advisor-install.
 * pass when:
 * - j7.1: the other advisor survives, terra has the requested model, and rerunning leaves bytes unchanged.
 * - j7.1: malformed YAML exits 2 without replacing its bytes.
 * - j7.2: the slash command reports a successful install with an info notification.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../test-workspace.ts";
import { configureGate, loadHost, runBin, statePath, write } from "./host.ts";

test("advisor install preserves peers, is byte-idempotent, rejects corrupt YAML and notifies from omp", async () => {
  configureGate("off");
  const watchdog = join(statePath("PI_CODING_AGENT_DIR"), "WATCHDOG.yml");
  const original =
    "advisors:\n  - name: synthetic-reviewer\n    enabled: false\n    tools: [read]\n";
  const model = "fixture-model";
  write(watchdog, original);
  const install = () => runBin("nikos-advisor", workspace, "install", model);
  const stdout = `advisor install: installed terra at ${watchdog}\nstart a new omp session to activate the advisor\n`;
  expect(install()).toEqual({ code: 0, stdout, stderr: "" });
  const installed = readFileSync(watchdog, "utf8");
  expect(Bun.YAML.parse(installed)).toMatchObject({
    advisors: [
      { name: "synthetic-reviewer", enabled: false, tools: ["read"] },
      { name: "terra", model, enabled: true },
    ],
  });
  expect(install()).toEqual({ code: 0, stdout, stderr: "" });
  expect(readFileSync(watchdog, "utf8")).toBe(installed);

  const invalid = "advisors: [{\n";
  write(watchdog, invalid);
  expect(install()).toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringMatching(/^advisor install: /u),
  });
  expect(readFileSync(watchdog, "utf8")).toBe(invalid);

  write(watchdog, original);
  await using host = await loadHost(workspace, "s7-advisor");
  await host.emit("session_start");
  await host.command("advisor-install", model);
  expect(host.notices.at(-1)).toEqual({ level: "info", message: stdout.trimEnd() });
});
