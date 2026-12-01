/**
 * Which editor pairs this package can carry geometry between, and in what.
 *
 * This module exists because the only thing that was ever UNIVERSAL about the
 * transfer was the plumbing: the staging lifecycle, the bridge exchange, the
 * lock, the summaries. Everything that decides whether the geometry arrives
 * upright was pair-specific, and it was spread across 933 lines of
 * `transfer.ts` as one `blender-to-unity` branch and one `unity-to-blender`
 * branch. Adding a third editor to that shape means a third and a fourth
 * branch, each holding its own copy of the axis reasoning.
 *
 * So the pair-specific part is DATA here, and the axis arithmetic is derived
 * from it rather than restated per direction:
 *
 * | editor  | up | handedness |
 * | ------- | -- | ---------- |
 * | Blender | +Z | right      |
 * | Unity   | +Y | left       |
 * | Godot   | +Y | right      |
 *
 * Which gives three different corrections for three pairs, and that difference
 * is the whole reason a hub is worth having:
 *
 *   Blender <-> Unity   up axis AND handedness
 *   Blender <-> Godot   up axis only        (both right-handed)
 *   Unity   <-> Godot   handedness only     (both Y-up)
 *
 * A hub that flipped the same axis for every target would be wrong for two of
 * the three pairs, and "wrong" here means a model that is inside-out on one
 * axis and rotated 90 degrees on another -- the kind of thing that reads as a
 * broken asset rather than as a broken transfer.
 */

/** The editors this package can move geometry between. */
export type EditorId = "unity" | "blender" | "godot";

/** Interchange formats, best first within an editor's own lists. */
export type TransferFormat = "gltf" | "glb" | "fbx" | "obj";

export interface EditorTraits {
	/** Stable id, also the value a tool takes as `source`/`target`. */
	id: EditorId;
	/** Name used in notes and errors. */
	label: string;
	/** Which axis the editor treats as up in its own scene space. */
	upAxis: "y" | "z";
	/** Which handedness its coordinate system has. */
	handedness: "left" | "right";
	/** Formats it can write, best first. */
	exports: TransferFormat[];
	/** Formats it can read, best first. */
	imports: TransferFormat[];
	/** The pi extension that drives a LIVE session of it, for bridge routings. */
	extension: string;
	/** What "up is Z" costs on this side, said once instead of per pair. */
	axesNote: string;
}

/**
 * Traits per editor. Values are the editors' documented conventions, and the
 * `axesNote` for each is the sentence a note quotes when a transfer had to
 * correct something -- kept next to the value so the two cannot drift.
 */
export const EDITORS: Record<EditorId, EditorTraits> = {
	blender: {
		id: "blender",
		label: "Blender",
		upAxis: "z",
		handedness: "right",
		exports: ["glb", "gltf", "fbx", "obj"],
		imports: ["glb", "gltf", "fbx", "obj"],
		extension: "pi-blender",
		axesNote: "Blender is Z-up and right-handed; its glTF exporter converts to Y-up on its own.",
	},
	unity: {
		id: "unity",
		label: "Unity",
		upAxis: "y",
		handedness: "left",
		exports: ["fbx", "obj", "gltf"],
		imports: ["fbx", "obj", "gltf", "glb"],
		extension: "pi-unity-vrchat",
		axesNote: "Unity is Y-up and left-handed: it is the only left-handed side of every pair here.",
	},
	godot: {
		id: "godot",
		label: "Godot",
		upAxis: "y",
		handedness: "right",
		exports: ["glb", "gltf"],
		imports: ["glb", "gltf", "fbx", "obj"],
		extension: "pi-godot",
		axesNote: "Godot is Y-up and right-handed; glTF is its native interchange format.",
	},
};

export interface TransferPair {
	source: EditorId;
	target: EditorId;
	/** The format to use when the caller names none. */
	format: TransferFormat;
	/** Corrections this pair needs, derived from the two editors' traits. */
	corrections: { upAxis: boolean; handedness: boolean };
	/** The sentence a result note quotes about this pair's axis handling. */
	axisNote: string;
	/** Extra requirements the format puts on the target side. */
	requirements: string[];
}

/** Every ordered pair, in a fixed order so a report reads the same twice. */
export const PAIRS: EditorId[] = ["blender", "unity", "godot"];

/**
 * Formats each pair prefers, and why. The default per pair is the FIRST entry.
 *
 * glTF wherever both sides speak it: it carries hierarchy, transforms and
 * PBR materials, and it is the one format all three editors both read and
 * write without an external tool. FBX keeps the Unity<->Blender default it has
 * today because that path is already the one this package's tests and users
 * exercise, and swapping it would be a behaviour change dressed as a rename.
 */
const FORMAT_PREFERENCE: Record<string, { format: TransferFormat; why: string; requirements?: string[] }[]> = {
	"blender->unity": [
		{ format: "fbx", why: "FBX keeps the hierarchy and is already the reviewed default for this pair." },
		{ format: "gltf", why: "glTF when the target project has a glTF importer, which is not installed by default." },
	],
	"unity->blender": [
		{ format: "fbx", why: "FBX keeps the hierarchy and is already the reviewed default for this pair." },
		{ format: "obj", why: "OBJ for meshes with no source file, where a hierarchy does not exist to keep." },
	],
	"blender->godot": [
		{
			format: "glb",
			why: "glTF binary is Godot's native interchange format: it imports with no external converter.",
		},
	],
	"godot->blender": [
		{ format: "glb", why: "Godot writes glTF through GLTFDocument, and Blender's importer is native." },
	],
	"unity->godot": [
		{
			format: "gltf",
			why: "glTF is the only shared format that needs no external converter on the Godot side.",
			requirements: [
				"The Unity project needs a glTF exporter (com.unity.cloud.gltfast or equivalent); Unity does not export glTF by default.",
			],
		},
	],
	"godot->unity": [
		{
			format: "gltf",
			why: "glTF is what Godot writes; the Unity side needs an importer to read it.",
			requirements: ["The Unity project needs a glTF importer (com.unity.cloud.gltfast or equivalent)."],
		},
	],
};

export function pairKey(source: EditorId, target: EditorId): string {
	return `${source}->${target}`;
}

/** True for a value that names an editor this package knows. */
export function isEditorId(value: string): value is EditorId {
	return Object.hasOwn(EDITORS, value);
}

/**
 * The corrections a pair needs, derived from `upAxis`/`handedness` rather than
 * restated. Deriving it is the point: a fourth editor added to EDITORS gets a
 * correct answer here without touching this function, and a typo in one trait
 * cannot silently disagree with the note a transfer prints.
 */
export function correctionsFor(source: EditorId, target: EditorId): { upAxis: boolean; handedness: boolean } {
	const from = EDITORS[source];
	const to = EDITORS[target];
	return { upAxis: from.upAxis !== to.upAxis, handedness: from.handedness !== to.handedness };
}

function axisNoteFor(source: EditorId, target: EditorId): string {
	const from = EDITORS[source];
	const to = EDITORS[target];
	const corrections = correctionsFor(source, target);
	if (!corrections.upAxis && !corrections.handedness) {
		return `${from.label} and ${to.label} share an up axis and a handedness, so geometry crosses unchanged.`;
	}
	const parts: string[] = [];
	if (corrections.upAxis) parts.push(`the up axis (${from.upAxis.toUpperCase()} in ${from.label}, ${to.upAxis.toUpperCase()} in ${to.label})`);
	if (corrections.handedness) parts.push(`the handedness (${from.handedness}-handed to ${to.handedness}-handed)`);
	return `${from.label} -> ${to.label} corrects ${parts.join(" and ")}, once. ${from.axesNote}`;
}

/** The pair, or a throw that lists what is actually supported. */
export function resolvePair(source: EditorId, target: EditorId, requested?: TransferFormat): TransferPair {
	if (source === target) {
		throw new Error(
			`source and target are both ${EDITORS[source].label}. A transfer moves geometry between two different ` +
				`editors; to duplicate objects inside one, use that editor's own tools.`,
		);
	}
	const preferences = FORMAT_PREFERENCE[pairKey(source, target)];
	if (!preferences || preferences.length === 0) {
		throw new Error(
			`No transfer path from ${EDITORS[source].label} to ${EDITORS[target].label}. Supported: ` +
				`${Object.keys(FORMAT_PREFERENCE).join(", ")}.`,
		);
	}
	const chosen = requested === undefined ? preferences[0] : preferences.find((entry) => entry.format === requested);
	if (!chosen) {
		throw new Error(
			`${EDITORS[source].label} -> ${EDITORS[target].label} cannot use ${requested ?? "that format"}. It supports ` +
				`${preferences.map((entry) => entry.format).join(", ")}.`,
		);
	}
	// A format one side cannot read is a transfer that fails at the far end, after
	// the export cost was already paid -- so it is refused here, by name.
	if (!EDITORS[target].imports.includes(chosen.format)) {
		throw new Error(
			`${EDITORS[target].label} cannot import ${chosen.format}, so ${EDITORS[source].label} -> ` +
				`${EDITORS[target].label} cannot use it. ${EDITORS[target].label} imports ` +
				`${EDITORS[target].imports.join(", ")}.`,
		);
	}
	return {
		source,
		target,
		format: chosen.format,
		corrections: correctionsFor(source, target),
		axisNote: axisNoteFor(source, target),
		requirements: chosen.requirements ?? [],
	};
}

/** Every supported pair, resolved. Used by status and by the docs test. */
export function allPairs(): TransferPair[] {
	const pairs: TransferPair[] = [];
	for (const source of PAIRS) {
		for (const target of PAIRS) {
			if (source === target) continue;
			try {
				pairs.push(resolvePair(source, target));
			} catch {
				// A pair with no format list is simply not offered; `resolvePair`
				// is the thing that explains that, and `describeMatrix` shows it.
			}
		}
	}
	return pairs;
}

/** A table for a status answer: pair, format, and whether an axis flip happens. */
export function describeMatrix(): string {
	return allPairs()
		.map((pair) => {
			const flips = [
				pair.corrections.upAxis ? "up axis" : "",
				pair.corrections.handedness ? "handedness" : "",
			].filter(Boolean);
			return `${pair.source} -> ${pair.target}: ${pair.format}${flips.length > 0 ? ` (corrects ${flips.join(" + ")})` : " (unchanged)"}`;
		})
		.join("\n");
}
