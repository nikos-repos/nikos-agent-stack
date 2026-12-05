#!/usr/bin/env bun
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { createBlueprints } from "./blueprints.ts";
import { runOmnipotenceCli } from "./cli.ts";
import type { OmnipotenceCliModules } from "./contract.ts";
import { createEngine } from "./engine.ts";
import { createHookRegistry } from "./hooks.ts";
import { modes } from "./modes.ts";
import { createProfiles } from "./profiles.ts";
import { createStore } from "./store/index.ts";

const cliModules: OmnipotenceCliModules = {
  settings: {
    databasePath: resolve(
      process.env.OMNIPOTENCE_DB ?? join(homedir(), ".omp/nikos-agent-stack", "omnipotence.sqlite"),
    ),
    blueprintRoot: resolve(
      process.env.OMNIPOTENCE_BLUEPRINTS ?? join(homedir(), ".omp/nikos-agent-stack", "blueprints"),
    ),
    engineVersion: packageJson.version,
  },
  createStore,
  createHookRegistry,
  createEngine,
  createProfiles,
  createBlueprints,
  modes,
};

process.exit(await runOmnipotenceCli(process.argv.slice(2), cliModules));
