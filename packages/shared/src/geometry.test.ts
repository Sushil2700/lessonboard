import { describe, expect, it } from 'vitest';
import type { BoardElement } from './index.js';
import { compareZ, nextZ, touches, transformElement } from './geometry.js';
const stroke: BoardElement = { id: 'a', authorId: 'user', createdAt: '2026-10-09T00:00:00Z', z: 'a0', type: 'stroke', tool: 'pen', colour: '#17181a', size: 3, points: [0, 50, .3, 100, 50, .8] };
describe('whiteboard geometry', () => {
  it('erases crossed segments even when all four endpoints are distant', () => {
    expect(touches(stroke, { x: 50, y: 0 }, { x: 50, y: 100 }, 2)).toBe(true);
    expect(touches(stroke, { x: 0, y: 60 }, { x: 100, y: 60 }, 2)).toBe(false);
    expect(touches(stroke, { x: 50, y: 50 }, { x: 50, y: 50 }, 2)).toBe(true);
  });
  it('keeps appended ordering keys short and sorts concurrent ties deterministically', () => {
    let previous = nextZ('UUUU'); expect(previous > 'UUUU').toBe(true);
    for (let i = 0; i < 10_000; i++) { const key = nextZ(previous); expect(key > previous).toBe(true); previous = key; }
    expect(previous.length).toBeLessThan(8);
    expect(compareZ({ ...stroke, z: 'aZ' }, { ...stroke, z: 'aa' })).toBeLessThan(0);
    expect(compareZ(stroke, { ...stroke, id: 'b' })).toBeLessThan(0);
  });
  it('erases shape outlines without hitting their empty interiors or bounding-box corners', () => {
    const shape: BoardElement = { ...stroke, type: 'shape', kind: 'rect', x: 0, y: 0, w: 100, h: 100, size: 4 };
    for (const kind of ['rect', 'ellipse'] as const) {
      expect(touches({ ...shape, kind }, { x: 40, y: 50 }, { x: 60, y: 50 }, 3)).toBe(false);
      expect(touches({ ...shape, kind }, { x: 90, y: 50 }, { x: 110, y: 50 }, 3)).toBe(true);
    }
    expect(touches({ ...shape, kind: 'ellipse' }, { x: 0, y: 0 }, { x: 5, y: 5 }, 3)).toBe(false);
    expect(touches({ ...shape, kind: 'line' }, { x: 0, y: 100 }, { x: 5, y: 95 }, 3)).toBe(false);
    expect(touches({ ...shape, kind: 'line' }, { x: 30, y: 60 }, { x: 70, y: 40 }, 3)).toBe(true);
  });
  it('transforms stroke coordinates without changing measured pressure', () => {
    const moved = transformElement(stroke, 10, -20, 2, 3);
    expect(moved.type === 'stroke' && moved.points).toEqual([10, 130, .3, 210, 130, .8]);
  });
});
