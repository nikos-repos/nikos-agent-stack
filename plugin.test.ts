import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import activate from "./omnipotence/index.ts";
import { orchestrationstore } from "./omnipotence/store.ts";

const root = fileURLToPath(new URL(".", import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

const expectedExtensions = [
	"./gate-checker/index.ts",
	"./omnipotence/index.ts",
	"./ask-questionnaire/index.ts",
];

const expectedExports = {
	"./gate-cli": "./gate-checker/gate-cli.js",
	"./omnipotence": "./omnipotence/api.ts",
};

const expectedFiles = [
	"gate-checker/index.ts",
	"gate-checker/gate-cli.js",
	"gate-checker/predicates.js",
	"gate-checker/ledger.js",
	"gate-checker/frustrations.js",
	"gate-checker/config.js",
	"gate-checker/scope.js",
	"gate-checker/lease.js",
	"gate-checker/risks.js",
	"gate-checker/provenance.js",
	"gate-checker/journal.js",
	"omnipotence/index.ts",
	"omnipotence/cli.ts",
	"omnipotence/api.ts",
	"omnipotence/contracts.ts",
	"omnipotence/store.ts",
	"omnipotence/engine.ts",
	"omnipotence/hooks.ts",
	"omnipotence/profiles.ts",
	"omnipotence/blueprints.ts",
	"omnipotence/loader.ts",
	"omnipotence/processes.ts",
	"docs/omnipotence-user-guide.md",
	"ask-questionnaire/index.ts",
	"advisor/install.js",
	"advisor/WATCHDOG.yml",
	"README.md",
	"blueprints/factory-workflow",
];

const oldArtifacts = [
	"ask-questionnaire/0001-feat-ask-add-questionnaire-workflow.patch",
	"advisor-role/UPSTREAM_BASE",
];

const expectedHelp =
	[
		"omnipotence commands:",
		"  run start|status|events|resume|halt|list",
		"  effect list|show|post|resolve-uncertain",
		"  session status|bind|unbind",
		"  process list|show|validate|plan",
		"  profile show|write|merge|render",
		"  blueprint list|inspect|install|update|rollback|remove",
		"  hook list|inspect|probe",
		"  doctor",
		"  repair",
		"",
		"global flags: --json --dry-run --help --version",
	].join("\n") + "\n";

const pluginroots: string[] = [];
const originaldb = process.env.OMNIPOTENCE_DB;
const originalblueprints = process.env.OMNIPOTENCE_BLUEPRINTS;

afterEach(() => {
	if (originaldb === undefined) delete process.env.OMNIPOTENCE_DB;
	else process.env.OMNIPOTENCE_DB = originaldb;
	if (originalblueprints === undefined) delete process.env.OMNIPOTENCE_BLUEPRINTS;
	else process.env.OMNIPOTENCE_BLUEPRINTS = originalblueprints;
	for (const root of pluginroots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type pluginhandler = (event: unknown, context: unknown) => unknown;
type plugincommand = { description: string; handler: (args: unknown, context: unknown) => unknown };

function fakepi() {
	const handlers = new Map<string, pluginhandler[]>();
	const commands = new Map<string, plugincommand>();
	const api = {
		on(event: string, handler: pluginhandler) {
			const existing = handlers.get(event) ?? [];
			existing.push(handler);
			handlers.set(event, existing);
		},
		registerCommand(name: string, command: plugincommand) {
			commands.set(name, command);
		},
		registerTool(_tool: unknown) { },
		sendMessage(_message: unknown, _options: unknown) { },
		appendEntry(_type: string, _data: unknown) { },
		getActiveTools() {
			return [];
		},
		setActiveTools() { },
	};
	return { api, handlers, commands };
}

async function fire(fake: { handlers: Map<string, pluginhandler[]> }, event: string, payload: unknown, context: unknown): Promise<void> {
	for (const handler of fake.handlers.get(event) ?? []) await handler(payload, context);
}

function extensioncontext(sessionid: string, cwd: string) {
	return {
		cwd,
		hasUI: false,
		sessionManager: {
			getSessionId() {
				return sessionid;
			},
		},
		ui: {
			notify(_message: string, _type?: string) { },
			setStatus(_key: string, _text: string) { },
		},
	};
}

test("fresh plugin use installs bundled factory workflow idempotently", async () => {
	const sandboxroot = mkdtempSync(resolve(tmpdir(), "nikos-agent-stack-plugin-"));
	pluginroots.push(sandboxroot);
	const dbpath = resolve(sandboxroot, "state.sqlite");
	const blueprintroot = resolve(sandboxroot, "blueprints");
	const projectroot = resolve(sandboxroot, "project");
	mkdirSync(blueprintroot);
	mkdirSync(projectroot);

	const empty = new orchestrationstore(dbpath);
	expect(empty.listblueprints()).toEqual([]);
	empty.close();

	process.env.OMNIPOTENCE_DB = dbpath;
	process.env.OMNIPOTENCE_BLUEPRINTS = blueprintroot;
	const input = JSON.stringify({
		projectRoot: projectroot,
		entry: { kind: "rough-idea", value: "fresh plugin install" },
	});

	const first = fakepi();
	Reflect.apply(activate, undefined, [first.api]);
	const firstcommand = first.commands.get("omnipotence");
	if (!firstcommand) throw new Error("omnipotence command was not registered");
	try {
		await firstcommand.handler(`factory.new-project ${input}`, extensioncontext("plugin-fresh-install-1", projectroot));
	} finally {
		await fire(first, "session_shutdown", { type: "session_shutdown" }, extensioncontext("plugin-fresh-install-1", projectroot));
	}

	const firststore = new orchestrationstore(dbpath);
	try {
		const records = firststore.listblueprints();
		expect(records).toHaveLength(1);
		expect(records.map((record) => ({ name: record.name, version: record.version, active: record.active }))).toEqual([
			{ name: "factory-workflow", version: "1.0.0", active: true },
		]);
		const run = firststore.getsessionrun("plugin-fresh-install-1");
		expect(run).not.toBeNull();
		expect(run).toMatchObject({
			processid: "factory.new-project",
			processversion: "1.0.0",
			blueprintname: "factory-workflow",
			blueprintversion: "1.0.0",
		});
	} finally {
		firststore.close();
	}

	const second = fakepi();
	Reflect.apply(activate, undefined, [second.api]);
	const secondcommand = second.commands.get("omnipotence");
	if (!secondcommand) throw new Error("omnipotence command was not registered");
	try {
		await secondcommand.handler(`factory.new-project ${input}`, extensioncontext("plugin-fresh-install-2", projectroot));
	} finally {
		await fire(second, "session_shutdown", { type: "session_shutdown" }, extensioncontext("plugin-fresh-install-2", projectroot));
	}

	const repeatedstore = new orchestrationstore(dbpath);
	try {
		expect(
			repeatedstore
				.listblueprints()
				.map((record) => ({ name: record.name, version: record.version, active: record.active })),
		).toEqual([{ name: "factory-workflow", version: "1.0.0", active: true }]);
	} finally {
		repeatedstore.close();
	}
});

test("a local bun link exposes the omnipotence cli", () => {
	const bunExecutable = Bun.which("bun");
	expect(bunExecutable).not.toBeNull();
	expect(existsSync(bunExecutable!)).toBe(true);
	const buninstall = mkdtempSync(resolve(tmpdir(), "nikos-agent-stack-bun-"));
	try {
		const globalroot = resolve(buninstall, "install/global");
		mkdirSync(globalroot, { recursive: true });
		writeFileSync(
			resolve(globalroot, "package.json"),
			'{"name":"global","dependencies":{}}\n',
		);
		const env = {
			...process.env,
			BUN_INSTALL: buninstall,
			BUN_INSTALL_GLOBAL_DIR: globalroot,
			BUN_INSTALL_BIN: resolve(buninstall, "bin"),
		};
		execFileSync("bun", ["link"], {
			cwd: root,
			env,
			encoding: "utf8",
			stdio: "pipe",
		});
		const globalbin = execFileSync("bun", ["pm", "bin", "-g"], {
			env,
			encoding: "utf8",
		}).trim();
		expect(existsSync(resolve(globalbin, "omnipotence"))).toBe(true);
		const result = spawnSync("omnipotence", ["--help"], {
			cwd: root,
			env: {
				...env,
				PATH: [globalbin, dirname(bunExecutable!)].join(delimiter),
			},
			encoding: "utf8",
		});

		expect(result.status).toBe(0);
		expect(result.stdout).toBe(expectedHelp);
	} finally {
		rmSync(buninstall, { recursive: true, force: true });
	}
});

test("the package exposes only the declared public surface", async () => {
	expect(pkg.name).toBe("nikos-agent-stack");
	expect(pkg.version).toBe("2.0.0");
	expect(pkg.engines).toEqual({ bun: ">=1.2.22" });
	expect(pkg.omp.extensions).toEqual(expectedExtensions);
	expect(pkg.bin).toEqual({
		"nikos-gates": "gate-checker/gate-cli.js",
		omnipotence: "omnipotence/cli.ts",
	});
	expect(pkg.exports).toEqual(expectedExports);
	expect(pkg.files).toEqual(expectedFiles);
	expect(pkg.dependencies).toBeUndefined();

	for (const artifact of oldArtifacts) {
		expect(pkg.files).not.toContain(artifact);
	}

	for (const entry of [
		...pkg.omp.extensions,
		...Object.values(pkg.exports),
		...Object.values(pkg.bin),
	]) {
		expect(existsSync(resolve(root, entry))).toBe(true);
	}
	for (const entry of pkg.files) {
		expect(existsSync(resolve(root, entry))).toBe(true);
	}

	// imports manifest-selected entries because static imports cannot exercise runtime loading.
	for (const entry of pkg.omp.extensions) {
		const extension = await import(new URL(entry, import.meta.url).href);
		expect(typeof extension.default).toBe("function");
	}
});

test("terra is a native passive advisor with source-backed notes", () => {
	const watchdog = Bun.YAML.parse(
		readFileSync(resolve(root, "advisor/WATCHDOG.yml"), "utf8"),
	);

	expect(Object.keys(watchdog)).toEqual(["advisors"]);
	expect(watchdog.advisors).toHaveLength(1);

	const [terra] = watchdog.advisors;
	expect(terra.name).toBe("terra");
	expect(terra.enabled).toBe(true);
	expect(terra.model).toBe("openai-codex/gpt-5.6-terra:high");
	expect(terra.tools).toEqual(["read", "grep", "glob"]);
	expect(terra.instructions).toContain("path");
	expect(terra.instructions).toContain("line");
	expect(terra.instructions).toContain("claim");
	expect(terra.instructions).toContain("read-snapshot digest");
	expect(terra.instructions).toContain("omp validates only note and severity");
});
