/** Bounded expression parser. Never executes JavaScript or accepts property access. */
export type AngleMode = 'deg' | 'rad';
export const MAX_EXPRESSION = 512;
export const HISTORY_LIMIT = 40;
export function calculate(source: string, mode: AngleMode = 'deg', answer = 0): number {
  if (!source.trim()) throw new Error('Enter an expression');
  if (source.length > MAX_EXPRESSION) throw new Error('Expression is too long');
  const input = source.replaceAll('×', '*').replaceAll('÷', '/').replaceAll('−', '-').replaceAll('π', 'pi').replaceAll('√', 'sqrt');
  const tokens = input.match(/(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|[a-zA-Z]+|[^\s]/g) ?? [];
  let index = 0, depth = 0;
  const peek = () => tokens[index], take = () => tokens[index++];
  const finite = (value: number) => { if (!Number.isFinite(value)) throw new Error('Result is undefined or out of range'); return Object.is(value, -0) ? 0 : value; };
  const angle = (x: number) => mode === 'deg' ? x * Math.PI / 180 : x;
  const inverse = (x: number) => mode === 'deg' ? x * 180 / Math.PI : x;
  const functions: Record<string, (x: number) => number> = {
    sin: x => Math.sin(angle(x)), cos: x => Math.cos(angle(x)), tan: x => { if (Math.abs(Math.cos(angle(x))) < 1e-14) throw new Error('Tangent is undefined at this angle'); return Math.tan(angle(x)); },
    asin: x => inverse(Math.asin(x)), acos: x => inverse(Math.acos(x)), atan: x => inverse(Math.atan(x)),
    sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, ln: Math.log, log: Math.log10, exp: Math.exp,
  };
  const constants: Record<string, number> = { pi: Math.PI, e: Math.E, ans: answer };
  function primary(): number {
    if (++depth > 64) throw new Error('Expression is too deeply nested');
    const token = take()?.toLowerCase(); let value: number;
    if (token === '(') { value = sum(); if (take() !== ')') throw new Error('Close the parentheses'); }
    else if (token && /^(?:\d|\.)/.test(token)) value = finite(Number(token));
    else if (token && Object.hasOwn(constants, token)) value = constants[token]!;
    else if (token && Object.hasOwn(functions, token)) { if (take() !== '(') throw new Error(`Use ${token}(…)`); value = functions[token]!(sum()); if (take() !== ')') throw new Error('Close the parentheses'); }
    else throw new Error(token ? `Unexpected “${token}”` : 'Complete the expression');
    while (peek() === '!' || peek() === '%') {
      if (take() === '%') value /= 100;
      else { if (!Number.isInteger(value) || value < 0 || value > 170) throw new Error('Factorial needs an integer from 0 to 170'); let factorial = 1; for (let n = 2; n <= value; n++) factorial *= n; value = factorial; }
    }
    depth--; return finite(value);
  }
  function power(): number { const left = primary(); return peek() === '^' ? (take(), finite(left ** unary())) : left; }
  function unary(): number {
    // Count signs iteratively to bound stack depth for untrusted input.
    let sign = 1; while (peek() === '+' || peek() === '-') if (take() === '-') sign *= -1;
    return finite(sign * power());
  }
  function product(): number {
    let value = unary();
    while (true) {
      const token = peek();
      if (token === '*' || token === '/') { take(); const right = unary(); if (token === '/' && right === 0) throw new Error('Cannot divide by zero'); value = finite(token === '*' ? value * right : value / right); }
      else if (token === '(' || (token && /^[a-zA-Z]/.test(token))) value = finite(value * unary());
      else return value;
    }
  }
  function sum(): number { let value = product(); while (peek() === '+' || peek() === '-') { const op = take(), right = product(); value = finite(op === '+' ? value + right : value - right); } return value; }
  const result = sum(); if (index !== tokens.length) throw new Error(`Unexpected “${peek()}”`); return finite(result);
}
export function formatResult(value: number) { return Number(value.toPrecision(12)).toString(); }
