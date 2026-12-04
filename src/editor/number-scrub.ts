interface NumberScrub {
  readonly input: HTMLInputElement;
  readonly pointerId: number;
  readonly startY: number;
  readonly original: string;
  readonly start: number;
  readonly step: number;
  readonly continuous: boolean;
  readonly min: number;
  readonly max: number;
  lastY: number;
  units: number;
  active: boolean;
}

const SCRUB_THRESHOLD = 4;
const PIXELS_PER_STEP = 2;

function bound(value: string, fallback: number): number {
  const parsed = Number(value);
  return value.trim() && Number.isFinite(parsed) ? parsed : fallback;
}

/** Adds drag-up/down editing without replacing normal click-to-type or field gestures. */
export function installNumberScrubbing(root: Document | HTMLElement = document): () => void {
  const owner = root instanceof Document ? root : root.ownerDocument;
  const view = owner.defaultView;
  if (!view) return () => {};
  const abort = new AbortController(), { signal } = abort;
  let scrub: NumberScrub | null = null;
  let suppressClick: HTMLInputElement | null = null;

  const eligible = (input: HTMLInputElement): boolean => input.type === 'number'
    && !input.matches(':disabled') && !input.readOnly
    && !input.closest('[data-number-scrub="false"]')
    // The playhead has its own timeline interaction; never hijack native range controls.
    && input.id !== 'timeline-frame';

  const finish = (cancel: boolean): void => {
    const current = scrub;
    if (!current) return;
    scrub = null;
    if (!current.active) return;
    const { input } = current;
    owner.documentElement.classList.remove('number-scrubbing');
    suppressClick = input;
    if (input.hasPointerCapture(current.pointerId)) input.releasePointerCapture(current.pointerId);
    const preventCancelledChange = (event: Event): void => {
      if (event.target === input) event.stopImmediatePropagation();
    };
    // A value typed before dragging can otherwise emit a native change during blur.
    if (cancel) owner.addEventListener('change', preventCancelledChange, true);
    if (cancel) {
      if (input.value !== current.original) {
        input.value = current.original;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      // Field handlers own the document snapshot. Restoring a displayed value alone would
      // otherwise commit a no-op preview instead of cancelling an existing edit gesture.
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    } else if (input.value !== current.original) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    input.blur();
    if (cancel) owner.removeEventListener('change', preventCancelledChange, true);
  };

  root.addEventListener('pointerdown', event => {
    const pointer = event as PointerEvent;
    suppressClick = null;
    if (scrub || !pointer.isPrimary || pointer.button !== 0 || pointer.ctrlKey || pointer.metaKey || pointer.altKey) return;
    const input = pointer.target;
    if (!(input instanceof HTMLInputElement) || !eligible(input)) return;
    const min = bound(input.min, -Infinity), max = bound(input.max, Infinity);
    const value = input.valueAsNumber;
    // data-scrub-step overrides the validation step; free-form fields scale with the value's magnitude.
    const declared = input.dataset.scrubStep ?? input.step;
    const step = declared === 'any' || !declared.trim()
      ? (Number.isFinite(value) && value !== 0 ? 10 ** (Math.floor(Math.log10(Math.abs(value))) - 1) : 0.1)
      : bound(declared, 1);
    if (min > max) return;
    scrub = {
      input, pointerId: pointer.pointerId, startY: pointer.clientY, lastY: pointer.clientY,
      original: input.value, start: Number.isFinite(value) ? value : Math.max(min, Math.min(max, 0)),
      step: step > 0 ? step : 1,
      continuous: declared === 'any', min, max, units: 0, active: false,
    };
    // Leave the down event untouched: a click must still focus, place the caret and type.
  }, { signal });

  view.addEventListener('pointermove', event => {
    const current = scrub;
    if (!current || event.pointerId !== current.pointerId) return;
    if (!current.input.isConnected || !eligible(current.input)) { finish(true); return; }
    if (!current.active) {
      if (Math.abs(event.clientY - current.startY) < SCRUB_THRESHOLD) return;
      current.active = true;
      current.input.focus({ preventScroll: true });
      current.input.setPointerCapture(current.pointerId);
      owner.documentElement.classList.add('number-scrubbing');
    }
    event.preventDefault();
    const previousUnits = current.units;
    current.units += (current.lastY - event.clientY) / PIXELS_PER_STEP * (event.shiftKey ? 0.1 : event.ctrlKey || event.metaKey ? 10 : 1);
    current.lastY = event.clientY;
    // Shift slows the drag tenfold and Ctrl / Cmd speeds it up tenfold, keeping the step size.
    const units = current.continuous ? current.units : Math.trunc(current.units);
    const next = Math.max(current.min, Math.min(current.max, current.start + units * current.step));
    if (!Number.isFinite(next)) { current.units = previousUnits; return; }
    // Discard overshoot at limits so reversing immediately moves away from the bound.
    if (next === current.min || next === current.max) current.units = (next - current.start) / current.step;
    const value = String(Number(next.toPrecision(15)));
    if (current.input.value === value) return;
    current.input.value = value;
    current.input.dispatchEvent(new Event('input', { bubbles: true }));
  }, { signal, passive: false });

  view.addEventListener('pointerup', event => {
    if (scrub?.pointerId === event.pointerId) finish(false);
  }, { signal });
  view.addEventListener('pointercancel', event => {
    if (scrub?.pointerId === event.pointerId) finish(true);
  }, { signal });
  owner.addEventListener('lostpointercapture', event => {
    if (scrub?.active && scrub.pointerId === event.pointerId) finish(true);
  }, { signal });
  view.addEventListener('keydown', event => {
    if (!scrub?.active || (event.key !== 'Escape' && event.key !== 'Enter')) return;
    event.preventDefault(); event.stopImmediatePropagation();
    finish(event.key === 'Escape');
  }, { signal, capture: true });
  owner.addEventListener('blur', event => {
    if (scrub?.active && event.target === scrub.input) finish(true);
  }, { signal, capture: true });
  view.addEventListener('blur', event => { if (event.target === view) finish(true); }, { signal, capture: true });
  owner.addEventListener('visibilitychange', () => { if (owner.hidden) finish(true); }, { signal });
  owner.addEventListener('click', event => {
    const input = suppressClick;
    suppressClick = null;
    if (event.target !== input) return;
    event.preventDefault(); event.stopImmediatePropagation();
  }, { signal, capture: true });

  return () => { finish(true); abort.abort(); };
}
