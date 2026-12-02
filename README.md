# pi-interplatform

The interconnect: moves meshes and materials between **Blender**, **Unity** and
**Godot** — Blender and Unity through their live pi bridges, Godot by running its
engine headlessly over the project.

## Tools

Four tools, two names each: the hub names and the pre-hub aliases (kept so
prompts written against them keep working). Detail, transfer mechanics and the
failure modes live in [docs/DESIGN.md](docs/DESIGN.md).

| Tool | What it does |
|---|---|
| `interplatform_status` | who is reachable (both bridges plus the Godot engine and project), what each side has open, which pairs this build can carry, what is missing |
| `interplatform_transfer` | move geometry/materials between any two of Blender, Unity and Godot — one pair per call |
| `interplatform_status` | deprecated alias of `interplatform_status` |
| `interplatform_transfer` | deprecated alias of `interplatform_transfer`, restricted to the Blender<->Unity pair |

The `/interplatform` command engages the cross-application manager
(`interplatform-manager`), which routes to per-side skills and to
`interplatform_transfer`. It is a sibling top-level manager, not a parent of
the per-side managers: it holds all three extensions on its `extensions:`
line, owns both build loops as well as what crosses between them, and is the
manager to reach when a task touches both applications or moves geometry
between them. The prompt deliberately contains no build procedure — it routes
to the per-side skills (`unity-live-state`, `blender-modules`, `unity-csharp`,
…) and to the `interplatform-transfer` skill, which carry the loops and the
failure modes. What stays in the prompt is what no single skill can own: the
two-applications-at-once rules — one `interplatform_status` first, one
mutating operation at a time across BOTH bridges, a transfer is a step inside
a build rather than a separate task, and the manager never authors or eyeballs
anything.

The `interplatform-transfer` skill ships in `skills/` and is published through
a `resources_discover` hook added to `index.ts`. Without that hook the
directory is invisible to pi: the skill would exist on disk and never load.

## Pairs

The binder is becoming the hub for **inter-editor geometry**: Blender, Unity and
Godot, in every direction. What is pair-specific is data, not code —
[`binder/pairs.ts`](binder/pairs.ts) holds each editor's up axis and handedness
and derives the corrections from them, so three pairs need three different
answers instead of one answer repeated three times:

```text
Blender  +Z, right-handed
Unity    +Y, left-handed
Godot    +Y, right-handed

blender -> unity    up axis + handedness
blender -> godot    up axis only         (both right-handed)
unity   -> godot    handedness only      (both Y-up)
```

A hub that flipped one axis for every target would be wrong for two of the
three, and "wrong" here is a model that arrives inside-out or rotated 90°
while the transfer reports success. The matrix is also where a pair's format
default and its target-side requirements live: Godot is reached by glTF in both
directions, and the Unity<->Godot pairs name the glTF package Unity needs, which
is not installed by default.

What each pair can actually do today, stated per half rather than per pair,
because the halves are independent:

| Pair | Godot half | Far half |
|---|---|---|
| godot -> blender | export to `.glb` (verified against a real engine) | **missing**: pi-blender-bridge has no glTF import request |
| blender -> godot | import `.glb`/`.gltf` to `res://pi_import/<name>.tscn` (verified) | **missing**: pi-blender-bridge exports FBX only |
| godot -> unity | export to `.glb` (verified) | **missing**: the Unity bridge has no glTF request; Unity needs a glTF package |
| unity -> godot | import (verified) | **missing**: the Unity bridge exports FBX/OBJ |
| blender <-> unity | — | complete (FBX / source-model / OBJ) |

A Godot-source transfer still exports and still reports the artifact path, then
says what did not import it. A transfer INTO Godot takes `sourcePath`, so a
`.glb` you exported yourself reaches Godot without the source application
running at all. Both are deliberate: a half transfer that reports success is
worse than a refusal that hands you the file it produced.

This was `pi-unity-blender` until the Godot leg landed. The package name, the
repo name and manager-core's install name (`interplatform`) moved together,
because a consumer that resolves a stale install name silently loads nothing.
The old tool names survive as aliases -- `unity_blender_transfer` and
`unity_blender_status` still work, accepting `direction` where the hub accepts
`source`/`target` -- so prompts written against them keep working.

## Install

```bash
pi install npm:@luxuride-pi/interplatform
```

It also needs the GPL bridge package, which carries the Blender-side Python for
both this extension and `@luxuride-pi/blender` (see [License](#license)):

```bash
git clone --depth 1 https://github.com/luxuride-pi-extensions/pi-blender-bridge \
  ~/.pi/agent/extensions/pi-blender-bridge
```

Neither extension can find it from npm — npm 12 disables git and remote specs by
default — so it is a clone (or `PI_BLENDER_BRIDGE_ASSETS_DIR` pointing at one),
and the tools fail with the clone command in the message rather than a stack
trace.

The `interplatform-manager` agent must also exist in `$PI_AGENT_DIR/agents`,
and it needs both side extensions installed for its `extensions:` line. The
binder ships its agent templates, so install them once from the installed
copy — from the binder's repo, not another extension's installer, which would
race over the same destination file:

```bash
node scripts/install-agents.mjs            # dry run: print resolved paths
node scripts/install-agents.mjs --write    # install into $PI_AGENT_DIR/agents
```

### Subagent activation

Manager sessions delegate through pi's `subagent` tool. A session on a model that
can add tools mid-conversation starts with only `subagents_enable` active, and
the manager calls it once before the first spawn; every other session has
`subagent` from the start and never touches the loader. To keep `subagent`
always active, set `"toolActivation": "eager"` in
`~/.pi/agent/extensions/subagent/config.json`, or start pi with
`--exclude-tools subagents_enable`.

Transfer mechanics, staging, editor detection and per-tool behaviour:
[docs/DESIGN.md](docs/DESIGN.md).

## Releases

Every release is both a **git tag** and an npm package. The package publishes
as `@luxuride-pi/interplatform` from the release workflow via npm trusted
publishing (OIDC from GitHub Actions — no publish token exists anywhere).

pi can also install this extension from a **git ref**: pi clones, checks out
the ref, runs `npm install --legacy-peer-deps`, and loads the extension's
TypeScript straight from source — so a tag *is* the artifact; there is no
build step and nothing to compile.

### Install a release

```bash
pi install npm:@luxuride-pi/interplatform@^<version>
# or, pinned to a git tag:
pi install git:github.com/luxuride-pi-extensions/pi-interplatform@v<version>
```

### Cut a release

1. Bump `version` in `package.json` and commit that on its own.
2. Tag the commit that contains the bump — the tag and the version must agree:
   ```bash
   git tag v<version> && git push origin master --tags
   ```
3. `.github/workflows/release.yml` packs the tarball, checks it, and publishes
   the release with generated notes.

The workflow refuses to guess: it fails when the tag is not on the commit being
released, and again when the tag does not match `package.json`'s `version`.
Bump the version *before* tagging; the tag is not the place to bump.

## License

MIT — this package: the tool surface, the binder logic, the skills and the agent
prompts.

The three transfer templates do **not** ship here. `export_fbx.py`,
`import_obj.py` and `import_fbx.py` import `bpy`, which makes them
GPL-3.0-or-later, so they live in
[@luxuride-pi/blender-bridge](https://github.com/luxuride-pi-extensions/pi-blender-bridge)
under `blender/binder/` and this package stages copies of them at transfer time.
That is why the tarball contains no Python at all: a package cannot be MIT and
carry GPL code at the same time. Resolution order and the
`PI_BLENDER_BRIDGE_ASSETS_DIR` override are identical to `@luxuride-pi/blender`'s,
so one bridge installation serves both extensions.
