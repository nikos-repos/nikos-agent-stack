/**
 * s4 — Omnipotence CLI and authoring exports
 * observes: j4.1–j4.3, c2
 * setup: manifest bin and package export; synthetic blueprint in an empty workspace.
 * steps: preview installation, install, start a run, read status and doctor, and try an unknown command.
 * pass when:
 * - j4.1: dry-run prints an install plan without installing; the actual install activates the blueprint.
 * - j4.2: run start waits for its task, status returns `{ok:true}`, and doctor reports clean state at exit 0.
 * - j4.3: an unknown command exits 2 with machine-readable `usage_error`.
 * - c2, new at ligation: the package subpath exports the five camelCase authoring functions.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { workspace } from "../test-workspace.ts";
import { runBin, statePath, writeBlueprint } from "./host.ts";

test("omnipotence CLI previews and installs a blueprint, starts and inspects a run, and reports usage errors", () => {
  const source = writeBlueprint(workspace);
  const invoke = (...args: string[]) => runBin("omnipotence", workspace, ...args, "--json");
  const preview = invoke("blueprint", "install", source, "--dry-run");
  expect(preview).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(preview.stdout)).toMatchObject({
    ok: true,
    data: { action: "install", name: "pack", version: "1.0.0" },
  });
  expect(existsSync(statePath("OMNIPOTENCE_DB"))).toBe(false);
  expect(existsSync(statePath("OMNIPOTENCE_BLUEPRINTS"))).toBe(false);

  const install = invoke("blueprint", "install", source);
  expect(install).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(install.stdout)).toMatchObject({
    ok: true,
    data: { name: "pack", active: true },
  });
  const start = invoke("run", "start", "pack.main");
  expect(start).toMatchObject({ code: 0, stderr: "" });
  const started = JSON.parse(start.stdout);
  const runId = started.data.run.id;
  expect(started).toMatchObject({
    ok: true,
    data: { status: "waiting", run: { id: expect.any(String) } },
  });
  const status = invoke("run", "status", runId);
  expect(status).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(status.stdout)).toMatchObject({
    ok: true,
    data: { id: runId, status: "waiting_effect" },
  });

  expect(invoke("doctor")).toEqual({
    code: 0,
    stdout: '{"ok":true,"data":{"issues":[],"ok":true}}\n',
    stderr: "",
  });
  expect(invoke("unknown-command")).toEqual({
    code: 2,
    stdout:
      '{"ok":false,"error":{"code":"usage_error","message":"unknown command unknown-command"}}\n',
    stderr: "",
  });
});

test.todo("new: the package omnipotence subpath exports camelCase authoring functions", async () => {
  // Load the package subpath at runtime; ligation changes which file provides it.
  const subpath = "nikos-agent-stack/omnipotence";
  const authoring = await import(subpath);
  for (const name of ["defineProcess", "defineHook", "assertValid", "jsonValueOf", "stableJson"])
    expect(typeof authoring[name]).toBe("function");
});
