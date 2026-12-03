# Riglf

SVG animation editor project. **Roadmap steps 01–04 are implemented:** numerical rigging math, a shared-contour WebGL/SVG feasibility page, safe SVG import, and a desktop workspace for inspection and navigation. Artwork editing, rig authoring, timeline, save/load, and production exports remain later steps.

## Setup and checks

Use Node.js 24.x and npm. Dependencies are locked in `package-lock.json`. Earcut (ISC) triangulates polygons; esbuild (MIT) and Playwright (Apache-2.0) are development-only tools.

```sh
npm ci
npx playwright install chromium
npm run check
```

`npm run typecheck` checks strict TypeScript without emitting files. `npm test` runs math, geometry, SVG serialization, and import-geometry tests using Node's built-in runner. `npm run test:browser` runs the proof, importer, and editor Chromium checks. `npm run test:import` checks only types/import behavior; `npm run test:editor` checks types and the actual editor workflow. `npm run check` runs all checks. No production packaging or lint command is configured.

## Desktop workspace (step 04)

```sh
npm run dev
```

Open `http://127.0.0.1:4174/editor/`, click **Import SVG**, and choose a supported file such as `fixtures/import-primitives.svg`. The page starts empty; there is no hardcoded imported artwork. One local SVG/artboard is active at a time; a successful import replaces it, while blocked imports show actionable diagnostics and preserve the previous artwork, selection, and view.

- Select a layer or painted path to synchronize the hierarchy, stage outline, and **read-only** inspector. Group disclosure buttons and tree arrow keys navigate the hierarchy; stage selection opens collapsed ancestors. The artboard card selects the root and displays its dimensions.
- Wheel zoom anchors at the pointer; +/− zoom at the viewport center. **F** or **Fit** fits the artboard. **H** selects Hand and **V** selects Select; Hand drag, middle-drag, or Space-drag pans. **Escape** clears selection. Tree arrows/Home/End/Enter/Space navigate and select; these are single-selection controls, not artwork edits.
- Drag either panel separator, or focus it and use Left/Right (Shift for a larger step), Home, or End. Resize limits retain a useful canvas. Zoom ranges from 1% to 1600%.
- Imported data stays in memory. Reloading discards this session; no save or autosave is implied. Hidden SVG items remain inspectable in the hierarchy but cannot be hit on the stage.

The editor uses plain TypeScript DOM modules with no framework dependency. `src/editor/main.ts` owns document/selection/tree state; `stage.ts` safely creates SVG elements from normalized paths and paint, with camera/selection separate from artwork; `panels.ts` owns editor-only layout. Imported source is never inserted as markup. SVG is used here to inspect imported curves/strokes; the separate weighted-deformation proof still defines the future shared runtime/baking representation.

`editor/theme.css` centralizes the provisional dark palette, typography, spacing, radii, icon size, and panel dimensions/limits. `editor/workspace.css` lays out the shell. Desktop authoring starts at 900px wide; no mobile-authoring support is claimed. No nonfunctional edit, rig, timeline, or export controls are shown.

Focused acceptance: `npm run test:editor` imports real fixtures through the file input, selects from both surfaces, exercises tree keys, anchored zoom, pan, fit, both panel resizers, blocked-import retention/recovery, and visible selection of a horizontal stroked path.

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