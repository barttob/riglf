# Riglf

SVG animation editor project. **Roadmap steps 01–07 are implemented:** numerical/deformation proofs, safe SVG import, artwork editing/history, skeleton authoring, and rigid bone attachments with undoable rest rebinding. Weighted deformation, timeline, save/load, and production exports remain later steps.

## Setup and checks

Use Node.js 24.x and npm. Dependencies are locked in `package-lock.json`. Earcut (ISC) triangulates polygons; esbuild (MIT) and Playwright (Apache-2.0) are development-only tools.

```sh
npm ci
npx playwright install chromium
npm run check
```

`npm run typecheck` checks strict TypeScript without emitting files. `npm test` covers math, geometry, SVG serialization/import, artwork/history, rig authoring, and rigid binding. `npm run test:browser` covers proof, importer, workspace, artwork edits, rigs, and rigid attachments. `npm run test:import` checks types/import behavior; `npm run test:editor` checks types and all affected math/model/editor browser workflows. `npm run check` runs all checks. No production packaging or lint command is configured.

## Desktop workspace and artwork edits (steps 04–05)

```sh
npm run dev
```

Open `http://127.0.0.1:4174/editor/`, click **Import SVG**, and choose a supported file such as `fixtures/import-primitives.svg`. The page starts empty; there is no hardcoded imported artwork. One local SVG/artboard is active at a time; a successful import replaces it, while blocked imports show actionable diagnostics and preserve the previous artwork, selection, and view.

- Select a layer or painted path to synchronize the hierarchy, outline, and inspector. Shift/Ctrl/Cmd-click toggles multi-selection; tree Shift+arrows extends it. Group disclosure buttons and tree arrows navigate; stage selection opens ancestors. The artboard card selects context, not editable artwork.
- **V** selects Select/Move; drag artwork to translate it. **R** selects Rotate and **S** Scale. Rotation/corner handles also perform real pivot transforms. The inspector edits artboard-space X/Y, rotation by degrees, and independent positive X/Y scale percentages. Rotation/scale pivot around the initial selection center. Numeric fields preview while focused; Enter or blur commits, Escape cancels. Selecting a parent and its child transforms the parent only, never twice.
- Wheel zoom anchors at the pointer; +/− zoom at the viewport center. **F** or **Fit** fits the artboard. **H**, middle-drag, or Space-drag pans without editing. Escape clears idle selection; tree arrows/Home/End/Enter/Space navigate and select.
- Drag either panel separator, or focus it and use Left/Right (Shift for a larger step), Home, or End. Resize limits retain a useful canvas. Zoom ranges from 1% to 1600%.
- Imported data and edits stay in memory. Reloading discards them; no save or autosave is implied. A successful new import starts a fresh document/history; blocked imports preserve the current document. Hidden/locked items remain inspectable in the hierarchy but cannot be hit or edited on the stage.

The editor uses plain TypeScript DOM modules with no framework dependency. `src/editor/document.ts` owns immutable scene edits, selection, and bounded history; `main.ts` coordinates controls/tree state; `stage.ts` safely renders normalized artwork with camera and capture-preserving edit refresh; `panels.ts` owns editor-only layout. Imported source remains unchanged and separate. SVG is used here for authoring; the deformation proof still defines future shared runtime/baking geometry.

`editor/theme.css` centralizes the provisional dark palette, typography, spacing, radii, icon size, and panel dimensions/limits. `editor/workspace.css` lays out the shell. Desktop authoring starts at 900px wide; no mobile-authoring support is claimed. No nonfunctional edit, rig, timeline, or export controls are shown.

### Layer commands and history

The toolbar provides Duplicate, Delete, Group/Ungroup, Bring forward, Send backward, Undo, and Redo. Rename the selected layer in the inspector (**F2** focuses it); names are plain text. Per-layer eye and lock controls explicitly hide/show or lock/unlock, including recovery of hidden/locked layers. Operations on protected selections reject atomically; a locked descendant also protects a selected group from transform/structural changes.

Grouping wraps selected **siblings** under a neutral group at the first selected position, preserving selected and remaining sibling order. Cross-parent grouping is rejected rather than dropping inherited clipping/compositing. Ungroup composes child transforms, but rejects groups with opacity other than 1 or a local clip, where flattening would change appearance. Duplicates retain local geometry/paint/clip references and receive fresh subtree IDs; they initially overlay their source. Later children are in front; reorder controls operate within each selected parent.

History keeps the latest 100 commands, restoring both scene and selection. One pointer drag, focused numeric-field edit, or held-arrow nudge is one entry. Exact no-ops, camera navigation, and selection changes do not create entries or discard redo. Escape/pointer cancellation rolls back previews. A new committed edit clears redo; fresh IDs are not reused across undo branches.

Shortcuts (Ctrl or Cmd): **Z** undo, **Shift+Z/Y** redo, **D** duplicate, **G** group, **Shift+G** ungroup, **] / [** forward/backward (add Shift for front/back). **Delete/Backspace** deletes. Stage arrow keys nudge by 1 artboard unit, Shift by 10. Text/number inputs retain their normal text shortcuts while editing.

Focused acceptance: `npm run test:editor` covers numerical nested-space transforms and command invariants, then real multi-selection, fields/drags/handles, all layer actions, visibility/locking, undo/redo grouping, navigation, blocked imports, and static clipping.

## Skeleton and Pose mode (step 06)

Import artwork, choose **New root** or **B**, and drag a bone on the canvas in **Setup**. A selected bone continues the chain from its tip; choose **New root** again (or clear selection) to begin a separate root. The skeleton hierarchy and stage synchronize selection. Bodies, starting joints, and tips can be selected independently. Bone names and positive lengths are editable in the inspector; Parent choices disable self/descendants, and the model rejects cycles/missing parents atomically.

Setup displays/edits local rest transforms. **Pose** displays separate local pose matrices; rotate a bone body, move a joint, drag its tip to aim it, or use local X/Y/rotation fields. Children follow through the existing forward-kinematics evaluator. Pose tip gestures rotate without changing rest length. **Reset pose** restores all local pose matrices from rest; mode switching itself never changes either configuration. The skeleton toggle hides only the overlay and disables hidden bone edits, retaining authored state and pose.

Setup tip edits rotate/resize a bone; changing its length moves directly connected child origins to the new tip, while deliberately offset children retain offsets. Rest edits retain existing local pose deltas. New children start with identity local pose deltas so they also follow an already-posed parent. Reparenting preserves both rest and posed world configurations rather than snapping joints. Delete removes a bone's **whole subtree**, with structural undo/redo restoring stable IDs and selection.

Rig edits, pose/reset, and artwork edits share the same 100-entry history. Continuous fields/drags commit once; Escape/capture cancellation rolls back. Setup enables artwork editing; Pose allows artwork inspection/navigation but rejects artwork mutations. All bone coordinates are in artboard units, independent of imported artwork's nested transforms.

`src/rig/authoring.ts` stores stable-ID bone parents and separate pose matrices, compiles parent-first engine bones, and reuses `createSkeleton`/`forwardKinematics`. Rest compilation is cached by immutable bone-array identity so posing does not repeatedly invert unchanged rest data. `ArtworkDocument` owns the rig and shared history; `stage.ts` draws the evaluated overlay and `rig-controls.ts` owns skeleton hierarchy/inspector controls.

Skeleton authoring remains useful without attachments. Unbound artwork stays fixed while posing; rigid attachments described below follow their assigned bone. Weighted binding/deformation and animation remain later steps.

## Rigid binding and rest rebind (step 07)

In **Setup**, select artwork (an element, group, or several editable roots), choose a **Binding bone** in the inspector's **Rigid attachment** section, and click **Bind rigidly**. Nothing jumps: the command captures the piece's evaluated artboard-space transform relative to the bone. The hierarchy, local geometry, paint, pivot offsets, clipping, and stacking remain intact. Tree badges identify direct attachments; the inspector distinguishes direct attachments from those inherited through a bound ancestor.

Enter **Pose** and move/rotate the bone. The entire attached piece follows without bending; unbound descendants inherit their parent's evaluated transform, and an independently attached child follows its own bone without applying parent motion twice. Hiding the skeleton hides only guides, not attachment evaluation. Reset pose returns to the current rest/bind reference.

Choose another bone and **Bind rigidly** again to retarget without moving Setup artwork. **Detach** removes selected direct bindings and bakes their current evaluated Setup locals so artwork remains in place. Inherited attachments must be detached at their bound ancestor. Binding commands are Setup-only and reject root/hidden/locked/protected selections atomically.

Editing a bound skeleton's rest transform or connected length automatically **rebinds in the same history entry**: old visible Setup artwork worlds are retained while affected inverse bind matrices are recomputed. Live rest previews derive compensation from the gesture's begin snapshot, preventing drift; cancel/undo restores the previous rig and binding data together. Reparenting that preserves bone worlds doesn't introduce attachment jumps. Deleting a bone subtree detaches its driven pieces in place, rather than leaving dangling references; undo restores both.

For a bound node, the shared evaluator computes:

```text
desired world = current bone world * inverse bind * captured artwork world
evaluated local = inverse(evaluated parent world) * desired world
```

`src/rig/binding.ts` owns this math and reusable rest-rebind compensation; the native SVG stage consumes evaluated matrices instead of implementing another formula. Scene indexes and bind offsets are cached; posing updates transform attributes rather than replacing paths. `ArtworkDocument.bindings` lives beside rig state, outside the imported scene, and participates in the same 100-entry history. The inspector's authored local matrix is rest data, not a posed DOM override.

Artwork transforms update attachment offsets for all affected bound descendants once. Duplicates retain valid bone references with fresh node IDs; deletion removes stale attachments. Grouping keeps descendant bindings; ungrouping an otherwise-neutral bound group transfers its motion to immediate children that lack independent bindings. Existing opacity/clipping flattening guards still apply.

This is single-bone **rigid** following, not a mesh or weight system. The rebind boundary is reusable by step 08, but no weighted controls, project persistence, or production export support are implied.

## Separate deformation proof

```sh
npm run proof
```

Open `http://127.0.0.1:4173/proof/`. Adjust bend (0–100°), contour quality, and raster scale; compare the two views, play the shared evaluator, or download a frame and a looping animated SVG. The standalone animation uses SVG animation elements, not the JavaScript player. Stop the loopback-only server with Ctrl+C. Generated bundles and verification artifacts live in ignored `.proof/`.

## Math prototype

- `src/math/affine.ts`: SVG-style affine multiplication, inversion, transforms, and points.
- `src/rig/skeleton.ts`: immutable rest skeleton, inverse bind matrices, and forward kinematics.
- `src/rig/skinning.ts`: per-pose skinning palette and numerical linear blend skinning.
- `fixtures/nested-hole.svg`: even-odd filled contour under translation, rotation, and nonuniform scale.
- `fixtures/stroked-arm.svg`: continuous stroked centerline with shoulder `(0,0)`, elbow `(80,0)`, wrist `(150,0)` and separate reference bones.

### Coordinate and pose contract

Matrices use SVG `[a,b,c,d,e,f]` with column vectors. `multiply(parent, local)` applies local first. Transforms use radians, translation × rotation × scale, and SVG's y-down coordinates.

Bones extend along local +x. Store bones parent-first; `parent` is an earlier array index or `null`. Invalid parents, cycles, duplicate IDs, nonpositive lengths, and singular rest matrices are rejected. `forwardKinematics` takes absolute local pose matrices, not deltas; omitting the pose evaluates rest. It never writes to the rest skeleton.

`restWorld`, evaluated bone world matrices, and inverse bind matrices use **skeleton space**. The word “world” there means the accumulated bone hierarchy, not stage world.

For artwork-local point `p`, the evaluated stage-world point is:

```text
sum(weight[i] * skeletonToWorld * poseWorld[i] * inverseBind[i] * artworkToSkeleton * p)
```

`artworkToSkeleton` is the bind-time mapping from artwork-local coordinates to skeleton space, including nested artwork transforms. `skeletonToWorld` places the rig on the stage. At rest the result equals `skeletonToWorld * artworkToSkeleton * p`, even if the two spaces differ. Build the palette once per artwork/pose, then reuse it for points.

The numeric prototype requires 1–4 nonnegative finite influences summing to one (tolerance `1e-8`). It rejects invalid references or weights rather than silently normalizing them. Automatic assignment, pruning, painting, and unweighted fallback belong to step 08.

## Shared geometry proof (step 02)

`src/geometry/contours.ts` fixes contour samples and their bone influences in rest space. `src/proof/scene.ts` explicitly normalizes the two known fixtures and supplies authored test weights; it is **not** an SVG parser or automatic binder. Both source fixtures are loaded independently for the browser's rest-fidelity comparison.

At each pose, the shared evaluator skins those same samples. `src/render/webgl.ts` triangulates the evaluated outer ring and holes with Earcut on every draw; it does not reuse potentially invalid rest-space diagonals. `src/geometry/svg.ts` serializes the same evaluated contours to `M/L/Z` paths with six decimal places and even-odd filling. The number/order of contour points never changes during an animation. Invalid self-crossings, touching rings, escaped/nested holes, and zero-length edges fail visibly instead of silently producing a different SVG.

### Stroke, quality, and supported-feature decisions

The straight 28-unit round-capped source stroke is **expanded to a capsule outline in rest space**, then deformed as a fill. Its width and end caps deform with the artwork; width is not held constant through a bend. Smooth weight transitions can still pinch under linear blend skinning. The straight source join has no corner; general curved strokes, miter/bevel joins, dashes, and non-scaling strokes have not been implemented or verified.

| Quality | Maximum rest edge spacing | Segments per semicircular cap | Maximum rest cap chord error |
| --- | --- | --- | --- |
| Draft | 8 local units | 8 | <0.270 local units |
| Fine | 2 local units | 32 | <0.017 local units |

These are finite polygon approximations, not recovered Bézier curves. Increased spacing quality cannot repair bad weights or folding. Quality is selected **before** sampling; changing it creates a different topology and rebuilds the proof animation.

Supported by this proof: opaque solid `#rrggbb` fills, simple outer contours with disjoint holes, affine nested transforms, and the specifically expanded straight stroke. Nonzero winding must be normalized into explicit outer/hole rings before this representation can consume it. Gradients and clipping are **not supported** in either proof renderer/export; neither are masks, filters, images, text, patterns, or external references. The editor's separate static clipping support does not extend this deformation/export boundary. No artwork is rasterized for output.

The two-second proof samples an explicit straight → 90° bent → straight function at 60 samples/second (121 samples including the repeated endpoint). Every animated `d` has identical commands/coordinate counts and linear sample interpolation. This proves correspondence, not general clip baking, perfect curve preservation, or arbitrary animation support. Production export controls, clip endpoints, posters, adaptive sampling, and broad browser coverage remain later steps.

### Acceptance checks and tolerances

`tests/geometry.test.ts` verifies rest identity (`1e-9`), nonfolding contours/holes over all proof samples and a 100° pose, loop closure, and cap approximation error. `tests/svg.test.ts` covers path topology, malformed values, XML-safe IDs/solid paints, and self-contained serialization.

The **Run fidelity checks** button measures independent browser SVG rasterization against WebGL for both qualities at 0°, 45°, 90°, and 100°, at 520×280 and 1560×840. It also compares rest contours against the original SVGs (excluding the separately labeled reference bones), and checks an in-between animated sample at 3×. Acceptance:

- Alpha coverage error `sum(abs(alphaA-alphaB)) / sum(max(alphaA,alphaB)) ≤ 2.5%`, normalized to visible artwork rather than empty viewport area. Different edge antialiasing is expected.
- Opaque interior RGB differences ≤2 per channel, with >1,000 common opaque pixels in each comparison.
- Hole probe stays transparent in both renderers at each checked pose.
- Half-sample geometric error <0.15 scene units against the exact evaluator.

The browser test exercises real controls, records 22 comparisons and 32 transparent-hole probes, checks XML/topology, and verifies native SVG animation with page JavaScript disabled. It saves measured browser/renderer details to `.proof/fidelity.json` and screenshots to `.proof/proof.png` and `.proof/animation.png`. Chromium uses software WebGL for repeatability; this is not a GPU performance benchmark or a Chrome/Firefox/Safari release certification.

## Safe SVG import (step 03)

`src/import/svg.ts` exports synchronous `importSvg(sourceText)` for browser TypeScript code. It uses an inert XML `DOMParser` and reconstructs an allowlisted, typed scene; it never inserts source DOM into the page or fetches linked resources. The API does not require the editor or WebGL.

```ts
import { importSvg } from './src/import/svg.ts';

const result = importSvg(sourceText);
if (result.status === 'ready') {
  console.log(result.scene.root); // Ordered, stable-ID groups and normalized paths.
} else {
  console.error(result.report); // Source location, reason, and suggested source fix.
}
```

`originalSource` retains the exact input separately from the normalized scene in **both** outcomes. Treat it as untrusted text, never as preview markup. Any unsafe, unsupported, or invalid content returns `status: 'blocked'`, `scene: null`, and actionable diagnostics. No partial scene or implicit lossy conversion is offered; fix/convert the source and retry. Non-rendering metadata can produce informational diagnostics without blocking.

### Imported scene contract

- `src/scene/types.ts`: ordered group/path nodes with deterministic generated IDs, separate original `sourceId`/name, explicit local matrices, local compositing opacity, visibility, and effective inherited paint. Duplicate original IDs do not collide. Persist generated IDs with the scene; they are reproducible for identical imports, not a cross-document identity scheme.
- `src/import/path.ts`: all SVG path commands normalize to absolute `M/L/C/Q/A/Z`; shorthand controls, arc flags, separate subpaths, closure, winding, and holes survive. Curves/arcs remain curves/arcs, not raster images or prematurely sampled polygons.
- `src/import/shapes.ts`: paths, rectangles (including rounded corners), circles, ellipses, lines, polygons, and polylines normalize into that path representation. Zero-area geometry follows SVG behavior; zero-length stroked segments remain representable.
- `src/import/transforms.ts`: matrix, translation, scale, rotation/pivot, and skew lists; root viewBox mapping honors `none` or the nine alignments with `meet`/`slice`. Unitless/px and in/cm/mm/q/pt/pc lengths resolve at 96dpi. Missing viewport dimensions use viewBox dimensions, or SVG's 300×150 defaults.
- Solid named/hex/rgb/rgba/hsl/hsla paints, `none`, inherited `currentColor`, fill rules, fill/stroke opacity, stroke width/caps/joins/miter/dashes/offset, and local group opacity are preserved. Supported inline declarations override presentation attributes and respect `!important`; group opacity is not flattened into child fills. Display hiding and inherited visibility (including child visibility overrides) are normalized.

Groups' `visible` flag represents local display hiding; path flags additionally include inherited SVG visibility. Consumers must respect hidden ancestors. This permits `visibility="visible"` on a child of a visibility-hidden group while still hiding all descendants of `display="none"`.

Static local clipping is supported by **import and the editor**, not by the deformation proof or future production exports. `scene.clipPaths` stores normalized definitions; each node's `clipPath` is a validated normalized ID, never a URL. References accept plain local `url(#id)` (including quoted forms). Definitions support direct paths/primitives, `userSpaceOnUse` (default) or `objectBoundingBox`, definition/shape transforms, inherited `clip-rule`, and hidden clip geometry. Clip shape fill/stroke/opacity do not define masking alpha. Nested/chained clipping, groups/text/use inside clips, missing/wrong-type/ambiguous targets, external URLs, and data URLs block import. The stage assigns instance-unique DOM IDs and keeps native clipped hit testing; inspector bounds describe the underlying geometry, not a geometric intersection.

Inkscape `label` and `groupmode` metadata are accepted only in `http://www.inkscape.org/namespaces/inkscape`, independent of the chosen XML prefix. Labels supply readable node names after explicit accessibility/title labels. They are never inserted as markup. `fixtures/tuning-fork-layered.svg` preserves the supplied layered character as a regression case for pupil/tongue clipping and layer metadata.

### Explicit limitations and safety

Gradients, masks, filters, images (including embedded data images), text/fonts, patterns, `<use>`, nested SVG viewports, source animation, stylesheets, unknown properties/elements, and foreign content **block import**. Scripts, event handlers, general resource/reference attributes, DTD/entity declarations, and processing instructions are rejected; only validated local clip references are resolved. CSS escapes/comments/at-rules, variables/system paints, percentage/relative lengths, and non-scaling strokes are not supported. There is no network resolution or automatic skeleton/weight generation.

Title/description become scene metadata; known Inkscape layer labels are normalized into names. Other non-rendering metadata and unused non-clipping definitions remain in `originalSource`, with reports where applicable; unsupported content inside them is still inspected. Other custom metadata namespaces/attributes are not advertised as supported.

Import limits: 2,000,000 source characters, 10,000 elements, and 64 element levels. Individual path/list parsers also bound their inputs and command counts. Malformed XML, geometry, transforms, paints, and viewports never silently become default artwork.

This importer preserves a broader **editable path/stroke model** than the step-02 deformation proof currently renders. General curved-path sampling, stroke outlining, and weighted binding integration remain later work; importing a feature is not a claim that both production exports already support it.

### Focused verification

```sh
npm run test:import
```

The browser harness recreates a preview only from normalized fields and compares it with known safe source fixtures: primitives, both fill rules/holes, nested transforms, viewport alignment/scaling, strokes, styles, group opacity, and static clipping. Coverage-normalized alpha error must be ≤1%; at most 0.5% of common opaque pixels may differ by more than 3 RGB levels. The layered character is checked at half/full resolution; other fixtures use 1×/2×. Security cases check blocked reports, zero execution, and zero resource requests, including malformed, ambiguous, cyclic, and external clip references. The actual workspace also verifies character fidelity and clipped hit testing through real file import.

See [docs.md](docs.md) for requirements and [roadmap.md](roadmap.md) for individually requested steps.