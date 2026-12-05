/**
 * s5 — Contract checking in CLI, omp and Claude
 * observes: j5.1–j5.3
 * setup: manifest ncm bin, manifest extensions and packaged Claude hooks in a synthetic Git repository.
 * steps: start a Claude turn, introduce and commit an invalid directive, check it via CLI and omp, then stop.
 * pass when:
 * - j5.1: CLI exits 1 with the invalid directive's file and line on stdout.
 * - j5.2: the omp tool reports the same finding without an operational tool error.
 * - j5.3: Claude stop exits 2 and names the finding, even after the edit has been committed (`stop-gate`).
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { workspace } from "../test-workspace.ts";
import {
  configureGate,
  createRepo,
  git,
  loadHost,
  packageRoot,
  readManifest,
  runBin,
  runChild,
  write,
} from "./host.ts";

type HookConfig = {
  hooks: Record<"UserPromptSubmit" | "Stop", { hooks: { command: string; args: string[] }[] }[]>;
};

test("ncm reports the same finding in CLI and omp, and Claude blocks after a committed change", async () => {
  const repo = createRepo(workspace);
  configureGate("off");
  const entry = readManifest().files.find((file) => file.endsWith("/hooks/hooks.json"));
  if (!entry) throw new Error("package does not ship a Claude hooks manifest");
  const hooksPath = join(packageRoot, entry);
  const pluginRoot = dirname(dirname(hooksPath));
  const config: HookConfig = JSON.parse(readFileSync(hooksPath, "utf8"));
  const invokeHook = (event: "UserPromptSubmit" | "Stop") => {
    const [
      {
        hooks: [hook],
      },
    ] = config.hooks[event];
    return runChild(
      [hook.command, ...hook.args.map((arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", pluginRoot))],
      repo,
      JSON.stringify({ cwd: repo, session_id: "s5-claude", stop_hook_active: false }),
    );
  };
  expect(invokeHook("UserPromptSubmit")).toEqual({ code: 0, stdout: "", stderr: "" });
  write(join(repo, "scope.ts"), "// @cc[label:product] joined\n");
  git(repo, "add", "scope.ts");
  git(repo, "commit", "-qm", "add malformed directive");

  const finding = "scope.ts:1: invalid @cc directive";
  const report = `${finding}\nncm: scope.ts: 1 findings in 1 files`;
  expect(runBin("ncm", repo, "check", "scope.ts")).toEqual({
    code: 1,
    stdout: `${report}\n`,
    stderr: "",
  });
  await using host = await loadHost(repo, "s5-omp");
  await host.emit("session_start");
  expect(await host.tool("ncm", { command: "check", paths: ["scope.ts"] })).toEqual({
    isError: false,
    content: [{ type: "text", text: report }],
  });
  expect(invokeHook("Stop")).toEqual({
    code: 2,
    stdout: "",
    stderr: `ncm found contract problems in changed files:\n${finding}\nfix the code or the contract, then finish.\n`,
  });
});
