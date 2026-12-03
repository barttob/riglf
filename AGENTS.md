# Repository Guidelines

## Project Overview

Riglf is a planned local browser SVG rigging/animation editor with JSON/player and self-contained animated SVG exports. Steps 01–03 implement math, a shared-contour WebGL/SVG feasibility page, and safe SVG-to-scene import. No editor, authored timeline, or general-purpose exporter exists.

Read `docs.md` for authoritative requirements and `roadmap.md` for scope and exit checks. Implement only the explicitly requested step, verify it, report limitations, and stop. Preserve the shared-contour feasibility contract when adding the importer/editor.

## Architecture & Data Flow

Current flow: `affine.ts` → `skeleton.ts` rest hierarchy/inverse binds and pose evaluation → `skinning.ts` palette → `geometry/contours.ts` evaluated contours → WebGL tessellation or SVG serialization. `proof/scene.ts` supplies explicit fixture data, not a parser or automatic binder.

Import flow: inert browser XML parsing → allowlist/security diagnostics → inherited paint and primitive/path normalization → `src/scene/types.ts` hierarchy. `importSvg` preserves raw `originalSource` separately. Unsupported/unsafe/invalid content returns a blocked result with `scene: null`; never mount original SVG or publish a partial scene.

- Matrices follow SVG `[a,b,c,d,e,f]`; column vectors, parent × local, radians, y-down.
- Bones are parent-first, with an earlier parent index or `null`, and extend along local +x. Poses are absolute local matrices, not deltas; omitted pose evaluates rest. Rest skeleton data is frozen.
- Bone `restWorld`/pose matrices are in skeleton space. Skinning applies `skeletonToWorld * poseWorld * inverseBind * artworkToSkeleton` before weighting. Rest evaluation must reproduce transformed undeformed artwork.
- Palette computation is per artwork/pose, outside vertex loops. Numeric skinning requires 1–4 normalized influences; weight authoring/fallback is deferred to step 08.
- Rest contour sample order/count is fixed per quality. Runtime triangulation can change per pose; exported `M/L/Z` topology cannot. The prototype uses an expanded straight-stroke outline, simple outer rings/disjoint holes, opaque solid fills, and explicit affine transforms; gradients/clipping are unsupported.
- `assertSimpleShape` rejects folds/touching rings/escaped holes. Its quadratic validation is for small feasibility fixtures, not a production geometry engine.
- Imported scene paths preserve curves/arcs as absolute `M/L/C/Q/A/Z`, winding, and subpaths. Do not equate imported geometry with the narrower sampled-contour deformation proof.
- Imported node transforms stay local; the root includes authored root transform × viewBox mapping. Paint is effective/inherited, but compositing opacity remains local to preserve overlaps. Group `visible` reflects display hiding; path flags additionally resolve inherited visibility. Hidden ancestors still matter.
- IDs are generated deterministically in preorder; original IDs are separate and may duplicate. Persist normalized IDs rather than regenerating them on edits/save.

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

Do not treat future modules or package layouts as already established.

## Development Commands

```sh
npm ci
npx playwright install chromium
npm run typecheck
npm test
npm run test:browser
npm run test:import
npm run proof
npm run check
```

`test:import` is the focused step-03 check: types plus import geometry and Chromium import tests. `check` runs typechecking, all four numerical/serialization test files, and both browser tests. `proof` serves `http://127.0.0.1:4173/proof/`. No editor build, lint, formatting, coverage, or CI command exists. Generated bundles, screenshots, and measurements are ignored under `.proof/`.

## Code Conventions & Common Patterns

Strict TypeScript with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and erasable syntax. Use ESM, explicit `.ts` import extensions, and `import type` for types. Functions/types use camelCase/PascalCase; modules have named exports. No async/state-management/dependency-injection framework is selected.

Pure numerical functions return results without mutating caller data. Skeleton construction copies/freezes rest data; invalid hierarchy, singular binds, mismatched poses, and invalid influences throw actionable `Error`s. Avoid per-influence matrix/point allocations.

The importer rejects unimplemented features rather than silently dropping them; preserve actionable reports and source locations. No URL/definition resolution, DTD/entity declarations, scripts/handlers, CSS sheets/escapes/comments, gradients, or clips. Supported inline declarations override presentation attributes and respect `!important`. Original XML and metadata remain untrusted text. Future work must validate project references/cycles/sizes, normalize authored weights with documented pruning/fallback, group continuous gestures for undo, and evaluate animation from absolute seconds. SVG baking requires compatible path topology across samples.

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
- `docs.md`: product requirements; its player API is proposed, not implemented.
- `roadmap.md`: dependency-ordered incremental steps.

## Runtime/Tooling Preferences

Use Node.js 24.x and npm. Native type stripping runs tests; `tsc --noEmit` separately checks types. Earcut (ISC) is the tessellation dependency and includes its own types. esbuild (MIT), Playwright (Apache-2.0), TypeScript, and Node typings are development-only. React remains a proposed editor choice; keep it out of the engine/player.

## Testing & QA

Use `node:test` and `node:assert/strict`. `npm test` covers numerical math, fixed geometry, SVG serialization, and import geometry. `npm run test:browser` checks the proof (software WebGL/native SVG) and actual browser import (in-memory module harness; no editor UI). Install Chromium before browser checks. `npm run test:import` covers only step-03 changes and their consumers.

Current gates include numerical identity (`1e-9`), stable contour topology, holes/nonfolding geometry, fixture rest fidelity, and WebGL/SVG agreement at 1× and 3×. Coverage-normalized alpha error must be ≤2.5%, common opaque RGB differences ≤2, and half-sample point error <0.15 scene units. Browser measurements and screenshots are written to `.proof/`; see `README.md` for the method. No percentage code-coverage threshold is defined.

Importer QA preserves primitives/curves, nested placement, viewBox alignment, both fill rules/holes, strokes, style inheritance, and group opacity. Source/normalized previews compare at 1×/2× with ≤1% coverage-normalized alpha error and ≤0.5% common opaque pixels exceeding 3 RGB levels. Security tests require blocked, actionable reports, zero execution, and zero network requests. Import supports a broader editable model, not broader production-export claims.

This is not a general SVG support claim or release cross-browser certification. Future QA must cover save/load, authored timeline evaluation, full exports, resize/DPR/lifecycle, inline/image SVG in Chrome/Firefox/Safari, multiple inline instances, and reduced motion. Record actual browser/device results; never present plans as passing checks.

The release acceptance workflow is import arm → draw bones → bind rigid/weighted art → bend/correct weights → animate → save/reopen → independently play both exports. See `docs.md` sections 16–17.
