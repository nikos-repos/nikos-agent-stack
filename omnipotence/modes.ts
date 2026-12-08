import type { ModeConfiguration, Modes, OrchestrationMode } from "./contract.ts";

const policies: Record<OrchestrationMode, Readonly<ModeConfiguration>> = {
  babysit: Object.freeze({ execute: true, optionalbreakpoints: true, persistent: false }),
  plan: Object.freeze({ execute: false, optionalbreakpoints: false, persistent: false }),
  yolo: Object.freeze({ execute: true, optionalbreakpoints: false, persistent: false }),
  forever: Object.freeze({ execute: true, optionalbreakpoints: false, persistent: true }),
};

export const modes: Modes = {
  policy(mode) {
    if (!Object.hasOwn(policies, mode))
      throw new TypeError(`unsupported orchestration mode ${mode}`);
    return policies[mode];
  },
};
