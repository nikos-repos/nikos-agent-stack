import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installAdvisor } from "./install.ts";

function seedWatchdog(name: string, contents: string): string {
  const directory = process.env.PI_CODING_AGENT_DIR;
  if (!directory) throw new Error("test workspace is missing PI_CODING_AGENT_DIR");
  mkdirSync(directory);
  const file = join(directory, name);
  writeFileSync(file, contents, "utf8");
  return file;
}

test("replaces terra in WATCHDOG.yaml and retains other advisors", () => {
  const file = seedWatchdog(
    "WATCHDOG.yaml",
    "instructions: keep this\nadvisors:\n  - name: reviewer\n    model: provider/reviewer\n  - name: ' Terra! '\n",
  );

  installAdvisor();

  expect(Bun.YAML.parse(readFileSync(file, "utf8"))).toEqual({
    instructions: "keep this",
    advisors: [
      { name: "reviewer", model: "provider/reviewer" },
      expect.objectContaining({ name: "terra", enabled: true }),
    ],
  });
});

test("reinstalling leaves the config bytes and backup files unchanged", () => {
  const file = installAdvisor();
  const installed = readFileSync(file);

  installAdvisor();

  expect(readFileSync(file)).toEqual(installed);
  expect(readdirSync(dirname(file))).toEqual(["WATCHDOG.yml"]);
});

test("refuses malformed YAML without changing the file bytes", () => {
  const original = "advisors: [\n";
  const file = seedWatchdog("WATCHDOG.yml", original);

  expect(() => installAdvisor()).toThrow();
  expect(readFileSync(file)).toEqual(Buffer.from(original));
});

test("refuses an invalid watchdog config without changing the file bytes", () => {
  const original = "advisors:\n  - name: reviewer\n    tools: read\n";
  const file = seedWatchdog("WATCHDOG.yml", original);

  expect(() => installAdvisor()).toThrow("existing watchdog advisor 1 tools must be a string list");
  expect(readFileSync(file)).toEqual(Buffer.from(original));
});

test("pins terra to the trimmed model selector", () => {
  const file = installAdvisor("  provider/advisor-model  ");

  expect(Bun.YAML.parse(readFileSync(file, "utf8"))).toMatchObject({
    advisors: [{ name: "terra", model: "provider/advisor-model" }],
  });
});
