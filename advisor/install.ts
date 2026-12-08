import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

const watchdogYml = "WATCHDOG.yml";
const watchdogYaml = "WATCHDOG.yaml";

interface WatchdogAdvisor {
  name: string;
  model?: string;
}

type WatchdogConfig = Record<string, unknown> & { advisors?: WatchdogAdvisor[] };

function isMapping(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseWatchdog(contents: string, source: "packaged" | "existing"): WatchdogConfig {
  const document: unknown = Bun.YAML.parse(contents);
  if (!isMapping(document)) {
    throw new Error(`${source} watchdog config must be a yaml mapping`);
  }
  if (document.instructions !== undefined && typeof document.instructions !== "string") {
    throw new Error(`${source} watchdog instructions must be a string`);
  }
  const { advisors } = document;
  if (advisors !== undefined) {
    if (!Array.isArray(advisors)) {
      throw new Error(`${source} watchdog advisors must be a list`);
    }
    for (let index = 0; index < advisors.length; index++) {
      const advisor: unknown = advisors[index];
      if (!isMapping(advisor)) {
        throw new Error(`${source} watchdog advisor ${index + 1} must be a yaml mapping`);
      }
      if (typeof advisor.name !== "string") {
        throw new Error(`${source} watchdog advisor ${index + 1} must have a string name`);
      }
      if (advisor.model !== undefined && typeof advisor.model !== "string") {
        throw new Error(`${source} watchdog advisor ${index + 1} model must be a string`);
      }
      if (advisor.instructions !== undefined && typeof advisor.instructions !== "string") {
        throw new Error(`${source} watchdog advisor ${index + 1} instructions must be a string`);
      }
      if (
        advisor.tools !== undefined &&
        (!Array.isArray(advisor.tools) || advisor.tools.some((tool) => typeof tool !== "string"))
      ) {
        throw new Error(`${source} watchdog advisor ${index + 1} tools must be a string list`);
      }
      if (advisor.enabled !== undefined && typeof advisor.enabled !== "boolean") {
        throw new Error(`${source} watchdog advisor ${index + 1} enabled must be a boolean`);
      }
    }
  }
  return document as WatchdogConfig;
}

function watchdogPath(directory: string): string {
  const yml = join(directory, watchdogYml);
  if (existsSync(yml)) return yml;
  const yaml = join(directory, watchdogYaml);
  return existsSync(yaml) ? yaml : yml;
}

function packagedTerra(): WatchdogAdvisor {
  const profile = parseWatchdog(
    readFileSync(new URL("./WATCHDOG.yml", import.meta.url), "utf8"),
    "packaged",
  );
  const terra = profile.advisors?.[0];
  if (!terra || profile.advisors?.length !== 1) {
    throw new Error("packaged watchdog profile is invalid");
  }
  if (terra.name !== "terra") {
    throw new Error("packaged watchdog profile has no terra advisor");
  }
  return terra;
}

function replaceWatchdog(file: string, contents: string, expected: string | null): boolean {
  const directory = dirname(file);
  const temporary = mkdtempSync(join(directory, ".watchdog-"));
  const replacement = join(temporary, basename(file));
  try {
    writeFileSync(replacement, contents, "utf8");
    if ((existsSync(file) ? readFileSync(file, "utf8") : null) !== expected) return false;
    renameSync(replacement, file);
    return true;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function backupWatchdog(file: string, contents: string): void {
  const temporary = mkdtempSync(join(dirname(file), ".watchdog-backup-"));
  try {
    writeFileSync(join(temporary, basename(file)), contents, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

function normalizedName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function installAdvisor(model?: string): string {
  const directory = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
  const file = watchdogPath(directory);
  const terra = packagedTerra();
  if (model !== undefined) {
    const chosenModel = model.trim();
    if (!chosenModel) throw new Error("advisor model must not be empty");
    terra.model = chosenModel;
  }
  mkdirSync(directory, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = existsSync(file) ? readFileSync(file, "utf8") : null;
    const document: WatchdogConfig = current === null ? {} : parseWatchdog(current, "existing");
    const advisors =
      document.advisors?.filter((advisor) => normalizedName(advisor.name) !== "terra") ?? [];
    advisors.push(terra);
    const contents = Bun.YAML.stringify({ ...document, advisors });
    if (current === contents) return file;
    if (current !== null) backupWatchdog(file, current);
    if (replaceWatchdog(file, contents, current)) return file;
  }
  throw new Error("watchdog config kept changing during advisor installation; retry");
}

export const advisorActivationMessage = "start a new omp session to activate the advisor";

export function advisorInstallMessage(status: "installed" | "failed", detail: unknown): string {
  return status === "installed"
    ? `advisor install: installed terra at ${String(detail)}`
    : `advisor install: ${detail instanceof Error ? detail.message : String(detail)}`;
}
