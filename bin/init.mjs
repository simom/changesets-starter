#!/usr/bin/env node
/**
 * One-shot Changesets scaffold for a target project.
 *
 * Usage:
 *   node bin/init.mjs --cwd /path/to/project
 *   node bin/init.mjs --cwd ../my-app --profile single
 *   node bin/init.mjs --cwd ../my-app --profile single --sync json-field \
 *     --json-file config/settings.json --json-field app_version
 *   node bin/init.mjs --cwd ../my-monorepo --profile workspaces --sync max-semver \
 *     --root-from packages/core,packages/ui
 */
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const kitRoot = join(__dirname, "..");

const CHANGESETS_CLI = "@changesets/cli";

/**
 * Commands per package manager. Templates are written with the npm spelling and
 * rewritten for the detected manager (see applyPackageManager).
 */
const PACKAGE_MANAGERS = {
	npm: {
		lockfileRefresh: "npm install --package-lock-only",
		runRelease: "npm run release",
		execChangeset: "npx changeset",
		addDev: () => ["install", "-D", CHANGESETS_CLI],
	},
	pnpm: {
		lockfileRefresh: "pnpm install --lockfile-only",
		runRelease: "pnpm run release",
		execChangeset: "pnpm changeset",
		// -w: allowed (and required) at the root of a pnpm workspace.
		addDev: (cwd) =>
			existsSync(join(cwd, "pnpm-workspace.yaml"))
				? ["add", "-D", "-w", CHANGESETS_CLI]
				: ["add", "-D", CHANGESETS_CLI],
	},
};

/** @type {keyof typeof PACKAGE_MANAGERS} */
let packageManager = "npm";

/**
 * npm or pnpm, from the "packageManager" field first, then from the lockfile.
 * Other managers fall back to npm commands, with a warning.
 * @param {string} cwd
 * @param {object} pkg
 */
function detectPackageManager(cwd, pkg) {
	const declared =
		typeof pkg.packageManager === "string"
			? pkg.packageManager.split("@")[0]
			: null;
	const fromLockfile = existsSync(join(cwd, "pnpm-lock.yaml"))
		? "pnpm"
		: existsSync(join(cwd, "package-lock.json"))
			? "npm"
			: existsSync(join(cwd, "yarn.lock"))
				? "yarn"
				: existsSync(join(cwd, "bun.lockb")) || existsSync(join(cwd, "bun.lock"))
					? "bun"
					: null;
	const name = declared || fromLockfile || "npm";
	if (name === "npm" || name === "pnpm") {
		return name;
	}
	log(`${name} is not supported yet: writing npm commands, adjust them by hand`);
	return "npm";
}

/**
 * Rewrites the npm spellings used in templates for the detected package manager.
 * @param {string} text
 */
function applyPackageManager(text) {
	const npm = PACKAGE_MANAGERS.npm;
	const pm = PACKAGE_MANAGERS[packageManager];
	if (pm === npm) {
		return text;
	}
	return text
		.replaceAll(npm.lockfileRefresh, pm.lockfileRefresh)
		.replaceAll(npm.runRelease, pm.runRelease)
		.replaceAll(npm.execChangeset, pm.execChangeset);
}

function printHelp() {
	console.log(`Usage: create-changesets [options]

Options:
  --cwd <path>              Target project root (default: current directory)
  --profile single|workspaces
                            Auto-detected from package.json workspaces if omitted
  --sync none|json-field|max-semver
                            Post-version sync strategy (default: none)
  --json-file <path>        Relative JSON file for json-field sync
  --json-field <name>       String field name for json-field sync
  --root-from <a,b,c>       Package dirs or package.json paths for max-semver
  --base-branch <name>      Changesets baseBranch (default: main)
  --merge                   Skip overwriting existing config/docs; fill gaps only
  --agents                  Deprecated (no-op); agent guidance is always installed
  --dry-run                 Print actions without writing or installing
  --help                    Show this help
`);
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
	/** @type {Record<string, string | boolean>} */
	const args = {
		cwd: process.cwd(),
		sync: "none",
		baseBranch: "main",
		merge: false,
		agents: false,
		dryRun: false,
		help: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined || value.startsWith("--")) {
				fail(`missing value for ${token}`);
			}
			return value;
		};

		switch (token) {
			case "--help":
			case "-h":
				args.help = true;
				break;
			case "--cwd":
				args.cwd = resolve(next());
				break;
			case "--profile":
				args.profile = next();
				break;
			case "--sync":
				args.sync = next();
				break;
			case "--json-file":
				args.jsonFile = next();
				break;
			case "--json-field":
				args.jsonField = next();
				break;
			case "--root-from":
				args.rootFrom = next();
				break;
			case "--base-branch":
				args.baseBranch = next();
				break;
			case "--merge":
				args.merge = true;
				break;
			case "--agents":
				args.agents = true;
				break;
			case "--dry-run":
				args.dryRun = true;
				break;
			default:
				fail(`unknown argument: ${token}`);
		}
	}

	return args;
}

/** @param {string} message */
function fail(message) {
	console.error(`create-changesets: ${message}`);
	process.exit(1);
}

/** @param {string} message */
function log(message) {
	console.log(`create-changesets: ${message}`);
}

/**
 * @param {string} cwd
 * @param {boolean} dryRun
 */
function readTargetPackage(cwd, dryRun) {
	const pkgPath = join(cwd, "package.json");
	if (!existsSync(pkgPath)) {
		fail(`no package.json in ${cwd}`);
	}
	const raw = readFileSync(pkgPath, "utf8");
	const pkg = JSON.parse(raw);
	if (dryRun) {
		log(`(dry-run) would read ${pkgPath}`);
	}
	// Keep the project's own indentation when package.json is written back.
	const indentMatch = raw.match(/^\{\s*\n([ \t]+)"/);
	const indent = indentMatch ? indentMatch[1] : "\t";
	return { pkg, pkgPath, indent };
}

/**
 * @param {object} pkg
 * @param {string | undefined} explicit
 */
function resolveProfile(pkg, explicit) {
	if (explicit) {
		if (explicit !== "single" && explicit !== "workspaces") {
			fail(`--profile must be single or workspaces (got "${explicit}")`);
		}
		return explicit;
	}
	const hasWorkspaces =
		Array.isArray(pkg.workspaces) ||
		(pkg.workspaces && typeof pkg.workspaces === "object");
	return hasWorkspaces ? "workspaces" : "single";
}

/**
 * @param {string} sync
 */
function assertSync(sync) {
	const allowed = new Set(["none", "json-field", "max-semver"]);
	if (!allowed.has(sync)) {
		fail(`--sync must be none, json-field, or max-semver (got "${sync}")`);
	}
}

/**
 * @param {string} entry
 */
function normalizePackageJsonPath(entry) {
	const trimmed = entry.trim();
	if (!trimmed) {
		return null;
	}
	if (trimmed.endsWith("package.json")) {
		return trimmed.replace(/^\.\//, "");
	}
	return join(trimmed, "package.json").replace(/\\/g, "/");
}

/**
 * @param {string | undefined} rootFrom
 * @param {string} cwd
 */
function resolvePackageJsonPaths(rootFrom, cwd) {
	if (!rootFrom) {
		return [];
	}
	return rootFrom
		.split(",")
		.map(normalizePackageJsonPath)
		.filter(Boolean)
		.map((relative) => {
			const full = join(cwd, relative);
			if (!existsSync(full)) {
				log(`warning: --root-from path not found yet: ${relative}`);
			}
			return relative;
		});
}

/**
 * @param {object} args
 * @param {string[]} packageJsonPaths
 */
function buildReleaseKitConfig(args, packageJsonPaths) {
	/** @type {object} */
	const sync = { strategy: args.sync };

	if (args.sync === "json-field") {
		if (!args.jsonFile || !args.jsonField) {
			fail(
				"--sync json-field requires --json-file and --json-field",
			);
		}
		sync.jsonField = {
			file: String(args.jsonFile),
			field: String(args.jsonField),
		};
	}

	if (args.sync === "max-semver") {
		if (packageJsonPaths.length === 0) {
			fail(
				"--sync max-semver requires --root-from with at least one package path",
			);
		}
		sync.packageJsonPaths = packageJsonPaths;
	}

	return { sync };
}

/**
 * @param {string} baseBranch
 */
function loadChangesetConfig(baseBranch) {
	const templatePath = join(kitRoot, "templates", "changeset-config.json");
	const config = JSON.parse(readFileSync(templatePath, "utf8"));
	config.baseBranch = baseBranch;
	return `${JSON.stringify(config, null, "\t")}\n`;
}

/**
 * @param {string} cwd
 * @param {string} dirName
 */
function scanWorkspacePackages(cwd, dirName) {
	const base = join(cwd, dirName);
	if (!existsSync(base)) {
		return [];
	}
	/** @type {{ path: string, name: string }[]} */
	const rows = [];
	for (const entry of readdirSync(base, { withFileTypes: true })) {
		if (!entry.isDirectory()) {
			continue;
		}
		const relPkg = join(dirName, entry.name, "package.json").replace(
			/\\/g,
			"/",
		);
		const full = join(cwd, relPkg);
		if (!existsSync(full)) {
			continue;
		}
		try {
			const pkg = JSON.parse(readFileSync(full, "utf8"));
			if (pkg.name) {
				rows.push({ path: `${dirName}/${entry.name}/**`, name: pkg.name });
			}
		} catch {
			// skip invalid package.json
		}
	}
	return rows;
}

/**
 * @param {string} cwd
 */
function buildPackageMapTable(cwd) {
	const rows = [
		...scanWorkspacePackages(cwd, "packages"),
		...scanWorkspacePackages(cwd, "apps"),
	];

	if (rows.length === 0) {
		return [
			"| Area touched | Package in changeset |",
			"| --- | --- |",
			"| `packages/core/**` | `@scope/core` |",
			"| `packages/ui/**` | `@scope/ui` |",
			"| Everything else (docs, scripts, root config) | pick a tooling package or the most relevant package |",
		].join("\n");
	}

	return [
		"| Area touched | Package in changeset |",
		"| --- | --- |",
		...rows.map((row) => `| \`${row.path}\` | \`${row.name}\` |`),
		"| Everything else (docs, scripts, root config) | pick a tooling package or the most relevant package |",
	].join("\n");
}

/**
 * @param {string} cwd
 * @param {string} profile
 * @param {string} packageName
 */
function buildReleaseDoc(cwd, profile, packageName) {
	if (profile === "single") {
		const template = readFileSync(
			join(kitRoot, "templates", "release.md.single.md"),
			"utf8",
		);
		return applyPackageManager(
			template.replaceAll("PACKAGE_NAME", packageName || "my-app"),
		);
	}

	const template = readFileSync(
		join(kitRoot, "templates", "release.md.workspaces.md"),
		"utf8",
	);
	return applyPackageManager(
		template.replace("PACKAGE_MAP_TABLE", buildPackageMapTable(cwd)),
	);
}

/**
 * @param {string} cwd
 * @param {string} profile
 * @param {string} packageName
 */
function buildPackageContext(cwd, profile, packageName) {
	const file =
		profile === "single"
			? "agent-package-context.single.md"
			: "agent-package-context.workspaces.md";
	const template = readFileSync(
		join(kitRoot, "templates", "cursor", file),
		"utf8",
	);
	if (profile === "single") {
		return template.replaceAll("PACKAGE_NAME", packageName || "my-app");
	}
	return template.replace("PACKAGE_MAP_TABLE", buildPackageMapTable(cwd));
}

/**
 * @param {string} cwd
 * @param {string} profile
 * @param {string} packageName
 */
function buildAgentInstructionBody(cwd, profile, packageName) {
	const bodyTemplate = readFileSync(
		join(kitRoot, "templates", "cursor", "agent-body.md"),
		"utf8",
	);
	const packageContext = buildPackageContext(cwd, profile, packageName);
	return bodyTemplate.replace("PACKAGE_CONTEXT", packageContext.trimEnd());
}

/**
 * @param {string} cwd
 * @param {string} profile
 * @param {string} packageName
 */
function buildAgentBodies(cwd, profile, packageName) {
	const instructionBody = applyPackageManager(
		buildAgentInstructionBody(cwd, profile, packageName),
	).trimEnd();
	const ruleWrapper = readFileSync(
		join(kitRoot, "templates", "cursor", "changesets.mdc"),
		"utf8",
	);
	const skillWrapper = readFileSync(
		join(kitRoot, "templates", "cursor", "changesets-skill", "SKILL.md"),
		"utf8",
	);
	return {
		rule: ruleWrapper.replace("__AGENT_BODY__", instructionBody),
		skill: skillWrapper.replace("__AGENT_BODY__", instructionBody),
	};
}

function loadAgentsSnippet() {
	return readFileSync(
		join(kitRoot, "templates", "agents-snippet.md"),
		"utf8",
	);
}

/**
 * @param {string} content
 */
function agentsAlreadyHasChangesetsGuidance(content) {
	if (content.toLowerCase().includes("changeset")) {
		return true;
	}
	return content.includes("## Release and versioning");
}

/**
 * @param {string} cwd
 * @param {string} profile
 * @param {string} packageName
 * @param {boolean} dryRun
 */
function installCursorAgentGuidance(cwd, profile, packageName, dryRun) {
	const { rule, skill } = buildAgentBodies(cwd, profile, packageName);
	const rulePath = join(cwd, ".cursor", "rules", "changesets.mdc");
	const skillPath = join(cwd, ".cursor", "skills", "changesets", "SKILL.md");
	writeText(rulePath, rule.endsWith("\n") ? rule : `${rule}\n`, dryRun, true);
	writeText(
		skillPath,
		skill.endsWith("\n") ? skill : `${skill}\n`,
		dryRun,
		true,
	);
}

/**
 * @param {string} cwd
 * @param {boolean} dryRun
 */
function ensureAgentsGuidance(cwd, dryRun) {
	const agentsPath = join(cwd, "AGENTS.md");
	const snippet = `${loadAgentsSnippet().trimEnd()}\n`;

	if (!existsSync(agentsPath)) {
		if (dryRun) {
			log(`(dry-run) would create ${agentsPath}`);
			return;
		}
		writeFileSync(agentsPath, snippet);
		log(`created ${agentsPath}`);
		return;
	}

	const current = readFileSync(agentsPath, "utf8");
	if (agentsAlreadyHasChangesetsGuidance(current)) {
		log("AGENTS.md already documents changesets; skipping");
		return;
	}

	const next = `${current.trimEnd()}\n\n${snippet}`;
	if (dryRun) {
		log(`(dry-run) would append release snippet to ${agentsPath}`);
		return;
	}
	writeFileSync(agentsPath, next);
	log(`updated ${agentsPath}`);
}

/**
 * @param {object} pkg
 * @param {string} sync
 */
function buildReleaseScript(sync) {
	const refresh = PACKAGE_MANAGERS[packageManager].lockfileRefresh;
	if (sync === "none") {
		return `changeset version && ${refresh}`;
	}
	return `changeset version && node ./scripts/sync-version.mjs && ${refresh}`;
}

/**
 * @param {object} pkg
 * @param {string} sync
 * @param {boolean} merge
 */
function mergePackageScripts(pkg, sync, merge) {
	const next = { ...pkg, scripts: { ...(pkg.scripts || {}) } };
	const releaseScript = buildReleaseScript(sync);

	if (!merge || !next.scripts.changeset) {
		next.scripts.changeset = "changeset";
	}
	if (!merge || !next.scripts.release) {
		next.scripts.release = releaseScript;
	}

	const deps = {
		...(next.devDependencies || {}),
	};
	let needsInstall = false;
	if (!deps[CHANGESETS_CLI] && !(next.dependencies || {})[CHANGESETS_CLI]) {
		deps[CHANGESETS_CLI] = "^3.0.3";
		next.devDependencies = deps;
		needsInstall = true;
	}

	return { pkg: next, needsInstall };
}

/**
 * @param {string} path
 * @param {string} contents
 * @param {boolean} dryRun
 * @param {boolean} skipIfExists
 */
function writeText(path, contents, dryRun, skipIfExists) {
	if (skipIfExists && existsSync(path)) {
		log(`skip existing ${path}`);
		return false;
	}
	if (dryRun) {
		log(`(dry-run) would write ${path}`);
		return true;
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
	log(`wrote ${path}`);
	return true;
}

/**
 * @param {string} from
 * @param {string} to
 * @param {boolean} dryRun
 * @param {boolean} skipIfExists
 */
function copyFile(from, to, dryRun, skipIfExists) {
	if (skipIfExists && existsSync(to)) {
		log(`skip existing ${to}`);
		return false;
	}
	if (dryRun) {
		log(`(dry-run) would copy ${from} → ${to}`);
		return true;
	}
	mkdirSync(dirname(to), { recursive: true });
	copyFileSync(from, to);
	log(`copied ${to}`);
	return true;
}

/**
 * @param {string} cwd
 * @param {boolean} dryRun
 */
function ensureChangesetReadme(cwd, dryRun) {
	const readmePath = join(cwd, ".changeset", "README.md");
	if (existsSync(readmePath)) {
		return;
	}
	const contents = `Changesets live here. See docs/release.md in this project.\n`;
	writeText(readmePath, contents, dryRun, false);
}

/**
 * @param {string} cwd
 * @param {boolean} dryRun
 */
function installChangesets(cwd, dryRun) {
	const command = packageManager;
	const commandArgs = PACKAGE_MANAGERS[packageManager].addDev(cwd);
	if (dryRun) {
		log(`(dry-run) would run ${command} ${commandArgs.join(" ")}`);
		return;
	}
	log(`installing ${CHANGESETS_CLI}…`);
	const result = spawnSync(
		command,
		commandArgs,
		{
			cwd,
			stdio: "inherit",
			shell: process.platform === "win32",
		},
	);
	if (result.status !== 0) {
		fail(`${command} ${commandArgs[0]} failed with exit code ${result.status}`);
	}
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		printHelp();
		process.exit(0);
	}

	assertSync(String(args.sync));

	const cwd = String(args.cwd);
	const dryRun = Boolean(args.dryRun);
	const merge = Boolean(args.merge);

	log(`target ${cwd}${dryRun ? " (dry-run)" : ""}`);

	const { pkg, pkgPath, indent } = readTargetPackage(cwd, dryRun);
	packageManager = detectPackageManager(cwd, pkg);
	log(`package manager ${packageManager}`);
	const profile = resolveProfile(pkg, args.profile ? String(args.profile) : undefined);
	log(`profile ${profile}`);

	const packageJsonPaths = resolvePackageJsonPaths(
		args.rootFrom ? String(args.rootFrom) : undefined,
		cwd,
	);
	const releaseKit = buildReleaseKitConfig(args, packageJsonPaths);

	const changesetDir = join(cwd, ".changeset");
	const changesetConfigPath = join(changesetDir, "config.json");
	const releaseDocPath = join(cwd, "docs", "release.md");
	const releaseKitPath = join(cwd, "release-kit.config.json");
	const syncScriptPath = join(cwd, "scripts", "sync-version.mjs");

	writeText(
		changesetConfigPath,
		loadChangesetConfig(String(args.baseBranch)),
		dryRun,
		merge,
	);
	ensureChangesetReadme(cwd, dryRun);

	if (args.sync !== "none") {
		writeText(
			releaseKitPath,
			`${JSON.stringify(releaseKit, null, "\t")}\n`,
			dryRun,
			merge,
		);
		copyFile(
			join(kitRoot, "shared", "sync-version.mjs"),
			syncScriptPath,
			dryRun,
			merge,
		);
	} else if (!merge || !existsSync(releaseKitPath)) {
		writeText(
			releaseKitPath,
			`${JSON.stringify({ sync: { strategy: "none" } }, null, "\t")}\n`,
			dryRun,
			merge,
		);
	}

	const packageName =
		typeof pkg.name === "string" && pkg.name ? pkg.name : "my-app";
	writeText(
		releaseDocPath,
		buildReleaseDoc(cwd, profile, packageName),
		dryRun,
		merge,
	);

	installCursorAgentGuidance(cwd, profile, packageName, dryRun);
	ensureAgentsGuidance(cwd, dryRun);

	if (args.agents) {
		log("--agents is deprecated; agent guidance is always installed");
	}

	const { pkg: nextPkg, needsInstall } = mergePackageScripts(
		pkg,
		String(args.sync),
		merge,
	);

	if (dryRun) {
		log(`(dry-run) would update scripts in ${pkgPath}`);
		log(`(dry-run) release → ${nextPkg.scripts.release}`);
	} else {
		writeFileSync(pkgPath, `${JSON.stringify(nextPkg, null, indent)}\n`);
		log(`updated ${pkgPath} scripts`);
	}

	if (needsInstall) {
		installChangesets(cwd, dryRun);
	} else {
		log(`${CHANGESETS_CLI} already listed in package.json`);
	}

	log("done");
	if (!dryRun) {
		log(
			`next: add a .changeset/*.md for your change, then ${PACKAGE_MANAGERS[packageManager].runRelease} when ready`,
		);
	}
}

main();
