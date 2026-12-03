import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate, formatResult } from '../../apps/web/src/board/calculator.ts';
import { constrainPanel } from '../../apps/web/src/board/panel-geometry.ts';

test('scientific arithmetic, precedence, exponents and implicit multiplication', () => {
  for (const [expression, expected] of [['2+3*4', 14], ['(2+3)*4', 20], ['-2^2', -4], ['2^3^2', 512], ['2^-3', 0.125], ['1e-3 + 2E2', 200.001], ['3(2+1)', 9], ['sqrt(81)+cbrt(-8)', 7], ['5!+abs(-2)', 122], ['100×20%', 20], ['ln(e)+log(100)', 3], ['exp(0)', 1], ['0!', 1]]) assert.equal(calculate(expression), expected, expression);
  assert.equal(calculate('2π'), 2 * Math.PI);
  assert.equal(calculate('Ans*3', 'deg', 7), 21);
  assert.equal(formatResult(calculate('0.1+0.2')), '0.3');
});
test('degree/radian modes and inverse trigonometry', () => {
  assert.ok(Math.abs(calculate('sin(30)') - 0.5) < 1e-12);
  assert.ok(Math.abs(calculate('sin(pi/2)', 'rad') - 1) < 1e-12);
  assert.ok(Math.abs(calculate('asin(0.5)') - 30) < 1e-12);
  assert.ok(Math.abs(calculate('acos(0)', 'rad') - Math.PI / 2) < 1e-12);
  assert.ok(Math.abs(calculate('atan(1)') - 45) < 1e-12);
  assert.equal(calculate('cos(0)'), 1);
});
test('rejects invalid domains, non-finite values, incomplete and excessive input', () => {
  for (const expression of ['', '1/0', '1÷0', 'sqrt(-1)', 'ln(0)', 'acos(2)', 'tan(90)', '171!', '(-1)!', '2.5!', '1e999', '2^1024', '2+', '(3', 'sin 30', '1 2', '('.repeat(70) + '1' + ')'.repeat(70), '1'.repeat(513)]) assert.throws(() => calculate(expression), undefined, expression);
});
test('expressions cannot execute JavaScript, access globals or read object properties', () => {
  for (const expression of ['globalThis', 'process.exit()', 'alert(1)', 'Math.sin(1)', 'constructor(1)', '__proto__', 'sqrt.constructor(1)', '[1][0]', '1;2', '1=2', '`1`']) assert.throws(() => calculate(expression), undefined, expression);
});
test('a moved/resized panel stays reachable on phones, rotation and small windows', () => {
  for (const area of [{ width: 390, height: 796 }, { width: 1280, height: 748 }, { width: 844, height: 342 }, { width: 220, height: 180 }]) {
    const box = constrainPanel({ x: 2000, y: -500, width: 900, height: 1200 }, area);
    assert.ok(box.x >= 8 && box.y >= 8);
    assert.ok(box.x + box.width <= area.width - 8);
    assert.ok(box.y + box.height <= area.height - 8);
  }
});
