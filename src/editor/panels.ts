/** Editor-only layout state. Pointer and keyboard resizing never change artwork. */
export function installPanelResizers(workspace: HTMLElement,left: HTMLElement,right: HTMLElement,
  leftSeparator: HTMLElement,rightSeparator: HTMLElement): () => void {
  const abort = new AbortController();
  const signal = abort.signal;
  const theme = getComputedStyle(workspace);
  const metric = (name: string) => {
    const value = Number.parseFloat(theme.getPropertyValue(name));
    if (!Number.isFinite(value) || value <= 0) throw new Error('Missing positive pixel theme token '+name);
    return value;
  };
  const minLeft = metric('--layers-min-width'),maxLeft = metric('--layers-max-width');
  const minRight = metric('--inspector-min-width'),maxRight = metric('--inspector-max-width');
  const separatorWidth = metric('--separator-width'),stageMin = metric('--stage-min-width');
  const resizeStep = metric('--panel-resize-step');
  let widths = {left:left.getBoundingClientRect().width,right:right.getBoundingClientRect().width};
  let drag: {element:HTMLElement;pointer:number;start:number;left:number;right:number} | null = null;
  const clamp = (value: number,min: number,max: number) => Math.min(max,Math.max(min,value));
  const budget = () => Math.max(minLeft+minRight,workspace.clientWidth-2*separatorWidth-stageMin);
  function update(l: number,r: number): void {
    l = clamp(l,minLeft,maxLeft); r = clamp(r,minRight,maxRight);
    if (l+r > budget()) { r = Math.max(minRight,budget()-l); l = Math.max(minLeft,budget()-r); }
    widths = {left:l,right:r};
    workspace.style.setProperty('--layers-width',l+'px');
    workspace.style.setProperty('--inspector-width',r+'px');
    for (const [separator,value,min,max] of [
      [leftSeparator,l,minLeft,Math.min(maxLeft,budget()-r)],
      [rightSeparator,r,minRight,Math.min(maxRight,budget()-l)],
    ] as const) {
      separator.setAttribute('aria-valuemin',String(min));
      separator.setAttribute('aria-valuemax',String(max));
      separator.setAttribute('aria-valuenow',String(Math.round(value)));
      separator.setAttribute('aria-valuetext',Math.round(value)+' pixels');
    }
  }
  function stop(): void {
    const previous = drag; drag = null;
    document.body.classList.remove('resizing');
    if (previous?.element.hasPointerCapture(previous.pointer)) previous.element.releasePointerCapture(previous.pointer);
  }
  for (const [separator,side] of [[leftSeparator,'left'],[rightSeparator,'right']] as const) {
    separator.addEventListener('pointerdown',event => {
      if (event.button !== 0) return;
      event.preventDefault(); separator.focus();
      drag = {element:separator,pointer:event.pointerId,start:event.clientX,...widths};
      separator.setPointerCapture(event.pointerId);
      document.body.classList.add('resizing');
    },{signal});
    separator.addEventListener('pointermove',event => {
      if (!drag || drag.pointer !== event.pointerId) return;
      const delta = event.clientX-drag.start;
      if (side === 'left') update(clamp(drag.left+delta,minLeft,Math.min(maxLeft,budget()-drag.right)),drag.right);
      else update(drag.left,clamp(drag.right-delta,minRight,Math.min(maxRight,budget()-drag.left)));
    },{signal});
    separator.addEventListener('pointerup',stop,{signal});
    separator.addEventListener('pointercancel',stop,{signal});
    separator.addEventListener('lostpointercapture',stop,{signal});
    separator.addEventListener('keydown',event => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const step = event.shiftKey ? resizeStep*2 : resizeStep;
      const current = side === 'left' ? widths.left : widths.right;
      const min = side === 'left' ? minLeft : minRight;
      const max = side === 'left' ? Math.min(maxLeft,budget()-widths.right) : Math.min(maxRight,budget()-widths.left);
      const direction = event.key === 'ArrowRight' ? 1 : -1;
      const value = event.key === 'Home' ? min : event.key === 'End' ? max
        : clamp(current+direction*step*(side === 'left' ? 1 : -1),min,max);
      if (side === 'left') update(value,widths.right); else update(widths.left,value);
    },{signal});
  }
  window.addEventListener('blur',stop,{signal});
  const observer = new ResizeObserver(() => update(widths.left,widths.right));
  observer.observe(workspace); update(widths.left,widths.right);
  return () => { stop(); abort.abort(); observer.disconnect(); };
}
