/**
 * The Godot end of a transfer.
 *
 * Where the Blender and Unity legs talk to a LIVE application over a bridge,
 * Godot's interchange format is a file the engine itself reads and writes:
 * `GLTFDocument` is part of core Godot, so both directions are a staged script
 * and a headless run. That asymmetry is the reason this module exists instead
 * of another branch in `transfer.ts` -- there is no session to find, lock or
 * leave alone, only a project directory and a binary.
 *
 * What it shares with the other legs is the shape of the answer: a result that
 * names what crossed, in counts, and a `notes` list that says what did not or
 * what the caller should check. The axis arithmetic is NOT here: it comes from
 * `pairs.ts` via the caller, because the same correction has to be visible in
 * the result of every pair rather than re-derived per leg.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

import { execCommand } from "../core/exec.js";
import { detectGodot } from "./editors.js";
import {
	GODOT_EXPORT_GLTF_SCRIPT,
	GODOT_IMPORT_GLTF_SCRIPT,
	GODOT_RESULT_MARKER,
} from "./godot-scripts.js";

/** Runs a staged script. Generous because the FIRST run imports the project. */
export const GODOT_RUN_TIMEOUT_MS = 180_000;
/** Project import on its own: larger, since it compiles every script in the project. */
export const GODOT_PROJECT_IMPORT_TIMEOUT_MS = 300_000;

/** Scratch space inside the project. Ignored by Godot, so it is not an asset. */
const SCRATCH_DIR = ".pi_interconnect";
/** Where an imported file lands by default, inside the project. */
export const DEFAULT_IMPORT_DIR = "pi_import";

/**
 * Split an env-provided command line into argv.
 *
 * Mirrors `splitCommandLine` in pi-godot: a quoted segment is one argument, so
 * `"/Applications/My Apps/Godot" --verbose` is two, not three. Nit: only double
 * quotes are honoured, because that is what a user types for a path with spaces
 * and single quotes have never been needed for that.
 */
export function splitArgv(raw: string): string[] {
	const out: string[] = [];
	let current = "";
	let quoted = false;
	for (const char of raw) {
		if (char === '"') {
			quoted = !quoted;
			continue;
		}
		if (!quoted && /\s/.test(char)) {
			if (current) out.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	if (current) out.push(current);
	return out;
}

/**
 * The argv prefix that runs Godot, or null when there is no engine.
 *
 * `detectGodot` reports the flatpak as the bare app id (`org.godotengine.Godot`)
 * because that is what `flatpak info` takes, not what runs it -- so the prefix
 * is assembled here rather than guessed at each call site.
 */
export async function resolveGodotArgv(): Promise<{ argv: string[]; how: string } | null> {
	const detection = await detectGodot();
	if (!detection.found) return null;
	if (detection.how === "flatpak") {
		return { argv: ["flatpak", "run", detection.detail], how: "flatpak" };
	}
	const argv = splitArgv(detection.detail);
	return argv.length > 0 ? { argv, how: detection.how } : null;
}

/**
 * Find the Godot project a transfer should use.
 *
 * `$PI_GODOT_PROJECT` wins, because a session driven by pi-godot has already
 * decided which project it is working in and asking again would be a second
 * source of truth. Otherwise the project is the nearest ancestor holding a
 * `project.godot` -- Godot's own rule, so the answer matches what the engine
 * would pick.
 */
export function findGodotProject(startDir: string): { projectPath: string; how: string } | null {
	const explicit = process.env.PI_GODOT_PROJECT?.trim();
	if (explicit) {
		const projectPath = resolve(explicit);
		return existsSync(join(projectPath, "project.godot"))
			? { projectPath, how: "$PI_GODOT_PROJECT" }
			: { projectPath, how: "$PI_GODOT_PROJECT (no project.godot)" };
	}
	let dir = resolve(startDir);
	for (;;) {
		if (existsSync(join(dir, "project.godot"))) {
			return { projectPath: dir, how: "nearest project.godot" };
		}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** `res://` for an absolute path inside the project, else null. */
export function toResPath(projectPath: string, absolutePath: string): string | null {
	const project = resolve(projectPath);
	const target = resolve(absolutePath);
	if (target === project) return "res://";
	const prefix = `${project}/`;
	if (!target.startsWith(prefix)) return null;
	return `res://${target.slice(prefix.length).split("\\").join("/")}`;
}

/** The scratch dir, created with a `.gdignore` so the engine treats it as not-an-asset. */
function scratchDir(projectPath: string): string {
	const dir = join(projectPath, SCRATCH_DIR);
	mkdirSync(dir, { recursive: true });
	const ignore = join(dir, ".gdignore");
	if (!existsSync(ignore)) writeFileSync(ignore, "");
	return dir;
}

/** Stage a script in the project and return its `res://` path. */
function stageScript(projectPath: string, name: string, source: string): string {
	const dir = scratchDir(projectPath);
	const path = join(dir, `${name}.gd`);
	writeFileSync(path, source, "utf8");
	const resPath = toResPath(projectPath, path);
	if (resPath === null) {
		throw new Error(
			`Could not express ${path} as a res:// path inside ${projectPath}. The staged scripts have to live inside ` +
				`the project because --script takes a res:// path.`,
		);
	}
	return resPath;
}

interface ScriptRun {
	ok: boolean;
	payload: Record<string, unknown>;
	stdout: string;
	stderr: string;
	code: number;
}

/**
 * Run a staged script headlessly and read its one JSON line.
 *
 * A missing result line is a FAILURE even when the exit code is 0: the engine
 * exits 0 after a script's own `quit(0)` and also after some aborts, so the
 * only trustworthy signal is the line the script printed.
 */
async function runStagedScript(
	projectPath: string,
	scriptResPath: string,
	userArgs: string[],
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ScriptRun> {
	const engine = await resolveGodotArgv();
	if (!engine) {
		throw new Error(
			"No Godot engine found. Set PI_GODOT_EDITOR (the same variable pi-godot honours) to the editor " +
				"command, e.g. PI_GODOT_EDITOR=\"flatpak run org.godotengine.Godot\", or install Godot as a " +
				"flatpak, an app bundle, or on PATH.",
		);
	}
	const args = [
		...engine.argv.slice(1),
		"--headless",
		"--path",
		projectPath,
		// --script is followed by the scene tree's own args after `--`, so the
		// engine never sees ours as its flags.
		"--script",
		scriptResPath,
		"--",
		...userArgs,
	];
	const result = await execCommand(engine.argv[0] as string, args, projectPath, {
		timeout: options.timeoutMs ?? GODOT_RUN_TIMEOUT_MS,
		...(options.signal ? { signal: options.signal } : {}),
	});
	// LAST occurrence: the engine's own log can contain the marker only if a
	// previous run's output was echoed, and the final line is this run's.
	const lines = result.stdout.split("\n").filter((line) => line.includes(GODOT_RESULT_MARKER));
	const line = lines.at(-1);
	if (!line) {
		throw new Error(
			`The Godot run produced no result line (exit ${result.code}). The engine's own output was:\n` +
				`${(result.stdout || result.stderr || "(empty)").split("\n").slice(-12).join("\n")}`,
		);
	}
	const json = line.slice(line.indexOf(GODOT_RESULT_MARKER) + GODOT_RESULT_MARKER.length).trim();
	let payload: Record<string, unknown>;
	try {
		payload = JSON.parse(json) as Record<string, unknown>;
	} catch {
		throw new Error(`The staged Godot script printed an unparseable result line: ${line}`);
	}
	return { ok: payload.ok === true, payload, stdout: result.stdout, stderr: result.stderr, code: result.code };
}

/**
 * Make sure the engine can see the project's assets.
 *
 * A freshly cloned project has no `.godot/` directory, and `--script` alone
 * does not build one -- so a scene referenced by `res://` fails to load with a
 * "no scene at res://…" message that looks like a wrong path rather than an
 * unimported project. One import pass fixes it, and is skipped when the cache
 * exists.
 */
export async function ensureProjectImported(
	projectPath: string,
	options: { signal?: AbortSignal } = {},
): Promise<{ imported: boolean; notes: string[] }> {
	if (existsSync(join(projectPath, ".godot"))) return { imported: false, notes: [] };
	const engine = await resolveGodotArgv();
	if (!engine) {
		throw new Error("No Godot engine found, so the project cannot be imported. Set PI_GODOT_EDITOR.");
	}
	const result = await execCommand(
		engine.argv[0] as string,
		[...engine.argv.slice(1), "--headless", "--path", projectPath, "--editor", "--quit"],
		projectPath,
		{ timeout: GODOT_PROJECT_IMPORT_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) },
	);
	const notes: string[] = [];
	if (!existsSync(join(projectPath, ".godot"))) {
		notes.push(
			`The project still has no .godot/ cache after an import pass (exit ${result.code}), so asset paths may ` +
				`not resolve. Open the project once in the Godot editor.`,
		);
	}
	return { imported: true, notes };
}

export interface GodotExportOptions {
	projectPath: string;
	/** Which scene to export, as `res://…` or an absolute path. */
	scenePath: string;
	/** Absolute destination, `.glb` or `.gltf`. */
	outPath: string;
	/** Node paths or bare names inside the scene. Omitted means the whole scene. */
	nodePaths?: string[];
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface GodotExportResult {
	ok: boolean;
	outPath: string;
	root: string;
	nodes: number;
	meshes: number;
	bytes: number;
	notes: string[];
}

/**
 * Export a Godot scene (or selected nodes in it) to glTF/GLB.
 *
 * Refuses before running when the destination is not a glTF path or the scene
 * does not exist: both are caller mistakes the engine would report as a
 * numbered error several lines into its log.
 */
export async function godotExportGltf(options: GodotExportOptions): Promise<GodotExportResult> {
	const extension = extname(options.outPath).toLowerCase();
	if (extension !== ".glb" && extension !== ".gltf") {
		throw new Error(
			`Godot exports ${extension || "that format"} to glTF only, so the destination must end in .glb or .gltf; ` +
				`got ${options.outPath}. A different format needs a converter on the Godot side.`,
		);
	}
	const sceneRes = toResPath(options.projectPath, options.scenePath) ?? options.scenePath;
	const projectNotes = (await ensureProjectImported(options.projectPath, options.signal ? { signal: options.signal } : {}))
		.notes;
	const scriptRes = stageScript(options.projectPath, "export_gltf", GODOT_EXPORT_GLTF_SCRIPT);
	mkdirSync(dirname(options.outPath), { recursive: true });
	const run = await runStagedScript(
		options.projectPath,
		scriptRes,
		[
			"--source",
			sceneRes,
			"--out",
			options.outPath,
			...(options.nodePaths && options.nodePaths.length > 0 ? ["--nodes", options.nodePaths.join(",")] : []),
		],
		{
			...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
			...(options.signal ? { signal: options.signal } : {}),
		},
	);
	const notes = [...projectNotes];
	if (!run.ok) {
		throw new Error(`Godot could not export ${sceneRes}: ${String(run.payload.error ?? "unknown failure")}`);
	}
	const meshes = Number(run.payload.meshes ?? 0);
	if (meshes === 0) {
		// An empty file is a successful export of nothing, which is the failure
		// mode most likely to be mistaken for success.
		notes.push(
			"The scene exported no meshes. If you expected geometry, check that the nodes you named are " +
				"MeshInstance3D nodes and that their `mesh` is set.",
		);
	}
	return {
		ok: true,
		outPath: options.outPath,
		root: String(run.payload.root ?? ""),
		nodes: Number(run.payload.nodes ?? 0),
		meshes,
		bytes: Number(run.payload.bytes ?? 0),
		notes,
	};
}

export interface GodotImportOptions {
	projectPath: string;
	/** Absolute path to the `.glb`/`.gltf` to import. */
	sourcePath: string;
	/** Subdirectory inside the project. Defaults to `pi_import`. */
	importDir?: string;
	/** Base name for the resulting scene, without extension. */
	baseName?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface GodotImportResult {
	ok: boolean;
	/** `res://…` path of the created scene. */
	targetResPath: string;
	/** Absolute path of the created scene. */
	targetPath: string;
	root: string;
	meshes: number;
	materials: number;
	notes: string[];
}

/**
 * Import a glTF/GLB file into a project as a packed scene.
 *
 * The asset lands at `res://<importDir>/<baseName>.tscn` -- a file, not a live
 * scene edit. That is the honest form of "import into Godot": a project is a
 * directory of imported assets, so the result has to be something the user can
 * open, diff and re-import, rather than a node that lives only until the editor
 * closes.
 */
export async function godotImportGltf(options: GodotImportOptions): Promise<GodotImportResult> {
	if (!existsSync(options.sourcePath)) {
		throw new Error(`There is no file at ${options.sourcePath} to import into Godot.`);
	}
	const extension = extname(options.sourcePath).toLowerCase();
	if (extension !== ".glb" && extension !== ".gltf") {
		throw new Error(
			`Godot imports glTF natively; ${extension || "that format"} needs a converter. Expected a .glb or .gltf ` +
				`file, got ${options.sourcePath}.`,
		);
	}
	const importDir = (options.importDir ?? DEFAULT_IMPORT_DIR).replace(/^\/+|\/+$/g, "");
	const targetDir = join(options.projectPath, importDir);
	mkdirSync(targetDir, { recursive: true });
	const baseName = (options.baseName ?? basename(options.sourcePath, extension)).replace(/[^A-Za-z0-9_.-]/g, "_");
	const targetPath = join(targetDir, `${baseName}.tscn`);
	const targetResPath = toResPath(options.projectPath, targetPath);
	if (targetResPath === null) {
		throw new Error(
			`The import destination ${targetPath} is outside ${options.projectPath}. An imported scene has to live ` +
				`inside the project, or the engine cannot reference it.`,
		);
	}
	const scriptRes = stageScript(options.projectPath, "import_gltf", GODOT_IMPORT_GLTF_SCRIPT);
	const run = await runStagedScript(
		options.projectPath,
		scriptRes,
		["--source", options.sourcePath, "--target", targetResPath, "--name", baseName],
		{
			...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
			...(options.signal ? { signal: options.signal } : {}),
		},
	);
	if (!run.ok) {
		throw new Error(`Godot could not import ${options.sourcePath}: ${String(run.payload.error ?? "unknown failure")}`);
	}
	const notes: string[] = [];
	if (!existsSync(targetPath)) {
		// The script reported success but the file is not there: report it as the
		// failure it is rather than handing back a path to nothing.
		throw new Error(
			`Godot reported a successful import of ${options.sourcePath} but ${targetPath} does not exist. ` +
				`Check that .pi_interconnect/ is not excluded and that the project directory is writable.`,
		);
	}
	const meshes = Number(run.payload.meshes ?? 0);
	if (meshes === 0) {
		notes.push("The imported scene contains no meshes; it may describe cameras or empty nodes only.");
	}
	notes.push(
		`The imported scene is a new asset at ${targetResPath}. It is not added to any open scene -- add it where ` +
			`it belongs, or instance it.`,
	);
	return {
		ok: true,
		targetResPath,
		targetPath,
		root: String(run.payload.root ?? ""),
		meshes,
		materials: Number(run.payload.materials ?? 0),
		notes,
	};
}

/** The project's main scene, for callers that have no scene in hand. */
export function readMainScene(projectPath: string): string | null {
	const projectFile = join(projectPath, "project.godot");
	if (!existsSync(projectFile)) return null;
	const text = readFileSync(projectFile, "utf8");
	const match = /^run\/main_scene\s*=\s*"([^"]+)"/m.exec(text);
	return match?.[1] ?? null;
}

/** Size of a file on disk, or 0 when it is absent. Used by the status report. */
export function fileSize(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

/** Remove the scratch directory. Exported so a test can prove it is disposable. */
export function cleanScratch(projectPath: string): void {
	rmSync(join(projectPath, SCRATCH_DIR), { recursive: true, force: true });
}
