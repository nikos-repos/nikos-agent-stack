import { createHash } from "node:crypto";

type jsonprimitive = string | number | boolean | null;
type jsonvalue = jsonprimitive | jsonvalue[] | { [key: string]: jsonvalue };
type jsontype = "null" | "boolean" | "number" | "integer" | "string" | "array" | "object";
type jsonschema = {
	type?: jsontype | readonly jsontype[];
	enum?: readonly jsonprimitive[];
	min?: number;
	max?: number;
	pattern?: string;
	items?: jsonschema;
	properties?: Record<string, jsonschema>;
	required?: readonly string[];
	additionalproperties?: boolean;
};
type processparent = {
	readonly runid: string;
	readonly effectkey: string;
	readonly processid: string;
	readonly processversion: string;
	readonly blueprintname: string | null;
	readonly blueprintversion: string | null;
};
type processcontext = {
	readonly runid: string;
	readonly profile: jsonvalue;
	readonly parent: processparent | null;
	hook(key: string, hookid: string, input: jsonvalue): Promise<jsonvalue>;
	task(key: string, input: jsonvalue, label?: string): Promise<jsonvalue>;
	halt(reason: string, payload?: jsonvalue): never;
};

const sha256: jsonschema = { type: "string", pattern: "^[a-f0-9]{64}$" };
const jsonvalueSchema: jsonschema = { type: ["null", "boolean", "number", "string", "array", "object"], additionalproperties: true };
const actions = ["bootstrap", "discovery", "recon", "requirements", "architecture", "taskgraph", "gate-present", "gate-record", "repository", "wave", "finish", "restart-prepare", "verify"] as const;
const phases = ["discovery", "recon", "thesis", "requirements", "architecture", "taskgraph", "execution", "finish"] as const;
const outcomes = ["complete", "needs-input", "needs-risk-approval", "blocked"] as const;
const statuses = ["active", "awaiting-approval", "blocked", "cancelled", "complete"] as const;
const gates = ["thesis", "requirements", "architecture", "wave-0"] as const;
const decisions = ["approved", "rejected", "revised", "stopped", "pivoted"] as const;
const waveStatuses = ["pending", "dispatched", "accepted", "integrated", "failed"] as const;

const artifactSchema: jsonschema = {
	type: "object",
	required: ["role", "path", "sha256"],
	properties: { role: { type: "string", enum: ["primary", "human", "agent"] }, path: { type: "string" }, sha256 },
	additionalproperties: false,
};
const inputRequestSchema: jsonschema = {
	type: "object",
	required: ["id", "attempt", "question", "responseSchema", "required"],
	properties: {
		id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
		attempt: { type: "integer", min: 0 },
		question: { type: "string" },
		responseSchema: { type: "object", additionalproperties: true },
		required: { type: "boolean", enum: [true] },
	},
	additionalproperties: false,
};
const riskRequestSchema: jsonschema = {
	type: "object",
	required: ["id", "actionKind", "target", "parameters", "reason"],
	properties: {
		id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
		actionKind: { type: "string", enum: ["public-research", "repo-create", "push", "publish", "visibility-change", "credential-use", "worktree-cleanup", "restart-move"] },
		target: { type: "string" },
		parameters: jsonvalueSchema,
		reason: { type: "string" },
	},
	additionalproperties: false,
};
const gateHandoffSchema: jsonschema = {
	type: "object",
	required: ["gate", "presentation", "warnings"],
	properties: { gate: { type: "string", enum: [...gates] }, presentation: { type: "array", items: { type: "string" } }, warnings: { type: "array", items: { type: "string" } } },
	additionalproperties: false,
};
const dispatchPreviewSchema: jsonschema = {
	type: "object",
	required: ["task_counts", "tier_histogram", "widest_wave", "maxConcurrency", "parallelism_ratio", "queued_serialization", "hotspots", "barrier", "maxRuntimeMs", "softRequestBudget"],
	properties: {
		task_counts: {
			type: "object",
			required: ["total", "per_wave"],
			properties: {
				total: { type: "integer", min: 1 },
				per_wave: {
					type: "array",
					min: 1,
					items: {
						type: "object",
						required: ["index", "count"],
						properties: { index: { type: "integer", min: 0 }, count: { type: "integer", min: 1 } },
						additionalproperties: false,
					},
				},
			},
			additionalproperties: false,
		},
		tier_histogram: {
			type: "object",
			required: ["t1", "t2", "t3", "t4"],
			properties: { t1: { type: "integer", min: 0 }, t2: { type: "integer", min: 0 }, t3: { type: "integer", min: 0 }, t4: { type: "integer", min: 0 } },
			additionalproperties: false,
		},
		widest_wave: {
			type: "object",
			required: ["index", "count"],
			properties: { index: { type: "integer", min: 0 }, count: { type: "integer", min: 1 } },
			additionalproperties: false,
		},
		maxConcurrency: { type: "integer", min: 4 },
		parallelism_ratio: { type: "number", min: 0, max: 1 },
		queued_serialization: {
			type: "object",
			required: ["queued_tasks", "semantics"],
			properties: { queued_tasks: { type: "integer", min: 0 }, semantics: { type: "string", min: 1 } },
			additionalproperties: false,
		},
		hotspots: {
			type: "array",
			items: {
				type: "object",
				required: ["path", "resolution_owner"],
				properties: { path: { type: "string", min: 1 }, resolution_owner: { type: "string", min: 1 } },
				additionalproperties: false,
			},
		},
		barrier: {
			type: "object",
			required: ["wait_for_all_results", "semantics"],
			properties: { wait_for_all_results: { type: "boolean" }, semantics: { type: "string", min: 1 } },
			additionalproperties: false,
		},
		maxRuntimeMs: { type: "integer", min: 1 },
		softRequestBudget: { type: "integer", min: 1 },
	},
	additionalproperties: false,
};
const gateControlSchema: jsonschema = {
	type: "object",
	required: ["gate", "checkedArtifacts", "allowedDecisions", "invalidationBoundary"],
	properties: {
		gate: { type: "string", enum: [...gates] },
		checkedArtifacts: { type: "array", items: artifactSchema },
		allowedDecisions: { type: "array", items: { type: "string", enum: [...decisions] } },
		invalidationBoundary: { type: "array", items: { type: "string", enum: [...phases] } },
		dispatch_preview: dispatchPreviewSchema,
	},
	additionalproperties: false,
};
const waveSchema: jsonschema = {
	type: "object",
	required: ["index", "status", "task_ids"],
	properties: {
		index: { type: "integer", min: 0 },
		status: { type: "string", enum: [...waveStatuses] },
		task_ids: { type: "array", items: { type: "string" } },
		dispatched_at: { type: "string" },
		merge_commit: { type: "string" },
		integration_result: { type: "string" },
		review_result: { type: "string" },
		conflicts_resolved: { type: "array", items: { type: "string" } },
	},
	additionalproperties: false,
};
const blockerSchema: jsonschema = {
	type: "object",
	required: ["class", "summary"],
	properties: {
		class: { type: "string", enum: ["task-defect", "contract-defect", "environment", "external", "product-choice", "approval"] },
		summary: { type: "string" },
		recommended: { type: "string" },
	},
	additionalproperties: false,
};

export const factoryStepInputSchema: jsonschema = {
	type: "object",
	required: ["action", "projectRoot", "rootRunId", "effectKey", "expectedStateSha256", "expectedPhase", "contractFingerprint", "payload"],
	properties: {
		action: { type: "string", enum: [...actions] },
		projectRoot: { type: "string", pattern: "^/" },
		rootRunId: { type: "string", min: 1 },
		effectKey: { type: "string", pattern: "^[a-z0-9][a-z0-9._/-]{0,127}$" },
		expectedStateSha256: { type: ["string", "null"], pattern: "^[a-f0-9]{64}$" },
		expectedPhase: { type: "string", enum: [...phases] },
		contractFingerprint: sha256,
		payload: jsonvalueSchema,
	},
	additionalproperties: false,
};
export const factoryStepOutputSchema: jsonschema = {
	type: "object",
	required: ["action", "outcome", "phase", "status", "stateSha256", "artifacts"],
	properties: {
		action: { type: "string", enum: [...actions] },
		outcome: { type: "string", enum: [...outcomes] },
		phase: { type: "string", enum: [...phases] },
		status: { type: "string", enum: [...statuses] },
		stateSha256: sha256,
		artifacts: { type: "array", items: artifactSchema },
		inputRequest: inputRequestSchema,
		riskRequest: riskRequestSchema,
		gate_handoff: gateHandoffSchema,
		gate_control: gateControlSchema,
		wave: waveSchema,
		blocker: blockerSchema,
	},
	additionalproperties: false,
};

type factorystepinput = {
	action: (typeof actions)[number];
	projectRoot: string;
	rootRunId: string;
	effectKey: string;
	expectedStateSha256: string | null;
	expectedPhase: (typeof phases)[number];
	contractFingerprint: string;
	payload: jsonvalue;
};
type factorystepoutput = Record<string, jsonvalue> & {
	action: (typeof actions)[number];
	outcome: (typeof outcomes)[number];
	phase: (typeof phases)[number];
	status: (typeof statuses)[number];
	stateSha256: string;
	artifacts: jsonvalue[];
};

function jsonvalueof(value: unknown, path = "value", seen = new WeakSet<object>()): jsonvalue {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError(`${path}: expected finite number`);
		return value;
	}
	if (!value || typeof value !== "object") throw new TypeError(`${path}: expected json value`);
	if (seen.has(value)) throw new TypeError(`${path}: cyclic value`);
	seen.add(value);
	if (Array.isArray(value)) {
		const result: jsonvalue[] = [];
		for (let index = 0; index < value.length; index += 1) {
			if (!Object.prototype.hasOwnProperty.call(value, index)) throw new TypeError(`${path}[${index}]: sparse array index is missing`);
			result.push(jsonvalueof(value[index], `${path}[${index}]`, seen));
		}
		seen.delete(value);
		return result;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError(`${path}: expected plain object`);
	const result: Record<string, jsonvalue> = {};
	for (const key of Object.keys(value).sort()) result[key] = jsonvalueof((value as Record<string, unknown>)[key], `${path}.${key}`, seen);
	seen.delete(value);
	return result;
}

function stablejson(value: unknown): string {
	return JSON.stringify(jsonvalueof(value));
}

function objectrecord(value: unknown, path: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${path}: expected object`);
	return value as Record<string, unknown>;
}

function stringfield(value: Record<string, unknown>, field: string, path: string): string {
	const entry = value[field];
	if (typeof entry !== "string") throw new TypeError(`${path}.${field}: expected string`);
	return entry;
}

function validateschema(value: unknown, path = "schema"): void {
	const schema = objectrecord(value, path);
	const allowed = ["type", "enum", "min", "max", "pattern", "items", "properties", "required", "additionalproperties"];
	for (const key of Object.keys(schema)) if (!allowed.includes(key)) throw new TypeError(`${path}.${key}: unknown schema field`);
	if (schema.type === undefined && schema.enum === undefined) throw new TypeError(`${path}: expected type or enum`);
	const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
	if (schema.type !== undefined && (types.length === 0 || types.some((entry) => typeof entry !== "string" || !["null", "boolean", "number", "integer", "string", "array", "object"].includes(entry)) || types.some((entry, index) => types.indexOf(entry) !== index))) throw new TypeError(`${path}.type: unsupported type`);
	if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0 || !schema.enum.every((entry) => entry === null || typeof entry === "string" || typeof entry === "boolean" || (typeof entry === "number" && Number.isFinite(entry))))) throw new TypeError(`${path}.enum: expected primitive values`);
	for (const bound of ["min", "max"] as const) {
		const entry = schema[bound];
		if (entry !== undefined && (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0)) throw new TypeError(`${path}.${bound}: expected non-negative finite number`);
	}
	if (typeof schema.min === "number" && typeof schema.max === "number" && schema.min > schema.max) throw new TypeError(`${path}: min exceeds max`);
	if (schema.pattern !== undefined) {
		if (typeof schema.pattern !== "string") throw new TypeError(`${path}.pattern: expected string`);
		try { new RegExp(schema.pattern, "u"); } catch { throw new TypeError(`${path}.pattern: invalid regular expression`); }
	}
	if (types.includes("array") && schema.items !== undefined) validateschema(schema.items, `${path}.items`);
	if (types.includes("object")) {
		if (schema.additionalproperties !== undefined && typeof schema.additionalproperties !== "boolean") throw new TypeError(`${path}.additionalproperties: expected boolean`);
		if (schema.properties !== undefined) {
			if (!schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) throw new TypeError(`${path}.properties: expected object`);
			for (const [key, child] of Object.entries(schema.properties)) validateschema(child, `${path}.properties.${key}`);
		}
		if (schema.required !== undefined) {
			if (!Array.isArray(schema.required) || !schema.required.every((entry) => typeof entry === "string")) throw new TypeError(`${path}.required: expected string array`);
			for (const required of schema.required) if (!schema.properties || !Object.prototype.hasOwnProperty.call(schema.properties, required)) throw new TypeError(`${path}.required: missing property ${required}`);
		}
	}
}

function schemaissues(schema: jsonschema, value: unknown, path = "value"): string | null {
	if (schema.enum && !schema.enum.some((entry) => entry === value)) return `${path}: unexpected value`;
	if (Array.isArray(schema.type)) {
		for (const type of schema.type) if (!schemaissues({ ...schema, type }, value, path)) return null;
		return `${path}: expected ${schema.type.join(" or ")}`;
	}
	switch (schema.type) {
		case "null": return value === null ? null : `${path}: expected null`;
		case "boolean": return typeof value === "boolean" ? null : `${path}: expected boolean`;
		case "number":
		case "integer":
			if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) return `${path}: expected ${schema.type}`;
			if (schema.min !== undefined && value < schema.min) return `${path}: expected value at least ${schema.min}`;
			if (schema.max !== undefined && value > schema.max) return `${path}: expected value at most ${schema.max}`;
			return null;
		case "string":
			if (typeof value !== "string") return `${path}: expected string`;
			if (schema.min !== undefined && value.length < schema.min) return `${path}: expected at least ${schema.min} characters`;
			if (schema.max !== undefined && value.length > schema.max) return `${path}: expected at most ${schema.max} characters`;
			if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) return `${path}: expected pattern ${schema.pattern}`;
			return null;
		case "array":
			if (!Array.isArray(value)) return `${path}: expected array`;
			if (schema.min !== undefined && value.length < schema.min) return `${path}: expected at least ${schema.min} items`;
			if (schema.max !== undefined && value.length > schema.max) return `${path}: expected at most ${schema.max} items`;
			if (schema.items !== undefined) for (const [index, entry] of value.entries()) {
				const issue = schemaissues(schema.items, entry, `${path}[${index}]`);
				if (issue) return issue;
			}
			return null;
		case "object":
			if (!value || typeof value !== "object" || Array.isArray(value)) return `${path}: expected object`;
			for (const required of schema.required ?? []) if (!Object.prototype.hasOwnProperty.call(value, required)) return `${path}.${required}: required field`;
			for (const [key, entry] of Object.entries(value)) {
				const child = schema.properties?.[key];
				if (!child) {
					if (schema.additionalproperties === false) return `${path}.${key}: unknown field`;
					continue;
				}
				const issue = schemaissues(child, entry, `${path}.${key}`);
				if (issue) return issue;
			}
			return null;
		default: return null;
	}
}

function assertvalid(schema: jsonschema, value: unknown, path: string): void {
	const issue = schemaissues(schema, value, path);
	if (issue) throw new TypeError(issue);
}

function sha256value(value: unknown, path: string): string {
	const entry = value;
	if (typeof entry !== "string" || !/^[a-f0-9]{64}$/.test(entry)) throw new TypeError(`${path}: expected sha256`);
	return entry;
}

function childidentity(rootRunId: string, effectKey: string, input: factorystepinput): string {
	const digest = createHash("sha256").update(`${rootRunId}\n${effectKey}\nfactory.step\n1.0.0\n${stablejson(input)}`).digest("hex");
	return `child-${digest.slice(0, 32)}`;
}
function assertnativeparent(context: processcontext, input: factorystepinput): void {
	const parent = context.parent;
	if (parent === null) throw new Error("factory.step requires a native parent subprocess");
	if (
		parent.runid !== input.rootRunId ||
		parent.effectkey !== input.effectKey ||
		parent.processid !== "factory.new-project" ||
		parent.processversion !== "1.0.0" ||
		parent.blueprintname !== "factory-workflow" ||
		parent.blueprintversion !== "1.0.0"
	) {
		throw new Error("factory.step native parent metadata mismatch");
	}
}

function assertartifact(value: unknown, path: string): jsonvalue {
	const artifact = objectrecord(value, path);
	const allowed = ["role", "path", "sha256"];
	for (const key of Object.keys(artifact)) if (!allowed.includes(key)) throw new TypeError(`${path}.${key}: unknown field`);
	const role = stringfield(artifact, "role", path);
	if (!(["primary", "human", "agent"] as const).includes(role as never)) throw new TypeError(`${path}.role: unsupported role`);
	stringfield(artifact, "path", path);
	sha256value(artifact.sha256, `${path}.sha256`);
	return jsonvalueof(artifact, path);
}
const finishArtifactPaths = [
	".factory/evidence/finish/release.json",
	".factory/evidence/finish/smoke.json",
	".factory/evidence/finish/primary-journey.json",
	".factory/evidence/finish/critical-failure.json",
	".factory/evidence/finish/traceability.json",
] as const;

function assertfinishartifacts(artifacts: jsonvalue[], path: string): void {
	if (artifacts.length !== finishArtifactPaths.length) throw new TypeError(`${path}: expected exactly five finish artifacts`);
	for (const [index, expectedPath] of finishArtifactPaths.entries()) {
		const artifact = objectrecord(artifacts[index], `${path}[${index}]`);
		if (artifact.role !== "agent" || artifact.path !== expectedPath) throw new TypeError(`${path}[${index}]: unexpected finish artifact envelope`);
	}
}


function assertstepoutput(value: unknown, input: factorystepinput): factorystepoutput {
	const output = objectrecord(value, "factory.step.output");
	const allowed = ["action", "outcome", "phase", "status", "stateSha256", "artifacts", "inputRequest", "riskRequest", "gate_handoff", "gate_control", "wave", "blocker"];
	for (const key of Object.keys(output)) if (!allowed.includes(key)) throw new TypeError(`factory.step.output.${key}: unknown field`);
	if (stringfield(output, "action", "factory.step.output") !== input.action) throw new Error(`factory.step action mismatch for ${input.action}`);
	const outcome = stringfield(output, "outcome", "factory.step.output") as factorystepoutput["outcome"];
	if (!outcomes.includes(outcome)) throw new TypeError("factory.step.output.outcome: unsupported outcome");
	const phase = stringfield(output, "phase", "factory.step.output") as factorystepoutput["phase"];
	if (!phases.includes(phase) || phase !== input.expectedPhase) throw new Error(`factory.step phase mismatch for ${input.expectedPhase}`);
	const status = stringfield(output, "status", "factory.step.output") as factorystepoutput["status"];
	if (!statuses.includes(status)) throw new TypeError("factory.step.output.status: unsupported status");
	sha256value(output.stateSha256, "factory.step.output.stateSha256");
	if (!Array.isArray(output.artifacts)) throw new TypeError("factory.step.output.artifacts: expected array");
	const artifacts = output.artifacts.map((entry, index) => assertartifact(entry, `factory.step.output.artifacts[${index}]`));
	if (input.action === "finish" && outcome === "complete") assertfinishartifacts(artifacts, "factory.step.output.artifacts");
	if (outcome === "needs-input") {
		const request = objectrecord(output.inputRequest, "factory.step.output.inputRequest");
		const id = stringfield(request, "id", "factory.step.output.inputRequest");
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new TypeError("factory.step input request id is invalid");
		if (!Number.isInteger(request.attempt) || (request.attempt as number) < 0) throw new TypeError("factory.step input request attempt is invalid");
		stringfield(request, "question", "factory.step.output.inputRequest");
		validateschema(request.responseSchema, "factory.step.output.inputRequest.responseSchema");
		if (request.required !== true) throw new TypeError("factory.step input request must be required");
	}
	if (outcome === "needs-risk-approval") {
		const request = objectrecord(output.riskRequest, "factory.step.output.riskRequest");
		const id = stringfield(request, "id", "factory.step.output.riskRequest");
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new TypeError("factory.step risk request id is invalid");
		if (!["public-research", "repo-create", "push", "publish", "visibility-change", "credential-use", "worktree-cleanup", "restart-move"].includes(stringfield(request, "actionKind", "factory.step.output.riskRequest"))) throw new TypeError("factory.step risk action is invalid");
		stringfield(request, "target", "factory.step.output.riskRequest");
		if (!Object.prototype.hasOwnProperty.call(request, "parameters")) throw new TypeError("factory.step risk request parameters are missing");
		jsonvalueof(request.parameters, "factory.step.output.riskRequest.parameters");
		stringfield(request, "reason", "factory.step.output.riskRequest");
	}
	if (output.gate_handoff !== undefined) assertvalid(gateHandoffSchema, output.gate_handoff, "factory.step.output.gate_handoff");
	if (output.gate_control !== undefined) assertvalid(gateControlSchema, output.gate_control, "factory.step.output.gate_control");
	if (output.wave !== undefined) assertvalid(waveSchema, output.wave, "factory.step.output.wave");
	if (outcome === "blocked") {
		const blocker = objectrecord(output.blocker, "factory.step.output.blocker");
		assertvalid(blockerSchema, blocker, "factory.step.output.blocker");
	}
	return { ...jsonvalueof(output) as Record<string, jsonvalue>, action: input.action, outcome, phase, status, stateSha256: output.stateSha256 as string, artifacts } as factorystepoutput;
}

async function runstep(context: processcontext, input: factorystepinput): Promise<factorystepoutput> {
	if (!input.rootRunId) throw new TypeError("factory.step.rootRunId: required");
	if (!/^[a-z0-9][a-z0-9._/-]{0,127}$/.test(input.effectKey) || input.effectKey.includes("..")) throw new TypeError("factory.step.effectKey: invalid key");
	if (input.expectedStateSha256 !== null && !/^[a-f0-9]{64}$/.test(input.expectedStateSha256)) throw new TypeError("factory.step.expectedStateSha256: expected null or sha256");
	if (!/^[a-f0-9]{64}$/.test(input.contractFingerprint)) throw new TypeError("factory.step.contractFingerprint: expected sha256");
	assertnativeparent(context, input);
	const childRunId = childidentity(input.rootRunId, input.effectKey, input);
	if (context.runid !== childRunId) throw new Error("factory.step requires an owning subprocess");
	const payloadrecord = input.payload && typeof input.payload === "object" && !Array.isArray(input.payload) ? input.payload as Record<string, jsonvalue> : null;
	const factorySkillsRoot = payloadrecord?.factorySkillsRoot ?? null;
	const result = await context.task(input.effectKey, {
		projectRoot: input.projectRoot,
		factorySkillsRoot,
		rootRunId: input.rootRunId,
		parentEffectKey: input.effectKey,
		childRunId,
		effectKey: input.effectKey,
		expectedStateSha256: input.expectedStateSha256,
		stateHash: input.expectedStateSha256,
		expectedPhase: input.expectedPhase,
		contractFingerprint: input.contractFingerprint,
		fingerprint: input.contractFingerprint,
		action: input.action,
		payload: input.payload,
		stepInput: input as unknown as jsonvalue,
	});
	const output = assertstepoutput(result, input);
	const restartMoved = input.action === "restart-prepare" && output.outcome === "complete" && payloadrecord?.riskApproval !== undefined;
	const verification = objectrecord(await context.hook("verify", "factory.guard", {
		operation: "verify",
		processid: "factory.step",
		processversion: "1.0.0",
		blueprintname: "factory-workflow",
		blueprintversion: "1.0.0",
		projectRoot: input.projectRoot,
		factorySkillsRoot,
		rootRunId: input.rootRunId,
		effectKey: input.effectKey,
		expectedStateSha256: restartMoved ? null : output.stateSha256,
		expectedPhase: input.expectedPhase,
		contractFingerprint: input.contractFingerprint,
		action: input.action,
		payload: input.payload,
		stepInput: input as unknown as jsonvalue,
		stepOutput: output as unknown as jsonvalue,
	}), "factory.guard.output");
	if (verification.contractFingerprint !== input.contractFingerprint) throw new Error("factory.guard contract fingerprint differs from factory.step input");
	if (!Array.isArray(verification.drift) || verification.drift.length !== 0) throw new Error("factory.guard reported current artifact drift after factory.step");
	if (restartMoved && verification.stateSha256 !== null) {
		return {
			...output,
			outcome: "blocked",
			status: "blocked",
			blocker: { class: "approval", summary: "restart archive did not remove the prior factory state" },
		} as factorystepoutput;
	}
	if (!restartMoved && verification.stateSha256 !== output.stateSha256) throw new Error("factory.guard state hash differs from factory.step result");
	if (input.action === "verify" && payloadrecord?.affectedPhase !== undefined && output.outcome === "complete" && !restartMoved && verification.stateSha256 === input.expectedStateSha256) throw new Error("factory.step invalidation did not change factory state");
	return output;
}

const factorystep = {
	id: "factory.step",
	version: "1.0.0",
	maxturns: 64,
	input: factoryStepInputSchema,
	output: factoryStepOutputSchema,
	async run(context: processcontext, input: factorystepinput): Promise<factorystepoutput> {
		return jsonvalueof(await runstep(context, input), "factory.step.output") as factorystepoutput;
	},
};

export default factorystep;
