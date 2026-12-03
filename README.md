# Riglf

SVG animation editor project. **Roadmap steps 01–02 are implemented:** numerical rigging math and a browser proof that shares deformed contours between WebGL and SVG. No editor, production SVG importer, timeline, or general-purpose exporter exists.

## Setup and checks

Use Node.js 24.x and npm. Dependencies are locked in `package-lock.json`. Earcut (ISC) triangulates polygons; esbuild (MIT) and Playwright (Apache-2.0) are development-only tools.

```sh
npm ci
npx playwright install chromium
npm run check
```

`npm run typecheck` checks strict TypeScript without emitting files. `npm test` runs the math, geometry, and SVG serialization tests using Node's built-in runner. `npm run test:browser` bundles and serves only the proof, then runs its focused Chromium checks. `npm run check` runs all three. No editor build, lint command, or production packaging is configured.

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

Supported by this proof: opaque solid `#rrggbb` fills, simple outer contours with disjoint holes, affine nested transforms, and the specifically expanded straight stroke. Nonzero winding must be normalized into explicit outer/hole rings before this representation can consume it. Gradients and clipping are **not supported** in either proof renderer/export; neither are masks, filters, images, text, patterns, or external references. Later import must report these limitations rather than silently discard content. No artwork is rasterized for output.

The two-second proof samples an explicit straight → 90° bent → straight function at 60 samples/second (121 samples including the repeated endpoint). Every animated `d` has identical commands/coordinate counts and linear sample interpolation. This proves correspondence, not general clip baking, perfect curve preservation, or arbitrary animation support. Production export controls, clip endpoints, posters, adaptive sampling, and broad browser coverage remain later steps.

### Acceptance checks and tolerances

`tests/geometry.test.ts` verifies rest identity (`1e-9`), nonfolding contours/holes over all proof samples and a 100° pose, loop closure, and cap approximation error. `tests/svg.test.ts` covers path topology, malformed values, XML-safe IDs/solid paints, and self-contained serialization.

The **Run fidelity checks** button measures independent browser SVG rasterization against WebGL for both qualities at 0°, 45°, 90°, and 100°, at 520×280 and 1560×840. It also compares rest contours against the original SVGs (excluding the separately labeled reference bones), and checks an in-between animated sample at 3×. Acceptance:

- Alpha coverage error `sum(abs(alphaA-alphaB)) / sum(max(alphaA,alphaB)) ≤ 2.5%`, normalized to visible artwork rather than empty viewport area. Different edge antialiasing is expected.
- Opaque interior RGB differences ≤2 per channel, with >1,000 common opaque pixels in each comparison.
- Hole probe stays transparent in both renderers at each checked pose.
- Half-sample geometric error <0.15 scene units against the exact evaluator.

The browser test exercises real controls, records 22 comparisons and 32 transparent-hole probes, checks XML/topology, and verifies native SVG animation with page JavaScript disabled. It saves measured browser/renderer details to `.proof/fidelity.json` and screenshots to `.proof/proof.png` and `.proof/animation.png`. Chromium uses software WebGL for repeatability; this is not a GPU performance benchmark or a Chrome/Firefox/Safari release certification.

See [docs.md](docs.md) for requirements and [roadmap.md](roadmap.md) for individually requested steps.