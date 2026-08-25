import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { blueprintservice } from "./blueprints.ts";
import { orchestrationengine } from "./engine.ts";
import { loadactiveblueprints } from "./loader.ts";
import { jsonvalueof } from "./contracts.ts";
import type { jsonvalue, processcontext } from "./contracts.ts";
import { orchestrationstore } from "./store.ts";

const sourcepath = resolve(dirname(fileURLToPath(import.meta.url)), "../blueprints/factory-workflow");
const skillfiles = [
	"FACTORY_USER_GUIDE.md",
	"factory-discovery/SKILL.md",
	"factory-recon/SKILL.md",
	"factory-requirements/SKILL.md",
	"factory-architecture/SKILL.md",
	"factory-taskgraph/SKILL.md",
	"factory-taskgraph/reference/tasks.schema.json",
	"factory-waves/SKILL.md",
	"factory-waves/reference/result.schema.json",
	"new-project/SKILL.md",
	"new-project/reference/gates.md",
	"new-project/reference/state.schema.json",
] as const;
const canonicalSkillsRoot = "/home/niko/.omp/agent/skills";
const roots: Array<{ root: string; store: orchestrationstore }> = [];
const statehash = createHash("sha256").update("factory-state").digest("hex");
const fingerprint = createHash("sha256").update("factory-contracts").digest("hex");
const frozencontracts = ["factory.new-project", "factory.step", "factory.mode-guard", "factory.guard", "gate_handoff"];
const probeLogPath = ".worktrees/01-factory/.factory/probes/01-factory.log";
type productgate = "thesis" | "requirements" | "architecture" | "wave-0";

const gateboundaries: Record<productgate, readonly string[]> = {
	thesis: ["recon"],
	requirements: ["requirements"],
	architecture: ["architecture"],
	"wave-0": ["taskgraph"],
};

class machinehalt extends Error {
	readonly payload: jsonvalue;

	constructor(reason: string, payload: jsonvalue = null) {
		super(reason);
		this.payload = payload;
	}
}

interface callrecord {
	kind: "hook" | "subprocess" | "breakpoint" | "task";
	key: string;
	input: jsonvalue;
}

interface factorysandbox {
	root: string;
	projectroot: string;
	skillsroot: string;
	store: orchestrationstore;
	engine: orchestrationengine;
}

interface contextoptions {
	preflight?: Record<string, jsonvalue>;
	step?: (input: Record<string, jsonvalue>, calls: callrecord[]) => Record<string, jsonvalue>;
	breakpoint?: (key: string, input: Record<string, jsonvalue>, calls: callrecord[]) => jsonvalue;
	task?: (key: string, input: Record<string, jsonvalue>, calls: callrecord[]) => jsonvalue;
}

function createskills(root: string): void {
	for (const relativepath of skillfiles) {
		const path = join(root, relativepath);
		mkdirSync(dirname(path), { recursive: true });
		const source = relativepath.endsWith(".json")
			? readFileSync(join(canonicalSkillsRoot, relativepath), "utf8")
			: relativepath;
		writeFileSync(path, source);
	}
}

async function opensandbox(): Promise<factorysandbox> {
	const root = mkdtempSync(join(tmpdir(), "omnipotence-factory-process-"));
	const projectroot = join(root, "project");
	const skillsroot = join(root, "skills");
	mkdirSync(projectroot, { recursive: true });
	createskills(skillsroot);
	const store = new orchestrationstore(join(root, "registry.sqlite"));
	const service = new blueprintservice(store, join(root, "installed"));
	service.install(sourcepath);
	const engine = new orchestrationengine(store);
	await loadactiveblueprints(store, engine);
	roots.push({ root, store });
	return { root, projectroot, skillsroot, store, engine };
}

function standardpreview(): Record<string, jsonvalue> {
	return {
		task_counts: { total: 1, per_wave: [{ index: 0, count: 1 }] },
		tier_histogram: { t1: 1, t2: 0, t3: 0, t4: 0 },
		widest_wave: { index: 0, count: 1 },
		maxConcurrency: 4,
		parallelism_ratio: 1,
		queued_serialization: { queued_tasks: 0, semantics: "none" },
		hotspots: frozencontracts.map((path) => ({ path, resolution_owner: "wave-0" })),
		barrier: { wait_for_all_results: true, semantics: "wait for all task results" },
		maxRuntimeMs: 1000,
		softRequestBudget: 100,
	};
}

function hashbytes(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}
function taskgraphdocument(projectroot: string): Record<string, jsonvalue> {
	const task = {
		id: "01-factory",
		wave: 0,
		kind: "contract",
		owns: ["fr-1", "nfr-1"],
		target: { files: frozencontracts, non_goals: [] },
		interface: frozencontracts.join("\n"),
		acceptance: ["every frozen contract is covered by wave 0"],
		test_budget: 1,
		cadence: "module-complete",
		worktree: ".worktrees/01-factory",
		branch: "task/01-factory",
		route: {
			shape: "build",
			tier: "t1",
			ambiguity: 0,
			blast: 0,
			reversibility: 1,
			escalate_to: "t2",
			agent: "builder",
			effort: "lo",
			fallback_agent: "builder",
			rationale: "one contract task owns the frozen interface set",
		},
		status: "pending",
	};
	return {
		schema_version: "1.0",
		project: { name: "factory-test", root: projectroot, requirements: ".factory/requirements.md", architecture: ".factory/architecture.md" },
		base_ref: "main",
		cadence: { runner: "bun test", smoke_command: "bun run smoke" },
		waves: [{ index: 0, goal: "freeze the factory contracts", contract: frozencontracts.join("\n"), integration_check: "bun test" }],
		hotspots: [],
		dispatch_preview: standardpreview(),
		tasks: [task],
	};
}

function phaseartifactrecords(projectroot: string, phase: string): Array<Record<string, jsonvalue>> {
	const files: Array<[string, "primary" | "human" | "agent"]> =
		phase === "requirements"
			? [[".factory/requirements.html", "human"], [".factory/requirements.md", "agent"]]
			: phase === "architecture"
				? [[".factory/architecture.html", "human"], [".factory/architecture.md", "agent"]]
				: phase === "taskgraph"
					? [[".factory/tasks.json", "primary"]]
					: [[`.factory/${phase === "discovery" ? "brief" : "recon"}.md`, "primary"]];
	return files.map(([path, role]) => {
		const absolute = join(projectroot, path);
		mkdirSync(dirname(absolute), { recursive: true });
		const bytes = Buffer.from(phase === "taskgraph" ? JSON.stringify(taskgraphdocument(projectroot)) : `factory ${phase} artifact`);
		writeFileSync(absolute, bytes);
		return { role, path, sha256: hashbytes(bytes) };
	});
}

function stateartifact(record: Record<string, jsonvalue>): Record<string, jsonvalue> {
	if (typeof record.path !== "string" || typeof record.sha256 !== "string") throw new TypeError("factory state artifact record is incomplete");
	return { path: record.path, sha256: record.sha256, approved: true };
}

function gateartifactrecords(projectroot: string, gate: string): Array<Record<string, jsonvalue>> {
	if (gate === "thesis") return [...phaseartifactrecords(projectroot, "discovery"), ...phaseartifactrecords(projectroot, "recon")];
	const phase = gate === "requirements" ? "requirements" : gate === "architecture" ? "architecture" : "taskgraph";
	return phaseartifactrecords(projectroot, phase);
}
function approvedgatesbefore(gate: string): Array<Record<string, jsonvalue>> {
	const productgates = ["thesis", "requirements", "architecture", "wave-0"];
	const index = productgates.indexOf(gate);
	if (index < 0) throw new Error(`unsupported gate ${gate}`);
	return productgates.slice(0, index).map((name) => ({
		gate: name,
		decision: "approved",
		decided_at: "2026-01-01T00:00:00.000Z",
		note: "approve",
	}));
}


function gatestateartifacts(projectroot: string, gate: string): Record<string, jsonvalue> {
	const [brief] = phaseartifactrecords(projectroot, "discovery");
	const [recon] = phaseartifactrecords(projectroot, "recon");
	if (!brief || !recon) throw new Error("expected thesis artifacts");
	const artifacts: Record<string, jsonvalue> = {
		brief: stateartifact(brief),
		recon: stateartifact(recon),
	};
	if (gate === "thesis") return artifacts;
	const requirements = phaseartifactrecords(projectroot, "requirements");
	if (requirements.length !== 2 || !requirements[0] || !requirements[1]) throw new Error("expected dual requirements artifacts");
	artifacts.requirements = { html: stateartifact(requirements[0]), md: stateartifact(requirements[1]) };
	if (gate === "requirements") return artifacts;
	const architecture = phaseartifactrecords(projectroot, "architecture");
	if (architecture.length !== 2 || !architecture[0] || !architecture[1]) throw new Error("expected dual architecture artifacts");
	artifacts.architecture = { html: stateartifact(architecture[0]), md: stateartifact(architecture[1]) };
	if (gate === "architecture") return artifacts;
	const [tasks] = phaseartifactrecords(projectroot, "taskgraph");
	if (!tasks) throw new Error("expected taskgraph artifact");
	artifacts.tasks = stateartifact(tasks);
	return artifacts;
}

function nativeStateroot(projectroot: string, overrides: Record<string, jsonvalue> = {}): Record<string, jsonvalue> {
	return {
		schema_version: "1.0",
		project: { id: "factory-test", root: projectroot },
		phase: "discovery",
		status: "active",
		updated_at: "2026-01-01T00:00:00.000Z",
		gates: [],
		artifacts: {},
		waves: [],
		blockers: [],
		...overrides,
	};
}

function nativeState(sandbox: factorysandbox, overrides: Record<string, jsonvalue> = {}): Record<string, jsonvalue> {
	return nativeStateroot(sandbox.projectroot, overrides);
}

function persistnativeStateroot(
	projectroot: string,
	overrides: Record<string, jsonvalue> = {},
): { path: string; sha256: string; bytes: Buffer } {
	const path = join(projectroot, ".factory", "state.json");
	mkdirSync(dirname(path), { recursive: true });
	const bytes = Buffer.from(JSON.stringify(nativeStateroot(projectroot, overrides)));
	writeFileSync(path, bytes);
	return { path, sha256: hashbytes(bytes), bytes };
}

function persistnativeState(
	sandbox: factorysandbox,
	overrides: Record<string, jsonvalue> = {},
): { path: string; sha256: string; bytes: Buffer } {
	return persistnativeStateroot(sandbox.projectroot, overrides);
}

function persisttaskartifactstate(sandbox: factorysandbox): { path: string; sha256: string; bytes: Buffer } {
	const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
	const bytes = readFileSync(tasksPath);
	return persistnativeState(sandbox, {
		phase: "execution",
		artifacts: { tasks: { path: ".factory/tasks.json", sha256: hashbytes(bytes), approved: true } },
	});
}

function persistgatestate(projectroot: string, gate: string): { path: string; sha256: string; bytes: Buffer } {
	const phase = gateboundaries[gate as productgate]?.[0];
	if (!phase) throw new Error(`unsupported gate ${gate}`);
	const artifacts = gatestateartifacts(projectroot, gate);
	if (gate === "wave-0") writeacceptedresultroot(projectroot);
	return persistnativeStateroot(projectroot, {
		phase,
		gates: approvedgatesbefore(gate),
		artifacts,
	});
}

async function postpending(
	sandbox: factorysandbox,
	waiting: { status: string; run: { id: string }; effects: Array<{ runid: string; id: string; fence: number; inputhash: string; key: string }> },
	value: jsonvalue,
) {
	if (waiting.status !== "waiting") throw new Error("expected a waiting engine result");
	const effect = waiting.effects[0];
	if (!effect) throw new Error("expected one pending effect");
	return sandbox.engine.posteffect({
		rootrunid: waiting.run.id,
		runid: effect.runid,
		effectid: effect.id,
		fence: effect.fence,
		inputhash: effect.inputhash,
		status: "ok",
		value,
	});
}
function resultCheckNames(): string[] {
	const schema = JSON.parse(readFileSync(join(canonicalSkillsRoot, "factory-waves/reference/result.schema.json"), "utf8")) as Record<string, unknown>;
	const defs = schema.$defs;
	if (!defs || typeof defs !== "object" || Array.isArray(defs)) throw new TypeError("result schema definitions are missing");
	const check = (defs as Record<string, unknown>).check;
	if (!check || typeof check !== "object" || Array.isArray(check)) throw new TypeError("result schema check definition is missing");
	const properties = (check as Record<string, unknown>).properties;
	if (!properties || typeof properties !== "object" || Array.isArray(properties)) throw new TypeError("result schema check properties are missing");
	const names = (properties as Record<string, unknown>).name;
	if (!names || typeof names !== "object" || Array.isArray(names) || !Array.isArray((names as Record<string, unknown>).enum)) throw new TypeError("result schema check names are missing");
	const values = (names as Record<string, unknown>).enum as unknown[];
	if (!values.every((value) => typeof value === "string")) throw new TypeError("result schema check names are invalid");
	return values as string[];
}
function acceptedresult(includeContributingFactors = false): Record<string, jsonvalue> {
	return {
		task_id: "01-factory",
		status: "complete",
		changed_files: ["src/factory.ts"],
		probe_log_path: probeLogPath,
		acceptance_results: [
			{ criterion: "acc-01", result: "pass", evidence: "observed" },
			{ criterion: "acc-23", result: "pass", evidence: "observed" },
		],
		commands_run: ["bun test"],
		tests_written: 1,
		tests_omitted: [],
		commit: "commit-0",
		blocker: null,
		verdict: "pass",
		failure_class: null,
		reason: "all checks pass",
		...(includeContributingFactors ? { contributing_factors: [{ factor: "contract defect", evidence: "optional context" }] } : {}),
		checks: resultCheckNames().map((name) => ({ name, result: "pass", evidence: `${name} observed` })),
	};
}

function writeacceptedresultroot(projectroot: string, includeContributingFactors = false): void {
	const path = join(projectroot, ".factory", "results", "01-factory.json");
	const probe = join(projectroot, probeLogPath);
	mkdirSync(dirname(probe), { recursive: true });
	writeFileSync(probe, "probe observed\n");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(acceptedresult(includeContributingFactors)));
}

function writeacceptedresult(sandbox: factorysandbox, includeContributingFactors = false): void {
	const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
	mkdirSync(dirname(tasksPath), { recursive: true });
	writeFileSync(tasksPath, JSON.stringify(taskgraphdocument(sandbox.projectroot)));
	writeacceptedresultroot(sandbox.projectroot, includeContributingFactors);
	persisttaskartifactstate(sandbox);
}
function authoritativeintegratedtasks(
	sandbox: factorysandbox,
	scenario: "duplicate-graph-id" | "cross-wave" | "omitted-wave" | undefined = undefined,
): { tasksHash: string; sameWave: string[] } {
	const taskIds = scenario === undefined ? ["01-factory", "02-factory"] : ["01-factory", "02-factory", "03-factory"];
	const base = taskgraphdocument(sandbox.projectroot);
	const sourceTask = (base.tasks as Array<Record<string, jsonvalue>>)[0];
	if (!sourceTask) throw new Error("expected a task graph fixture");
	const tasks = taskIds.map((id, index) => ({
		...sourceTask,
		id,
		wave: index < 2 ? 0 : 1,
		owns: index === 0 ? ["fr-1", "nfr-1"] : index === 1 ? ["ad-1"] : ["ad-2"],
		target: { files: [`src/${id}.ts`], non_goals: [] },
		worktree: `.worktrees/${id}`,
		branch: `task/${id}`,
		status: "accepted",
	}));
	const graphTasks = scenario === "duplicate-graph-id"
		? tasks.map((task, index) => index === 2 ? { ...task, id: "01-factory" } : task)
		: tasks;
	const graph = {
		...base,
		waves: scenario === undefined
			? [{ index: 0, goal: "integrate the same-wave tasks", contract: "freeze the factory contracts", integration_check: "bun test" }]
			: [
				{ index: 0, goal: "integrate the same-wave tasks", contract: "freeze the factory contracts", integration_check: "bun test" },
				{ index: 1, goal: "integrate the next wave", contract: "integrate the next wave", integration_check: "bun test" },
			],
		dispatch_preview: {
			task_counts: {
				total: taskIds.length,
				per_wave: scenario === undefined ? [{ index: 0, count: 2 }] : [{ index: 0, count: 2 }, { index: 1, count: 1 }],
			},
			tier_histogram: { t1: taskIds.length, t2: 0, t3: 0, t4: 0 },
			widest_wave: { index: 0, count: 2 },
			maxConcurrency: 4,
			parallelism_ratio: 1,
			queued_serialization: { queued_tasks: 0, semantics: "none" },
			hotspots: [],
			barrier: { wait_for_all_results: true, semantics: "wait for all task results" },
			maxRuntimeMs: 1000,
			softRequestBudget: 100,
		},
		tasks: graphTasks,
	};
	const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
	mkdirSync(dirname(tasksPath), { recursive: true });
	writeFileSync(tasksPath, JSON.stringify(graph));
	for (const id of taskIds) {
		const probe = join(sandbox.projectroot, ".worktrees", id, ".factory", "probes", `${id}.log`);
		mkdirSync(dirname(probe), { recursive: true });
		writeFileSync(probe, `probe ${id}\n`);
		writeFileSync(join(sandbox.projectroot, ".factory", "results", `${id}.json`), JSON.stringify({
			...acceptedresult(),
			task_id: id,
			changed_files: [`src/${id}.ts`],
			probe_log_path: `.worktrees/${id}/.factory/probes/${id}.log`,
		}));
	}
	return { tasksHash: hashbytes(readFileSync(tasksPath)), sameWave: taskIds.slice(0, 2) };
}

const finishedPaths = [
	[".factory/evidence/finish/release.json", "release"],
	[".factory/evidence/finish/smoke.json", "smoke"],
	[".factory/evidence/finish/primary-journey.json", "primary-journey"],
	[".factory/evidence/finish/critical-failure.json", "critical-failure"],
	[".factory/evidence/finish/traceability.json", "fr-nfr-traceability"],
] as const;

type finishdefect = "missing" | "hash" | "kind" | "traceability" | "smoke-command" | "merged-commit" | "release-command" | "release-observation" | "smoke-observation";

function finishartifactsroot(projectroot: string, defect?: finishdefect): Array<Record<string, jsonvalue>> {
	const records: Record<string, Record<string, jsonvalue>> = {
		release: { kind: "release", result: "pass", command: "bun test", observation: "release passed", merged_commit: "merge-0" },
		smoke: { kind: "smoke", result: "pass", command: "bun run smoke", observation: "one smoke invocation passed" },
		"primary-journey": { kind: "primary-journey", result: "pass", command: "bun run journey", observation: "primary journey passed", steps: ["start", "complete"] },
		"critical-failure": { kind: "critical-failure", result: "pass", command: "bun run failure", observation: "failure path passed", failure_path: "invalid input", expected_failure: "typed blocker" },
		"fr-nfr-traceability": {
			kind: "fr-nfr-traceability",
			result: "pass",
			command: "trace requirements",
			observation: "all requirements mapped",
			requirements: [{ id: "fr-1", task_id: "01-factory" }, { id: "nfr-1", task_id: "01-factory" }],
		},
	};
	if (defect === "kind") records.release = { ...records.release, kind: "smoke" };
	if (defect === "traceability") records["fr-nfr-traceability"] = { ...records["fr-nfr-traceability"], requirements: [{ id: "fr-1", task_id: "01-factory" }] };
	if (defect === "smoke-command") records.smoke = { ...records.smoke, command: "bun run wrong-smoke" };
	if (defect === "merged-commit") records.release = { ...records.release, merged_commit: "merge-wrong" };
	if (defect === "release-command") delete records.release.command;
	if (defect === "release-observation") delete records.release.observation;
	if (defect === "smoke-observation") delete records.smoke.observation;
	const tasksPath = join(projectroot, ".factory", "tasks.json");
	mkdirSync(dirname(tasksPath), { recursive: true });
	writeFileSync(tasksPath, JSON.stringify(taskgraphdocument(projectroot)));
	writeacceptedresultroot(projectroot);
	const tasksHash = hashbytes(readFileSync(tasksPath));
	persistnativeStateroot(projectroot, {
		phase: "finish",
		status: "complete",
		gates: [
			...approvedgatesbefore("wave-0"),
			{ gate: "wave-0", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
		],
		artifacts: { tasks: { path: ".factory/tasks.json", sha256: tasksHash, approved: true } },
		waves: [{
			index: 0,
			status: "integrated",
			task_ids: ["01-factory"],
			dispatched_at: "2026-01-01T00:00:00.000Z",
			merge_commit: "merge-0",
			integration_result: "integrated",
			review_result: "passed",
			conflicts_resolved: [],
		}],
	});
	const entries: Array<Record<string, jsonvalue>> = [];
	for (const [path, kind] of finishedPaths) {
		const absolute = join(projectroot, path);
		mkdirSync(dirname(absolute), { recursive: true });
		if (!(defect === "missing" && kind === "smoke")) writeFileSync(absolute, JSON.stringify(records[kind]));
		const hash = defect === "hash" && kind === "release"
			? createHash("sha256").update("wrong").digest("hex")
			: existsSync(absolute) ? hashbytes(readFileSync(absolute)) : hashbytes("missing");
		entries.push({ role: "agent", path, sha256: hash });
	}
	return entries;
}

function finishartifacts(sandbox: factorysandbox, defect?: finishdefect): Array<Record<string, jsonvalue>> {
	return finishartifactsroot(sandbox.projectroot, defect);
}

function schemaissue(schema: Record<string, unknown>, value: unknown, path: string): string | null {
	if (Object.hasOwn(schema, "const") && schema.const !== value) return `${path}: expected const`;
	if (Array.isArray(schema.enum) && !schema.enum.some((entry) => entry === value)) return `${path}: unexpected enum value`;
	const type = schema.type;
	if (Array.isArray(type)) {
		if (type.some((candidate) => schemaissue({ ...schema, type: candidate }, value, path) === null)) return null;
		return `${path}: expected one of ${type.join(", ")}`;
	}
	if (type === "object") {
		if (!value || typeof value !== "object" || Array.isArray(value)) return `${path}: expected object`;
		const record = value as Record<string, unknown>;
		for (const required of Array.isArray(schema.required) ? schema.required : []) {
			if (typeof required === "string" && !Object.hasOwn(record, required)) return `${path}.${required}: required`;
		}
		const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
			? schema.properties as Record<string, Record<string, unknown>>
			: {};
		for (const [key, entry] of Object.entries(record)) {
			const child = properties[key];
			if (!child) {
				if (schema.additionalProperties === false) return `${path}.${key}: undeclared`;
				continue;
			}
			const issue = schemaissue(child, entry, `${path}.${key}`);
			if (issue) return issue;
		}
		return null;
	}
	if (type === "array") {
		if (!Array.isArray(value)) return `${path}: expected array`;
		if (typeof schema.minItems === "number" && value.length < schema.minItems) return `${path}: below minItems`;
		if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${path}: above maxItems`;
		if (schema.uniqueItems === true && new Set(value.map((entry) => JSON.stringify(entry))).size !== value.length) return `${path}: duplicate item`;
		if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
			for (const [index, entry] of value.entries()) {
				const issue = schemaissue(schema.items as Record<string, unknown>, entry, `${path}[${index}]`);
				if (issue) return issue;
			}
		}
		return null;
	}
	if (type === "string") {
		if (typeof value !== "string") return `${path}: expected string`;
		if (typeof schema.minLength === "number" && value.length < schema.minLength) return `${path}: below minLength`;
		if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return `${path}: above maxLength`;
		if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) return `${path}: pattern mismatch`;
		return null;
	}
	if (type === "integer") {
		if (typeof value !== "number" || !Number.isInteger(value)) return `${path}: expected integer`;
	} else if (type === "number") {
		if (typeof value !== "number" || !Number.isFinite(value)) return `${path}: expected number`;
	} else if (type === "boolean") {
		if (typeof value !== "boolean") return `${path}: expected boolean`;
	} else if (type === "null") {
		if (value !== null) return `${path}: expected null`;
	}
	if (typeof schema.minimum === "number" && typeof value === "number" && value < schema.minimum) return `${path}: below minimum`;
	if (typeof schema.maximum === "number" && typeof value === "number" && value > schema.maximum) return `${path}: above maximum`;
	return null;
}

function assertschema(schema: Record<string, unknown>, value: unknown, path: string): void {
	const issue = schemaissue(schema, value, path);
	if (issue) throw new TypeError(issue);
}

function stepoutput(input: Record<string, jsonvalue>, extra: Record<string, jsonvalue> = {}): Record<string, jsonvalue> {
	const action = String(input.action);
	const phase = String(input.expectedPhase);
	const payload = input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
		? input.payload as Record<string, jsonvalue>
		: {};
	const affectedPhase = typeof payload.affectedPhase === "string" ? payload.affectedPhase : null;
	const entry = payload.entry && typeof payload.entry === "object" && !Array.isArray(payload.entry)
		? payload.entry as Record<string, jsonvalue>
		: {};
	const statePath = join(String(input.projectRoot), ".factory", "state.json");
	let gateRecordStateSha256: string | null = null;
	if (action === "gate-record") {
		const gate = typeof payload.gate === "string" ? payload.gate : null;
		const decision = typeof payload.decision === "string" ? payload.decision : null;
		const response = typeof payload.response === "string" ? payload.response : null;
		if (gate && decision && response && existsSync(statePath)) {
			payload.note = response;
			const current = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, jsonvalue>;
			const gates = Array.isArray(current.gates) ? current.gates.slice() : [];
			let latestIndex = -1;
			for (const [index, value] of gates.entries()) {
				if (value && typeof value === "object" && !Array.isArray(value) && (value as Record<string, jsonvalue>).gate === gate) latestIndex = index;
			}
			const previous = latestIndex >= 0 && gates[latestIndex] && typeof gates[latestIndex] === "object" && !Array.isArray(gates[latestIndex])
				? gates[latestIndex] as Record<string, jsonvalue>
				: {};
			const record = {
				...previous,
				gate,
				decision,
				decided_at: typeof previous.decided_at === "string" ? previous.decided_at : "2026-01-01T00:00:00.000Z",
				note: response,
			};
			if (latestIndex >= 0) gates[latestIndex] = record;
			else gates.push(record);
			const bytes = Buffer.from(JSON.stringify({ ...current, gates }));
			writeFileSync(statePath, bytes);
			gateRecordStateSha256 = hashbytes(bytes);
		}
	}
	const evidence = extra.artifacts === undefined
		? action === "finish" || (action === "verify" && affectedPhase === null)
			? finishartifactsroot(String(input.projectRoot))
			: action === "bootstrap" && entry.kind === "final-requirements"
				? phaseartifactrecords(String(input.projectRoot), "requirements")
				: ["discovery", "recon", "requirements", "architecture", "taskgraph"].includes(action)
					? phaseartifactrecords(String(input.projectRoot), action)
					: []
		: [];
	const output: Record<string, jsonvalue> = {
		action,
		outcome: "complete",
		phase,
		status: "complete",
		stateSha256: typeof input.expectedStateSha256 === "string" ? input.expectedStateSha256 : statehash,
		artifacts: evidence,
		...extra,
	};
	if (gateRecordStateSha256 !== null) output.stateSha256 = gateRecordStateSha256;
	if (action === "gate-present") {
		const gate = String(payload.gate);
		const persisted = persistgatestate(String(input.projectRoot), gate);
		const checkedArtifacts = gateartifactrecords(String(input.projectRoot), gate);
		output.stateSha256 = persisted.sha256;
		output.artifacts = checkedArtifacts;
		const presentation = [`gate ${gate}`];
		if (gate === "wave-0") for (const contract of frozencontracts) presentation.push(`frozen-contract coverage: ${contract} -> 01-factory`);
		output.gate_handoff = { gate, presentation, warnings: [] };
		output.gate_control = {
			gate,
			checkedArtifacts,
			allowedDecisions: ["approved", "rejected", "revised", "stopped", "pivoted"],
			invalidationBoundary: [...gateboundaries[gate as productgate]],
			...(gate === "wave-0" ? { dispatch_preview: standardpreview() } : {}),
		};
	}
	if (action === "wave") {
		const index = Number((input.payload as Record<string, jsonvalue>).index);
		output.wave = {
			index,
			status: "integrated",
			task_ids: ["01-factory"],
			dispatched_at: "2026-01-01T00:00:00.000Z",
			merge_commit: "merge-0",
			integration_result: "integrated",
			review_result: "passed",
			conflicts_resolved: [],
		};
	}
	if ((action === "finish" || (action === "verify" && affectedPhase === null)) && existsSync(statePath)) {
		const current = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, jsonvalue>;
		if (!Array.isArray(current.waves) || current.waves.length === 0) {
			const bytes = Buffer.from(JSON.stringify({
				...current,
				waves: [{
					index: 0,
					status: "integrated",
					task_ids: ["01-factory"],
					dispatched_at: "2026-01-01T00:00:00.000Z",
					merge_commit: "merge-0",
					integration_result: "integrated",
					review_result: "passed",
					conflicts_resolved: [],
				}],
			}));
			writeFileSync(statePath, bytes);
		}
	}
	if ((action === "finish" || (action === "verify" && affectedPhase === null)) && existsSync(statePath)) {
		output.stateSha256 = hashbytes(readFileSync(statePath));
	}
	return output;
}

function makejson(value: unknown): jsonvalue {
	return jsonvalueof(value, "factory test value");
}

function fakecontext(options: contextoptions = {}): { context: processcontext; calls: callrecord[] } {
	const calls: callrecord[] = [];
	const context: processcontext = {
		runid: "root-run",
		parent: null,
		profile: { schema: 1 },
		async parallel(_key, requests) {
			return requests.map(() => ({}));
		},
		async sleep() { },
		async hook(key, _hookid, input) {
			calls.push({ kind: "hook", key, input });
			return makejson(options.preflight ?? {
				contractFingerprint: fingerprint,
				stateSha256: null,
				state: null,
				artifacts: [],
			});
		},
		async subprocess(key, _processid, input) {
			calls.push({ kind: "subprocess", key, input });
			return makejson(options.step?.(input as Record<string, jsonvalue>, calls) ?? stepoutput(input as Record<string, jsonvalue>));
		},
		async breakpoint(key, input) {
			calls.push({ kind: "breakpoint", key, input });
			return options.breakpoint?.(key, input as Record<string, jsonvalue>, calls) ?? "approve";
		},
		async task(key, input) {
			calls.push({ kind: "task", key, input });
			const riskRequest = input.riskRequest;
			return options.task?.(key, input as Record<string, jsonvalue>, calls) ?? (riskRequest === undefined ? { approved: true } : { approved: true, request: riskRequest });
		},
		halt(reason, payload = null): never {
			throw new machinehalt(reason, makejson(payload));
		},
	};
	return { context, calls };
}


function processinput(
	sandbox: factorysandbox,
	kind: "rough-idea" | "spec" | "final-requirements" | "resume" | "restart",
	value?: string,
): Record<string, jsonvalue> {
	return {
		projectRoot: sandbox.projectroot,
		factorySkillsRoot: sandbox.skillsroot,
		entry: { kind, value: value ?? (kind === "final-requirements" || kind === "restart" ? "requirements" : "idea") },
	};
}

function factorystepinput(sandbox: factorysandbox, rootrunid: string, effectkey: string): Record<string, jsonvalue> {
	return {
		action: "bootstrap",
		projectRoot: sandbox.projectroot,
		rootRunId: rootrunid,
		effectKey: effectkey,
		expectedStateSha256: null,
		expectedPhase: "discovery",
		contractFingerprint: fingerprint,
		payload: { entry: { kind: "rough-idea", value: "idea" }, factorySkillsRoot: sandbox.skillsroot },
	};
}

function factorystepchildrunid(rootrunid: string, effectkey: string, input: Record<string, jsonvalue>): string {
	const digest = createHash("sha256")
		.update(`${rootrunid}\n${effectkey}\nfactory.step\n1.0.0\n${JSON.stringify(input)}`)
		.digest("hex");
	return `child-${digest.slice(0, 32)}`;
}

function restartrisk(projectroot: string, destination: string): Record<string, jsonvalue> {
	return {
		id: "restart-move",
		actionKind: "restart-move",
		target: destination,
		parameters: { source: join(projectroot, ".factory"), destination, collision: "reject" },
		reason: "archive the prior factory state",
	};
}

function processfor(sandbox: factorysandbox) {
	return sandbox.engine.resolveprocess("factory.new-project", "1.0.0", {
		name: "factory-workflow",
		version: "1.0.0",
	});
}

function gateoutput(input: Record<string, jsonvalue>): Record<string, jsonvalue> {
	return stepoutput(input);
}

function stateentry(sandbox: factorysandbox, overrides: Record<string, jsonvalue> = {}): Record<string, jsonvalue> {
	return {
		schema_version: "1.0",
		project: { id: "factory-test", root: sandbox.projectroot },
		phase: "execution",
		status: "active",
		updated_at: "2026-01-01T00:00:00.000Z",
		gates: [
			{ gate: "thesis", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
			{ gate: "requirements", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
			{ gate: "architecture", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
			{ gate: "wave-0", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
		],
		artifacts: { tasks: { path: ".factory/tasks.json", sha256: statehash, approved: true } },
		waves: [{
			index: 0,
			status: "integrated",
			task_ids: ["01-factory"],
			dispatched_at: "2026-01-01T00:00:00.000Z",
			merge_commit: "merge-0",
			integration_result: "integrated",
			review_result: "passed",
			conflicts_resolved: [],
		}],
		blockers: [],
		...overrides,
	};
}

afterEach(() => {
	for (const { root, store } of roots.splice(0)) {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

describe("factory process boundaries", () => {
	test("plan exposes only the preflight effect before its predecessor resolves", async () => {
		const sandbox = await opensandbox();
		const result = await sandbox.engine.start({
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			sessionid: null,
			mode: "plan",
			input: makejson(processinput(sandbox, "rough-idea")),
		});
		expect(result.status).toBe("completed");
		if (result.status !== "completed") return;
		expect(result.output).toEqual({
			effects: [{ key: "preflight/contracts", kind: "hook", input: expect.anything() }],
		});
	});
	test("root and step json boundaries reject sparse arrays", async () => {
		const sandbox = await opensandbox();
		const sparse: unknown[] = [];
		sparse.length = 1;
		await expect(sandbox.engine.start({
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			sessionid: null,
			mode: "babysit",
			input: {
				projectRoot: sandbox.projectroot,
				factorySkillsRoot: sandbox.skillsroot,
				entry: { kind: "rough-idea", value: sparse },
			} as never,
		})).rejects.toThrow();
		await expect(sandbox.engine.start({
			runid: "sparse-step",
			processid: "factory.step",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			sessionid: null,
			mode: "babysit",
			input: {
				action: "bootstrap",
				projectRoot: sandbox.projectroot,
				rootRunId: "root-run",
				effectKey: "bootstrap/state",
				expectedStateSha256: null,
				expectedPhase: "discovery",
				contractFingerprint: fingerprint,
				payload: sparse,
			} as never,
		})).rejects.toThrow();
	});
	test("real engine resolves preflight before bootstrap pending and replays root inputs unchanged", async () => {
		const sandbox = await opensandbox();
		const first = await sandbox.engine.start({
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			sessionid: null,
			mode: "babysit",
			input: makejson(processinput(sandbox, "rough-idea")),
		});

		expect(first.status).toBe("waiting");
		if (first.status !== "waiting") return;
		expect(sandbox.store.geteffectbykey(first.run.id, "preflight/contracts")?.status).toBe("resolved_ok");
		expect(first.effects.map((effect) => effect.key)).toEqual(["bootstrap/state"]);
		expect(first.effects[0]?.kind).toBe("task");
		expect(first.effects[0]?.input).toMatchObject({
			rootRunId: first.run.id,
			parentEffectKey: "bootstrap/state",
			effectKey: "bootstrap/state",
			childRunId: first.effects[0]?.runid,
		});
		const before = sandbox.store.listeffects(first.run.id).map((effect) => ({ key: effect.key, input: effect.input }));
		const replay = await sandbox.engine.resume(first.run.id);
		expect(replay.status).toBe("waiting");
		if (replay.status !== "waiting") return;
		expect(replay.effects.map((effect) => ({ key: effect.key, input: effect.input }))).toEqual(
			first.effects.map((effect) => ({ key: effect.key, input: effect.input })),
		);
		expect(sandbox.store.listeffects(first.run.id).map((effect) => ({ key: effect.key, input: effect.input }))).toEqual(before);
		expect(before.map((effect) => effect.key)).toEqual(["preflight/contracts", "bootstrap/state"]);
	});
	test("root-created factory step reaches its agent task with exact native parent metadata and replay binding", async () => {
		const sandbox = await opensandbox();
		const first = await sandbox.engine.start({
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			sessionid: null,
			mode: "babysit",
			input: makejson(processinput(sandbox, "rough-idea")),
		});
		expect(first.status).toBe("waiting");
		if (first.status !== "waiting") return;
		const task = first.effects[0];
		expect(task?.kind).toBe("task");
		expect(task?.key).toBe("bootstrap/state");
		if (!task) return;
		const parent = sandbox.store.geteffectbykey(first.run.id, "bootstrap/state");
		const parentinput = parent?.input && typeof parent.input === "object" && !Array.isArray(parent.input)
			? (parent.input as Record<string, jsonvalue>).input
			: null;
		const persistedstepinput = parentinput && typeof parentinput === "object" && !Array.isArray(parentinput)
			? (parentinput as Record<string, jsonvalue>)
			: null;
		const derivedfingerprint = persistedstepinput?.contractFingerprint;
		expect(derivedfingerprint).toMatch(/^[a-f0-9]{64}$/);
		expect(parent).toMatchObject({
			kind: "subprocess",
			input: {
				processid: "factory.step",
				processversion: "1.0.0",
				blueprintname: "factory-workflow",
				blueprintversion: "1.0.0",
				childrunid: task.runid,
				input: {
					rootRunId: first.run.id,
					effectKey: "bootstrap/state",
					action: "bootstrap",
					expectedPhase: "discovery",
					expectedStateSha256: null,
					contractFingerprint: derivedfingerprint,
				},
			},
		});
		expect(task.input).toEqual({
			projectRoot: sandbox.projectroot,
			factorySkillsRoot: sandbox.skillsroot,
			rootRunId: first.run.id,
			parentEffectKey: "bootstrap/state",
			childRunId: task.runid,
			effectKey: "bootstrap/state",
			expectedStateSha256: null,
			stateHash: null,
			expectedPhase: "discovery",
			contractFingerprint: derivedfingerprint,
			fingerprint: derivedfingerprint,
			action: "bootstrap",
			payload: { entry: { kind: "rough-idea", value: "idea" }, factorySkillsRoot: sandbox.skillsroot },
			stepInput: parentinput,
		});
		const before = sandbox.store.listeffects(first.run.id).map((effect) => ({ key: effect.key, input: effect.input }));
		const replay = await sandbox.engine.resume(first.run.id);
		expect(replay.status).toBe("waiting");
		if (replay.status !== "waiting") return;
		expect(replay.effects.map((effect) => ({ runid: effect.runid, key: effect.key, input: effect.input }))).toEqual([
			{ runid: task.runid, key: task.key, input: task.input },
		]);
		expect(sandbox.store.geteffectbykey(first.run.id, "bootstrap/state")?.input).toEqual(parent?.input);
		expect(sandbox.store.listeffects(first.run.id).map((effect) => ({ key: effect.key, input: effect.input }))).toEqual(before);
	});

	test("direct factory step spoof fails before any agent task effect", async () => {
		const sandbox = await opensandbox();
		const rootrunid = "spoof-root";
		const effectkey = "bootstrap/state";
		const input = factorystepinput(sandbox, rootrunid, effectkey);
		const childrunid = factorystepchildrunid(rootrunid, effectkey, input);
		const result = await sandbox.engine.start({
			runid: childrunid,
			processid: "factory.step",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			sessionid: null,
			mode: "babysit",
			input: makejson(input),
		});
		expect(result.status).toBe("failed");
		if (result.status !== "failed") return;
		expect(result.error).toContain("parent");
		expect(sandbox.store.listeffects(childrunid)).toEqual([]);
	});


	test("replay regenerates the same process order and inputs", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const first = fakecontext();
		const second = fakecontext();
		const input = processinput(sandbox, "rough-idea");
		const firstoutput = await process.run(first.context, makejson(input));
		const secondoutput = await process.run(second.context, makejson(input));
		expect(secondoutput).toEqual(firstoutput);
		expect(second.calls.map((call) => ({ kind: call.kind, key: call.key, input: call.input }))).toEqual(
			first.calls.map((call) => ({ kind: call.kind, key: call.key, input: call.input })),
		);
		expect(first.calls.map((call) => call.key)).toEqual([
			"preflight/contracts",
			"bootstrap/state",
			"phase/discovery/attempt/0",
			"phase/recon/attempt/0",
			"phase/thesis/attempt/0",
			"gate/thesis/decision/0",
			"gate/thesis/record/0",
			"phase/requirements/attempt/0",
			"phase/requirements/attempt/1",
			"gate/requirements/decision/0",
			"gate/requirements/record/0",
			"phase/architecture/attempt/0",
			"phase/architecture/attempt/1",
			"gate/architecture/decision/0",
			"gate/architecture/record/0",
			"phase/taskgraph/attempt/0",
			"phase/taskgraph/attempt/1",
			"gate/wave-0/decision/0",
			"gate/wave-0/record/0",
			"repository/init",
			"wave/0",
			"finish/verify",
			"finish/verify/attempt/1",
		]);
	});

	test("bootstrap is the only new-entry state boundary and entry kinds route correctly", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		for (const kind of ["rough-idea", "spec", "final-requirements"] as const) {
			const { context, calls } = fakecontext();
			const output = await process.run(context, makejson(processinput(sandbox, kind)));
			expect(output).toMatchObject({ status: "complete", projectRoot: sandbox.projectroot });
			expect(calls.filter((call) => call.key === "bootstrap/state")).toHaveLength(1);
			expect(calls.findIndex((call) => call.key === "bootstrap/state")).toBe(1);
			if (kind === "final-requirements") expect(output).toMatchObject({ completedGate: "requirements" });
		}
	});

	test("resume and restart reject a missing factory state", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		for (const kind of ["resume", "restart"] as const) {
			const { context } = fakecontext();
			await expect(process.run(context, makejson(processinput(sandbox, kind)))).rejects.toThrow(`${kind} requires existing schema-valid factory state`);
		}
	});
	test("restart denial never archives or bootstraps over the prior state", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const written = persistnativeState(sandbox);
		const snapshot = stateentry(sandbox);
		const { context, calls } = fakecontext({
			preflight: { contractFingerprint: fingerprint, stateSha256: written.sha256, state: snapshot, artifacts: [] },
			step(input) {
				if (input.action === "restart-prepare") {
					return stepoutput(input, {
						outcome: "needs-risk-approval",
						status: "awaiting-approval",
						riskRequest: restartrisk(sandbox.projectroot, join(sandbox.projectroot, ".factory-archive", "2026-01-01T00-00-00.000Z")),
					});
				}
				return stepoutput(input);
			},
			task(key, input) {
				expect(key).toBe("risk/restart-move/attempt/0");
				return { approved: false, request: input.riskRequest ?? null };
			},
		});
		await expect(process.run(context, makejson(processinput(sandbox, "restart")))).rejects.toThrow("risk action restart-move was denied");
		expect(calls.some((call) => call.key === "bootstrap/state")).toBe(false);
		expect(existsSync(written.path)).toBe(true);
		expect(readFileSync(written.path)).toEqual(written.bytes);
	});
	test("approved restart move removes old state before bootstrap can become pending", async () => {
		const sandbox = await opensandbox();
		const written = persistnativeState(sandbox);
		const extraPath = join(sandbox.projectroot, ".factory", "nested", "extra.txt");
		mkdirSync(dirname(extraPath), { recursive: true });
		const extraBytes = Buffer.from("extra restart evidence");
		writeFileSync(extraPath, extraBytes);
		const first = await sandbox.engine.start({
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			sessionid: null,
			mode: "babysit",
			input: makejson(processinput(sandbox, "restart")),
		});
		expect(first.status).toBe("waiting");
		if (first.status !== "waiting") return;
		expect(first.effects.map((effect) => effect.key)).toEqual(["phase/finish/attempt/0"]);
		const archive = join(sandbox.projectroot, ".factory-archive", "2026-01-01T00-00-00.000Z");
		const prepared = stepoutput(first.effects[0]?.input as Record<string, jsonvalue>, {
			stateSha256: written.sha256,
			outcome: "needs-risk-approval",
			status: "awaiting-approval",
			riskRequest: restartrisk(sandbox.projectroot, archive),
		});
		expect(prepared.riskRequest).toEqual({
			id: "restart-move",
			actionKind: "restart-move",
			target: archive,
			parameters: { source: join(sandbox.projectroot, ".factory"), destination: archive, collision: "reject" },
			reason: "archive the prior factory state",
		});
		const second = await postpending(sandbox, first, prepared);
		expect(second.status).toBe("waiting");
		if (second.status !== "waiting") return;
		expect(second.effects.map((effect) => effect.key)).toEqual(["risk/restart-move/attempt/0"]);
		const riskInput = second.effects[0]?.input as Record<string, jsonvalue>;
		const manifest = riskInput.restartTreeManifest;
		expect(Array.isArray(manifest)).toBe(true);
		if (!Array.isArray(manifest)) return;
		const manifestPaths = manifest.map((entry) => (entry as Record<string, jsonvalue>).path);
		expect(manifest.every((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
			const record = entry as Record<string, jsonvalue>;
			return typeof record.path === "string" && typeof record.kind === "string" && ["directory", "file"].includes(record.kind) && typeof record.sha256 === "string" && /^[a-f0-9]{64}$/.test(record.sha256);
		})).toBe(true);
		expect(manifestPaths.every((path) => typeof path === "string" && !path.startsWith("/"))).toBe(true);
		expect(manifestPaths.some((path) => typeof path === "string" && path.endsWith("nested/extra.txt"))).toBe(true);
		expect(manifestPaths).toEqual([...manifestPaths].sort());
		const riskRequest = riskInput.riskRequest as Record<string, jsonvalue>;
		expect(riskRequest).toMatchObject({
			id: "restart-move",
			actionKind: "restart-move",
			target: archive,
			parameters: {
				source: join(sandbox.projectroot, ".factory"),
				destination: archive,
				collision: "reject",
				treeManifest: manifest,
			},
		});
		const riskParameters = riskRequest.parameters as Record<string, jsonvalue>;
		expect(JSON.stringify(riskParameters.treeManifest)).toBe(JSON.stringify(manifest));
		const riskReplay = await sandbox.engine.resume(second.run.id);
		expect(riskReplay.status).toBe("waiting");
		if (riskReplay.status !== "waiting") return;
		expect(riskReplay.effects[0]?.input).toEqual(riskInput);
		const destination = join(archive, "state.json");
		mkdirSync(dirname(archive), { recursive: true });
		renameSync(join(sandbox.projectroot, ".factory"), archive);
		expect(readFileSync(join(archive, "nested", "extra.txt"))).toEqual(extraBytes);
		expect(existsSync(join(sandbox.projectroot, ".factory"))).toBe(false);
		expect(readFileSync(destination)).toEqual(written.bytes);
		const third = await postpending(sandbox, second, {
			approved: true,
			request: riskRequest,
			collision: false,
			moved: true,
			source: join(sandbox.projectroot, ".factory"),
			destination: archive,
		});
		expect(existsSync(written.path)).toBe(false);
		expect(readFileSync(destination)).toEqual(written.bytes);
		expect(third.status).toBe("waiting");
		if (third.status !== "waiting") return;
		expect(third.effects.map((effect) => effect.key)).toEqual(["bootstrap/state"]);
		const restartBefore = sandbox.store.listeffects(third.run.id).map((effect) => ({ key: effect.key, input: effect.input }));
		const replay = await sandbox.engine.resume(third.run.id);
		expect(replay.status).toBe("waiting");
		if (replay.status !== "waiting") return;
		expect(replay.effects.map((effect) => ({ runid: effect.runid, key: effect.key, input: effect.input }))).toEqual(
			third.effects.map((effect) => ({ runid: effect.runid, key: effect.key, input: effect.input })),
		);
		expect(sandbox.store.listeffects(third.run.id).map((effect) => ({ key: effect.key, input: effect.input }))).toEqual(restartBefore);
	});

	test("restart destination collision denies the move and preserves both byte streams", async () => {
		const sandbox = await opensandbox();
		const written = persistnativeState(sandbox);
		const archive = join(sandbox.projectroot, ".factory-archive", "2026-01-01T00-00-00.000Z");
		const destination = join(archive, "state.json");
		const destinationbytes = Buffer.from("existing archive");
		mkdirSync(archive, { recursive: true });
		writeFileSync(destination, destinationbytes);
		const first = await sandbox.engine.start({
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			sessionid: null,
			mode: "babysit",
			input: makejson(processinput(sandbox, "restart")),
		});
		expect(first.status).toBe("waiting");
		if (first.status !== "waiting") return;
		const prepared = stepoutput(first.effects[0]?.input as Record<string, jsonvalue>, {
			stateSha256: written.sha256,
			outcome: "needs-risk-approval",
			status: "awaiting-approval",
			riskRequest: restartrisk(sandbox.projectroot, archive),
		});
		const result = await postpending(sandbox, first, prepared);
		expect(result.status).toBe("failed");
		expect(readFileSync(written.path)).toEqual(written.bytes);
		expect(readFileSync(destination)).toEqual(destinationbytes);
		const rootEffects = sandbox.store.listeffects(first.run.id);
		expect(rootEffects.some((effect) => effect.key === "bootstrap/state")).toBe(false);
		expect(rootEffects.some((effect) => effect.key.startsWith("risk/"))).toBe(false);
		const childRunId = first.effects[0]?.runid;
		if (childRunId) {
			const childEffects = sandbox.store.listeffects(childRunId);
			expect(childEffects.some((effect) => effect.key === "bootstrap/state")).toBe(false);
			expect(childEffects.some((effect) => effect.key.startsWith("risk/"))).toBe(false);
		}
	});
	test("restart rejects symlink, dangling, and partial tree moves", async () => {
		for (const scenario of ["symlink", "dangling", "partial"] as const) {
			const sandbox = await opensandbox();
			const written = persistnativeState(sandbox);
			const archive = join(sandbox.projectroot, ".factory-archive", "2026-01-01T00-00-00.000Z");
			const extra = join(sandbox.projectroot, ".factory", "nested", "extra.txt");
			mkdirSync(dirname(extra), { recursive: true });
			writeFileSync(extra, "restart extra");
			if (scenario === "symlink") {
				const outside = join(sandbox.root, "outside.txt");
				writeFileSync(outside, "outside");
				symlinkSync(outside, join(sandbox.projectroot, ".factory", "linked.txt"));
			}
			if (scenario === "dangling") {
				mkdirSync(dirname(archive), { recursive: true });
				symlinkSync(join(sandbox.root, "missing-archive"), archive);
			}
			const first = await sandbox.engine.start({
				processid: "factory.new-project",
				processversion: "1.0.0",
				blueprintname: "factory-workflow",
				blueprintversion: "1.0.0",
				sessionid: null,
				mode: "babysit",
				input: makejson(processinput(sandbox, "restart")),
			});
			expect(first.status).toBe("waiting");
			if (first.status !== "waiting") return;
			const prepared = stepoutput(first.effects[0]?.input as Record<string, jsonvalue>, {
				stateSha256: written.sha256,
				outcome: "needs-risk-approval",
				status: "awaiting-approval",
				riskRequest: restartrisk(sandbox.projectroot, archive),
			});
			const second = await postpending(sandbox, first, prepared);
			if (scenario !== "partial") {
				expect(second.status).toBe("failed");
				expect(readFileSync(written.path)).toEqual(written.bytes);
				expect(sandbox.store.listeffects(first.run.id).some((effect) => effect.key.startsWith("risk/"))).toBe(false);
				continue;
			}
			expect(second.status).toBe("waiting");
			if (second.status !== "waiting") return;
			mkdirSync(dirname(archive), { recursive: true });
			renameSync(join(sandbox.projectroot, ".factory"), archive);
			rmSync(join(archive, "nested", "extra.txt"));
			const result = await postpending(sandbox, second, {
				approved: true,
				request: prepared.riskRequest ?? null,
				collision: false,
				moved: true,
				destination: archive,
			});
			expect(result.status).toBe("failed");
			expect(existsSync(join(sandbox.projectroot, ".factory"))).toBe(false);
			expect(existsSync(join(archive, "nested", "extra.txt"))).toBe(false);
			expect(sandbox.store.listeffects(first.run.id).some((effect) => effect.key === "bootstrap/state")).toBe(false);
		}
	});

	test("restart approval requires collision false moved true and exact source and destination", async () => {
		for (const defect of ["collision", "moved", "source", "destination"] as const) {
			const sandbox = await opensandbox();
			const written = persistnativeState(sandbox);
			const archive = join(sandbox.projectroot, ".factory-archive", "2026-01-01T00-00-00.000Z");
			const first = await sandbox.engine.start({
				processid: "factory.new-project",
				processversion: "1.0.0",
				blueprintname: "factory-workflow",
				blueprintversion: "1.0.0",
				sessionid: null,
				mode: "babysit",
				input: makejson(processinput(sandbox, "restart")),
			});
			expect(first.status).toBe("waiting");
			if (first.status !== "waiting") return;
			const prepared = stepoutput(first.effects[0]?.input as Record<string, jsonvalue>, {
				stateSha256: written.sha256,
				outcome: "needs-risk-approval",
				status: "awaiting-approval",
				riskRequest: restartrisk(sandbox.projectroot, archive),
			});
			const second = await postpending(sandbox, first, prepared);
			expect(second.status).toBe("waiting");
			if (second.status !== "waiting") return;
			mkdirSync(dirname(archive), { recursive: true });
			renameSync(join(sandbox.projectroot, ".factory"), archive);
			const destination = join(archive, "state.json");
			expect(existsSync(written.path)).toBe(false);
			expect(readFileSync(destination)).toEqual(written.bytes);
			const approval: Record<string, jsonvalue> = {
				approved: true,
				request: prepared.riskRequest ?? null,
				collision: false,
				moved: true,
				source: join(sandbox.projectroot, ".factory"),
				destination: archive,
			};
			if (defect === "collision") approval.collision = true;
			if (defect === "moved") approval.moved = false;
			if (defect === "source") approval.source = join(sandbox.projectroot, "other");
			if (defect === "destination") approval.destination = join(sandbox.projectroot, ".factory-archive", "other");
			const result = await postpending(sandbox, second, approval);
			expect(result.status).toBe("halted");
			expect(existsSync(written.path)).toBe(false);
			expect(readFileSync(destination)).toEqual(written.bytes);
			expect(sandbox.store.listeffects(first.run.id).some((effect) => effect.key === "bootstrap/state")).toBe(false);
		}
	});

	test("all product gates are required breakpoints in the process", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const { context, calls } = fakecontext({
			breakpoint(key, input) {
				if (key.includes("/decision/")) expect(input.required).toBe(true);
				return "approve";
			},
		});
		await process.run(context, makejson(processinput(sandbox, "rough-idea")));
		const gates = calls.filter((call) => call.kind === "breakpoint" && call.key.includes("/decision/"));
		expect(gates.map((call) => call.key)).toEqual([
			"gate/thesis/decision/0",
			"gate/requirements/decision/0",
			"gate/architecture/decision/0",
			"gate/wave-0/decision/0",
		]);
	});

	test("invalid gate input retries without recording state and maps exact gate enums", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const labels: Array<[string, string]> = [
			["continue", "approved"],
			["approve", "approved"],
			["reject", "rejected"],
			["revise", "revised"],
			["stop", "stopped"],
			["pivot", "pivoted"],
		];
		for (const [label, mapped] of labels) {
			const records: Array<Record<string, jsonvalue>> = [];
			const { context, calls } = fakecontext({
				breakpoint(key) {
					if (key === "gate/requirements/decision/0") return "not-a-gate-decision";
					if (key === "gate/requirements/decision/1") return label;
					return "approve";
				},
				step(input) {
					if (input.action === "gate-record") records.push(input.payload as Record<string, jsonvalue>);
					return gateoutput(input);
				},
			});
			const run = process.run(context, makejson(processinput(sandbox, "final-requirements")));
			if (mapped === "approved") {
				const output = await run;
				expect(output).toMatchObject({ completedGate: "requirements" });
			} else {
				await expect(run).rejects.toThrow(`gate requirements resolved as ${mapped}`);
			}
			expect(records).toHaveLength(1);
			expect(records[0]?.decision).toBe(mapped);
			expect(records[0]?.response).toEqual(label);
			expect(records[0]?.note).toBe(label);
			expect(calls.filter((call) => call.key === "gate/requirements/record/0")).toHaveLength(1);
		}
	});

	test("answer-bearing and risk retries always use new deterministic keys", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		let discoveryattempt = 0;
		let repositoryattempt = 0;
		const { context, calls } = fakecontext({
			breakpoint(key) {
				if (key === "input/discovery/product-choice/0") return 42;
				if (key === "input/discovery/product-choice/1") return "chosen";
				return "approve";
			},
			step(input) {
				if (input.action === "discovery" && discoveryattempt++ === 0) {
					return stepoutput(input, {
						outcome: "needs-input",
						status: "awaiting-approval",
						inputRequest: {
							id: "product-choice",
							attempt: 0,
							question: "choose",
							responseSchema: { type: "string" },
							required: true,
						},
					});
				}
				if (input.action === "repository" && repositoryattempt++ === 0) {
					return stepoutput(input, {
						outcome: "needs-risk-approval",
						status: "awaiting-approval",
						riskRequest: {
							id: "repo-create",
							actionKind: "repo-create",
							target: sandbox.projectroot,
							parameters: { visibility: "private" },
							reason: "create the local repository",
						},
					});
				}
				return stepoutput(input);
			},
		});
		await process.run(context, makejson(processinput(sandbox, "rough-idea")));
		const keys = calls.map((call) => call.key);
		expect(keys).toContain("input/discovery/product-choice/0");
		expect(keys).toContain("input/discovery/product-choice/1");
		expect(keys).toContain("phase/discovery/attempt/1");
		expect(keys).toContain("repository/init");
		expect(keys).toContain("risk/repo-create/attempt/0");
		expect(keys).toContain("repository/init/attempt/1");
		expect(new Set(keys).size).toBe(keys.length);
	});
	test("repeated changed risk requests use attempt one and echo each exact request", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const firstRequest: Record<string, jsonvalue> = {
			id: "repo-create",
			actionKind: "repo-create",
			target: sandbox.projectroot,
			parameters: { visibility: "private" },
			reason: "create the private repository",
		};
		const secondRequest: Record<string, jsonvalue> = {
			id: "repo-create",
			actionKind: "repo-create",
			target: sandbox.projectroot,
			parameters: { visibility: "internal" },
			reason: "create the internal repository",
		};
		let riskRound = 0;
		let riskAttempt = 0;
		const { context, calls } = fakecontext({
			step(input) {
				if (input.action === "repository") {
					if (riskRound === 0) {
						riskRound += 1;
						return stepoutput(input, { outcome: "needs-risk-approval", status: "awaiting-approval", riskRequest: firstRequest });
					}
					if (riskRound === 1) {
						expect((input.payload as Record<string, jsonvalue>).riskApproval).toEqual({ approved: true, request: firstRequest });
						riskRound += 1;
						return stepoutput(input, { outcome: "needs-risk-approval", status: "awaiting-approval", riskRequest: secondRequest });
					}
					expect((input.payload as Record<string, jsonvalue>).riskApproval).toEqual({ approved: true, request: secondRequest });
				}
				return stepoutput(input);
			},
			task(key, input) {
				expect(key).toBe(`risk/repo-create/attempt/${riskAttempt}`);
				riskAttempt += 1;
				return { approved: true, request: input.riskRequest ?? null };
			},
		});
		await process.run(context, makejson(processinput(sandbox, "rough-idea")));
		expect(calls.filter((call) => call.kind === "task").map((call) => call.key)).toEqual([
			"risk/repo-create/attempt/0",
			"risk/repo-create/attempt/1",
		]);
		expect(calls.some((call) => call.key === "repository/init/attempt/1")).toBe(true);
	});

	test("generic approval request mismatch blocks before the risk action retry", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const request: Record<string, jsonvalue> = {
			id: "repo-create",
			actionKind: "repo-create",
			target: sandbox.projectroot,
			parameters: { visibility: "private" },
			reason: "create the repository",
		};
		const { context, calls } = fakecontext({
			step(input) {
				if (input.action === "repository") return stepoutput(input, { outcome: "needs-risk-approval", status: "awaiting-approval", riskRequest: request });
				return stepoutput(input);
			},
			task(key) {
				expect(key).toBe("risk/repo-create/attempt/0");
				return { approved: true, request: { ...request, reason: "forged approval" } };
			},
		});
		await expect(process.run(context, makejson(processinput(sandbox, "rough-idea")))).rejects.toThrow("exact risk request");
		expect(calls.some((call) => call.key === "repository/init/attempt/1")).toBe(false);
	});

	test("discovery accepts at most two input rounds and never delegates ask", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		let attempt = 0;
		const { context, calls } = fakecontext({
			breakpoint(key) {
				expect(key).toMatch(/^input\/discovery\/product-choice\/[01]$/);
				return "chosen";
			},
			step(input) {
				if (input.action === "discovery") {
					const current = attempt++;
					return stepoutput(input, {
						outcome: "needs-input",
						status: "awaiting-approval",
						inputRequest: {
							id: "product-choice",
							attempt: current,
							question: "choose",
							responseSchema: { type: "string" },
							required: true,
						},
					});
				}
				return stepoutput(input);
			},
		});
		await expect(process.run(context, makejson(processinput(sandbox, "rough-idea")))).rejects.toThrow("discovery input budget exhausted");
		expect(calls.filter((call) => call.kind === "breakpoint").map((call) => call.key)).toEqual([
			"input/discovery/product-choice/0",
			"input/discovery/product-choice/1",
		]);
		expect(calls.some((call) => call.key === "ask")).toBe(false);
	});
	test("risk approval stays in the owning process and denial performs no retry", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const { context, calls } = fakecontext({
			step(input) {
				if (input.action === "repository") {
					return stepoutput(input, {
						outcome: "needs-risk-approval",
						status: "awaiting-approval",
						riskRequest: {
							id: "repo-create",
							actionKind: "repo-create",
							target: sandbox.projectroot,
							parameters: { visibility: "private" },
							reason: "create the local repository",
						},
					});
				}
				return stepoutput(input);
			},
			task(key, input) {
				expect(key).toBe("risk/repo-create/attempt/0");
				expect(input.controller).toBe("new-project");
				expect(input.required).toBe(true);
				return { approved: false, request: input.riskRequest ?? null };
			},
		});
		await expect(process.run(context, makejson(processinput(sandbox, "rough-idea")))).rejects.toThrow("risk action repo-create was denied");
		expect(calls.filter((call) => call.kind === "task").map((call) => call.key)).toEqual(["risk/repo-create/attempt/0"]);
		expect(calls.some((call) => call.key === "repository/init/attempt/1")).toBe(false);
		expect(calls.some((call) => call.key.includes("external"))).toBe(false);
	});
	test("risk denial requires the exact request echo before mutation", async () => {
		for (const approval of ["missing", "wrong"] as const) {
			const sandbox = await opensandbox();
			const process = processfor(sandbox);
			const request: Record<string, jsonvalue> = {
				id: "repo-create",
				actionKind: "repo-create",
				target: sandbox.projectroot,
				parameters: { visibility: "private" },
				reason: "create the local repository",
			};
			const { context, calls } = fakecontext({
				step(input) {
					if (input.action === "repository") return stepoutput(input, {
						outcome: "needs-risk-approval",
						status: "awaiting-approval",
						riskRequest: request,
					});
					return stepoutput(input);
				},
				task(key, input) {
					expect(key).toBe("risk/repo-create/attempt/0");
					return approval === "missing"
						? { approved: false }
						: { approved: false, request: { ...request, reason: "forged denial" } };
				},
			});
			await expect(process.run(context, makejson(processinput(sandbox, "rough-idea")))).rejects.toThrow("exact risk request");
			expect(calls.filter((call) => call.kind === "task").map((call) => call.key)).toEqual(["risk/repo-create/attempt/0"]);
			expect(calls.some((call) => call.key === "repository/init/attempt/1")).toBe(false);
		}
	});

	test("online recon requires exact public-research approval before any branch", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const { context, calls } = fakecontext({
			step(input) {
				if (input.action === "recon") {
					return stepoutput(input, {
						outcome: "needs-risk-approval",
						status: "awaiting-approval",
						riskRequest: {
							id: "public-research",
							actionKind: "public-research",
							target: "public sources",
							parameters: { scope: "factory" },
							reason: "online recon needs approval",
						},
					});
				}
				return stepoutput(input);
			},
			task(key, input) {
				expect(key).toBe("risk/public-research/attempt/0");
				expect(input.controller).toBe("new-project");
				return { approved: false, request: input.riskRequest ?? null };
			},
		});
		await expect(process.run(context, makejson(processinput(sandbox, "rough-idea")))).rejects.toThrow("risk action public-research was denied");
	});
	test("recon approval selects online evidence while an exact decline selects offline evidence", async () => {
		for (const scenario of ["public_research: yes", "public_research: no"] as const) {
			const sandbox = await opensandbox();
			const process = processfor(sandbox);
			let reconattempt = 0;
			const { context, calls } = fakecontext({
				step(input) {
					if (input.action !== "recon") return stepoutput(input);
					const entry = (input.payload as Record<string, jsonvalue>).entry as Record<string, jsonvalue>;
					expect(entry.value).toBe(scenario);
					if (scenario.endsWith("yes") && reconattempt++ === 0) {
						return stepoutput(input, {
							outcome: "needs-risk-approval",
							status: "awaiting-approval",
							riskRequest: {
								id: "public-research",
								actionKind: "public-research",
								target: "public sources",
								parameters: { scope: "factory" },
								reason: "public recon sends the approved idea outside the project",
							},
						});
					}
					if (scenario.endsWith("yes")) expect((input.payload as Record<string, jsonvalue>).riskApproval).toEqual({
						approved: true,
						request: {
							id: "public-research",
							actionKind: "public-research",
							target: "public sources",
							parameters: { scope: "factory" },
							reason: "public recon sends the approved idea outside the project",
						},
					});
					return stepoutput(input);
				},
				task(key, input) {
					expect(key).toBe("risk/public-research/attempt/0");
					return { approved: true, request: input.riskRequest ?? null };
				},
			});
			await process.run(context, makejson(processinput(sandbox, "rough-idea", scenario)));
			expect(calls.filter((call) => call.kind === "task").map((call) => call.key)).toEqual(
				scenario.endsWith("yes") ? ["risk/public-research/attempt/0"] : [],
			);
			expect(calls.filter((call) => call.key.startsWith("phase/recon/")).map((call) => call.key)).toEqual(
				scenario.endsWith("yes") ? ["phase/recon/attempt/0", "phase/recon/attempt/1"] : ["phase/recon/attempt/0"],
			);
		}
	});

	test("response schema min and max bounds consume deterministic retry keys", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		let discoveryattempt = 0;
		const { context, calls } = fakecontext({
			step(input) {
				if (input.action === "discovery" && discoveryattempt++ < 1) {
					return stepoutput(input, {
						outcome: "needs-input",
						status: "awaiting-approval",
						inputRequest: {
							id: "product-choice",
							attempt: 0,
							question: "choose a value from three to five characters",
							responseSchema: { type: "string", min: 3, max: 5 },
							required: true,
						},
					});
				}
				return stepoutput(input);
			},
			breakpoint(key) {
				if (key.startsWith("input/discovery/product-choice/")) {
					expect(key).toMatch(/^input\/discovery\/product-choice\/[012]$/);
					return ["x", "toolong", "valid"][Number(key.split("/").at(-1))] ?? "valid";
				}
				expect(key).toMatch(/^gate\/(?:thesis|requirements|architecture|wave-0)\/decision\/0$/);
				return "approve";
			},
		});
		await process.run(context, makejson(processinput(sandbox, "rough-idea")));
		expect(calls.filter((call) => call.kind === "breakpoint" && call.key.startsWith("input/discovery/product-choice/")).map((call) => call.key)).toEqual([
			"input/discovery/product-choice/0",
			"input/discovery/product-choice/1",
			"input/discovery/product-choice/2",
		]);
		expect(calls.some((call) => call.key === "phase/discovery/attempt/1")).toBe(true);
	});

	test("revised and pivoted resume decisions restart at the earliest invalidation boundary", async () => {
		const boundaries: Array<[string, string]> = [
			["thesis", "phase/discovery/attempt/0"],
			["requirements", "phase/requirements/attempt/0"],
			["architecture", "phase/architecture/attempt/0"],
			["wave-0", "phase/taskgraph/attempt/0"],
		];
		for (const decision of ["revised", "pivoted"] as const) {
			for (const [gate, expected] of boundaries) {
				const sandbox = await opensandbox();
				const process = processfor(sandbox);
				const gates = [
					{ gate: "thesis", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
					{ gate: "requirements", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
					{ gate: "architecture", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
					{ gate: "wave-0", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				].map((entry) => entry.gate === gate ? { ...entry, decision } : entry);
				const snapshot = stateentry(sandbox, {
					gates,
					artifacts: {
						brief: { path: ".factory/brief.md", sha256: statehash, approved: true },
						recon: { path: ".factory/recon.md", sha256: statehash, approved: true },
						requirements: {
							html: { path: ".factory/requirements.html", sha256: statehash, approved: true },
							md: { path: ".factory/requirements.md", sha256: statehash, approved: true },
						},
						architecture: {
							html: { path: ".factory/architecture.html", sha256: statehash, approved: true },
							md: { path: ".factory/architecture.md", sha256: statehash, approved: true },
						},
						tasks: { path: ".factory/tasks.json", sha256: statehash, approved: true },
					},
				});
				const { context, calls } = fakecontext({
					preflight: { contractFingerprint: fingerprint, stateSha256: statehash, state: snapshot, artifacts: [] },
				});
				await process.run(context, makejson(processinput(sandbox, "resume")));
				expect(calls.some((call) => call.key === expected)).toBe(true);
			}
		}
	});
	test("resume routes typed artifact drift through verify before the affected boundary", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const snapshot = stateentry(sandbox, {
			gates: [
				{ gate: "research-permission", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "thesis", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "requirements", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
			],
			artifacts: {
				brief: { path: ".factory/brief.md", sha256: statehash, approved: true },
				recon: { path: ".factory/recon.md", sha256: statehash, approved: true },
				requirements: {
					html: { path: ".factory/requirements.html", sha256: statehash, approved: true },
					md: { path: ".factory/requirements.md", sha256: statehash, approved: true },
				},
			},
			waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], merge_commit: "merge-0" }],
		});
		const drift = [{
			artifact: "factory state.artifacts.brief",
			path: ".factory/brief.md",
			expected: statehash,
			actual: createHash("sha256").update("drift").digest("hex"),
			reason: "hash-mismatch",
			affectedPhase: "recon",
			invalidationBoundary: "thesis",
		}];
		let invalidatedhash: string | null = null;
		const { context, calls } = fakecontext({
			preflight: {
				contractFingerprint: fingerprint,
				stateSha256: statehash,
				state: snapshot,
				artifacts: [],
				drift,
				earliestAffectedPhase: "recon",
			},
			step(input) {
				if (input.action === "verify") {
					const payload = input.payload as Record<string, jsonvalue>;
					if (payload.affectedPhase !== undefined) {
						expect(input.effectKey).toBe("phase/recon/attempt/0");
						expect(payload.affectedPhase).toBe("recon");
						expect(payload.drift).toEqual(drift);
						expect(payload.previousState).toEqual(snapshot);
						const priorGates = snapshot.gates as jsonvalue[];
						const resetState = {
							...snapshot,
							phase: "recon",
							status: "active",
							gates: [priorGates[0]],
							artifacts: {},
							waves: [],
						};
						const statePath = join(sandbox.projectroot, ".factory", "state.json");
						mkdirSync(dirname(statePath), { recursive: true });
						writeFileSync(statePath, JSON.stringify(resetState));
						invalidatedhash = hashbytes(readFileSync(statePath));
						return stepoutput(input, { stateSha256: invalidatedhash });
					}
					expect(input.effectKey).toBe("finish/verify/attempt/1");
				}
				if (input.action === "recon" && input.effectKey === "phase/recon/attempt/1") {
					expect(input.expectedStateSha256).toBe(invalidatedhash);
				}
				return stepoutput(input);
			},
		});
		await process.run(context, makejson(processinput(sandbox, "resume")));
		expect(invalidatedhash).not.toBe(statehash);
		const verifyindex = calls.findIndex((call) => call.key === "phase/recon/attempt/0");
		const reconindex = calls.findIndex((call) => call.key === "phase/recon/attempt/1");
		expect(verifyindex).toBeGreaterThanOrEqual(0);
		expect(reconindex).toBeGreaterThan(verifyindex);
		expect(calls.some((call) => call.key.startsWith("phase/discovery/"))).toBe(false);
	});



	test("resume accepts schema-valid optional contributing factors while skipping accepted tasks and integrated waves", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const artifacts = finishartifacts(sandbox);
		writeacceptedresult(sandbox, true);
		persisttaskartifactstate(sandbox);
		const acceptedResultPath = join(sandbox.projectroot, ".factory/results/01-factory.json");
		const acceptedResultBefore = readFileSync(acceptedResultPath);
		const taskHash = hashbytes(readFileSync(join(sandbox.projectroot, ".factory/tasks.json")));
		const snapshot = stateentry(sandbox, {
			status: "active",
			phase: "execution",
			gates: [
				{ gate: "thesis", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "requirements", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "architecture", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "wave-0", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "repo-create", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
			],
			artifacts: { tasks: { path: ".factory/tasks.json", sha256: taskHash, approved: true } },
		});
		expect(JSON.parse(readFileSync(acceptedResultPath, "utf8"))).toEqual(acceptedresult(true));

		const { context, calls } = fakecontext({
			preflight: { contractFingerprint: fingerprint, stateSha256: statehash, state: snapshot, artifacts: [] },
			step(input) {
				if (input.action === "verify") return stepoutput(input, { artifacts });
				return stepoutput(input);
			},
		});
		const output = await process.run(context, makejson(processinput(sandbox, "resume")));
		expect(output).toMatchObject({ status: "complete", completedWave: 0 });
		expect(calls.some((call) => call.key === "wave/0")).toBe(false);
		expect(calls.some((call) => call.key === "task/01-factory")).toBe(false);
		expect(calls.some((call) => call.key === "finish/verify/attempt/1")).toBe(true);
		expect(calls.find((call) => call.key === "finish/verify/attempt/1")?.input).toMatchObject({ action: "verify" });
	});
	test("resume validates every integrated task result before skipping its wave", async () => {
		for (const defect of ["missing", "forged", "mismatched", "failed-check"] as const) {
			const sandbox = await opensandbox();
			const process = processfor(sandbox);
			const artifacts = finishartifacts(sandbox);
			persisttaskartifactstate(sandbox);
			const taskHash = hashbytes(readFileSync(join(sandbox.projectroot, ".factory/tasks.json")));
			const snapshot = stateentry(sandbox, {
				status: "active",
				phase: "execution",
				gates: [
					{ gate: "thesis", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
					{ gate: "requirements", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
					{ gate: "architecture", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
					{ gate: "wave-0", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
					{ gate: "repo-create", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				],
				artifacts: { tasks: { path: ".factory/tasks.json", sha256: taskHash, approved: true } },
			});
			const resultPath = join(sandbox.projectroot, ".factory/results/01-factory.json");
			if (defect === "missing") rmSync(resultPath);
			if (defect === "forged") writeFileSync(resultPath, JSON.stringify({ verdict: "pass" }));
			if (defect === "mismatched") writeFileSync(resultPath, JSON.stringify({ ...acceptedresult(), task_id: "02-other" }));
			if (defect === "failed-check") {
				const result = acceptedresult();
				const checks = result.checks as Array<Record<string, jsonvalue>>;
				writeFileSync(resultPath, JSON.stringify({ ...result, checks: checks.map((check, index) => index === 0 ? { ...check, result: "fail" } : check) }));
			}
			const { context, calls } = fakecontext({
				preflight: { contractFingerprint: fingerprint, stateSha256: statehash, state: snapshot, artifacts: [] },
				step(input) {
					if (input.action === "verify") return stepoutput(input, { artifacts });
					return stepoutput(input);
				},
			});
			await expect(process.run(context, makejson(processinput(sandbox, "resume")))).rejects.toThrow();
			expect(calls.some((call) => call.key === "wave/0")).toBe(false);
			expect(calls.some((call) => call.key === "task/01-factory")).toBe(false);
		}
	});
	test("root finish and resume require exact integrated wave task membership", async () => {
		for (const phase of ["execution", "finish"] as const) {
			for (const scenario of ["duplicate", "omitted-same-wave", "unknown", "cross-wave", "duplicate-graph-id", "failed-second-result", "valid-reordered", "valid"] as const) {
				const sandbox = await opensandbox();
				const process = processfor(sandbox);
				const artifacts = finishartifacts(sandbox);
				const fixture = authoritativeintegratedtasks(
					sandbox,
					scenario === "duplicate-graph-id" ? "duplicate-graph-id" : scenario === "cross-wave" ? "cross-wave" : undefined,
				);
				const first = fixture.sameWave[0] ?? "01-factory";
				const second = fixture.sameWave[1] ?? "02-factory";
				if (scenario === "failed-second-result") {
					const resultPath = join(sandbox.projectroot, ".factory", "results", `${second}.json`);
					const result = JSON.parse(readFileSync(resultPath, "utf8")) as Record<string, jsonvalue>;
					const checks = result.checks as Array<Record<string, jsonvalue>>;
					writeFileSync(resultPath, JSON.stringify({ ...result, checks: checks.map((check, index) => index === 0 ? { ...check, result: "fail" } : check) }));
				}
				const taskIds = scenario === "duplicate"
					? [first, first]
					: scenario === "omitted-same-wave"
						? [first]
						: scenario === "unknown"
							? [first, "04-unknown"]
							: scenario === "cross-wave"
								? [first, "03-factory"]
								: scenario === "valid-reordered"
									? [second, first]
									: [first, second];
				const snapshot = stateentry(sandbox, {
					phase,
					status: phase === "finish" ? "complete" : "active",
					gates: [
						{ gate: "thesis", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
						{ gate: "requirements", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
						{ gate: "architecture", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
						{ gate: "wave-0", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
						{ gate: "repo-create", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
					],
					artifacts: { tasks: { path: ".factory/tasks.json", sha256: fixture.tasksHash, approved: true } },
					waves: [{
						index: 0,
						status: "integrated",
						task_ids: taskIds,
						dispatched_at: "2026-01-01T00:00:00.000Z",
						merge_commit: "merge-0",
						integration_result: "integrated",
						review_result: "passed",
						conflicts_resolved: [],
					}],
				});
				const written = persistnativeState(sandbox, snapshot);
				const before = readFileSync(written.path);
				const { context, calls } = fakecontext({
					preflight: { contractFingerprint: fingerprint, stateSha256: written.sha256, state: snapshot, artifacts: [] },
					step(input) {
						if (input.action === "finish" || input.action === "verify") return stepoutput(input, { artifacts });
						return stepoutput(input);
					},
				});
				const run = process.run(context, makejson(processinput(sandbox, "resume")));
				if (scenario === "valid" || scenario === "valid-reordered") {
					const output = await run;
					expect(output).toMatchObject({ status: "complete", completedWave: 0 });
					expect(calls.some((call) => call.key === "wave/0")).toBe(false);
					expect(calls.some((call) => call.key === "task/01-factory")).toBe(false);
				} else {
					await expect(run).rejects.toThrow();
					expect(readFileSync(written.path)).toEqual(before);
					expect(calls.some((call) => call.key.startsWith("wave/"))).toBe(false);
					expect(calls.some((call) => call.key.startsWith("task/"))).toBe(false);
					expect(calls.some((call) => call.key.startsWith("finish/"))).toBe(false);
				}
			}

		}
	});
	test("completed root resume rejects an omitted authoritative wave", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const artifacts = finishartifacts(sandbox);
		const fixture = authoritativeintegratedtasks(sandbox, "omitted-wave");
		const snapshot = stateentry(sandbox, {
			phase: "finish",
			status: "complete",
			artifacts: { tasks: { path: ".factory/tasks.json", sha256: fixture.tasksHash, approved: true } },
			waves: [{
				index: 0,
				status: "integrated",
				task_ids: fixture.sameWave,
				dispatched_at: "2026-01-01T00:00:00.000Z",
				merge_commit: "merge-0",
				integration_result: "integrated",
				review_result: "passed",
				conflicts_resolved: [],
			}],
		});
		const written = persistnativeState(sandbox, snapshot);
		const before = readFileSync(written.path);
		const { context, calls } = fakecontext({
			preflight: { contractFingerprint: fingerprint, stateSha256: written.sha256, state: snapshot, artifacts: [] },
			step(input) {
				if (input.action === "verify") return stepoutput(input, { artifacts });
				return stepoutput(input);
			},
		});
		await expect(process.run(context, makejson(processinput(sandbox, "resume")))).rejects.toThrow();
		expect(calls.some((call) => call.key === "finish/verify/attempt/1")).toBe(false);
		expect(readFileSync(written.path)).toEqual(before);
	});
	test("completed root resume requires an approved tasks artifact", async () => {
		for (const approved of [true, false] as const) {
			const sandbox = await opensandbox();
			const process = processfor(sandbox);
			const artifacts = finishartifacts(sandbox);
			const fixture = authoritativeintegratedtasks(sandbox, "omitted-wave");
			const snapshot = stateentry(sandbox, {
				phase: "finish",
				status: "complete",
				artifacts: { tasks: { path: ".factory/tasks.json", sha256: fixture.tasksHash, approved } },
				waves: [{
					index: 0,
					status: "integrated",
					task_ids: fixture.sameWave,
					dispatched_at: "2026-01-01T00:00:00.000Z",
					merge_commit: "merge-0",
					integration_result: "integrated",
					review_result: "passed",
					conflicts_resolved: [],
				}, {
					index: 1,
					status: "integrated",
					task_ids: ["03-factory"],
					dispatched_at: "2026-01-01T00:00:00.000Z",
					merge_commit: "merge-0",
					integration_result: "integrated",
					review_result: "passed",
					conflicts_resolved: [],
				}],
			});
			const written = persistnativeState(sandbox, snapshot);
			const before = readFileSync(written.path);
			const { context, calls } = fakecontext({
				preflight: { contractFingerprint: fingerprint, stateSha256: written.sha256, state: snapshot, artifacts: [] },
				step(input) {
					if (input.action === "verify") return stepoutput(input, { artifacts });
					return stepoutput(input);
				},
			});
			const run = process.run(context, makejson(processinput(sandbox, "resume")));
			if (approved) {
				const output = await run;
				expect(output).toMatchObject({ status: "complete", completedWave: 1 });
				expect(calls.some((call) => call.key === "finish/verify/attempt/1")).toBe(true);
			} else {
				await expect(run).rejects.toThrow();
				expect(calls.some((call) => call.key.startsWith("finish/"))).toBe(false);
				expect(readFileSync(written.path)).toEqual(before);
			}
		}
	});

	test("active resume integrates a pending future wave from a valid preview", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		const artifacts = finishartifacts(sandbox);
		const fixture = authoritativeintegratedtasks(sandbox, "omitted-wave");
		const snapshot = stateentry(sandbox, {
			phase: "execution",
			status: "active",
			gates: [
				{ gate: "thesis", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "requirements", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "architecture", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "wave-0", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
				{ gate: "repo-create", decision: "approved", decided_at: "2026-01-01T00:00:00.000Z", note: "approve" },
			],
			artifacts: { tasks: { path: ".factory/tasks.json", sha256: fixture.tasksHash, approved: true } },
			waves: [{
				index: 0,
				status: "integrated",
				task_ids: fixture.sameWave,
				dispatched_at: "2026-01-01T00:00:00.000Z",
				merge_commit: "merge-0",
				integration_result: "integrated",
				review_result: "passed",
				conflicts_resolved: [],
			}, {
				index: 1,
				status: "pending",
				task_ids: ["03-factory"],
			}],
		});
		const written = persistnativeState(sandbox, snapshot);
		const graph = JSON.parse(readFileSync(join(sandbox.projectroot, ".factory/tasks.json"), "utf8")) as Record<string, jsonvalue>;
		const preview = graph.dispatch_preview as Record<string, jsonvalue>;
		expect((preview.task_counts as Record<string, jsonvalue>).per_wave).toEqual([{ index: 0, count: 2 }, { index: 1, count: 1 }]);
		const { context, calls } = fakecontext({
			preflight: { contractFingerprint: fingerprint, stateSha256: written.sha256, state: snapshot, artifacts: [] },
			step(input) {
				if (input.action === "wave") {
					const waveInput = input.payload as Record<string, jsonvalue>;
					if (waveInput.index !== 1) return stepoutput(input);
					const statePath = join(sandbox.projectroot, ".factory/state.json");
					const current = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, jsonvalue>;
					const waves = current.waves as Array<Record<string, jsonvalue>>;
					const updated = {
						...current,
						waves: waves.map((wave) => wave.index === 1
							? {
								...wave,
								status: "integrated",
								merge_commit: "merge-0",
								integration_result: "integrated",
								review_result: "passed",
								conflicts_resolved: [],
							}
							: wave),
					};
					writeFileSync(statePath, JSON.stringify(updated));
					const output = stepoutput(input);
					output.wave = {
						index: 1,
						status: "integrated",
						task_ids: ["03-factory"],
						dispatched_at: "2026-01-01T00:00:00.000Z",
						merge_commit: "merge-0",
						integration_result: "integrated",
						review_result: "passed",
						conflicts_resolved: [],
					};
					output.stateSha256 = hashbytes(readFileSync(statePath));
					return output;
				}
				if (input.action === "finish" || input.action === "verify") return stepoutput(input, { artifacts });
				return stepoutput(input);
			},
		});
		const output = await process.run(context, makejson(processinput(sandbox, "resume")));
		expect(output).toMatchObject({ status: "complete", completedWave: 1 });
		expect(calls.some((call) => call.key === "wave/0")).toBe(false);
		expect(calls.some((call) => call.key === "wave/1")).toBe(true);
		expect(calls.find((call) => call.key === "wave/1")?.input).toMatchObject({ action: "wave", payload: { index: 1 } });
		const completed = JSON.parse(readFileSync(written.path, "utf8")) as Record<string, jsonvalue>;
		expect((completed.waves as Array<Record<string, jsonvalue>>)[1]).toMatchObject({ index: 1, status: "integrated", task_ids: ["03-factory"] });
	});


	test("finish consumes five real hashed records and rejects missing command or observation fields", async () => {
		for (const defect of [undefined, "missing", "hash", "kind", "traceability", "smoke-command", "merged-commit", "release-command", "release-observation", "smoke-observation"] as const) {
			const sandbox = await opensandbox();
			const process = processfor(sandbox);
			const artifacts = finishartifacts(sandbox, defect);
			const statePath = join(sandbox.projectroot, ".factory/state.json");
			let finishCheckpoint: Buffer | null = null;
			const { context } = fakecontext({
				step(input) {
					if (input.action === "finish") {
						const output = stepoutput(input, { artifacts });
						finishCheckpoint = readFileSync(statePath);
						return output;
					}
					if (input.action === "verify") return stepoutput(input, { artifacts });
					return stepoutput(input);
				},
			});
			const run = process.run(context, makejson(processinput(sandbox, "rough-idea")));
			if (defect === undefined) {
				const output = await run;
				expect(output).toMatchObject({ status: "complete" });
			} else {
				await expect(run).rejects.toThrow();
				expect(finishCheckpoint).not.toBeNull();
				expect(readFileSync(statePath)).toEqual(finishCheckpoint);
			}
		}
	});


	test("gate checked artifacts require exact in-root hashes", async () => {
		for (const defect of ["empty", "wrong-gate", "outside", "hash"] as const) {
			const sandbox = await opensandbox();
			const process = processfor(sandbox);
			const { context } = fakecontext({
				step(input) {
					const output = stepoutput(input);
					const payload = input.payload as Record<string, jsonvalue>;
					if (input.action === "gate-present" && payload.gate === "thesis") {
						const valid = gateartifactrecords(sandbox.projectroot, "thesis");
						const first = valid[0];
						if (!first) throw new Error("expected a thesis gate artifact");
						const checkedArtifacts = defect === "empty"
							? []
							: defect === "wrong-gate"
								? gateartifactrecords(sandbox.projectroot, "requirements")
								: defect === "outside"
									? [{ ...first, path: "../outside.md" }]
									: valid.map((artifact) => ({ ...artifact, sha256: "0".repeat(64) }));
						(output.gate_control as Record<string, jsonvalue>).checkedArtifacts = checkedArtifacts;
					}
					return output;
				},
			});
			await expect(process.run(context, makejson(processinput(sandbox, "rough-idea")))).rejects.toThrow();
		}
	});

	test("gate four requires frozen-contract coverage presentation and wave-zero tasks", async () => {
		for (const defect of ["presentation", "task"] as const) {
			const sandbox = await opensandbox();
			const process = processfor(sandbox);
			const { context } = fakecontext({
				step(input) {
					const output = stepoutput(input);
					if (input.action === "gate-present" && (input.payload as Record<string, jsonvalue>).gate === "wave-0") {
						if (defect === "presentation") {
							(output.gate_handoff as Record<string, jsonvalue>).presentation = ["gate wave-0"];
						} else {
							const tasksPath = join(sandbox.projectroot, ".factory/tasks.json");
							const document = taskgraphdocument(sandbox.projectroot);
							const task = (document.tasks as Array<Record<string, jsonvalue>>)[0];
							if (!task) throw new Error("expected a wave-zero contract task");
							writeFileSync(tasksPath, JSON.stringify({ ...document, tasks: [{ ...task, wave: 1, interface: "other" }] }));
							const checked = { role: "primary", path: ".factory/tasks.json", sha256: hashbytes(readFileSync(tasksPath)) };
							(output.gate_control as Record<string, jsonvalue>).checkedArtifacts = [checked];
							output.artifacts = [checked];
						}
					}
					return output;
				},
			});
			await expect(process.run(context, makejson(processinput(sandbox, "rough-idea")))).rejects.toThrow();
		}
	});

	test("gate four preserves the strict dispatch preview and frozen contract coverage", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		let observedpreview: Record<string, jsonvalue> | null = null;
		let observedpresentation: jsonvalue[] = [];
		const { context } = fakecontext({
			step(input) {
				const output = stepoutput(input);
				if (input.action === "gate-present" && (input.payload as Record<string, jsonvalue>).gate === "wave-0") {
					observedpreview = ((output.gate_control as Record<string, jsonvalue>).dispatch_preview as Record<string, jsonvalue>);
					observedpresentation = ((output.gate_handoff as Record<string, jsonvalue>).presentation as jsonvalue[]);
				}
				return output;
			},
		});
		await process.run(context, makejson(processinput(sandbox, "rough-idea")));
		expect(observedpreview).toEqual(standardpreview());
		expect((observedpreview?.task_counts as Record<string, jsonvalue>).per_wave).toEqual([{ index: 0, count: 1 }]);
		expect((observedpreview?.hotspots as Array<Record<string, jsonvalue>>).map((entry) => entry.path)).toEqual(frozencontracts);
		for (const contract of frozencontracts) expect(observedpresentation.some((line) => line === `frozen-contract coverage: ${contract} -> 01-factory`)).toBe(true);
		const tasks = JSON.parse(readFileSync(join(sandbox.projectroot, ".factory/tasks.json"), "utf8")) as Record<string, jsonvalue>;
		const task = (tasks.tasks as Array<Record<string, jsonvalue>>)[0];
		expect(task?.wave).toBe(0);
		expect(task?.interface).toBe(frozencontracts.join("\n"));
	});
	test("gate four validates the authoritative dispatch preview and rejects malformed nested fields", async () => {
		const sandbox = await opensandbox();
		const process = processfor(sandbox);
		let observedpreview: Record<string, jsonvalue> | null = null;
		const { context } = fakecontext({
			step(input) {
				const output = stepoutput(input);
				if (input.action === "gate-present" && (input.payload as Record<string, jsonvalue>).gate === "wave-0") {
					observedpreview = ((output.gate_control as Record<string, jsonvalue>).dispatch_preview as Record<string, jsonvalue>);
				}
				return output;
			},
		});
		await process.run(context, makejson(processinput(sandbox, "rough-idea")));
		const tasksSchema = JSON.parse(readFileSync(join(sandbox.skillsroot, "factory-taskgraph/reference/tasks.schema.json"), "utf8")) as Record<string, unknown>;
		const properties = tasksSchema.properties;
		if (!properties || typeof properties !== "object" || Array.isArray(properties)) throw new TypeError("tasks schema properties are missing");
		const dispatchPreview = (properties as Record<string, unknown>).dispatch_preview;
		if (!dispatchPreview || typeof dispatchPreview !== "object" || Array.isArray(dispatchPreview)) throw new TypeError("tasks schema dispatch preview is missing");
		assertschema(dispatchPreview as Record<string, unknown>, observedpreview, "dispatch_preview");
		expect((observedpreview?.task_counts as Record<string, jsonvalue>).per_wave).toEqual([{ index: 0, count: 1 }]);
		expect((observedpreview?.hotspots as Array<Record<string, jsonvalue>>).map((entry) => entry.path)).toEqual(frozencontracts);
		for (const malformed of [
			{ ...standardpreview(), task_counts: { total: 1, per_wave: [{ index: 0, count: 0 }] } },
			{ ...standardpreview(), queued_serialization: { queued_tasks: 0, semantics: "none", extra: true } },
		]) {
			const invalid = await opensandbox();
			const invalidprocess = processfor(invalid);
			const invalidcontext = fakecontext({
				step(input) {
					const output = stepoutput(input);
					if (input.action === "gate-present" && (input.payload as Record<string, jsonvalue>).gate === "wave-0") {
						(output.gate_control as Record<string, jsonvalue>).dispatch_preview = malformed;
					}
					return output;
				},
			});
			await expect(invalidprocess.run(invalidcontext.context, makejson(processinput(invalid, "rough-idea")))).rejects.toThrow();
		}
	});

});

