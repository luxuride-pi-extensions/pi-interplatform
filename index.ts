/**
 * pi-interplatform -- the hub extension: geometry between Blender, Unity and Godot.
 *
 * This extension deliberately does NOT import pi-unity-vrchat or pi-blender.
 * The only thing the two applications have in common is the file-queue bridge
 * protocol (a request JSON appears in a directory, the application writes a
 * response JSON back). Depending on the other extensions' internals would mean
 * depending on their request shapes, their environment variables, and their
 * install layout -- all of which can change or disappear independently. So
 * binder/bridge.ts speaks the wire protocol directly and is the single client
 * for both bridges.
 *
 * Installing: this extension is standalone. It does not require
 * pi-unity-vrchat to be present, but the transfers it performs obviously do need
 * both applications to be running with their bridges loaded.
 */

import { existsSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	describeBlenderInstanceOwnership,
	getBlenderBridgeDir,
	getBundledSkillsDir,
	getManagerPrompt,
	getStagingDir,
	getUnityBridgeDir,
} from "./config.js";
import { readBridgeLock, isBridgeAlive } from "./binder/bridge.js";
import { loadManagerCore } from "./manager-core.js";
import { detectBlender, detectGodot, detectUnity } from "./binder/editors.js";
import {
	DEFAULT_IMPORT_DIR,
	findGodotProject,
	godotExportGltf,
	godotImportGltf,
	readMainScene,
	resolveGodotArgv,
} from "./binder/godot.js";
import {
	PAIRS,
	describeMatrix,
	isEditorId,
	pairKey,
	resolvePair,
	type TransferFormat,
	type TransferPair,
} from "./binder/pairs.js";
import {
	checkTransferPreconditions,
	describeTransferScope,
	readBothSessions,
	transferBlenderToUnity,
	transferUnityToBlender,
	type TransferDirection,
	type TransferPreconditions,
} from "./binder/transfer.js";

/**
 * The shared manager core, or this extension's own copy of it.
 *
 * See manager-core.ts for the resolution order and the reason it is a runtime
 * lookup rather than an import: this extension must keep working when
 * pi-manager-core is not installed, which is the normal case for anyone who
 * only wants transfers.
 */
const core = loadManagerCore();

const TRANSFER_DIRECTIONS = ["blender-to-unity", "unity-to-blender"] as const;

/**
 * The agents this manager may spawn.
 *
 * The `allowedAgents:` line in agents/interplatform-manager.md (line 65) minus
 * the manager itself, which is the one asking. That line is what pi offers the
 * session; this set is what the gate enforces, so the two must be edited
 * together — test/agent-rosters.mjs compares them and fails on drift.
 *
 * Both sides' agents are here because a transfer genuinely needs both: a
 * describer for the source, then a worker on whichever side is being edited. A
 * roster of one side's agents would refuse the half of the job this session
 * exists to do.
 */
const INTERPLATFORM_MANAGER_ROSTER = new Set([
	// Unity side.
	"unity-worker",
	"unity-critic",
	"unity-diagnostician",
	"unity-finalizer",
	"unity-reference-describer",
	"vrchat-unity-avatar",
	"vrchat-unity-world",
	// Blender side.
	"blender-worker",
	"blender-script-runner",
	"blender-merger",
	"blender-critic",
	"blender-diagnostician",
	"blender-finalizer",
	"blender-camera-aligner",
	"blender-reference-describer",
	// Both sides at once.
	"interplatform-reference-describer",
]);

function isTransferDirection(value: unknown): value is TransferDirection {
	return TRANSFER_DIRECTIONS.includes(value as TransferDirection);
}

function formatJsonResult(value: unknown): string {
	return JSON.stringify(value, undefined, 2);
}

/**
 * Image types `read` would attach to the request, mirroring pi's own sniffing.
 *
 * Blocking these is the whole point of the manager gate: a base64 image payload
 * stays in the transcript and is resent on every subsequent request, so one
 * stray read of a reference photo inflates every later turn of a long session
 * and can make the provider reject the whole conversation.
 */
const IMAGE_READ_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

/**
 * Manager mode, entered ONLY by the /interplatform command.
 *
 * It must not be set by a tool call. Calling `interplatform_status` to answer a
 * one-line question is not the user asking for a build, and turning the session
 * into a delegating manager on that basis would block the user's own `write`
 * and `edit` without ever having been asked for it. The same rule pi-blender
 * follows for /blender.
 *
 * The MECHANISM — engaged flag, gate flag, and the exemption for a subagent
 * inside a manager session — is the shared core's, because all three manager
 * extensions need it and each previously reimplemented the exemption by a
 * regex of its own. The POLICY — which tools are refused and what the refusal
 * says — is below, because that is genuinely this extension's: a Blender
 * refusal naming `blender-worker` and a Unity refusal naming `unity-worker`
 * cannot both live in a shared file without it naming applications it does not
 * know about.
 *
 * The child exemption is by STRUCTURE — being a child at all — rather than by
 * a named exception: there is no manager subagent left to name, which is the
 * whole point of the command-session design.
 */
const managerMode = core.createManagerMode({
	// The gate is deny-by-default, so this list is load-bearing: a tool absent
	// here is REFUSED, and only the refusals below can let one through. It
	// matches the `tools:` line in agents/interplatform-manager.md (line 31),
	// which is what pi actually hands this session — see test/allowlists.mjs,
	// which fails if the two drift.
	allowedTools: [
		// Delegation, supervision, and the two halves of waiting: bg_wait
		// blocks on this session's own async runs, subagent_supervisor answers
		// a child that needs a decision. Both belong to pi-subagents.
		"subagent",
		// The loader stays listed even when `subagent` is already active: on
		// models that add tools mid-conversation it is the only way in, and a
		// gate that does not name a tool refuses the call.
		"subagents_enable",
		"bg_wait",
		"subagent_supervisor",
		"contact_supervisor",
		// Context management, from the ambient billion-context plugin. A
		// manager is the one role whose transcript grows without bound, and a
		// transfer session is the longest of all: it reads both applications'
		// state for every module. It is also the only role that can afford to
		// lose detail, because everything it still needs is in `todo`.
		//
		// Named explicitly because the gate is deny-by-default. pi itself ships
		// no compression tool, so listing one the session does not have is
		// harmless; omitting one that IS present is how a 100k session re-reads
		// a build it already summarized.
		"compress",
		"decompress",
		"search_context",
		"acp_status",
		"acp_cache",
		// Planning and reading agent definitions to write a brief with.
		"todo",
		"read",
		"grep",
		"find",
		"ls",
		"ask_user_question",
		// The transfer itself, and the read-only inspection either side needs to
		// decide what to transfer. `unity_source_models` is included because
		// choosing between the source file and a re-exported OBJ is this
		// session's judgement, not a worker's.
		"interplatform_status",
		"interplatform_transfer",
		// The pre-hub names, still registered as aliases, are allowed too: a
		// prompt written against unity_blender_transfer would otherwise be
		// refused by the very gate that is supposed to let a transfer through.
		"unity_blender_status",
		"unity_blender_transfer",
		"unity_source_models",
		"unity_workspace_init",
		"unity_scene_info",
		"unity_session_context",
		"unity_bridge_status",
		"unity_bones",
		"unity_inspect",
		"unity_vrc",
		"unity_world",
		"unity_module_revert",
		"unity_log_critique",
		// A transfer session composes a composite prefab on the Unity side, and
		// the manager prompt says so. Leaving it out of this list does not just
		// narrow the session: the gate is deny-by-default, so the manager reads a
		// brief telling it to compose a composite and is refused the one call
		// that does it. Keep the two in step.
		"unity_prefab_info",
		"unity_compose_prefab",
		"blender_workspace_init",
		"blender_scene_info",
		"blender_add_reference",
		"blender_session_context",
		"blender_bridge_status",
		"blender_module_revert",
		"blender_log_critique",
	],
	// The roster's RULE is the core's; only the names are ours. This manager had
	// no roster at all, so it could spawn any agent in the session — including a
	// writer that walks straight past the write/edit refusal below. The two sides'
	// agents are both here because a transfer genuinely needs both: the describer
	// for the source, then a worker on whichever side is being edited.
	agentRoster: [...INTERPLATFORM_MANAGER_ROSTER],
	onGateMessage: (event) => {
		if (event.toolName === "write" || event.toolName === "edit") {
			return {
				block: true,
				reason:
					"Manager role: do not author files. Blender bpy belongs to a `blender-worker` subagent and Unity C# to a `unity-worker`; spawn one with a compact brief (goal, object or GameObject names, acceptance criteria, workspace + module name) and read only its returned report. This session IS the manager — you were not handed a job to relay, and the subagents you spawn are the ones that do the work. If the file is unrelated to a transfer — project files, a config, a script of your own — say so and ask the user to run /interplatform-exit, which lifts this gate.",
			};
		}
		if (event.toolName === "read") {
			const path = typeof event.input.path === "string" ? event.input.path : "";
			if (IMAGE_READ_EXTENSIONS.has(extname(path).toLowerCase())) {
				return {
					block: true,
					reason:
						"Manager role: do not read images. Judging a render or comparing it to a reference is the critic subagent's job — spawn a fresh-context `blender-critic` or `unity-critic` and let it return a PASS/FAIL verdict with concrete visual issues; read the returned critique text instead. To hand a reference image on, register it with `blender_add_reference` (which takes the `caption` you must write instead of a look) and put that path and caption in the subagent brief. A base64 image also stays in this session's transcript and is resent on every later request, so one read here inflates every remaining turn of the build.",
				};
			}
		}
		return null;
	},
});

/**
 * One sentence an agent can act on. Liveness leads, because that is what
 * actually stops a transfer; the per-direction checklist is secondary detail.
 */
function describeStatus(
	busy: boolean,
	deadBridges: string[],
	preconditions: TransferPreconditions | null,
	unreadableLocks: string[],
): string {
	if (busy) {
		if (unreadableLocks.length > 0) {
			return (
				`${unreadableLocks.join(" and ")} holds a lock file that could not be parsed, so a ` +
				"request is almost certainly still running -- possibly one that died mid-transfer. " +
				"Wait and re-check; the lock is reclaimed automatically once it passes the stale " +
				"threshold, and starting a second transfer now would only queue behind it."
			);
		}
		return (
			"Another transfer or bridge request is running. Wait for it to finish; both bridges " +
			"serialize requests and concurrent ones interleave in one shared session."
		);
	}
	if (deadBridges.length > 0) {
		const both = deadBridges.length > 1;
		return (
			`${deadBridges.join(" and ")} ${both ? "are" : "is"} not answering. A transfer needs ` +
			`${both ? "both sides" : "that side"} open with the pi bridge loaded; starting one now ` +
			`would fail after a long timeout rather than immediately.`
		);
	}
	if (preconditions !== null && preconditions.problems.length > 0) {
		return "Both bridges are reachable, but read the notes above before transferring.";
	}
	return "Both bridges are reachable and idle.";
}

const unityBlenderGuidance = [
	"pi-interplatform moves meshes and materials between a live Blender session, a live Unity Editor, and a Godot project.",
	"Both applications must already be open with their pi bridges loaded: check `interplatform_status` first,",
	"and it reports exactly which side is missing rather than failing halfway through a transfer.",
	"That status also carries the live session state of both sides -- `blenderSession` (saved .blend path,",
	"isDirty, active object, selection) and `unitySession` (project path, active scene, selection) -- so one",
	"call tells you what is open and what is selected. Do not reach for a separate session-context tool to",
	"learn it. `isDirty: true` means the .blend has unsaved changes: only SAVED geometry crosses, so save first.",
	"A side reported `{ ok: false, error }` is not answering, and the other side's state is still valid.",
	"Mesh geometry, UVs, material slots, and base texture images cross. Material *graphs* do not: Blender's",
	"node trees and Unity's shader graphs are flattened to the properties the exchange format can carry, so",
	"always verify materials on the receiving side.",
	"Prefer transferring a named selection over the whole scene; the whole-scene path exists for a first look,",
	"not for shipping a production asset.",
	"Blender -> Unity goes through FBX (both apps read it well, and Unity cannot resolve Blender-relative",
	"texture paths, so textures are embedded in the file). Unity -> Blender hands over the SOURCE MODEL FILE",
	"Unity itself imported (an .fbx under Assets/), copied verbatim into the staging directory and imported by",
	"Blender at its authored orientation: no re-export, so the rig, the material assignment and the animation",
	"survive, and no axis flip is needed (FBX is Y-up like Unity). OBJ + MTL is only the fallback for objects with",
	"no source file on disk -- Unity has no built-in mesh exporter at all, so the bridge writes OBJ by hand. Run",
	"`unity_source_models { mode: \"find\" }` first to see which files would travel and which objects cannot.",
	"Staging files live in the pi cache directory, never inside a project or a .blend directory, so a failed",
	"transfer does not leave debris in the user's work.",
	"After a Blender -> Unity import, the result is a prefab in the destination folder; it is not added to the",
	"open scene unless you say so. Read the returned scene name and prefab path before assuming placement.",
	"After a Unity -> Blender import, the result is gathered in one named collection so it can be selected,",
	"moved, or deleted as a unit. An FBX carries no sub-mesh selection, so a file-based transfer brings every",
	"sub-mesh in that file; the result names the extras instead of narrowing the scope silently. Names may also",
	"differ from Unity's: Blender names imported objects after the file's own nodes, so trust the counts.",
].join(" ");

// The real ExtensionAPI rather than a hand-rolled structural type. The
// structural version had to be written by hand and it lied: it declared
// `on` as `(event: string, handler: (...args: unknown[]) => unknown)`, so the
// tool_call and before_agent_start handlers below got `unknown` events and
// ctx, and the `ctx.ui.notify` call in /interplatform-exit failed to typecheck
// because the invented command context had no `ui`. The dependency is already
// in devDependencies, and pi-blender imports it the same way.
/**
 * The transfer tool, driven by the pair matrix.
 *
 * There used to be two hard-coded directions here, and each carried its own
 * copy of the reasoning about what crosses: FBX out of Blender, the source
 * model file back out of Unity, and an axis flip mentioned in both places. That
 * shape cannot hold a third editor without a third and a fourth branch, and the
 * axis arithmetic in those branches is exactly the part that must not be
 * restated -- see `binder/pairs.ts`, which derives it from the two editors'
 * up axes and handedness.
 *
 * So a call now names two editors and the matrix answers what that pair means:
 * the format, the corrections, and whether the pair is implemented end to end.
 * The pair-specific EXECUTION still lives where it belongs -- `transfer.ts` for
 * the Blender and Unity legs, `godot.ts` for the Godot half -- but the decision
 * about what a pair is does not.
 *
 * Godot is the honest asymmetry in this matrix: its leg is a headless engine
 * run over a file, not a bridge exchange, so the Godot half of every pair
 * works today while three of the four far halves do not. Those pairs REFUSE
 * with the artifact path in hand rather than pretending, and `describeGap`
 * says which request is missing and where it would have to be added.
 */
const INTERPLATFORM_TOOL_NAMES = ["interplatform_transfer", "interplatform_status"] as const;
/**
 * The pre-hub names, KEPT AS LITERALS -- do not fold them into the array above.
 * Prompts and skills in pi-blender and pi-unity name unity_blender_transfer, and
 * a rename that breaks them mid-task is worse than two registrations. They are
 * thin aliases: same handler, same options, only `direction` instead of
 * `source`/`target`.
 */
const LEGACY_TOOL_NAMES = ["unity_blender_transfer", "unity_blender_status"] as const;
/**
 * All four registrations are lazy: a session that never mentions an editor
 * should not carry four tool descriptions in its context. See pi-manager-core's
 * lazy-tools for the mechanism.
 */
const LAZY_INTERPLATFORM_TOOL_NAMES = [...INTERPLATFORM_TOOL_NAMES, ...LEGACY_TOOL_NAMES];

const lazyTools = core.createLazyToolGate({
	toolNames: LAZY_INTERPLATFORM_TOOL_NAMES,
	isEngaged: () => managerMode.isEngaged(),
});

/** The parameters a transfer accepts, as one list reused by both tool names. */
const TRANSFER_KEYS = [
	"source",
	"target",
	"direction",
	"format",
	"objectNames",
	"destination",
	"name",
	"collectionName",
	"flipUpAxis",
	"saveAfter",
	"preferSourceModels",
	"sourcePath",
	"outPath",
	"scenePath",
	"nodePaths",
	"godotProject",
] as const;

interface TransferParams {
	source?: string;
	target?: string;
	/** Legacy shorthand for a pair. Rejected when `source`/`target` are also given. */
	direction?: string;
	format?: string;
	objectNames?: string[];
	destination?: string;
	name?: string;
	collectionName?: string;
	flipUpAxis?: boolean;
	saveAfter?: boolean;
	preferSourceModels?: boolean;
	/** target godot: import this existing file instead of asking the source editor to export one. */
	sourcePath?: string;
	/** source godot: write the exported glTF here instead of the staging dir. */
	outPath?: string;
	/** source godot: which scene to export. Defaults to project.godot's run/main_scene. */
	scenePath?: string;
	/** source godot: node paths (or bare names) inside that scene. */
	nodePaths?: string[];
	/** The Godot project, when it is not the nearest project.godot above the cwd. */
	godotProject?: string;
}

const OPTIONAL_PARAMETERS = {
	objectNames: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Limit the transfer to these objects: Blender object names when Blender is the source, GameObject " +
				"names when Unity is the source, node paths inside the scene when Godot is the source. Omit to use " +
				"the source application's current selection; when nothing is selected there, every mesh root is " +
				"exported and the result says so.",
		}),
	),
	destination: Type.Optional(
		Type.String({
			description: "Unity as target only: folder inside Assets/ to import into, e.g. \"Assets/Art/Vehicles\".",
		}),
	),
	name: Type.Optional(
		Type.String({
			description: "Unity as target only: name for the resulting prefab. Defaults to the file name.",
		}),
	),
	collectionName: Type.Optional(
		Type.String({
			description:
				"Blender as target only: name of the Blender collection to gather the import under. Defaults to " +
				"\"Pi_Imported\".",
		}),
	),
	flipUpAxis: Type.Optional(
		Type.Boolean({
			description:
				"Blender as target only: mirror the Y axis on import, so Y-up geometry sits sensibly in Blender's " +
				"Z-up space. Baked into the mesh -- vertices, normals and winding together -- rather than left as a " +
				"negative object scale, which Blender does not carry normals or winding through. Does NOT apply to " +
				"source model files (FBX is Y-up like Unity). Defaults to true.",
		}),
	),
	preferSourceModels: Type.Optional(
		Type.Boolean({
			description:
				"Blender as target only: default true. Hand over the source model file Unity imported instead of " +
				"re-exporting OBJ. Set false to force OBJ, the only option for meshes with no source file.",
		}),
	),
	saveAfter: Type.Optional(
		Type.Boolean({
			description: "Save the .blend after a transfer that ends in Blender. Defaults to true.",
		}),
	),
	sourcePath: Type.Optional(
		Type.String({
			description:
				"Godot as target only: import THIS existing .glb/.gltf instead of asking the source editor to " +
				"export one. This is the way to reach Godot without the source application running, and it is what " +
				"you use while the source editor has no glTF export request.",
		}),
	),
	outPath: Type.Optional(
		Type.String({
			description:
				"Godot as source only: write the exported glTF here. Defaults to a file in the staging cache, which " +
				"is reported in the result either way -- so an export that cannot be imported on the far side still " +
				"leaves you a usable artifact.",
		}),
	),
	scenePath: Type.Optional(
		Type.String({
			description:
				"Godot as source only: which scene to export, as res://main.tscn or a path relative to the project. " +
				"Defaults to the project's run/main_scene.",
		}),
	),
	nodePaths: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Godot as source only: node paths inside that scene to export, e.g. [\"Body/Head\"]. A bare name is " +
				"accepted when it is unique. Omit to export the whole scene.",
		}),
	),
	godotProject: Type.Optional(
		Type.String({
			description:
				"The Godot project to use when Godot is either side. Defaults to the nearest project.godot above the " +
				"working directory, then $PI_GODOT_PROJECT.",
		}),
	),
};

const INTERCONNECT_TRANSFER_DESCRIPTION =
	"Move meshes and materials between two of Blender, Unity and Godot. Blender and Unity are reached through " +
	"their live pi bridges; Godot is reached by running its engine headlessly over the project, so the Godot half " +
	"of a pair works whether or not an editor is open. Each pair has its own exchange format and its own axis " +
	"correction -- Blender is Z-up/right-handed, Unity Y-up/left-handed, Godot Y-up/right-handed, so Blender<->Unity " +
	"corrects the up axis and the handedness, Blender<->Godot only the up axis, and Unity<->Godot only the " +
	"handedness. The result names what crossed, in counts, and says what did not. A pair that is only implemented on " +
	"one side REFUSES rather than half-transferring, and the refusal names the exported file and the missing " +
	"capability. Call interplatform_status first instead of discovering a cold-start delay mid-transfer.";

const LEGACY_TRANSFER_DESCRIPTION =
	"Deprecated alias of interplatform_transfer for the Blender<->Unity pair, kept so prompts written against " +
	"interplatform_transfer keep working. It accepts `direction` instead of `source`/`target` and nothing else " +
	"changes: Blender -> Unity exports FBX from Blender and imports it as a prefab in the Unity project; Unity -> " +
	"Blender hands over the source model file Unity itself imported (an .fbx under Assets/), falling back to OBJ for " +
	"meshes with no source file. New work should call interplatform_transfer.";

/** Which far side lacks which request, said precisely enough to act on. */
function describeGap(pair: TransferPair, artifactPath: string): string {
	const artifact = `The glTF artifact is at ${artifactPath}.`;
	if (pair.target === "blender") {
		return (
			`${artifact} Nothing imported it: the Blender side of this package (pi-blender-bridge) implements ` +
			`export_fbx, import_fbx and import_obj, and has no glTF import request yet, so there is no bridge call ` +
			`that could put a .glb into the open .blend. Import it in Blender with File > Import > glTF 2.0, or add ` +
			`an import_gltf script and request to pi-blender-bridge.`
		);
	}
	if (pair.target === "unity") {
		return (
			`${artifact} Nothing imported it: the Unity bridge imports FBX and OBJ and has no glTF request, and Unity ` +
			`only reads glTF through a package the project has to install (com.unity.cloud.gltfast or equivalent). ` +
			`Install such a package and import the file, or convert it to FBX first.`
		);
	}
	return `${artifact} The far side has no glTF request.`;
}

/** Which source editor lacks the export a Godot target needs. */
function describeMissingExport(pair: TransferPair): string {
	if (pair.source === "blender") {
		return (
			`Getting ${pair.source} geometry into Godot needs a glTF file, and the Blender side of this package has no ` +
			`glTF export request yet -- pi-blender-bridge ships export_fbx only. Either pass sourcePath with a .glb you ` +
			`exported from Blender's own File > Export > glTF 2.0, or add an export_gltf script and request to ` +
			`pi-blender-bridge.`
		);
	}
	return (
		`Getting ${pair.source} geometry into Godot needs a glTF file, and the Unity side of this package exports FBX ` +
		`and OBJ, not glTF -- Unity only writes glTF through a package the project has to install ` +
		`(com.unity.cloud.gltfast or equivalent). Either pass sourcePath with a .glb you exported from Unity, or ` +
		`convert the FBX to glTF first.`
	);
}

/** A default destination for a Godot export, inside the staging cache. */
function godotStagingPath(label: string): string {
	const stamped = new Date().toISOString().replace(/[:.]/g, "-");
	const safe = label.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/_+/g, "_").slice(0, 60) || "export";
	return join(getStagingDir(), "godot", `${safe}-${stamped}.glb`);
}

function readCwd(ctx: unknown): string {
	const cwd = (ctx as { cwd?: unknown } | undefined)?.cwd;
	return typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd();
}

/** The pair a call asks for, with the legacy `direction` shorthand translated. */
function pairFromTransferParams(params: TransferParams): TransferPair {
	let source = params.source;
	let target = params.target;
	if (typeof params.direction === "string") {
		if (source !== undefined || target !== undefined) {
			throw new Error(
				`Pass either "direction" or "source" + "target", not both -- they can disagree, and then the transfer ` +
					`does something other than what was asked.`,
			);
		}
		// Validated as a whole rather than split and hoped over: "blender-2-unity"
		// would otherwise become source "blender-2", which fails with an "unknown
		// editor" message that hides the actual mistake.
		if (!isTransferDirection(params.direction)) {
			throw new Error(
				`Unknown transfer direction ${JSON.stringify(params.direction)}. Use ${TRANSFER_DIRECTIONS.join(" or ")}, ` +
					`or name the two editors as source and target.`,
			);
		}
		const [from, to] = params.direction.split("-to-");
		source = from;
		target = to;
	}
	if (typeof source !== "string" || typeof target !== "string") {
		throw new Error(
			`A transfer needs "source" and "target" editors. Use source: "blender" | "unity" | "godot" and the same ` +
				`for target, e.g. {source: "blender", target: "godot"}. "direction" still works as ` +
				`"blender-to-unity" | "unity-to-blender".`,
		);
	}
	if (!isEditorId(source)) {
		throw new Error(`Unknown source editor ${JSON.stringify(source)}. Known: ${PAIRS.join(", ")}.`);
	}
	if (!isEditorId(target)) {
		throw new Error(`Unknown target editor ${JSON.stringify(target)}. Known: ${PAIRS.join(", ")}.`);
	}
	const format = params.format;
	if (format !== undefined && !["gltf", "glb", "fbx", "obj"].includes(format)) {
		throw new Error(`Unknown format ${JSON.stringify(format)}. Use gltf, glb, fbx or obj.`);
	}
	return resolvePair(source, target, format as TransferFormat | undefined);
}

/** The Godot project a Godot-sided pair works in, or a message that says how to name one. */
function godotProjectFor(params: TransferParams, cwd: string): string {
	if (params.godotProject) {
		const explicit = resolve(cwd, params.godotProject);
		if (!existsSync(join(explicit, "project.godot"))) {
			throw new Error(`${explicit} has no project.godot, so it is not a Godot project.`);
		}
		return explicit;
	}
	const found = findGodotProject(cwd);
	if (found && existsSync(join(found.projectPath, "project.godot"))) return found.projectPath;
	throw new Error(
		`No Godot project found: ${cwd} is not inside one and $PI_GODOT_PROJECT is unset. Pass "godotProject" with ` +
			`the directory holding project.godot.`,
	);
}

interface TransferOutcome {
	details: Record<string, unknown>;
	text: string;
}

/** Godot as the source: export the scene, then hand the artifact to the far side. */
async function transferFromGodot(
	pair: TransferPair,
	params: TransferParams,
	cwd: string,
	signal?: AbortSignal,
): Promise<TransferOutcome> {
	const projectPath = godotProjectFor(params, cwd);
	const scenePath = params.scenePath ?? readMainScene(projectPath);
	if (!scenePath) {
		throw new Error(
			`${projectPath}/project.godot names no run/main_scene, so there is no scene to export by default. Pass ` +
				`"scenePath", e.g. res://main.tscn.`,
		);
	}
	const outPath = params.outPath ? resolve(cwd, params.outPath) : godotStagingPath(basename(scenePath, extname(scenePath)));
	const exported = await godotExportGltf({
		projectPath,
		scenePath,
		nodePaths: params.nodePaths,
		outPath,
		...(signal ? { signal } : {}),
	});
	const details = {
		pair: pairKey(pair.source, pair.target),
		format: pair.format,
		corrections: pair.corrections,
		axisNote: pair.axisNote,
		godotProject: projectPath,
		scenePath,
		export: exported,
		requirements: pair.requirements,
	};
	// The far half of every Godot-source pair is unimplemented today. Saying so
	// WITH the path to the artifact is the difference between a refusal a user
	// can act on and a refusal that loses work that already succeeded.
	const gap = describeGap(pair, exported.outPath);
	return {
		details: { ...details, notes: [...exported.notes, gap] },
		text: `Exported ${scenePath} to ${exported.outPath} (${exported.meshes} mesh(es), ${exported.bytes} bytes).\n\n${gap}`,
	};
}

/** Godot as the target: import an artifact into the project as a scene. */
async function transferIntoGodot(
	pair: TransferPair,
	params: TransferParams,
	cwd: string,
	_signal?: AbortSignal,
): Promise<TransferOutcome> {
	const projectPath = godotProjectFor(params, cwd);
	if (!params.sourcePath) {
		// Refusing here is the whole point: without a glTF file there is nothing
		// the Godot side could import, and pretending otherwise would end in a
		// half-transfer that reports success.
		throw new Error(
			`${describeMissingExport(pair)}\n\nThe Godot side is ready: it imports a .glb/.gltf into ` +
				`res://${DEFAULT_IMPORT_DIR}/ as a packed scene.`,
		);
	}
	const imported = await godotImportGltf({
		projectPath,
		sourcePath: resolve(cwd, params.sourcePath),
		...(params.name ? { baseName: params.name } : {}),
		...(params.destination ? { importDir: params.destination } : {}),
	});
	const details = {
		pair: pairKey(pair.source, pair.target),
		format: pair.format,
		corrections: pair.corrections,
		axisNote: pair.axisNote,
		godotProject: projectPath,
		import: imported,
		requirements: pair.requirements,
	};
	return {
		details: { ...details, notes: [...pair.requirements, ...imported.notes] },
		text: `Imported ${params.sourcePath} into ${imported.targetResPath} (${imported.meshes} mesh(es)).`,
	};
}

/** The Blender<->Unity pair: the legs that already existed, unchanged. */
async function transferBlenderUnity(
	pair: TransferPair,
	params: TransferParams,
	signal?: AbortSignal,
): Promise<TransferOutcome> {
	const direction: TransferDirection =
		pair.source === "blender" ? "blender-to-unity" : "unity-to-blender";
	if (params.format !== undefined && params.format !== "fbx" && params.format !== "obj") {
		throw new Error(
			`The Blender<->Unity pair crosses as FBX or OBJ, not ${params.format}. Both are already exchange formats ` +
				`that need no converter on either side; pick one of those.`,
		);
	}
	const preconditions = await checkTransferPreconditions(direction);
	// Hard failures only: a missing CLI binary is a note, because both legs run
	// inside an already-open application.
	const hardProblems = preconditions.problems.filter((problem) => !problem.startsWith("Note:"));
	if (hardProblems.length > 0) {
		throw new Error(
			`The transfer cannot start yet:\n- ${hardProblems.join("\n- ")}\nRun interplatform_status for the full picture.`,
		);
	}
	if (signal?.aborted) {
		throw new Error("The transfer was aborted before it started.");
	}
	const result =
		direction === "blender-to-unity"
			? await transferBlenderToUnity({
					objectNames: params.objectNames,
					destination: params.destination,
					name: params.name,
					saveAfter: params.saveAfter,
				})
			: await transferUnityToBlender({
					gameObjectNames: params.objectNames,
					collectionName: params.collectionName,
					flipUpAxis: params.flipUpAxis,
					saveAfter: params.saveAfter,
					preferSourceModels: params.preferSourceModels,
				});
	const scope = describeTransferScope({
		direction,
		objectNames: params.objectNames,
		destination: params.destination,
	});
	return {
		details: { ...result, scope, pair: pairKey(pair.source, pair.target) },
		text: `Transferred: ${scope}\n\n${formatJsonResult(result)}`,
	};
}

async function executeTransfer(
	params: unknown,
	signal: AbortSignal | undefined,
	ctx: unknown,
): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown> }> {
	managerMode.markUsed();
	const options = (params ?? {}) as TransferParams;
	// A misspelled key is dropped silently, and the transfer then falls back to
	// "everything" -- the most destructive default here. Cost of the check: three
	// lines. Cost of skipping it: a call meant for one object moves every object.
	const unknownKeys = Object.keys(options).filter((key) => !(TRANSFER_KEYS as readonly string[]).includes(key));
	if (unknownKeys.length > 0) {
		throw new Error(
			`Unknown parameter(s): ${unknownKeys.map((key) => `"${key}"`).join(", ")}. Valid parameters are: ` +
				`${TRANSFER_KEYS.join(", ")}. Objects are named with "objectNames" (or "nodePaths" for a Godot ` +
				`scene), not "gameObjectNames". A misspelled key is rejected rather than ignored, because ignoring it ` +
				`falls back to transferring the whole scene.`,
		);
	}
	const pair = pairFromTransferParams(options);
	const cwd = readCwd(ctx);
	let outcome: TransferOutcome;
	if (pair.source === "godot") {
		outcome = await transferFromGodot(pair, options, cwd, signal);
	} else if (pair.target === "godot") {
		outcome = await transferIntoGodot(pair, options, cwd, signal);
	} else {
		outcome = await transferBlenderUnity(pair, options, signal);
	}
	return { content: [{ type: "text", text: outcome.text }], details: outcome.details };
}

const TRANSFER_TOOL_LABEL = "Inter-editor transfer";

export default function unityBlender(pi: ExtensionAPI) {
	// The binder is opt-in, like pi-unity-vrchat. Injecting transfer guidance on
	// every turn of every session is noise in a conversation that may never
	// mention an editor, and it competes for attention with whatever the user is
	// actually doing. Mirrors pi-unity-vrchat's engaged flag.
	managerMode.install(pi);
	lazyTools.install(pi);

	pi.registerTool({
		defaultActive: false,
		name: "interplatform_transfer",
		label: TRANSFER_TOOL_LABEL,
		description: INTERCONNECT_TRANSFER_DESCRIPTION,
		parameters: Type.Object({
			source: Type.Union([Type.Literal("blender"), Type.Literal("unity"), Type.Literal("godot")], {
				description: "The editor the geometry comes FROM.",
			}),
			target: Type.Union([Type.Literal("blender"), Type.Literal("unity"), Type.Literal("godot")], {
				description: "The editor the geometry goes TO. Must differ from source.",
			}),
			format: Type.Optional(
				Type.Union(
					[Type.Literal("gltf"), Type.Literal("glb"), Type.Literal("fbx"), Type.Literal("obj")],
					{
						description:
							"Exchange format, when the pair has more than one. Omit for the pair's default: FBX for " +
							"Blender<->Unity, GLB for Blender<->Godot, glTF for the Unity<->Godot pairs.",
					},
				),
			),
			...OPTIONAL_PARAMETERS,
		}),
		// pi calls execute(toolCallId, params, signal, onUpdate, ctx). Taking
		// (args, signal) silently binds the toolCallId STRING as args, so every
		// field reads as undefined -- which surfaced as "Unknown transfer
		// direction undefined" for a call that plainly passed one.
		async execute(
			_toolCallId: string,
			params: unknown,
			signal?: AbortSignal,
			_onUpdate?: unknown,
			ctx?: unknown,
		) {
			return executeTransfer(params, signal, ctx);
		},
	});

	// The pre-hub name, kept as a working alias: prompts and skills in
	// pi-blender and pi-unity name unity_blender_transfer, and a rename that
	// breaks them mid-task is worse than two registrations. It differs only in
	// accepting `direction`, which pairFromTransferParams translates.
	pi.registerTool({
		defaultActive: false,
		name: "unity_blender_transfer",
		label: "Unity / Blender transfer (deprecated alias)",
		description: LEGACY_TRANSFER_DESCRIPTION,
		parameters: Type.Object({
			direction: Type.Union([Type.Literal("blender-to-unity"), Type.Literal("unity-to-blender")], {
				description:
					"Which way the geometry moves. 'blender-to-unity' exports from the open .blend into the open Unity " +
					"project; 'unity-to-blender' exports from the active Unity scene into the open .blend.",
			}),
			...OPTIONAL_PARAMETERS,
		}),
		async execute(
			_toolCallId: string,
			params: unknown,
			signal?: AbortSignal,
			_onUpdate?: unknown,
			ctx?: unknown,
		) {
			return executeTransfer(params, signal, ctx);
		},
	});

	async function executeStatus(params: unknown) {
		// Same signature bug as the transfer tool: the second parameter is the
		// params object, not the toolCallId. This one read as "works" only
		// because it ignores most of its input -- it silently never saw a
		// `direction`, so `preconditions` was always null.
		managerMode.markUsed();
		const direction = (params as { direction?: TransferDirection } | undefined)?.direction;
			// Always compute the liveness and detection facts. Only the
			// per-direction precondition checklist is optional -- defaulting
			// liveness to `false` when `direction` is omitted would report both
			// bridges dead while they are happily running.
			const preconditions = direction
				? await checkTransferPreconditions(direction)
				: null;
			const blenderBridgeAlive = isBridgeAlive(getBlenderBridgeDir());
			const unityBridgeAlive = isBridgeAlive(getUnityBridgeDir());
			const [blender, unity] = await Promise.all([detectBlender(), detectUnity()]);
			const blenderLock = readBridgeLock(getBlenderBridgeDir());
			const unityLock = readBridgeLock(getUnityBridgeDir());

			// Godot is not a bridge: its leg is a headless engine run over the
			// project, so what matters is whether an engine can be reached and
			// which project it would run. Reported separately from the bridges,
			// because a Godot-sided pair is ready with no editor open at all.
			const [godotDetection, godotEngine] = await Promise.all([detectGodot(), resolveGodotArgv()]);
			const godotProject = findGodotProject(process.cwd());
			const godot = {
				detected: godotDetection,
				engineArgv: godotEngine?.argv ?? null,
				projectPath: godotProject?.projectPath ?? null,
				projectFoundVia: godotProject?.how ?? null,
				mainScene: godotProject ? readMainScene(godotProject.projectPath) : null,
				ready: godotEngine !== null && godotProject !== null,
			};

			// The live session state, which is the part that was missing: bridges
			// being up says nothing about what is open inside them. Each side is
			// read independently, so a user with only Blender open still gets
			// their Blender state and Unity's absence does not blank it.
			const { blender: blenderSession, unity: unitySession } = await readBothSessions({
				blender: blenderBridgeAlive,
				unity: unityBridgeAlive,
			});

			const deadBridges = [
				...(blenderBridgeAlive ? [] : ["Blender"]),
				...(unityBridgeAlive ? [] : ["Unity"]),
			];
			const unreadableLocks = [
				...(blenderLock?.unreadable ? ["Blender"] : []),
				...(unityLock?.unreadable ? ["Unity"] : []),
			];
			// Liveness drives this sentence, not the per-direction checklist.
			// `preconditions` is null unless a direction was given, so keying off
			// its problems made the no-argument call report "both reachable" even
			// with a bridge down.
			const recommendation = describeStatus(
				blenderLock !== null || unityLock !== null,
				deadBridges,
				preconditions,
				unreadableLocks,
			);

			const result = {
				blenderBridgeAlive,
				unityBridgeAlive,
				blender,
				unity,
				blenderBridgeDir: getBlenderBridgeDir(),
				unityBridgeDir: getUnityBridgeDir(),
				stagingDir: getStagingDir(),
				// Who owns that Blender, and whether this process is the owner.
				// A second window is invisible in a path, and the question a
				// user actually has when they see one is "is it mine?" — the
				// instance id answers it by comparison. See the comment on
				// describeBlenderInstanceOwnership in config.ts.
				blenderInstance: describeBlenderInstanceOwnership(),
				blenderLock,
				unityLock,
				// What each side has open, or why it could not be read. Blender's
				// isDirty is called out in the guidance because only SAVED work
				// crosses: a dirty .blend would export stale geometry, and the
				// transfer result says so in `notes` rather than failing.
				blenderSession,
				unitySession,
				busy: blenderLock !== null || unityLock !== null,
				godot,
				// Which pairs this build can carry, with the axis correction each one
				// makes. A pair listed here may still have an unimplemented far half;
				// that shows up in the transfer's own result, not in this table.
				pairs: describeMatrix().split("\n"),
				preconditions,
				recommendation,
			};

		return {
			// "text" as const: the tool result type is a discriminated union, and a
			// widened `string` here is the difference between a text result and a
			// type error on every registration that shares this handler.
			content: [{ type: "text" as const, text: formatJsonResult(result) }],
			details: result,
		};
	}

	const STATUS_DESCRIPTION =
		"Report whether the Blender, Unity and Godot sides are reachable, what each live application currently has " +
		"open (the saved .blend and its selection, the Unity project, active scene and selection, the Godot project " +
		"Godot would run), where each editor binary was found (env override, flatpak, app bundle, Hub directory, or " +
		"PATH -- none of them is necessarily on PATH), which bridge is locked and for how long, which Blender " +
		"instance this session shares, which editor pairs this build can actually carry end to end, and every " +
		"precondition not yet met for a transfer. A Godot-sided pair needs no open editor, so its readiness is " +
		"reported separately from the two bridges. Call this before a transfer instead of discovering a missing " +
		"Editor after a long cold start.";

	const STATUS_PARAMETERS = Type.Object({
		direction: Type.Optional(
			Type.Union([Type.Literal("blender-to-unity"), Type.Literal("unity-to-blender")], {
				description:
					"Optional: check preconditions for this specific direction. Omit to report the general state.",
			}),
		),
	});

	for (const name of [...INTERPLATFORM_TOOL_NAMES, ...LEGACY_TOOL_NAMES]) {
		if (!name.endsWith("_status")) continue;
		pi.registerTool({
			defaultActive: false,
			name,
			label: name === "interplatform_status" ? "Inter-editor status" : "Unity / Blender bridge status (deprecated alias)",
			description: STATUS_DESCRIPTION,
			parameters: STATUS_PARAMETERS,
			// Five parameters, like every other tool here: pi passes
			// (toolCallId, params, signal, onUpdate, ctx), and a two-parameter
			// execute binds the toolCallId STRING as params.
			async execute(
				_toolCallId: string,
				params: unknown,
				_signal?: AbortSignal,
				_onUpdate?: unknown,
				_ctx?: unknown,
			) {
				return executeStatus(params);
			},
		});
	}

	// Two-argument form: registerCommand(name, options). The object form does
	// not exist -- pi keys the command by the first parameter, so passing a
	// spec object registers it under `undefined` and the slash command is
	// unreachable. See RegisteredCommand in pi's dist/core/extensions/types.d.ts.
	// There is also no `getArgument` option; `description` and
	// `getArgumentCompletions` are the documented affordances.
	//
	// The registration, the argument handling and the deliverAs choice are the
	// shared core's, because all three manager extensions send the user's text
	// the same way and getting `steer` wrong is invisible until a task is
	// silently dropped mid-build. What stays here is the binder's own text: the
	// opening task, and the autocomplete examples.
	core.registerEngageCommand(pi, {
		name: "interplatform",
		description: "Transfer meshes and materials between a live Blender session and a live Unity Editor.",
		// No usage notice: a bare /interplatform is meaningful here, not a
		// mistake. It opens by asking for status, because a transfer cannot
		// start before anyone knows which application is actually reachable.
		onEngage: () => {
			managerMode.markEngaged();
			lazyTools.activate(pi);
		},
		engagedMessage: "Transfer engaged — this session is the manager of both applications.",
		getArgumentCompletions: (argumentPrefix: string) =>
			argumentPrefix.length > 0
				? null
				: [
						{
							value: "move the selected meshes from Blender into Assets/Art",
							label: "Blender -> Unity",
							description: "Blender -> Unity, current selection",
						},
						{
							value: "export the selected GameObjects from Unity into the open .blend",
							label: "Unity -> Blender",
							description: "Unity -> Blender, current selection",
						},
					],
		fallbackTask:
			"/interplatform I want to move geometry between Blender and Unity. Start by calling " +
			"interplatform_status so we know which applications are actually reachable, then tell me " +
			"what you can do and what you need from me before transferring anything.",
	});

	// Publish the bundled skills. Without this hook the skills dir is invisible
	// to pi, so the skill would exist on disk and never load -- the same
	// unreachable-feature failure as the unregistered unity_capture_view tool.
	pi.on("resources_discover", () => ({ skillPaths: [getBundledSkillsDir()] }));

	// /interplatform-exit lifts the manager gate without ending the session or
	// touching the tools. Without it a session that interleaves a transfer with
	// writing a file of its own stays restricted until /new.
	core.registerExitCommand(pi, {
		name: "interplatform-exit",
		description: "Leave transfer manager mode — lift the write/edit/image gate (keeps the session and the tools)",
		onExit: () => managerMode.clearGate(),
		notEngagedMessage: "Not in transfer manager mode — nothing to exit.",
		exitedMessage:
			"Left transfer manager mode. The interplatform_* tools, /interplatform and the skills are still available; run /interplatform to re-enter.",
	});

	// A new session is a fresh start: the binder goes back to silent until the
	// user runs /interplatform or an interplatform_* tool again, and so does the
	// gate — a session that ends must not leave the next one restricted. A
	// /reload is not a new session and keeps both; see createManagerMode's
	// reset().
	pi.on("session_start", (event) => {
		managerMode.reset(event?.reason);
		// Same reset semantics as the gate: a reload keeps an activated
		// family, a fresh session starts inert.
		lazyTools.reset(event?.reason);
	});

	// Manager-role enforcement: the parent session plans, delegates, and reads
	// reports. Blender code belongs to a `blender-worker` subagent, Unity C# to
	// a `unity-worker`, and judging how a render looks to a critic that has
	// vision. The gate itself is installed above, by the shared core; this
	// extension supplies the three refusals, because they name agents only this
	// manager can spawn.

	// Injection goes through the shared core, the same as the other two
	// managers, but with two differences that are real rather than incidental
	// and are therefore named as options:
	//
	//  - `staticContent`, because there is nothing to prefetch. This manager's
	//    live state arrives from ONE `interplatform_status` call that reports
	//    both sides, and the guidance tells the manager to make exactly that
	//    call. Fetching a second time would spend a bridge round trip restating
	//    what a tool call is about to return anyway.
	//  - `sectionReachesChildren: false`, because unlike the other two this
	//    prompt is the connector's own instructions, not one side's procedure,
	//    and the workers here are spawned with agent definitions that already
	//    state which side they are on.
	pi.on(
		"before_agent_start",
		core.createContextInjection({
			section: "interplatform_manager",
			customType: "interplatform_context",
			shouldInject: () => managerMode.isEngaged(),
			getPrompt: getManagerPrompt,
			staticContent: unityBlenderGuidance,
			sectionReachesChildren: false,
		}),
	);
}
