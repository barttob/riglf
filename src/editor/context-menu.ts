/** Plain-DOM context menu: a top-layer popover (so it also stacks above open modal dialogs) with menu semantics,
 * keyboard navigation and one level of submenus. It never edits documents itself; items carry callbacks. */
export interface MenuAction {
  readonly label: string;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly danger?: boolean;
  /** Renders a checkbox-style item (aria-checked). */
  readonly checked?: boolean;
  readonly run?: () => void;
  readonly submenu?: readonly MenuEntry[];
}
export type MenuEntry = MenuAction | 'separator';

const EDGE = 4;

export class ContextMenu {
  private readonly root: HTMLDivElement;
  private sub: HTMLDivElement | null = null;
  private returnFocus: HTMLElement | null = null;
  private readonly controller = new AbortController();

  private readonly document: Document;

  constructor(document: Document) {
    this.document = document;
    this.root = this.panel();
    document.body.append(this.root);
    const signal = this.controller.signal, window = document.defaultView!;
    // Any outside press, wheel, resize or focus loss dismisses the menu, like native menus.
    document.addEventListener('pointerdown', event => { if (this.isOpen && !this.contains(event.target)) this.close(false); }, { capture: true, signal });
    window.addEventListener('blur', () => this.close(false), { signal });
    window.addEventListener('resize', () => this.close(false), { signal });
    // Wheel rather than scroll: selection changes may scroll panels programmatically right after the menu opens.
    document.addEventListener('wheel', event => { if (this.isOpen && !this.contains(event.target)) this.close(false); }, { capture: true, passive: true, signal });
  }

  get isOpen(): boolean { return this.root.matches(':popover-open'); }
  get element(): HTMLElement { return this.root; }

  /** Opens at viewport point (x, y), clamped inside the window. `host` must be the open modal dialog when the target is
   * inside one: everything outside a modal dialog is inert, so the menu is mounted there. */
  open(x: number, y: number, entries: readonly MenuEntry[], returnFocus: HTMLElement | null = null, host: HTMLElement = this.document.body): void {
    this.close(false);
    if (!entries.some(entry => entry !== 'separator')) return;
    this.returnFocus = returnFocus ?? (this.document.activeElement instanceof HTMLElement ? this.document.activeElement : null);
    if (this.root.parentElement !== host) host.append(this.root);
    this.fill(this.root, entries);
    this.root.showPopover();
    this.place(this.root, x, y);
    this.items(this.root)[0]?.focus({ preventScroll: true });
  }

  close(restoreFocus = true): void {
    this.closeSub();
    if (this.isOpen) this.root.hidePopover();
    if (restoreFocus) this.returnFocus?.focus({ preventScroll: true });
    this.returnFocus = null;
  }

  dispose(): void {
    this.close(false);
    this.controller.abort();
    this.root.remove();
  }

  private contains(target: EventTarget | null): boolean {
    return target instanceof Node && (this.root.contains(target) || !!this.sub?.contains(target));
  }

  private panel(): HTMLDivElement {
    const panel = this.document.createElement('div');
    panel.className = 'context-menu';
    panel.setAttribute('role', 'menu');
    panel.popover = 'manual';
    panel.addEventListener('contextmenu', event => event.preventDefault());
    // Stop every key here: editor shortcuts (Delete, V, …) must not act on the document behind the menu.
    panel.addEventListener('keydown', event => { event.stopPropagation(); this.key(event, panel); });
    return panel;
  }

  private fill(panel: HTMLDivElement, entries: readonly MenuEntry[]): void {
    const nodes: HTMLElement[] = [];
    entries.forEach((entry, index) => {
      if (entry === 'separator') {
        // Collapse leading, trailing and doubled separators produced by conditional item lists.
        const previous = entries[index - 1], next = entries.slice(index + 1).find(candidate => candidate !== 'separator');
        if (index === 0 || previous === 'separator' || next === undefined) return;
        const line = this.document.createElement('div');
        line.className = 'context-menu-separator'; line.setAttribute('role', 'separator');
        nodes.push(line);
        return;
      }
      const item = this.document.createElement('button');
      item.type = 'button'; item.className = 'context-menu-item' + (entry.danger ? ' danger' : '');
      item.setAttribute('role', entry.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
      if (entry.checked !== undefined) item.setAttribute('aria-checked', String(entry.checked));
      item.tabIndex = -1;
      item.disabled = !!entry.disabled || (!entry.run && !entry.submenu?.length);
      const check = this.document.createElement('span'); check.className = 'context-menu-check'; check.textContent = entry.checked ? '✓' : '';
      const label = this.document.createElement('span'); label.className = 'context-menu-label'; label.textContent = entry.label;
      const hint = this.document.createElement('span'); hint.className = 'context-menu-shortcut';
      hint.textContent = entry.submenu ? '›' : entry.shortcut ?? '';
      item.append(check, label, hint);
      if (entry.submenu) {
        item.setAttribute('aria-haspopup', 'menu'); item.setAttribute('aria-expanded', 'false');
        item.addEventListener('click', () => this.openSub(item, entry.submenu!, true));
        item.addEventListener('pointerenter', () => { if (!item.disabled) this.openSub(item, entry.submenu!, false); });
      } else {
        if (panel === this.root) item.addEventListener('pointerenter', () => this.closeSub());
        item.addEventListener('click', () => {
          if (item.disabled) return;
          // Restore focus first so the action sees the editor's normal focus, then run it.
          this.close(true);
          entry.run!();
        });
      }
      item.addEventListener('pointermove', () => { if (!item.disabled) item.focus({ preventScroll: true }); });
      nodes.push(item);
    });
    panel.replaceChildren(...nodes);
  }

  private openSub(owner: HTMLButtonElement, entries: readonly MenuEntry[], focus: boolean): void {
    if (this.sub?.dataset.owner === owner.textContent) { if (focus) this.items(this.sub)[0]?.focus({ preventScroll: true }); return; }
    this.closeSub();
    const sub = this.panel();
    sub.dataset.owner = owner.textContent ?? '';
    this.fill(sub, entries);
    this.root.parentElement!.append(sub);
    sub.showPopover();
    const box = owner.getBoundingClientRect();
    this.place(sub, box.right - 2, box.top - EDGE, box.left + 2);
    owner.setAttribute('aria-expanded', 'true');
    this.sub = sub;
    if (focus) this.items(sub)[0]?.focus({ preventScroll: true });
  }

  private closeSub(): void {
    if (!this.sub) return;
    for (const owner of this.root.querySelectorAll('[aria-expanded="true"]')) owner.setAttribute('aria-expanded', 'false');
    this.sub.remove();
    this.sub = null;
  }

  /** Places the panel at (x, y); flips left of `flipX` (or of x) and upward when it would leave the viewport. */
  private place(panel: HTMLDivElement, x: number, y: number, flipX = x): void {
    const window = this.document.defaultView!, box = panel.getBoundingClientRect();
    const left = x + box.width + EDGE > window.innerWidth ? Math.max(EDGE, flipX - box.width) : x;
    const top = y + box.height + EDGE > window.innerHeight ? Math.max(EDGE, window.innerHeight - box.height - EDGE) : y;
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  }

  private items(panel: HTMLElement): HTMLButtonElement[] {
    return Array.from(panel.querySelectorAll<HTMLButtonElement>('.context-menu-item:not(:disabled)'));
  }

  private key(event: KeyboardEvent, panel: HTMLDivElement): void {
    const items = this.items(panel), index = items.indexOf(this.document.activeElement as HTMLButtonElement);
    const move = (next: number): void => { items[(next + items.length) % items.length]?.focus({ preventScroll: true }); };
    switch (event.key) {
      case 'ArrowDown': event.preventDefault(); move(index + 1); break;
      case 'ArrowUp': event.preventDefault(); move(index < 0 ? items.length - 1 : index - 1); break;
      case 'Home': event.preventDefault(); move(0); break;
      case 'End': event.preventDefault(); move(items.length - 1); break;
      case 'ArrowRight': {
        const owner = items[index];
        if (owner?.getAttribute('aria-haspopup') === 'menu') { event.preventDefault(); owner.click(); }
        break;
      }
      case 'ArrowLeft':
        if (panel !== this.root) {
          event.preventDefault();
          const owner = this.root.querySelector<HTMLButtonElement>('[aria-expanded="true"]');
          this.closeSub(); owner?.focus({ preventScroll: true });
        }
        break;
      case 'Escape':
        event.preventDefault();
        if (panel !== this.root) {
          const owner = this.root.querySelector<HTMLButtonElement>('[aria-expanded="true"]');
          this.closeSub(); owner?.focus({ preventScroll: true });
        } else this.close(true);
        break;
      case 'Tab': event.preventDefault(); this.close(true); break;
      default: {
        // Type-ahead: the first letter jumps to the next matching item.
        if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
        const letter = event.key.toLowerCase();
        const order = [...items.slice(index + 1), ...items.slice(0, index + 1)];
        order.find(item => item.querySelector('.context-menu-label')?.textContent?.toLowerCase().startsWith(letter))?.focus({ preventScroll: true });
      }
    }
  }
}
