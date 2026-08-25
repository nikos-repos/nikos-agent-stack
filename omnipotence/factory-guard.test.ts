import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defineprocess } from "./contracts.ts";
import { blueprintservice } from "./blueprints.ts";
import { orchestrationengine } from "./engine.ts";
import { loadactiveblueprints } from "./loader.ts";
import type { jsonvalue } from "./contracts.ts";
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
const fixedhash = createHash("sha256").update("fixed-test-value").digest("hex");
const probeLogPath = ".worktrees/01-factory/.factory/probes/01-factory.log";
const frozencontracts = ["factory.new-project", "factory.step", "factory.mode-guard", "factory.guard", "gate_handoff"];

interface factorysandbox {
	root: string;
	projectroot: string;
	skillsroot: string;
	store: orchestrationstore;
	engine: orchestrationengine;
}

function hashbytes(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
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
	const root = mkdtempSync(join(tmpdir(), "omnipotence-factory-guard-"));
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

function guard(sandbox: factorysandbox, id: "factory.guard" | "factory.mode-guard") {
	return sandbox.engine.hooks.resolve(id, { blueprintname: "factory-workflow", blueprintversion: "1.0.0" });
}
function gate(gatevalue: string, decision: string, note = decision === "approved" ? "approve" : decision): Record<string, jsonvalue> {
	return {
		gate: gatevalue,
		decision,
		decided_at: "2026-01-01T00:00:00.000Z",
		note,
	};
}

function state(sandbox: factorysandbox, overrides: Record<string, jsonvalue> = {}): Record<string, jsonvalue> {
	return {
		schema_version: "1.0",
		project: { id: "factory-test", root: sandbox.projectroot },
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

function persiststate(sandbox: factorysandbox, value: Record<string, jsonvalue>): { path: string; sha256: string; bytes: Buffer } {
	const path = join(sandbox.projectroot, ".factory", "state.json");
	mkdirSync(dirname(path), { recursive: true });

	const bytes = Buffer.from(JSON.stringify(value));
	writeFileSync(path, bytes);
	return { path, sha256: hashbytes(bytes), bytes };
}
type schemarecord = Record<string, unknown>;

function dereferenceschema(schema: schemarecord, root: schemarecord): schemarecord | null {
	let current: unknown = schema;
	const seen = new Set<unknown>();
	while (current && typeof current === "object" && !Array.isArray(current) && typeof (current as schemarecord).$ref === "string") {
		if (seen.has(current)) return null;
		seen.add(current);
		const reference = (current as schemarecord).$ref as string;
		if (!reference.startsWith("#/")) return null;
		current = reference.slice(2).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~")).reduce<unknown>((value, part) => (
			value && typeof value === "object" ? (value as schemarecord)[part] : undefined
		), root);
	}
	return current && typeof current === "object" && !Array.isArray(current) ? current as schemarecord : null;
}

function schemaproperty(schema: schemarecord, key: string, root: schemarecord): schemarecord | null {
	const resolved = dereferenceschema(schema, root);
	if (!resolved) return null;
	const properties = resolved.properties;
	if (properties && typeof properties === "object" && !Array.isArray(properties)) {
		const child = (properties as schemarecord)[key];
		if (child && typeof child === "object" && !Array.isArray(child)) return child as schemarecord;
	}
	for (const branch of [resolved.allOf, resolved.anyOf, resolved.oneOf]) {
		if (!Array.isArray(branch)) continue;
		for (const child of branch) {
			if (child && typeof child === "object" && !Array.isArray(child)) {
				const found = schemaproperty(child as schemarecord, key, root);
				if (found) return found;
			}
		}
	}
	return null;
}

function schemapropertynames(schema: schemarecord, root: schemarecord): string[] {
	const names = new Set<string>();
	const seen = new Set<schemarecord>();
	const visit = (candidate: unknown): void => {
		if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
		const resolved = dereferenceschema(candidate as schemarecord, root);
		if (!resolved || seen.has(resolved)) return;
		seen.add(resolved);
		const properties = resolved.properties;
		if (properties && typeof properties === "object" && !Array.isArray(properties)) {
			for (const key of Object.keys(properties)) names.add(key);
		}
		for (const branch of [resolved.allOf, resolved.anyOf, resolved.oneOf]) {
			if (Array.isArray(branch)) for (const child of branch) visit(child);
		}
		visit(resolved.then);
		visit(resolved.else);
	};
	visit(schema);
	return [...names];
}

function schemaerror(schema: schemarecord, value: unknown, path: string, root: schemarecord = schema): string | null {
	const resolved = dereferenceschema(schema, root);
	if (!resolved) return `${path}: unresolved reference`;
	schema = resolved;
	if (Array.isArray(schema.allOf)) {
		for (const child of schema.allOf) {
			if (!child || typeof child !== "object" || Array.isArray(child)) return `${path}: invalid allOf`;
			const issue = schemaerror(child as schemarecord, value, path, root);
			if (issue) return issue;
		}
	}
	if (Array.isArray(schema.anyOf) && !schema.anyOf.some((child) => child && typeof child === "object" && !Array.isArray(child) && schemaerror(child as schemarecord, value, path, root) === null)) {
		return `${path}: no anyOf branch`;
	}
	if (Array.isArray(schema.oneOf) && schema.oneOf.filter((child) => child && typeof child === "object" && !Array.isArray(child) && schemaerror(child as schemarecord, value, path, root) === null).length !== 1) {
		return `${path}: expected one oneOf branch`;
	}
	if (schema.if && typeof schema.if === "object" && !Array.isArray(schema.if)) {
		const matched = schemaerror(schema.if as schemarecord, value, path, root) === null;
		const branch = matched ? schema.then : schema.else;
		if (branch && typeof branch === "object" && !Array.isArray(branch)) {
			const issue = schemaerror(branch as schemarecord, value, path, root);
			if (issue) return issue;
		}
	}
	if (schema.not && typeof schema.not === "object" && !Array.isArray(schema.not) && schemaerror(schema.not as schemarecord, value, path, root) === null) return `${path}: forbidden shape`;
	if (Object.hasOwn(schema, "const") && schema.const !== value) return `${path}: expected const`;
	if (Array.isArray(schema.enum) && !schema.enum.some((entry) => entry === value)) return `${path}: unexpected enum value`;
	const type = schema.type;
	if (Array.isArray(type)) {
		if (type.some((candidate) => schemaerror({ ...schema, type: candidate }, value, path, root) === null)) return null;
		return `${path}: expected one of ${type.join(", ")}`;
	}
	if (type === undefined) {
		if (schema.contains && typeof schema.contains === "object" && !Array.isArray(schema.contains)) {
			if (!Array.isArray(value)) return `${path}: expected array`;
			const matches = value.filter((entry) => schemaerror(schema.contains as schemarecord, entry, path, root) === null).length;
			if (typeof schema.minContains === "number" && matches < schema.minContains) return `${path}: below minContains`;
			if (typeof schema.maxContains === "number" && matches > schema.maxContains) return `${path}: above maxContains`;
			if (schema.minContains === undefined && matches < 1) return `${path}: missing contains`;
		}
		const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
			? schema.properties as schemarecord
			: null;
		const required = Array.isArray(schema.required) ? schema.required : [];
		if (properties || required.length > 0 || schema.unevaluatedProperties === false) {
			if (!value || typeof value !== "object" || Array.isArray(value)) return `${path}: expected object`;
			const record = value as schemarecord;
			for (const requiredKey of required) {
				if (typeof requiredKey === "string" && !Object.hasOwn(record, requiredKey)) return `${path}.${requiredKey}: required`;
			}
			for (const [key, entry] of Object.entries(record)) {
				const child = properties?.[key];
				if (child) {
					const issue = schemaerror(child as schemarecord, entry, `${path}.${key}`, root);
					if (issue) return issue;
				} else if (schema.unevaluatedProperties === false && !schemapropertynames(schema, root).includes(key)) {
					return `${path}.${key}: unevaluated`;
				}
			}
		}
		return null;
	}
	if (type === "object") {
		if (!value || typeof value !== "object" || Array.isArray(value)) return `${path}: expected object`;
		const record = value as schemarecord;
		for (const required of Array.isArray(schema.required) ? schema.required : []) {
			if (typeof required === "string" && !Object.hasOwn(record, required)) return `${path}.${required}: required`;
		}
		const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
			? schema.properties as schemarecord
			: {};
		const names = schema.unevaluatedProperties === false ? schemapropertynames(schema, root) : [];
		for (const [key, entry] of Object.entries(record)) {
			const child = properties[key];
			if (!child) {
				if (schema.additionalProperties === false || (schema.unevaluatedProperties === false && !names.includes(key))) return `${path}.${key}: undeclared`;
				continue;
			}
			const issue = schemaerror(child as schemarecord, entry, `${path}.${key}`, root);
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
				const issue = schemaerror(schema.items as schemarecord, entry, `${path}[${index}]`, root);
				if (issue) return issue;
			}
		}
		if (schema.contains && typeof schema.contains === "object" && !Array.isArray(schema.contains)) {
			const matches = value.filter((entry) => schemaerror(schema.contains as schemarecord, entry, path, root) === null).length;
			if (typeof schema.minContains === "number" && matches < schema.minContains) return `${path}: below minContains`;
			if (typeof schema.maxContains === "number" && matches > schema.maxContains) return `${path}: above maxContains`;
			if (schema.minContains === undefined && matches < 1) return `${path}: missing contains`;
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

function assertauthoritativeschema(schema: schemarecord, value: unknown, path: string): void {
	const issue = schemaerror(schema, value, path, schema);
	if (issue) throw new TypeError(issue);
}

function readresultschema(skillsroot = canonicalSkillsRoot): schemarecord {
	const parsed = JSON.parse(readFileSync(join(skillsroot, "factory-waves/reference/result.schema.json"), "utf8")) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new TypeError("result schema is not an object");
	return parsed as schemarecord;
}

function schemaenum(schema: schemarecord | null, path: string): unknown[] {
	if (!schema || !Array.isArray(schema.enum)) throw new TypeError(`${path}: enum is missing`);
	return schema.enum;
}

function stringenum(schema: schemarecord | null, path: string): string[] {
	const values = schemaenum(schema, path);
	if (!values.every((value) => typeof value === "string")) throw new TypeError(`${path}: expected string enum`);
	return values as string[];
}
function resultchecknames(skillsroot = canonicalSkillsRoot): string[] {
	const schema = readresultschema(skillsroot);
	const defs = schema.$defs;
	if (!defs || typeof defs !== "object" || Array.isArray(defs)) throw new TypeError("result schema definitions are missing");
	const check = (defs as schemarecord).check;
	if (!check || typeof check !== "object" || Array.isArray(check)) throw new TypeError("result schema check definition is missing");
	const names = schemaenum(schemaproperty(check as schemarecord, "name", schema), "result.$defs.check.name");
	if (!names.every((value) => typeof value === "string")) throw new TypeError("result schema check names are invalid");
	return names as string[];
}
function persistedresult(
	skillsroot = canonicalSkillsRoot,
	overrides: Record<string, jsonvalue> = {},
	includeContributingFactors = true,
): Record<string, jsonvalue> {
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
		...(includeContributingFactors ? { contributing_factors: [] } : {}),
		checks: resultchecknames(skillsroot).map((name) => ({ name, result: "pass", evidence: `${name} observed` })),
		...overrides,
	};
}
function writeprobe(sandbox: factorysandbox, contents = "probe observed\n"): void {
	const path = join(sandbox.projectroot, probeLogPath);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
}

function writeresult(sandbox: factorysandbox, value: Record<string, jsonvalue>, taskId = "01-factory"): void {
	const path = join(sandbox.projectroot, ".factory", "results", `${taskId}.json`);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}
function authoritativeintegratedtasks(
	sandbox: factorysandbox,
	scenario: "duplicate-graph-id" | "cross-wave" | "omitted-wave" | undefined = undefined,
): { tasksHash: string; sameWave: string[] } {
	const taskIds = scenario === undefined ? ["01-factory", "02-factory"] : ["01-factory", "02-factory", "03-factory"];
	const tasks = taskIds.map((id, index) => ({
		id,
		wave: index < 2 ? 0 : 1,
		kind: index < 2 ? "contract" : "build",
		owns: index === 0 ? ["fr-1", "nfr-1"] : index === 1 ? ["ad-1"] : ["ad-2"],
		target: { files: [`src/${id}.ts`], non_goals: [] },
		...(index < 2 ? { interface: `contract ${id}` } : {}),
		acceptance: [`${id} passes its acceptance`],
		test_budget: 1,
		cadence: "module-complete",
		worktree: `.worktrees/${id}`,
		branch: `task/${id}`,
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
			rationale: "strict integrated-wave fixture",
		},
		status: "accepted",
	}));
	const graphTasks = scenario === "duplicate-graph-id"
		? tasks.map((task, index) => index === 2 ? { ...task, id: "01-factory" } : task)
		: tasks;
	const graph = {
		schema_version: "1.0",
		project: {
			name: "factory-test",
			root: sandbox.projectroot,
			requirements: ".factory/requirements.md",
			architecture: ".factory/architecture.md",
		},
		base_ref: "main",
		cadence: { runner: "bun test", smoke_command: "bun run smoke" },
		waves: scenario === undefined
			? [{ index: 0, goal: "integrate the same-wave tasks", contract: "contract 01-factory\ncontract 02-factory", integration_check: "bun test" }]
			: [
				{ index: 0, goal: "integrate the same-wave tasks", contract: "contract 01-factory\ncontract 02-factory", integration_check: "bun test" },
				{ index: 1, goal: "integrate the next wave", contract: "contract 03-factory", integration_check: "bun test" },
			],
		hotspots: [],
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
	for (const task of tasks) {
		const id = String(task.id);
		const probe = join(sandbox.projectroot, task.worktree, ".factory", "probes", `${id}.log`);
		mkdirSync(dirname(probe), { recursive: true });
		writeFileSync(probe, `probe ${id}\n`);
		writeresult(sandbox, persistedresult(sandbox.skillsroot, {
			task_id: id,
			changed_files: [`src/${id}.ts`],
			probe_log_path: `.worktrees/${id}/.factory/probes/${id}.log`,
		}), id);
	}
	return { tasksHash: hashbytes(readFileSync(tasksPath)), sameWave: taskIds.slice(0, 2) };
}

const finishedpaths = [
	[".factory/evidence/finish/release.json", "release"],
	[".factory/evidence/finish/smoke.json", "smoke"],
	[".factory/evidence/finish/primary-journey.json", "primary-journey"],
	[".factory/evidence/finish/critical-failure.json", "critical-failure"],
	[".factory/evidence/finish/traceability.json", "fr-nfr-traceability"],
] as const;

type finishdefect = "missing" | "hash" | "kind" | "traceability" | "smoke-command" | "merged-commit" | "release-command" | "release-observation" | "smoke-observation";

function finishartifacts(sandbox: factorysandbox, defect?: finishdefect): Array<Record<string, jsonvalue>> {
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
	const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
	mkdirSync(dirname(tasksPath), { recursive: true });
	writeFileSync(tasksPath, JSON.stringify({
		cadence: { runner: "bun test", smoke_command: "bun run smoke" },
		tasks: [{ id: "01-factory", wave: 0, owns: ["fr-1", "nfr-1"], worktree: ".worktrees/01-factory" }],
	}));
	writeprobe(sandbox);
	const resultPath = join(sandbox.projectroot, ".factory", "results", "01-factory.json");
	mkdirSync(dirname(resultPath), { recursive: true });
	writeFileSync(resultPath, JSON.stringify(persistedresult(canonicalSkillsRoot, {}, false)));
	const entries: Array<Record<string, jsonvalue>> = [];
	for (const [path, kind] of finishedpaths) {
		const absolute = join(sandbox.projectroot, path);
		mkdirSync(dirname(absolute), { recursive: true });
		if (!(defect === "missing" && kind === "smoke")) writeFileSync(absolute, JSON.stringify(records[kind]));
		const hash = defect === "hash" && kind === "release"
			? createHash("sha256").update("wrong").digest("hex")
			: existsSync(absolute) ? hashbytes(readFileSync(absolute)) : hashbytes("missing");
		entries.push({ role: "agent", path, sha256: hash });
	}
	return entries;
}
function persisttasksstate(
	sandbox: factorysandbox,
	overrides: Record<string, jsonvalue> = {},
): { path: string; sha256: string; bytes: Buffer } {
	const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
	const tasksHash = hashbytes(readFileSync(tasksPath));
	return persiststate(sandbox, state(sandbox, {
		...overrides,
		artifacts: { tasks: { path: ".factory/tasks.json", sha256: tasksHash, approved: true } },
	}));
}
function invalidationfixture(sandbox: factorysandbox): { written: { path: string; sha256: string; bytes: Buffer }; state: Record<string, jsonvalue>; files: Record<string, string> } {
	const files: Record<string, string> = {
		".factory/brief.md": "brief-approved",
		".factory/recon.md": "recon-approved",
		".factory/requirements.html": "requirements-html-approved",
		".factory/requirements.md": "requirements-md-approved",
		".factory/architecture.html": "architecture-html-approved",
		".factory/architecture.md": "architecture-md-approved",
		".factory/tasks.json": JSON.stringify({ cadence: { smoke_command: "bun run smoke" }, tasks: [{ id: "01-factory", owns: ["fr-1", "nfr-1"] }] }),
	};
	const artifacts: Record<string, jsonvalue> = {};
	for (const [path, contents] of Object.entries(files)) {
		const absolute = join(sandbox.projectroot, path);
		mkdirSync(dirname(absolute), { recursive: true });
		writeFileSync(absolute, contents);
		const record = { path, sha256: hashbytes(contents), approved: true };
		if (path.endsWith("requirements.html")) {
			const dual = (artifacts.requirements ?? {}) as Record<string, jsonvalue>;
			artifacts.requirements = { ...dual, html: record };
		} else if (path.endsWith("requirements.md")) {
			const dual = (artifacts.requirements ?? {}) as Record<string, jsonvalue>;
			artifacts.requirements = { ...dual, md: record };
		} else if (path.endsWith("architecture.html")) {
			const dual = (artifacts.architecture ?? {}) as Record<string, jsonvalue>;
			artifacts.architecture = { ...dual, html: record };
		} else if (path.endsWith("architecture.md")) {
			const dual = (artifacts.architecture ?? {}) as Record<string, jsonvalue>;
			artifacts.architecture = { ...dual, md: record };
		} else {
			const name = path.includes("/brief.") ? "brief" : path.includes("/recon.") ? "recon" : "tasks";
			artifacts[name] = record;
		}
	}
	const stateValue = state(sandbox, {
		phase: "execution",
		gates: [
			gate("thesis", "approved"),
			gate("requirements", "approved"),
			gate("architecture", "approved"),
			gate("wave-0", "approved"),
		],
		artifacts,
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
	const written = persiststate(sandbox, stateValue);
	return { written, state: stateValue, files };
}


async function preflight(sandbox: factorysandbox, entry: Record<string, jsonvalue> = { kind: "rough-idea" }): Promise<Record<string, jsonvalue>> {
	const result = await guard(sandbox, "factory.guard").run(
		{
			operation: "preflight",
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			projectRoot: sandbox.projectroot,
			factorySkillsRoot: sandbox.skillsroot,
			entry,
		},
		new AbortController().signal,
	);
	return result as Record<string, jsonvalue>;
}

function machinepayload(
	sandbox: factorysandbox,
	contractfingerprint: string,
	statehash: string | null,
	action: string,
	phase: string,
	key: string,
	extra: Record<string, jsonvalue> = {},
): Record<string, jsonvalue> {
	return {
		projectRoot: sandbox.projectroot,
		factorySkillsRoot: sandbox.skillsroot,
		rootRunId: "root-run",
		effectKey: key,
		expectedStateSha256: statehash,
		expectedPhase: phase,
		contractFingerprint: contractfingerprint,
		action,
		...extra,
	};
}

function subprocessenvelope(key: string, payload: Record<string, jsonvalue>, runid = "root-run"): Record<string, jsonvalue> {
	return { kind: "subprocess", key, runid, input: { input: payload } };
}

function taskenvelope(key: string, payload: Record<string, jsonvalue>, runid: string): Record<string, jsonvalue> {
	return { kind: "task", key, runid, input: payload };
}

async function verify(sandbox: factorysandbox, payload: Record<string, jsonvalue>, kind: "subprocess" | "task" | null = "subprocess", key = String(payload.effectKey), runid = "root-run"): Promise<Record<string, jsonvalue>> {
	const owner = {
		processid: "factory.new-project",
		processversion: "1.0.0",
		blueprintname: "factory-workflow",
		blueprintversion: "1.0.0",
	};
	const input = kind === null
		? payload.stepOutput !== undefined
			? { operation: "verify", ...owner, kind: "hook", key: String(payload.effectKey), input: { hookid: "factory.verify", input: payload } }
			: { operation: "verify", ...payload, ...owner }
		: kind === "task" ? taskenvelope(key, payload, runid) : subprocessenvelope(key, payload, runid);
	const result = await guard(sandbox, "factory.guard").run(input, new AbortController().signal);
	return result as Record<string, jsonvalue>;
}
async function rawverify(sandbox: factorysandbox, payload: Record<string, jsonvalue>): Promise<Record<string, jsonvalue>> {
	const owner = {
		processid: "factory.new-project",
		processversion: "1.0.0",
		blueprintname: "factory-workflow",
		blueprintversion: "1.0.0",
	};
	const result = await guard(sandbox, "factory.guard").run(
		{ operation: "verify", ...payload, ...owner },
		new AbortController().signal,
	);
	return result as Record<string, jsonvalue>;
}

function simpleprocess(engine: orchestrationengine): void {
	engine.register(
		defineprocess({
			id: "test.external",
			version: "1.0.0",
			input: { type: "object", additionalproperties: true },
			output: { type: "object", additionalproperties: true },
			async run(context) {
				return context.task("external/request", { target: "temporary" });
			},
		}),
	);
}

afterEach(() => {
	for (const { root, store } of roots.splice(0)) {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

describe("factory guard boundaries", () => {
	test("forever is rejected before product mutation", async () => {
		const sandbox = await opensandbox();
		await expect(
			guard(sandbox, "factory.mode-guard").run(
				{ processid: "factory.new-project", mode: "forever" },
				new AbortController().signal,
			),
		).rejects.toThrow("inv-07");
		expect(existsSync(join(sandbox.projectroot, ".factory"))).toBe(false);
	});

	test("run-start allows supported modes and keeps product gates required", async () => {
		const sandbox = await opensandbox();
		for (const mode of ["babysit", "yolo", "plan"] as const) {
			const output = await guard(sandbox, "factory.mode-guard").run(
				{ processid: "factory.new-project", mode },
				new AbortController().signal,
			);
			expect(output).toMatchObject({ allowed: true, mode });
		}
	});

	test("preflight admits only matching new entries and rejects missing resume state", async () => {
		const sandbox = await opensandbox();
		await expect(preflight(sandbox, { kind: "resume" })).rejects.toThrow("inv-05");
		await expect(preflight(sandbox, { kind: "restart" })).rejects.toThrow("inv-05");
		const observed = await preflight(sandbox, { kind: "rough-idea" });
		expect(observed.stateSha256).toBeNull();
	});

	test("bootstrap admission keeps an existing state byte-identical", async () => {
		const sandbox = await opensandbox();
		const written = persiststate(sandbox, state(sandbox));
		const payload = machinepayload(sandbox, (await preflight(sandbox, { kind: "resume" })).contractFingerprint as string, written.sha256, "bootstrap", "discovery", "bootstrap/state", { entry: { kind: "rough-idea" } });
		const before = readFileSync(written.path);
		await expect(verify(sandbox, payload, "subprocess", "bootstrap/state")).rejects.toThrow("inv-03");
		expect(readFileSync(written.path)).toEqual(before);
	});
	test("missing state rejects non-bootstrap machine effects without mutation", async () => {
		const sandbox = await opensandbox();
		const observed = await preflight(sandbox, { kind: "rough-idea" });
		const payload = machinepayload(
			sandbox,
			String(observed.contractFingerprint),
			null,
			"discovery",
			"discovery",
			"phase/discovery/attempt/0",
		);
		await expect(verify(sandbox, payload, "subprocess", "phase/discovery/attempt/0")).rejects.toThrow("inv-01");
		expect(existsSync(join(sandbox.projectroot, ".factory"))).toBe(false);
	});
	test("state date-time and blocker summaries use the authoritative bounds", async () => {
		const sandbox = await opensandbox();
		for (const invalid of [
			state(sandbox, { updated_at: "2026-01-01" }),
			state(sandbox, { blockers: [{ id: "release", class: "environment", summary: "", owner: "orchestrator", status: "open" }] }),
		]) {
			const written = persiststate(sandbox, invalid);
			const before = readFileSync(written.path);
			await expect(preflight(sandbox, { kind: "resume" })).rejects.toThrow("inv-01");
			expect(readFileSync(written.path)).toEqual(before);
		}
	});

	test("optional wave fields reject nonstring state values", async () => {
		const sandbox = await opensandbox();
		const optionalFields = ["dispatched_at", "merge_commit", "integration_result", "review_result"] as const;
		for (const field of optionalFields) {
			const wave: Record<string, jsonvalue> = { index: 0, status: "integrated", task_ids: ["01-factory"], [field]: 42 };
			const written = persiststate(sandbox, state(sandbox, { phase: "execution", waves: [wave] }));
			await expect(preflight(sandbox, { kind: "resume" })).rejects.toThrow("inv-01");
			expect(readFileSync(written.path)).toEqual(written.bytes);
		}
		const invalidConflicts = persiststate(sandbox, state(sandbox, {
			phase: "execution",
			waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], conflicts_resolved: [42] }],
		}));
		await expect(preflight(sandbox, { kind: "resume" })).rejects.toThrow("inv-01");
		expect(readFileSync(invalidConflicts.path)).toEqual(invalidConflicts.bytes);
	});


	test("duplicate posts are idempotent and conflicting posts fail closed", async () => {
		const sandbox = await opensandbox();
		simpleprocess(sandbox.engine);
		const started = await sandbox.engine.start({ processid: "test.external", sessionid: null, mode: "babysit", input: {} });
		expect(started.status).toBe("waiting");
		if (started.status !== "waiting") return;
		const effect = started.effects[0];
		if (!effect) throw new Error("expected external effect");
		const post = { runid: effect.runid, effectid: effect.id, fence: effect.fence, inputhash: effect.inputhash, status: "ok" as const, value: { ok: true } };
		const first = sandbox.store.posteffect(post);
		const duplicate = sandbox.store.posteffect(post);
		expect(duplicate.id).toBe(first.id);
		expect(duplicate.status).toBe("resolved_ok");
		expect(() => sandbox.store.posteffect({ ...post, status: "error", value: undefined, error: { message: "different" } })).toThrow("already has a conflicting result");
	});

	test("uncertain external outcomes require explicit recovery and are never retried automatically", async () => {
		const sandbox = await opensandbox();
		simpleprocess(sandbox.engine);
		const started = await sandbox.engine.start({ processid: "test.external", sessionid: null, mode: "babysit", input: {} });
		if (started.status !== "waiting") throw new Error("expected external effect");
		const effect = started.effects[0];
		if (!effect) throw new Error("expected external effect");
		sandbox.store.posteffect({ runid: effect.runid, effectid: effect.id, fence: effect.fence, inputhash: effect.inputhash, status: "uncertain" });
		await expect(sandbox.engine.resume(started.run.id)).rejects.toThrow("uncertain");
		expect(sandbox.store.listeffects(started.run.id)).toHaveLength(1);
		const recovered = await sandbox.engine.resolveuncertain({
			rootrunid: started.run.id,
			runid: effect.runid,
			effectid: effect.id,
			fence: effect.fence,
			inputhash: effect.inputhash,
			decision: "confirm",
			value: { ok: true },
		});
		expect(recovered.status).toBe("completed");
	});

	test("artifact drift is typed read-only evidence while path escapes block", async () => {
		const sandbox = await opensandbox();
		const artifactpath = join(sandbox.projectroot, "brief.md");
		writeFileSync(artifactpath, "brief-v1");
		const expectedhash = fixedhash;
		const written = persiststate(sandbox, state(sandbox, { artifacts: { brief: { path: "brief.md", sha256: expectedhash, approved: true } } }));
		const drift = await preflight(sandbox, { kind: "resume" });
		expect(drift.drift).toHaveLength(1);
		expect((drift.drift as Array<Record<string, jsonvalue>>)[0]).toMatchObject({
			artifact: "factory state.artifacts.brief",
			path: "brief.md",
			expected: expectedhash,
			actual: hashbytes(readFileSync(artifactpath)),
			reason: "hash-mismatch",
			affectedPhase: "recon",
			invalidationBoundary: "thesis",
		});
		expect(drift).toMatchObject({ readOnly: true, drift: expect.any(Array) });
		const contract = String(drift.contractFingerprint);
		expect(readFileSync(written.path)).toEqual(written.bytes);

		writeFileSync(artifactpath, "brief-v1");
		const oldstatebytes = readFileSync(written.path);
		const changedState = state(sandbox, { updated_at: "2026-01-02T00:00:00.000Z", artifacts: { brief: { path: "brief.md", sha256: expectedhash, approved: true } } });
		writeFileSync(written.path, JSON.stringify(changedState));
		await expect(verify(sandbox, machinepayload(sandbox, contract, written.sha256, "verify", "recon", "phase/recon/attempt/0", { affectedPhase: "recon" }), null)).rejects.toThrow("inv-12");
		expect(readFileSync(written.path)).not.toEqual(oldstatebytes);

		const escaped = persiststate(sandbox, state(sandbox, { artifacts: { brief: { path: "../escape.md", sha256: fixedhash, approved: true } } }));
		const escapedbefore = readFileSync(escaped.path);
		await expect(preflight(sandbox, { kind: "resume" })).rejects.toThrow("inv-01");
		expect(readFileSync(escaped.path)).toEqual(escapedbefore);
	});
	test("affected drift rejects stale and forged payloads and clears after valid invalidation", async () => {
		const sandbox = await opensandbox();
		const artifactpath = join(sandbox.projectroot, "brief.md");
		writeFileSync(artifactpath, "brief-v1");
		const expectedhash = fixedhash;
		const currentState = state(sandbox, {
			artifacts: { brief: { path: "brief.md", sha256: expectedhash, approved: true } },
		});
		const written = persiststate(sandbox, currentState);
		const observed = await preflight(sandbox, { kind: "resume" });
		const drift = observed.drift as Array<Record<string, jsonvalue>>;
		expect(drift).toHaveLength(1);
		const contract = String(observed.contractFingerprint);
		const staleBefore = readFileSync(written.path);
		await expect(verify(sandbox, machinepayload(sandbox, contract, "0".repeat(64), "verify", "recon", "phase/recon/attempt/0", { affectedPhase: "recon", invalidationBoundary: "recon", drift }), null)).rejects.toThrow("inv-01");
		expect(readFileSync(written.path)).toEqual(staleBefore);
		const forged = [{ ...drift[0], actual: hashbytes("forged") }];
		await expect(verify(sandbox, machinepayload(sandbox, contract, written.sha256, "verify", "recon", "phase/recon/attempt/0", { affectedPhase: "recon", invalidationBoundary: "recon", drift: forged }), null)).rejects.toThrow();
		const valid = await verify(sandbox, machinepayload(sandbox, contract, written.sha256, "verify", "recon", "phase/recon/attempt/0", { affectedPhase: "recon", invalidationBoundary: "recon", drift, previousState: currentState }), null);
		expect(valid.drift).toEqual(drift);
		const invalidated = persiststate(sandbox, state(sandbox, {
			updated_at: "2026-01-02T00:00:00.000Z",
			artifacts: { brief: { path: "brief.md", sha256: hashbytes(readFileSync(artifactpath)), approved: true } },
		}));
		expect(invalidated.sha256).not.toBe(written.sha256);
		const clean = await preflight(sandbox, { kind: "resume" });
		expect(clean.drift).toEqual([]);
		expect(clean.earliestAffectedPhase).toBeNull();
	});
	test("symlink artifact escapes block preflight without changing state bytes", async () => {
		const sandbox = await opensandbox();
		const outside = join(sandbox.root, "outside.md");
		const link = join(sandbox.projectroot, "linked.md");
		writeFileSync(outside, "outside");
		symlinkSync(outside, link);
		const written = persiststate(sandbox, state(sandbox, {
			artifacts: { brief: { path: "linked.md", sha256: hashbytes(readFileSync(outside)), approved: true } },
		}));
		const before = readFileSync(written.path);
		await expect(preflight(sandbox, { kind: "resume" })).rejects.toThrow("inv-01");
		expect(readFileSync(written.path)).toEqual(before);
	});
	test("source fingerprint drift blocks the next machine effect before dispatch", async () => {
		const sandbox = await opensandbox();
		const observed = await preflight(sandbox, { kind: "rough-idea" });
		const pinned = String(observed.contractFingerprint);
		const source = join(sandbox.skillsroot, "factory-discovery/SKILL.md");
		writeFileSync(source, "changed after preflight");
		const payload = machinepayload(sandbox, pinned, null, "discovery", "discovery", "phase/discovery/attempt/0");
		await expect(verify(sandbox, payload, "subprocess", "phase/discovery/attempt/0")).rejects.toThrow("inv-11");
	});
	test("drift invalidation accepts a valid raw-operation post-check and resets only downstream scope", async () => {
		for (const scenario of ["valid", "previous-state", "upstream", "downstream-gate", "waves", "phase"] as const) {
			const sandbox = await opensandbox();
			const fixture = invalidationfixture(sandbox);
			writeFileSync(join(sandbox.projectroot, ".factory/requirements.md"), "requirements-md-drifted");
			const observed = await preflight(sandbox, { kind: "resume" });
			const drift = observed.drift as Array<Record<string, jsonvalue>>;
			expect(drift).toHaveLength(1);
			const previousState = observed.state as Record<string, jsonvalue>;
			const contract = String(observed.contractFingerprint);
			if (scenario === "previous-state") {
				const forgedPrevious = { ...previousState, status: "blocked" };
				await expect(verify(sandbox, machinepayload(sandbox, contract, fixture.written.sha256, "verify", "requirements", "phase/requirements/attempt/0", {
					affectedPhase: "requirements",
					invalidationBoundary: "requirements",
					drift,
					previousState: forgedPrevious,
				}), null)).rejects.toThrow();
				continue;
			}
			writeFileSync(join(sandbox.projectroot, ".factory/requirements.md"), "requirements-md-drifted");
			const oldArtifacts = previousState.artifacts as Record<string, jsonvalue>;
			const oldGates = previousState.gates as jsonvalue[];
			const resetState: Record<string, jsonvalue> = {
				...previousState,
				phase: "requirements",
				status: "active",
				gates: [oldGates[0] ?? gate("thesis", "approved")],
				artifacts: { brief: oldArtifacts.brief, recon: oldArtifacts.recon },
				waves: [],
			};
			if (scenario === "upstream") resetState.project = { ...(previousState.project as Record<string, jsonvalue>), id: "forged-project" };
			if (scenario === "downstream-gate") {
				resetState.gates = oldGates;
				resetState.artifacts = oldArtifacts;
			}
			if (scenario === "waves") resetState.waves = [{ index: 0, status: "pending", task_ids: ["01-factory"] }];
			if (scenario === "phase") resetState.phase = "architecture";
			const invalidated = persiststate(sandbox, resetState);
			const stepOutput = {
				action: "verify",
				outcome: "complete",
				phase: "requirements",
				status: "active",
				stateSha256: invalidated.sha256,
				artifacts: [],
			} as Record<string, jsonvalue>;
			const postPayload = {
				affectedPhase: "requirements",
				invalidationBoundary: "requirements",
				drift,
				previousState,
			};
			const payload = machinepayload(sandbox, contract, invalidated.sha256, "verify", "requirements", "phase/requirements/attempt/0", {
				...postPayload,
				payload: postPayload,
				stepInput: {
					action: "verify",
					projectRoot: sandbox.projectroot,
					rootRunId: "root-run",
					effectKey: "phase/requirements/attempt/0",
					expectedStateSha256: fixture.written.sha256,
					expectedPhase: "requirements",
					contractFingerprint: contract,
					payload: postPayload,
				},
				stepOutput,
			});
			if (scenario === "valid") {
				const before = readFileSync(invalidated.path);
				const result = await rawverify(sandbox, payload);
				expect(result.stateSha256).toBe(invalidated.sha256);
				expect(readFileSync(invalidated.path)).toEqual(before);
			} else {
				await expect(verify(sandbox, payload, null)).rejects.toThrow();
			}
		}
	});
	test("gate verification rejects unapproved upstream artifacts", async () => {
		const sandbox = await opensandbox();
		const fixture = invalidationfixture(sandbox);
		const artifacts = fixture.state.artifacts as Record<string, jsonvalue>;
		const requirements = artifacts.requirements as Record<string, jsonvalue>;
		const recon = artifacts.recon as Record<string, jsonvalue>;
		const html = requirements.html as Record<string, jsonvalue>;
		const md = requirements.md as Record<string, jsonvalue>;
		const unapproved = persiststate(sandbox, {
			...fixture.state,
			phase: "requirements",
			gates: [gate("thesis", "approved")],
			artifacts: {
				...artifacts,
				recon: { ...recon, approved: false },
				requirements: {
					html: { ...html, approved: false },
					md: { ...md, approved: false },
				},
			},
			waves: [],
		});
		const observed = await preflight(sandbox, { kind: "resume" });
		const checkedArtifacts = [
			{ role: "human", path: html.path, sha256: html.sha256 },
			{ role: "agent", path: md.path, sha256: md.sha256 },
		];
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), unapproved.sha256, "gate-present", "requirements", "phase/requirements/attempt/0", {
			gate: "requirements",
			gate_handoff: { gate: "requirements", presentation: ["gate requirements"], warnings: [] },
			gate_control: {
				gate: "requirements",
				checkedArtifacts,
				allowedDecisions: ["approved", "rejected", "revised", "stopped", "pivoted"],
				invalidationBoundary: ["requirements"],
			},
		});
		await expect(verify(sandbox, payload, null)).rejects.toThrow();
	});

	test("gate record rejects response decision and note split brain", async () => {
		const sandbox = await opensandbox();
		const fixture = invalidationfixture(sandbox);
		const artifacts = fixture.state.artifacts as Record<string, jsonvalue>;
		const brief = artifacts.brief as Record<string, jsonvalue>;
		const recon = artifacts.recon as Record<string, jsonvalue>;
		const written = persiststate(sandbox, {
			...fixture.state,
			phase: "thesis",
			gates: [gate("thesis", "approved", "approve")],
			artifacts: { brief, recon },
			waves: [],
		});
		const observed = await preflight(sandbox, { kind: "resume" });
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), written.sha256, "gate-record", "thesis", "gate/thesis/record/0", {
			gate: "thesis",
			decision: "approved",
			response: "reject",
			note: "approve",
			gate_handoff: { gate: "thesis", presentation: ["gate thesis"], warnings: [] },
			gate_control: {
				gate: "thesis",
				checkedArtifacts: [
					{ role: "primary", path: brief.path, sha256: brief.sha256 },
					{ role: "primary", path: recon.path, sha256: recon.sha256 },
				],
				allowedDecisions: ["approved", "rejected", "revised", "stopped", "pivoted"],
				invalidationBoundary: ["recon"],
			},
		});
		await expect(verify(sandbox, payload, null)).rejects.toThrow();
	});
	test("wave-zero gate rejects valid altered previews and partial frozen coverage", async () => {
		for (const defect of ["preview", "coverage"] as const) {
			const sandbox = await opensandbox();
			const preview = standardpreview();
			const interfaceValue = defect === "coverage" ? frozencontracts.slice(0, -1).join("\n") : frozencontracts.join("\n");
			const tasks = {
				schema_version: "1.0",
				cadence: { runner: "bun test", smoke_command: "bun run smoke" },
				waves: [{ index: 0, contract: frozencontracts.join("\n") }],
				dispatch_preview: preview,
				tasks: [{
					id: "01-factory",
					wave: 0,
					kind: "contract",
					owns: ["fr-1", "nfr-1"],
					target: { files: defect === "coverage" ? frozencontracts.slice(0, -1) : [...frozencontracts], non_goals: [] },
					interface: interfaceValue,
					acceptance: ["every frozen contract is covered by wave 0"],
					test_budget: 1,
					cadence: "module-complete",
					worktree: ".worktrees/01-factory",
					branch: "task/01-factory",
					route: { shape: "build", tier: "t1", ambiguity: 0, blast: 0, reversibility: 1, escalate_to: "t2", agent: "builder", effort: "lo", fallback_agent: "builder", rationale: "contract" },
					status: "pending",
				}],
			};
			const tasksPath = join(sandbox.projectroot, ".factory/tasks.json");
			mkdirSync(dirname(tasksPath), { recursive: true });
			writeFileSync(tasksPath, JSON.stringify(tasks));
			const tasksHash = hashbytes(readFileSync(tasksPath));
			const written = persiststate(sandbox, state(sandbox, {
				phase: "taskgraph",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved")],
				artifacts: { tasks: { path: ".factory/tasks.json", sha256: tasksHash, approved: true } },
			}));
			const observed = await preflight(sandbox, { kind: "resume" });
			const checkedArtifacts = [{ role: "primary", path: ".factory/tasks.json", sha256: tasksHash }];
			const dispatchPreview = defect === "preview"
				? { ...preview, task_counts: { total: 2, per_wave: [{ index: 0, count: 1 }] } }
				: preview;
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), written.sha256, "gate-present", "taskgraph", "phase/taskgraph/attempt/0", {
				gate: "wave-0",
				gate_handoff: {
					gate: "wave-0",
					presentation: ["gate wave-0", ...frozencontracts.map((entry) => `frozen-contract coverage: ${entry} -> 01-factory`)],
					warnings: [],
				},
				gate_control: {
					gate: "wave-0",
					checkedArtifacts,
					allowedDecisions: ["approved", "rejected", "revised", "stopped", "pivoted"],
					invalidationBoundary: ["taskgraph"],
					dispatch_preview: dispatchPreview,
				},
			});
			await expect(verify(sandbox, payload, null)).rejects.toThrow();
		}
	});
	test("guard json boundary rejects sparse arrays", async () => {
		const sandbox = await opensandbox();
		const sparse: unknown[] = [];
		sparse.length = 1;
		await expect(guard(sandbox, "factory.guard").run({
			operation: "preflight",
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
			projectRoot: sandbox.projectroot,
			factorySkillsRoot: sparse as never,
			entry: { kind: "rough-idea", value: sparse },
		} as never, new AbortController().signal)).rejects.toThrow();
	});

	test("revisions and integrated waves enforce their invalidation boundaries", async () => {
		const sandbox = await opensandbox();
		const written = persiststate(sandbox, state(sandbox, { gates: [gate("thesis", "revised")] }));
		const observed = await preflight(sandbox, { kind: "resume" });
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), written.sha256, "requirements", "requirements", "phase/requirements/attempt/0");
		const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
		mkdirSync(dirname(tasksPath), { recursive: true });
		writeFileSync(tasksPath, "{}");
		const tasksHash = hashbytes(readFileSync(tasksPath));
		const integrated = persiststate(sandbox, state(sandbox, {
			phase: "execution",
			gates: [gate("wave-0", "approved")],
			artifacts: { tasks: { path: ".factory/tasks.json", sha256: tasksHash, approved: true } },
			waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }],
		}));
		const current = await preflight(sandbox, { kind: "resume" });
		const wavepayload = machinepayload(sandbox, String(current.contractFingerprint), integrated.sha256, "wave", "execution", "wave/0", { index: 0 });
		await expect(verify(sandbox, wavepayload)).rejects.toThrow("inv-15");
	});
	test("gate records cannot write out of order", async () => {
		const sandbox = await opensandbox();
		const written = persiststate(sandbox, state(sandbox, { gates: [gate("thesis", "approved")] }));
		const observed = await preflight(sandbox, { kind: "resume" });
		const payload = machinepayload(
			sandbox,
			String(observed.contractFingerprint),
			written.sha256,
			"gate-record",
			"architecture",
			"gate/architecture/record/0",
			{ gate: "architecture", decision: "approved" },
		);
		const before = readFileSync(written.path);
		await expect(verify(sandbox, payload, "subprocess", "gate/architecture/record/0")).rejects.toThrow("inv-05");
		expect(readFileSync(written.path)).toEqual(before);
	});


	test("risk actions stay in the owning session and denial causes no mutation", async () => {
		const sandbox = await opensandbox();
		const written = persiststate(sandbox, state(sandbox, { phase: "execution", gates: [gate("wave-0", "approved")] }));
		const observed = await preflight(sandbox, { kind: "resume" });
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), written.sha256, "repository", "execution", "risk/repo-create/attempt/0", {
			riskRequest: { id: "repo-create", actionKind: "repo-create", target: sandbox.projectroot, parameters: { visibility: "private" }, reason: "create repository" },
		});
		await expect(verify(sandbox, payload, "task", "risk/repo-create/attempt/0", "background-run")).rejects.toThrow("inv-09");
		const before = readFileSync(written.path);
		expect(readFileSync(written.path)).toEqual(before);
	});
	test("persisted verdicts are read and validated against the authoritative result schema", async () => {
		const sandbox = await opensandbox();
		const schema = readresultschema(sandbox.skillsroot);
		const valid = persistedresult(sandbox.skillsroot);
		assertauthoritativeschema(schema, valid, "result");

		const resultDefinition = dereferenceschema(schema, schema);
		if (!resultDefinition) throw new TypeError("result schema root reference is missing");
		const allowed = schemapropertynames(resultDefinition, schema).sort();
		expect(Object.keys(valid).sort()).toEqual(allowed);

		const checksSchema = schemaproperty(resultDefinition, "checks", schema);
		const checkCount = checksSchema?.minItems;
		if (!checksSchema || checkCount !== 6 || checksSchema.maxItems !== 6) throw new TypeError("result schema checks must contain exactly six entries");
		const defs = schema.$defs;
		if (!defs || typeof defs !== "object" || Array.isArray(defs)) throw new TypeError("result schema definitions are missing");
		const checkDefinition = dereferenceschema((defs as schemarecord).check as schemarecord, schema);
		if (!checkDefinition) throw new TypeError("result schema check definition is missing");
		const checkNames = stringenum(schemaproperty(checkDefinition, "name", schema), "result.$defs.check.name");
		const checkResults = stringenum(schemaproperty(checkDefinition, "result", schema), "result.$defs.check.result");
		const verdicts = stringenum(schemaproperty(resultDefinition, "verdict", schema), "result.verdict");
		const failureClasses = schemaenum(schemaproperty(resultDefinition, "failure_class", schema), "result.failure_class");
		const passVerdict = verdicts.find((value) => value === "pass");
		const failVerdict = verdicts.find((value) => value === "fail");
		const passResult = checkResults.find((value) => value === "pass");
		const failResult = checkResults.find((value) => value === "fail");
		const failedClass = failureClasses.find((value) => typeof value === "string");
		if (!passVerdict || !failVerdict || !passResult || !failResult || failedClass === undefined || !failureClasses.includes(null)) throw new TypeError("result schema verdict rules are incomplete");

		const checks = valid.checks as Array<Record<string, jsonvalue>>;
		expect(checks).toHaveLength(checkCount as number);
		expect(checks.map((check) => check.name).sort()).toEqual([...checkNames].sort());
		const invalids = [
			{ ...valid, extra: "field" },
			{ ...valid, verdict: "unknown" },
			{ ...valid, checks: checks.map((check, index) => index === 0 ? { ...check, name: "contract" } : check) },
			{ ...valid, checks: checks.map((check, index) => index === 0 ? { ...check, result: "maybe" } : check) },
			{ ...valid, verdict: failVerdict, failure_class: null, checks: checks.map((check, index) => index === 0 ? { ...check, result: failResult } : check) },
			{ ...valid, verdict: passVerdict, failure_class: failedClass },
			{ ...valid, verdict: passVerdict, checks: checks.map((check, index) => index === 0 ? { ...check, result: failResult } : check) },
			{ ...valid, checks: [...checks.slice(1), checks[1]] },
		];
		for (const invalid of invalids) {
			expect(() => assertauthoritativeschema(schema, invalid, "result")).toThrow();
		}

		const failed = {
			...valid,
			verdict: failVerdict,
			failure_class: failedClass,
			reason: "one check failed",
			checks: checks.map((check, index) => index === 0 ? { ...check, result: failResult } : check),
		};
		expect(() => assertauthoritativeschema(schema, failed, "result")).not.toThrow();
	});

	test("finish verification rejects a key without a positive attempt", async () => {
		const sandbox = await opensandbox();
		const complete = persiststate(sandbox, state(sandbox, {
			phase: "finish",
			status: "complete",
			waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }],
			blockers: [],
		}));
		const finish = finishartifacts(sandbox);
		const observed = await preflight(sandbox, { kind: "resume" });
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "finish", "finish", "finish/not-frozen", {
			finish: { action: "finish", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
		});
		await expect(verify(sandbox, payload, null)).rejects.toThrow("inv-02");
	});

	test("completion verification accepts schema-valid optional contributing factors and requires complete state, integrated waves, and resolved blockers", async () => {
		const sandbox = await opensandbox();
		const finish = finishartifacts(sandbox);
		writeresult(sandbox, persistedresult(sandbox.skillsroot, {
			contributing_factors: [{ factor: "contract defect", evidence: "optional context" }],
		}));
		const complete = persisttasksstate(sandbox, {
			phase: "finish",
			status: "complete",
			gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
			waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }],
			blockers: [{ id: "release", class: "environment", summary: "released", owner: "orchestrator", status: "resolved" }],
		});
		const observed = await preflight(sandbox, { kind: "resume" });
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
			finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
		});
		const result = await verify(sandbox, payload, null);
		expect(result.stateSha256).toBe(complete.sha256);

		const unfinished = persisttasksstate(sandbox, {
			phase: "finish",
			status: "complete",
			waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }],
			blockers: [{ id: "release", class: "environment", summary: "missing smoke", owner: "orchestrator", status: "open" }],
		});
		const current = await preflight(sandbox, { kind: "resume" });
		const unfinishedpayload = machinepayload(sandbox, String(current.contractFingerprint), unfinished.sha256, "verify", "finish", "finish/verify/attempt/1");
		await expect(verify(sandbox, unfinishedpayload, null)).rejects.toThrow("inv-05");
	});
	test("finish verification requires a strict passing result bound to its task", async () => {
		const sandbox = await opensandbox();
		const valid = persistedresult(sandbox.skillsroot);
		const checks = valid.checks as Array<Record<string, jsonvalue>>;
		const invalidResults: Array<Record<string, jsonvalue>> = [
			{ verdict: "pass" },
			{ ...valid, task_id: "02-other" },
			{ ...valid, task_id: "" },
			{ ...valid, failure_class: "task defect" },
			{ ...valid, acceptance_results: [] },
			{ ...valid, acceptance_results: [{ criterion: "acc-01", result: "fail", evidence: "failed" }] },
			{ ...valid, probe_log_path: ".factory/probes/01-factory.log" },
			{ ...valid, commit: "" },
			{ ...valid, commands_run: [] },
			{ ...valid, checks: checks.map((check, index) => index === 0 ? { ...check, result: "fail" } : check) },
			{ ...valid, checks: checks.slice(0, 5) },
		];
		for (const invalid of invalidResults) {
			const finish = finishartifacts(sandbox);
			const complete = persisttasksstate(sandbox, {
				phase: "finish",
				status: "complete",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
				waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }],
				blockers: [],
			});
			writeresult(sandbox, invalid);
			const observed = await preflight(sandbox, { kind: "resume" });
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
				finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
			});
			await expect(verify(sandbox, payload, null)).rejects.toThrow();
		}
		for (const probeDefect of ["missing", "empty"] as const) {
			const finish = finishartifacts(sandbox);
			if (probeDefect === "missing") rmSync(join(sandbox.projectroot, probeLogPath));
			else writeprobe(sandbox, "");
			const complete = persisttasksstate(sandbox, {
				phase: "finish",
				status: "complete",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
				waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], merge_commit: "merge-0" }],
				blockers: [],
			});
			writeresult(sandbox, valid);
			const observed = await preflight(sandbox, { kind: "resume" });
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
				finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
			});
			await expect(verify(sandbox, payload, null)).rejects.toThrow();
		}
	});

	test("finish verification rejects empty waves and every missing or forged integrated task result", async () => {
		for (const scenario of ["empty-waves", "missing-result", "forged-result", "mismatched-task-id"] as const) {
			const sandbox = await opensandbox();
			const waves = scenario === "empty-waves"
				? []
				: [{ index: 0, status: "integrated", task_ids: ["01-factory", "02-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }];
			const finish = finishartifacts(sandbox);
			if (scenario !== "empty-waves") {
				const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
				writeFileSync(tasksPath, JSON.stringify({
					cadence: { runner: "bun test", smoke_command: "bun run smoke" },
					tasks: [
						{ id: "01-factory", owns: ["fr-1", "nfr-1"], worktree: ".worktrees/01-factory" },
						{ id: "02-factory", owns: [], worktree: ".worktrees/02-factory" },
					],
				}));
				if (scenario === "forged-result") writeresult(sandbox, { verdict: "pass" }, "02-factory");
				if (scenario === "mismatched-task-id") writeresult(sandbox, persistedresult(sandbox.skillsroot), "02-factory");
			}
			const complete = persisttasksstate(sandbox, {
				phase: "finish",
				status: "complete",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
				waves,
				blockers: [],
			});
			const observed = await preflight(sandbox, { kind: "resume" });
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
				finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
			});
			await expect(verify(sandbox, payload, null)).rejects.toThrow();
		}
	});

	test("completion resume requires exact integrated wave task membership", async () => {
		for (const scenario of ["duplicate", "omitted-same-wave", "unknown", "cross-wave", "duplicate-graph-id", "failed-second-result", "valid-reordered", "valid"] as const) {
			const sandbox = await opensandbox();
			const finish = finishartifacts(sandbox);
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
			const complete = persiststate(sandbox, state(sandbox, {
				phase: "finish",
				status: "complete",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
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
				blockers: [],
			}));
			const observed = await preflight(sandbox, { kind: "resume" });
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
				finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
			});
			const before = readFileSync(complete.path);
			if (scenario === "valid" || scenario === "valid-reordered") {
				const result = await verify(sandbox, payload, null);
				expect(result.stateSha256).toBe(complete.sha256);
			} else {
				await expect(verify(sandbox, payload, null)).rejects.toThrow("inv-16");
				expect(readFileSync(complete.path)).toEqual(before);
			}
		}
	});

	test("finish verification rejects an omitted authoritative wave", async () => {
		const sandbox = await opensandbox();
		const finish = finishartifacts(sandbox);
		const fixture = authoritativeintegratedtasks(sandbox, "omitted-wave");
		const complete = persiststate(sandbox, state(sandbox, {
			phase: "finish",
			status: "complete",
			gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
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
			blockers: [],
		}));
		const observed = await preflight(sandbox, { kind: "resume" });
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "finish", "finish", "finish/verify/attempt/1", {
			finish: { action: "finish", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
		});
		const before = readFileSync(complete.path);
		await expect(verify(sandbox, payload, null)).rejects.toThrow("inv-16");
		expect(readFileSync(complete.path)).toEqual(before);
	});

	test("finish verification accepts complete authoritative wave coverage", async () => {
		const sandbox = await opensandbox();
		const finish = finishartifacts(sandbox);
		const fixture = authoritativeintegratedtasks(sandbox, "omitted-wave");
		const complete = persiststate(sandbox, state(sandbox, {
			phase: "finish",
			status: "complete",
			gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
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
				status: "integrated",
				task_ids: ["03-factory"],
				dispatched_at: "2026-01-01T00:00:00.000Z",
				merge_commit: "merge-0",
				integration_result: "integrated",
				review_result: "passed",
				conflicts_resolved: [],
			}],
			blockers: [],
		}));
		const observed = await preflight(sandbox, { kind: "resume" });
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
			finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
		});
		const result = await verify(sandbox, payload, null);
		expect(result.stateSha256).toBe(complete.sha256);
	});

	test("finish verification requires an approved tasks artifact", async () => {
		for (const approved of [true, false] as const) {
			const sandbox = await opensandbox();
			const finish = finishartifacts(sandbox);
			const fixture = authoritativeintegratedtasks(sandbox, "omitted-wave");
			const complete = persiststate(sandbox, state(sandbox, {
				phase: "finish",
				status: "complete",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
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
				blockers: [],
			}));
			const observed = await preflight(sandbox, { kind: "resume" });
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
				finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
			});
			const before = readFileSync(complete.path);
			if (approved) {
				const result = await verify(sandbox, payload, null);
				expect(result.stateSha256).toBe(complete.sha256);
			} else {
				await expect(verify(sandbox, payload, null)).rejects.toThrow();
				expect(readFileSync(complete.path)).toEqual(before);
			}
		}
	});

	test("finish verification rejects missing, hash, kind, traceability, smoke, merge, and required-field defects", async () => {
		for (const defect of ["missing", "hash", "kind", "traceability", "smoke-command", "merged-commit", "release-command", "release-observation", "smoke-observation"] as const) {
			const sandbox = await opensandbox();
			const finish = finishartifacts(sandbox, defect);
			const complete = persisttasksstate(sandbox, {
				phase: "finish",
				status: "complete",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
				waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }],
				blockers: [],
			});
			const before = readFileSync(complete.path);
			const observed = await preflight(sandbox, { kind: "resume" });
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
				finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
			});
			await expect(verify(sandbox, payload, null)).rejects.toThrow();
			expect(readFileSync(complete.path)).toEqual(before);
		}
	});
	test("in-root directory artifacts block instead of returning drift", async () => {
		const sandbox = await opensandbox();
		const artifactpath = join(sandbox.projectroot, "artifact-directory");
		mkdirSync(artifactpath, { recursive: true });
		const written = persiststate(sandbox, state(sandbox, {
			artifacts: { brief: { path: "artifact-directory", sha256: fixedhash, approved: true } },
		}));
		const before = readFileSync(written.path);
		await expect(preflight(sandbox, { kind: "resume" })).rejects.toThrow("inv-12");
		expect(readFileSync(written.path)).toEqual(before);
	});

	test("raw post-invalidation evidence binds step input and output without mutation", async () => {
		const defects = [
			"missing-step-input",
			"forged-step-input",
			"step-input-action",
			"step-input-phase",
			"missing-step-output",
			"step-output-action",
			"step-output-phase",
			"step-output-outcome",
			"step-output-status",
			"step-output-state-hash",
		] as const;
		for (const defect of defects) {
			const sandbox = await opensandbox();
			const fixture = invalidationfixture(sandbox);
			writeFileSync(join(sandbox.projectroot, ".factory/requirements.md"), "requirements-md-drifted");
			const observed = await preflight(sandbox, { kind: "resume" });
			const drift = observed.drift as Array<Record<string, jsonvalue>>;
			const previousState = observed.state as Record<string, jsonvalue>;
			const contract = String(observed.contractFingerprint);
			const oldArtifacts = previousState.artifacts as Record<string, jsonvalue>;
			const oldGates = previousState.gates as jsonvalue[];
			const resetState: Record<string, jsonvalue> = {
				...previousState,
				phase: "requirements",
				status: "active",
				gates: [oldGates[0] ?? gate("thesis", "approved")],
				artifacts: { brief: oldArtifacts.brief, recon: oldArtifacts.recon },
				waves: [],
			};
			const invalidated = persiststate(sandbox, resetState);
			const postPayload = {
				affectedPhase: "requirements",
				invalidationBoundary: "requirements",
				drift,
				previousState,
			};
			const payload = machinepayload(sandbox, contract, invalidated.sha256, "verify", "requirements", "phase/requirements/attempt/0", {
				...postPayload,
				payload: postPayload,
				stepInput: {
					action: "verify",
					projectRoot: sandbox.projectroot,
					rootRunId: "root-run",
					effectKey: "phase/requirements/attempt/0",
					expectedStateSha256: fixture.written.sha256,
					expectedPhase: "requirements",
					contractFingerprint: contract,
					payload: postPayload,
				},
				stepOutput: {
					action: "verify",
					outcome: "complete",
					phase: "requirements",
					status: "active",
					stateSha256: invalidated.sha256,
					artifacts: [],
				},
			});
			const sourceStepInputValue = payload.stepInput;
			const sourceStepOutputValue = payload.stepOutput;
			if (!sourceStepInputValue || typeof sourceStepInputValue !== "object" || Array.isArray(sourceStepInputValue)) throw new Error("step input fixture is invalid");
			if (!sourceStepOutputValue || typeof sourceStepOutputValue !== "object" || Array.isArray(sourceStepOutputValue)) throw new Error("step output fixture is invalid");
			const sourceStepInput = sourceStepInputValue as Record<string, jsonvalue>;
			const sourceStepOutput = sourceStepOutputValue as Record<string, jsonvalue>;
			const stepInput = { ...sourceStepInput };
			const stepOutput = { ...sourceStepOutput };
			const malformed: Record<string, jsonvalue> = { ...payload, stepInput, stepOutput };
			const missing = malformed as Partial<Record<string, jsonvalue>>;
			if (defect === "missing-step-input") delete missing.stepInput;
			if (defect === "forged-step-input") stepInput.payload = { affectedPhase: "architecture", drift, invalidationBoundary: "requirements", previousState };
			if (defect === "step-input-action") stepInput.action = "restart-prepare";
			if (defect === "step-input-phase") stepInput.expectedPhase = "architecture";
			if (defect === "missing-step-output") delete missing.stepOutput;
			if (defect === "step-output-action") stepOutput.action = "restart-prepare";
			if (defect === "step-output-phase") stepOutput.phase = "architecture";
			if (defect === "step-output-outcome") stepOutput.outcome = "blocked";
			if (defect === "step-output-status") stepOutput.status = "complete";
			if (defect === "step-output-state-hash") stepOutput.stateSha256 = hashbytes("forged-step-output-state");
			const before = readFileSync(invalidated.path);
			await expect(rawverify(sandbox, malformed)).rejects.toThrow();
			expect(readFileSync(invalidated.path)).toEqual(before);
		}
	});

	test("contributing factors keep valid optional forms and reject malformed forms without mutation", async () => {
		const cases: Array<{ name: string; factors: jsonvalue | undefined; valid: boolean }> = [
			{ name: "absent", factors: undefined, valid: true },
			{ name: "empty", factors: [], valid: true },
			{ name: "nonempty", factors: [{ factor: "contract defect", evidence: "optional context" }], valid: true },
			{ name: "non-array", factors: "not-an-array", valid: false },
			{ name: "invalid-factor", factors: [{ factor: "unknown", evidence: "observed" }], valid: false },
			{ name: "empty-evidence", factors: [{ factor: "task defect", evidence: "" }], valid: false },
			{ name: "extra-field", factors: [{ factor: "task defect", evidence: "observed", extra: "forged" }], valid: false },
			{ name: "malformed-item", factors: [null], valid: false },
		];
		for (const scenario of cases) {
			const sandbox = await opensandbox();
			const finish = finishartifacts(sandbox);
			const result = scenario.factors === undefined
				? persistedresult(sandbox.skillsroot, {}, false)
				: persistedresult(sandbox.skillsroot, { contributing_factors: scenario.factors });
			writeresult(sandbox, result);
			const complete = persisttasksstate(sandbox, {
				phase: "finish",
				status: "complete",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
				waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }],
				blockers: [],
			});
			const before = readFileSync(complete.path);
			const observed = await preflight(sandbox, { kind: "resume" });
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
				finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
			});
			if (scenario.valid) {
				const verified = await verify(sandbox, payload, null);
				expect(verified.stateSha256).toBe(complete.sha256);
			} else {
				await expect(verify(sandbox, payload, null)).rejects.toThrow();
				expect(readFileSync(complete.path)).toEqual(before);
			}
		}
	});
	test("finish verification accepts a real worktree probe and rejects an in-root worktree symlink", async () => {
		for (const scenario of ["real", "in-root-symlink"] as const) {
			const sandbox = await opensandbox();
			const finish = finishartifacts(sandbox);
			const worktree = join(sandbox.projectroot, ".worktrees", "01-factory");
			if (scenario === "in-root-symlink") {
				const target = join(sandbox.projectroot, ".worktrees", "alternate");
				mkdirSync(join(target, ".factory", "probes"), { recursive: true });
				writeFileSync(join(target, ".factory", "probes", "01-factory.log"), "probe observed\n");
				rmSync(worktree, { recursive: true, force: true });
				symlinkSync(target, worktree);
			}
			const complete = persisttasksstate(sandbox, {
				phase: "finish",
				status: "complete",
				gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")],
				waves: [{ index: 0, status: "integrated", task_ids: ["01-factory"], dispatched_at: "2026-01-01T00:00:00.000Z", merge_commit: "merge-0", integration_result: "integrated", review_result: "passed", conflicts_resolved: [] }],
				blockers: [],
			});
			const before = readFileSync(complete.path);
			const observed = await preflight(sandbox, { kind: "resume" });
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), complete.sha256, "verify", "finish", "finish/verify/attempt/1", {
				finish: { action: "verify", phase: "finish", outcome: "complete", status: "complete", artifacts: finish },
			});
			if (scenario === "real") {
				const verified = await verify(sandbox, payload, null);
				expect(verified.stateSha256).toBe(complete.sha256);
			} else {
				await expect(verify(sandbox, payload, null)).rejects.toThrow("inv-16");
				expect(readFileSync(complete.path)).toEqual(before);
			}
		}
	});
	test("gate payload gate cannot replace the immutable control and handoff gate", async () => {
		const sandbox = await opensandbox();
		const fixture = invalidationfixture(sandbox);
		const sourceArtifacts = fixture.state.artifacts as Record<string, jsonvalue>;
		const requirements = sourceArtifacts.requirements as Record<string, jsonvalue>;
		const html = requirements.html as Record<string, jsonvalue>;
		const md = requirements.md as Record<string, jsonvalue>;
		const gateHandoff = { gate: "requirements", presentation: ["gate requirements"], warnings: [] };
		const gateControl = {
			gate: "requirements",
			checkedArtifacts: [
				{ role: "human", path: html.path, sha256: html.sha256 },
				{ role: "agent", path: md.path, sha256: md.sha256 },
			],
			allowedDecisions: ["approved", "rejected", "revised", "stopped", "pivoted"],
			invalidationBoundary: ["requirements"],
		};
		const written = persiststate(sandbox, {
			...fixture.state,
			phase: "architecture",
			gates: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved")],
			artifacts: sourceArtifacts,
			waves: [],
		});
		const observed = await preflight(sandbox, { kind: "resume" });
		for (const action of ["gate-present", "gate-record"] as const) {
			const key = action === "gate-present" ? "phase/architecture/attempt/0" : "gate/architecture/record/0";
			const payload = machinepayload(sandbox, String(observed.contractFingerprint), written.sha256, action, "architecture", key, {
				gate: "architecture",
				...(action === "gate-record" ? { decision: "approved", response: "approve", note: "approve" } : {}),
				gate_handoff: gateHandoff,
				gate_control: gateControl,
			});
			const before = readFileSync(written.path);
			await expect(verify(sandbox, payload, null)).rejects.toThrow();
			expect(readFileSync(written.path)).toEqual(before);
		}
	});
	test("gate records require every current-gate artifact to remain approved", async () => {
		for (const scenario of ["requirements", "architecture", "wave-0"] as const) {
			for (const approvedArtifact of [true, false] as const) {
				const sandbox = await opensandbox();
				const fixture = invalidationfixture(sandbox);
				const sourceArtifacts = fixture.state.artifacts as Record<string, jsonvalue>;
				const artifacts: Record<string, jsonvalue> = { ...sourceArtifacts };
				let checkedArtifacts: Array<Record<string, jsonvalue>>;
				let dispatchPreview: Record<string, jsonvalue> | undefined;
				if (scenario === "requirements") {
					const sourceRequirements = sourceArtifacts.requirements as Record<string, jsonvalue>;
					const sourceHtml = sourceRequirements.html as Record<string, jsonvalue>;
					const sourceMd = sourceRequirements.md as Record<string, jsonvalue>;
					const requirements = {
						...sourceRequirements,
						html: { ...sourceHtml, approved: approvedArtifact },
						md: { ...sourceMd, approved: true },
					};
					artifacts.requirements = requirements;
					checkedArtifacts = [
						{ role: "human", path: sourceHtml.path, sha256: sourceHtml.sha256 },
						{ role: "agent", path: sourceMd.path, sha256: sourceMd.sha256 },
					];
				} else if (scenario === "architecture") {
					const sourceArchitecture = sourceArtifacts.architecture as Record<string, jsonvalue>;
					const sourceHtml = sourceArchitecture.html as Record<string, jsonvalue>;
					const sourceMd = sourceArchitecture.md as Record<string, jsonvalue>;
					const architecture = {
						...sourceArchitecture,
						html: { ...sourceHtml, approved: approvedArtifact },
						md: { ...sourceMd, approved: true },
					};
					artifacts.architecture = architecture;
					checkedArtifacts = [
						{ role: "human", path: sourceHtml.path, sha256: sourceHtml.sha256 },
						{ role: "agent", path: sourceMd.path, sha256: sourceMd.sha256 },
					];
				} else {
					const preview = standardpreview();
					const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
					writeFileSync(tasksPath, JSON.stringify({
						schema_version: "1.0",
						cadence: { runner: "bun test", smoke_command: "bun run smoke" },
						waves: [{ index: 0, contract: frozencontracts.join("\n") }],
						dispatch_preview: preview,
						tasks: [{
							id: "01-factory",
							wave: 0,
							kind: "contract",
							owns: ["fr-1", "nfr-1"],
							target: { files: [...frozencontracts], non_goals: [] },
							interface: frozencontracts.join("\n"),
							acceptance: ["every frozen contract is covered by wave 0"],
							test_budget: 1,
							cadence: "module-complete",
							worktree: ".worktrees/01-factory",
							branch: "task/01-factory",
							route: { shape: "build", tier: "t1", ambiguity: 0, blast: 0, reversibility: 1, escalate_to: "t2", agent: "builder", effort: "lo", fallback_agent: "builder", rationale: "contract" },
							status: "pending",
						}],
					}));
					const sourceTasks = sourceArtifacts.tasks as Record<string, jsonvalue>;
					const tasks = { ...sourceTasks, sha256: hashbytes(readFileSync(tasksPath)), approved: approvedArtifact };
					artifacts.tasks = tasks;
					checkedArtifacts = [{ role: "primary", path: tasks.path, sha256: tasks.sha256 }];
					dispatchPreview = preview;
				}
				const gates = scenario === "requirements"
					? [gate("thesis", "approved"), gate("requirements", "approved")]
					: scenario === "architecture"
						? [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved")]
						: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")];
				const phase = scenario === "wave-0" ? "taskgraph" : scenario;
				const written = persiststate(sandbox, {
					...fixture.state,
					phase,
					gates,
					artifacts,
					waves: [],
				});
				const observed = await preflight(sandbox, { kind: "resume" });
				const presentation = scenario === "wave-0"
					? ["gate wave-0", ...frozencontracts.map((entry) => `frozen-contract coverage: ${entry} -> 01-factory`)]
					: [`gate ${scenario}`];
				const payload = machinepayload(sandbox, String(observed.contractFingerprint), written.sha256, "gate-record", phase, `gate/${scenario}/record/0`, {
					gate: scenario,
					decision: "approved",
					response: "approve",
					note: "approve",
					gate_handoff: { gate: scenario, presentation, warnings: [] },
					gate_control: {
						gate: scenario,
						checkedArtifacts,
						allowedDecisions: ["approved", "rejected", "revised", "stopped", "pivoted"],
						invalidationBoundary: [scenario === "wave-0" ? "taskgraph" : scenario],
						...(dispatchPreview ? { dispatch_preview: dispatchPreview } : {}),
					},
				});
				const before = readFileSync(written.path);
				if (approvedArtifact) {
					const verified = await verify(sandbox, payload, null);
					expect(verified.stateSha256).toBe(written.sha256);
				} else {
					await expect(verify(sandbox, payload, null)).rejects.toThrow();
					expect(readFileSync(written.path)).toEqual(before);
				}
			}
		}
	});
	test("gate record step output controls stay bound to the input controls", async () => {
		for (const scenario of ["requirements", "architecture", "wave-0"] as const) {
			const sandbox = await opensandbox();
			const fixture = invalidationfixture(sandbox);
			const sourceArtifacts = fixture.state.artifacts as Record<string, jsonvalue>;
			const artifacts: Record<string, jsonvalue> = { ...sourceArtifacts };
			let checkedArtifacts: Array<Record<string, jsonvalue>>;
			let dispatchPreview: Record<string, jsonvalue> | undefined;
			if (scenario === "requirements") {
				const sourceRequirements = sourceArtifacts.requirements as Record<string, jsonvalue>;
				const sourceHtml = sourceRequirements.html as Record<string, jsonvalue>;
				const sourceMd = sourceRequirements.md as Record<string, jsonvalue>;
				artifacts.requirements = { ...sourceRequirements, html: { ...sourceHtml, approved: true }, md: { ...sourceMd, approved: true } };
				checkedArtifacts = [
					{ role: "human", path: sourceHtml.path, sha256: sourceHtml.sha256 },
					{ role: "agent", path: sourceMd.path, sha256: sourceMd.sha256 },
				];
			} else if (scenario === "architecture") {
				const sourceArchitecture = sourceArtifacts.architecture as Record<string, jsonvalue>;
				const sourceHtml = sourceArchitecture.html as Record<string, jsonvalue>;
				const sourceMd = sourceArchitecture.md as Record<string, jsonvalue>;
				artifacts.architecture = { ...sourceArchitecture, html: { ...sourceHtml, approved: true }, md: { ...sourceMd, approved: true } };
				checkedArtifacts = [
					{ role: "human", path: sourceHtml.path, sha256: sourceHtml.sha256 },
					{ role: "agent", path: sourceMd.path, sha256: sourceMd.sha256 },
				];
			} else {
				const preview = standardpreview();
				const tasksPath = join(sandbox.projectroot, ".factory", "tasks.json");
				writeFileSync(tasksPath, JSON.stringify({
					schema_version: "1.0",
					cadence: { runner: "bun test", smoke_command: "bun run smoke" },
					waves: [{ index: 0, contract: frozencontracts.join("\n") }],
					dispatch_preview: preview,
					tasks: [{
						id: "01-factory",
						wave: 0,
						kind: "contract",
						owns: ["fr-1", "nfr-1"],
						target: { files: [...frozencontracts], non_goals: [] },
						interface: frozencontracts.join("\n"),
						acceptance: ["every frozen contract is covered by wave 0"],
						test_budget: 1,
						cadence: "module-complete",
						worktree: ".worktrees/01-factory",
						branch: "task/01-factory",
						route: { shape: "build", tier: "t1", ambiguity: 0, blast: 0, reversibility: 1, escalate_to: "t2", agent: "builder", effort: "lo", fallback_agent: "builder", rationale: "contract" },
						status: "pending",
					}],
				}));
				const sourceTasks = sourceArtifacts.tasks as Record<string, jsonvalue>;
				const tasks = { ...sourceTasks, sha256: hashbytes(readFileSync(tasksPath)), approved: true };
				artifacts.tasks = tasks;
				checkedArtifacts = [{ role: "primary", path: tasks.path, sha256: tasks.sha256 }];
				dispatchPreview = preview;
			}
			const gates = scenario === "requirements"
				? [gate("thesis", "approved"), gate("requirements", "approved")]
				: scenario === "architecture"
					? [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved")]
					: [gate("thesis", "approved"), gate("requirements", "approved"), gate("architecture", "approved"), gate("wave-0", "approved")];
			const phase = scenario === "wave-0" ? "taskgraph" : scenario;
			const written = persiststate(sandbox, { ...fixture.state, phase, gates, artifacts, waves: [] });
			const observed = await preflight(sandbox, { kind: "resume" });
			const presentation = scenario === "wave-0"
				? ["gate wave-0", ...frozencontracts.map((entry) => `frozen-contract coverage: ${entry} -> 01-factory`)]
				: [`gate ${scenario}`];
			const gateHandoff: Record<string, jsonvalue> = { gate: scenario, presentation, warnings: [] };
			const gateControl: Record<string, jsonvalue> = {
				gate: scenario,
				checkedArtifacts,
				allowedDecisions: ["approved", "rejected", "revised", "stopped", "pivoted"],
				invalidationBoundary: [scenario === "wave-0" ? "taskgraph" : scenario],
				...(dispatchPreview ? { dispatch_preview: dispatchPreview } : {}),
			};
			const inputPayload: Record<string, jsonvalue> = {
				gate: scenario,
				decision: "approved",
				response: "approve",
				note: "approve",
				gate_handoff: gateHandoff,
				gate_control: gateControl,
			};
			for (const defect of ["exact", "hash", "path"] as const) {
				const forgedCheckedArtifacts = checkedArtifacts.map((entry, index) => index === 0
					? { ...entry, ...(defect === "hash" ? { sha256: hashbytes("forged-gate-artifact") } : defect === "path" ? { path: "forged-gate-artifact" } : {}) }
					: entry);
				const outputControl = defect === "exact" ? gateControl : { ...gateControl, checkedArtifacts: forgedCheckedArtifacts };
				const payload = machinepayload(sandbox, String(observed.contractFingerprint), written.sha256, "gate-record", phase, `gate/${scenario}/record/0`, {
					...inputPayload,
					payload: inputPayload,
					stepInput: {
						action: "gate-record",
						projectRoot: sandbox.projectroot,
						rootRunId: "root-run",
						effectKey: `gate/${scenario}/record/0`,
						expectedStateSha256: written.sha256,
						expectedPhase: phase,
						contractFingerprint: String(observed.contractFingerprint),
						payload: inputPayload,
					},
					stepOutput: {
						action: "gate-record",
						outcome: "complete",
						phase,
						status: "active",
						stateSha256: written.sha256,
						artifacts: [],
						gate_handoff: gateHandoff,
						gate_control: outputControl,
					},
				});
				const before = readFileSync(written.path);
				if (defect === "exact") {
					const verified = await verify(sandbox, payload, null);
					expect(verified.stateSha256).toBe(written.sha256);
				} else {
					await expect(verify(sandbox, payload, null)).rejects.toThrow();
					expect(readFileSync(written.path)).toEqual(before);
				}
			}
		}
	});
	test("gate record rejects output controls that replace a presented artifact hash", async () => {
		const sandbox = await opensandbox();
		const fixture = invalidationfixture(sandbox);
		const sourceArtifacts = fixture.state.artifacts as Record<string, jsonvalue>;
		const sourceRequirements = sourceArtifacts.requirements as Record<string, jsonvalue>;
		const sourceHtml = sourceRequirements.html as Record<string, jsonvalue>;
		const sourceMd = sourceRequirements.md as Record<string, jsonvalue>;
		const oldControl: Record<string, jsonvalue> = {
			gate: "requirements",
			checkedArtifacts: [
				{ role: "human", path: sourceHtml.path, sha256: sourceHtml.sha256 },
				{ role: "agent", path: sourceMd.path, sha256: sourceMd.sha256 },
			],
			allowedDecisions: ["approved", "rejected", "revised", "stopped", "pivoted"],
			invalidationBoundary: ["requirements"],
		};
		const handoff: Record<string, jsonvalue> = { gate: "requirements", presentation: ["gate requirements"], warnings: [] };
		const oldState = {
			...fixture.state,
			phase: "requirements",
			gates: [gate("thesis", "approved"), gate("requirements", "approved")],
			artifacts: sourceArtifacts,
			waves: [],
		};
		const oldWritten = persiststate(sandbox, oldState);
		const htmlPath = join(sandbox.projectroot, String(sourceHtml.path));
		writeFileSync(htmlPath, "requirements-html-post-task");
		const newHtml = { ...sourceHtml, sha256: hashbytes(readFileSync(htmlPath)), approved: true };
		const changed = persiststate(sandbox, {
			...oldState,
			artifacts: {
				...sourceArtifacts,
				requirements: { ...sourceRequirements, html: newHtml },
			},
		});
		const observed = await preflight(sandbox, { kind: "resume" });
		const newControl: Record<string, jsonvalue> = {
			...oldControl,
			checkedArtifacts: [
				{ role: "human", path: sourceHtml.path, sha256: newHtml.sha256 },
				{ role: "agent", path: sourceMd.path, sha256: sourceMd.sha256 },
			],
		};
		const inputPayload: Record<string, jsonvalue> = {
			gate: "requirements",
			decision: "approved",
			response: "approve",
			note: "approve",
			gate_handoff: handoff,
			gate_control: oldControl,
		};
		const payload = machinepayload(sandbox, String(observed.contractFingerprint), changed.sha256, "gate-record", "requirements", "gate/requirements/record/0", {
			...inputPayload,
			payload: inputPayload,
			stepInput: {
				action: "gate-record",
				projectRoot: sandbox.projectroot,
				rootRunId: "root-run",
				effectKey: "gate/requirements/record/0",
				expectedStateSha256: oldWritten.sha256,
				expectedPhase: "requirements",
				contractFingerprint: String(observed.contractFingerprint),
				payload: inputPayload,
			},
			stepOutput: {
				action: "gate-record",
				outcome: "complete",
				phase: "requirements",
				status: "active",
				stateSha256: changed.sha256,
				artifacts: [],
				gate_handoff: handoff,
				gate_control: newControl,
			},
		});
		await expect(verify(sandbox, payload, null)).rejects.toThrow();
	});
});
