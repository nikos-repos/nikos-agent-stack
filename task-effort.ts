import type { Model } from "@oh-my-pi/pi-ai";

const order = ["minimal", "low", "medium", "high", "xhigh", "max", "persistent"];

/** omp's own rule (getSupportedEfforts): a non-reasoning model offers no levels, whatever its metadata says. */
export function supportedLevels(model: Model): readonly string[] {
  return model.reasoning ? (model.thinking?.efforts ?? []) : [];
}

/**
 * @cc [label:ceiling] mirrored-task-effort
 * The level a task `effort` of `lo`, `med` and `hi` runs `model` at, mirroring omp's
 * `resolveTaskEffortLevel`: lowest, lower middle and highest of its levels without the opt-in `persistent`,
 * each clamped to the highest level at or under `task.maxEffort`. Empty when the model has no levels, where
 * omp ignores `effort`. Ignores `task.maxEffortByModel`.
 * until: omp exposes its task-effort resolver to extensions.
 */
export function taskEfforts(model: Model, maxEffort = "max"): Record<string, string> {
  const levels = supportedLevels(model).filter((level) => level !== "persistent");
  if (!levels.length) return {};
  const cap =
    levels.findLast((level) => order.indexOf(level) <= order.indexOf(maxEffort)) ?? maxEffort;
  const clamp = (level: string) => (order.indexOf(level) > order.indexOf(cap) ? cap : level);
  return {
    lo: clamp(levels[0]),
    med: clamp(levels[(levels.length - 1) >> 1]),
    hi: clamp(levels[levels.length - 1]),
  };
}
