# Repository Guidelines

## Project Overview

Riglf is a planned local browser SVG rigging/animation editor with JSON/player and self-contained animated SVG exports. Steps 01–07 implement math/deformation proofs, safe import, artwork/history, skeleton authoring, and rigid attachments with rest rebinding. Weighted deformation, timeline, save/load, and production exports are not implemented.

Read `docs.md` for authoritative requirements and `roadmap.md` for scope and exit checks. Implement only the explicitly requested step, verify it, report limitations, and stop. Preserve the shared-contour feasibility contract when adding the importer/editor.

## Architecture & Data Flow

Current flow: `affine.ts` → `skeleton.ts` rest hierarchy/inverse binds and pose evaluation → `skinning.ts` palette → `geometry/contours.ts` evaluated contours → WebGL tessellation or SVG serialization. `proof/scene.ts` supplies explicit fixture data, not a parser or automatic binder.

Import flow: inert browser XML parsing → allowlist/security diagnostics → inherited paint and primitive/path normalization → `src/scene/types.ts` hierarchy. `importSvg` preserves raw `originalSource` separately. Unsupported/unsafe/invalid content returns a blocked result with `scene: null`; never mount original SVG or publish a partial scene.

Editor flow: file input → existing `importSvg` → `ArtworkDocument` immutable scene/selection/history → safe native SVG stage and ordered hierarchy → synchronized editable inspector. `main.ts` coordinates controls and tree expansion/focus; `stage.ts` owns camera/hit/gesture feedback; `panels.ts` owns layout. Blocked imports retain the previous document/view. Never mount raw SVG or put camera/panel state in artwork.

- Matrices follow SVG `[a,b,c,d,e,f]`; column vectors, parent × local, radians, y-down.
- Bones are parent-first, with an earlier parent index or `null`, and extend along local +x. Poses are absolute local matrices, not deltas; omitted pose evaluates rest. Rest skeleton data is frozen.
- Bone `restWorld`/pose matrices are in skeleton space. Skinning applies `skeletonToWorld * poseWorld * inverseBind * artworkToSkeleton` before weighting. Rest evaluation must reproduce transformed undeformed artwork.
- Palette computation is per artwork/pose, outside vertex loops. Numeric skinning requires 1–4 normalized influences; weight authoring/fallback is deferred to step 08.
- Rest contour sample order/count is fixed per quality. Runtime triangulation can change per pose; exported `M/L/Z` topology cannot. The prototype uses an expanded straight-stroke outline, simple outer rings/disjoint holes, opaque solid fills, and explicit affine transforms; gradients/clipping are unsupported.
- `assertSimpleShape` rejects folds/touching rings/escaped holes. Its quadratic validation is for small feasibility fixtures, not a production geometry engine.
- Imported scene paths preserve curves/arcs as absolute `M/L/C/Q/A/Z`, winding, and subpaths. Do not equate imported geometry with the narrower sampled-contour deformation proof.
- Imported node transforms stay local; the root includes authored root transform × viewBox mapping. Paint is effective/inherited, but compositing opacity remains local to preserve overlaps. Group `visible` reflects display hiding; path flags additionally resolve inherited visibility. Hidden ancestors still matter.
- IDs are generated deterministically in preorder; original IDs are separate and may duplicate. Persist normalized IDs rather than regenerating them on edits/save.
- Static clip definitions are normalized into `SvgScene.clipPaths`; `SceneNode.clipPath` is a validated definition ID or null. Only local clip references resolve; external/data/cross-document URLs and chained/nested clipping remain blocked. Render with instance-unique DOM IDs, never source IDs. Static clipping in import/editor is not deformation/export support.
- Inkscape label/groupmode metadata is allowlisted by namespace URI, not prefix. Labels become plain-text names; unrelated namespace attributes stay unsupported.
- `ArtworkDocument` is the authoritative edit/selection owner. Commands path-copy changed scene branches; geometry/paint/clip data stays shared. Gesture previews use the begin snapshot and cumulative artboard affine delta, conjugated through parent world transforms. Parent+child selection edits only selected roots.
- History restores scene and selection, is capped at 100 entries, and records once per drag/field/nudge gesture. Cancel/no-op/selection/camera actions preserve redo. New edits clear redo; generated IDs are never reused on undo branches.
- Effective hidden/locked ancestors protect edits; locked descendants protect group transforms/structural commands. Explicit visibility/lock management permits recovery. Group siblings only; reject cross-parent grouping or ungrouping clipped/translucent groups instead of silently changing compositing.
- `RigState` stores stable-ID rest bones separately from absolute local pose matrices. Rig coordinates equal artboard coordinates; imported scene transforms do not move the unbound rig. `authoring.ts` compiles parent-ID order to the existing skeleton/FK engine and caches immutable rest compilations.
- Setup edits rest while retaining local pose deltas; Pose edits pose only. Mode switches and skeleton visibility are view state, not commands. Artwork mutations/rig structure edits require Setup; Pose permits bone posing and artwork inspection.
- New child rest/pose locals start at the parent's tip. Length changes move directly connected child origins; reparent preserves both rest/posed world matrices. Delete removes a subtree. Missing/self/descendant parents and invalid lengths/transforms reject atomically.
- Artwork, rig, and binding maps share history snapshots including both selection types. One active artwork/bone gesture at a time; cancelling restores all domains. Bone and artwork selection are exclusive. Authored paths/paints stay unchanged when posing; evaluated DOM transforms move rigidly attached pieces.
- `RigidBinding` captures inverse bone bind world and evaluated artwork bind world. `evaluateRigid` computes desired world = bone world × inverseBind × bindWorld, then converts through the evaluated parent's inverse. Independently attached descendants must not double-inherit parent bone motion.
- Rest edits rebind affected attachments in the same command/preview from the begin snapshot, preserving visible Setup worlds. Bone deletion detaches driven art in place; undo restores both. Artwork transforms, duplication, grouping/ungrouping, and deletion must maintain attachment offsets/references.

Planned boundaries remain separate: sanitizing importer, normalized scene, rig, shared geometry/timeline evaluator, rendering/hit testing, editor tools/history, project serialization, runtime compilation, SVG baking, and standalone player. The editor, player, and baker must reuse evaluated geometry rather than duplicate animation math. Keep rest data, authored keys, evaluated poses, and editor state separate. Runtime assets exclude editor state; exports never mutate projects. Engine/player remain framework-independent.

## Key Directories

- `src/math/`: affine coordinate math.
- `src/rig/`: skeleton evaluation and skinning.
- `src/import/`: inert XML boundary, diagnostics, paint/style parsing, path/primitive and transform normalization.
- `src/scene/`: normalized editable scene and import result types.
- `tests/`: focused numerical behavior tests.
- `src/geometry/`: fixed contour mapping, geometry checks, frame/animated SVG serialization.
- `src/render/`: WebGL1 contour triangulation and drawing.
- `src/proof/`, `proof/`: fixture evaluation, fidelity measurements, and browser proof controls.
- `scripts/`: loopback esbuild proof server.
- `fixtures/`: SVG sources for math/proof and actual importer fidelity checks.
- `src/editor/`: plain TypeScript workspace coordination, artwork view/navigation, and panel resizing.
- `editor/`: real workspace HTML and centralized theme/layout CSS.

Do not treat future modules or package layouts as already established.

## Development Commands

```sh
npm ci
npx playwright install chromium
npm run typecheck
npm run dev
npm test
npm run test:browser
npm run test:import
npm run test:editor
npm run proof
npm run check
```

`dev` serves the workspace at `http://127.0.0.1:4174/editor/`; `proof` serves the separate deformation page at port 4173. `test:editor` checks types, affected math/artwork/rig/binding models, and all four editor browser files; `test:import` checks types/import behavior. `check` runs types, seven numerical/serialization/command files, and six browser files. No production packaging, lint, formatting, coverage, or CI command exists. Generated bundles and verification artifacts are ignored under `.proof/`.

## Code Conventions & Common Patterns

Strict TypeScript with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and erasable syntax. Use ESM, explicit `.ts` import extensions, and `import type` for types. Functions/types use camelCase/PascalCase; modules have named exports. No async/state-management/dependency-injection framework is selected.

The workspace is plain DOM TypeScript. Keep scene/rig/binding snapshots immutable; route mutations through `ArtworkDocument`, not DOM attributes. Use shared gesture begin/preview/commit/cancel for continuous edits. Stage `select` takes an ID array; `updateScene` preserves camera/capture, and `setRig` takes the current binding map as its fifth required argument to publish consistent pose/attachment state. Import `setScene` resets context. Build DOM with safe element/property APIs and `textContent`; never interpolate source metadata into markup. Theme values and panel bounds belong in `editor/theme.css`.

Pure numerical functions return results without mutating caller data. Skeleton construction copies/freezes rest data; invalid hierarchy, singular binds, mismatched poses, and invalid influences throw actionable `Error`s. Avoid per-influence matrix/point allocations.

The importer rejects unimplemented features rather than silently dropping them; preserve actionable reports and source locations. It resolves only validated local static clip definitions (direct shapes/paths, userSpaceOnUse/objectBoundingBox, transforms and clip-rule). No external URL resolution, DTD/entities, scripts/handlers, CSS sheets/escapes/comments, gradients, or masks. Supported inline declarations override presentation attributes and respect `!important`. Original XML and metadata remain untrusted text. Future work must validate project references/cycles/sizes, normalize authored weights with documented pruning/fallback, group continuous gestures for undo, and evaluate animation from absolute seconds. SVG baking requires compatible path topology across samples.

## Important Files

- `README.md`: actual setup, coordinate contracts, commands, and current limitations.
- `package.json`, `package-lock.json`, `tsconfig.json`: scripts, pinned dev tooling, strict compiler settings.
- `src/math/affine.ts`, `src/rig/skeleton.ts`, `src/rig/skinning.ts`: prototype implementation.
- `tests/math.test.ts`: current numerical acceptance checks.
- `fixtures/nested-hole.svg`, `fixtures/stroked-arm.svg`: feasibility inputs.
- `src/geometry/contours.ts`, `src/geometry/svg.ts`, `src/render/webgl.ts`: shared contour proof pipeline.
- `src/proof/main.ts`, `proof/index.html`, `scripts/proof.ts`: interactive proof entry points.
- `tests/geometry.test.ts`, `tests/svg.test.ts`, `tests/proof.browser.test.ts`: step-02 acceptance checks.
- `src/import/svg.ts`, `src/scene/types.ts`: public browser import boundary and normalized scene/result contract.
- `src/import/path.ts`, `shapes.ts`, `transforms.ts`, `paint.ts`: canonical geometry and effective presentation.
- `tests/import-geometry.test.ts`, `tests/import.browser.test.ts`, `fixtures/import-primitives.svg`: parser, fidelity, and security acceptance.
- `fixtures/tuning-fork-layered.svg`: supplied layered character regression; importer/editor tests cover clipped pupils/tongue and safe Inkscape metadata.
- `editor/index.html`, `editor/theme.css`, `editor/workspace.css`, `src/editor/main.ts`: actual workspace surface and theme.
- `src/editor/stage.ts`, `src/editor/panels.ts`, `scripts/editor.ts`, `tests/editor.browser.test.ts`: view/navigation, resizers, server, and UI acceptance.
- `src/editor/document.ts`, `tests/editor-document.test.ts`, `tests/editor-edits.browser.test.ts`: scene commands, parent-space math, protected editing, gesture history, and end-to-end editing checks.
- `src/rig/authoring.ts`, `src/editor/rig-controls.ts`, `tests/rig-authoring.test.ts`, `tests/editor-rig.browser.test.ts`: stable rig schema/evaluation, Setup/Pose controls, structural history, and actual bone drawing/reset acceptance.
- `src/rig/binding.ts`, `src/editor/binding-controls.ts`, `tests/rigid-binding.test.ts`, `tests/editor-binding.browser.test.ts`: shared rigid transform/rebind math, Setup attach/detach UI, binding-aware commands/history, and no-pop pose/rest regressions.
- `docs.md`: product requirements; its player API is proposed, not implemented.
- `roadmap.md`: dependency-ordered incremental steps.

## Runtime/Tooling Preferences

Use Node.js 24.x and npm. Native type stripping runs tests; `tsc --noEmit` separately checks types. Earcut (ISC) is the tessellation dependency and includes its own types. esbuild (MIT), Playwright (Apache-2.0), TypeScript, and Node typings are development-only. The workspace uses plain DOM modules; no React dependency has been added. Keep future UI dependencies out of the engine/player.

## Testing & QA

Use `node:test` and `node:assert/strict`. `npm test` covers math, geometry, SVG serialization/import, artwork/rig commands/history, and rigid binding. Browser files cover proof, importer, workspace, editing, rigs and attachments. Install Chromium before browser checks. `test:editor` uses numerical invariants and actual file/mouse/keyboard actions; verify the surface visually. Test unbound artwork stays fixed and bound pieces follow without rewriting geometry; rest rebind, cancellation, detach and undo must preserve the appropriate visible worlds.

Current gates include numerical identity (`1e-9`), stable contour topology, holes/nonfolding geometry, fixture rest fidelity, and WebGL/SVG agreement at 1× and 3×. Coverage-normalized alpha error must be ≤2.5%, common opaque RGB differences ≤2, and half-sample point error <0.15 scene units. Browser measurements and screenshots are written to `.proof/`; see `README.md` for the method. No percentage code-coverage threshold is defined.

Importer QA preserves primitives/curves, nested placement, viewBox alignment, both fill rules/holes, strokes, style inheritance, and group opacity. Source/normalized previews compare at 1×/2× with ≤1% coverage-normalized alpha error and ≤0.5% common opaque pixels exceeding 3 RGB levels. Security tests require blocked, actionable reports, zero execution, and zero network requests. Import supports a broader editable model, not broader production-export claims.

This is not a general SVG support claim or release cross-browser certification. Future QA must cover save/load, authored timeline evaluation, full exports, resize/DPR/lifecycle, inline/image SVG in Chrome/Firefox/Safari, multiple inline instances, and reduced motion. Record actual browser/device results; never present plans as passing checks.

The release acceptance workflow is import arm → draw bones → bind rigid/weighted art → bend/correct weights → animate → save/reopen → independently play both exports. See `docs.md` sections 16–17.
