import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspace } from "../../test-workspace.ts";
import {
  configPath,
  loadConfig,
  policyFor,
  saveConfig,
  setVerifyFor,
  verifyFor,
} from "./config.js";

test("prefers the file for the gate level and uses the environment when the complexity command is missing", () => {
  const env = {
    OMP_GATE_CONFIG: configPath(),
    OMP_GATES_LEVEL: " HI ",
    OMP_COMPLEXITY_CMD: "  bun run complexity  ",
    OMP_VERIFY_CMD: "bun test",
  };
  expect(loadConfig(env)).toEqual({
    level: "hi",
    verify: {},
    complexityCmd: "bun run complexity",
    source: "OMP_GATES_LEVEL",
  });
  expect(loadConfig({ ...env, OMP_GATES_LEVEL: "high", OMP_COMPLEXITY_CMD: " " })).toEqual({
    level: "med",
    verify: {},
    complexityCmd: null,
    source: "default",
  });

  writeFileSync(
    configPath(),
    JSON.stringify({ level: "lo", complexityCmd: "  node measure.js  " }),
  );
  expect(loadConfig(env)).toEqual({
    level: "lo",
    verify: {},
    complexityCmd: "node measure.js",
    source: "config",
  });
  writeFileSync(configPath(), JSON.stringify({ level: "high", verifyCmd: "bun test" }));
  expect(loadConfig(env)).toEqual({
    level: "med",
    verify: {},
    complexityCmd: "bun run complexity",
    source: "config",
  });
});

test("applies the documented engagement policy at each level", () => {
  expect(["off", "lo", "med", "hi"].map(policyFor)).toEqual([
    {
      level: "off",
      enabled: false,
      inline: false,
      completion: "off",
      citation: "off",
      snapshot: "off",
      manifest: "off",
      subagentClaim: "off",
      verify: "off",
      complexity: "off",
      commit: "off",
      runtime: "off",
    },
    {
      level: "lo",
      enabled: true,
      inline: true,
      completion: "warn",
      citation: "warn",
      snapshot: "off",
      manifest: "off",
      subagentClaim: "warn",
      verify: "warn",
      complexity: "warn",
      commit: "off",
      runtime: "warn",
    },
    {
      level: "med",
      enabled: true,
      inline: true,
      completion: "block",
      citation: "block",
      snapshot: "warn",
      manifest: "auto",
      subagentClaim: "block",
      verify: "block",
      complexity: "warn",
      commit: "off",
      runtime: "block",
    },
    {
      level: "hi",
      enabled: true,
      inline: true,
      completion: "block",
      citation: "block",
      snapshot: "block",
      manifest: "block",
      subagentClaim: "block",
      verify: "block",
      complexity: "warn",
      commit: "block",
      runtime: "block",
    },
  ]);
  expect(policyFor("high")).toMatchObject({ level: "med", manifest: "auto", commit: "off" });
});

test("shares verification by canonical Git common directory and updates only that repository", () => {
  const first = join(workspace, "first", ".git");
  const second = join(workspace, "second", ".git");
  const alias = join(workspace, "linked-common-dir");
  mkdirSync(first, { recursive: true });
  mkdirSync(second, { recursive: true });
  symlinkSync(first, alias, "dir");
  expect(
    saveConfig({
      level: "hi",
      complexityCmd: "node measure.js",
      verify: { [alias]: "bun test", [second]: "node --test" },
    }),
  ).toEqual({ ok: true });
  expect(verifyFor(loadConfig(), first)).toBe("bun test");

  expect(setVerifyFor(first, "  bun run check  ").ok).toBe(true);
  const updated = loadConfig();
  expect(updated).toEqual({
    level: "hi",
    complexityCmd: "node measure.js",
    verify: { [first]: "bun run check", [second]: "node --test" },
    source: "config",
  });
  expect(verifyFor(updated, alias)).toBe("bun run check");
  expect(verifyFor(updated, null)).toBeNull();

  expect(setVerifyFor(alias, null).ok).toBe(true);
  expect(verifyFor(loadConfig(), first)).toBeNull();
  expect(verifyFor(loadConfig(), second)).toBe("node --test");
});

test("rejects an invalid persisted verify map and refuses to overwrite it", () => {
  for (const verify of ["bun test", { ".git": "bun test" }, { [workspace]: " " }]) {
    const invalid = JSON.stringify({ level: "lo", verify });
    writeFileSync(configPath(), invalid);
    expect(() => loadConfig()).toThrow();
    expect(() => setVerifyFor(workspace, "bun test")).toThrow();
    expect(readFileSync(configPath(), "utf8")).toBe(invalid);
  }
});
