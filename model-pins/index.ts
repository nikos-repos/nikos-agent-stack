import type { Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { cfgTaskAgentModelOverrides } from "@oh-my-pi/pi-coding-agent/task/settings";

/**
 * @cc [label:product] newest-pins
 * At every session start, each `task.agentModelOverrides` and `modelRoles` entry in the global config.yml
 * written as `provider/id[:level]` moves to the newest authenticated model of its line: the same provider
 * and the same id once the version number is cut out (`gpt-6.2-astra` → `gpt-6.3-astra`, `claude-opus-5`
 * → `claude-opus-5-5`, never `-astra` → `-astra-pro`). A newer model qualifies only when it supports every
 * reasoning level the pinned one does, so a pinned `:level` and the reasoning lock's effort map
 * (five-level-effort-map) keep their meaning; the `:level` suffix is kept. Dated snapshots (an 8-digit
 * run), `-latest` aliases, `@upstream` routes, fallback lists and pins the registry doesn't list stay as
 * written; project, overlay and session-only values are never read or saved. Each move is saved as one
 * entry and all are named in one notice. Only models loaded at session start count; a later release
 * moves the next session.
 */
export default function modelPins(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    const { settings } = pi.pi;
    const global = settings.getGlobalSettings() as {
      task?: { agentModelOverrides?: Record<string, unknown> };
      modelRoles?: Record<string, unknown>;
    };
    const models = ctx.models.list();
    const moved: string[] = [];
    for (const [setting, pins] of [
      [cfgTaskAgentModelOverrides, global.task?.agentModelOverrides],
      [cfgModelRoles, global.modelRoles],
    ] as const) {
      for (const [name, spec] of Object.entries(pins ?? {})) {
        if (typeof spec !== "string") continue;
        const next = newest(spec, models);
        if (!next) continue;
        setting.setEntry(settings, name, next);
        moved.push(`${name} ${spec} → ${next}`);
      }
    }
    if (moved.length)
      ctx.ui.notify(`model pins moved to the newest release: ${moved.join("; ")}`, "info");
  });
}

const levelSuffix = /:(?:minimal|low|medium|high|xhigh|max)$/;

function newest(spec: string, models: readonly Model[]): string | undefined {
  const level = levelSuffix.exec(spec)?.[0] ?? "";
  const ref = spec.slice(0, spec.length - level.length);
  const slash = ref.indexOf("/");
  const provider = ref.slice(0, slash);
  const id = ref.slice(slash + 1);
  const pinned = line(id);
  const current = models.find((m) => m.provider === provider && m.id === id);
  if (slash < 0 || !pinned || !current) return undefined;
  const needs = efforts(current);
  let best = current;
  let bestVersion = pinned.version;
  for (const model of models) {
    const candidate = model.provider === provider ? line(model.id) : undefined;
    if (!candidate || candidate.key !== pinned.key || !newer(candidate.version, bestVersion))
      continue;
    const has = efforts(model);
    if (!needs.every((e) => has.includes(e))) continue;
    best = model;
    bestVersion = candidate.version;
  }
  return best === current ? undefined : `${provider}/${best.id}${level}`;
}

/** The id split around its first version number: `claude-opus-5-5` → key `claude-opus-#`, version [5, 5]. */
function line(id: string): { key: string; version: number[] } | undefined {
  if (/\d{8}/.test(id) || id.endsWith("-latest")) return undefined;
  const match = /^(.*?)(\d+(?:[.-]\d+)*)(.*)$/.exec(id);
  if (!match) return undefined;
  return { key: `${match[1]}#${match[3]}`, version: match[2].split(/[.-]/).map(Number) };
}

function newer(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff > 0;
  }
  return false;
}

/** omp's own rule (getSupportedEfforts): a non-reasoning model offers no levels, whatever its metadata says. */
function efforts(model: Model): readonly string[] {
  return model.reasoning ? (model.thinking?.efforts ?? []) : [];
}
