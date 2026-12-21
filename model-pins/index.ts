import type { Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { supportedLevels } from "../task-effort.ts";

type Pins = Record<string, unknown>;

/**
 * @cc [label:product] newest-pins
 * At every session start, each `task.agentModelOverrides` and `modelRoles` entry in the global config.yml
 * written as `provider/id[:level]` moves to the newest authenticated model of its line: the same provider
 * and the same id once the version number is cut out (`gpt-6.2-astra` → `gpt-6.3-astra`, `claude-opus-5`
 * → `claude-opus-5-5`, never `-astra` → `-astra-pro`). The `:level` suffix is kept, so a release that lacks
 * that level is passed over for the newest one that has it, and named in a warning at every session start
 * until then. A release may change what a task `effort` of `lo`, `med` or `hi` resolves to. Dated snapshots
 * (an 8-digit run), `-latest` aliases, `@upstream` routes, fallback lists and pins the registry doesn't list
 * stay as written; project, overlay and session-only values are never read or saved. Each record is saved
 * with the host's own `omp config set`, and only a save that exits 0 counts: its moves are named in one
 * notice, a failed save in a warning with its stderr, and its pins stay as they were. Only models loaded at
 * session start count; a later release moves the next session.
 */
export default function modelPins(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    const { settings } = pi.pi;
    const global = settings.getGlobalSettings() as {
      task?: { agentModelOverrides?: Pins };
      modelRoles?: Pins;
    };
    const models = ctx.models.list();
    const moved: string[] = [];
    const failed: string[] = [];
    const held: string[] = [];
    for (const [key, pins] of [
      ["task.agentModelOverrides", global.task?.agentModelOverrides],
      ["modelRoles", global.modelRoles],
    ] as const) {
      const next: Pins = { ...pins };
      const moves: string[] = [];
      for (const [name, spec] of Object.entries(next)) {
        if (typeof spec !== "string") continue;
        const level = levelSuffix.exec(spec)?.[0] ?? "";
        const releases = newerReleases(spec.slice(0, spec.length - level.length), models);
        const best = releases.find((m) => !level || supportedLevels(m).includes(level.slice(1)));
        if (releases[0] !== best) held.push(`${name} ${spec}: ${releases[0].id} has no ${level}`);
        if (!best) continue;
        const latest = `${best.provider}/${best.id}${level}`;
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
    if (held.length)
      ctx.ui.notify(`newer releases without the pinned level: ${held.join("; ")}`, "warning");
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

/** Newer releases of the model `ref` (`provider/id`) names, newest first; none when omp doesn't list it. */
function newerReleases(ref: string, models: readonly Model[]): Model[] {
  const slash = ref.indexOf("/");
  const id = ref.slice(slash + 1);
  const pinned = line(id);
  const siblings = models.filter((m) => m.provider === ref.slice(0, slash));
  if (!pinned || !siblings.some((m) => m.id === id)) return [];
  return siblings
    .flatMap((model) => {
      const release = line(model.id);
      return release?.key === pinned.key && compare(release.version, pinned.version) > 0
        ? [{ model, version: release.version }]
        : [];
    })
    .sort((a, b) => compare(b.version, a.version))
    .map(({ model }) => model);
}

/** The id split around its first version number: `claude-opus-5-5` → key `claude-opus-#`, version [5, 5]. */
function line(id: string): { key: string; version: number[] } | undefined {
  if (/\d{8}/.test(id) || id.endsWith("-latest")) return undefined;
  const match = /^(.*?)(\d+(?:[.-]\d+)*)(.*)$/.exec(id);
  if (!match) return undefined;
  return { key: `${match[1]}#${match[3]}`, version: match[2].split(/[.-]/).map(Number) };
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}
