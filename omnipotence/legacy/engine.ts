import { createHash, randomUUID } from "node:crypto";
import {
  asserteffectkey,
  assertprocessid,
  assertvalid,
  compareversions,
  emptyprofile,
  errormessage,
  isterminal,
  jsonvalueof,
  objectrecord,
  stablejson,
  stringfield,
} from "./contracts.ts";
import type {
  effectkind,
  jsonvalue,
  orchestrationmode,
  parallelrequest,
  processcontext,
  processblueprint,
  processdefinition,
} from "./contracts.ts";
import { hookdispatcherror, hookregistry } from "./hooks.ts";
import type { hookphase, hookresult, hookselector } from "./hooks.ts";
import { modepolicy } from "./processes.ts";
import type { profileservice } from "./profiles.ts";
import { childrunprefix, orchestrationstore, runblueprint } from "./store.ts";
import type {
  effectpost,
  effectrecord,
  hookdeliveryrecord,
  runrecord,
  uncertainresolution,
} from "./store.ts";

export interface startinput {
  runid?: string;
  processid: string;
  processversion?: string;
  blueprintname?: string;
  blueprintversion?: string;
  sessionid: string | null;
  mode: orchestrationmode;
  input: jsonvalue;
  profile?: jsonvalue;
  userprofileversion?: number | null;
  projectprofileversion?: number | null;
}

export interface runrequest {
  processid: string;
  processversion?: string;
  sessionid: string | null;
  mode: orchestrationmode;
  input: jsonvalue;
  cwd: string;
  profilepatch?: jsonvalue;
}

export interface enginepost extends effectpost {
  rootrunid: string;
}

export interface engineresolution extends uncertainresolution {
  rootrunid: string;
}

export type advanceresult =
  | { status: "waiting"; run: runrecord; effects: effectrecord[] }
  | { status: "completed"; run: runrecord; output: jsonvalue }
  | { status: "blocked"; run: runrecord; reason: string }
  | { status: "failed"; run: runrecord; error: string }
  | { status: "halted"; run: runrecord; reason: string };

export interface effectcommit {
  status: "committed" | "duplicate" | "blocked";
  run: runrecord;
  effect: effectrecord;
  reason?: string;
}

class effectpending extends Error {
  readonly effects: effectrecord[];

  constructor(effects: effectrecord[]) {
    super("effects pending");
    this.effects = effects;
  }
}

type planentry = {
  key: string;
  kind: effectkind;
  input: jsonvalue;
};

type contexttracker = <result>(operation: () => Promise<result>) => Promise<result>;

class planpending extends Error {
  readonly requests: planentry[];

  constructor(requests: planentry[]) {
    super("plan effects pending");
    this.requests = requests;
  }
}

class processhalt extends Error {
  readonly payload: jsonvalue;

  constructor(reason: string, payload: jsonvalue) {
    super(reason);
    this.payload = payload;
  }
}

class processblocked extends Error {}

export class effectexecutionerror extends Error {
  readonly effect: effectrecord;

  constructor(effect: effectrecord) {
    const detail = effect.error === null ? "effect failed" : stablejson(effect.error);
    super(`effect ${effect.key} failed: ${detail}`);
    this.name = "effectexecutionerror";
    this.effect = effect;
  }
}

function processkey(process: Readonly<processdefinition>): string {
  return `${process.id}@${process.version}@${process.blueprint?.name ?? ""}@${process.blueprint?.version ?? ""}`;
}

function subprocessrunid(
  parentrunid: string,
  key: string,
  processid: string,
  version: string,
  input: jsonvalue,
): string {
  const digest = createHash("sha256")
    .update(`${parentrunid}\n${key}\n${processid}\n${version}\n${stablejson(input)}`)
    .digest("hex");
  return `${childrunprefix}${digest.slice(0, 32)}`;
}

function processhash(process: Readonly<processdefinition>): string {
  const source = Function.prototype.toString.call(process.run);
  return createHash("sha256")
    .update(
      `${process.id}\n${process.version}\n${process.sourcehash ?? ""}\n${stablejson(process.input)}\n${stablejson(process.output)}\n${source}`,
    )
    .digest("hex");
}

function assertparallelmaxconcurrency(maxconcurrency: number): void {
  if (!Number.isInteger(maxconcurrency) || maxconcurrency < 1 || maxconcurrency > 64) {
    throw new TypeError("parallel.maxconcurrency: expected integer from 1 to 64");
  }
}

function isturnbudgetreason(reason: string | null | undefined): boolean {
  if (reason === null || reason === undefined) return false;
  return reason.startsWith("turn budget ");
}

// modes without optional breakpoints approve every breakpoint the process did not mark required.
function autoapproval(run: runrecord, input: jsonvalue): jsonvalue | null {
  if (modepolicy(run.mode).optionalbreakpoints) return null;
  if (objectrecord(input, "breakpoint input").required === true) return null;
  return { approved: true, mode: run.mode };
}

function terminalresult(run: runrecord): advanceresult | null {
  if (run.status === "completed") return { status: "completed", run, output: run.output ?? null };
  if (run.status === "failed")
    return { status: "failed", run, error: run.blockedreason ?? "process failed" };
  if (run.status === "halted")
    return { status: "halted", run, reason: run.blockedreason ?? "process halted" };
  if (run.status === "blocked")
    return { status: "blocked", run, reason: run.blockedreason ?? "run blocked" };
  return null;
}

export class orchestrationengine {
  readonly store: orchestrationstore;
  readonly hooks: hookregistry;
  private readonly processes = new Map<string, Readonly<processdefinition>>();
  private operationowner(): string {
    return `${process.pid}:${randomUUID()}`;
  }

  private claimroot(runid: string): Disposable & { owner: string; epoch: number } {
    const owner = this.operationowner();
    const rootrunid = this.store.rootrunid(runid);
    const epoch = this.store.claimrun(rootrunid, owner);
    return {
      owner,
      epoch,
      [Symbol.dispose]: () => {
        if (!this.store.releaserun(rootrunid, owner, epoch)) {
          throw new Error(`run ${rootrunid} lease ${epoch} could not be released`);
        }
      },
    };
  }

  /**
   * @cc [label:product] engine-lease-release-outcome
   * The root lease is released once, after the operation settles; that one release waits out lock
   * conflicts through the store's busy timeout. A failed release is thrown: after a successful operation
   * it replaces the result, and after a failed one both surface as one SuppressedError whose `error` is
   * the release failure and whose `suppressed` is the operation's error.
   */
  private async withrootlease<result>(
    runid: string,
    operation: (owner: string, epoch: number) => Promise<result>,
  ): Promise<result> {
    using lease = this.claimroot(runid);
    return await operation(lease.owner, lease.epoch);
  }

  /**
   * @cc [label:product] engine-post-release-run-snapshot
   * `run` is the stored run read after the root lease is released. It is at least as new as
   * the operation's `status` and may be newer. Callers must check `run` before acting on `status`.
   */
  private async withrunsnapshot<result extends { run: runrecord }>(
    runid: string,
    operation: () => Promise<result>,
  ): Promise<result> {
    const result = await this.withrootlease(runid, operation);
    const current = this.store.getrun(runid);
    if (!current) throw new Error(`run ${runid} does not exist`);
    return { ...result, run: current };
  }
  constructor(store: orchestrationstore, hooks = new hookregistry()) {
    this.store = store;
    this.hooks = hooks;
  }

  register(process: Readonly<processdefinition>): void {
    const key = processkey(process);
    if (this.processes.has(key)) throw new Error(`process ${key} is already registered`);
    this.processes.set(key, process);
  }

  listprocesses(): Readonly<processdefinition>[] {
    return [...this.processes.values()].sort((left, right) => {
      const leftblueprintversion = left.blueprint?.version;
      const rightblueprintversion = right.blueprint?.version;
      return (
        left.id.localeCompare(right.id) ||
        compareversions(left.version, right.version) ||
        (leftblueprintversion === undefined
          ? rightblueprintversion === undefined
            ? 0
            : -1
          : rightblueprintversion === undefined
            ? 1
            : compareversions(leftblueprintversion, rightblueprintversion))
      );
    });
  }
  resolveprocess(
    processid: string,
    version?: string,
    blueprint?: processblueprint | null,
  ): Readonly<processdefinition> {
    const selected = this.findprocess(processid, version, blueprint);
    if (!selected)
      throw new Error(`process ${processid}${version ? `@${version}` : ""} is not registered`);
    return selected;
  }

  private findprocess(
    processid: string,
    version?: string,
    blueprint?: processblueprint | null,
  ): Readonly<processdefinition> | undefined {
    assertprocessid(processid);
    const candidates = [...this.processes.values()]
      .filter((process) => process.id === processid)
      .filter((process) => version === undefined || process.version === version)
      .filter((process) =>
        blueprint
          ? process.blueprint?.name === blueprint.name &&
            process.blueprint.version === blueprint.version
          : process.active,
      )
      .sort((left, right) => compareversions(right.version, left.version));
    const selected = candidates[0];
    if (!selected) return undefined;
    if (
      !blueprint &&
      candidates.length > 1 &&
      compareversions(selected.version, candidates[1].version) === 0
    ) {
      throw new Error(`process ${processid}@${selected.version} is ambiguous across blueprints`);
    }
    return selected;
  }
  private async dispatchphase(
    runid: string,
    phase: hookphase,
    input: jsonvalue,
  ): Promise<hookresult[]> {
    const run = this.store.getrun(runid);
    if (!run) throw new Error(`run ${runid} does not exist`);
    const results = await this.hooks.dispatch(phase, input, runblueprint(run));
    for (const result of results)
      this.store.recordevent(runid, "hook_completed", jsonvalueof(result));
    return results;
  }
  private async dispatchhookdelivery(delivery: hookdeliveryrecord): Promise<void> {
    try {
      // the store writes a delivery's blueprint name and version together, so they are both null or both set.
      const result = await this.hooks.dispatchone(delivery.hookid, delivery.input, {
        version: delivery.hookversion,
        blueprintname: delivery.blueprintname,
        blueprintversion: delivery.blueprintversion,
      });
      this.store.completehookdelivery(delivery);
      this.store.recordevent(delivery.runid, "hook_completed", jsonvalueof(result));
    } catch (error) {
      const message = errormessage(error);
      this.store.failhookdelivery(delivery, message);
      throw error;
    }
  }

  private async dispatchresolvedeffect(
    rootrunid: string,
    runid: string,
    effectid: string,
    status: effectrecord["status"],
  ): Promise<void> {
    const run = this.store.getrun(runid);
    if (!run) throw new Error(`run ${runid} does not exist`);
    const input = { runid, effectid, status };
    const existing = this.store.listhookdeliveries(runid, effectid);
    for (const hook of this.hooks.listfor("effect_resolved", runblueprint(run))) {
      const known = existing.find(
        (delivery) =>
          delivery.hookid === hook.id &&
          delivery.hookversion === hook.version &&
          delivery.blueprintname === (hook.blueprint?.name ?? null) &&
          delivery.blueprintversion === (hook.blueprint?.version ?? null),
      );
      if (known?.state === "completed") continue;
      const delivery =
        known ??
        this.store.recordhookdelivery({
          rootrunid,
          runid,
          effectid,
          phase: "effect_resolved",
          hookid: hook.id,
          hookversion: hook.version,
          blueprintname: hook.blueprint?.name ?? null,
          blueprintversion: hook.blueprint?.version ?? null,
          status,
          input,
        });
      await this.dispatchhookdelivery(delivery);
    }
  }

  private async postsafe(runid: string, phase: hookphase, input: jsonvalue): Promise<void> {
    try {
      await this.dispatchphase(runid, phase, input);
    } catch (error) {
      const message = errormessage(error);
      this.store.recordevent(runid, "hook_failed", { phase, message });
    }
  }

  /**
   * @cc [label:architecture] engine-create-root-lease
   * Creation claims the root before awaiting hooks. A child caller must already hold its root lease.
   */
  private async create(input: startinput, rootclaimed = false): Promise<runrecord> {
    const process = this.resolveprocess(input.processid, input.processversion, runblueprint(input));
    assertvalid(process.input, input.input, "run.input");
    const policy = modepolicy(input.mode);
    const run = this.store.createrun({
      runid: input.runid,
      processid: process.id,
      processversion: process.version,
      processhash: processhash(process),
      blueprintname: process.blueprint?.name ?? null,
      blueprintversion: process.blueprint?.version ?? null,
      sessionid: input.sessionid,
      mode: input.mode,
      input: input.input,
      profile: input.profile,
      userprofileversion: input.userprofileversion,
      projectprofileversion: input.projectprofileversion,
      maxturns: process.maxturns,
    });
    if (!policy.execute) return run;
    const runstart = async (): Promise<runrecord> => {
      try {
        await this.dispatchphase(run.id, "run_start", {
          processid: process.id,
          processversion: process.version,
          mode: input.mode,
          input: input.input,
        });
        return run;
      } catch (error) {
        const message = errormessage(error);
        this.store.recordevent(run.id, "hook_failed", { phase: "run_start", message });
        const failed = this.store.transitionrun(run.id, "failed", null, message);
        await this.postsafe(run.id, "run_failed", { runid: run.id, error: message });
        return failed;
      }
    };
    return rootclaimed ? runstart() : this.withrootlease(run.id, runstart);
  }

  // resolves the process, validates the input, and snapshots the effective profile: everything a
  // start needs, without starting, so a dry run can show exactly what start would do.
  prepare(request: runrequest, profiles: profileservice): startinput {
    const process = this.resolveprocess(request.processid, request.processversion);
    assertvalid(process.input, request.input, "run.input");
    const profile = profiles.snapshot(
      request.cwd,
      process.profiledefaults ?? emptyprofile(),
      request.profilepatch ?? emptyprofile(),
    );
    return {
      processid: process.id,
      processversion: process.version,
      blueprintname: process.blueprint?.name,
      blueprintversion: process.blueprint?.version,
      sessionid: request.sessionid,
      mode: request.mode,
      input: request.input,
      profile: profile.effective,
      userprofileversion: profile.userprofileversion,
      projectprofileversion: profile.projectprofileversion,
    };
  }

  async start(input: startinput): Promise<advanceresult> {
    const run = await this.create(input);
    return this.advance(run.id);
  }

  private effectvalue(effect: effectrecord): jsonvalue {
    if (effect.status === "resolved_ok") return effect.value;
    if (effect.status === "resolved_error" || effect.status === "cancelled") {
      throw new effectexecutionerror(effect);
    }
    if (effect.status === "uncertain")
      throw new processblocked(`effect ${effect.key} outcome is uncertain`);
    throw new effectpending([effect]);
  }

  private async ensureeffect(
    run: runrecord,
    kind: effectkind,
    key: string,
    input: jsonvalue,
  ): Promise<effectrecord> {
    asserteffectkey(key);
    const existing = this.store.geteffectbykey(run.id, key);
    if (!existing) {
      await this.dispatchphase(run.id, "effect_requested", { runid: run.id, key, kind, input });
    }
    return this.store.requesteffect(run.id, { key, kind, input });
  }

  private async resolveinternaleffect(
    runid: string,
    effect: effectrecord,
    status: "ok" | "error",
    value: jsonvalue,
  ): Promise<effectrecord> {
    const resolved = this.store.posteffect({
      runid,
      effectid: effect.id,
      fence: effect.fence,
      inputhash: effect.inputhash,
      status,
      ...(status === "ok" ? { value } : { error: value }),
    });
    await this.dispatchresolvedeffect(runid, runid, effect.id, resolved.status);
    return resolved;
  }

  private async task(run: runrecord, key: string, input: jsonvalue): Promise<jsonvalue> {
    const effect = await this.ensureeffect(run, "task", key, input);
    return this.effectvalue(effect);
  }

  private async parallel(
    run: runrecord,
    key: string,
    requests: readonly parallelrequest[],
    maxconcurrency = Math.max(1, requests.length),
  ): Promise<jsonvalue[]> {
    asserteffectkey(key);
    assertparallelmaxconcurrency(maxconcurrency);
    if (requests.length === 0) return [];
    const seen = new Set<string>();
    for (const request of requests) {
      if (seen.has(request.key))
        throw new TypeError(`parallel request ${request.key} is duplicated`);
      seen.add(request.key);
    }
    const effects: effectrecord[] = [];
    const pending: effectrecord[] = [];
    for (const request of requests) {
      const effectkey = `${key}/${request.key}`;
      const existing = this.store.geteffectbykey(run.id, effectkey);
      if (!existing && pending.length >= maxconcurrency) continue;
      const effect = await this.ensureeffect(run, "task", effectkey, request.input);
      effects.push(effect);
      if (effect.status === "requested" || effect.status === "uncertain") pending.push(effect);
    }
    if (pending.length > 0) {
      if (pending.some((effect) => effect.status === "uncertain")) {
        throw new processblocked("parallel effect outcome is uncertain");
      }
      throw new effectpending(pending);
    }
    return effects.map((effect) => this.effectvalue(effect));
  }

  private async subprocess(
    run: runrecord,
    key: string,
    processid: string,
    input: jsonvalue,
  ): Promise<jsonvalue> {
    asserteffectkey(key);
    const blueprint = runblueprint(run);
    let childprocess =
      (blueprint ? this.findprocess(processid, undefined, blueprint) : undefined) ??
      this.resolveprocess(processid);
    let parent = this.store.geteffectbykey(run.id, key);
    let childrunid: string;
    let childversion: string;
    if (!parent) {
      assertvalid(childprocess.input, input, "run.input");
      childversion = childprocess.version;
      childrunid = subprocessrunid(run.id, key, processid, childversion, input);
      parent = await this.ensureeffect(run, "subprocess", key, {
        processid,
        processversion: childversion,
        blueprintname: childprocess.blueprint?.name ?? null,
        blueprintversion: childprocess.blueprint?.version ?? null,
        input,
        childrunid,
      });
    } else {
      if (parent.kind !== "subprocess") throw new Error(`effect ${key} is not a subprocess`);
      const stored = objectrecord(parent.input, `effect ${key} input`);
      if (stored.processid !== processid || stablejson(stored.input) !== stablejson(input)) {
        throw new Error(`effect ${key} input changed during replay`);
      }
      if (typeof stored.childrunid !== "string") throw new Error(`effect ${key} has no child run`);
      if (typeof stored.processversion !== "string")
        throw new Error(`effect ${key} has no child version`);
      childrunid = stored.childrunid;
      childversion = stored.processversion;
      childprocess = this.resolveprocess(
        processid,
        childversion,
        typeof stored.blueprintname === "string" && typeof stored.blueprintversion === "string"
          ? { name: stored.blueprintname, version: stored.blueprintversion }
          : undefined,
      );
    }
    if (!this.store.getrun(childrunid)) {
      await this.create(
        {
          runid: childrunid,
          processid,
          processversion: childversion,
          blueprintname: childprocess.blueprint?.name,
          blueprintversion: childprocess.blueprint?.version,
          sessionid: null,
          mode: run.mode,
          input,
          profile: run.profile,
          userprofileversion: run.userprofileversion,
          projectprofileversion: run.projectprofileversion,
        },
        true,
      );
    }

    if (parent.status === "resolved_ok") return parent.value;
    if (parent.status === "resolved_error" || parent.status === "cancelled")
      throw new effectexecutionerror(parent);
    const childresult = await this.advanceclaimed(childrunid);
    if (childresult.status === "waiting") throw new effectpending(childresult.effects);
    if (childresult.status === "blocked")
      throw new processblocked(`child ${childrunid} blocked: ${childresult.reason}`);
    if (childresult.status === "failed") {
      await this.resolveinternaleffect(run.id, parent, "error", {
        childrunid,
        error: childresult.error,
      });
      throw new effectexecutionerror(this.store.geteffect(run.id, parent.id) ?? parent);
    }
    if (childresult.status === "halted") {
      await this.resolveinternaleffect(run.id, parent, "error", {
        childrunid,
        error: childresult.reason,
      });
      throw new effectexecutionerror(this.store.geteffect(run.id, parent.id) ?? parent);
    }
    const resolved = await this.resolveinternaleffect(run.id, parent, "ok", childresult.output);
    return this.effectvalue(resolved);
  }

  private async sleep(run: runrecord, key: string, until: string): Promise<void> {
    const deadline = Date.parse(until);
    if (!Number.isFinite(deadline)) throw new TypeError("sleep.until: expected iso timestamp");
    const effect = await this.ensureeffect(run, "sleep", key, {
      until: new Date(deadline).toISOString(),
    });
    if (effect.status === "requested" && Date.now() >= deadline) {
      await this.resolveinternaleffect(run.id, effect, "ok", null);
      return;
    }
    this.effectvalue(effect);
  }

  private async breakpoint(run: runrecord, key: string, input: jsonvalue): Promise<jsonvalue> {
    const approval = autoapproval(run, input);
    if (approval) return approval;
    const effect = await this.ensureeffect(run, "breakpoint", key, input);
    return this.effectvalue(effect);
  }

  private async processhook(
    run: runrecord,
    key: string,
    hookid: string,
    input: jsonvalue,
  ): Promise<jsonvalue> {
    const existing = this.store.geteffectbykey(run.id, key);
    let selector: hookselector;
    if (existing) {
      const path = `effect ${key} input`;
      const stored = objectrecord(existing.input, path);
      if (stored.hookid !== hookid || stablejson(stored.input) !== stablejson(input)) {
        throw new Error(`effect ${key} input changed during replay`);
      }
      const version = stringfield(stored, "hookversion", path);
      const { blueprintname, blueprintversion } = stored;
      if (blueprintname !== null && typeof blueprintname !== "string") {
        throw new TypeError(`${path}.blueprintname: expected string or null`);
      }
      if (blueprintversion !== null && typeof blueprintversion !== "string") {
        throw new TypeError(`${path}.blueprintversion: expected string or null`);
      }
      selector = { version, blueprintname, blueprintversion };
    } else {
      const blueprint = runblueprint(run);
      const selected = this.hooks.resolve(
        hookid,
        blueprint ? { blueprintname: blueprint.name, blueprintversion: blueprint.version } : {},
      );
      selector = {
        version: selected.version,
        blueprintname: selected.blueprint?.name ?? null,
        blueprintversion: selected.blueprint?.version ?? null,
      };
    }
    const selected = this.hooks.resolve(hookid, selector);
    if (
      selected.blueprint &&
      (run.blueprintname !== selected.blueprint.name ||
        run.blueprintversion !== selected.blueprint.version)
    ) {
      throw new Error(
        `hook ${hookid} is scoped to blueprint ${selected.blueprint.name}@${selected.blueprint.version}`,
      );
    }
    const effect = await this.ensureeffect(run, "hook", key, {
      hookid,
      hookversion: selected.version,
      blueprintname: selected.blueprint?.name ?? null,
      blueprintversion: selected.blueprint?.version ?? null,
      input,
    });
    if (effect.status !== "requested") return this.effectvalue(effect);
    const result = await this.hooks.dispatchone(hookid, input, selector);
    const resolved = await this.resolveinternaleffect(run.id, effect, "ok", result.output);
    return this.effectvalue(resolved);
  }

  private context(run: runrecord, track: contexttracker): processcontext {
    return {
      runid: run.id,
      parent: this.store.parentprocesscontext(run.id),
      task: (key, input) => track(() => this.task(run, key, input)),
      parallel: (key, requests, maxconcurrency) =>
        track(() => this.parallel(run, key, requests, maxconcurrency)),
      subprocess: (key, processid, input) =>
        track(() => this.subprocess(run, key, processid, input)),
      sleep: (key, until) => track(() => this.sleep(run, key, until)),
      breakpoint: (key, input) => track(() => this.breakpoint(run, key, input)),
      hook: (key, hookid, input) => track(() => this.processhook(run, key, hookid, input)),
      halt(reason, payload = null): never {
        throw new processhalt(reason, jsonvalueof(payload, "halt payload"));
      },
      profile: run.profile,
    };
  }

  private plancontext(run: runrecord, track: contexttracker): processcontext {
    const pending = (request: planentry): Promise<never> =>
      Promise.reject(new planpending([request]));
    return {
      runid: run.id,
      parent: this.store.parentprocesscontext(run.id),
      profile: run.profile,
      task: (key, input) => track(() => pending({ key, kind: "task", input })),
      parallel: (key, requests, maxconcurrency) =>
        track(() => {
          const effectiveconcurrency = maxconcurrency ?? Math.max(1, requests.length);
          assertparallelmaxconcurrency(effectiveconcurrency);
          if (requests.length === 0) return Promise.resolve([]);
          return pending({
            key,
            kind: "parallel",
            input: {
              maxconcurrency: effectiveconcurrency,
              requests: requests.map((request) => ({
                key: request.key,
                kind: request.kind,
                input: request.input,
              })),
            },
          });
        }),
      subprocess: (key, processid, input) =>
        track(() => pending({ key, kind: "subprocess", input: { processid, input } })),
      sleep: (key, until) => track(() => pending({ key, kind: "sleep", input: { until } })),
      breakpoint: (key, input) =>
        track(() => {
          const approval = autoapproval(run, input);
          return approval ? Promise.resolve(approval) : pending({ key, kind: "breakpoint", input });
        }),
      hook: (key, hookid, input) =>
        track(() => pending({ key, kind: "hook", input: { hookid, input } })),
      halt(reason, payload = null): never {
        throw new processhalt(reason, jsonvalueof(payload, "halt payload"));
      },
    };
  }

  /**
   * @cc [label:architecture] engine-context-lifetime
   * Context calls are valid only while process.run is unsettled. Calls still in flight at settlement
   * are drained under the caller's root lease. Rejections other than effectpending or planpending
   * fail the run, keeping a real process.run error first when combining errors.
   */
  private async runprocess(
    process: Readonly<processdefinition>,
    run: runrecord,
    execute: boolean,
  ): Promise<unknown> {
    let active = true;
    const pending = new Set<Promise<unknown>>();
    const track: contexttracker = <result>(operation: () => Promise<result>): Promise<result> => {
      let promise: Promise<result>;
      try {
        if (!active) throw new Error(`run ${run.id} process context has ended`);
        promise = operation();
      } catch (error) {
        promise = Promise.reject(error);
      }
      if (active) pending.add(promise);
      void promise.then(
        () => pending.delete(promise),
        () => pending.delete(promise),
      );
      return promise;
    };
    const context = execute ? this.context(run, track) : this.plancontext(run, track);
    let output: unknown;
    let failed = false;
    let failure: unknown;
    try {
      output = await process.run(context, run.input);
    } catch (error) {
      failed = true;
      failure = error;
    }
    active = false;
    const hasprimary =
      failed && !(failure instanceof effectpending || failure instanceof planpending);
    let errors: unknown[] | undefined;
    for (const result of await Promise.allSettled(pending)) {
      if (result.status !== "rejected") continue;
      const reason: unknown = result.reason;
      if (reason instanceof effectpending || reason instanceof planpending) continue;
      if (hasprimary && Object.is(reason, failure)) continue;
      errors ??= hasprimary ? [failure] : [];
      errors.push(reason);
    }
    if (errors)
      throw new AggregateError(
        errors,
        `run ${run.id} context calls failed after the process settled`,
      );
    if (failed) throw failure;
    return output;
  }

  private async block(runid: string, reason: string): Promise<advanceresult> {
    let run = this.store.getrun(runid);
    if (!run) throw new Error(`run ${runid} does not exist`);
    if (run.status !== "blocked") run = this.store.transitionrun(runid, "blocked", null, reason);
    await this.postsafe(runid, "run_blocked", { runid, reason });
    return { status: "blocked", run, reason };
  }

  private async haltclaimed(runid: string, reason: string): Promise<advanceresult> {
    const root = this.store.getrun(runid);
    if (!root) throw new Error(`run ${runid} does not exist`);
    for (const ownedrunid of this.store.ownedrunids(runid).reverse()) {
      const run = this.store.getrun(ownedrunid);
      if (!run) throw new Error(`run ${ownedrunid} does not exist`);
      if (isterminal(run.status)) continue;
      this.store.bumpfence(run.id);
      const halted = this.store.transitionrun(run.id, "halted", null, reason);
      await this.postsafe(run.id, "run_halted", {
        runid: halted.id,
        reason,
        payload: null,
      });
    }
    const current = this.store.getrun(runid);
    if (!current) throw new Error(`run ${runid} does not exist`);
    const result = terminalresult(current);
    if (result) return result;
    return { status: "halted", run: current, reason };
  }

  async halt(runid: string, reason: string): Promise<advanceresult> {
    return this.withrunsnapshot(runid, () => this.haltclaimed(runid, reason));
  }

  async advance(runid: string): Promise<advanceresult> {
    return this.withrunsnapshot(runid, () => this.advanceclaimed(runid));
  }

  private async advanceclaimed(runid: string): Promise<advanceresult> {
    let run = this.store.getrun(runid);
    if (!run) throw new Error(`run ${runid} does not exist`);
    const policy = modepolicy(run.mode);
    const terminal = terminalresult(run);
    if (terminal) {
      if (
        terminal.status !== "blocked" ||
        !policy.persistent ||
        !isturnbudgetreason(run.blockedreason)
      ) {
        return terminal;
      }
      run = this.store.transitionrun(runid, "running");
    }
    const process = this.resolveprocess(run.processid, run.processversion, runblueprint(run));
    if (processhash(process) !== run.processhash)
      return this.block(runid, "process source changed during replay");

    if (run.status === "created") run = this.store.transitionrun(runid, "running");
    if (!policy.persistent && run.status === "running" && run.turns > run.maxturns) {
      return this.block(runid, `turn budget ${run.maxturns} exhausted`);
    }

    try {
      if (policy.execute) {
        await this.dispatchphase(runid, "before_advance", {
          runid,
          status: run.status,
          turns: run.turns,
        });
      }
      const output = jsonvalueof(
        await this.runprocess(process, run, policy.execute),
        "process output",
      );
      assertvalid(process.output, output, "process.output");
      const completed = this.store.transitionrun(runid, "completed", output);
      if (policy.execute) await this.postsafe(runid, "run_completed", { runid, output });
      return { status: "completed", run: completed, output };
    } catch (error) {
      if (error instanceof planpending) {
        const plan = { effects: error.requests };
        const completed = this.store.transitionrun(runid, "completed", plan);
        return { status: "completed", run: completed, output: plan };
      }
      if (error instanceof effectpending) {
        const current = this.store.getrun(runid);
        if (!current) throw new Error(`run ${runid} disappeared`);
        const waitstatus = error.effects.some((effect) => effect.kind === "breakpoint")
          ? "waiting_for_user"
          : "waiting_effect";
        const waiting =
          current.status === waitstatus ? current : this.store.transitionrun(runid, waitstatus);
        return { status: "waiting", run: waiting, effects: error.effects };
      }
      if (error instanceof processhalt) {
        const halted = this.store.transitionrun(runid, "halted", error.payload, error.message);
        await this.postsafe(runid, "run_halted", {
          runid,
          reason: error.message,
          payload: error.payload,
        });
        return { status: "halted", run: halted, reason: error.message };
      }
      if (error instanceof processblocked || error instanceof hookdispatcherror) {
        return this.block(runid, error.message);
      }
      const message = errormessage(error);
      const failed = this.store.transitionrun(runid, "failed", null, message);
      await this.postsafe(runid, "run_failed", { runid, error: message });
      return { status: "failed", run: failed, error: message };
    }
  }

  private ownsrun(rootrunid: string, targetrunid: string): boolean {
    return this.store.ownedrunids(rootrunid).includes(targetrunid);
  }

  async commiteffect(post: enginepost): Promise<effectcommit> {
    return this.withrunsnapshot(post.rootrunid, () => this.commiteffectclaimed(post));
  }

  private async commiteffectclaimed(post: enginepost): Promise<effectcommit> {
    if (!this.ownsrun(post.rootrunid, post.runid)) {
      throw new Error(`effect run ${post.runid} is not owned by root run ${post.rootrunid}`);
    }
    const previous = this.store.geteffect(post.runid, post.effectid);
    const effect = this.store.posteffect(post);
    const duplicate = previous !== null && previous.status !== "requested";
    if (!duplicate) {
      try {
        await this.dispatchresolvedeffect(post.rootrunid, post.runid, post.effectid, effect.status);
      } catch (error) {
        const message = errormessage(error);
        const blocked = await this.block(post.rootrunid, message);
        if (blocked.status !== "blocked") throw new Error(message);
        return { status: "blocked", run: blocked.run, effect, reason: blocked.reason };
      }
    }
    const run = this.store.getrun(post.rootrunid);
    if (!run) throw new Error(`run ${post.rootrunid} does not exist`);
    if (run.status === "blocked") {
      return {
        status: "blocked",
        run,
        effect,
        reason: run.blockedreason ?? "run blocked",
      };
    }
    return { status: duplicate ? "duplicate" : "committed", run, effect };
  }

  private async posteffectclaimed(post: enginepost): Promise<advanceresult> {
    const committed = await this.commiteffectclaimed(post);
    if (committed.status === "blocked") {
      return {
        status: "blocked",
        run: committed.run,
        reason: committed.reason ?? "run blocked",
      };
    }
    const result = await this.advanceclaimed(post.rootrunid);
    return result;
  }

  async posteffect(post: enginepost): Promise<advanceresult> {
    return this.withrunsnapshot(post.rootrunid, () => this.posteffectclaimed(post));
  }

  private async retrypendinghookdeliveries(runid: string): Promise<Set<string>> {
    const retried = new Set<string>();
    for (const delivery of this.store.pendinghookdeliveries(this.store.ownedrunids(runid))) {
      await this.dispatchhookdelivery(delivery);
      retried.add(delivery.runid);
    }
    return retried;
  }

  private async resumeclaimed(runid: string, response?: jsonvalue): Promise<advanceresult> {
    const run = this.store.getrun(runid);
    if (!run) throw new Error(`run ${runid} does not exist`);
    const terminal = terminalresult(run);
    if (terminal && terminal.status !== "blocked") return terminal;
    const ownedeffects = this.store
      .ownedrunids(runid)
      .flatMap((ownedrunid) => this.store.listeffects(ownedrunid));
    const uncertain = ownedeffects.find((effect) => effect.status === "uncertain");
    if (uncertain) throw new Error("run has an uncertain effect; resolve it explicitly");

    if (run.status === "waiting_for_user") {
      const breakpoints = ownedeffects.filter(
        (effect) => effect.kind === "breakpoint" && effect.status === "requested",
      );
      if (breakpoints.length > 1) throw new Error(`run ${runid} has multiple pending breakpoints`);
      const breakpoint = breakpoints[0];
      if (!breakpoint) throw new Error(`run ${runid} has no pending breakpoint`);
      if (response === undefined) throw new Error(`run ${runid} requires a breakpoint response`);
      return this.posteffectclaimed({
        rootrunid: runid,
        runid: breakpoint.runid,
        effectid: breakpoint.id,
        fence: breakpoint.fence,
        inputhash: breakpoint.inputhash,
        status: "ok",
        value: response,
      });
    }

    if (run.status === "blocked") {
      let retried: Set<string>;
      try {
        retried = await this.retrypendinghookdeliveries(runid);
      } catch (error) {
        const message = errormessage(error);
        return this.block(runid, message);
      }
      for (const retriedrunid of retried) {
        if (retriedrunid === runid) continue;
        const retriedrun = this.store.getrun(retriedrunid);
        if (retriedrun?.status === "blocked") this.store.transitionrun(retriedrunid, "running");
      }
      if (!modepolicy(run.mode).persistent && isturnbudgetreason(run.blockedreason)) {
        this.store.extendturnbudget(runid, Math.max(1, run.turns + 1 - run.maxturns));
      }
      this.store.transitionrun(runid, "running");
    }
    return this.advanceclaimed(runid);
  }

  async resume(runid: string, response?: jsonvalue): Promise<advanceresult> {
    return this.withrunsnapshot(runid, () => this.resumeclaimed(runid, response));
  }

  async resolveuncertain(resolution: engineresolution): Promise<advanceresult> {
    return this.withrunsnapshot(resolution.rootrunid, async () => {
      if (!this.ownsrun(resolution.rootrunid, resolution.runid)) {
        throw new Error(
          `effect run ${resolution.runid} is not owned by root run ${resolution.rootrunid}`,
        );
      }
      const { effect } = this.store.fencedeffect(
        resolution.runid,
        resolution.effectid,
        resolution.fence,
        resolution.inputhash,
      );
      if (effect.status !== "uncertain") throw new Error(`effect ${effect.id} is not uncertain`);
      const root = this.store.getrun(resolution.rootrunid);
      if (!root) throw new Error(`run ${resolution.rootrunid} does not exist`);
      try {
        await this.dispatchphase(resolution.runid, "recovery", {
          runid: resolution.runid,
          effectid: resolution.effectid,
          decision: resolution.decision,
        });
      } catch (error) {
        const message = errormessage(error);
        return this.block(resolution.rootrunid, message);
      }
      if (!modepolicy(root.mode).persistent && root.turns >= root.maxturns) {
        this.store.extendturnbudget(root.id, Math.max(1, root.turns + 1 - root.maxturns));
      }
      const resolved = this.store.resolveuncertain(resolution);
      try {
        await this.dispatchresolvedeffect(
          resolution.rootrunid,
          resolution.runid,
          resolution.effectid,
          resolved.status,
        );
      } catch (error) {
        const message = errormessage(error);
        return this.block(resolution.rootrunid, message);
      }
      return this.advanceclaimed(resolution.rootrunid);
    });
  }
}
