import type { Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

type Pins = Record<string, unknown>;

/**
 * @cc [label:product] newest-pins
 * At every session start, each `task.agentModelOverrides` and `modelRoles` entry in the global config.yml
 * written as `provider/id[:level]` moves to the newest authenticated model of its line: the same provider
 * and the same id once the version number is cut out (`gpt-6.2-astra` → `gpt-6.3-astra`, `claude-opus-5`
 * → `claude-opus-5-5`, never `-astra` → `-astra-pro`). A newer model qualifies only when it supports every
 * reasoning level the pinned one does and a task `effort` of `lo`, `med` and `hi` resolves to the same
 * levels on it, so a pinned `:level` and the reasoning lock's effort map (five-level-effort-map) keep their
 * meaning; the `:level` suffix is kept. Dated snapshots (an 8-digit run), `-latest` aliases, `@upstream`
 * routes, fallback lists and pins the registry doesn't list stay as written; project, overlay and
 * session-only values are never read or saved. Each record is saved with the host's own `omp config set`, and
 * only a save that exits 0 counts: its moves are named in one notice, a failed save in a warning with its
 * stderr, and its pins stay as they were. Only models loaded at session start count; a later release moves
 * the next session.
 */
export default function modelPins(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    const { settings } = pi.pi;
    const global = settings.getGlobalSettings() as {
      task?: { agentModelOverrides?: Pins; maxEffort?: string };
      modelRoles?: Pins;
    };
    const ceiling = global.task?.maxEffort ?? "max";
    const models = ctx.models.list();
    const moved: string[] = [];
    const failed: string[] = [];
    for (const [key, pins] of [
      ["task.agentModelOverrides", global.task?.agentModelOverrides],
      ["modelRoles", global.modelRoles],
    ] as const) {
      const next: Pins = { ...pins };
      const moves: string[] = [];
      for (const [name, spec] of Object.entries(next)) {
        if (typeof spec !== "string") continue;
        const latest = newest(spec, models, ceiling);
        if (!latest) continue;
        next[name] = latest;
        moves.push(`${name} ${spec} → ${latest}`);
      }
      if (!moves.length) continue;
      const args = [...ompScript, "config", "set", key, JSON.stringify(next)];
      const { code, stderr } = await pi.exec(process.execPath, args);
      if (code === 0) moved.push(...moves);
      else failed.push(`${key} (exit ${code}): ${stderr.trim()}`);
    }
    if (moved.length) {
      await settings.reloadFromDisk();
      ctx.ui.notify(`model pins moved to the newest release: ${moved.join("; ")}`, "info");
    }
    if (failed.length) ctx.ui.notify(`model pins could not save: ${failed.join("; ")}`, "warning");
  });
}

/**
 * @cc [label:architecture] host-omp-launcher
 * `omp` is whatever runs this extension: a compiled omp is `process.execPath` alone, its entry embedded under
 * `$bunfs` (`~BUN` on Windows), the markers omp's own `isCompiledBinary` checks; an interpreted omp
 * (`bun dist/cli.js` from npm, `bun src/cli.ts` in development) is `process.execPath`, which is bun, plus the
 * script in `Bun.main`. PATH is never consulted, so the saving omp is the running one.
 */
const ompScript = /\$bunfs|~BUN|%7EBUN/.test(Bun.main) ? [] : [Bun.main];

const levelSuffix = /:(?:minimal|low|medium|high|xhigh|max)$/;

function newest(spec: string, models: readonly Model[], ceiling: string): string | undefined {
  const level = levelSuffix.exec(spec)?.[0] ?? "";
  const ref = spec.slice(0, spec.length - level.length);
  const slash = ref.indexOf("/");
  const provider = ref.slice(0, slash);
  const id = ref.slice(slash + 1);
  const pinned = line(id);
  const current = models.find((m) => m.provider === provider && m.id === id);
  if (slash < 0 || !pinned || !current) return undefined;
  const needs = efforts(current);
  const effortMap = taskEfforts(needs, ceiling);
  let best = current;
  let bestVersion = pinned.version;
  for (const model of models) {
    const candidate = model.provider === provider ? line(model.id) : undefined;
    if (!candidate || candidate.key !== pinned.key || !newer(candidate.version, bestVersion))
      continue;
    const has = efforts(model);
    if (!needs.every((e) => has.includes(e)) || taskEfforts(has, ceiling) !== effortMap) continue;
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

const effortOrder = ["minimal", "low", "medium", "high", "xhigh", "max", "persistent"];

/**
 * @cc [label:ceiling] mirrored-task-effort
 * What `lo`, `med` and `hi` resolve to on a ladder, mirroring omp's `resolveTaskEffortLevel`: lowest, lower
 * middle and highest, each clamped to the highest ladder level at or under `task.maxEffort`. Ignores
 * `task.maxEffortByModel`.
 * until: omp exposes its task-effort resolver to extensions.
 */
function taskEfforts(ladder: readonly string[], ceiling: string): string {
  const cap =
    ladder.findLast((l) => effortOrder.indexOf(l) <= effortOrder.indexOf(ceiling)) ?? ceiling;
  return [ladder[0], ladder[(ladder.length - 1) >> 1], ladder[ladder.length - 1]]
    .map((l) => (effortOrder.indexOf(l) > effortOrder.indexOf(cap) ? cap : l))
    .join("/");
}
