/**
 * The pair matrix, checked as data.
 *
 * These assertions are the reason `pairs.ts` exists: the three pairs need three
 * DIFFERENT axis corrections, and a hub that gets that wrong produces a model
 * that is inside-out or rotated 90 degrees while reporting success. So the
 * corrections are asserted per pair, not just "a pair exists".
 */

import assert from "node:assert/strict";
import test from "node:test";

import { EDITORS, PAIRS, allPairs, describeMatrix, isEditorId, resolvePair } from "../binder/pairs.ts";

test("every editor declares the traits the axis arithmetic reads", () => {
	for (const id of PAIRS) {
		const traits = EDITORS[id];
		assert.equal(traits.id, id, `${id}: id must match its key, or a report names the wrong editor`);
		assert.ok(traits.label.length > 0, `${id}: needs a label for notes`);
		assert.ok(traits.upAxis === "y" || traits.upAxis === "z", `${id}: upAxis must be y or z`);
		assert.ok(traits.handedness === "left" || traits.handedness === "right", `${id}: handedness`);
		assert.ok(traits.exports.length > 0, `${id}: must be able to write something`);
		assert.ok(traits.imports.length > 0, `${id}: must be able to read something`);
		assert.ok(traits.axesNote.length > 20, `${id}: axesNote is quoted in notes; make it a sentence`);
		assert.ok(traits.extension.length > 0, `${id}: needs the extension that drives it`);
	}
});

test("the documented conventions are the ones in the table", () => {
	// Blender is Z-up, Unity is Y-up, both Blender and Godot are right-handed and
	// Unity is left-handed. If any of these change, the corrections below are
	// wrong, and the corrections are what the transfer acts on.
	assert.deepEqual([EDITORS.blender.upAxis, EDITORS.blender.handedness], ["z", "right"]);
	assert.deepEqual([EDITORS.unity.upAxis, EDITORS.unity.handedness], ["y", "left"]);
	assert.deepEqual([EDITORS.godot.upAxis, EDITORS.godot.handedness], ["y", "right"]);
});

test("each pair gets exactly the correction it needs", () => {
	// Blender <-> Unity: both axes differ.
	assert.deepEqual(resolvePair("blender", "unity").corrections, { upAxis: true, handedness: true });
	assert.deepEqual(resolvePair("unity", "blender").corrections, { upAxis: true, handedness: true });
	// Blender <-> Godot: both are right-handed, so only the up axis differs.
	assert.deepEqual(resolvePair("blender", "godot").corrections, { upAxis: true, handedness: false });
	assert.deepEqual(resolvePair("godot", "blender").corrections, { upAxis: true, handedness: false });
	// Unity <-> Godot: both are Y-up, so only the handedness differs.
	assert.deepEqual(resolvePair("unity", "godot").corrections, { upAxis: false, handedness: true });
	assert.deepEqual(resolvePair("godot", "unity").corrections, { upAxis: false, handedness: true });
});

test("the axis note names the corrections it makes", () => {
	const blenderUnity = resolvePair("blender", "unity").axisNote;
	assert.match(blenderUnity, /up axis/i);
	assert.match(blenderUnity, /handedness/i);
	const unityGodot = resolvePair("unity", "godot").axisNote;
	assert.match(unityGodot, /handedness/i);
	assert.doesNotMatch(unityGodot, /up axis/, "Unity and Godot are both Y-up: claiming an up-axis flip is a lie");
});

test("every ordered pair resolves, and none of them is self-to-self", () => {
	const pairs = allPairs();
	assert.equal(pairs.length, PAIRS.length * (PAIRS.length - 1));
	for (const pair of pairs) {
		assert.notEqual(pair.source, pair.target);
		assert.ok(EDITORS[pair.target].imports.includes(pair.format), `${pair.source}->${pair.target}: target must read ${pair.format}`);
		assert.ok(EDITORS[pair.source].exports.includes(pair.format), `${pair.source}->${pair.target}: source must write ${pair.format}`);
	}
});

test("godot is reached by glTF, and unity by a format it already imports", () => {
	assert.equal(resolvePair("blender", "godot").format, "glb");
	assert.equal(resolvePair("godot", "blender").format, "glb");
	// The existing reviewed default for the Unity pair is unchanged by the hub.
	assert.equal(resolvePair("blender", "unity").format, "fbx");
	assert.equal(resolvePair("unity", "blender").format, "fbx");
});

test("a pair that needs a target-side add-on says so", () => {
	const unityGodot = resolvePair("unity", "godot");
	assert.ok(unityGodot.requirements.length > 0, "Unity does not export glTF by default; the pair must say so");
	assert.match(unityGodot.requirements.join(" "), /gltf/i);
});

test("a same-editor request is refused by name", () => {
	assert.throws(() => resolvePair("blender", "blender"), /both Blender/);
});

test("a format the target cannot read is refused here, not at the far end", () => {
	// Godot writes only glTF; asking for FBX out of Godot is impossible, and
	// discovering that after an export would waste the export.
	assert.throws(() => resolvePair("godot", "blender", "fbx"), /Godot -> Blender cannot use fbx/);
});

test("the status matrix shows every pair with its correction", () => {
	const matrix = describeMatrix().split("\n");
	assert.equal(matrix.length, PAIRS.length * (PAIRS.length - 1));
	assert.ok(matrix.some((line) => line.startsWith("blender -> godot: glb (corrects up axis)")), matrix.join("\n"));
	assert.ok(matrix.some((line) => line.startsWith("unity -> godot: gltf (corrects handedness)")), matrix.join("\n"));
});

test("isEditorId accepts exactly the known editors", () => {
	for (const id of PAIRS) assert.equal(isEditorId(id), true);
	for (const not of ["godot4", "Unity", "unreal", ""]) assert.equal(isEditorId(not), false);
});
