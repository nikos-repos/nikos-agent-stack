import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import packageJson from "../package.json" with { type: "json" };
import { createBlueprints } from "./blueprints.ts";
import type { OmnipotenceModules } from "./contract.ts";
import { createEngine } from "./engine.ts";
import { registerOmnipotence } from "./extension.ts";
import { factoryCommand } from "./factory.ts";
import { createHookRegistry } from "./hooks.ts";
import { modes } from "./modes.ts";
import { createProfiles } from "./profiles.ts";
import { statusLine } from "./status.ts";
import { createStore } from "./store/index.ts";

export default function omnipotence(pi: ExtensionAPI): void {
  const modules: OmnipotenceModules = {
    settings: {
      databasePath: resolve(
        process.env.OMNIPOTENCE_DB ??
          join(homedir(), ".omp/nikos-agent-stack", "omnipotence.sqlite"),
      ),
      blueprintRoot: resolve(
        process.env.OMNIPOTENCE_BLUEPRINTS ??
          join(homedir(), ".omp/nikos-agent-stack", "blueprints"),
      ),
      engineVersion: packageJson.version,
    },
    createStore,
    createHookRegistry,
    createEngine,
    createProfiles,
    createBlueprints,
    modes,
    statusLine,
    factoryCommand,
  };
  registerOmnipotence(pi, modules);
}
