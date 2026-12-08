import { expect, test } from "bun:test";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { workspace } from "../test-workspace.ts";
import { createConfigStore } from "./config.ts";
import { git } from "./git.ts";

function initRepo(name: string): string {
  const root = join(realpathSync(workspace), name);
  mkdirSync(root);
  git(root, ["init", "--quiet"]);
  return root;
}

test("prefers the file and falls back to the environment and defaults", () => {
  const path = join(workspace, "config.json");
  const env = {
    OMP_GATE_CONFIG: path,
    OMP_GATES_LEVEL: " HI ",
    OMP_COMPLEXITY_CMD: "  bun run complexity  ",
    OMP_VERIFY_CMD: "bun test",
  };
  const store = createConfigStore(env);
  expect(store.path).toBe(path);
  expect(store.read()).toEqual({
    level: "hi",
    verify: {},
    complexityCmd: "bun run complexity",
    source: "OMP_GATES_LEVEL",
  });
  expect(
    createConfigStore({ ...env, OMP_GATES_LEVEL: "high", OMP_COMPLEXITY_CMD: " " }).read(),
  ).toEqual({ level: "med", verify: {}, complexityCmd: null, source: "default" });

  writeFileSync(path, JSON.stringify({ level: "lo", complexityCmd: "  node measure.js  " }));
  expect(store.read()).toEqual({
    level: "lo",
    verify: {},
    complexityCmd: "node measure.js",
    source: "config",
  });
  expect(store.fallback()).toEqual({
    level: "hi",
    verify: {},
    complexityCmd: "bun run complexity",
    source: "OMP_GATES_LEVEL",
  });
  writeFileSync(path, JSON.stringify({ level: "high", verifyCmd: "bun test" }));
  expect(store.read()).toEqual({
    level: "med",
    verify: {},
    complexityCmd: "bun run complexity",
    source: "config",
  });
});

test("shares verification by canonical Git common directory and updates only that repository", () => {
  const first = initRepo("first");
  const second = initRepo("second");
  const linked = join(workspace, "linked");
  git(first, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "Fixture",
  ]);
  git(first, ["worktree", "add", "--detach", linked]);
  const firstCommon = join(first, ".git");
  const secondCommon = join(second, ".git");
  const alias = join(workspace, "linked-common-dir");
  symlinkSync(join(firstCommon, "objects"), alias, "dir");
  const aliasKey = `${alias}${sep}..`;
  const store = createConfigStore({ OMP_GATE_CONFIG: join(workspace, "config.json") });

  expect(store.verifyFor(store.read(), first)).toEqual({ command: null, error: null });
  expect(
    store.save({
      level: "hi",
      complexityCmd: "node measure.js",
      verify: { [aliasKey]: "bun test" },
    }),
  ).toEqual({ ok: true });
  const session = store.read();
  expect(store.verifyFor(session, first)).toEqual({ command: "bun test", error: null });
  expect(store.verifyFor(session, linked)).toEqual({ command: "bun test", error: null });
  expect(store.verifyFor(session, null)).toEqual({ command: null, error: null });
  expect(store.verifyFor(session, join(workspace, "not-a-repo"))).toEqual({
    command: null,
    error: expect.any(String),
  });

  // The second entry is saved after the session read; updating the first must keep it.
  expect(store.setVerify(second, "node --test").ok).toBe(true);
  const updated = {
    level: "hi" as const,
    complexityCmd: "node measure.js",
    verify: { [firstCommon]: "bun run check", [secondCommon]: "node --test" },
    source: "config",
  };
  expect(store.setVerify(linked, "  bun run check  ")).toEqual({ ok: true, config: updated });
  expect(store.read()).toEqual(updated);
  expect(store.verifyFor(session, linked)).toEqual({ command: "bun test", error: null });
  expect(store.verifyFor(store.read(), linked)).toEqual({ command: "bun run check", error: null });

  expect(store.setVerify(first, null).ok).toBe(true);
  const cleared = store.read();
  expect(store.verifyFor(cleared, linked)).toEqual({ command: null, error: null });
  expect(store.verifyFor(cleared, second)).toEqual({ command: "node --test", error: null });
});

test("rejects malformed config and refuses to overwrite it when updating verification", () => {
  const root = initRepo("repo");
  const path = join(workspace, "config.json");
  const store = createConfigStore({ OMP_GATE_CONFIG: path });
  const error = `${path}: gate config must contain a JSON object with an optional verify map of non-empty strings`;
  for (const [text, message] of [
    ["{", error],
    ['{"level":"lo","verify":"bun test"}', error],
    [
      '{"level":"lo","verify":{".git":"bun test"}}',
      `${error}; verify key ".git" must be an absolute path`,
    ],
    [JSON.stringify({ level: "lo", verify: { [root]: " " } }), error],
  ] as const) {
    writeFileSync(path, text);
    expect(() => store.read()).toThrow(message);
    expect(() => store.setVerify(root, "bun test")).toThrow(message);
    expect(readFileSync(path, "utf8")).toBe(text);
  }
});

test("publishes a complete config without changing the bytes an earlier reader opened", () => {
  const store = createConfigStore({ OMP_GATE_CONFIG: join(workspace, "config.json") });
  expect(store.save({ level: "lo", verify: {}, complexityCmd: null })).toEqual({ ok: true });
  const previous = openSync(store.path, "r");
  try {
    expect(store.save({ level: "hi", verify: {}, complexityCmd: "node measure.js" })).toEqual({
      ok: true,
    });
    expect(readFileSync(previous, "utf8")).toBe('{\n  "level": "lo",\n  "verify": {}\n}\n');
    expect(store.read()).toEqual({
      level: "hi",
      verify: {},
      complexityCmd: "node measure.js",
      source: "config",
    });
  } finally {
    closeSync(previous);
  }
});
