import { createElement, useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { AnimationPlayer, type Fit, type PlayerOptions } from './player.ts';

export interface RiglfPlayerProps extends Omit<PlayerOptions, 'canvas' | 'signal'> {
  readonly className?: string;
  readonly style?: CSSProperties;
  /** Accessible name of the canvas. */
  readonly label?: string;
  /** Static image (e.g. the step-17 baked poster) shown until the first frame and when loading fails. */
  readonly poster?: string;
  /** Receives the live player for the full imperative API (crossFade, overrides, `on`). Not called after unmount. */
  readonly onLoad?: (player: AnimationPlayer) => void;
  readonly onError?: (error: Error) => void;
}

/** Thin wrapper: loads on mount or source change, destroys on unmount; `clip`, `loop`, `speed` and `fit` update live. */
export function RiglfPlayer(props: RiglfPlayerProps): ReactElement {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [player, setPlayer] = useState<AnimationPlayer | null>(null);
  const [failed, setFailed] = useState(false);
  const callbacks = useRef(props);
  callbacks.current = props;
  const { src, source, asset, artboard } = props;

  useEffect(() => {
    const controller = new AbortController();
    let loaded: AnimationPlayer | null = null;
    setFailed(false);
    const { className: _c, style: _s, label: _l, poster: _p, onLoad: _o, onError: _e, ...options } = callbacks.current;
    AnimationPlayer.load({ ...options, canvas: canvas.current!, signal: controller.signal }).then(next => {
      if (controller.signal.aborted) { next.destroy(); return; }
      loaded = next;
      setPlayer(next);
      next.on('error', event => callbacks.current.onError?.(event.error));
      callbacks.current.onLoad?.(next);
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      setFailed(true);
      callbacks.current.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
    return () => { controller.abort(); loaded?.destroy(); setPlayer(null); };
  }, [src, source, asset, artboard]);

  const { clip, loop, speed, fit } = props;
  useEffect(() => {
    if (!player || clip === undefined) return;
    try { player.setClip(clip); }
    catch (error) { callbacks.current.onError?.(error instanceof Error ? error : new Error(String(error))); }
  }, [player, clip]);
  useEffect(() => { if (player && loop !== undefined && player.loop !== loop) player.setLoop(loop); }, [player, loop]);
  useEffect(() => { if (player && speed !== undefined) player.setSpeed(speed); }, [player, speed]);
  useEffect(() => { if (player && fit !== undefined) player.setFit(fit as Fit); }, [player, fit]);

  const showPoster = props.poster !== undefined && (player === null || failed);
  return createElement('span', { className: props.className, style: { display: 'inline-block', position: 'relative', ...props.style } },
    createElement('canvas', { ref: canvas, role: 'img', 'aria-label': props.label ?? 'Animation',
      style: { display: 'block', width: '100%', height: '100%', visibility: showPoster ? 'hidden' : 'visible' } }),
    showPoster ? createElement('img', { src: props.poster, alt: props.label ?? '',
      style: { position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: props.fit === 'cover' ? 'cover' : props.fit === 'fill' ? 'fill' : 'contain' } }) : null);
}
