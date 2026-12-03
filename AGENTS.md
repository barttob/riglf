# Repository Guidelines

## Project Overview

Riglf is a planned local browser SVG rigging/animation editor with JSON/player and self-contained animated SVG exports. Only roadmap step 01 is implemented: TypeScript transform, skeleton, and numeric skinning math, tests, and source SVG fixtures. No UI, importer, renderer, or exporter exists.

Read `docs.md` for authoritative requirements and `roadmap.md` for scope and exit checks. Implement only the explicitly requested step, verify it, report limitations, and stop. Step 02 must prove shared deformation/rendering/baking fidelity before editor work.

## Architecture & Data Flow

Current flow: `affine.ts` → `skeleton.ts` rest hierarchy/inverse binds and pose evaluation → `skinning.ts` palette → weighted points.

- Matrices follow SVG `[a,b,c,d,e,f]`; column vectors, parent × local, radians, y-down.
- Bones are parent-first, with an earlier parent index or `null`, and extend along local +x. Poses are absolute local matrices, not deltas; omitted pose evaluates rest. Rest skeleton data is frozen.
- Bone `restWorld`/pose matrices are in skeleton space. Skinning applies `skeletonToWorld * poseWorld * inverseBind * artworkToSkeleton` before weighting. Rest evaluation must reproduce transformed undeformed artwork.
- Palette computation is per artwork/pose, outside vertex loops. Numeric skinning requires 1–4 normalized influences; weight authoring/fallback is deferred to step 08.

Planned boundaries remain separate: sanitizing importer, normalized scene, rig, shared geometry/timeline evaluator, rendering/hit testing, editor tools/history, project serialization, runtime compilation, SVG baking, and standalone player. The editor, player, and baker must reuse evaluated geometry rather than duplicate animation math. Keep rest data, authored keys, evaluated poses, and editor state separate. Runtime assets exclude editor state; exports never mutate projects. Engine/player remain framework-independent.

## Key Directories

- `src/math/`: affine coordinate math.
- `src/rig/`: skeleton evaluation and skinning.
- `tests/`: focused numerical behavior tests.
- `fixtures/`: SVG source examples, not yet imported by code.

Do not treat future modules or package layouts as already established.

## Development Commands

```sh
npm ci
npm run typecheck
npm test
npm run check
```

`check` runs typechecking followed by the single numerical test file. No production build, dev server, lint, formatting, coverage, or CI command exists.

## Code Conventions & Common Patterns

Strict TypeScript with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and erasable syntax. Use ESM, explicit `.ts` import extensions, and `import type` for types. Functions/types use camelCase/PascalCase; modules have named exports. No async/state-management/dependency-injection framework is selected.

Pure numerical functions return results without mutating caller data. Skeleton construction copies/freezes rest data; invalid hierarchy, singular binds, mismatched poses, and invalid influences throw actionable `Error`s. Avoid per-influence matrix/point allocations.

Future work must sanitize SVG, report unsupported features, validate project references/cycles/sizes, normalize authored weights with documented pruning/fallback, group continuous gestures for undo, and evaluate animation from absolute seconds. SVG baking requires compatible path topology across samples; arbitrary triangles do not reconstruct smooth paths automatically.

## Important Files

- `README.md`: actual setup, coordinate contracts, commands, and current limitations.
- `package.json`, `package-lock.json`, `tsconfig.json`: scripts, pinned dev tooling, strict compiler settings.
- `src/math/affine.ts`, `src/rig/skeleton.ts`, `src/rig/skinning.ts`: prototype implementation.
- `tests/math.test.ts`: current numerical acceptance checks.
- `fixtures/nested-hole.svg`, `fixtures/stroked-arm.svg`: feasibility inputs.
- `docs.md`: product requirements; its player API is proposed, not implemented.
- `roadmap.md`: dependency-ordered incremental steps.

## Runtime/Tooling Preferences

Use Node.js 24.x and npm. Native type stripping runs tests; `tsc --noEmit` separately checks types. TypeScript and Node typings are development-only dependencies. No browser framework/bundler is installed. React remains a proposed editor choice; keep it out of the engine/player.

## Testing & QA

Use `node:test` and `node:assert/strict`. `npm test` targets `tests/math.test.ts`; numerical point checks use `1e-9` tolerance. Current coverage: nested transforms/inversion, parent propagation, a known weighted elbow bend, rest identity across coordinate spaces, pose reset, and invalid hierarchy/binding/influences. No percentage threshold is defined.

The fixtures are not a visual deformation proof. Future QA must cover contour topology, sample/intermediate-frame agreement, save/load, deterministic timeline evaluation, exports, resizing/DPR, cleanup, inline/image SVG playback in Chrome/Firefox/Safari, multiple inline instances, and reduced motion. Record actual browser/device results and tolerances; never present plans as passing checks.

The release acceptance workflow is import arm → draw bones → bind rigid/weighted art → bend/correct weights → animate → save/reopen → independently play both exports. See `docs.md` sections 16–17.
