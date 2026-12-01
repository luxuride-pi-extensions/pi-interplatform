/**
 * The GDScript the Godot legs of a transfer are built from.
 *
 * These live here rather than in a sibling package because, unlike the Blender
 * binder scripts, they need nothing but Godot itself: `GLTFDocument` is part of
 * the engine, so an export is a staged script and a headless run, not a
 * separate runtime. Keeping them in this package is what makes the Godot side
 * installable with `pi install`.
 *
 * Both scripts obey one contract, because the caller parses it:
 *   - they `extends SceneTree` and do all their work in `_initialize()`, so a
 *     headless `--script` run needs no scene and exits on its own;
 *   - they take their arguments after `--` and read them with
 *     `OS.get_cmdline_user_args()`, so the engine's own flags cannot be
 *     confused with ours;
 *   - they print exactly one line starting with the result marker, holding a
 *     JSON object, and exit non-zero on failure.
 *
 * The marker matters: Godot prints import chatter, warnings and resource
 * messages to stdout, so "did it work" cannot be read from the exit code alone
 * and must not be guessed from the presence of an output file.
 */

/** Prefixing a line makes the one machine-readable line findable in the noise. */
export const GODOT_RESULT_MARKER = "__PI_INTERCONNECT_RESULT__";

/** The bit both scripts share: argument reading, one JSON line, honest exit. */
const PREAMBLE = `extends SceneTree

const RESULT_MARKER := "${GODOT_RESULT_MARKER}"

## One machine-readable line, then exit. The exit code is set from ok so a shell
## caller that only looks at the code still sees a failure.
func _report(ok: bool, payload: Dictionary) -> void:
	var body := {"ok": ok}
	for key in payload:
		body[key] = payload[key]
	print("%s %s" % [RESULT_MARKER, JSON.stringify(body)])
	quit(0 if ok else 1)

func _fail(message: String) -> void:
	_report(false, {"error": message})

## --name value, from the arguments after the engine's own. Missing means
## fallback, which is why every caller-side default is expressed here.
func _option(args: PackedStringArray, name: String, fallback: String) -> String:
	var flag := "--%s" % name
	for index in range(args.size()):
		if args[index] == flag and index + 1 < args.size():
			return args[index + 1]
	return fallback
`;

/**
 * Export a scene, or a selection of nodes inside it, to glTF/GLB.
 *
 * Nodes are addressed relative to the instantiated scene root; a bare name is
 * accepted too, because a caller reading a tree from the Godot editor has
 * paths like "Body/Head" but a caller naming one object often has only "Head".
 * The selected subtrees are re-parented under a holder so `append_from_scene`
 * exports exactly them -- and the holder keeps their world transforms, which
 * a naive "export each node separately" would flatten.
 */
export const GODOT_EXPORT_GLTF_SCRIPT = `${PREAMBLE}
func _initialize() -> void:
	var args := OS.get_cmdline_user_args()
	var source := _option(args, "source", "")
	var out_path := _option(args, "out", "")
	var node_list := _option(args, "nodes", "")
	if source.is_empty() or out_path.is_empty():
		_fail("--source and --out are required")
		return
	if not ResourceLoader.exists(source):
		_fail("no scene at %s" % source)
		return

	var packed: PackedScene = load(source)
	if packed == null:
		_fail("could not load %s as a scene" % source)
		return
	var instance: Node = packed.instantiate()
	if instance == null:
		_fail("%s did not instantiate" % source)
		return

	var subject: Node = instance
	var requested := 0
	if not node_list.is_empty():
		var holder := Node3D.new()
		holder.name = "PiTransfer"
		for raw in node_list.split(",", false):
			var wanted := raw.strip_edges()
			if wanted.is_empty():
				continue
			requested += 1
			var found: Node = instance.get_node_or_null(NodePath(wanted))
			if found == null:
				found = instance.find_child(wanted.get_slice("/", -1), true, false)
			if found == null:
				_fail("no node '%s' under the scene root; pass paths relative to the root, or a bare name" % wanted)
				return
			var copy: Node = found.duplicate(0)
			if copy == null:
				_fail("could not copy '%s'" % wanted)
				return
			holder.add_child(copy)
			copy.owner = holder
			copy.transform = found.get_global_transform() if found is Node3D else copy.transform
		subject = holder

	var doc := GLTFDocument.new()
	var state := GLTFState.new()
	var append_error := doc.append_from_scene(subject, state)
	if append_error != OK:
		_fail("append_from_scene failed (error %d)" % append_error)
		return
	var write_error := doc.write_to_filesystem(state, out_path)
	if write_error != OK:
		_fail("write_to_filesystem failed (error %d) for %s" % [write_error, out_path])
		return

	var meshes := 0
	var nodes := 0
	var stack: Array[Node] = [subject]
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		nodes += 1
		if node is MeshInstance3D and (node as MeshInstance3D).mesh != null:
			meshes += 1
		for child in node.get_children():
			stack.append(child)

	_report(true, {
		"out": out_path,
		"root": subject.name,
		"nodes": nodes,
		"meshes": meshes,
		"requested": requested,
		"bytes": _file_size(out_path),
	})

func _file_size(path: String) -> int:
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return 0
	var size := file.get_length()
	file.close()
	return size
`;

/**
 * Import a glTF/GLB file into a project as a packed scene.
 *
 * The result is a `.tscn` inside the project, not a live-editor mutation: that
 * is the difference between this leg and the Blender/Unity legs, and it is
 * deliberate. A Godot project is a directory of imported assets, so the honest
 * equivalent of "import this file" is a real asset file the user can open,
 * version and re-import -- not a node grafted into whatever scene happens to be
 * open.
 */
export const GODOT_IMPORT_GLTF_SCRIPT = `${PREAMBLE}
func _initialize() -> void:
	var args := OS.get_cmdline_user_args()
	var source := _option(args, "source", "")
	var target := _option(args, "target", "")
	var name_override := _option(args, "name", "")
	if source.is_empty() or target.is_empty():
		_fail("--source and --target are required")
		return
	if not FileAccess.file_exists(source):
		_fail("no file at %s" % source)
		return

	var doc := GLTFDocument.new()
	var state := GLTFState.new()
	var read_error := doc.append_from_file(source, state)
	if read_error != OK:
		_fail("append_from_file failed (error %d) for %s" % [read_error, source])
		return
	var scene_root: Node = doc.generate_scene(state)
	if scene_root == null:
		_fail("generate_scene returned nothing for %s" % source)
		return
	if not name_override.is_empty():
		scene_root.name = name_override

	var meshes := 0
	var materials := 0
	var stack: Array[Node] = [scene_root]
	while not stack.is_empty():
		var node: Node = stack.pop_back()
		if node is MeshInstance3D:
			var mesh_instance := node as MeshInstance3D
			if mesh_instance.mesh != null:
				meshes += 1
				if mesh_instance.mesh.get_surface_count() > 0:
					var material := mesh_instance.mesh.surface_get_material(0)
					if material != null:
						materials += 1
		for child in node.get_children():
			stack.append(child)

	var packed := PackedScene.new()
	var pack_error := packed.pack(scene_root)
	if pack_error != OK:
		_fail("pack failed (error %d) for %s" % [pack_error, source])
		return
	var save_error := ResourceSaver.save(packed, target)
	if save_error != OK:
		_fail("ResourceSaver.save failed (error %d) for %s" % [save_error, target])
		return

	_report(true, {
		"target": target,
		"root": scene_root.name,
		"meshes": meshes,
		"materials": materials,
	})
	scene_root.free()
`;
