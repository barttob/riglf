# @riglf/player

Framework-independent canvas player for Riglf runtime assets (`format: "riglf-runtime"`, version 1; schema in the repository's `DEVELOPMENT.md`). It has no runtime dependencies. React is an optional peer of the `@riglf/player/react` wrapper only.

Build from the repository root with `npm run package:player`. That writes `dist/` (minified ESM; `index.js` and `react.js` share one chunk) and `types/` (declarations), and typechecks `examples/` against the built package.

## Plain HTML

```html
<div style="width:480px;height:360px;position:relative">
  <img src="poster.svg" alt="Arm" style="position:absolute;inset:0;width:100%;height:100%">
  <canvas id="arm" style="position:absolute;inset:0;width:100%;height:100%"></canvas>
</div>
<script type="module">
  import { AnimationPlayer } from '@riglf/player';
  const player = await AnimationPlayer.load({ canvas: document.getElementById('arm'), src: '/arm.riglf.json', fit: 'contain' });
  player.play('Bend', { loop: true });
  player.crossFade('Raise', { duration: 0.2 });
  player.setBoneRotation('forearm', 15);          // degrees; null returns it to the animation
  const off = player.on('animationEnd', e => console.log(e.clip, e.time));
  // later: off(); player.destroy();
</script>
```

See `examples/html/index.html` for a complete page.

## React

```ts
import { RiglfPlayer } from '@riglf/player/react';

<RiglfPlayer src="/arm.riglf.json" clip="Bend" loop speed={1} fit="contain" poster="/arm-poster.svg"
  label="Arm" style={{ width: 480, height: 360 }}
  onLoad={player => player.on('loop', e => console.log(e))} onError={e => console.error(e)} />
```

The wrapper loads on mount and whenever `src`/`source`/`asset`/`artboard` change. An in-flight load is aborted on change or unmount, and the player is destroyed on unmount (StrictMode-safe). `clip`, `loop`, `speed` and `fit` update the live player. Everything else (crossfade, overrides, events) goes through the `AnimationPlayer` passed to `onLoad`. See `examples/react/main.ts`.

## API

| Member | Behavior |
| --- | --- |
| `AnimationPlayer.load(options)` | Exactly one of `src`, `source` or `asset`. Rejects with `Could not load animation …` or `Invalid animation asset: <path>: …` and draws nothing. Options: `artboard`, `clip` (ID or name), `autoplay` (true), `loop` (true), `speed`, `fit` (`contain`/`cover`/`fill`/`none`), `pixelRatio`, `background` (null = transparent), `reducedMotion` (`'respect'`/`'ignore'`), `signal`. |
| `play(clip?, { loop? })`, `pause()`, `seek(seconds)` | `play` switches clip from time 0 when given. Absolute seconds: loops wrap to `[0,duration)`, play-once clamps. `play(clip)` and `seek` cancel a crossfade. |
| `setClip(clip)` | Selects a clip by ID or name. A different clip starts at time 0 and keeps the current play or pause state. |
| `crossFade(clip, { duration = 0.25, loop? })` | Starts `clip` at time 0 and blends from the current pose over `duration` seconds. The outgoing clip keeps running. An interrupted fade uses the displayed blend as a fixed outgoing pose. Rotations blend in unwrapped radians. When scale signs differ, magnitudes blend and the sign changes at the midpoint. |
| `setBoneOverride(bone, { x?, y?, rotation?, scaleX?, scaleY? } \| null)`, `setBoneRotation(bone, degrees \| null)`, `clearBoneOverrides()` | `bone` is an ID or name. Values are absolute bone-local (rotation in degrees). Omitted properties stay animated. |
| `on(type, handler) → unsubscribe` | `play`, `pause`, `loop`, `animationEnd` (play-once reached its end after any crossfade; playback stops), `crossFadeEnd`, `error`. Handlers receive `{ type, clip, time }`. Handler exceptions go to `reportError` and never break playback. An `error` with no listener is reported. |
| `setSpeed`, `setLoop`, `setFit`, `resize(w?, h?)` | `resize` sets the CSS size when given; size and `devicePixelRatio` changes are otherwise observed. |
| `destroy()` | Idempotent. Stops playback and removes all observers, listeners and subscribers, frees scratch canvases and clears the canvas. Later calls throw. |
| `clips`, `bones`, `clip`, `time`, `duration`, `playing`, `suspended`, `crossFading`, `speed`, `loop`, `fit`, `pixelRatio`, `prefersReducedMotion` | Read-only state. |

**Precedence, per bone property:** bone override > crossfade blend > clip track > rest default. Overrides apply after blending and before skinning, so they affect weighted and rigidly attached art exactly like animation. Artwork tracks cannot be overridden.

**Hidden and offscreen:** when the canvas leaves the viewport (`IntersectionObserver`) or the page is hidden, the clock is suspended. `playing` stays true, `suspended` becomes true, and time does not advance; playback resumes from the same time. A single frame step is capped at 0.1 s, so long tasks do not jump ahead. `seek` and overrides still redraw while suspended.

**Reduced motion:** with `reducedMotion: 'respect'` (the default), `prefers-reduced-motion: reduce` suppresses autoplay; the first frame of the selected clip is drawn statically. Switching the preference on while playing pauses. Explicit `play()`/`crossFade()` calls are the application's decision and still run. `'ignore'` disables both behaviors.

**Poster fallback:** put a static image behind or under the canvas, and hide it once `load` resolves (the HTML example uses `data-ready`). It also covers no-JavaScript and load-failure cases. The React wrapper's `poster` prop does this for you. The fixed-rate SVG baker (step 17) will generate posters; until then, any image works.

Not supported: state machines, data binding, authored clip events, artwork overrides.
