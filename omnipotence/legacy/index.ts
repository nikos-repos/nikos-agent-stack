import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { basename } from "node:path";
import {
  errormessage,
  isterminal,
  jsonvalueof,
  objectrecord,
  omnipotencedbpath,
  parsejson,
  stablejson,
  stringfield,
} from "./contracts.ts";
import type { jsonvalue, orchestrationmode } from "./contracts.ts";
import { orchestrationengine } from "./engine.ts";
import type { advanceresult } from "./engine.ts";
import { factoryflags, factoryprocessid, factoryrequestfor } from "./factory.ts";
import { loadactiveblueprints } from "./loader.ts";
import type { loadsummary } from "./loader.ts";
import { profileservice } from "./profiles.ts";
import { runlabel, runsentence } from "./status.ts";
import { orchestrationstore } from "./store.ts";
import type { effectrecord, runrecord } from "./store.ts";
import { installOmnipotenceStop, omnipotenceStop } from "./stop-decision.ts";
import type { StopContext, StopDecision, StopEvent } from "../../stop-slot.ts";

// re-exported from the imported bindings, never with a `from` clause: one binding serves both
// the public surface and this module's own calls, so the two cannot drift apart.
export { factoryflags, factoryrequestfor, omnipotenceStop, runsentence };

interface extensioncontext {
  cwd: string;
  hasUI: boolean;
  sessionManager?: {
    getSessionId?(): string;
  };
  ui?: {
    notify?(message: string, type?: string): void;
    setStatus?(key: string, text: string): void;
  };
}

interface resultparams {
  rootrunid: string;
  runid: string;
  effectid: string;
  fence: number;
  inputhash: string;
  status: "ok" | "error" | "uncertain" | "cancelled";
  value: jsonvalue;
  error: jsonvalue;
}

const stateentry = "nikos-agent-stack.omnipotence.state";
const effectmessage = "nikos-agent-stack.omnipotence.effect";
const maximumtimerdelay = 2_147_483_647;

// re-arm delays after another engine's lease blocked an operation: 25 ms, doubling up to 1 s.
function leaseretrydelays(): () => number {
  let delay = 25;
  return () => {
    const current = delay;
    delay = Math.min(1_000, delay * 2);
    return current;
  };
}

const resultparameters = {
  type: "object",
  additionalProperties: false,
  required: ["rootrunid", "runid", "effectid", "fence", "inputhash", "status"],
  properties: {
    rootrunid: { type: "string" },
    runid: { type: "string" },
    effectid: { type: "string" },
    fence: { type: "integer", minimum: 1 },
    inputhash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    status: { type: "string", enum: ["ok", "error", "uncertain", "cancelled"] },
    value: {},
    error: {},
  },
};

function resultinput(value: unknown): resultparams {
  const record = objectrecord<unknown>(value, "omnipotence result");
  const fence = record.fence;
  if (typeof fence !== "number" || !Number.isInteger(fence) || fence < 1) {
    throw new TypeError("omnipotence result.fence: expected positive integer");
  }
  const status = stringfield(record, "status", "omnipotence result");
  if (status !== "ok" && status !== "error" && status !== "uncertain" && status !== "cancelled") {
    throw new TypeError("omnipotence result.status: unsupported status");
  }
  return {
    rootrunid: stringfield(record, "rootrunid", "omnipotence result"),
    runid: stringfield(record, "runid", "omnipotence result"),
    effectid: stringfield(record, "effectid", "omnipotence result"),
    fence,
    inputhash: stringfield(record, "inputhash", "omnipotence result"),
    status,
    value:
      record.value === undefined ? null : jsonvalueof(record.value, "omnipotence result.value"),
    error:
      record.error === undefined ? null : jsonvalueof(record.error, "omnipotence result.error"),
  };
}

function sessionid(context: extensioncontext): string {
  const id = context.sessionManager?.getSessionId?.();
  if (!id) throw new Error("omnipotence requires an omp session id");
  return id;
}

function commandinput(args: string, command: string): { processid: string; input: jsonvalue } {
  const text = args.trim();
  const separator = text.search(/\s/u);
  const processid = separator < 0 ? text : text.slice(0, separator);
  if (!processid) throw new Error(`usage: /${command} <process-id> [json-input]`);
  const json = separator < 0 ? "{}" : text.slice(separator).trim() || "{}";
  return { processid, input: parsejson(json, "omnipotence input") };
}

// a real type guard, not an alias: `effects` lives only on the waiting arm of advanceresult,
// so every reader of result.effects has to pass through this to be honest about the union.
function waiting(result: advanceresult): result is advanceresult & { status: "waiting" } {
  return result.status === "waiting";
}

// sleep and breakpoint are the two kinds the extension itself resolves. everything else is
// "external": a human or the model has to perform it and post a result back.
function iscontrol(effect: effectrecord): boolean {
  return effect.kind === "sleep" || effect.kind === "breakpoint";
}

function isundispatched(effect: effectrecord): boolean {
  return effect.dispatchingat === null && effect.dispatchedat === null;
}

function pendingmessage(rootrunid: string, effects: effectrecord[], profile: jsonvalue): string {
  return [
    `active omnipotence run: ${rootrunid}`,
    `effective profile: ${stablejson(profile)}`,
    "perform each committed effect below with normal omp tools and approvals.",
    "after each effect, call omnipotence_result with its exact run id, effect id, fence, status, and result.",
    stablejson(
      effects.map((effect) => ({
        runid: effect.runid,
        effectid: effect.id,
        fence: effect.fence,
        inputhash: effect.inputhash,
        key: effect.key,
        kind: effect.kind,
        input: effect.input,
      })),
    ),
  ].join("\n");
}

export default function omnipotence(pi: ExtensionAPI): void {
  const store = new orchestrationstore(omnipotencedbpath());
  try {
    initialize(pi, store);
  } catch (error) {
    store.close();
    throw error;
  }
}

function initialize(pi: ExtensionAPI, store: orchestrationstore): void {
  let engine = new orchestrationengine(store);
  const profiles = new profileservice(store);
  let loaded: Promise<loadsummary> | undefined;
  const ensureloaded = (): Promise<loadsummary> => {
    loaded ??= loadactiveblueprints(store, engine).catch((error) => {
      loaded = undefined;
      engine = new orchestrationengine(store);
      throw error;
    });
    return loaded;
  };
  let closed = false;
  let activesessionid: string | undefined;
  let releasestop: (() => void) | undefined;
  let operations = Promise.resolve();
  const sleeptimers = new Map<string, { timer: Timer; fence: number; sessionid: string }>();
  let recoverytimer: Timer | undefined;
  let recoverygeneration = 0;
  const logbackground = (error: unknown): void => {
    console.error("omnipotence background operation failed", error);
  };

  /**
   * @cc [label:architecture] omnipotence-instance-operations
   * Engine work, including blueprint registration, must enter through this queue.
   * Shutdown rejects new work and drains accepted work before closing the store.
   */
  function serialize<result>(operation: () => result | Promise<result>): Promise<result> {
    if (closed) return Promise.reject(new Error("omnipotence is shut down"));
    const pending = operations.then(operation);
    operations = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }

  const appendstate = (
    run: runrecord,
    status: runrecord["status"] | "waiting" = run.status,
  ): void => {
    if (closed || run.sessionid !== activesessionid) return;
    pi.appendEntry(stateentry, {
      runid: run.id,
      status,
      runstatus: run.status,
    });
  };
  const appendsupersededstate = (result: advanceresult): void => {
    if (waiting(result) && (result.run.status === "blocked" || isterminal(result.run.status))) {
      appendstate(result.run);
    }
  };
  const stale = (result: advanceresult): boolean =>
    closed ||
    result.run.sessionid !== activesessionid ||
    (result.status === "waiting" &&
      result.run.status !== "waiting_effect" &&
      result.run.status !== "waiting_for_user") ||
    (!isterminal(result.status) && isterminal(store.getrun(result.run.id)?.status));
  // the one question every dispatch retry path asks: is this effect still worth acting on?
  const effectstillpending = (rootrunid: string, effect: effectrecord): boolean => {
    const current = store.geteffect(effect.runid, effect.id);
    const root = store.getrun(rootrunid);
    return current?.status === "requested" && root !== null && !isterminal(root.status);
  };
  const blockrun = (runid: string, reason: string) => {
    let run = store.getrun(runid);
    if (!run || isterminal(run.status)) return null;
    if (run.status !== "blocked") {
      try {
        run = store.transitionrun(run.id, "blocked", null, reason);
      } catch (error) {
        const current = store.getrun(runid);
        if (!current || isterminal(current.status)) return null;
        throw error;
      }
    }
    return run;
  };

  function schedulesleep(
    rootrunid: string,
    effect: effectrecord,
    ownersessionid: string | null,
  ): boolean {
    const existing = sleeptimers.get(effect.id);
    if (closed || ownersessionid !== activesessionid || existing?.fence === effect.fence)
      return false;
    if (existing) clearTimeout(existing.timer);
    if (!effect.input || typeof effect.input !== "object" || Array.isArray(effect.input)) {
      throw new Error(`sleep effect ${effect.id} has invalid input`);
    }
    const until = effect.input.until;
    if (typeof until !== "string" || !Number.isFinite(Date.parse(until))) {
      throw new Error(`sleep effect ${effect.id} has invalid deadline`);
    }
    let claimed = false;
    if (isundispatched(effect)) {
      try {
        const claim = store.claimeffectdispatching(effect.runid, effect.id, effect.fence);
        if (!claim.claimed) return false;
        claimed = true;
      } catch (error) {
        if (!effectstillpending(rootrunid, effect)) return false;
        throw error;
      }
    }
    const deadline = Date.parse(until);
    const leaseretrydelay = leaseretrydelays();
    const arm = (delay = Math.min(maximumtimerdelay, Math.max(0, deadline - Date.now()))): void => {
      if (closed || ownersessionid !== activesessionid) return;
      const timer = setTimeout(() => {
        const current = sleeptimers.get(effect.id);
        if (!current || current.fence !== effect.fence || current.timer !== timer) return;
        sleeptimers.delete(effect.id);
        if (closed || ownersessionid !== activesessionid) return;
        if (Date.now() < deadline) {
          arm();
          return;
        }
        void finish().catch(logbackground);
      }, delay);
      timer.unref();
      sleeptimers.set(effect.id, { timer, fence: effect.fence, sessionid: ownersessionid });
    };
    const finish = (): Promise<void> =>
      serialize(async () => {
        if (closed || ownersessionid !== activesessionid) return;
        try {
          const result = await engine.posteffect({
            rootrunid,
            runid: effect.runid,
            effectid: effect.id,
            fence: effect.fence,
            inputhash: effect.inputhash,
            status: "ok",
            value: null,
          });
          schedule(result);
        } catch (error) {
          if (closed || ownersessionid !== activesessionid) return;
          const message = errormessage(error);
          if (/stale .*fence/.test(message)) {
            const current = store.geteffect(effect.runid, effect.id);
            if (current?.fence !== effect.fence) return;
          }
          if (message === `run ${rootrunid} is leased by another engine`) {
            const current = store.geteffect(effect.runid, effect.id);
            if (current?.fence !== effect.fence) return;
            arm(leaseretrydelay());
            return;
          }
          // a lease release can fail after the post committed; a settled effect is logged, not blocked.
          if (!effectstillpending(rootrunid, effect)) {
            logbackground(error);
            return;
          }
          const blocked = blockrun(rootrunid, message);
          if (blocked) {
            pi.appendEntry(stateentry, { runid: blocked.id, status: blocked.status });
          }
        }
      });
    arm();
    if (claimed) store.markeffectdispatched(effect.runid, effect.id, effect.fence);
    return true;
  }

  function schedule(result: advanceresult): boolean {
    if (!waiting(result)) {
      appendstate(result.run, result.status);
      return false;
    }
    if (stale(result)) {
      appendsupersededstate(result);
      return false;
    }
    let scheduled = false;
    const requested = result.effects.filter((effect) => effect.status === "requested");
    for (const effect of requested.filter((entry) => entry.kind === "sleep")) {
      const sleepscheduled = schedulesleep(result.run.id, effect, result.run.sessionid);
      scheduled = sleepscheduled || scheduled;
    }
    const external = requested.filter((effect) => !iscontrol(effect) && isundispatched(effect));
    if (external.length > 0) {
      const claimed: effectrecord[] = [];
      const blockdispatch = (reason: string): boolean => {
        const run = blockrun(result.run.id, reason);
        if (!run) return false;
        appendstate(run);
        return true;
      };
      const revertclaims = (): void => {
        for (const effect of claimed) {
          if (!effectstillpending(result.run.id, effect)) continue;
          store.reverteffectdispatch(effect.runid, effect.id, effect.fence);
        }
      };
      for (const effect of external) {
        try {
          const claim = store.claimeffectdispatching(effect.runid, effect.id, effect.fence);
          if (claim.claimed) claimed.push(claim.effect);
        } catch (error) {
          if (!effectstillpending(result.run.id, effect)) continue;
          revertclaims();
          const message = errormessage(error);
          if (!blockdispatch(`hidden-turn dispatch intent failed: ${message}`)) return scheduled;
          throw error;
        }
      }
      if (claimed.length > 0) {
        try {
          pi.sendMessage(
            {
              customType: effectmessage,
              content: pendingmessage(result.run.id, claimed, result.run.profile),
              display: false,
              details: { runid: result.run.id, effectids: claimed.map((effect) => effect.id) },
            },
            { deliverAs: "nextTurn", triggerTurn: true },
          );
        } catch (error) {
          revertclaims();
          const message = errormessage(error);
          if (blockdispatch(`hidden-turn scheduling failed: ${message}`)) throw error;
          return scheduled;
        }
        try {
          for (const effect of claimed) {
            store.markeffectdispatched(effect.runid, effect.id, effect.fence);
          }
        } catch (error) {
          const message = errormessage(error);
          if (blockdispatch(`hidden-turn dispatch acknowledgement failed: ${message}`)) throw error;
          return scheduled;
        }
        scheduled = true;
      }
    }
    appendstate(result.run, result.status);
    return scheduled;
  }

  const showstatus = (
    context: extensioncontext,
    run: runrecord | null,
    effects?: readonly effectrecord[],
  ): void => {
    try {
      context.ui?.setStatus?.("omnipotence", run ? `𓂀 ${runsentence(run, effects)}` : "𓂀");
    } catch (error) {
      logbackground(error);
    }
  };
  const say = (context: extensioncontext, text: string): void => {
    context.ui?.notify?.(text, "info");
  };
  const announce = (
    context: extensioncontext,
    run: runrecord | null,
    effects?: readonly effectrecord[],
    prefix?: string,
  ): void => {
    showstatus(context, run, effects);
    if (!run) {
      say(context, "no active omnipotence run");
      return;
    }
    const sentence = runsentence(run, effects);
    say(context, prefix ? `${prefix} — ${sentence}` : sentence);
  };

  const startcommand =
    (command: string, mode: orchestrationmode) => (args: string, context: extensioncontext) =>
      serialize(async () => {
        await ensureloaded();
        const request = commandinput(args, command);
        const result = await engine.start(
          engine.prepare(
            { ...request, sessionid: sessionid(context), mode, cwd: context.cwd },
            profiles,
          ),
        );
        schedule(result);
        if (!stale(result))
          announce(context, result.run, waiting(result) ? result.effects : undefined);
      });

  pi.registerCommand("omnipotence", {
    description: "start one native orchestration run",
    handler: startcommand("omnipotence", "babysit"),
  });
  for (const mode of ["plan", "yolo"] as const) {
    const command = `omnipotence-${mode}`;
    pi.registerCommand(command, {
      description: `start one native ${mode} run`,
      handler: startcommand(command, mode),
    });
  }
  pi.registerCommand("omnipotence-forever", {
    description: "start one unbounded native orchestration run",
    handler: startcommand("omnipotence-forever", "forever"),
  });
  pi.registerCommand("factory", {
    description:
      "start or continue the factory workflow: /factory <plan-file | project-folder> or /factory --idea <your idea>",
    handler: (args: string, context: extensioncontext) =>
      serialize(async () => {
        await ensureloaded();
        const { preview, fresh, idea, target } = factoryflags(args);
        const request = factoryrequestfor(context.cwd, target, idea);
        const existing = fresh ? null : store.getprojectrun(request.projectroot);
        if (existing?.status === "blocked") {
          say(
            context,
            `${runlabel(existing)} is stuck: ${existing.blockedreason ?? "blocked"}. run /factory --fresh ${idea ? "--idea " : ""}${target} to start a new run and retire it.`,
          );
          showstatus(context, existing);
          return;
        }
        if (existing) {
          if (existing.sessionid !== sessionid(context))
            store.bindsession(sessionid(context), existing.id, true);
          const resumed = await engine.resume(existing.id);
          schedule(resumed);
          if (!stale(resumed))
            announce(
              context,
              resumed.run,
              waiting(resumed) ? resumed.effects : undefined,
              "continuing",
            );
          return;
        }
        const entry: Record<string, string> = { kind: request.entry.kind };
        if (request.entry.value !== undefined) entry.value = request.entry.value;
        const result = await engine.start(
          engine.prepare(
            {
              processid: factoryprocessid,
              sessionid: sessionid(context),
              mode: preview ? "plan" : "babysit",
              input: jsonvalueof({ projectRoot: request.projectroot, entry }, "factory input"),
              cwd: context.cwd,
            },
            profiles,
          ),
        );
        schedule(result);
        const opened = `${request.entry.kind} · ${basename(request.projectroot)}`;
        if (!stale(result))
          announce(context, result.run, waiting(result) ? result.effects : undefined, opened);
      }),
  });
  pi.registerCommand("omnipotence-resume", {
    description: "resume the active native orchestration run",
    handler: (args: string, context: extensioncontext) =>
      serialize(async () => {
        await ensureloaded();
        const run = store.getsessionrun(sessionid(context));
        if (!run) throw new Error("this session has no active omnipotence run");
        const text = args.trim();
        const result = await engine.resume(
          run.id,
          text ? parsejson(text, "resume input") : undefined,
        );
        schedule(result);
        if (!stale(result))
          announce(context, result.run, waiting(result) ? result.effects : undefined);
      }),
  });
  pi.registerCommand("omnipotence-status", {
    description: "show the active native orchestration run",
    handler: (_args: unknown, context: extensioncontext) =>
      serialize(() => {
        announce(context, store.getsessionrun(sessionid(context)));
      }),
  });
  pi.registerCommand("omnipotence-stop", {
    description: "halt the active native orchestration run",
    handler: (args: string, context: extensioncontext) =>
      serialize(async () => {
        try {
          await ensureloaded();
        } catch (error) {
          const notice = `omnipotence blueprint loading failed: ${errormessage(error)}; halting anyway; run_halted hooks from unloaded blueprints are skipped`;
          console.error(notice);
          say(context, notice);
        }
        const run = store.getsessionrun(sessionid(context));
        if (!run) throw new Error("this session has no active omnipotence run");
        const reason = args.trim() || "halted by user";
        const halted = await engine.halt(run.id, reason);
        if (stale(halted)) return;
        pi.appendEntry(stateentry, { runid: halted.run.id, status: halted.run.status });
        announce(context, halted.run);
      }),
  });

  pi.registerTool({
    name: "omnipotence_result",
    label: "omnipotence result",
    description: "post one committed effect result to the active native orchestration run",
    parameters: resultparameters,
    execute: (_callid, params, _signal, _onupdate, context) =>
      serialize(async () => {
        await ensureloaded();
        const post = resultinput(params);
        const run = store.getsessionrun(sessionid(context));
        if (!run) throw new Error("this session has no active omnipotence run");
        if (run.id !== post.rootrunid) {
          throw new Error(
            `omnipotence result root run ${post.rootrunid} does not match this session's active run ${run.id}`,
          );
        }
        const result = await engine.commiteffect(post);
        if (!closed && result.run.sessionid === activesessionid) {
          pi.appendEntry(stateentry, {
            runid: result.run.id,
            status: `effect_${result.status}`,
            runstatus: result.run.status,
          });
        }
        return {
          content: [{ type: "text", text: stablejson(jsonvalueof(result)) }],
          details: result,
        };
      }),
  });

  const stopdecision = (event: StopEvent, context: StopContext): Promise<StopDecision> =>
    serialize<StopDecision>(async () => {
      if (closed || context.sessionId !== activesessionid) return;
      const run = store.getsessionrun(context.sessionId);
      if (!run) return;
      await ensureloaded();
      const result = await engine.advance(run.id);
      if (stale(result)) {
        appendsupersededstate(result);
        return;
      }
      if (!waiting(result) || result.run.status === "waiting_for_user") {
        appendstate(result.run, result.status);
        if (result.status === "blocked" && !event.stop_hook_active) {
          return { decision: "block", reason: result.reason };
        }
        return;
      }
      const dispatching = result.effects.find(
        (effect) =>
          effect.status === "requested" &&
          !iscontrol(effect) &&
          effect.dispatchingat !== null &&
          effect.dispatchedat === null,
      );
      if (dispatching) {
        if (event.stop_hook_active) return;
        return {
          decision: "block",
          reason: `active omnipotence run ${result.run.id} has unknown scheduling outcome for effect ${dispatching.id}`,
        };
      }
      if (schedule(result)) return;
      if (stale(result)) return;
      if (event.stop_hook_active) return;
      const missing = result.effects.find(
        (effect) => effect.status === "requested" && !iscontrol(effect),
      );
      if (!missing) return;
      return {
        decision: "block",
        reason: `active omnipotence run ${result.run.id} still needs result for effect ${missing.id}`,
      };
    });

  const recover = (_event: unknown, context: extensioncontext): Promise<void> => {
    if (closed) return Promise.resolve();
    const ownersessionid = sessionid(context);
    if (activesessionid !== ownersessionid) {
      releasestop?.();
      activesessionid = ownersessionid;
      releasestop = installOmnipotenceStop(ownersessionid, stopdecision);
      for (const [effectid, entry] of sleeptimers) {
        if (entry.sessionid === ownersessionid) continue;
        clearTimeout(entry.timer);
        sleeptimers.delete(effectid);
      }
    }
    clearTimeout(recoverytimer);
    recoverytimer = undefined;
    const generation = ++recoverygeneration;
    const iscurrent = (): boolean =>
      !closed && activesessionid === ownersessionid && recoverygeneration === generation;
    const leaseretrydelay = leaseretrydelays();
    let unsafeatstart: Set<string> | undefined;
    const attempt = (): Promise<void> =>
      serialize(async () => {
        if (!iscurrent()) return;
        const run = store.getsessionrun(ownersessionid);
        showstatus(context, run);
        if (!run) return;
        if (!unsafeatstart) {
          unsafeatstart = new Set();
          for (const ownedrunid of store.ownedrunids(run.id)) {
            for (const effect of store.listeffects(ownedrunid)) {
              if (effect.dispatchingat !== null || effect.dispatchedat !== null)
                unsafeatstart.add(effect.id);
            }
          }
        }
        await ensureloaded();
        if (!iscurrent()) return;
        try {
          const result = await engine.advance(run.id);
          if (!iscurrent() || !waiting(result)) return;
          if (stale(result)) {
            appendsupersededstate(result);
            return;
          }
          let unsafe = false;
          for (const effect of result.effects) {
            if (effect.status !== "requested") continue;
            if (effect.kind === "sleep") {
              schedulesleep(run.id, effect, result.run.sessionid);
              continue;
            }
            if (effect.kind === "breakpoint") continue;
            // only dispatch marks present when this recovery began can be left over from a crash.
            if (!unsafeatstart.has(effect.id)) continue;
            if (effect.dispatchingat !== null && effect.dispatchedat === null) {
              unsafe = true;
              const reason = `hidden-turn scheduling outcome is unknown for effect ${effect.id}`;
              await engine.commiteffect({
                rootrunid: run.id,
                runid: effect.runid,
                effectid: effect.id,
                fence: effect.fence,
                inputhash: effect.inputhash,
                status: "uncertain",
                error: { message: reason },
              });
              if (!iscurrent()) return;
              const current = store.getrun(run.id);
              const blocked =
                current?.status === "blocked"
                  ? current
                  : store.transitionrun(run.id, "blocked", null, reason);
              pi.appendEntry(stateentry, { runid: blocked.id, status: blocked.status });
              continue;
            }
            if (effect.dispatchedat === null) continue;
            unsafe = true;
            await engine.posteffect({
              rootrunid: run.id,
              runid: effect.runid,
              effectid: effect.id,
              fence: effect.fence,
              inputhash: effect.inputhash,
              status: "uncertain",
              error: { message: "session restarted after effect dispatch" },
            });
            if (!iscurrent()) return;
          }
          const recovered = store.getrun(run.id);
          if (
            !unsafe &&
            recovered &&
            recovered.status !== "blocked" &&
            !isterminal(recovered.status)
          ) {
            schedule(result);
          }
          if (recovered)
            pi.appendEntry(stateentry, { runid: recovered.id, status: recovered.status });
        } catch (error) {
          if (!iscurrent()) return;
          if (errormessage(error) !== `run ${run.id} is leased by another engine`) throw error;
          const timer = setTimeout(() => {
            if (recoverytimer !== timer || !iscurrent()) return;
            recoverytimer = undefined;
            void attempt().catch(logbackground);
          }, leaseretrydelay());
          timer.unref();
          recoverytimer = timer;
        }
      });
    return attempt();
  };
  pi.on("session_start", recover);
  pi.on("session_switch", recover);
  pi.on("session_branch", recover);
  pi.on("session_shutdown", async () => {
    if (closed) return;
    closed = true;
    releasestop?.();
    releasestop = undefined;
    clearTimeout(recoverytimer);
    recoverytimer = undefined;
    for (const entry of sleeptimers.values()) clearTimeout(entry.timer);
    sleeptimers.clear();
    await operations;
    store.close();
  });
}
