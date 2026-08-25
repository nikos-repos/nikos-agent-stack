import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

type jsonprimitive = string | number | boolean | null;
type jsonvalue = jsonprimitive | jsonvalue[] | { [key: string]: jsonvalue };
type hookinput = jsonvalue;

const defaultSkillsRoot = "/home/niko/.omp/agent/skills";
const sourceFiles = [
	"FACTORY_USER_GUIDE.md",
	"factory-discovery/SKILL.md",
	"factory-recon/SKILL.md",
	"factory-requirements/SKILL.md",
	"factory-architecture/SKILL.md",
	"factory-taskgraph/SKILL.md",
	"factory-taskgraph/reference/tasks.schema.json",
	"factory-taskgraph/reference/routing.md",
	"factory-waves/SKILL.md",
	"factory-waves/reference/result.schema.json",
	"factory-build/SKILL.md",
	"factory-build/reference/probe-log.md",
	"new-project/SKILL.md",
	"new-project/reference/gates.md",
	"new-project/reference/state.schema.json",
] as const;
const controlFiles = ["factory-gatekeeper.md"] as const;
const phases = ["discovery", "recon", "thesis", "requirements", "architecture", "taskgraph", "execution", "finish"] as const;
const productGates = ["thesis", "requirements", "architecture", "wave-0"] as const;
const gateDecisions = ["approved", "rejected", "revised", "stopped", "pivoted"] as const;
const gateBoundaries: Record<(typeof productGates)[number], readonly string[]> = {
	thesis: ["recon"],
	requirements: ["requirements"],
	architecture: ["architecture"],
	"wave-0": ["taskgraph"],
};
const invalidationPlans = {
	recon: { phase: "recon", preserveArtifacts: ["brief"], resetArtifacts: ["recon", "requirements", "architecture", "tasks"], preserveGates: [], resetGates: ["thesis", "requirements", "architecture", "wave-0"] },
	requirements: { phase: "requirements", preserveArtifacts: ["brief", "recon"], resetArtifacts: ["requirements", "architecture", "tasks"], preserveGates: ["thesis"], resetGates: ["requirements", "architecture", "wave-0"] },
	architecture: { phase: "architecture", preserveArtifacts: ["brief", "recon", "requirements"], resetArtifacts: ["architecture", "tasks"], preserveGates: ["thesis", "requirements"], resetGates: ["architecture", "wave-0"] },
	taskgraph: { phase: "taskgraph", preserveArtifacts: ["brief", "recon", "requirements", "architecture"], resetArtifacts: ["tasks"], preserveGates: ["thesis", "requirements", "architecture"], resetGates: ["wave-0"] },
} as const;
const waveStatuses = ["pending", "dispatched", "accepted", "integrated", "failed"] as const;
const stateGates = ["research-permission", "thesis", "requirements", "architecture", "wave-0", "repo-create", "push", "worktree-cleanup"] as const;
const stateStatuses = ["active", "awaiting-approval", "blocked", "cancelled", "complete"] as const;
const actionNames = ["bootstrap", "discovery", "recon", "requirements", "architecture", "taskgraph", "gate-present", "gate-record", "repository", "wave", "finish", "restart-prepare", "verify"] as const;

export class factoryguarderror extends Error {
	readonly invariant: string;
	readonly observed: jsonvalue;

	constructor(invariant: string, message: string, observed: jsonvalue = null) {
		super(`${invariant}: ${message}; observed=${stablejson(observed)}`);
		this.name = "factoryguarderror";
		this.invariant = invariant;
		this.observed = observed;
	}
}

type statesnapshot = {
	state: Record<string, jsonvalue>;
	sha256: string;
	artifacts: jsonvalue[];
};
type artifactdrift = {
	artifact: string;
	path: string;
	expected: string;
	actual: string | null;
	reason: "missing" | "hash-mismatch";
	affectedPhase: string;
	invalidationBoundary: string;
};
type effectenvelope = {
	kind: string | null;
	key: string | null;
	runid: string | null;
	payload: Record<string, unknown>;
	ignored: boolean;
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
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new factoryguarderror("inv-01", `${path} must be an object`);
	return value as Record<string, unknown>;
}

function stringfield(value: Record<string, unknown>, field: string, path: string): string {
	const entry = value[field];
	if (typeof entry !== "string") throw new factoryguarderror("inv-01", `${path}.${field} must be a string`, entry === undefined ? null : jsonvalueof(entry));
	return entry;
}

function relativeinside(base: string, target: string): boolean {
	const offset = relative(resolve(base), resolve(target));
	return offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

function rootContainment(root: string, target: string, label: string, requireFile: boolean): string {
	if (!isAbsolute(root)) throw new factoryguarderror("inv-01", `${label} root must be absolute`, root);
	const rootResolved = resolve(root);
	const targetResolved = resolve(target);
	if (!relativeinside(rootResolved, targetResolved)) throw new factoryguarderror("inv-01", `${label} escapes root`, target);
	if (!existsSync(rootResolved)) throw new factoryguarderror("inv-01", `${label} root does not exist`, root);
	let rootReal: string;
	try {
		rootReal = realpathSync(rootResolved);
	} catch {
		throw new factoryguarderror("inv-01", `${label} root cannot be resolved`, root);
	}
	let cursor = rootResolved;
	const parts = relative(rootResolved, targetResolved).split(sep).filter(Boolean);
	for (const part of parts) {
		cursor = join(cursor, part);
		let stat;
		try { stat = lstatSync(cursor); } catch { continue; }
		if (!stat.isSymbolicLink()) continue;
		let destination: string;
		try { destination = resolve(dirname(cursor), readlinkSync(cursor)); } catch { throw new factoryguarderror("inv-01", `${label} symlink cannot be read`, cursor); }
		if (!relativeinside(rootResolved, destination) && !relativeinside(rootReal, destination)) throw new factoryguarderror("inv-01", `${label} symlink escapes root`, cursor);
		try {
			const destinationReal = realpathSync(destination);
			if (!relativeinside(rootReal, destinationReal)) throw new factoryguarderror("inv-01", `${label} symlink escapes root`, cursor);
			cursor = destinationReal;
		} catch (error) {
			if (error instanceof factoryguarderror) throw error;
			throw new factoryguarderror("inv-01", `${label} symlink is dangling`, cursor);
		}
	}
	if (requireFile) {
		try {
			if (!statSync(targetResolved).isFile()) throw new factoryguarderror("inv-01", `${label} must be a file`, target);
		} catch (error) {
			if (error instanceof factoryguarderror) throw error;
			throw new factoryguarderror("inv-01", `${label} must be a file`, target);
		}
	}
	return targetResolved;
}

function projectRoot(value: unknown): string {
	if (typeof value !== "string" || !isAbsolute(value)) throw new factoryguarderror("inv-01", "projectRoot must be absolute", value === undefined ? null : jsonvalueof(value));
	const root = resolve(value);
	rootContainment(root, root, "projectRoot", false);
	try { if (!statSync(root).isDirectory()) throw new factoryguarderror("inv-01", "projectRoot must be a directory", root); } catch (error) {
		if (error instanceof factoryguarderror) throw error;
		throw new factoryguarderror("inv-01", "projectRoot must be a directory", root);
	}
	return root;
}

function skillsRoot(value: unknown): string {
	const root = value === undefined || value === null ? defaultSkillsRoot : value;
	if (typeof root !== "string" || !isAbsolute(root)) throw new factoryguarderror("inv-11", "factorySkillsRoot must be absolute", root === undefined ? null : jsonvalueof(root));
	const resolved = resolve(root);
	rootContainment(resolved, resolved, "factorySkillsRoot", false);
	try { if (!statSync(resolved).isDirectory()) throw new factoryguarderror("inv-11", "factorySkillsRoot must be a directory", resolved); } catch (error) {
		if (error instanceof factoryguarderror) throw error;
		throw new factoryguarderror("inv-11", "factorySkillsRoot must be a directory", resolved);
	}
	return resolved;
}

function hashbytes(value: Buffer | string): string {
	return createHash("sha256").update(value).digest("hex");
}
function assertHash(value: unknown, path: string): string {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw new factoryguarderror("inv-01", `${path} must be a lowercase sha256`, value === undefined ? null : jsonvalueof(value));
	return value;
}

function fingerprint(root: string): { hash: string; files: Record<string, string> } {
	const files: Record<string, string> = {};
	for (const path of sourceFiles) {
		const absolute = rootContainment(root, join(root, path), `factory source ${path}`, true);
		files[path] = hashbytes(readFileSync(absolute));
	}
	const controlRoot = resolve(root, "..", "agents");
	for (const path of controlFiles) {
		const absolute = rootContainment(controlRoot, join(controlRoot, path), `factory control source agents/${path}`, true);
		files[`agents/${path}`] = hashbytes(readFileSync(absolute));
	}
	return { hash: hashbytes(stablejson({ root, files })), files };
}

function requireExactKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
	for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new factoryguarderror("inv-01", `${path}.${key} is not declared`, key);
}
function requireExactShape(value: Record<string, unknown>, required: readonly string[], path: string): void {
	requireExactKeys(value, required, path);
	for (const key of required) if (!Object.hasOwn(value, key)) throw new factoryguarderror("inv-12", `${path}.${key} is missing`, null);
}


function rfc3339(value: string): boolean {
	return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value) && Number.isFinite(Date.parse(value));
}

function artifactPhase(path: string): string {
	const match = /factory state\.artifacts\.([a-z]+)/u.exec(path);
	switch (match?.[1]) {
		case "brief": return "recon";
		case "recon": return "recon";
		case "requirements": return "requirements";
		case "architecture": return "architecture";
		case "tasks": return "taskgraph";
		default: return "finish";
	}
}
function artifactBoundary(path: string): string {
	const match = /factory state\.artifacts\.([a-z]+)/u.exec(path);
	return (match?.[1] === "recon" || match?.[1] === "brief") ? "thesis" : artifactPhase(path);
}
function dedupeDrift(entries: readonly artifactdrift[]): artifactdrift[] {
	const unique = entries.filter((entry, index, all) => all.findIndex((candidate) => stablejson(candidate) === stablejson(entry)) === index);
	return unique.sort((left, right) => {
		const leftKey = stablejson(left);
		const rightKey = stablejson(right);
		return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
	});
}


function validateArtifact(value: unknown, root: string, path: string, drift?: artifactdrift[]): Record<string, jsonvalue> {
	const artifact = objectrecord(value, path);
	requireExactKeys(artifact, ["path", "sha256", "approved"], path);
	const artifactPath = stringfield(artifact, "path", path);
	if (!artifactPath) throw new factoryguarderror("inv-01", `${path}.path must not be empty`, artifactPath);
	const hash = assertHash(artifact.sha256, `${path}.sha256`);
	if (typeof artifact.approved !== "boolean") throw new factoryguarderror("inv-01", `${path}.approved must be boolean`, artifact.approved === undefined ? null : jsonvalueof(artifact.approved));
	const absolute = rootContainment(root, isAbsolute(artifactPath) ? artifactPath : resolve(root, artifactPath), `${path}.path`, false);
	const evidence = { path: artifactPath, sha256: hash, approved: artifact.approved };
	const missing = (): Record<string, jsonvalue> => {
		if (!drift) throw new factoryguarderror("inv-12", `${path} file is missing`, { path: artifactPath, expected: hash, actual: null });
		drift.push({ artifact: path, path: artifactPath, expected: hash, actual: null, reason: "missing", affectedPhase: artifactPhase(path), invalidationBoundary: artifactBoundary(path) });
		return evidence;
	};
	let stats: Stats;
	try {
		stats = lstatSync(absolute);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return missing();
		throw new factoryguarderror("inv-12", `${path} file cannot be inspected`, { path: artifactPath, expected: hash });
	}
	if (stats.isSymbolicLink() || !stats.isFile() || (stats.mode & 0o444) === 0) throw new factoryguarderror("inv-12", `${path} file is not a readable regular file`, { path: artifactPath, expected: hash });
	let actual: string;
	try {
		actual = hashbytes(readFileSync(absolute));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return missing();
		throw new factoryguarderror("inv-12", `${path} file cannot be read`, { path: artifactPath, expected: hash });
	}
	if (actual !== hash) {
		if (!drift) throw new factoryguarderror("inv-12", `${path} hash differs from disk`, { path: artifactPath, expected: hash, actual });
		drift.push({ artifact: path, path: artifactPath, expected: hash, actual, reason: "hash-mismatch", affectedPhase: artifactPhase(path), invalidationBoundary: artifactBoundary(path) });
	}
	return evidence;
}

function validateState(value: unknown, root: string, drift?: artifactdrift[]): Record<string, jsonvalue> {
	const state = objectrecord(value, "factory state");
	requireExactKeys(state, ["schema_version", "project", "phase", "status", "updated_at", "gates", "artifacts", "waves", "blockers"], "factory state");
	if (state.schema_version !== "1.0") throw new factoryguarderror("inv-01", "state schema_version is unsupported", state.schema_version === undefined ? null : jsonvalueof(state.schema_version));
	const project = objectrecord(state.project, "factory state.project");
	requireExactKeys(project, ["id", "root", "remote"], "factory state.project");
	const projectId = stringfield(project, "id", "factory state.project");
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(projectId)) throw new factoryguarderror("inv-01", "state project id is invalid", projectId);
	const projectPath = stringfield(project, "root", "factory state.project");
	if (resolve(projectPath) !== resolve(root)) throw new factoryguarderror("inv-01", "state project root differs from requested root", projectPath);
	if (project.remote !== undefined) stringfield(project, "remote", "factory state.project");
	const phase = stringfield(state, "phase", "factory state");
	if (!phases.includes(phase as (typeof phases)[number])) throw new factoryguarderror("inv-01", "state phase is unsupported", phase);
	const status = stringfield(state, "status", "factory state");
	if (!stateStatuses.includes(status as (typeof stateStatuses)[number])) throw new factoryguarderror("inv-01", "state status is unsupported", status);
	const updated = stringfield(state, "updated_at", "factory state");
	if (!rfc3339(updated)) throw new factoryguarderror("inv-01", "state updated_at is invalid", updated);
	if (!Array.isArray(state.gates)) throw new factoryguarderror("inv-01", "state gates must be an array", state.gates === undefined ? null : jsonvalueof(state.gates));
	for (const [index, valueEntry] of state.gates.entries()) {
		const gate = objectrecord(valueEntry, `factory state.gates[${index}]`);
		requireExactKeys(gate, ["gate", "decision", "decided_at", "artifact_sha256", "note"], `factory state.gates[${index}]`);
		const name = stringfield(gate, "gate", `factory state.gates[${index}]`);
		if (!stateGates.includes(name as (typeof stateGates)[number])) throw new factoryguarderror("inv-01", "state gate is unsupported", name);
		const decision = stringfield(gate, "decision", `factory state.gates[${index}]`);
		if (!gateDecisions.includes(decision as (typeof gateDecisions)[number])) throw new factoryguarderror("inv-01", "state gate decision is unsupported", decision);
		const decidedAt = stringfield(gate, "decided_at", `factory state.gates[${index}]`);
		if (!rfc3339(decidedAt)) throw new factoryguarderror("inv-01", "state gate decided_at is invalid", decidedAt);
		if (gate.artifact_sha256 !== undefined) assertHash(gate.artifact_sha256, `factory state.gates[${index}].artifact_sha256`);
		if (gate.note !== undefined) stringfield(gate, "note", `factory state.gates[${index}]`);
	}
	const artifacts = objectrecord(state.artifacts, "factory state.artifacts");
	requireExactKeys(artifacts, ["brief", "recon", "requirements", "architecture", "tasks"], "factory state.artifacts");
	for (const [name, valueEntry] of Object.entries(artifacts)) {
		if (valueEntry === undefined) continue;
		if (name === "requirements" || name === "architecture") {
			const dual = objectrecord(valueEntry, `factory state.artifacts.${name}`);
			requireExactKeys(dual, ["html", "md"], `factory state.artifacts.${name}`);
			validateArtifact(dual.html, root, `factory state.artifacts.${name}.html`, drift);
			validateArtifact(dual.md, root, `factory state.artifacts.${name}.md`, drift);
		} else validateArtifact(valueEntry, root, `factory state.artifacts.${name}`, drift);
	}
	if (!Array.isArray(state.waves)) throw new factoryguarderror("inv-01", "state waves must be an array", state.waves === undefined ? null : jsonvalueof(state.waves));
	let previousIndex = -1;
	for (const [index, valueEntry] of state.waves.entries()) {
		const wave = objectrecord(valueEntry, `factory state.waves[${index}]`);
		requireExactKeys(wave, ["index", "status", "task_ids", "dispatched_at", "merge_commit", "integration_result", "review_result", "conflicts_resolved"], `factory state.waves[${index}]`);
		if (typeof wave.index !== "number" || !Number.isInteger(wave.index) || wave.index < 0 || wave.index <= previousIndex) throw new factoryguarderror("inv-01", "wave index is invalid or out of order", wave.index === undefined ? null : jsonvalueof(wave.index));
		previousIndex = wave.index;
		const waveStatus = stringfield(wave, "status", `factory state.waves[${index}]`);
		if (!waveStatuses.includes(waveStatus as (typeof waveStatuses)[number])) throw new factoryguarderror("inv-01", "wave status is unsupported", waveStatus);
		if (!Array.isArray(wave.task_ids) || !wave.task_ids.every((task) => typeof task === "string")) throw new factoryguarderror("inv-01", "wave task_ids are invalid", wave.task_ids === undefined ? null : jsonvalueof(wave.task_ids));
		if (wave.dispatched_at !== undefined) {
			const dispatchedAt = stringfield(wave, "dispatched_at", `factory state.waves[${index}]`);
			if (!rfc3339(dispatchedAt)) throw new factoryguarderror("inv-01", "wave dispatched_at is invalid", dispatchedAt);
		}
		for (const field of ["merge_commit", "integration_result", "review_result"] as const) if (wave[field] !== undefined) stringfield(wave, field, `factory state.waves[${index}]`);
		if (wave.conflicts_resolved !== undefined && (!Array.isArray(wave.conflicts_resolved) || !wave.conflicts_resolved.every((entry) => typeof entry === "string"))) throw new factoryguarderror("inv-01", "wave conflicts_resolved is invalid", jsonvalueof(wave.conflicts_resolved));
	}
	if (!Array.isArray(state.blockers)) throw new factoryguarderror("inv-01", "state blockers must be an array", state.blockers === undefined ? null : jsonvalueof(state.blockers));
	for (const [index, valueEntry] of state.blockers.entries()) {
		const blocker = objectrecord(valueEntry, `factory state.blockers[${index}]`);
		requireExactKeys(blocker, ["id", "class", "summary", "owner", "status", "task_id", "recommended"], `factory state.blockers[${index}]`);
		const id = stringfield(blocker, "id", `factory state.blockers[${index}]`);
		if (!id) throw new factoryguarderror("inv-01", "blocker id is empty", id);
		const blockerClass = stringfield(blocker, "class", `factory state.blockers[${index}]`);
		if (!["task-defect", "contract-defect", "environment", "external", "product-choice", "approval"].includes(blockerClass)) throw new factoryguarderror("inv-01", "blocker class is unsupported", blockerClass);
		const summary = stringfield(blocker, "summary", `factory state.blockers[${index}]`);
		if (summary.length === 0) throw new factoryguarderror("inv-01", "blocker summary must not be empty", summary);
		const owner = stringfield(blocker, "owner", `factory state.blockers[${index}]`);
		if (!["user", "orchestrator", "task-agent"].includes(owner)) throw new factoryguarderror("inv-01", "blocker owner is unsupported", owner);
		const blockerStatus = stringfield(blocker, "status", `factory state.blockers[${index}]`);
		if (!["open", "resolved"].includes(blockerStatus)) throw new factoryguarderror("inv-01", "blocker status is unsupported", blockerStatus);
		if (blocker.task_id !== undefined) stringfield(blocker, "task_id", `factory state.blockers[${index}]`);
		if (blocker.recommended !== undefined) stringfield(blocker, "recommended", `factory state.blockers[${index}]`);
	}
	return state as Record<string, jsonvalue>;
}

function readState(root: string, drift?: artifactdrift[]): statesnapshot | null {
	const path = rootContainment(root, join(root, ".factory/state.json"), "factory state", false);
	if (!existsSync(path)) return null;
	try { if (!lstatSync(path).isFile()) throw new factoryguarderror("inv-01", "factory state is not a regular file", path); } catch (error) {
		if (error instanceof factoryguarderror) throw error;
		throw new factoryguarderror("inv-01", "factory state cannot be inspected", path);
	}
	let parsed: unknown;
	try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch { throw new factoryguarderror("inv-01", "factory state is not valid json", path); }
	const state = validateState(parsed, root, drift);
	const artifactEvidence: jsonvalue[] = [];
	const artifacts = objectrecord(state.artifacts, "factory state.artifacts");
	for (const [name, valueEntry] of Object.entries(artifacts)) {
		if (valueEntry === undefined) continue;
		if (name === "requirements" || name === "architecture") {
			const dual = objectrecord(valueEntry, `factory state.artifacts.${name}`);
			for (const [kind, artifact] of Object.entries(dual)) {
				const checked = validateArtifact(artifact, root, `factory state.artifacts.${name}.${kind}`, drift);
				const role = kind === "html" ? "human" : kind === "md" ? "agent" : "primary";
				artifactEvidence.push({ role, path: String(checked.path), sha256: String(checked.sha256) });
			}
		} else {
			const checked = validateArtifact(valueEntry, root, `factory state.artifacts.${name}`, drift);
			artifactEvidence.push({ role: "primary", path: String(checked.path), sha256: String(checked.sha256) });
		}
	}
	return { state, sha256: hashbytes(readFileSync(path)), artifacts: artifactEvidence };
}

function inputRoot(input: Record<string, unknown>): string {
	const nested = input.input;
	if (nested && typeof nested === "object" && !Array.isArray(nested)) {
		const record = nested as Record<string, unknown>;
		if (typeof record.projectRoot === "string") return projectRoot(record.projectRoot);
	}
	if (typeof input.projectRoot === "string") return projectRoot(input.projectRoot);
	throw new factoryguarderror("inv-01", "projectRoot is missing", null);
}

function skillsRootFrom(record: Record<string, unknown>, payload: Record<string, unknown>): string {
	const nested = payload.payload;
	const nestedRecord = nested && typeof nested === "object" && !Array.isArray(nested) ? nested as Record<string, unknown> : null;
	return skillsRoot(record.factorySkillsRoot ?? payload.factorySkillsRoot ?? nestedRecord?.factorySkillsRoot);
}
function unwrapEffect(record: Record<string, unknown>): effectenvelope {
	const kind = typeof record.kind === "string" ? record.kind : null;
	const key = typeof record.key === "string" ? record.key : typeof record.effectKey === "string" ? record.effectKey : null;
	const runid = typeof record.runid === "string" ? record.runid : null;
	if (kind === "hook") {
		const wrapper = objectrecord(record.input, "effect_requested.hook.input");
		const hookid = stringfield(wrapper, "hookid", "effect_requested.hook.input");
		if (hookid === "factory.guard") return { kind, key, runid, payload: {}, ignored: true };
		return { kind, key, runid, payload: objectrecord(wrapper.input, "effect_requested.hook.payload"), ignored: false };
	}
	if (kind === "subprocess") {
		const wrapper = objectrecord(record.input, "effect_requested.subprocess.input");
		return { kind, key, runid, payload: objectrecord(wrapper.input, "effect_requested.subprocess.payload"), ignored: false };
	}
	if (kind === "task" || kind === "breakpoint") return { kind, key, runid, payload: objectrecord(record.input, `effect_requested.${kind}.input`), ignored: false };
	return { kind, key, runid, payload: record, ignored: false };
}
function isfactoryenvelope(payload: Record<string, unknown>): boolean {
	const fingerprintvalue = payload.contractFingerprint ?? payload.fingerprint;
	return typeof payload.projectRoot === "string" && typeof payload.rootRunId === "string" && typeof payload.action === "string" && typeof fingerprintvalue === "string";
}


function responseLabel(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	for (const key of ["decision", "response", "answer"]) {
		const candidate = record[key];
		if (typeof candidate === "string") return candidate;
	}
	return null;
}

function mappedDecision(value: unknown): (typeof gateDecisions)[number] | null {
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

function latestGate(state: Record<string, jsonvalue>, gate: string): Record<string, jsonvalue> | null {
	if (!Array.isArray(state.gates)) return null;
	let latest: Record<string, jsonvalue> | null = null;
	for (const valueEntry of state.gates) {
		if (!valueEntry || typeof valueEntry !== "object" || Array.isArray(valueEntry)) continue;
		const entry = valueEntry as Record<string, jsonvalue>;
		if (entry.gate === gate) latest = entry;
	}
	return latest;
}

function stateArtifactApproved(artifacts: Record<string, jsonvalue>, name: string): boolean {
	const value = artifacts[name];
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	if (name === "requirements" || name === "architecture") {
		const dual = value as Record<string, jsonvalue>;
		for (const kind of ["html", "md"]) {
			const artifact = dual[kind];
			if (!artifact || typeof artifact !== "object" || Array.isArray(artifact) || (artifact as Record<string, jsonvalue>).approved !== true) return false;
		}
		return true;
	}
	return (value as Record<string, jsonvalue>).approved === true;
}

function requireApprovedArtifact(artifacts: Record<string, jsonvalue>, name: string): void {
	if (!stateArtifactApproved(artifacts, name)) throw new factoryguarderror("inv-05", `upstream artifact ${name} is not approved`, artifacts[name] ?? null);
}

function stateDecision(state: Record<string, jsonvalue>, gate: string): string | null {
	if (!Array.isArray(state.gates)) return null;
	let latest: string | null = null;
	for (const valueEntry of state.gates) {
		if (!valueEntry || typeof valueEntry !== "object" || Array.isArray(valueEntry)) continue;
		const entry = valueEntry as Record<string, jsonvalue>;
		if (entry.gate === gate && typeof entry.decision === "string") latest = entry.decision;
	}
	return latest;
}


function gatePhase(value: unknown): string | null {
	switch (value) {
		case "thesis": return "thesis";
		case "requirements": return "requirements";
		case "architecture": return "architecture";
		case "wave-0": return "taskgraph";
		default: return null;
	}
}

function phaseForAction(action: string, payload?: Record<string, unknown>): string | null {
	switch (action) {
		case "bootstrap":
		case "discovery": return "discovery";
		case "recon": return "recon";
		case "requirements": return "requirements";
		case "gate-record":
		case "gate-present": return gatePhase(payload?.gate);
		case "architecture": return "architecture";
		case "taskgraph": return "taskgraph";
		case "repository":
		case "wave": return "execution";
		case "finish": return "finish";
		case "verify": {
			const affected = typeof payload?.affectedPhase === "string" ? payload.affectedPhase : null;
			return affected !== null && phases.includes(affected as (typeof phases)[number]) ? affected : "finish";
		}
		case "restart-prepare": return "finish";
		default: return null;
	}
}

function assertActionKey(action: string, key: string, payload: Record<string, unknown>): void {
	const phase = typeof payload.expectedPhase === "string" ? payload.expectedPhase : null;
	if (action === "bootstrap" && !/^bootstrap\/state(?:\/attempt\/[0-9]+)?$/.test(key)) throw new factoryguarderror("inv-02", "bootstrap key is not frozen", key);
	if (action === "repository" && !/^repository\/init(?:\/attempt\/[0-9]+)?$/.test(key)) throw new factoryguarderror("inv-02", "repository key is not frozen", key);
	if (action === "wave") {
		const index = payload.index ?? (payload.payload && typeof payload.payload === "object" && !Array.isArray(payload.payload) ? (payload.payload as Record<string, unknown>).index : undefined);
		if (typeof index !== "number" || !Number.isInteger(index) || !new RegExp(`^wave/${index}(?:/attempt/[0-9]+)?$`, "u").test(key)) throw new factoryguarderror("inv-02", "wave key is not frozen", key);
	}
	if (action === "finish" && !/^finish\/verify(?:\/attempt\/[1-9][0-9]*)?$/.test(key)) throw new factoryguarderror("inv-02", "finish key is not frozen", key);
	if (action === "verify") {
		const affected = typeof payload.affectedPhase === "string" ? payload.affectedPhase : null;
		if (affected !== null) {
			if (!phases.includes(affected as (typeof phases)[number]) || !new RegExp(`^phase/${affected}/attempt/[0-9]+$`, "u").test(key)) throw new factoryguarderror("inv-02", "verify invalidation key is not frozen", key);
		} else if (!/^finish\/verify\/attempt\/[1-9][0-9]*$/.test(key)) throw new factoryguarderror("inv-02", "finish verification key is not frozen", key);
	}
	if (action === "gate-record") {
		const gate = payload.gate;
		if (typeof gate !== "string" || gatePhase(gate) === null) throw new factoryguarderror("inv-05", "gate-record requires a valid gate", gate === undefined ? null : jsonvalueof(gate));
		if (!new RegExp(`^gate/${gate}/record/[0-9]+$`, "u").test(key)) throw new factoryguarderror("inv-02", "gate record key is not frozen", key);
	}
	if (action === "gate-present") {
		const gate = payload.gate;
		const gatephase = gatePhase(gate);
		if (!gatephase || phase !== gatephase) throw new factoryguarderror("inv-05", "gate presentation phase is invalid", { gate: gate === undefined ? null : jsonvalueof(gate), expectedPhase: phase === null ? null : phase });
		if (!new RegExp(`^phase/${gatephase}/attempt/[0-9]+$`, "u").test(key) && !new RegExp(`^gate/${gate === "wave-0" ? "wave-0" : gate}/decision/[0-9]+$`, "u").test(key)) throw new factoryguarderror("inv-02", "gate presentation key is not frozen", key);
	}
	if (action !== "bootstrap" && action !== "repository" && action !== "wave" && action !== "finish" && action !== "verify" && action !== "gate-record" && action !== "gate-present") {
		if (!phase || !new RegExp(`^phase/${phase}/attempt/[0-9]+$`, "u").test(key)) throw new factoryguarderror("inv-02", "phase key is not frozen", key);
	}
}

function assertRiskActionKey(key: string, payload: Record<string, unknown>): void {
	const risk = objectrecord(payload.riskRequest, "factory risk request");
	const id = stringfield(risk, "id", "factory risk request");
	if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) || !new RegExp(`^risk/${id}/attempt/[0-9]+$`, "u").test(key)) throw new factoryguarderror("inv-02", "risk action key is not frozen", key);
}

function requirePrerequisites(state: Record<string, jsonvalue>, action: string, payload: Record<string, unknown>): void {
	if (!actionNames.includes(action as (typeof actionNames)[number])) throw new factoryguarderror("inv-05", "unknown machine action", action);
	const phase = typeof payload.expectedPhase === "string" ? payload.expectedPhase : null;
	if (phase && !phases.includes(phase as (typeof phases)[number])) throw new factoryguarderror("inv-05", "expectedPhase is invalid", phase);
	const entry = payload.entry && typeof payload.entry === "object" && !Array.isArray(payload.entry) ? payload.entry as Record<string, unknown> : null;
	const finalRequirementsEntry = entry?.kind === "final-requirements";
	const artifacts = state.artifacts && typeof state.artifacts === "object" && !Array.isArray(state.artifacts) ? state.artifacts as Record<string, jsonvalue> : {};
	if (action === "recon" && artifacts.brief === undefined) throw new factoryguarderror("inv-05", "recon requires the discovery artifact", null);
	if (action === "requirements" && !finalRequirementsEntry) {
		if (stateDecision(state, "thesis") !== "approved") throw new factoryguarderror("inv-05", "requirements has no approved thesis prerequisite", stateDecision(state, "thesis"));
		requireApprovedArtifact(artifacts, "recon");
	}
	if ((action === "architecture" || (action === "gate-present" && payload.gate === "architecture")) && stateDecision(state, "requirements") !== "approved") throw new factoryguarderror("inv-05", "architecture has no approved requirements prerequisite", stateDecision(state, "requirements"));
	if (action === "architecture" || (action === "gate-present" && payload.gate === "architecture")) requireApprovedArtifact(artifacts, "requirements");
	if ((action === "taskgraph" || (action === "gate-present" && (payload.gate === "wave-0" || payload.expectedPhase === "taskgraph"))) && stateDecision(state, "architecture") !== "approved") throw new factoryguarderror("inv-05", "taskgraph has no approved architecture prerequisite", stateDecision(state, "architecture"));
	if (action === "taskgraph" || (action === "gate-present" && (payload.gate === "wave-0" || payload.expectedPhase === "taskgraph"))) requireApprovedArtifact(artifacts, "architecture");
	if (action === "repository" && stateDecision(state, "wave-0") !== "approved") throw new factoryguarderror("inv-05", "repository has no approved wave-0 prerequisite", stateDecision(state, "wave-0"));
	if (action === "repository") requireApprovedArtifact(artifacts, "tasks");
	if (action === "gate-present") {
		const gate = payload.gate;
		if (gate !== "thesis" && gate !== "requirements" && gate !== "architecture" && gate !== "wave-0") throw new factoryguarderror("inv-05", "gate-present requires a product gate", gate === undefined ? null : jsonvalueof(gate));
		if (gate === "thesis" && artifacts.recon === undefined) throw new factoryguarderror("inv-05", "thesis gate requires the recon artifact", null);
		if (gate === "requirements" && artifacts.requirements === undefined) throw new factoryguarderror("inv-05", "requirements gate requires the requirements artifacts", null);
		if (gate === "requirements" && entry?.kind !== "final-requirements") {
			if (stateDecision(state, "thesis") !== "approved") throw new factoryguarderror("inv-05", "requirements gate has no approved thesis prerequisite", stateDecision(state, "thesis"));
			requireApprovedArtifact(artifacts, "recon");
		}
		if (gate === "architecture" && artifacts.architecture === undefined) throw new factoryguarderror("inv-05", "architecture gate requires the architecture artifacts", null);
		if (gate === "architecture") {
			if (stateDecision(state, "requirements") !== "approved") throw new factoryguarderror("inv-05", "architecture gate has no approved requirements prerequisite", stateDecision(state, "requirements"));
			requireApprovedArtifact(artifacts, "requirements");
		}
		if (gate === "wave-0" && artifacts.tasks === undefined) throw new factoryguarderror("inv-05", "wave-0 gate requires the tasks artifact", null);
		if (gate === "wave-0") {
			if (stateDecision(state, "architecture") !== "approved") throw new factoryguarderror("inv-05", "wave-0 gate has no approved architecture prerequisite", stateDecision(state, "architecture"));
			requireApprovedArtifact(artifacts, "architecture");
		}
	}
	if (action === "gate-record") {
		const gate = payload.gate;
		if (gate !== "thesis" && gate !== "requirements" && gate !== "architecture" && gate !== "wave-0") throw new factoryguarderror("inv-05", "gate-record requires a product gate", gate === undefined ? null : jsonvalueof(gate));
		if (gate === "thesis" && artifacts.recon === undefined) throw new factoryguarderror("inv-05", "thesis gate record requires the recon artifact", null);
		if (gate === "requirements" && artifacts.requirements === undefined) throw new factoryguarderror("inv-05", "requirements gate record requires the requirements artifacts", null);
		if (gate === "requirements" && !finalRequirementsEntry) {
			if (stateDecision(state, "thesis") !== "approved") throw new factoryguarderror("inv-05", "requirements gate record has no approved thesis prerequisite", stateDecision(state, "thesis"));
			requireApprovedArtifact(artifacts, "recon");
		}
		if (gate === "architecture" && artifacts.architecture === undefined) throw new factoryguarderror("inv-05", "architecture gate record requires the architecture artifacts", null);
		if (gate === "architecture") {
			if (stateDecision(state, "requirements") !== "approved") throw new factoryguarderror("inv-05", "architecture gate record has no approved requirements prerequisite", stateDecision(state, "requirements"));
			requireApprovedArtifact(artifacts, "requirements");
		}
		if (gate === "wave-0" && artifacts.tasks === undefined) throw new factoryguarderror("inv-05", "wave-0 gate record requires the tasks artifact", null);
		if (gate === "wave-0") {
			if (stateDecision(state, "architecture") !== "approved") throw new factoryguarderror("inv-05", "wave-0 gate record has no approved architecture prerequisite", stateDecision(state, "architecture"));
			requireApprovedArtifact(artifacts, "architecture");
		}
	}
	if (action === "wave") {
		const index = payload.index;
		if (typeof index !== "number" || !Number.isInteger(index) || index < 0) throw new factoryguarderror("inv-05", "wave action requires an integer index", index === undefined ? null : jsonvalueof(index));
		if (stateDecision(state, "wave-0") !== "approved") throw new factoryguarderror("inv-05", "wave action has no approved wave-0 prerequisite", stateDecision(state, "wave-0"));
		requireApprovedArtifact(artifacts, "tasks");
		if (!Array.isArray(state.waves)) throw new factoryguarderror("inv-05", "wave action requires wave state", null);
		const waves = state.waves.filter((entryValue) => entryValue && typeof entryValue === "object" && !Array.isArray(entryValue)) as Record<string, jsonvalue>[];
		const wave = waves.find((entryValue) => entryValue.index === index);
		if (wave?.status === "integrated") throw new factoryguarderror("inv-15", `wave ${index} is already integrated`, wave);
		if (wave?.status === "failed") throw new factoryguarderror("inv-15", `wave ${index} is failed and cannot be retried unchanged`, wave);
		for (const previous of waves) if (typeof previous.index === "number" && previous.index < index && previous.status !== "integrated") throw new factoryguarderror("inv-05", `wave ${index} has an unresolved predecessor`, previous);
		if (index > 0 && !wave && !waves.some((entryValue) => entryValue.index === index - 1 && entryValue.status === "integrated")) throw new factoryguarderror("inv-05", `wave ${index} has no integrated predecessor`, index);
	}
}

function childidentity(rootRunId: string, effectKey: string, stepInput: unknown): string {
	const digest = createHash("sha256").update(`${rootRunId}\n${effectKey}\nfactory.step\n1.0.0\n${stablejson(stepInput)}`).digest("hex");
	return `child-${digest.slice(0, 32)}`;
}

function machinepayload(payload: Record<string, unknown>): Record<string, unknown> {
	const nested = payload.payload;
	if (!nested || typeof nested !== "object" || Array.isArray(nested)) return payload;
	return { ...(nested as Record<string, unknown>), ...payload };
}
const finishEvidence = [
	{ path: ".factory/evidence/finish/release.json", kind: "release", keys: ["kind", "result", "command", "observation", "merged_commit"] },
	{ path: ".factory/evidence/finish/smoke.json", kind: "smoke", keys: ["kind", "result", "command", "observation"] },
	{ path: ".factory/evidence/finish/primary-journey.json", kind: "primary-journey", keys: ["kind", "result", "command", "observation", "steps"] },
	{ path: ".factory/evidence/finish/critical-failure.json", kind: "critical-failure", keys: ["kind", "result", "command", "observation", "failure_path", "expected_failure"] },
	{ path: ".factory/evidence/finish/traceability.json", kind: "fr-nfr-traceability", keys: ["kind", "result", "command", "observation", "requirements"] },
] as const;

function finishRecord(root: string, expected: (typeof finishEvidence)[number]): Record<string, unknown> {
	const absolute = rootContainment(root, resolve(root, expected.path), `finish evidence ${expected.path}`, true);
	let parsed: unknown;
	try { parsed = JSON.parse(readFileSync(absolute, "utf8")); } catch { throw new factoryguarderror("inv-16", `finish evidence ${expected.path} is not valid json`, expected.path); }
	const record = objectrecord(parsed, `finish evidence ${expected.path}`);
	for (const key of Object.keys(record)) if (!expected.keys.includes(key as never)) throw new factoryguarderror("inv-16", `finish evidence ${expected.path}.${key} is not declared`, key);
	for (const key of expected.keys) if (key !== "command" && key !== "observation" && !Object.hasOwn(record, key)) throw new factoryguarderror("inv-16", `finish evidence ${expected.path}.${key} is missing`, null);
	if (record.kind !== expected.kind || record.result !== "pass") throw new factoryguarderror("inv-16", `finish evidence ${expected.path} failed`, record);
	const command = record.command;
	const observation = record.observation;
	const hasCommand = typeof command === "string" && command.length > 0;
	const hasObservation = typeof observation === "string" && observation.length > 0;
	if ((!hasCommand && !hasObservation) || ((expected.kind === "release" || expected.kind === "smoke") && (!hasCommand || !hasObservation))) throw new factoryguarderror("inv-16", `finish evidence ${expected.path} has no command or observation`, null);
	for (const field of ["command", "observation"] as const) if (record[field] !== undefined && (typeof record[field] !== "string" || record[field].length === 0)) throw new factoryguarderror("inv-16", `finish evidence ${expected.path}.${field} is empty`, null);
	if (expected.kind === "release" && (typeof record.merged_commit !== "string" || record.merged_commit.length === 0)) throw new factoryguarderror("inv-16", "release evidence is incomplete", record);
	if (expected.kind === "smoke" && (typeof command !== "string" || command.length === 0)) throw new factoryguarderror("inv-16", "smoke evidence is missing its command", record);
	if (expected.kind === "primary-journey" && (!Array.isArray(record.steps) || record.steps.length === 0 || !record.steps.every((step) => typeof step === "string" && step.length > 0))) throw new factoryguarderror("inv-16", "primary journey evidence is incomplete", record);
	if (expected.kind === "critical-failure" && (typeof record.failure_path !== "string" || typeof record.expected_failure !== "string" || !record.failure_path || !record.expected_failure)) throw new factoryguarderror("inv-16", "critical failure evidence is incomplete", record);
	return record;
}
const persistedResultFields = ["task_id", "status", "changed_files", "probe_log_path", "acceptance_results", "commands_run", "tests_written", "tests_omitted", "commit", "blocker", "verdict", "failure_class", "reason", "checks"] as const;
const passingCheckNames = ["identity", "ownership", "probe-log", "acceptance", "budget", "cadence"] as const;

function strictProbePath(root: string, taskId: string, value: unknown): boolean {
	if (typeof value !== "string" || value.length === 0) return false;
	const expected = resolve(root, ".worktrees", taskId, ".factory", "probes", `${taskId}.log`);
	const candidate = isAbsolute(value) ? resolve(value) : resolve(root, value);
	if (candidate !== expected) return false;
	try {
		const realRoot = realpathSync(root);
		const worktree = resolve(realRoot, ".worktrees", taskId);
		if (!statSync(worktree).isDirectory() || realpathSync(worktree) !== worktree) return false;
		const path = rootContainment(root, expected, `factory probe ${taskId}`, true);
		return path === expected && lstatSync(expected).isFile() && readFileSync(path).length > 0;
	} catch {
		return false;
	}
}

function authoritativeTaskAssignments(root: string, state: Record<string, jsonvalue>): Map<string, number> {
	const tasksPath = rootContainment(root, resolve(root, ".factory/tasks.json"), "factory tasks", true);
	const artifacts = objectrecord(state.artifacts, "factory state.artifacts");
	const taskArtifact = objectrecord(artifacts.tasks, "factory state.artifacts.tasks");
	if (taskArtifact.approved !== true) throw new factoryguarderror("inv-16", "factory tasks artifact is not approved", taskArtifact.approved === undefined ? null : jsonvalueof(taskArtifact.approved));
	if (stringfield(taskArtifact, "path", "factory state.artifacts.tasks") !== ".factory/tasks.json") throw new factoryguarderror("inv-16", "factory tasks artifact path differs from factory tasks", null);
	const taskHash = assertHash(taskArtifact.sha256, "factory state.artifacts.tasks.sha256");
	let bytes: Buffer;
	try {
		bytes = readFileSync(tasksPath);
	} catch {
		throw new factoryguarderror("inv-16", "factory tasks cannot be read", tasksPath);
	}
	if (hashbytes(bytes) !== taskHash) throw new factoryguarderror("inv-16", "factory tasks artifact hash differs from disk", { expected: taskHash, actual: hashbytes(bytes) });
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString("utf8"));
	} catch {
		throw new factoryguarderror("inv-16", "factory tasks are not valid json", tasksPath);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new factoryguarderror("inv-16", "factory tasks must be an object", parsed === null ? null : jsonvalueof(parsed));
	const tasks = parsed as Record<string, unknown>;
	if (!Array.isArray(tasks.tasks) || tasks.tasks.length === 0) throw new factoryguarderror("inv-16", "factory tasks.tasks must be a nonempty array", tasks.tasks === undefined ? null : jsonvalueof(tasks.tasks));
	const assignments = new Map<string, number>();
	for (const [index, value] of tasks.tasks.entries()) {
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new factoryguarderror("inv-16", `factory tasks.tasks[${index}] must be an object`, value === null ? null : jsonvalueof(value));
		const task = value as Record<string, unknown>;
		const taskId = task.id;
		if (typeof taskId !== "string" || !/^[0-9]{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(taskId)) throw new factoryguarderror("inv-16", `factory tasks.tasks[${index}].id is invalid`, taskId === undefined ? null : jsonvalueof(taskId));
		if (assignments.has(taskId)) throw new factoryguarderror("inv-16", `factory tasks.tasks[${index}].id is duplicated`, taskId);
		const wave = task.wave;
		if (typeof wave !== "number" || !Number.isInteger(wave) || wave < 0) throw new factoryguarderror("inv-16", `factory tasks.tasks[${index}].wave is invalid`, wave === undefined ? null : jsonvalueof(wave));
		assignments.set(taskId, wave);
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
		const tasksPath = rootContainment(root, resolve(root, ".factory/tasks.json"), "factory tasks", true);
		const state = objectrecord(JSON.parse(readFileSync(rootContainment(root, resolve(root, ".factory/state.json"), "factory state", true), "utf8")), "factory state");
		const taskArtifact = objectrecord(objectrecord(state.artifacts, "factory state.artifacts").tasks, "factory state.artifacts.tasks");
		if (stringfield(taskArtifact, "path", "factory state.artifacts.tasks") !== ".factory/tasks.json") return null;
		if (hashbytes(readFileSync(tasksPath)) !== assertHash(taskArtifact.sha256, "factory state.artifacts.tasks.sha256")) return null;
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
		state = objectrecord(JSON.parse(readFileSync(rootContainment(root, resolve(root, ".factory/state.json"), "factory state", true), "utf8")), "factory state");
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
		const tasksPath = rootContainment(root, resolve(root, ".factory/tasks.json"), "factory tasks", true);
		const statePath = rootContainment(root, resolve(root, ".factory/state.json"), "factory state", true);
		const state = objectrecord(JSON.parse(readFileSync(statePath, "utf8")), "factory state");
		const stateArtifacts = objectrecord(state.artifacts, "factory state.artifacts");
		const taskArtifact = objectrecord(stateArtifacts.tasks, "factory state.artifacts.tasks");
		if (stringfield(taskArtifact, "path", "factory state.artifacts.tasks") !== ".factory/tasks.json") return false;
		const taskHash = assertHash(taskArtifact.sha256, "factory state.artifacts.tasks.sha256");
		if (hashbytes(readFileSync(tasksPath)) !== taskHash) return false;
		if (!assignments) {
			const graph = objectrecord(JSON.parse(readFileSync(tasksPath, "utf8")), "factory tasks");
			if (!Array.isArray(graph.tasks)) return false;
			const matching = graph.tasks.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).id === taskId);
			if (matching.length !== 1) return false;
		} else if (!assignments.has(taskId)) return false;
		const resultPath = rootContainment(root, resolve(root, ".factory", "results", `${taskId}.json`), `factory result ${taskId}`, true);
		const result = objectrecord(JSON.parse(readFileSync(resultPath, "utf8")), `factory result ${taskId}`);
		const resultKeys = Object.keys(result);
		if (resultKeys.length < persistedResultFields.length || resultKeys.length > persistedResultFields.length + 1 || persistedResultFields.some((field) => !Object.hasOwn(result, field)) || resultKeys.some((key) => !persistedResultFields.includes(key as (typeof persistedResultFields)[number]) && key !== "contributing_factors")) return false;
		if (result.contributing_factors !== undefined && (!Array.isArray(result.contributing_factors) || !result.contributing_factors.every((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
			const record = entry as Record<string, unknown>;
			return Object.keys(record).length === 2 && Object.keys(record).every((key) => ["factor", "evidence"].includes(key)) && ["task defect", "contract defect", "environment defect", "external blocker"].includes(record.factor as string) && typeof record.evidence === "string" && record.evidence.length > 0;
		}))) return false;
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
			if (Object.keys(blocker).some((key) => !["type", "reason", "details"].includes(key)) || typeof blocker.type !== "string" || blocker.type.length === 0 || typeof blocker.reason !== "string" || blocker.reason.length === 0 || (blocker.details !== undefined && (typeof blocker.details !== "string" || blocker.details.length === 0))) return false;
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

function assertMergeWithinDeclaredUnion(root: string, state: Record<string, jsonvalue>, wave: Record<string, unknown>): void {
	if (typeof wave.index !== "number" || !Array.isArray(wave.task_ids) || wave.task_ids.length === 0) throw new factoryguarderror("inv-16", "factory state wave record is incomplete", wave.index ?? null);
	const mergeCommit = wave.merge_commit;
	if (typeof mergeCommit !== "string" || mergeCommit.length === 0) throw new factoryguarderror("inv-16", "factory state wave merge commit is missing", null);
	const first = taskWriteScope(root, wave.task_ids[0] as string);
	if (!first) throw new factoryguarderror("inv-16", "factory state wave has no reconcilable task graph", wave.index);
	const base = waveBaseRef(state, wave.index, first.baseRef);
	if (!base) throw new factoryguarderror("inv-16", "factory state wave has no prior merge commit to diff against", wave.index);
	const merged = commitChangedPaths(root, base, mergeCommit);
	if (!merged) throw new factoryguarderror("inv-16", "factory state wave merge commit cannot be diffed", mergeCommit);
	const declared = new Set<string>(first.hotspotWriters.keys());
	for (const taskIdValue of wave.task_ids as unknown[]) {
		const taskId = taskIdValue as string;
		const result = objectrecord(JSON.parse(readFileSync(rootContainment(root, resolve(root, ".factory", "results", `${taskId}.json`), `factory result ${taskId}`, true), "utf8")), `factory result ${taskId}`);
		const declaredPaths = declaredChangeSet(taskId, result.changed_files);
		if (!declaredPaths) throw new factoryguarderror("inv-16", `factory state wave task ${taskId} has an invalid changed-file manifest`, null);
		for (const pathValue of declaredPaths) declared.add(pathValue);
	}
	for (const pathValue of merged) if (!declared.has(pathValue)) throw new factoryguarderror("inv-16", `factory state wave merge touches an undeclared path: ${pathValue}`, mergeCommit);
}

function requireIntegratedWaveResults(root: string, state: Record<string, jsonvalue>): void {
	if (!Array.isArray(state.waves) || state.waves.length === 0) throw new factoryguarderror("inv-16", "factory state has no integrated waves", state.waves ?? null);
	const assignments = authoritativeTaskAssignments(root, state);
	const integratedTaskIds: string[][] = [];
	const integratedWaveIndexes: number[] = [];
	for (const [index, value] of state.waves.entries()) {
		const wave = objectrecord(value, `factory state.waves[${index}]`);
		if (wave.status !== "integrated" || typeof wave.merge_commit !== "string" || wave.merge_commit.length === 0 || !Array.isArray(wave.task_ids) || wave.task_ids.length === 0 || !wave.task_ids.every((task) => typeof task === "string" && task.length > 0)) throw new factoryguarderror("inv-16", "factory state has an incomplete wave", value);
		const taskIds = wave.task_ids as string[];
		const uniqueTaskIds = new Set(taskIds);
		if (uniqueTaskIds.size !== taskIds.length) throw new factoryguarderror("inv-16", "factory state wave task_ids contain duplicates", value);
		const expectedTaskIds = [...assignments.entries()].filter(([, taskWave]) => taskWave === wave.index).map(([taskId]) => taskId);
		if (expectedTaskIds.length !== taskIds.length || expectedTaskIds.some((taskId) => !uniqueTaskIds.has(taskId))) throw new factoryguarderror("inv-16", "factory state wave task_ids differ from authoritative task assignments", value);
		integratedTaskIds.push(taskIds);
		integratedWaveIndexes.push(wave.index as number);
		assertMergeWithinDeclaredUnion(root, state, wave);
	}
	for (const taskIds of integratedTaskIds) {
		for (const taskId of taskIds) if (!passingTask(root, taskId, assignments)) throw new factoryguarderror("inv-16", `factory state wave task ${taskId} has no strict passing result`, taskIds);
	}
	const recordedTaskIds = integratedTaskIds.reduce<string[]>((all, taskIds) => all.concat(taskIds), []);
	const recordedTaskSet = new Set(recordedTaskIds);
	if (
		recordedTaskSet.size !== recordedTaskIds.length
		|| recordedTaskSet.size !== assignments.size
		|| [...assignments.keys()].some((taskId) => !recordedTaskSet.has(taskId))
		|| [...recordedTaskSet].some((taskId) => !assignments.has(taskId))
	) throw new factoryguarderror("inv-16", "factory state integrated task coverage differs from authoritative task assignments", recordedTaskIds);
	const recordedWaveSet = new Set(integratedWaveIndexes);
	const assignmentWaveSet = new Set(assignments.values());
	if (
		recordedWaveSet.size !== integratedWaveIndexes.length
		|| recordedWaveSet.size !== assignmentWaveSet.size
		|| [...assignmentWaveSet].some((wave) => !recordedWaveSet.has(wave))
		|| [...recordedWaveSet].some((wave) => !assignmentWaveSet.has(wave))
	) throw new factoryguarderror("inv-16", "factory state integrated wave coverage differs from authoritative task assignments", integratedWaveIndexes);
}

function verifyFinishEvidence(root: string, payload: Record<string, unknown>, state: Record<string, jsonvalue> | null, required = false): void {
	const candidate = payload.finish ?? payload.stepOutput;
	if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
		if (required) throw new factoryguarderror("inv-16", "finish verification artifacts are missing", null);
		return;
	}
	const output = candidate as Record<string, unknown>;
	if (!Array.isArray(output.artifacts)) throw new factoryguarderror("inv-16", "finish verification artifacts are missing", null);
	if (output.artifacts.length !== finishEvidence.length) throw new factoryguarderror("inv-16", "finish verification requires exactly five artifacts", output.artifacts);
	let release: Record<string, unknown> | null = null;
	let smoke: Record<string, unknown> | null = null;
	for (const [index, expected] of finishEvidence.entries()) {
		const artifact = objectrecord(output.artifacts[index], `finish artifacts[${index}]`);
		if (Object.keys(artifact).some((key) => key !== "role" && key !== "path" && key !== "sha256") || artifact.role !== "agent" || artifact.path !== expected.path) throw new factoryguarderror("inv-16", `finish artifact ${expected.path} has an invalid envelope`, artifact);
		const expectedHash = assertHash(artifact.sha256, `finish artifacts[${index}].sha256`);
		const absolute = rootContainment(root, resolve(root, expected.path), `finish evidence ${expected.path}`, true);
		const actual = hashbytes(readFileSync(absolute));
		if (actual !== expectedHash) throw new factoryguarderror("inv-16", `finish evidence ${expected.path} hash differs from disk`, { expected: expectedHash, actual });
		const record = finishRecord(root, expected);
		if (expected.kind === "release") release = record;
		if (expected.kind === "smoke") smoke = record;
		if (expected.kind === "fr-nfr-traceability") {
			const mappings = record.requirements;
			if (!Array.isArray(mappings) || mappings.length === 0) throw new factoryguarderror("inv-16", "finish traceability is incomplete", null);
			const ids: string[] = [];
			for (const entryValue of mappings) {
				const mapping = objectrecord(entryValue, "finish traceability mapping");
				if (Object.keys(mapping).some((key) => key !== "id" && key !== "task_id")) throw new factoryguarderror("inv-16", "finish traceability mapping has an undeclared field", mapping);
				const id = stringfield(mapping, "id", "finish traceability mapping");
				stringfield(mapping, "task_id", "finish traceability mapping");
				if (!/^(?:fr|nfr)-[0-9]+$/.test(id) || ids.includes(id)) throw new factoryguarderror("inv-16", "finish traceability mapping is invalid or duplicated", mapping);
				ids.push(id);
			}
			ids.sort();
			const tasksPath = rootContainment(root, resolve(root, ".factory/tasks.json"), "factory tasks", true);
			const tasks = objectrecord(JSON.parse(readFileSync(tasksPath, "utf8")), "factory tasks");
			const expectedIds: string[] = [];
			const owners: Record<string, string> = {};
			if (!Array.isArray(tasks.tasks)) throw new factoryguarderror("inv-16", "finish traceability tasks are missing", null);
			for (const taskValue of tasks.tasks) {
				const task = objectrecord(taskValue, "factory task");
				const taskId = stringfield(task, "id", "factory task");
				if (!Array.isArray(task.owns)) throw new factoryguarderror("inv-16", "finish traceability task owns is invalid", task);
				for (const id of task.owns) if (typeof id === "string" && /^(?:fr|nfr)-[0-9]+$/.test(id)) {
					owners[id] = taskId;
					if (!expectedIds.includes(id)) expectedIds.push(id);
				}
			}
			expectedIds.sort();
			if (ids.length !== expectedIds.length || ids.some((id, mappingIndex) => id !== expectedIds[mappingIndex])) throw new factoryguarderror("inv-16", "finish traceability is incomplete", { expected: expectedIds, actual: ids });
			for (const entryValue of mappings) {
				const mapping = objectrecord(entryValue, "finish traceability mapping");
				const id = stringfield(mapping, "id", "finish traceability mapping");
				const taskId = stringfield(mapping, "task_id", "finish traceability mapping");
				if (owners[id] !== taskId || !passingTask(root, taskId)) throw new factoryguarderror("inv-16", "finish traceability references a non-owning or non-passing task", entryValue);
			}
		}
	}
	if (!state || !release || !smoke || typeof smoke.command !== "string") throw new factoryguarderror("inv-16", "finish evidence is missing release, smoke, or state authority", null);
	const tasks = objectrecord(JSON.parse(readFileSync(rootContainment(root, resolve(root, ".factory/tasks.json"), "factory tasks", true), "utf8")), "factory tasks");
	const cadence = objectrecord(tasks.cadence, "factory tasks.cadence");
	const smokeCommand = stringfield(cadence, "smoke_command", "factory tasks.cadence");
	if (smoke.command !== smokeCommand) throw new factoryguarderror("inv-16", "finish smoke command differs from tasks cadence", { expected: smokeCommand, actual: smoke.command });
	if (!Array.isArray(state.waves) || state.waves.length === 0) throw new factoryguarderror("inv-16", "finish state has no integrated waves", state.waves ?? null);
	const finalWave = objectrecord(state.waves[state.waves.length - 1], "factory state final wave");
	if (finalWave.status !== "integrated" || typeof finalWave.merge_commit !== "string" || finalWave.merge_commit.length === 0 || release.merged_commit !== finalWave.merge_commit) throw new factoryguarderror("inv-16", "release merged commit differs from final integrated state", finalWave);
}
function assertWaveZeroCoverage(tasks: Record<string, unknown>, presentation: unknown): void {
	const waves = tasks.waves;
	if (!Array.isArray(waves)) throw new factoryguarderror("inv-05", "wave-0 tasks waves are missing", null);
	const waveZero = waves.find((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).index === 0);
	const wave = objectrecord(waveZero, "factory tasks waves[0]");
	if (typeof wave.contract !== "string" || wave.contract.trim().length === 0) throw new factoryguarderror("inv-05", "wave-0 tasks contract is missing", null);
	const lines = wave.contract.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
	const contracts = Array.isArray(tasks.tasks) ? tasks.tasks.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).wave === 0 && (entry as Record<string, unknown>).kind === "contract") : [];
	if (contracts.length === 0) throw new factoryguarderror("inv-05", "wave-0 has no contract task", null);
	const interfaces = contracts.map((entry, index) => {
		const task = objectrecord(entry, `factory contract task[${index}]`);
		if (typeof task.interface !== "string" || task.interface.trim().length === 0) throw new factoryguarderror("inv-05", "wave-0 contract task has no interface", task);
		const target = objectrecord(task.target, "factory contract task.target");
		if (!Array.isArray(target.files) || target.files.length === 0 || !target.files.every((path) => typeof path === "string" && path.length > 0)) throw new factoryguarderror("inv-05", "wave-0 contract task has no target evidence", task);
		return task.interface;
	});
	const presentationLines = Array.isArray(presentation) ? presentation.filter((line): line is string => typeof line === "string") : [];
	for (const line of lines) {
		if (!interfaces.some((value) => value.includes(line))) throw new factoryguarderror("inv-05", `wave-0 contract line is not covered: ${line}`, null);
		if (!presentationLines.some((value) => value.includes(line))) throw new factoryguarderror("inv-05", `wave-0 contract line is absent from presentation: ${line}`, null);
	}
}

function gateArtifact(state: Record<string, jsonvalue>, name: string, role: string): Record<string, string> {
	const artifacts = objectrecord(state.artifacts, "factory state.artifacts");
	const artifact = objectrecord(artifacts[name], `factory state.artifacts.${name}`);
	return { role, path: stringfield(artifact, "path", `factory state.artifacts.${name}`), sha256: assertHash(artifact.sha256, `factory state.artifacts.${name}.sha256`) };
}

function verifyGateControl(root: string, state: statesnapshot, payload: Record<string, unknown>, action: string): void {
	const stepOutput = payload.stepOutput && typeof payload.stepOutput === "object" && !Array.isArray(payload.stepOutput) ? payload.stepOutput as Record<string, unknown> : null;
	if (action === "gate-record" && stepOutput) {
		for (const field of ["gate_control", "gate_handoff"] as const) {
			if (!Object.hasOwn(stepOutput, field)) continue;
			let matches = false;
			try {
				matches = Object.hasOwn(payload, field) && stablejson(stepOutput[field]) === stablejson(payload[field]);
			} catch {
				matches = false;
			}
			if (!matches) throw new factoryguarderror("inv-05", `gate-record stepOutput.${field} differs from presented payload`, stepOutput[field] === undefined ? null : jsonvalueof(stepOutput[field]));
		}
	}
	const candidate = action === "gate-present" && stepOutput ? stepOutput : payload;
	const control = objectrecord(candidate.gate_control ?? payload.gate_control, "factory gate control");
	const handoff = objectrecord(candidate.gate_handoff ?? payload.gate_handoff, "factory gate handoff");
	if (Object.keys(control).some((key) => !["gate", "checkedArtifacts", "allowedDecisions", "invalidationBoundary", "dispatch_preview"].includes(key)) || Object.keys(handoff).some((key) => !["gate", "presentation", "warnings"].includes(key))) throw new factoryguarderror("inv-05", "gate control contains an undeclared field", { control, handoff });
	const gate = control.gate;
	if (!state.state) throw new factoryguarderror("inv-05", "gate verification requires current factory state", null);
	const currentState = state.state;
	if (typeof gate !== "string" || !productGates.includes(gate as (typeof productGates)[number]) || handoff.gate !== gate || (typeof payload.gate === "string" && payload.gate !== gate)) throw new factoryguarderror("inv-05", "gate control, handoff, and payload gates differ", { gate: gate === undefined ? null : jsonvalueof(gate), handoff: handoff.gate === undefined ? null : jsonvalueof(handoff.gate), payload: payload.gate === undefined ? null : jsonvalueof(payload.gate) });
	if (action !== "gate-present" && action !== "gate-record") throw new factoryguarderror("inv-05", "gate control is attached to an unsupported action", action);
	if (!Array.isArray(control.allowedDecisions) || stablejson(control.allowedDecisions) !== stablejson([...gateDecisions])) throw new factoryguarderror("inv-05", "gate allowed decisions are not frozen", control.allowedDecisions === undefined ? null : jsonvalueof(control.allowedDecisions));
	if (gate === "requirements") {
		const entry = payload.entry && typeof payload.entry === "object" && !Array.isArray(payload.entry) ? payload.entry as Record<string, unknown> : null;
		if (entry?.kind !== "final-requirements") requireApprovedArtifact(objectrecord(currentState.artifacts, "factory state.artifacts"), "recon");
	}
	if (gate === "architecture") requireApprovedArtifact(objectrecord(currentState.artifacts, "factory state.artifacts"), "requirements");
	if (gate === "wave-0") requireApprovedArtifact(objectrecord(currentState.artifacts, "factory state.artifacts"), "architecture");
	if (!Array.isArray(control.invalidationBoundary) || stablejson(control.invalidationBoundary) !== stablejson(gateBoundaries[gate as (typeof productGates)[number]])) throw new factoryguarderror("inv-05", "gate invalidation boundary is not frozen", control.invalidationBoundary === undefined ? null : jsonvalueof(control.invalidationBoundary));
	if (!Array.isArray(handoff.presentation) || !handoff.presentation.every((line) => typeof line === "string") || !Array.isArray(handoff.warnings) || !handoff.warnings.every((line) => typeof line === "string")) throw new factoryguarderror("inv-05", "gate handoff is invalid", handoff);
	if (gate === "wave-0" && !handoff.presentation.some((line) => typeof line === "string" && /frozen[- ]contracts?.*coverage|coverage.*frozen[- ]contracts?/iu.test(line))) throw new factoryguarderror("inv-05", "wave-0 handoff is missing frozen contract coverage", handoff.presentation);
	const expected = gate === "thesis"
		? [gateArtifact(currentState, "brief", "primary"), gateArtifact(currentState, "recon", "primary")]
		: gate === "requirements"
			? (() => {
				const artifacts = objectrecord(currentState.artifacts, "factory state.artifacts");
				const dual = objectrecord(artifacts.requirements, "factory state.artifacts.requirements");
				return [gateArtifact({ artifacts: dual } as Record<string, jsonvalue>, "html", "human"), gateArtifact({ artifacts: dual } as Record<string, jsonvalue>, "md", "agent")];
			})()
			: gate === "architecture"
				? (() => {
					const artifacts = objectrecord(currentState.artifacts, "factory state.artifacts");
					const dual = objectrecord(artifacts.architecture, "factory state.artifacts.architecture");
					return [gateArtifact({ artifacts: dual } as Record<string, jsonvalue>, "html", "human"), gateArtifact({ artifacts: dual } as Record<string, jsonvalue>, "md", "agent")];
				})()
				: [gateArtifact(currentState, "tasks", "primary")];
	const checked = control.checkedArtifacts;
	if (!Array.isArray(checked) || checked.length !== expected.length) throw new factoryguarderror("inv-05", "gate checkedArtifacts are incomplete", checked === undefined ? null : jsonvalueof(checked));
	for (const [index, expectedArtifact] of expected.entries()) {
		const actual = objectrecord(checked[index], `factory gate checkedArtifacts[${index}]`);
		if (Object.keys(actual).length !== 3 || actual.role !== expectedArtifact.role || actual.path !== expectedArtifact.path || actual.sha256 !== expectedArtifact.sha256) throw new factoryguarderror("inv-05", "gate checkedArtifacts differ from current state artifacts", actual);
		const absolute = rootContainment(root, resolve(root, expectedArtifact.path), `gate artifact ${expectedArtifact.path}`, true);
		if (hashbytes(readFileSync(absolute)) !== expectedArtifact.sha256) throw new factoryguarderror("inv-12", `gate artifact ${expectedArtifact.path} hash differs from disk`, actual);
	}
	if (gate === "wave-0") {
		const taskPath = expected[0]?.path;
		if (!taskPath) throw new factoryguarderror("inv-05", "wave-0 tasks artifact is missing", null);
		const tasksPath = rootContainment(root, resolve(root, taskPath), "factory tasks", true);
		let parsed: unknown;
		try { parsed = JSON.parse(readFileSync(tasksPath, "utf8")); } catch { throw new factoryguarderror("inv-05", "wave-0 tasks artifact is not valid json", taskPath); }
		const tasks = objectrecord(parsed, "factory tasks");
		if (!Array.isArray(tasks.tasks)) throw new factoryguarderror("inv-05", "wave-0 tasks are missing", null);
		if (!Object.hasOwn(tasks, "dispatch_preview") || stablejson(tasks.dispatch_preview) !== stablejson(control.dispatch_preview)) throw new factoryguarderror("inv-05", "wave-0 dispatch preview differs from tasks.json", null);
		assertWaveZeroCoverage(tasks, handoff.presentation);
	}
}

function errorCode(value: unknown): string | null {
	if (!value || typeof value !== "object" || Array.isArray(value) || !("code" in value)) return null;
	const code = value.code;
	return typeof code === "string" ? code : null;
}

function assertEmptyResults(root: string): void {
	const resultsPath = rootContainment(root, resolve(root, ".factory", "results"), "factory results", false);
	try {
		const stats = lstatSync(resultsPath);
		if (stats.isSymbolicLink() || !stats.isDirectory()) throw new factoryguarderror("inv-12", "factory results authority is not an empty directory", resultsPath);
		if (readdirSync(resultsPath).length !== 0) throw new factoryguarderror("inv-12", "factory results authority is not empty after invalidation", resultsPath);
	} catch (error) {
		if (error instanceof factoryguarderror) throw error;
		if (errorCode(error) === "ENOENT") return;
		throw new factoryguarderror("inv-12", "factory results authority cannot be inspected", resultsPath);
	}
}

function verifyPostStepEvidence(
	root: string,
	state: statesnapshot,
	payload: Record<string, unknown>,
	action: string,
	rootRunId: string,
	effectKey: string,
	expectedPhase: string,
	fingerprint: string,
): void {
	const stepInput = objectrecord(payload.stepInput, "factory post-invalidation stepInput");
	const stepOutput = objectrecord(payload.stepOutput, "factory post-invalidation stepOutput");
	requireExactShape(stepInput, ["action", "projectRoot", "rootRunId", "effectKey", "expectedStateSha256", "expectedPhase", "contractFingerprint", "payload"], "factory post-invalidation stepInput");
	requireExactShape(stepOutput, ["action", "outcome", "phase", "status", "stateSha256", "artifacts"], "factory post-invalidation stepOutput");
	if (action !== "verify" || stringfield(stepInput, "action", "factory post-invalidation stepInput") !== action || stringfield(stepOutput, "action", "factory post-invalidation stepOutput") !== "verify") throw new factoryguarderror("inv-12", "post-invalidation step action does not match verify", null);
	if (projectRoot(stepInput.projectRoot) !== root) throw new factoryguarderror("inv-12", "post-invalidation step projectRoot differs from trusted root", stepInput.projectRoot === undefined ? null : jsonvalueof(stepInput.projectRoot));
	if (stringfield(stepInput, "rootRunId", "factory post-invalidation stepInput") !== rootRunId) throw new factoryguarderror("inv-12", "post-invalidation step rootRunId differs from the root effect", null);
	if (stringfield(stepInput, "effectKey", "factory post-invalidation stepInput") !== effectKey) throw new factoryguarderror("inv-12", "post-invalidation step effectKey differs from the root effect", null);
	if (stringfield(stepInput, "expectedPhase", "factory post-invalidation stepInput") !== expectedPhase || stringfield(stepOutput, "phase", "factory post-invalidation stepOutput") !== expectedPhase) throw new factoryguarderror("inv-12", "post-invalidation step phase differs from the expected phase", null);
	if (assertHash(stepInput.contractFingerprint, "factory post-invalidation stepInput.contractFingerprint") !== fingerprint) throw new factoryguarderror("inv-12", "post-invalidation step fingerprint differs from the pinned fingerprint", null);
	if (!Object.hasOwn(payload, "payload") || stablejson(stepInput.payload) !== stablejson(payload.payload)) throw new factoryguarderror("inv-12", "post-invalidation step payload differs from the root effect", null);
	const prior = assertHash(stepInput.expectedStateSha256, "factory post-invalidation stepInput.expectedStateSha256");
	if (prior === state.sha256) throw new factoryguarderror("inv-12", "post-invalidation step input does not bind a prior state", { prior, current: state.sha256 });
	const outcome = stringfield(stepOutput, "outcome", "factory post-invalidation stepOutput");
	const status = stringfield(stepOutput, "status", "factory post-invalidation stepOutput");
	if (outcome !== "complete" || status !== "active") throw new factoryguarderror("inv-12", "post-invalidation step output is not complete and active", { outcome, status });
	if (!Array.isArray(stepOutput.artifacts)) throw new factoryguarderror("inv-12", "post-invalidation step output artifacts must be an array", null);
	const current = assertHash(stepOutput.stateSha256, "factory post-invalidation stepOutput.stateSha256");
	if (current !== state.sha256 || current === prior) throw new factoryguarderror("inv-12", "post-invalidation step output does not bind a changed current state", { expected: state.sha256, prior, actual: current });
}

function verifyInvalidationPost(root: string, state: statesnapshot, payload: Record<string, unknown>): void {
	const affected = payload.affectedPhase;
	if (typeof affected !== "string" || !Object.hasOwn(invalidationPlans, affected)) throw new factoryguarderror("inv-12", "artifact invalidation boundary is unsupported", affected === undefined ? null : jsonvalueof(affected));
	const plan = invalidationPlans[affected as keyof typeof invalidationPlans];
	if (!state.state) throw new factoryguarderror("inv-12", "artifact invalidation produced no state", null);
	if (state.state.phase !== plan.phase || state.state.status !== "active") throw new factoryguarderror("inv-12", "artifact invalidation returned an unexpected phase or status", { phase: state.state.phase, status: state.state.status, expectedPhase: plan.phase, expectedStatus: "active" });
	const previous = objectrecord(payload.previousState, "artifact invalidation previousState");
	if (previous.schema_version !== state.state.schema_version || stablejson(previous.project) !== stablejson(state.state.project)) throw new factoryguarderror("inv-12", "artifact invalidation changed project or schema authority", null);
	if (stablejson(previous.blockers) !== stablejson(state.state.blockers)) throw new factoryguarderror("inv-12", "artifact invalidation changed blocker authority", null);
	const previousArtifacts = objectrecord(previous.artifacts, "artifact invalidation previousState.artifacts");
	const currentArtifacts = objectrecord(state.state.artifacts, "factory state.artifacts");
	const driftEntries = Array.isArray(payload.drift) ? payload.drift : [];
	const driftedBrief = affected === "recon" && driftEntries.some((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).artifact === "factory state.artifacts.brief");
	const resetArtifacts = (driftedBrief ? ["brief", ...plan.resetArtifacts] : plan.resetArtifacts) as readonly string[];
	const artifactNames = [...new Set([...Object.keys(previousArtifacts), ...Object.keys(currentArtifacts)])];
	for (const name of artifactNames) {
		if (resetArtifacts.includes(name)) {
			if (Object.hasOwn(currentArtifacts, name)) throw new factoryguarderror("inv-12", "artifact invalidation retained an affected or downstream artifact", name);
			continue;
		}
		if (Object.hasOwn(previousArtifacts, name) !== Object.hasOwn(currentArtifacts, name) || (Object.hasOwn(previousArtifacts, name) && stablejson(previousArtifacts[name]) !== stablejson(currentArtifacts[name]))) throw new factoryguarderror("inv-12", "artifact invalidation changed an upstream artifact", name);
	}
	const previousGates = Array.isArray(previous.gates) ? previous.gates : [];
	const currentGates = Array.isArray(state.state.gates) ? state.state.gates : [];
	const resetGates = plan.resetGates as readonly string[];
	const expectedGates = previousGates.filter((entry) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return true;
		const gate = (entry as Record<string, jsonvalue>).gate;
		return typeof gate !== "string" || !resetGates.includes(gate);
	});
	if (stablejson(currentGates) !== stablejson(expectedGates)) throw new factoryguarderror("inv-12", "artifact invalidation changed upstream gates or retained affected gates", null);
	if (!Array.isArray(state.state.waves) || state.state.waves.length !== 0) throw new factoryguarderror("inv-12", "artifact invalidation retained wave authority", state.state.waves);

	assertEmptyResults(root);
}

function assertFactoryScope(record: Record<string, unknown>, payload: Record<string, unknown>, operation: string | null): void {
	const processId = record.processid ?? payload.processid;
	const processVersion = record.processversion ?? payload.processversion;
	const blueprintName = record.blueprintname ?? payload.blueprintname;
	const blueprintVersion = record.blueprintversion ?? payload.blueprintversion;
	if (operation !== null && (processId !== "factory.new-project" && processId !== "factory.step")) throw new factoryguarderror("inv-09", "factory.guard requires a factory process owner", processId === undefined || processId === null ? null : jsonvalueof(processId));
	if (operation !== null && processVersion !== "1.0.0") throw new factoryguarderror("inv-09", "factory.guard requires the frozen process version", processVersion === undefined || processVersion === null ? null : jsonvalueof(processVersion));
	if (operation !== null && blueprintName !== "factory-workflow") throw new factoryguarderror("inv-09", "factory.guard requires the factory blueprint", blueprintName === undefined || blueprintName === null ? null : jsonvalueof(blueprintName));
	if (operation !== null && blueprintVersion !== "1.0.0") throw new factoryguarderror("inv-09", "factory.guard requires the frozen blueprint version", blueprintVersion === undefined || blueprintVersion === null ? null : jsonvalueof(blueprintVersion));
	if (processId !== undefined && processId !== "factory.new-project" && processId !== "factory.step") throw new factoryguarderror("inv-09", "factory.guard is scoped to the factory processes", processId === null ? null : jsonvalueof(processId));
	if (processVersion !== undefined && processVersion !== "1.0.0") throw new factoryguarderror("inv-09", "factory.guard process version is unsupported", processVersion === null ? null : jsonvalueof(processVersion));
	if (blueprintName !== undefined && blueprintName !== "factory-workflow") throw new factoryguarderror("inv-09", "factory.guard blueprint scope is unsupported", blueprintName === null ? null : jsonvalueof(blueprintName));
	if (blueprintVersion !== undefined && blueprintVersion !== "1.0.0") throw new factoryguarderror("inv-09", "factory.guard blueprint version is unsupported", blueprintVersion === null ? null : jsonvalueof(blueprintVersion));
}

function verifyRequest(input: Record<string, unknown>, root: string, sources: { hash: string }, envelope: effectenvelope): { state: statesnapshot | null; action: string; payload: Record<string, unknown>; drift: artifactdrift[] } {
	const rawPayload = envelope.payload;
	const payload = machinepayload(rawPayload);
	const key = envelope.key;
	if (key === null) throw new factoryguarderror("inv-02", "effect key is missing", null);
	if (input.operation === "verify" && typeof payload.action !== "string") throw new factoryguarderror("inv-02", "explicit verification requires an action", null);
	const action = typeof payload.action === "string" ? payload.action : "verify";
	if (!actionNames.includes(action as (typeof actionNames)[number])) throw new factoryguarderror("inv-05", "unknown machine action", action);
	const expectedPhase = payload.expectedPhase;
	const requiredPhase = phaseForAction(action, payload);
	if ((action === "gate-present" || action === "gate-record") && requiredPhase === null) throw new factoryguarderror("inv-05", `${action} requires a valid gate`, payload.gate === undefined ? null : jsonvalueof(payload.gate));
	if (requiredPhase && expectedPhase !== requiredPhase) throw new factoryguarderror("inv-05", "expectedPhase does not match action", { action, expectedPhase: expectedPhase === undefined ? null : jsonvalueof(expectedPhase), requiredPhase });
	const declaredRoot = projectRoot(payload.projectRoot);
	if (declaredRoot !== root) throw new factoryguarderror("inv-01", "effect projectRoot differs from trusted root", declaredRoot);
	const rootRunId = stringfield(payload, "rootRunId", "factory effect");
	if (envelope.runid && action !== "verify" && envelope.kind !== "hook" && envelope.kind !== "breakpoint" && envelope.kind !== "task" && envelope.kind !== "subprocess") throw new factoryguarderror("inv-09", "effect run identity is unsupported", envelope.runid);
	const declaredKey = stringfield(payload, "effectKey", "factory effect");
	const stepInput = payload.stepInput && typeof payload.stepInput === "object" && !Array.isArray(payload.stepInput) ? payload.stepInput as Record<string, unknown> : null;
	const actionKey = input.operation === "verify" && envelope.kind === "hook" && stepInput ? stringfield(stepInput, "effectKey", "factory.step.input") : key;
	if (declaredKey !== actionKey) throw new factoryguarderror("inv-02", "declared effect key differs from original effect key", { declared: declaredKey, key: actionKey });
	const expectedFingerprint = payload.contractFingerprint ?? payload.fingerprint;
	if (typeof expectedFingerprint !== "string" || expectedFingerprint !== sources.hash) throw new factoryguarderror("inv-11", "factory source fingerprint differs from pinned source", { expected: expectedFingerprint === undefined ? null : jsonvalueof(expectedFingerprint), actual: sources.hash });
	const pinnedFingerprint = expectedFingerprint;
	const drift: artifactdrift[] = [];
	let postInvalidation = input.operation === "verify" && action === "verify" && payload.affectedPhase !== undefined && (Object.hasOwn(payload, "stepInput") || Object.hasOwn(payload, "stepOutput"));
	const collectDrift = (action === "verify" && payload.affectedPhase !== undefined) || postInvalidation;
	const state = readState(root, collectDrift ? drift : undefined);
	if (!postInvalidation && action === "verify" && payload.affectedPhase !== undefined && state && payload.previousState !== undefined) {
		const previousState = objectrecord(payload.previousState, "artifact invalidation previousState");
		postInvalidation = stablejson(previousState) !== stablejson(state.state);
	}
	const currentDrift = dedupeDrift(drift);
	if (!postInvalidation && action === "verify" && payload.affectedPhase !== undefined) {
		if (!state) throw new factoryguarderror("inv-12", "artifact invalidation requires current state", null);
		if (!Array.isArray(payload.drift) || stablejson(payload.drift) !== stablejson(currentDrift)) throw new factoryguarderror("inv-12", "artifact invalidation drift differs from current disk", { expected: jsonvalueof(payload.drift ?? null), actual: currentDrift });
		if (typeof payload.invalidationBoundary !== "string" || payload.invalidationBoundary !== payload.affectedPhase) throw new factoryguarderror("inv-12", "artifact invalidation boundary differs from affected phase", { boundary: payload.invalidationBoundary ?? null, affectedPhase: payload.affectedPhase });
		const previousState = objectrecord(payload.previousState, "artifact invalidation previousState");
		if (stablejson(previousState) !== stablejson(state.state)) throw new factoryguarderror("inv-12", "artifact invalidation previousState differs from current state", null);
	}

	const expected = payload.expectedStateSha256;
	const restartMoved = postInvalidation && action === "restart-prepare" && expected === null;
	const riskEffect = envelope.kind === "task" && payload.riskRequest !== undefined;
	const machineEffect = envelope.kind === "subprocess" || (envelope.kind === "task" && !riskEffect);
	if (state) {
		if (!restartMoved && (expected === undefined || expected === null || expected === "" || expected !== state.sha256)) throw new factoryguarderror("inv-01", "factory state hash is stale or absent", { expected: expected === undefined ? null : jsonvalueof(expected), actual: state.sha256 });
	} else if (expected !== null && expected !== undefined) {
		throw new factoryguarderror("inv-01", "missing factory state requires null expectedStateSha256", jsonvalueof(expected));
	} else if (!restartMoved && machineEffect && action !== "bootstrap") {
		throw new factoryguarderror("inv-01", "missing factory state for non-bootstrap machine effect", null);
	}
	if (input.operation === "verify" && action === "gate-record" && payload.decision === "approved" && state) {
		const gate = payload.gate;
		const artifacts = objectrecord(state.state?.artifacts, "factory state.artifacts");
		if (gate === "requirements" || gate === "architecture") requireApprovedArtifact(artifacts, gate);
		if (gate === "wave-0") requireApprovedArtifact(artifacts, "tasks");
	}
	if (state && machineEffect && action !== "bootstrap") requirePrerequisites(state.state, action, payload);
	if (envelope.kind === "subprocess" && envelope.runid !== rootRunId) throw new factoryguarderror("inv-09", "subprocess is not owned by root run", { runid: envelope.runid, rootRunId });
	if (envelope.kind === "breakpoint" && envelope.runid !== rootRunId) throw new factoryguarderror("inv-09", "breakpoint is not owned by root run", { runid: envelope.runid, rootRunId });
	if (riskEffect && envelope.runid !== rootRunId) throw new factoryguarderror("inv-09", "risk effect is not owned by root run", { runid: envelope.runid, rootRunId });
	if (envelope.kind === "task" && !riskEffect) {
		const childRunId = stringfield(payload, "childRunId", "factory task");
		if (envelope.runid !== childRunId) throw new factoryguarderror("inv-09", "task child identity differs from engine run", { runid: envelope.runid, childRunId });
		const stepInput = payload.stepInput;
		if (!stepInput || typeof stepInput !== "object" || Array.isArray(stepInput)) throw new factoryguarderror("inv-09", "task child identity input is missing", null);
		if (childidentity(rootRunId, declaredKey, stepInput) !== childRunId) throw new factoryguarderror("inv-09", "task child identity is not deterministic", childRunId);
	}
	if (machineEffect || input.operation === "verify") assertActionKey(action, actionKey, payload);
	if (riskEffect) assertRiskActionKey(key, payload);
	if (machineEffect && action === "gate-present") {
		const phase = typeof payload.expectedPhase === "string" ? payload.expectedPhase : null;
		const gatephase = gatePhase(payload.gate);
		if (!phase || !gatephase || !new RegExp(`^phase/${gatephase}/attempt/[0-9]+$`, "u").test(key)) throw new factoryguarderror("inv-02", "machine gate presentation key is not frozen", key);
	}
	if (envelope.kind === "breakpoint") {
		const expectedInputPhase = typeof payload.expectedPhase === "string" ? payload.expectedPhase : null;
		const inputPattern = expectedInputPhase && phases.includes(expectedInputPhase as (typeof phases)[number]) ? new RegExp(`^input/${expectedInputPhase}/[a-z0-9][a-z0-9._-]{0,63}/[0-9]+$`, "u") : null;
		if ((!inputPattern || !inputPattern.test(key)) && !/^gate\/(?:thesis|requirements|architecture|wave-0)\/decision\/[0-9]+$/.test(key)) throw new factoryguarderror("inv-02", "breakpoint key is not frozen", key);
	}
	if (!postInvalidation && action === "verify" && payload.affectedPhase !== undefined) {
		if (currentDrift.length === 0) throw new factoryguarderror("inv-12", "artifact invalidation has no current drift", null);
		if (!Array.isArray(payload.drift) || stablejson(payload.drift) !== stablejson(currentDrift)) throw new factoryguarderror("inv-12", "artifact invalidation drift differs from current disk", { expected: jsonvalueof(payload.drift ?? null), actual: currentDrift });
		if (typeof payload.invalidationBoundary !== "string" || payload.invalidationBoundary !== payload.affectedPhase) throw new factoryguarderror("inv-12", "artifact invalidation boundary differs from affected phase", { boundary: payload.invalidationBoundary ?? null, affectedPhase: payload.affectedPhase });
	}
	if (postInvalidation && currentDrift.length !== 0) throw new factoryguarderror("inv-12", "post-invalidation verification found current artifact drift", currentDrift);
	if (postInvalidation && action === "verify" && payload.affectedPhase !== undefined) {
		if (!state) throw new factoryguarderror("inv-12", "post-invalidation verification requires current state", null);
		verifyPostStepEvidence(root, state, payload, action, rootRunId, declaredKey, stringfield(payload, "expectedPhase", "factory effect"), pinnedFingerprint);
		verifyInvalidationPost(root, state, payload);
	}
	if (input.operation === "verify" && (action === "gate-present" || action === "gate-record")) {
		if (!state) throw new factoryguarderror("inv-05", "gate verification requires current factory state", null);
		verifyGateControl(root, state, payload, action);
	}
	if (input.operation === "verify" && action === "gate-record") {
		const gate = payload.gate;
		const decision = payload.decision;
		const response = payload.response;
		const label = responseLabel(response);
		const mapped = mappedDecision(response);
		if (typeof gate !== "string" || gatePhase(gate) === null) throw new factoryguarderror("inv-05", "gate-record requires a valid gate", gate === undefined ? null : jsonvalueof(gate));
		if (typeof decision !== "string" || !gateDecisions.includes(decision as (typeof gateDecisions)[number])) throw new factoryguarderror("inv-05", "gate-record decision is invalid", decision === undefined ? null : jsonvalueof(decision));
		if (!label || !mapped || mapped !== decision) throw new factoryguarderror("inv-05", "gate-record response does not map to requested decision", { response: response === undefined ? null : jsonvalueof(response), decision });
		const latest = state ? latestGate(state.state, gate) : null;
		if (!latest || latest.decision !== decision || latest.note !== label) throw new factoryguarderror("inv-05", "latest gate-record decision or note differs from response", { gate, decision, latest: latest ?? null, response: label });
	}
	if (input.operation === "verify" && action === "verify") {
		const invalidation = payload.affectedPhase !== undefined;
		if (!invalidation && (!state || state.state.phase !== "finish" || state.state.status !== "complete")) throw new factoryguarderror("inv-05", "factory state is not complete at finish verification", state?.state ?? null);
		if (!invalidation && state) {
			requireIntegratedWaveResults(root, state.state);
			if (!Array.isArray(state.state.blockers) || state.state.blockers.some((entry) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, jsonvalue>).status !== "resolved")) throw new factoryguarderror("inv-05", "factory state has unresolved blockers", state.state.blockers);
		}
	}
	if (input.operation === "verify" && action === "finish") {
		if (!state || state.state.phase !== "finish" || state.state.status !== "complete") throw new factoryguarderror("inv-05", "factory state is not complete at finish checkpoint", state?.state ?? null);
		requireIntegratedWaveResults(root, state.state);
	}
	if (input.operation === "verify" && (action === "finish" || (action === "verify" && payload.affectedPhase === undefined))) verifyFinishEvidence(root, payload, state?.state ?? null, true);
	if (action === "bootstrap" && input.operation !== "verify") {
		const entry = payload.entry;
		const entryRecord = entry && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : null;
		const kind = entryRecord?.kind;
		if (kind !== "rough-idea" && kind !== "spec" && kind !== "final-requirements") throw new factoryguarderror("inv-03", "bootstrap requires a new entry kind", kind === undefined ? null : jsonvalueof(kind));
		if (state) throw new factoryguarderror("inv-03", "bootstrap cannot replace existing factory state", state.sha256);
	}
	return { state, action, payload, drift: currentDrift };
}

async function runGuard(input: hookinput): Promise<jsonvalue> {
	const record = objectrecord(input, "factory.guard.input");
	const envelope = unwrapEffect(record);
	if (envelope.ignored) return { ignored: true };
	const operation = record.operation === "preflight" || record.operation === "verify" ? record.operation : null;
	const payload = machinepayload(envelope.payload);
	assertFactoryScope(record, payload, operation);
	if (operation === null && envelope.kind !== null && !isfactoryenvelope(payload)) return { ignored: true };
	const root = inputRoot(payload);
	const skills = skillsRootFrom(record, payload);
	const sources = fingerprint(skills);
	if (operation === "preflight") {
		const entry = record.entry && typeof record.entry === "object" && !Array.isArray(record.entry) ? record.entry as Record<string, unknown> : payload.entry && typeof payload.entry === "object" && !Array.isArray(payload.entry) ? payload.entry as Record<string, unknown> : null;
		const kind = entry?.kind;
		const drift: artifactdrift[] = [];
		const state = readState(root, kind === "resume" ? drift : undefined);
		if ((kind === "resume" || kind === "restart") && !state) throw new factoryguarderror("inv-05", `${kind} requires existing schema-valid factory state`, null);
		if ((kind === "rough-idea" || kind === "spec" || kind === "final-requirements") && state) throw new factoryguarderror("inv-05", `${kind} requires absent factory state`, state.sha256);
		const uniqueDrift = dedupeDrift(drift);
		const phaseOrder: Record<string, number> = { discovery: 0, recon: 1, thesis: 2, requirements: 3, architecture: 4, taskgraph: 5, execution: 6, finish: 7 };
		const earliestAffectedPhase = uniqueDrift.reduce<string | null>((current, entryValue) => current === null || (phaseOrder[entryValue.affectedPhase] ?? 99) < (phaseOrder[current] ?? 99) ? entryValue.affectedPhase : current, null);
		return jsonvalueof({ contractFingerprint: sources.hash, contractFiles: sources.files, stateSha256: state?.sha256 ?? null, state: state?.state ?? null, artifacts: state?.artifacts ?? [], drift: uniqueDrift, earliestAffectedPhase, readOnly: true }, "factory.guard.output");
	}
	const verified = verifyRequest(record, root, sources, envelope);
	return jsonvalueof({ contractFingerprint: sources.hash, contractFiles: sources.files, stateSha256: verified.state?.sha256 ?? null, state: verified.state?.state ?? null, artifacts: verified.state?.artifacts ?? [], drift: verified.drift, earliestAffectedPhase: null, readOnly: true }, "factory.guard.output");
}

export const factorymodeguard = {
	id: "factory.mode-guard",
	version: "1.0.0",
	phase: "run_start",
	priority: 10,
	timeoutms: 10_000,
	async run(input: hookinput): Promise<jsonvalue> {
		const record = objectrecord(input, "factory.mode-guard.input");
		const processid = typeof record.processid === "string" ? record.processid : null;
		const mode = typeof record.mode === "string" ? record.mode : null;
		if (processid !== "factory.new-project" && processid !== "factory.step") return { allowed: true, mode };
		if (mode === "forever") throw new factoryguarderror("inv-07", "forever is unsupported for the finite factory root", mode);
		if (mode !== "babysit" && mode !== "yolo" && mode !== "plan") throw new factoryguarderror("inv-07", "unsupported factory mode", mode === null ? null : mode);
		return { allowed: true, mode, executing: mode !== "plan", requiredGates: mode !== "plan" };
	},
};

export const factoryguard = {
	id: "factory.guard",
	version: "1.0.0",
	phase: "effect_requested",
	priority: 20,
	timeoutms: 20_000,
	async run(input: hookinput): Promise<jsonvalue> {
		return runGuard(input);
	},
};
