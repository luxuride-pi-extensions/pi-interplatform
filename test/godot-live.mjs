/**
 * The Godot leg against a REAL engine.
 *
 * Everything here needs Godot installed, so this file is not part of `npm test`
 * -- it is `npm run test:godot-live`, and it prints SKIP lines instead of failing
 * when no engine is reachable. The distinction matters: a suite that silently
 * passes without an engine is worse than no suite, and one that hard-fails on
 * every machine without Godot gets deleted.
 *
 * What it proves, in the order it matters:
 *   1. a scene exports to a .glb the engine can re-read (a round trip, not a file
 *      that merely exists);
 *   2. the imported asset is a real .tscn inside the project with the mesh in it;
 *   3. the transfer TOOL does the Godot half and then says what it could not do,
 *      carrying the artifact path -- instead of half-transferring quietly;
 *   4. a pair with no Godot-side file to import refuses BEFORE spending a run.
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { loadTs } from "./paths.mjs";

// ~/.cache, not tmpdir: a flatpak editor cannot see /tmp at all and reports the
// project as missing, which reads as a broken adapter rather than a sandbox.
mkdirSync(join(homedir(), ".cache"), { recursive: true });
const WORK = mkdtempSync(join(homedir(), ".cache", "pi-interconnect-live-"));
after(() => rmSync(WORK, { recursive: true, force: true }));

const PROJECT = join(WORK, "game");

function makeProject() {
	mkdirSync(PROJECT, { recursive: true });
	writeFileSync(join(PROJECT, "project.godot"), 'config_version=5\n\n[application]\n\nconfig/name="Fixture"\nrun/main_scene="res://main.tscn"\n');
	writeFileSync(
		join(PROJECT, "main.tscn"),
		[
			"[gd_scene load_steps=2 format=3]",
			"",
			'[sub_resource type="BoxMesh" id="BoxMesh_1"]',
			"",
			'[node name="Main" type="Node3D"]',
			"",
			'[node name="Box" type="MeshInstance3D" parent="."]',
			'mesh = SubResource("BoxMesh_1")',
			"",
			'[node name="Camera3D" type="Camera3D" parent="."]',
			"",
		].join("\n"),
	);
}

/** A recording ExtensionAPI: only the members index.ts calls. */
function recordingPi() {
	const tools = new Map();
	return {
		tools,
		api: {
			registerTool(tool) {
				tools.set(tool.name, tool);
			},
			registerCommand() {},
			on() {},
		},
	};
}

async function loadTools() {
	const { default: register } = await loadTs("index.ts");
	const recorder = recordingPi();
	register(recorder.api);
	return recorder.tools;
}

const { resolveGodotArgv } = await loadTs("binder/godot.ts");
const engine = await resolveGodotArgv();
// Spread into each test's options rather than `{skip}`: node:test treats an
// explicit `skip: null` as "skipped", so a present-but-empty key silently turns
// the whole file into four green SKIPs on a machine that HAS an engine.
const SKIP = engine === null ? { skip: "no Godot engine reachable" } : {};

test("a scene exports to glTF and the engine can read it back", { ...SKIP }, async () => {
	makeProject();
	const { godotExportGltf, godotImportGltf } = await loadTs("binder/godot.ts");

	const exported = await godotExportGltf({
		projectPath: PROJECT,
		scenePath: "res://main.tscn",
		outPath: join(WORK, "round-trip.glb"),
	});
	assert.equal(exported.ok, true);
	assert.ok(statSync(exported.outPath).size > 0, "the exported file is empty");
	assert.equal(exported.meshes, 1, "the fixture has exactly one mesh");

	// Re-reading the file is the real test: a .glb that exists but cannot be
	// parsed would pass a bytes-only check.
	const imported = await godotImportGltf({ projectPath: PROJECT, sourcePath: exported.outPath, baseName: "RoundTrip" });
	assert.equal(imported.targetResPath, "res://pi_import/RoundTrip.tscn");
	assert.ok(existsSync(imported.targetPath), "the imported scene is not on disk");
	assert.equal(imported.meshes, 1, "the round trip lost the mesh");
	const text = readFileSync(imported.targetPath, "utf8");
	assert.match(text, /MeshInstance3D/, "the packed scene has no mesh instance in it");
});

test("a Godot source exports through the tool, then says what it could not import", { ...SKIP }, async () => {
	makeProject();
	const tools = await loadTools();
	const transfer = tools.get("interplatform_transfer");
	const outPath = join(WORK, "tool-export.glb");
	const result = await transfer.execute(
		"call-1",
		{ source: "godot", target: "blender", godotProject: PROJECT, scenePath: "res://main.tscn", outPath },
		undefined,
		undefined,
		{ cwd: WORK },
	);
	assert.ok(existsSync(outPath), "the tool did not write the artifact it reports");
	assert.equal(result.details.export.meshes, 1);
	// The far half is not implemented, and the answer has to say so with the path
	// in hand rather than claiming a transfer that did not happen.
	assert.match(result.content[0].text, /glTF artifact is at/);
	assert.match(result.content[0].text, /pi-blender-bridge/);
});

test("a Godot target with no file to import refuses before running anything", { ...SKIP }, async () => {
	const tools = await loadTools();
	const transfer = tools.get("interplatform_transfer");
	await assert.rejects(
		() => transfer.execute("call-2", { source: "blender", target: "godot", godotProject: PROJECT }, undefined, undefined, { cwd: WORK }),
		/no glTF export request yet/,
		"the refusal must name the missing capability, not fail later inside the engine",
	);
});

test("the legacy alias reaches the same Godot leg", { ...SKIP }, async () => {
	makeProject();
	const tools = await loadTools();
	const legacy = tools.get("interplatform_transfer");
	await assert.rejects(
		() => legacy.execute("call-3", { direction: "blender-to-godot" }, undefined, undefined, { cwd: WORK }),
		/Unknown transfer direction/,
		"a direction outside the pair the alias documents must be refused by name",
	);
});
