# Riglf

SVG animation editor project. **Roadmap step 01 is implemented:** a framework-independent TypeScript math prototype with numerical tests and SVG fixtures. There is no editor, SVG importer, renderer, or exporter yet.

## Setup and checks

Use Node.js 24.x and npm. Dependencies are locked in `package-lock.json`; no runtime dependencies.

```sh
npm ci
npm run check
```

`npm run typecheck` checks strict TypeScript without emitting files. `npm test` runs only `tests/math.test.ts` using Node's built-in test runner and native TypeScript stripping. No bundler, dev server, lint command, or production build is configured.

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

## Scope and next gate

Tests use numerical tolerance `1e-9` and cover nested transforms/inversion, parent-child propagation, a known 90° elbow blend, rest identity in distinct spaces, reset, and invalid input.

The SVG files are source fixtures, not parsed or deformed by this step. No claim is made about contour reconstruction, stroke bending fidelity, gradients/clips, WebGL/SVG visual agreement, or animation export. Those feasibility checks belong to step 02.

See [docs.md](docs.md) for requirements and [roadmap.md](roadmap.md) for individually requested steps.