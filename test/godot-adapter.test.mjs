/**
 * The Godot leg, checked without an engine.
 *
 * The interesting parts of this leg are decidable without running Godot, and
 * they are exactly the parts that fail silently when wrong: an argv prefix that
 * loses a flatpak's `run` subcommand, a `res://` round trip that escapes the
 * project, a GDScript template whose API names drifted from the engine it runs
 * on. The one thing that needs the engine -- that a .glb actually comes out and
 * goes back in -- lives in test/godot-live.mjs, because a suite that starts an
 * engine must never be the suite that always runs.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { loadTs } from "./paths.mjs";

mkdirSync(join(homedir(), ".cache"), { recursive: true });
const WORK = mkdtempSync(join(homedir(), ".cache", "pi-interconnect-adapter-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

test("splitArgv keeps a quoted path together and splits the rest", async () => {
	const { splitArgv } = await loadTs("binder/godot.ts");
	assert.deepEqual(splitArgv("/usr/bin/godot"), ["/usr/bin/godot"]);
	assert.deepEqual(splitArgv("flatpak run org.godotengine.Godot"), ["flatpak", "run", "org.godotengine.Godot"]);
	assert.deepEqual(splitArgv('"/Applications/My Apps/Godot" --verbose'), ["/Applications/My Apps/Godot", "--verbose"]);
	// A trailing/leading space must not produce an empty argument, which would
	// reach execCommand as a literal "" positional.
	assert.deepEqual(splitArgv("  godot   --headless  "), ["godot", "--headless"]);
});

test("toResPath refuses anything outside the project", async () => {
	const { toResPath } = await loadTs("binder/godot.ts");
	const project = join(WORK, "proj");
	mkdirSync(join(project, "scenes"), { recursive: true });
	assert.equal(toResPath(project, join(project, "scenes", "main.tscn")), "res://scenes/main.tscn");
	assert.equal(toResPath(project, project), "res://");
	// A sibling directory whose name shares the project's prefix is NOT inside it:
	// `proj-other` starts with `proj`, which a naive startsWith would accept.
	assert.equal(toResPath(project, join(WORK, "proj-other", "x.tscn")), null);
	assert.equal(toResPath(project, "/tmp/elsewhere/x.tscn"), null);
});

test("findGodotProject walks up to project.godot, not to any directory", async () => {
	const { findGodotProject } = await loadTs("binder/godot.ts");
	const project = join(WORK, "found", "game");
	mkdirSync(join(project, "assets", "deep"), { recursive: true });
	writeFileSync(join(project, "project.godot"), "config_version=5\n");
	const previous = process.env.PI_GODOT_PROJECT;
	delete process.env.PI_GODOT_PROJECT;
	try {
		const found = findGodotProject(join(project, "assets", "deep"));
		assert.equal(found?.projectPath, project);
		assert.equal(found?.how, "nearest project.godot");
		assert.equal(findGodotProject(join(WORK, "found")), null, "a parent without project.godot is not a project");
	} finally {
		if (previous !== undefined) process.env.PI_GODOT_PROJECT = previous;
	}
});

test("readMainScene reads the run/main_scene the project actually declares", async () => {
	const { readMainScene } = await loadTs("binder/godot.ts");
	const project = join(WORK, "mains");
	mkdirSync(project, { recursive: true });
	writeFileSync(
		join(project, "project.godot"),
		'config_version=5\n\n[application]\n\nconfig/name="X"\nrun/main_scene="res://levels/first.tscn"\n',
	);
	assert.equal(readMainScene(project), "res://levels/first.tscn");
	writeFileSync(join(project, "project.godot"), "config_version=5\n");
	assert.equal(readMainScene(project), null, "a project with no main scene must report none, not an empty path");
});

test("the export script speaks the GLTFDocument API the engine has", async () => {
	const { GODOT_EXPORT_GLTF_SCRIPT, GODOT_RESULT_MARKER } = await loadTs("binder/godot-scripts.ts");
	for (const call of [
		"GLTFDocument.new()",
		"GLTFState.new()",
		"append_from_scene(",
		"write_to_filesystem(",
		"OS.get_cmdline_user_args()",
		"extends SceneTree",
		"func _initialize()",
	]) {
		assert.ok(GODOT_EXPORT_GLTF_SCRIPT.includes(call), `the export script lost ${call}`);
	}
	assert.ok(GODOT_EXPORT_GLTF_SCRIPT.includes(`const RESULT_MARKER := "${GODOT_RESULT_MARKER}"`));
	// `quit(0 if ok else 1)`: an engine run that exits 0 on failure is a success
	// signal the caller would believe.
	assert.match(GODOT_EXPORT_GLTF_SCRIPT, /quit\(0 if ok else 1\)/);
});

test("the import script packs a real scene instead of mutating an open one", async () => {
	const { GODOT_IMPORT_GLTF_SCRIPT } = await loadTs("binder/godot-scripts.ts");
	for (const call of ["append_from_file(", "generate_scene(", "PackedScene.new()", "packed.pack(", "ResourceSaver.save("]) {
		assert.ok(GODOT_IMPORT_GLTF_SCRIPT.includes(call), `the import script lost ${call}`);
	}
	// No editor API in either script: they run headless under --script, where
	// EditorInterface does not exist at all.
	for (const script of [GODOT_IMPORT_GLTF_SCRIPT]) {
		assert.doesNotMatch(script, /EditorInterface/, "a headless script cannot touch the editor singleton");
	}
});

test("a pair with a Godot side resolves to a format Godot actually speaks", async () => {
	const { resolvePair } = await loadTs("binder/pairs.ts");
	for (const [source, target] of [
		["blender", "godot"],
		["godot", "blender"],
		["unity", "godot"],
		["godot", "unity"],
	]) {
		const pair = resolvePair(source, target);
		assert.ok(["glb", "gltf"].includes(pair.format), `${source}->${target} chose ${pair.format}, which Godot cannot write`);
	}
});

test("the package ships the Godot scripts and the pair matrix", async () => {
	const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
	assert.ok(manifest.files.includes("binder/"), "binder/ must ship, or the Godot leg is absent from an install");
	for (const file of ["binder/godot.ts", "binder/godot-scripts.ts", "binder/pairs.ts"]) {
		assert.ok(readFileSync(join(import.meta.dirname, "..", file), "utf8").includes("export"), `${file} is empty`);
	}
});
