import { IDENTITY, multiply, type Affine } from '../math/affine.ts';

const MAX_INPUT = 1_000_000;
const MAX_NUMBERS = 200_000;
const NUMBER = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const LENGTH = /^[ \t\r\n]*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(px|in|cm|mm|q|pt|pc)?[ \t\r\n]*$/i;
const WHITESPACE = /[ \t\r\n]/;
const LETTER = /[a-zA-Z]/;
const UNIT_SCALE: Readonly<Record<string, number>> = {
  px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 96 / 72, pc: 16,
};

/** SVG comma-wsp lists, including sign/dot-separated finite numbers. */
export function parseNumberList(raw: string): number[] {
  if (raw.length > MAX_INPUT) throw new Error(`Number list exceeds ${MAX_INPUT} characters`);
  const values: number[] = [];
  let position = 0;
  while (position < raw.length && WHITESPACE.test(raw[position]!)) position++;
  while (position < raw.length) {
    if (values.length === MAX_NUMBERS) throw new Error(`Number list exceeds ${MAX_NUMBERS} values`);
    NUMBER.lastIndex = position;
    const match = NUMBER.exec(raw);
    if (!match) throw new Error(`Expected a number at offset ${position}`);
    const value = Number(match[0]);
    if (!Number.isFinite(value)) throw new Error(`Nonfinite number at offset ${position}`);
    values.push(value);
    position = NUMBER.lastIndex;
    while (position < raw.length && WHITESPACE.test(raw[position]!)) position++;
    if (raw[position] === ',') {
      position++;
      while (position < raw.length && WHITESPACE.test(raw[position]!)) position++;
      if (position === raw.length) throw new Error('A number list cannot end with a comma');
    }
  }
  return values;
}

/** Resolve absolute SVG lengths at 96dpi; viewport-relative units are unsupported. */
export function parseLength(raw: string): number {
  if (raw.length > MAX_INPUT) throw new Error(`Length exceeds ${MAX_INPUT} characters`);
  const match = LENGTH.exec(raw);
  if (!match) throw new Error('Expected a finite unitless, px, in, cm, mm, q, pt, or pc length (percentages are unsupported)');
  const unit = match[2]?.toLowerCase();
  const value = Number(match[1]) * (unit ? UNIT_SCALE[unit]! : 1);
  if (!Number.isFinite(value)) throw new Error('Length exceeds the finite numeric range');
  return value;
}

/** SVG column-vector order: each authored transform is multiplied on the right. */
export function parseTransform(raw: string): Affine {
  if (raw.length > MAX_INPUT) throw new Error(`Transform exceeds ${MAX_INPUT} characters`);
  let position = 0;
  let count = 0;
  let result: Affine = IDENTITY;
  while (position < raw.length && WHITESPACE.test(raw[position]!)) position++;
  while (position < raw.length) {
    if (++count > 10_000) throw new Error('Transform list exceeds 10000 transforms');
    const start = position;
    while (position < raw.length && LETTER.test(raw[position]!)) position++;
    const name = raw.slice(start, position);
    while (position < raw.length && WHITESPACE.test(raw[position]!)) position++;
    if (!name || raw[position] !== '(') throw new Error(`Expected a transform function at offset ${start}`);
    const argumentsStart = ++position;
    while (position < raw.length && raw[position] !== ')') position++;
    if (position === raw.length) throw new Error(`Unclosed ${name} transform at offset ${start}`);
    const args = parseNumberList(raw.slice(argumentsStart, position));
    position++;
    let local: Affine;
    switch (name) {
      case 'matrix':
        if (args.length !== 6) throw new Error('matrix requires six numbers');
        local = [args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, args[5]!];
        break;
      case 'translate':
        if (args.length !== 1 && args.length !== 2) throw new Error('translate requires one or two numbers');
        local = [1, 0, 0, 1, args[0]!, args[1] ?? 0];
        break;
      case 'scale':
        if (args.length !== 1 && args.length !== 2) throw new Error('scale requires one or two numbers');
        local = [args[0]!, 0, 0, args[1] ?? args[0]!, 0, 0];
        break;
      case 'rotate': {
        if (args.length !== 1 && args.length !== 3) throw new Error('rotate requires an angle and optionally a two-number pivot');
        const angle = (args[0]! % 360) * Math.PI / 180;
        const c = Math.cos(angle), s = Math.sin(angle);
        local = [c, s, -s, c, 0, 0];
        if (args.length === 3) {
          const x = args[1]!, y = args[2]!;
          local = multiply(multiply([1, 0, 0, 1, x, y], local), [1, 0, 0, 1, -x, -y]);
        }
        break;
      }
      case 'skewX':
      case 'skewY': {
        if (args.length !== 1) throw new Error(`${name} requires one angle`);
        const tangent = Math.tan((args[0]! % 180) * Math.PI / 180);
        local = name === 'skewX' ? [1, 0, tangent, 1, 0, 0] : [1, tangent, 0, 1, 0, 0];
        break;
      }
      default:
        throw new Error(`Unsupported transform function ${name}`);
    }
    result = multiply(result, local);
    if (!result.every(Number.isFinite)) throw new Error('Transform exceeds the finite numeric range');
    const separatorStart = position;
    while (position < raw.length && WHITESPACE.test(raw[position]!)) position++;
    if (raw[position] === ',') {
      position++;
      while (position < raw.length && WHITESPACE.test(raw[position]!)) position++;
      if (position === raw.length) throw new Error('A transform list cannot end with a comma');
    } else if (position < raw.length && position === separatorStart) {
      throw new Error(`Expected whitespace or comma between transforms at offset ${position}`);
    }
  }
  return result;
}
