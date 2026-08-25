import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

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
type processcontext = {
	readonly runid: string;
	readonly profile: jsonvalue;
	task(key: string, input: jsonvalue, label?: string): Promise<jsonvalue>;
	subprocess(key: string, processid: string, input: jsonvalue): Promise<jsonvalue>;
	breakpoint(key: string, input: jsonvalue): Promise<jsonvalue>;
	hook(key: string, hookid: string, input: jsonvalue): Promise<jsonvalue>;
	halt(reason: string, payload?: jsonvalue): never;
};

type rootinput = {
	projectRoot: string;
	entry: { kind: "rough-idea" | "spec" | "final-requirements" | "resume" | "restart"; value?: string };
	factorySkillsRoot?: string;
};
type phase = (typeof phases)[number];
type gate = (typeof gates)[number];
type action = (typeof actions)[number];
type stepinput = {
	action: action;
	projectRoot: string;
	rootRunId: string;
	effectKey: string;
	expectedStateSha256: string | null;
	expectedPhase: phase;
	contractFingerprint: string;
	payload: jsonvalue;
};
type stepoutput = Record<string, jsonvalue> & {
	action: action;
	outcome: "complete" | "needs-input" | "needs-risk-approval" | "blocked";
	phase: phase;
	status: "active" | "awaiting-approval" | "blocked" | "cancelled" | "complete";
	stateSha256: string;
	artifacts: jsonvalue[];
};
type snapshot = {
	contractFingerprint: string;
	stateSha256: string | null;
	state: Record<string, jsonvalue> | null;
	artifacts: jsonvalue[];
	drift: jsonvalue[];
	earliestAffectedPhase: phase | null;
};
type checkpointresult = {
	output: stepoutput;
	stateSha256: string | null;
	fingerprint: string;
	nextAttempt: number;
};
type restartmanifestentry = { path: string; kind: "directory" | "file"; sha256: string };
type preparedrestart = { source: string; destination: string; target: string; sourceState: string; expectedStateSha256: string; treeManifest: restartmanifestentry[] };




const sha256: jsonschema = { type: "string", pattern: "^[a-f0-9]{64}$" };
const jsonvalueSchema: jsonschema = { type: ["null", "boolean", "number", "string", "array", "object"], additionalproperties: true };
const phases = ["discovery", "recon", "thesis", "requirements", "architecture", "taskgraph", "execution", "finish"] as const;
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
const gates = ["thesis", "requirements", "architecture", "wave-0"] as const;
const decisions = ["approved", "rejected", "revised", "stopped", "pivoted"] as const;
const actions = ["bootstrap", "discovery", "recon", "requirements", "architecture", "taskgraph", "gate-present", "gate-record", "repository", "wave", "finish", "restart-prepare", "verify"] as const;
const waveStatuses = ["pending", "dispatched", "accepted", "integrated", "failed"] as const;
const riskActionKinds = ["public-research", "repo-create", "push", "publish", "visibility-change", "credential-use", "worktree-cleanup", "restart-move"] as const;
const gateBoundaries: Record<gate, readonly phase[]> = {
	thesis: ["recon"],
	requirements: ["requirements"],
	architecture: ["architecture"],
	"wave-0": ["taskgraph"],
};

export const factoryRootInputSchema: jsonschema = {
	type: "object",
	required: ["projectRoot", "entry"],
	properties: {
		projectRoot: { type: "string", pattern: "^/" },
		entry: {
			type: "object",
			required: ["kind"],
			properties: {
				kind: { type: "string", enum: ["rough-idea", "spec", "final-requirements", "resume", "restart"] },
				value: { type: "string" },
			},
			additionalproperties: false,
		},
		factorySkillsRoot: { type: "string", pattern: "^/" },
	},
	additionalproperties: false,
};
export const factoryRootOutputSchema: jsonschema = {
	type: "object",
	required: ["status", "projectRoot", "factoryStateSha256", "summary"],
	properties: {
		status: { type: "string", enum: ["complete"] },
		projectRoot: { type: "string", pattern: "^/" },
		factoryStateSha256: sha256,
		completedGate: { type: "string", enum: [...gates] },
		completedWave: { type: "integer", min: 0 },
		summary: { type: "string" },
	},
	additionalproperties: false,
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
			if (!Object.hasOwn(value, index)) throw new TypeError(`${path}[${index}]: sparse array index is missing`);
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

function sha256value(value: unknown, path: string): string {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError(`${path}: expected sha256`);
	return value;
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
			for (const required of schema.required) if (!schema.properties || !Object.hasOwn(schema.properties, required)) throw new TypeError(`${path}.required: missing property ${required}`);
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
			for (const required of schema.required ?? []) if (!Object.hasOwn(value, required)) return `${path}.${required}: required field`;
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

function readsnapshot(value: unknown): snapshot {
	const output = objectrecord(value, "factory.guard.output");
	const fingerprint = sha256value(output.contractFingerprint, "factory.guard.output.contractFingerprint");
	const stateHash = output.stateSha256;
	if (stateHash !== null) sha256value(stateHash, "factory.guard.output.stateSha256");
	const state = stateHash === null ? null : objectrecord(output.state, "factory.guard.output.state");
	if (!Array.isArray(output.artifacts)) throw new TypeError("factory.guard.output.artifacts: expected array");
	const drift = output.drift === undefined ? [] : Array.isArray(output.drift) ? output.drift.map((entry, index) => jsonvalueof(entry, `factory.guard.output.drift[${index}]`)) : (() => { throw new TypeError("factory.guard.output.drift: expected array"); })();
	const earliest = output.earliestAffectedPhase;
	if (earliest !== null && earliest !== undefined && (typeof earliest !== "string" || !phases.includes(earliest as phase))) throw new TypeError("factory.guard.output.earliestAffectedPhase: unsupported phase");
	return { contractFingerprint: fingerprint, stateSha256: stateHash as string | null, state: state as Record<string, jsonvalue> | null, artifacts: output.artifacts.map((entry, index) => jsonvalueof(entry, `factory.guard.output.artifacts[${index}]`)), drift, earliestAffectedPhase: (earliest ?? null) as phase | null };
}

function readstep(value: unknown, expectedAction: action, expectedPhase: phase): stepoutput {
	const output = objectrecord(value, "factory.step.output");
	const allowed = ["action", "outcome", "phase", "status", "stateSha256", "artifacts", "inputRequest", "riskRequest", "gate_handoff", "gate_control", "wave", "blocker"];
	for (const key of Object.keys(output)) if (!allowed.includes(key)) throw new TypeError(`factory.step.output.${key}: unknown field`);
	if (stringfield(output, "action", "factory.step.output") !== expectedAction) throw new Error(`factory.step action mismatch for ${expectedAction}`);
	const outcome = stringfield(output, "outcome", "factory.step.output") as stepoutput["outcome"];
	if (!(["complete", "needs-input", "needs-risk-approval", "blocked"] as const).includes(outcome as never)) throw new TypeError("factory.step.output.outcome: unsupported outcome");
	if (stringfield(output, "phase", "factory.step.output") !== expectedPhase) throw new Error(`factory.step phase mismatch for ${expectedPhase}`);
	if (!("active" === output.status || "awaiting-approval" === output.status || "blocked" === output.status || "cancelled" === output.status || "complete" === output.status)) throw new TypeError("factory.step.output.status: unsupported status");
	sha256value(output.stateSha256, "factory.step.output.stateSha256");
	if (!Array.isArray(output.artifacts)) throw new TypeError("factory.step.output.artifacts: expected array");
	for (const [index, artifact] of output.artifacts.entries()) {
		const entry = objectrecord(artifact, `factory.step.output.artifacts[${index}]`);
		for (const key of Object.keys(entry)) if (!["role", "path", "sha256"].includes(key)) throw new TypeError(`factory.step.output.artifacts[${index}].${key}: unknown field`);
		const role = stringfield(entry, "role", `factory.step.output.artifacts[${index}]`);
		if (!(role === "primary" || role === "human" || role === "agent")) throw new TypeError("factory.step.output.artifacts[].role: unsupported role");
		stringfield(entry, "path", `factory.step.output.artifacts[${index}]`);
		sha256value(entry.sha256, `factory.step.output.artifacts[${index}].sha256`);
	}
	if (outcome === "needs-input") {
		const request = objectrecord(output.inputRequest, "factory.step.output.inputRequest");
		const id = stringfield(request, "id", "factory.step.output.inputRequest");
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || !Number.isInteger(request.attempt) || (request.attempt as number) < 0) throw new TypeError("factory.step input request is invalid");
		stringfield(request, "question", "factory.step.output.inputRequest");
		validateschema(request.responseSchema, "factory.step.output.inputRequest.responseSchema");
		if (request.required !== true) throw new TypeError("factory.step input request must be required");
	}
	if (outcome === "needs-risk-approval") {
		const request = objectrecord(output.riskRequest, "factory.step.output.riskRequest");
		const id = stringfield(request, "id", "factory.step.output.riskRequest");
		if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new TypeError("factory.step risk request id is invalid");
		const actionKind = stringfield(request, "actionKind", "factory.step.output.riskRequest");
		if (!riskActionKinds.includes(actionKind as (typeof riskActionKinds)[number])) throw new TypeError("factory.step risk action is invalid");
		stringfield(request, "target", "factory.step.output.riskRequest");
		if (!Object.hasOwn(request, "parameters")) throw new TypeError("factory.step risk request parameters are missing");
		jsonvalueof(request.parameters, "factory.step.output.riskRequest.parameters");
		stringfield(request, "reason", "factory.step.output.riskRequest");
	}
	if (output.gate_handoff !== undefined) assertvalid({ type: "object", required: ["gate", "presentation", "warnings"], properties: { gate: { type: "string", enum: [...gates] }, presentation: { type: "array", items: { type: "string" } }, warnings: { type: "array", items: { type: "string" } } }, additionalproperties: false }, output.gate_handoff, "factory.step.output.gate_handoff");
	if (output.gate_control !== undefined) objectrecord(output.gate_control, "factory.step.output.gate_control");
	if (output.wave !== undefined) objectrecord(output.wave, "factory.step.output.wave");
	if (outcome === "blocked") {
		const blocker = objectrecord(output.blocker, "factory.step.output.blocker");
		if (!(["task-defect", "contract-defect", "environment", "external", "product-choice", "approval"] as const).includes(blocker.class as never)) throw new TypeError("factory.step.output.blocker.class: unsupported class");
		stringfield(blocker, "summary", "factory.step.output.blocker");
	}
	return output as stepoutput;
}

function phaseforaction(value: action): phase {
	switch (value) {
		case "bootstrap":
		case "discovery": return "discovery";
		case "recon": return "recon";
		case "requirements":
		case "gate-present":
		case "gate-record": return "requirements";
		case "architecture": return "architecture";
		case "taskgraph": return "taskgraph";
		case "repository":
		case "wave": return "execution";
		case "finish":
		case "verify":
		case "restart-prepare": return "finish";
	}
}

function gatephase(value: gate): phase {
	switch (value) {
		case "thesis": return "thesis";
		case "requirements": return "requirements";
		case "architecture": return "architecture";
		case "wave-0": return "taskgraph";
	}
}

function responseLabel(value: jsonvalue): string | null {
	if (typeof value === "string") return value;
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, jsonvalue>;
	const candidate = record.decision ?? record.response ?? record.answer;
	return typeof candidate === "string" ? candidate : null;
}

function mappedDecision(value: jsonvalue): (typeof decisions)[number] | null {
	switch (responseLabel(value)) {
		case "continue":
		case "approve": return "approved";
		case "reject": return "rejected";
		case "revise": return "revised";
		case "stop": return "stopped";
		case "pivot": return "pivoted";
		default: return null;
	}
}

function stateArtifact(root: string, artifacts: Record<string, unknown>, name: string, role: string): { role: string; path: string; sha256: string } {
	const artifact = objectrecord(artifacts[name], `factory state.artifacts.${name}`);
	return { role, path: stringfield(artifact, "path", `factory state.artifacts.${name}`), sha256: sha256value(artifact.sha256, `factory state.artifacts.${name}.sha256`) };
}

function gateArtifacts(root: string, expected: gate): Array<{ role: string; path: string; sha256: string }> {
	const statePath = finishFile(root, ".factory/state.json");
	let parsed: unknown;
	try { parsed = JSON.parse(readFileSync(statePath, "utf8")); } catch { throw new TypeError("factory gate state is not valid json"); }
	const state = objectrecord(parsed, "factory state");
	const artifacts = objectrecord(state.artifacts, "factory state.artifacts");
	if (expected === "thesis") return [stateArtifact(root, artifacts, "brief", "primary"), stateArtifact(root, artifacts, "recon", "primary")];
	if (expected === "requirements") {
		const dual = objectrecord(artifacts.requirements, "factory state.artifacts.requirements");
		return [
			stateArtifact(root, dual, "html", "human"),
			stateArtifact(root, dual, "md", "agent"),
		];
	}
	if (expected === "architecture") {
		const dual = objectrecord(artifacts.architecture, "factory state.artifacts.architecture");
		return [
			stateArtifact(root, dual, "html", "human"),
			stateArtifact(root, dual, "md", "agent"),
		];
	}
	return [stateArtifact(root, artifacts, "tasks", "primary")];
}

function assertWaveZeroCoverage(tasks: Record<string, unknown>, presentation?: readonly unknown[]): void {
	const waves = tasks.waves;
	if (!Array.isArray(waves)) throw new TypeError("factory tasks waves is missing");
	const waveZero = waves.find((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).index === 0);
	const wave = objectrecord(waveZero, "factory tasks waves[0]");
	if (typeof wave.contract !== "string" || wave.contract.trim().length === 0) throw new TypeError("factory tasks waves[0].contract is missing");
	const lines = wave.contract.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
	const tasksList = Array.isArray(tasks.tasks) ? tasks.tasks : [];
	const contracts = tasksList.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).wave === 0 && (entry as Record<string, unknown>).kind === "contract");
	if (contracts.length === 0) throw new TypeError("factory step gate wave-0 has no contract task");
	const interfaces = contracts.map((entry, index) => {
		const task = objectrecord(entry, `factory tasks contract[${index}]`);
		if (typeof task.interface !== "string" || task.interface.trim().length === 0) throw new TypeError("factory step gate wave-0 contract interface is missing");
		const target = objectrecord(task.target, "factory task target");
		if (!Array.isArray(target.files) || target.files.length === 0 || !target.files.every((path) => typeof path === "string" && path.length > 0)) throw new TypeError("factory step gate wave-0 contract target is missing");
		return task.interface;
	});
	for (const line of lines) {
		if (!interfaces.some((value) => value.includes(line))) throw new TypeError(`factory step gate wave-0 contract line is not covered: ${line}`);
		if (presentation && !presentation.some((value) => typeof value === "string" && value.includes(line))) throw new TypeError(`factory step gate wave-0 contract line is absent from presentation: ${line}`);
	}
}

function assertTaskWriteAllowlist(tasks: Record<string, unknown>): void {
	const hotspots = new Map<string, Set<string>>();
	if (!Array.isArray(tasks.hotspots)) throw new TypeError("factory tasks hotspots is missing");
	for (const [index, entry] of tasks.hotspots.entries()) {
		const hotspot = objectrecord(entry, `factory tasks hotspots[${index}]`);
		const path = typeof hotspot.path === "string" ? hotspot.path : null;
		const writers = Array.isArray(hotspot.writers) ? hotspot.writers : null;
		const owner = typeof hotspot.resolution_owner === "string" && hotspot.resolution_owner.length > 0 ? hotspot.resolution_owner : null;
		if (!path || !writers || !owner || !writers.every((writer) => typeof writer === "string" && writer.length > 0)) throw new TypeError(`factory tasks hotspots[${index}] is invalid`);
		const allowed = new Set<string>(writers as string[]);
		allowed.add(owner);
		hotspots.set(path, allowed);
	}
	if (!Array.isArray(tasks.protected_files) || !tasks.protected_files.every((path) => typeof path === "string" && path.length > 0)) throw new TypeError("factory tasks protected_files is missing or invalid");
	const protectedFiles = new Set<string>(tasks.protected_files as string[]);
	if (!Array.isArray(tasks.global_non_goals)) throw new TypeError("factory tasks global_non_goals is missing");
	const seenPaths = new Map<string, string>();
	const taskList = tasks.tasks;
	if (!Array.isArray(taskList)) throw new TypeError("factory tasks tasks is missing");
	for (const [index, entry] of taskList.entries()) {
		const task = objectrecord(entry, `factory tasks tasks[${index}]`);
		const taskId = typeof task.id === "string" && task.id.length > 0 ? task.id : `tasks[${index}]`;
		const roles = objectrecord(task.roles, `factory task ${taskId} roles`);
		const implementer = typeof roles.implementer === "string" ? roles.implementer : "";
		const reviewer = roles.reviewer;
		if (!implementer || reviewer !== "factory-gatekeeper" || implementer === reviewer) throw new TypeError(`factory task ${taskId} roles are invalid: implementer must be nonempty, reviewer must equal factory-gatekeeper, and they must differ`);
		const target = objectrecord(task.target, `factory task ${taskId} target`);
		if (!Array.isArray(target.files) || target.files.length === 0 || !target.files.every((path) => typeof path === "string" && path.length > 0)) throw new TypeError(`factory task ${taskId} target.files is missing or invalid`);
		for (const pathValue of target.files as string[]) {
			if (isAbsolute(pathValue) || pathValue.includes("..") || pathValue.startsWith("-") || /[\u0000-\u001f*?[\]]/u.test(pathValue)) throw new TypeError(`factory task ${taskId} target.files path is not an exact repository-relative path: ${pathValue}`);
			if (protectedFiles.has(pathValue)) throw new TypeError(`factory task ${taskId} target.files allowlists a protected file: ${pathValue}`);
			const hotspotWriters = hotspots.get(pathValue);
			if (hotspotWriters && !hotspotWriters.has(taskId)) throw new TypeError(`factory task ${taskId} target.files lists hotspot ${pathValue} without declaring ${taskId} as a writer or resolution owner`);
			const firstOwner = seenPaths.get(pathValue);
			if (firstOwner !== undefined && !hotspotWriters) throw new TypeError(`factory tasks path ${pathValue} is listed by tasks ${firstOwner} and ${taskId}: a shared write must be one declared hotspot`);
			seenPaths.set(pathValue, taskId);
		}
	}
}



function assertGateArtifacts(root: string, expected: gate, control: Record<string, jsonvalue>, presentation?: readonly unknown[]): void {
	const checked = control.checkedArtifacts;
	if (!Array.isArray(checked)) throw new TypeError(`factory.step gate ${expected} checkedArtifacts is invalid`);
	const required = gateArtifacts(root, expected);
	if (checked.length !== required.length) throw new TypeError(`factory.step gate ${expected} checkedArtifacts are incomplete`);
	for (const [index, expectedArtifact] of required.entries()) {
		const artifact = objectrecord(checked[index], `factory.step gate ${expected}.checkedArtifacts[${index}]`);
		if (Object.keys(artifact).some((key) => key !== "role" && key !== "path" && key !== "sha256")) throw new TypeError(`factory.step gate ${expected} checkedArtifacts contain an undeclared field`);
		if (artifact.role !== expectedArtifact.role || artifact.path !== expectedArtifact.path || artifact.sha256 !== expectedArtifact.sha256) throw new TypeError(`factory.step gate ${expected} checkedArtifacts differ from factory state`);
		const path = finishFile(root, expectedArtifact.path);
		const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
		if (actual !== expectedArtifact.sha256) throw new TypeError(`factory.step gate ${expected} artifact hash differs from disk`);
	}
	if (expected === "wave-0") {
		const taskPath = required[0]?.path;
		if (!taskPath) throw new TypeError("factory.step gate wave-0 tasks artifact is missing");
		let parsed: unknown;
		try { parsed = JSON.parse(readFileSync(finishFile(root, taskPath), "utf8")); } catch { throw new TypeError("factory.step gate wave-0 tasks artifact is not valid json"); }
		const tasks = objectrecord(parsed, "factory tasks");
		if (!Array.isArray(tasks.tasks)) throw new TypeError("factory.step gate wave-0 tasks.tasks is missing");
		assertTaskWriteAllowlist(tasks);
		if (!Object.hasOwn(tasks, "dispatch_preview") || stablejson(tasks.dispatch_preview) !== stablejson(control.dispatch_preview)) throw new TypeError("factory.step gate wave-0 dispatch preview differs from tasks.json");
		assertWaveZeroCoverage(tasks, presentation);
	}
}

function gatefromoutput(output: stepoutput, expected: gate, root: string): { handoff: Record<string, jsonvalue>; control: Record<string, jsonvalue> } {
	const handoff = objectrecord(output.gate_handoff, "factory.step.output.gate_handoff");
	if (Object.keys(handoff).some((key) => !["gate", "presentation", "warnings"].includes(key))) throw new TypeError(`factory.step gate ${expected} handoff contains an undeclared field`);
	if (handoff.gate !== expected || !Array.isArray(handoff.presentation) || !handoff.presentation.every((line) => typeof line === "string") || !Array.isArray(handoff.warnings) || !handoff.warnings.every((line) => typeof line === "string")) throw new TypeError(`factory.step gate ${expected} handoff is invalid`);
	if (expected === "wave-0" && !handoff.presentation.some((line) => typeof line === "string" && /frozen[- ]contracts?.*coverage|coverage.*frozen[- ]contracts?/iu.test(line))) throw new TypeError("factory.step gate wave-0 presentation is missing frozen contract coverage");
	const control = objectrecord(output.gate_control, "factory.step.output.gate_control");
	if (Object.keys(control).some((key) => !["gate", "checkedArtifacts", "allowedDecisions", "invalidationBoundary", "dispatch_preview"].includes(key))) throw new TypeError(`factory.step gate ${expected} control contains an undeclared field`);
	if (control.gate !== expected || !Array.isArray(control.checkedArtifacts) || !Array.isArray(control.allowedDecisions) || !Array.isArray(control.invalidationBoundary)) throw new TypeError(`factory.step gate ${expected} control is invalid`);
	if (stablejson(control.allowedDecisions) !== stablejson([...decisions])) throw new TypeError(`factory.step gate ${expected} allowed decisions are not frozen`);
	if (stablejson(control.invalidationBoundary) !== stablejson(gateBoundaries[expected])) throw new TypeError(`factory.step gate ${expected} invalidation boundary is not frozen`);
	assertGateArtifacts(root, expected, control, handoff.presentation as readonly unknown[]);
	return { handoff: handoff as Record<string, jsonvalue>, control: control as Record<string, jsonvalue> };
}

function payloadwith(payload: jsonvalue, field: string, value: jsonvalue): jsonvalue {
	if (payload && typeof payload === "object" && !Array.isArray(payload)) return { ...(payload as Record<string, jsonvalue>), [field]: value };
	return { inputPayload: payload, [field]: value };
}

function payloadwithroot(payload: jsonvalue, root: rootinput): jsonvalue {
	if (!root.factorySkillsRoot) return payload;
	return payloadwith(payload, "factorySkillsRoot", root.factorySkillsRoot);
}
function errorCode(value: unknown): string | null {
	if (!value || typeof value !== "object" || Array.isArray(value) || !("code" in value)) return null;
	const code = value.code;
	return typeof code === "string" ? code : null;
}

function restartPath(root: string, candidate: unknown, label: string, requireExisting: boolean): string {
	if (typeof candidate !== "string" || candidate.length === 0) throw new TypeError(`${label}: expected path`);
	const absolute = resolve(root, candidate);
	if (!inside(root, absolute)) throw new TypeError(`${label} escapes projectRoot`);
	const rootResolved = resolve(root);
	let cursor = rootResolved;
	const parts = relative(rootResolved, absolute).split(sep).filter(Boolean);
	for (const [index, part] of parts.entries()) {
		cursor = join(cursor, part);
		let stats;
		try {
			stats = lstatSync(cursor);
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				if (requireExisting) throw new TypeError(`${label} is missing`);
				return absolute;
			}
			throw new TypeError(`${label} cannot be inspected`);
		}
		if (stats.isSymbolicLink()) throw new TypeError(`${label} contains a symlink`);
		if (index < parts.length - 1 && !stats.isDirectory()) throw new TypeError(`${label} has a non-directory component`);
	}
	if (requireExisting && parts.length > 0) {
		try { lstatSync(absolute); } catch { throw new TypeError(`${label} is missing`); }
	}
	return absolute;
}

function restartPathExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

function restartTreeManifest(directory: string, label: string): restartmanifestentry[] {
	let rootStats;
	try { rootStats = lstatSync(directory); } catch { throw new TypeError(`${label} is missing`); }
	if (rootStats.isSymbolicLink()) throw new TypeError(`${label} contains a symlink`);
	if (!rootStats.isDirectory()) throw new TypeError(`${label} must be a directory`);
	const visit = (current: string, relativePath: string): restartmanifestentry[] => {
		const children: restartmanifestentry[] = [];
		const names = readdirSync(current).sort();
		for (const name of names) {
			const child = join(current, name);
			const childRelative = relativePath === "." ? name : `${relativePath}/${name}`;
			const stats = lstatSync(child);
			if (stats.isSymbolicLink()) throw new TypeError(`${label} contains a symlink: ${childRelative}`);
			if (stats.isDirectory()) {
				children.push(...visit(child, childRelative));
			} else if (stats.isFile()) {
				children.push({ path: childRelative, kind: "file", sha256: createHash("sha256").update(readFileSync(child)).digest("hex") });
			} else {
				throw new TypeError(`${label} contains a non-regular entry: ${childRelative}`);
			}
		}
		const childHash = createHash("sha256").update(stablejson(children)).digest("hex");
		return [{ path: relativePath, kind: "directory", sha256: childHash }, ...children];
	};
	return visit(directory, ".").sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0);
}

function restartRequest(root: string, risk: Record<string, unknown>, expectedStateSha256: string | null): preparedrestart {
	if (expectedStateSha256 === null) throw new TypeError("restart preparation requires existing factory state");
	sha256value(expectedStateSha256, "restart expected state hash");
	if (risk.actionKind !== "restart-move") throw new TypeError("restart risk action must be restart-move");
	const target = restartPath(root, risk.target, "restart risk target", false);
	const parameters = objectrecord(risk.parameters, "restart risk parameters");
	const source = restartPath(root, stringfield(parameters, "source", "restart risk parameters"), "restart risk source", false);
	const destination = restartPath(root, stringfield(parameters, "destination", "restart risk parameters"), "restart risk destination", false);
	const archiveRoot = resolve(root, ".factory-archive");
	if (resolve(source) !== resolve(root, ".factory")) throw new TypeError("restart risk source must be .factory");
	if (resolve(destination) !== resolve(target) || !inside(archiveRoot, destination) || resolve(destination) === archiveRoot) throw new TypeError("restart risk destination is not the exact in-root archive target");
	if (parameters.collision !== "reject") throw new TypeError("restart risk collision policy must reject");
	const sourceExists = restartPathExists(source);
	const destinationExists = restartPathExists(destination);
	if (sourceExists && destinationExists) throw new TypeError("restart risk destination already exists");
	const sourceState = restartPath(root, join(source, "state.json"), "restart source state", false);
	const destinationState = restartPath(root, join(destination, "state.json"), "restart destination state", false);
	let treeManifest: restartmanifestentry[];
	if (sourceExists) {
		if (!lstatSync(source).isDirectory() || !restartPathExists(sourceState) || !lstatSync(sourceState).isFile()) throw new TypeError("restart source state is missing");
		if (createHash("sha256").update(readFileSync(sourceState)).digest("hex") !== expectedStateSha256) throw new TypeError("restart source state hash differs from factory state");
		treeManifest = restartTreeManifest(source, "restart source");
	} else {
		if (!destinationExists || !lstatSync(destination).isDirectory() || !restartPathExists(destinationState) || !lstatSync(destinationState).isFile() || createHash("sha256").update(readFileSync(destinationState)).digest("hex") !== expectedStateSha256) throw new TypeError("restart archive state is missing or has a different hash");
		treeManifest = restartTreeManifest(destination, "restart archive");
	}
	return { source, destination, target, sourceState, expectedStateSha256, treeManifest };
}

function assertRestartApproval(root: string, risk: Record<string, unknown>, approval: Record<string, unknown>, prepared: preparedrestart): void {
	if (approval.collision !== false || approval.moved !== true) throw new TypeError("restart approval must prove collision false and moved true");
	if (stablejson(approval.request) !== stablejson(risk)) throw new TypeError("restart approval request differs from the risk request");
	if (restartPath(root, approval.source, "restart approval source", false) !== prepared.source) throw new TypeError("restart approval source differs from the request");
	if (restartPath(root, approval.destination, "restart approval destination", false) !== prepared.destination) throw new TypeError("restart approval destination differs from the request");
	if (restartPathExists(prepared.source)) throw new TypeError("restart source directory remains present after the approved move");
	const destinationStatePath = restartPath(root, join(prepared.destination, "state.json"), "restart destination state", true);
	if (!lstatSync(destinationStatePath).isFile() || createHash("sha256").update(readFileSync(destinationStatePath)).digest("hex") !== prepared.expectedStateSha256) throw new TypeError("restart destination state does not preserve factory state hash");
	const destinationManifest = restartTreeManifest(prepared.destination, "restart destination");
	if (stablejson(destinationManifest) !== stablejson(prepared.treeManifest)) throw new TypeError("restart destination tree differs from the prepared source tree");
}

function checkpointkey(actionValue: action, phaseValue: phase, payload: jsonvalue, attempt: number): string {
	if (actionValue === "bootstrap") return attempt === 0 ? "bootstrap/state" : `bootstrap/state/attempt/${attempt}`;
	if (actionValue === "repository") return attempt === 0 ? "repository/init" : `repository/init/attempt/${attempt}`;
	if (actionValue === "wave") {
		const record = objectrecord(payload, "wave payload");
		const index = record.index;
		if (typeof index !== "number" || !Number.isInteger(index) || index < 0) throw new TypeError("wave payload.index: expected integer");
		return attempt === 0 ? `wave/${index}` : `wave/${index}/attempt/${attempt}`;
	}
	if (actionValue === "finish") return attempt === 0 ? "finish/verify" : `finish/verify/attempt/${attempt}`;
	if (actionValue === "verify") {
		const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, jsonvalue> : {};
		const affected = record.affectedPhase;
		if (typeof affected === "string" && phases.includes(affected as phase)) return `phase/${affected}/attempt/${attempt}`;
		return `finish/verify/attempt/${Math.max(1, attempt)}`;
	}
	if (actionValue === "gate-record") {
		const record = objectrecord(payload, "gate record payload");
		const gateValue = record.gate;
		if (typeof gateValue !== "string" || !gates.includes(gateValue as gate)) throw new TypeError("gate record payload.gate: expected gate");
		return `gate/${gateValue}/record/${attempt}`;
	}
	return `phase/${phaseValue}/attempt/${attempt}`;
}
async function checkpoint(
	context: processcontext,
	root: rootinput,
	rootRunId: string,
	fingerprint: string,
	stateSha256: string | null,
	actionValue: action,
	phaseValue: phase,
	payload: jsonvalue,
	startAttempt = 0,
): Promise<checkpointresult> {
	let attempt = startAttempt;
	let currentPayload = payload;
	let riskAttempt = 0;
	while (true) {
		const key = checkpointkey(actionValue, phaseValue, currentPayload, attempt);
		const input: stepinput = {
			action: actionValue,
			projectRoot: root.projectRoot,
			rootRunId,
			effectKey: key,
			expectedStateSha256: stateSha256,
			expectedPhase: phaseValue,
			contractFingerprint: fingerprint,
			payload: currentPayload,
		};
		const output = readstep(await context.subprocess(key, "factory.step", input), actionValue, phaseValue);
		if (output.outcome === "complete") {
			return { output, stateSha256: output.stateSha256, fingerprint, nextAttempt: attempt + 1 };
		}
		if (output.outcome === "blocked") {
			const blocker = objectrecord(output.blocker, "factory.step.output.blocker");
			context.halt(stringfield(blocker, "summary", "factory.step.output.blocker"), output.blocker ?? null);
		}
		if (output.outcome === "needs-input") {
			if (phaseValue === "discovery" && attempt >= 2) context.halt("discovery input budget exhausted", { phase: phaseValue, attempt });
			const request = objectrecord(output.inputRequest, "factory.step.output.inputRequest");
			const id = stringfield(request, "id", "factory.step.output.inputRequest");
			const responseSchema = request.responseSchema;
			validateschema(responseSchema, `input/${phaseValue}/${id}/responseSchema`);
			let responseAttempt = Number(request.attempt);
			while (true) {
				const response = await context.breakpoint(`input/${phaseValue}/${id}/${responseAttempt}`, {
					required: true,
					projectRoot: root.projectRoot,
					factorySkillsRoot: root.factorySkillsRoot ?? null,
					rootRunId,
					effectKey: `input/${phaseValue}/${id}/${responseAttempt}`,
					expectedStateSha256: stateSha256,
					expectedPhase: phaseValue,
					contractFingerprint: fingerprint,
					action: actionValue,
					payload: currentPayload,
					request: output.inputRequest ?? null,
				});
				try {
					assertvalid(responseSchema as jsonschema, response, `input/${phaseValue}/${id}/${responseAttempt}`);
					currentPayload = payloadwith(currentPayload, "inputResponse", response);
					break;
				} catch {
					responseAttempt += 1;
				}
			}
			attempt += 1;
			continue;
		}
		const risk = objectrecord(output.riskRequest, "factory.step.output.riskRequest");
		const id = stringfield(risk, "id", "factory.step.output.riskRequest");
		const actionKind = stringfield(risk, "actionKind", "factory.step.output.riskRequest");
		if (!riskActionKinds.includes(actionKind as (typeof riskActionKinds)[number])) context.halt(`risk action ${id} is unsupported`, risk);
		const preparedRestart = actionValue === "restart-prepare" ? restartRequest(root.projectRoot, risk, stateSha256) : null;
		const riskKey = `risk/${id}/attempt/${riskAttempt}`;
		const riskRequest = preparedRestart
			? jsonvalueof({
				...risk,
				parameters: {
					...objectrecord(risk.parameters, "restart risk parameters"),
					treeManifest: preparedRestart.treeManifest,
				},
			}, "factory.step.output.riskRequest")
			: output.riskRequest ?? null;
		const approval = await context.task(riskKey, {
			controller: "new-project",
			required: true,
			projectRoot: root.projectRoot,
			factorySkillsRoot: root.factorySkillsRoot ?? null,
			rootRunId,
			effectKey: riskKey,
			expectedStateSha256: stateSha256,
			stateHash: stateSha256,
			expectedPhase: phaseValue,
			contractFingerprint: fingerprint,
			fingerprint,
			action: actionValue,
			payload: currentPayload,
			riskRequest,
			...(preparedRestart ? { restartTreeManifest: preparedRestart.treeManifest } : {}),
		});
		const approvalRecord = objectrecord(approval, `${riskKey}.result`);
		if (typeof approvalRecord.approved !== "boolean") context.halt(`risk action ${id} returned an invalid approval`, approval);
		if (!Object.hasOwn(approvalRecord, "request") || stablejson(approvalRecord.request) !== stablejson(riskRequest)) context.halt(`risk action ${id} approval did not echo the exact risk request`, { riskRequest, approval });
		if (approvalRecord.approved !== true) context.halt(`risk action ${id} was denied`, { riskRequest, approval });
		if (actionValue === "restart-prepare") {
			if (!preparedRestart) context.halt("restart move request was not prepared", riskRequest);
			try { assertRestartApproval(root.projectRoot, objectrecord(riskRequest, `${riskKey}.riskRequest`), approvalRecord, preparedRestart); } catch (error) {
				context.halt(error instanceof Error ? error.message : String(error), { riskRequest, approval });
			}
			return { output: { ...output, outcome: "complete", status: "complete" } as stepoutput, stateSha256: null, fingerprint, nextAttempt: attempt + 1 };
		}
		riskAttempt += 1;
		currentPayload = payloadwith(currentPayload, "riskApproval", jsonvalueof(approval, `${riskKey}.result`));
		attempt += 1;
	}
}

async function presentgate(
	context: processcontext,
	root: rootinput,
	rootRunId: string,
	fingerprint: string,
	stateSha256: string,
	gateValue: gate,
	output: stepoutput,
	phaseAttempts: Map<string, number>,
): Promise<{ decision: (typeof decisions)[number]; stateSha256: string; fingerprint: string }> {
	const gateData = gatefromoutput(output, gateValue, root.projectRoot);
	let attempt = 0;
	while (true) {
		const decisionKey = `gate/${gateValue}/decision/${attempt}`;
		const response = await context.breakpoint(decisionKey, {
			required: true,
			projectRoot: root.projectRoot,
			factorySkillsRoot: root.factorySkillsRoot ?? null,
			rootRunId,
			effectKey: decisionKey,
			expectedStateSha256: stateSha256,
			expectedPhase: gatephase(gateValue),
			contractFingerprint: fingerprint,
			action: "gate-present",
			payload: { gate: gateValue, gate_handoff: gateData.handoff, gate_control: gateData.control },
			gate_handoff: gateData.handoff,
			gate_control: gateData.control,
		});
		const decision = mappedDecision(response);
		if (!decision) {
			attempt += 1;
			continue;
		}
		const recorded = await checkpoint(context, root, rootRunId, fingerprint, stateSha256, "gate-record", gatephase(gateValue), {
			gate: gateValue,
			entry: root.entry,
			response,
			decision,
			contractFingerprint: fingerprint,
			gate_handoff: gateData.handoff,
			gate_control: gateData.control,
		}, 0);
		phaseAttempts.set(gatephase(gateValue), recorded.nextAttempt);
		if (decision !== "approved") context.halt(`gate ${gateValue} resolved as ${decision}`, { gate: gateValue, decision });
		return { decision, stateSha256: recorded.stateSha256, fingerprint: recorded.fingerprint };
	}
}

function stategatedecision(value: snapshot, gateValue: gate): string | null {
	const state = value.state;
	if (!state || !Array.isArray(state.gates)) return null;
	let latest: string | null = null;
	for (const item of state.gates) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const entry = item as Record<string, jsonvalue>;
		if (entry.gate === gateValue && typeof entry.decision === "string") latest = entry.decision;
	}
	return latest;
}

function artifactpresent(value: snapshot, name: string): boolean {
	const artifacts = value.state?.artifacts;
	if (!artifacts || typeof artifacts !== "object" || Array.isArray(artifacts)) return false;
	return Object.hasOwn(artifacts, name) && artifacts[name] !== null && artifacts[name] !== undefined;
}

function waveIndexesFromPreview(output: stepoutput): number[] {
	const control = objectrecord(output.gate_control, "factory.step.output.gate_control");
	const preview = objectrecord(control.dispatch_preview, "factory.step.output.gate_control.dispatch_preview");
	const counts = objectrecord(preview.task_counts, "factory.step.output.gate_control.dispatch_preview.task_counts");
	if (!Array.isArray(counts.per_wave) || counts.per_wave.length === 0) throw new TypeError("factory.step wave-0 dispatch preview task_counts.per_wave is required");
	const indexes: number[] = [];
	for (const [position, entryValue] of counts.per_wave.entries()) {
		const entry = objectrecord(entryValue, `factory.step wave-0 dispatch preview task_counts.per_wave[${position}]`);
		if (typeof entry.index !== "number" || !Number.isInteger(entry.index) || entry.index < 0 || typeof entry.count !== "number" || !Number.isInteger(entry.count) || entry.count < 1) throw new TypeError("factory.step wave-0 dispatch preview task_counts.per_wave entry is invalid");
		if (indexes.includes(entry.index)) throw new TypeError("factory.step wave-0 dispatch preview task_counts.per_wave contains duplicate indexes");
		indexes.push(entry.index);
	}
	return indexes;
}

function waveIndexesFromSnapshot(value: snapshot): number[] {
	const state = value.state;
	const waves = state?.waves;
	if (waves === undefined || waves === null) {
		if (state && (state.phase === "execution" || state.phase === "finish")) throw new TypeError("factory state.waves: expected array for execution or finish resume");
		return [];
	}
	if (!Array.isArray(waves)) throw new TypeError("factory state.waves: expected array");
	if (waves.length === 0 && state && (state.phase === "execution" || state.phase === "finish")) throw new TypeError("factory state.waves: expected a nonempty array for execution or finish resume");
	const indexes: number[] = [];
	for (const [position, entryValue] of waves.entries()) {
		const entry = objectrecord(entryValue, `factory state.waves[${position}]`);
		if (typeof entry.index !== "number" || !Number.isInteger(entry.index) || entry.index < 0) throw new TypeError(`factory state.waves[${position}].index: expected nonnegative integer`);
		if (indexes.includes(entry.index)) throw new TypeError(`factory state.waves[${position}].index: duplicate wave index`);
		if (!Array.isArray(entry.task_ids) || !entry.task_ids.every((task) => typeof task === "string" && task.length > 0)) throw new TypeError(`factory state.waves[${position}].task_ids: expected string array`);
		for (const field of ["dispatched_at", "merge_commit", "integration_result", "review_result"] as const) if (entry[field] !== undefined && typeof entry[field] !== "string") throw new TypeError(`factory state.waves[${position}].${field}: expected string`);
		indexes.push(entry.index);
	}
	return indexes.sort((left, right) => left - right);
}

function lastWaveIndex(indexes: number[]): number {
	return indexes.length === 0 ? 0 : Math.max(...indexes);
}

const finishEvidence = [
	{ path: ".factory/evidence/finish/release.json", kind: "release", required: ["kind", "result", "command", "observation", "merged_commit"] },
	{ path: ".factory/evidence/finish/smoke.json", kind: "smoke", required: ["kind", "result", "command", "observation"] },
	{ path: ".factory/evidence/finish/primary-journey.json", kind: "primary-journey", required: ["kind", "result", "command", "observation", "steps"] },
	{ path: ".factory/evidence/finish/critical-failure.json", kind: "critical-failure", required: ["kind", "result", "command", "observation", "failure_path", "expected_failure"] },
	{ path: ".factory/evidence/finish/traceability.json", kind: "fr-nfr-traceability", required: ["kind", "result", "command", "observation", "requirements"] },
] as const;

function inside(root: string, target: string): boolean {
	const offset = relative(resolve(root), resolve(target));
	return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

function finishFile(root: string, path: string): string {
	if (isAbsolute(path)) throw new TypeError("finish artifact path must be project-relative");
	const absolute = resolve(root, path);
	if (!inside(root, absolute)) throw new TypeError(`finish artifact path escapes projectRoot: ${path}`);
	const realRoot = realpathSync(root);
	const realFile = realpathSync(absolute);
	if (!inside(realRoot, realFile)) throw new TypeError(`finish artifact path escapes projectRoot: ${path}`);
	if (!statSync(realFile).isFile()) throw new TypeError(`finish artifact is not a file: ${path}`);
	return realFile;
}

function finishRecord(path: string, kind: string): Record<string, unknown> {
	let parsed: unknown;
	try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch { throw new TypeError(`finish evidence is not valid json: ${path}`); }
	const record = objectrecord(parsed, `finish evidence ${path}`);
	const expected = finishEvidence.find((entry) => entry.kind === kind);
	if (!expected) throw new TypeError(`finish evidence kind is unsupported: ${kind}`);
	for (const key of expected.required) if (key !== "command" && key !== "observation" && !Object.hasOwn(record, key)) throw new TypeError(`finish evidence ${path}.${key}: required field`);
	if (record.kind !== kind || record.result !== "pass") throw new TypeError(`finish evidence ${path}: kind or result is invalid`);
	if ((kind === "release" || kind === "smoke") && (typeof record.command !== "string" || typeof record.observation !== "string")) throw new TypeError(`finish evidence ${path}: command and observation are required`);
	if ((typeof record.command === "string" && record.command.length === 0) && (typeof record.observation !== "string" || record.observation.length === 0)) throw new TypeError(`finish evidence ${path}: command or observation is empty`);
	for (const field of ["command", "observation"] as const) if (record[field] !== undefined && (typeof record[field] !== "string" || record[field].length === 0)) throw new TypeError(`finish evidence ${path}.${field}: expected nonempty string`);
	if (kind === "release" && (typeof record.merged_commit !== "string" || record.merged_commit.length === 0)) throw new TypeError(`finish evidence ${path}.merged_commit: expected nonempty string`);
	if (kind === "primary-journey") {
		if (!Array.isArray(record.steps) || record.steps.length === 0 || !record.steps.every((step) => typeof step === "string" && step.length > 0)) throw new TypeError(`finish evidence ${path}.steps: expected nonempty string array`);
	}
	if (kind === "critical-failure") {
		for (const field of ["failure_path", "expected_failure"] as const) if (typeof record[field] !== "string" || record[field].length === 0) throw new TypeError(`finish evidence ${path}.${field}: expected nonempty string`);
	}
	if (kind === "fr-nfr-traceability") {
		if (!Array.isArray(record.requirements) || record.requirements.length === 0) throw new TypeError(`finish evidence ${path}.requirements: expected nonempty array`);
		const seen: string[] = [];
		for (const [index, entryValue] of record.requirements.entries()) {
			const entry = objectrecord(entryValue, `finish evidence ${path}.requirements[${index}]`);
			if (Object.keys(entry).some((key) => key !== "id" && key !== "task_id")) throw new TypeError(`finish evidence ${path}.requirements[${index}]: unknown field`);
			const id = stringfield(entry, "id", `finish evidence ${path}.requirements[${index}]`);
			const taskId = stringfield(entry, "task_id", `finish evidence ${path}.requirements[${index}]`);
			if (!/^(?:fr|nfr)-[0-9]+$/.test(id) || !taskId || seen.includes(id)) throw new TypeError(`finish evidence ${path}.requirements[${index}]: invalid or duplicate mapping`);
			seen.push(id);
		}
	}
	return record;
}

const persistedResultFields = ["task_id", "status", "changed_files", "probe_log_path", "acceptance_results", "commands_run", "tests_written", "tests_omitted", "commit", "blocker", "verdict", "failure_class", "reason", "checks"] as const;
const passingCheckNames = ["identity", "ownership", "probe-log", "acceptance", "budget", "cadence"] as const;
const contributingfactorkinds = ["task defect", "contract defect", "environment defect", "external blocker"] as const;

function strictProbePath(root: string, taskId: string, value: unknown): boolean {
	if (typeof value !== "string" || value.length === 0) return false;
	const expected = resolve(root, ".worktrees", taskId, ".factory", "probes", `${taskId}.log`);
	const candidate = isAbsolute(value) ? resolve(value) : resolve(root, value);
	if (candidate !== expected) return false;
	try {
		const path = finishFile(root, join(".worktrees", taskId, ".factory", "probes", `${taskId}.log`));
		return path === expected && lstatSync(expected).isFile() && readFileSync(path).length > 0;
	} catch {
		return false;
	}
}

function authoritativeTaskAssignments(root: string): Map<string, number> {
	const tasksPath = finishFile(root, ".factory/tasks.json");
	const state = objectrecord(JSON.parse(readFileSync(finishFile(root, ".factory/state.json"), "utf8")), "factory state");
	const stateArtifacts = objectrecord(state.artifacts, "factory state.artifacts");
	const taskArtifact = objectrecord(stateArtifacts.tasks, "factory state.artifacts.tasks");
	if (taskArtifact.approved !== true) throw new TypeError("factory state tasks artifact is not approved");
	if (stringfield(taskArtifact, "path", "factory state.artifacts.tasks") !== ".factory/tasks.json") throw new TypeError("factory state tasks artifact path differs from factory tasks");
	const taskHash = sha256value(taskArtifact.sha256, "factory state.artifacts.tasks.sha256");
	const tasksBytes = readFileSync(tasksPath);
	if (createHash("sha256").update(tasksBytes).digest("hex") !== taskHash) throw new TypeError("factory tasks artifact hash differs from disk");
	const graph = objectrecord(JSON.parse(tasksBytes.toString("utf8")), "factory tasks");
	if (!Array.isArray(graph.tasks)) throw new TypeError("factory tasks.tasks is missing");
	const assignments = new Map<string, number>();
	for (const [index, taskValue] of graph.tasks.entries()) {
		const task = objectrecord(taskValue, `factory tasks.tasks[${index}]`);
		const taskId = stringfield(task, "id", `factory tasks.tasks[${index}]`);
		if (!/^[0-9]{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(taskId)) throw new TypeError(`factory tasks.tasks[${index}].id is invalid`);
		if (assignments.has(taskId)) throw new TypeError(`factory tasks.tasks[${index}].id is duplicated`);
		if (typeof task.wave !== "number" || !Number.isInteger(task.wave) || task.wave < 0) throw new TypeError(`factory tasks.tasks[${index}].wave is invalid`);
		assignments.set(taskId, task.wave);
	}
	return assignments;
}

function isGitRef(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && !value.startsWith("-") && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value);
}

function commitChangedPaths(root: string, base: string, commit: string): Set<string> | null {
	if (!isGitRef(base) || !isGitRef(commit)) return null;
	try {
		const output = execFileSync("git", ["-C", root, "diff", "--name-only", base, commit], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
		return new Set(output.split(/\r?\n/u).filter((line) => line.length > 0));
	} catch {
		return null;
	}
}

function taskWriteScope(root: string, taskId: string): { files: string[]; wave: number; hotspotWriters: Map<string, Set<string>>; baseRef: string } | null {
	try {
		const tasksPath = finishFile(root, ".factory/tasks.json");
		const state = objectrecord(JSON.parse(readFileSync(finishFile(root, ".factory/state.json"), "utf8")), "factory state");
		const taskArtifact = objectrecord(objectrecord(state.artifacts, "factory state.artifacts").tasks, "factory state.artifacts.tasks");
		if (stringfield(taskArtifact, "path", "factory state.artifacts.tasks") !== ".factory/tasks.json") return null;
		const taskHash = sha256value(taskArtifact.sha256, "factory state.artifacts.tasks.sha256");
		if (createHash("sha256").update(readFileSync(tasksPath)).digest("hex") !== taskHash) return null;
		const graph = objectrecord(JSON.parse(readFileSync(tasksPath, "utf8")), "factory tasks");
		if (!Array.isArray(graph.tasks)) return null;
		const matching = graph.tasks.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).id === taskId);
		if (matching.length !== 1) return null;
		const task = objectrecord(matching[0], `factory task ${taskId}`);
		const target = objectrecord(task.target, `factory task ${taskId} target`);
		if (!Array.isArray(target.files) || !target.files.every((file) => typeof file === "string" && file.length > 0)) return null;
		const hotspotWriters = new Map<string, Set<string>>();
		if (Array.isArray(graph.hotspots)) for (const entry of graph.hotspots) {
			const hotspot = objectrecord(entry, "factory tasks hotspot");
			const hotspotPath = typeof hotspot.path === "string" ? hotspot.path : null;
			const writers = Array.isArray(hotspot.writers) ? hotspot.writers : null;
			const owner = typeof hotspot.resolution_owner === "string" ? hotspot.resolution_owner : null;
			if (!hotspotPath || !writers || !owner || !writers.every((writer) => typeof writer === "string" && writer.length > 0)) return null;
			const allowed = new Set<string>(writers as string[]);
			allowed.add(owner);
			hotspotWriters.set(hotspotPath, allowed);
		}
		if (!isGitRef(graph.base_ref)) return null;
		return { files: target.files as string[], wave: task.wave as number, hotspotWriters, baseRef: graph.base_ref };
	} catch {
		return null;
	}
}

function waveBaseRef(state: Record<string, jsonvalue>, wave: unknown, baseRef: string): string | null {
	if (wave === 0) return baseRef;
	if (typeof wave !== "number" || !Number.isInteger(wave) || wave < 1 || !Array.isArray(state.waves)) return null;
	const prior = state.waves.find((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).index === wave - 1);
	if (!prior) return null;
	const mergeCommit = (prior as Record<string, unknown>).merge_commit;
	return typeof mergeCommit === "string" && mergeCommit.length > 0 ? mergeCommit : null;
}

function declaredChangeSet(taskId: string, changedFiles: readonly unknown): Set<string> | null {
	if (!Array.isArray(changedFiles)) return null;
	const declared = new Set<string>();
	for (const entry of changedFiles) {
		if (typeof entry !== "string" || entry.length === 0) return null;
		declared.add(entry);
	}
	declared.delete(`.factory/probes/${taskId}.log`);
	declared.delete(`.worktrees/${taskId}/.factory/probes/${taskId}.log`);
	return declared;
}

function reconcileTaskDiff(root: string, taskId: string, changedFiles: readonly unknown, commit: unknown): boolean {
	const scope = taskWriteScope(root, taskId);
	if (!scope || typeof commit !== "string" || commit.length === 0) return false;
	let state: Record<string, jsonvalue>;
	try {
		state = objectrecord(JSON.parse(readFileSync(finishFile(root, ".factory/state.json"), "utf8")), "factory state");
	} catch {
		return false;
	}
	const base = waveBaseRef(state, scope.wave, scope.baseRef);
	const declared = declaredChangeSet(taskId, changedFiles);
	if (!base || !declared) return false;
	const real = commitChangedPaths(root, base, commit);
	if (!real) return false;
	if (real.size !== declared.size || [...real].some((pathValue) => !declared.has(pathValue))) return false;
	for (const pathValue of real) {
		if (scope.files.includes(pathValue)) continue;
		const writers = scope.hotspotWriters.get(pathValue);
		if (writers && writers.has(taskId)) continue;
		return false;
	}
	return true;
}

function passingTask(root: string, taskId: string, assignments?: ReadonlyMap<string, number>): boolean {
	try {
		if (!/^[0-9]{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(taskId)) return false;
		const taskAssignments = assignments ?? authoritativeTaskAssignments(root);
		if (!taskAssignments.has(taskId)) return false;
		const resultPath = finishFile(root, join(".factory", "results", `${taskId}.json`));
		const result = objectrecord(JSON.parse(readFileSync(resultPath, "utf8")), `factory result ${taskId}`);
		const resultKeys = Object.keys(result);
		if (resultKeys.length < persistedResultFields.length || resultKeys.length > persistedResultFields.length + 1 || resultKeys.some((key) => !persistedResultFields.includes(key as (typeof persistedResultFields)[number]) && key !== "contributing_factors") || persistedResultFields.some((field) => !Object.hasOwn(result, field))) return false;
		if (Object.hasOwn(result, "contributing_factors")) {
			if (!Array.isArray(result.contributing_factors)) return false;
			for (const factorValue of result.contributing_factors) {
				if (!factorValue || typeof factorValue !== "object" || Array.isArray(factorValue)) return false;
				const factor = factorValue as Record<string, unknown>;
				if (Object.keys(factor).length !== 2 || !Object.hasOwn(factor, "factor") || !Object.hasOwn(factor, "evidence")) return false;
				if (typeof factor.factor !== "string" || !contributingfactorkinds.includes(factor.factor as (typeof contributingfactorkinds)[number]) || typeof factor.evidence !== "string" || factor.evidence.length === 0) return false;
			}
		}
		if (result.task_id !== taskId || result.status !== "complete" || result.verdict !== "pass" || result.failure_class !== null || typeof result.reason !== "string" || result.reason.length === 0) return false;
		if (!Array.isArray(result.changed_files) || new Set(result.changed_files).size !== result.changed_files.length || !result.changed_files.every((entry) => typeof entry === "string" && entry.length > 0)) return false;
		if (!strictProbePath(root, taskId, result.probe_log_path)) return false;
		if (!Array.isArray(result.acceptance_results) || result.acceptance_results.length === 0 || !result.acceptance_results.every((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
			const record = entry as Record<string, unknown>;
			return Object.keys(record).length === 3 && Object.keys(record).every((key) => ["criterion", "result", "evidence"].includes(key)) && typeof record.criterion === "string" && record.criterion.length > 0 && record.result === "pass" && typeof record.evidence === "string" && record.evidence.length > 0;
		})) return false;
		if (!Array.isArray(result.commands_run) || result.commands_run.length === 0 || !result.commands_run.every((entry) => typeof entry === "string" && entry.length > 0)) return false;
		if (typeof result.tests_written !== "number" || !Number.isInteger(result.tests_written) || result.tests_written < 0) return false;
		if (!Array.isArray(result.tests_omitted) || !result.tests_omitted.every((entry) => typeof entry === "string" && entry.length > 0)) return false;
		if (typeof result.commit !== "string" || result.commit.length === 0) return false;
		if (!reconcileTaskDiff(root, taskId, result.changed_files, result.commit)) return false;
		if (result.blocker !== null) {
			const blocker = objectrecord(result.blocker, `factory result ${taskId}.blocker`);
			if ((Object.keys(blocker).some((key) => !["type", "reason", "details"].includes(key))) || typeof blocker.type !== "string" || blocker.type.length === 0 || typeof blocker.reason !== "string" || blocker.reason.length === 0 || (blocker.details !== undefined && (typeof blocker.details !== "string" || blocker.details.length === 0))) return false;
		}
		if (!Array.isArray(result.checks) || result.checks.length !== passingCheckNames.length) return false;
		const names = result.checks.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
			const record = entry as Record<string, unknown>;
			if (Object.keys(record).length !== 3 || Object.keys(record).some((key) => !["name", "result", "evidence"].includes(key)) || record.result !== "pass" || typeof record.evidence !== "string" || record.evidence.length === 0 || typeof record.name !== "string") return null;
			return record.name;
		});
		return names.every((name): name is (typeof passingCheckNames)[number] => passingCheckNames.includes(name as (typeof passingCheckNames)[number])) && new Set(names).size === passingCheckNames.length && passingCheckNames.every((name) => names.includes(name));
	} catch {
		return false;
	}
}
function assertIntegratedWaveResults(root: string, value: jsonvalue, path: string): void {
	const wave = objectrecord(value, path);
	if (typeof wave.index !== "number" || !Number.isInteger(wave.index) || wave.index < 0 || wave.status !== "integrated" || typeof wave.merge_commit !== "string" || wave.merge_commit.length === 0 || !Array.isArray(wave.task_ids) || wave.task_ids.length === 0 || !wave.task_ids.every((task) => typeof task === "string" && task.length > 0)) throw new TypeError(`${path}: integrated wave result is invalid`);
	const assignments = authoritativeTaskAssignments(root);
	const expected = new Set<string>();
	for (const [taskId, waveIndex] of assignments) if (waveIndex === wave.index) expected.add(taskId);
	const actual = new Set<string>();
	for (const taskId of wave.task_ids) {
		if (actual.has(taskId)) throw new TypeError(`${path}: integrated wave result contains duplicate task ${taskId}`);
		actual.add(taskId);
		if (assignments.get(taskId) !== wave.index) throw new TypeError(`${path}: task ${taskId} is not assigned to wave ${wave.index}`);
	}
	for (const taskId of wave.task_ids) if (!passingTask(root, taskId, assignments)) throw new TypeError(`${path}: task ${taskId} has no strict passing result`);
	assertMergeWithinDeclaredUnion(root, wave);
}

function assertMergeWithinDeclaredUnion(root: string, wave: Record<string, unknown>): void {
	const first = taskWriteScope(root, wave.task_ids[0] as string);
	if (!first) throw new TypeError("factory wave has no reconcilable task graph");
	let state: Record<string, jsonvalue>;
	try {
		state = objectrecord(JSON.parse(readFileSync(finishFile(root, ".factory/state.json"), "utf8")), "factory state");
	} catch {
		throw new TypeError("factory state cannot be read for wave merge reconciliation");
	}
	const base = waveBaseRef(state, wave.index, first.baseRef);
	if (!base) throw new TypeError("factory wave has no prior merge commit to diff against");
	const merged = commitChangedPaths(root, base, wave.merge_commit as string);
	if (!merged) throw new TypeError("factory wave merge commit cannot be diffed");
	const declared = new Set<string>(first.hotspotWriters.keys());
	for (const taskId of wave.task_ids as string[]) {
		const result = objectrecord(JSON.parse(readFileSync(finishFile(root, join(".factory", "results", `${taskId}.json`)), "utf8")), `factory result ${taskId}`);
		const declaredPaths = declaredChangeSet(taskId, result.changed_files);
		if (!declaredPaths) throw new TypeError(`factory result ${taskId} has an invalid changed-file manifest`);
		for (const pathValue of declaredPaths) declared.add(pathValue);
	}
	for (const pathValue of merged) if (!declared.has(pathValue)) throw new TypeError(`factory wave merge touches an undeclared path: ${pathValue}`);
}
function assertCompletedState(root: string, waves: readonly jsonvalue[]): void {
	const integratedTaskIds = new Set<string>();
	const integratedWaveIndexes = new Set<number>();
	for (const [index, value] of waves.entries()) {
		const path = `factory state.waves[${index}]`;
		assertIntegratedWaveResults(root, value, path);
		const wave = objectrecord(value, path);
		integratedWaveIndexes.add(wave.index as number);
		for (const taskId of wave.task_ids as string[]) integratedTaskIds.add(taskId);
	}
	const assignments = authoritativeTaskAssignments(root);
	const authoritativeWaveIndexes = new Set(assignments.values());
	if (integratedTaskIds.size !== assignments.size || [...assignments.keys()].some((taskId) => !integratedTaskIds.has(taskId)) || integratedWaveIndexes.size !== authoritativeWaveIndexes.size || [...authoritativeWaveIndexes].some((waveIndex) => !integratedWaveIndexes.has(waveIndex))) throw new TypeError("completed factory state does not cover authoritative task assignments");
}

function requiredRequirements(root: string): string[] {
	const path = finishFile(root, ".factory/tasks.json");
	let parsed: unknown;
	try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch { throw new TypeError("finish traceability tasks.json is not valid json"); }
	const tasks = objectrecord(parsed, "factory tasks");
	if (!Array.isArray(tasks.tasks)) throw new TypeError("finish traceability tasks.tasks must be an array");
	const ids: string[] = [];
	for (const [index, taskValue] of tasks.tasks.entries()) {
		const task = objectrecord(taskValue, `factory tasks.tasks[${index}]`);
		if (!Array.isArray(task.owns)) throw new TypeError(`factory tasks.tasks[${index}].owns must be an array`);
		for (const idValue of task.owns) if (typeof idValue === "string" && /^(?:fr|nfr)-[0-9]+$/.test(idValue) && !ids.includes(idValue)) ids.push(idValue);
	}
	return ids.sort();
}

function asserttraceability(root: string, record: Record<string, unknown>): void {
	const expected = requiredRequirements(root);
	const mappings = record.requirements;
	if (!Array.isArray(mappings)) throw new TypeError("finish traceability mappings must be an array");
	const actual = mappings.map((entryValue) => {
		const entry = objectrecord(entryValue, "finish traceability mapping");
		return stringfield(entry, "id", "finish traceability mapping");
	}).sort();
	if (actual.length !== expected.length || actual.some((id, index) => id !== expected[index])) throw new TypeError("finish traceability is incomplete or contradictory");
	const tasks = objectrecord(JSON.parse(readFileSync(finishFile(root, ".factory/tasks.json"), "utf8")), "factory tasks");
	if (!Array.isArray(tasks.tasks)) throw new TypeError("finish traceability tasks.tasks must be an array");
	const owners: Record<string, string> = {};
	for (const taskValue of tasks.tasks) {
		const task = objectrecord(taskValue, "factory task");
		const taskId = stringfield(task, "id", "factory task");
		if (!Array.isArray(task.owns)) throw new TypeError("finish traceability task owns must be an array");
		for (const id of task.owns) if (typeof id === "string" && /^(?:fr|nfr)-[0-9]+$/.test(id)) owners[id] = taskId;
	}
	for (const entryValue of mappings) {
		const entry = objectrecord(entryValue, "finish traceability mapping");
		const id = stringfield(entry, "id", "finish traceability mapping");
		const taskId = stringfield(entry, "task_id", "finish traceability mapping");
		if (owners[id] !== taskId || !passingTask(root, taskId)) throw new TypeError("finish traceability references a non-owning or non-passing task");
	}
}

function assertcomplete(finish: stepoutput, projectRoot: string, expectedAction: "finish" | "verify" = "finish"): void {
	if (finish.action !== expectedAction || finish.phase !== "finish" || finish.outcome !== "complete" || finish.status !== "complete") throw new Error("finish verification returned an invalid completion envelope");
	if (finish.artifacts.length !== finishEvidence.length) throw new Error("finish verification returned an invalid artifact count");
	let release: Record<string, unknown> | null = null;
	let smoke: Record<string, unknown> | null = null;
	for (const [index, expected] of finishEvidence.entries()) {
		const artifact = objectrecord(finish.artifacts[index], `finish artifacts[${index}]`);
		if (Object.keys(artifact).some((key) => key !== "role" && key !== "path" && key !== "sha256") || artifact.role !== "agent" || artifact.path !== expected.path) throw new Error(`finish artifact ${expected.path} has an invalid envelope`);
		const hash = sha256value(artifact.sha256, `finish artifacts[${index}].sha256`);
		const path = finishFile(projectRoot, expected.path);
		const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
		if (actual !== hash) throw new Error(`finish artifact ${expected.path} hash differs from disk`);
		const record = finishRecord(path, expected.kind);
		if (expected.kind === "release") release = record;
		if (expected.kind === "smoke") smoke = record;
		if (expected.kind === "fr-nfr-traceability") asserttraceability(projectRoot, record);
	}
	if (!release || !smoke || typeof smoke.command !== "string") throw new Error("finish evidence is missing release or smoke command");
	const tasks = objectrecord(JSON.parse(readFileSync(finishFile(projectRoot, ".factory/tasks.json"), "utf8")), "factory tasks");
	const cadence = objectrecord(tasks.cadence, "factory tasks.cadence");
	const smokeCommand = stringfield(cadence, "smoke_command", "factory tasks.cadence");
	if (smoke.command !== smokeCommand) throw new Error("finish smoke command differs from tasks cadence");
	const state = objectrecord(JSON.parse(readFileSync(finishFile(projectRoot, ".factory/state.json"), "utf8")), "factory state");
	if (!Array.isArray(state.waves) || state.waves.length === 0) throw new Error("finish state has no integrated waves");
	const waves = state.waves.map((entry, index) => objectrecord(entry, `factory state.waves[${index}]`));
	const finalWave = waves[waves.length - 1];
	if (finalWave.status !== "integrated" || typeof finalWave.merge_commit !== "string" || finalWave.merge_commit.length === 0 || release.merged_commit !== finalWave.merge_commit) throw new Error("release merged commit differs from final integrated state");
}

const phaseOrder: Record<phase, number> = { discovery: 0, recon: 1, thesis: 2, requirements: 3, architecture: 4, taskgraph: 5, execution: 6, finish: 7 };
function resumeBoundary(value: snapshot): phase | null {
	for (const [gateValue, boundary] of [
		["thesis", "discovery"],
		["requirements", "requirements"],
		["architecture", "architecture"],
		["wave-0", "taskgraph"],
	] as const) {
		const decision = stategatedecision(value, gateValue);
		if (decision === "revised" || decision === "pivoted") return boundary;
		if (decision === "rejected" || decision === "stopped") return null;
		if (decision === null) return boundary;
	}
	return null;
}

async function runroot(context: processcontext, input: rootinput): Promise<Record<string, jsonvalue>> {
	const rootRunId = context.runid;
	const preflightResult = await context.hook("preflight/contracts", "factory.guard", {
		operation: "preflight",
		processid: "factory.new-project",
		processversion: "1.0.0",
		blueprintname: "factory-workflow",
		blueprintversion: "1.0.0",
		projectRoot: input.projectRoot,
		factorySkillsRoot: input.factorySkillsRoot ?? null,
		rootRunId,
		effectKey: "preflight/contracts",
		action: "preflight",
		payload: { entry: input.entry },
		entry: input.entry,
	});
	const observed = readsnapshot(preflightResult);
	if ((input.entry.kind === "resume" || input.entry.kind === "restart") && !observed.stateSha256) context.halt(`${input.entry.kind} requires existing schema-valid factory state`, { entry: input.entry.kind });
	if (input.entry.kind !== "resume" && input.entry.kind !== "restart" && observed.stateSha256) context.halt("new factory entry requires absent factory state", { entry: input.entry.kind });
	let fingerprint = observed.contractFingerprint;
	let stateSha256 = observed.stateSha256;
	let bootstrapOutput: stepoutput | null = null;
	const phaseAttempts = new Map<string, number>();
	const waveAttempts = new Map<number, number>();

	if (!stateSha256 && input.entry.kind !== "resume" && input.entry.kind !== "restart") {
		const bootstrapPayload = input.entry.kind === "final-requirements" ? { entry: input.entry, normalize: true } : { entry: input.entry };
		const bootstrap = await checkpoint(context, input, rootRunId, fingerprint, null, "bootstrap", "discovery", payloadwithroot(bootstrapPayload, input));
		bootstrapOutput = bootstrap.output;
		stateSha256 = bootstrap.stateSha256;
		fingerprint = bootstrap.fingerprint;
	}


	const runphase = async (actionValue: Exclude<action, "gate-record">, phaseValue: phase, payload: jsonvalue): Promise<stepoutput> => {
		const rootedPayload = payloadwithroot(payload, input);
		const usesPhaseAttempt = actionValue === "discovery" || actionValue === "recon" || actionValue === "requirements" || actionValue === "architecture" || actionValue === "taskgraph" || actionValue === "gate-present";
		let tracksPhaseAttempt = usesPhaseAttempt;
		let startAttempt = tracksPhaseAttempt ? phaseAttempts.get(phaseValue) ?? 0 : 0;
		if (actionValue === "verify") {
			const record = rootedPayload && typeof rootedPayload === "object" && !Array.isArray(rootedPayload) ? rootedPayload as Record<string, jsonvalue> : {};
			tracksPhaseAttempt = typeof record.affectedPhase === "string" && phases.includes(record.affectedPhase as phase);
			startAttempt = record.affectedPhase === undefined ? 1 : 0;
		}
		if (actionValue === "wave") {
			const record = objectrecord(rootedPayload, "wave payload");
			if (typeof record.index !== "number") throw new TypeError("wave payload.index: expected number");
			startAttempt = waveAttempts.get(record.index as number) ?? 0;
		}
		const result = await checkpoint(context, input, rootRunId, fingerprint, stateSha256, actionValue, phaseValue, rootedPayload, startAttempt);
		stateSha256 = result.stateSha256;
		fingerprint = result.fingerprint;
		if (actionValue === "wave") {
			const record = objectrecord(rootedPayload, "wave payload");
			waveAttempts.set(record.index as number, result.nextAttempt);
		} else if (tracksPhaseAttempt) phaseAttempts.set(phaseValue, result.nextAttempt);
		return result.output;
	};

	const recordgate = async (gateValue: gate, prepared: stepoutput): Promise<void> => {
		const presented = presentgate(context, input, rootRunId, fingerprint, stateSha256 as string, gateValue, prepared, phaseAttempts);
		const result = await presented;
		stateSha256 = result.stateSha256;
		fingerprint = result.fingerprint;
	};
	let resumeStart: phase | null = input.entry.kind === "resume" ? observed.earliestAffectedPhase ?? resumeBoundary(observed) : null;
	let resumeInvalidated = input.entry.kind === "resume" && resumeStart !== null;
	if (input.entry.kind === "resume") {
		for (const gateValue of ["thesis", "requirements", "architecture", "wave-0"] as const) {
			const decision = stategatedecision(observed, gateValue);
			if (decision === "rejected" || decision === "stopped") context.halt(`gate ${gateValue} is ${decision}`, { decision });
		}
		if (observed.drift.length > 0) {
			if (!resumeStart || !["recon", "requirements", "architecture", "taskgraph"].includes(resumeStart)) context.halt("artifact drift has no deterministic invalidation boundary", observed.drift);
			const invalidated = await runphase("verify", resumeStart, { entry: input.entry, resume: true, affectedPhase: resumeStart, drift: observed.drift, invalidationBoundary: resumeStart, previousState: observed.state });
			if (invalidated.outcome !== "complete") context.halt("artifact invalidation did not complete", invalidated);
			resumeInvalidated = true;
		}
	}

	if (input.entry.kind === "restart") {
		if (!stateSha256) context.halt("restart preparation requires existing factory state", null);
		const prepared = await runphase("restart-prepare", "finish", payloadwithroot({ entry: input.entry }, input));
		if (prepared.outcome !== "complete") context.halt("restart preparation did not complete", prepared);
		stateSha256 = null;
		let bootstrap: checkpointresult;
		try {
			bootstrap = await checkpoint(context, input, rootRunId, fingerprint, null, "bootstrap", "discovery", payloadwithroot({ entry: { kind: "spec", value: input.entry.value }, restart: true }, input));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message.includes("factory state hash is stale or absent")) context.halt("restart archive did not remove the prior factory state", observed.state);
			throw error;
		}
		bootstrapOutput = bootstrap.output;
		stateSha256 = bootstrap.stateSha256;
		fingerprint = bootstrap.fingerprint;
	}

	const workflowEntry: rootinput["entry"] = input.entry.kind === "restart" ? { kind: "spec", value: input.entry.value } : input.entry;
	let waveIndexes = input.entry.kind === "resume" && !resumeInvalidated ? waveIndexesFromSnapshot(observed) : [];
	if (input.entry.kind === "rough-idea" || input.entry.kind === "spec" || input.entry.kind === "restart") {
		const discovery = await runphase("discovery", "discovery", { entry: workflowEntry });
		const recon = await runphase("recon", "recon", { entry: workflowEntry, discovery });
		const thesis = await runphase("gate-present", "thesis", { gate: "thesis", entry: workflowEntry, discovery, recon });
		await recordgate("thesis", thesis);
		const requirements = await runphase("requirements", "requirements", { entry: workflowEntry, thesis });
		const requirementsGate = await runphase("gate-present", "requirements", { gate: "requirements", entry: workflowEntry, requirements });
		await recordgate("requirements", requirementsGate);
		const architecture = await runphase("architecture", "architecture", { entry: workflowEntry, requirements });
		const architectureGate = await runphase("gate-present", "architecture", { gate: "architecture", entry: workflowEntry, architecture });
		await recordgate("architecture", architectureGate);
		const taskgraph = await runphase("taskgraph", "taskgraph", { entry: workflowEntry, architecture });
		const wave0Gate = await runphase("gate-present", "taskgraph", { gate: "wave-0", entry: workflowEntry, taskgraph });
		waveIndexes = waveIndexesFromPreview(wave0Gate);
		await recordgate("wave-0", wave0Gate);
	}
	if (input.entry.kind === "final-requirements") {
		const gateResult = await runphase("gate-present", "requirements", { gate: "requirements", entry: input.entry, bootstrap: bootstrapOutput });
		await recordgate("requirements", gateResult);
		if (!stateSha256) context.halt("requirements gate did not produce factory state", null);
		return { status: "complete", projectRoot: input.projectRoot, factoryStateSha256: stateSha256, completedGate: "requirements", summary: "final requirements normalized and approved at gate 2" };
	}
	if (input.entry.kind === "resume") {
		if (observed.state?.status === "complete" && resumeStart === null) {
			const persistedWaves = observed.state.waves;
			if (!Array.isArray(persistedWaves) || persistedWaves.length === 0) context.halt("completed factory state has no integrated waves", observed.state);
			assertCompletedState(input.projectRoot, persistedWaves);
			const final = await runphase("verify", "finish", { entry: input.entry, resume: true });
			assertcomplete(final, input.projectRoot, "verify");
			return { status: "complete", projectRoot: input.projectRoot, factoryStateSha256: stateSha256 as string, completedGate: "wave-0", completedWave: lastWaveIndex(waveIndexes), summary: "factory workflow resumed from complete authoritative state" };
		}
		const shouldRun = (stage: phase): boolean => resumeStart !== null && phaseOrder[stage] >= phaseOrder[resumeStart];
		let discovery: stepoutput | null = null;
		let recon: stepoutput | null = null;
		if (shouldRun("discovery")) discovery = await runphase("discovery", "discovery", { entry: input.entry, resume: true });
		if (shouldRun("recon")) recon = await runphase("recon", "recon", { entry: input.entry, discovery: discovery ?? null, resume: true });
		if (shouldRun("thesis")) {
			const thesis = await runphase("gate-present", "thesis", { gate: "thesis", entry: input.entry, discovery: discovery ?? null, recon: recon ?? null, resume: true });
			await recordgate("thesis", thesis);
		}
		let requirements: stepoutput | null = null;
		if (shouldRun("requirements")) {
			requirements = await runphase("requirements", "requirements", { entry: input.entry, resume: true });
			const gateResult = await runphase("gate-present", "requirements", { gate: "requirements", entry: input.entry, requirements, resume: true });
			await recordgate("requirements", gateResult);
		}
		let architecture: stepoutput | null = null;
		if (shouldRun("architecture")) {
			architecture = await runphase("architecture", "architecture", { entry: input.entry, requirements: requirements ?? null, resume: true });
			const gateResult = await runphase("gate-present", "architecture", { gate: "architecture", entry: input.entry, architecture, resume: true });
			await recordgate("architecture", gateResult);
		}
		if (shouldRun("taskgraph")) {
			const taskgraph = await runphase("taskgraph", "taskgraph", { entry: input.entry, architecture: architecture ?? null, resume: true });
			const gateResult = await runphase("gate-present", "taskgraph", { gate: "wave-0", entry: input.entry, taskgraph, resume: true });
			waveIndexes = waveIndexesFromPreview(gateResult);
			await recordgate("wave-0", gateResult);
		}
	}

	const repositoryAuthoritative = input.entry.kind === "resume" && !resumeInvalidated && observed.state?.phase === "execution" && stategatedecision(observed, "repo-create") === "approved";
	if (!repositoryAuthoritative) {
		const repository = await runphase("repository", "execution", { entry: workflowEntry, resume: input.entry.kind === "resume" });
		if (repository.outcome !== "complete") context.halt("repository checkpoint did not complete", repository);
	}

	const preflightWaves = input.entry.kind === "resume" && !resumeInvalidated && Array.isArray(observed.state?.waves) ? observed.state.waves : [];
	const integratedWaveIndexes: number[] = [];
	if (waveIndexes.length === 0) context.halt("factory execution requires at least one wave", null);
	for (const waveIndex of waveIndexes) {
		const preflightWave = preflightWaves.find((entryValue) => entryValue && typeof entryValue === "object" && !Array.isArray(entryValue) && (entryValue as Record<string, jsonvalue>).index === waveIndex) as Record<string, jsonvalue> | undefined;
		if (preflightWave?.status === "integrated") {
			assertIntegratedWaveResults(input.projectRoot, preflightWave as jsonvalue, `factory state.waves.${waveIndex}`);
			integratedWaveIndexes.push(waveIndex);
			continue;
		}
		let integrated = false;
		for (let count = 0; count < 1024; count += 1) {
			const wave = await runphase("wave", "execution", { entry: workflowEntry, index: waveIndex });
			const waveRecord = objectrecord(wave.wave, "factory.step.output.wave");
			if (waveRecord.index !== waveIndex) context.halt("wave output index differs from requested wave", { requested: waveIndex, actual: waveRecord.index === undefined ? null : jsonvalueof(waveRecord.index) });
			const status = stringfield(waveRecord, "status", "factory.step.output.wave");
			if (status === "failed") context.halt(`wave ${waveIndex} failed`, wave.wave ?? null);
			if (status === "integrated") {
				assertIntegratedWaveResults(input.projectRoot, wave.wave ?? null, `factory.step.output.wave.${waveIndex}`);
				integrated = true;
				integratedWaveIndexes.push(waveIndex);
				break;
			}
			if (status !== "pending" && status !== "dispatched" && status !== "accepted") context.halt(`wave ${waveIndex} returned an unsupported status`, wave.wave ?? null);
		}
		if (!integrated) context.halt("wave execution exceeded the bounded attempt budget", { waveIndex });
	}
	if (integratedWaveIndexes.length !== waveIndexes.length || waveIndexes.some((index) => !integratedWaveIndexes.includes(index))) context.halt("factory execution has an unintegrated wave", { waveIndexes, integratedWaveIndexes });

	const finish = await runphase("finish", "finish", { entry: workflowEntry });
	if (finish.outcome !== "complete") context.halt("finish checkpoint did not complete", finish);
	assertcomplete(finish, input.projectRoot);
	const verified = await runphase("verify", "finish", { entry: workflowEntry, finish });
	if (verified.outcome !== "complete") context.halt("final verification did not complete", verified);
	assertcomplete(verified, input.projectRoot, "verify");
	if (!stateSha256) context.halt("final factory state hash is missing", null);
	const completedWave = lastWaveIndex(waveIndexes);
	return { status: "complete", projectRoot: input.projectRoot, factoryStateSha256: stateSha256, completedGate: "wave-0", completedWave, summary: `factory workflow completed through wave ${completedWave}` };
}

const factorynewproject = {
	id: "factory.new-project",
	version: "1.0.0",
	maxturns: 1024,
	input: factoryRootInputSchema,
	output: factoryRootOutputSchema,
	async run(context: processcontext, input: rootinput): Promise<Record<string, jsonvalue>> {
		return jsonvalueof(await runroot(context, input), "factory.new-project.output") as Record<string, jsonvalue>;
	},
};

export default factorynewproject;
