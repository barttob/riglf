export type PathCommand =
  | { type: 'M'; x: number; y: number }
  | { type: 'L'; x: number; y: number }
  | { type: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { type: 'Q'; x1: number; y1: number; x: number; y: number }
  | { type: 'A'; rx: number; ry: number; rotation: number; largeArc: boolean; sweep: boolean; x: number; y: number }
  | { type: 'Z' };

const MAX_INPUT = 1_000_000;
const MAX_COMMANDS = 100_000;
const NUMBER = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const WHITESPACE = /[ \t\r\n]/;
const LETTER = /[a-zA-Z]/;
const COMMAND = /[MmLlHhVvCcSsQqTtAaZz]/;

function finite(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Path coordinate exceeds the finite numeric range');
  return value;
}

/** Parse SVG path grammar without repairing incomplete or invalid segments. */
export function parsePath(d: string): PathCommand[] {
  if (d.length > MAX_INPUT) throw new Error(`Path data exceeds ${MAX_INPUT} characters`);
  const commands: PathCommand[] = [];
  let position = 0;
  let active = '';
  let x = 0, y = 0, startX = 0, startY = 0;
  const skipWhitespace = () => {
    while (position < d.length && WHITESPACE.test(d[position]!)) position++;
  };
  const argumentStart = (allowComma: boolean) => {
    skipWhitespace();
    if (d[position] === ',') {
      if (!allowComma) throw new Error(`Unexpected comma in path at offset ${position}`);
      position++;
      skipWhitespace();
    }
  };
  const number = (allowComma = true): number => {
    argumentStart(allowComma);
    NUMBER.lastIndex = position;
    const match = NUMBER.exec(d);
    if (!match) throw new Error(`Expected a path number at offset ${position}`);
    position = NUMBER.lastIndex;
    return finite(Number(match[0]));
  };
  const flag = (): boolean => {
    argumentStart(true);
    const value = d[position];
    if (value !== '0' && value !== '1') throw new Error(`Expected arc flag 0 or 1 at offset ${position}`);
    position++;
    return value === '1';
  };
  while (true) {
    skipWhitespace();
    if (position === d.length) break;
    const next = d[position]!;
    const explicit = LETTER.test(next);
    if (explicit) {
      if (!COMMAND.test(next)) throw new Error(`Unsupported path command at offset ${position}`);
      active = next;
      position++;
    } else if (!active) {
      throw new Error(`Expected a path command at offset ${position}`);
    }
    if (commands.length === MAX_COMMANDS) throw new Error(`Path exceeds ${MAX_COMMANDS} commands`);
    const type = active.toUpperCase();
    if (commands.length === 0 && type !== 'M') throw new Error('A path must begin with moveto');
    const relative = active !== type;
    const px = (value: number) => finite(value + (relative ? x : 0));
    const py = (value: number) => finite(value + (relative ? y : 0));
    const previous = commands.at(-1);
    let command: PathCommand;
    switch (type) {
      case 'M':
      case 'L':
        command = { type, x: px(number(!explicit)), y: py(number()) };
        if (command.type === 'M') {
          startX = command.x;
          startY = command.y;
          active = relative ? 'l' : 'L';
        }
        break;
      case 'H':
        command = { type: 'L', x: px(number(!explicit)), y };
        break;
      case 'V':
        command = { type: 'L', x, y: py(number(!explicit)) };
        break;
      case 'C':
        command = { type: 'C', x1: px(number(!explicit)), y1: py(number()), x2: px(number()), y2: py(number()), x: px(number()), y: py(number()) };
        break;
      case 'S':
        command = {
          type: 'C',
          x1: previous?.type === 'C' ? finite(x + (x - previous.x2)) : x,
          y1: previous?.type === 'C' ? finite(y + (y - previous.y2)) : y,
          x2: px(number(!explicit)), y2: py(number()), x: px(number()), y: py(number()),
        };
        break;
      case 'Q':
        command = { type: 'Q', x1: px(number(!explicit)), y1: py(number()), x: px(number()), y: py(number()) };
        break;
      case 'T':
        command = {
          type: 'Q',
          x1: previous?.type === 'Q' ? finite(x + (x - previous.x1)) : x,
          y1: previous?.type === 'Q' ? finite(y + (y - previous.y1)) : y,
          x: px(number(!explicit)), y: py(number()),
        };
        break;
      case 'A': {
        const rx = number(!explicit), ry = number(), rotation = number();
        if (rx < 0 || ry < 0) throw new Error('Arc radii must be nonnegative');
        command = { type: 'A', rx, ry, rotation, largeArc: flag(), sweep: flag(), x: px(number()), y: py(number()) };
        break;
      }
      case 'Z':
        command = { type: 'Z' };
        x = startX;
        y = startY;
        active = '';
        break;
      default:
        throw new Error(`Expected a path command at offset ${position}`);
    }
    commands.push(command);
    if (command.type !== 'Z') {
      x = command.x;
      y = command.y;
    }
  }
  return commands;
}

/** Only canonical numeric path data is emitted; original markup is never reused. */
export function pathData(commands: readonly PathCommand[]): string {
  if (commands.length > MAX_COMMANDS) throw new Error(`Path exceeds ${MAX_COMMANDS} commands`);
  const n = (value: number) => String(finite(value));
  return commands.map(command => {
    switch (command.type) {
      case 'M':
      case 'L': return `${command.type} ${n(command.x)} ${n(command.y)}`;
      case 'C': return `C ${n(command.x1)} ${n(command.y1)} ${n(command.x2)} ${n(command.y2)} ${n(command.x)} ${n(command.y)}`;
      case 'Q': return `Q ${n(command.x1)} ${n(command.y1)} ${n(command.x)} ${n(command.y)}`;
      case 'A':
        if (command.rx < 0 || command.ry < 0 || typeof command.largeArc !== 'boolean' || typeof command.sweep !== 'boolean') {
          throw new Error('Invalid arc radii or flags');
        }
        return `A ${n(command.rx)} ${n(command.ry)} ${n(command.rotation)} ${command.largeArc ? 1 : 0} ${command.sweep ? 1 : 0} ${n(command.x)} ${n(command.y)}`;
      case 'Z': return 'Z';
      default: throw new Error('Unknown normalized path command');
    }
  }).join(' ');
}
