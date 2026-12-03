import { getStroke } from 'perfect-freehand';
import { generateKeyBetween } from 'fractional-indexing';
import type { BoardElement } from './index.js';
export type Point = [number, number, number];
export type XY = { x: number; y: number };
export type Bounds = XY & { width: number; height: number };
export const unpack = (flat: number[]): Point[] => Array.from({ length: flat.length / 3 }, (_, i) => [flat[i * 3]!, flat[i * 3 + 1]!, flat[i * 3 + 2]!] as Point);
export const flatten = (points: Point[]) => points.flatMap(p => p.map(v => Math.round(v * 100) / 100));
export function strokePath(points: Point[], size: number, simulatePressure: boolean, complete = true) {
  const outline = getStroke(points, { size, thinning: .5, smoothing: .5, streamline: .3, simulatePressure, last: complete });
  if (!outline.length) return '';
  const first = outline[0]!;
  let path = `M${first[0]},${first[1]} Q`;
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i]!, b = outline[(i + 1) % outline.length]!;
    path += `${a[0]},${a[1]} ${(a[0]! + b[0]!) / 2},${(a[1]! + b[1]!) / 2} `;
  }
  return `${path}Z`;
}
export function bounds(element: BoardElement): Bounds {
  if (element.type === 'stroke') {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (let i = 0; i < element.points.length; i += 3) { const x = element.points[i]!, y = element.points[i + 1]!; left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y); }
    if (!Number.isFinite(left)) return { x: 0, y: 0, width: 0, height: 0 };
    return { x: left - element.size, y: top - element.size, width: right - left + element.size * 2, height: bottom - top + element.size * 2 };
  }
  if (element.type === 'text') return { x: element.x, y: element.y, width: element.width, height: Math.max(1, element.text.split('\n').length) * element.fontSize * 1.4 };
  return { x: Math.min(element.x, element.x + element.w), y: Math.min(element.y, element.y + element.h), width: Math.abs(element.w), height: Math.abs(element.h) };
}
export const intersects = (a: Bounds, b: Bounds) => a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;
export function segmentDistance(p: XY, a: XY, b: XY) {
  const dx = b.x - a.x, dy = b.y - a.y, length = dx * dx + dy * dy;
  const t = length ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
function segmentsTouch(a: XY, b: XY, c: XY, d: XY, radius: number) {
  const cross = (a: XY, b: XY, c: XY) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return true;
  return Math.min(segmentDistance(a, c, d), segmentDistance(b, c, d), segmentDistance(c, a, b), segmentDistance(d, a, b)) <= radius;
}
export function touches(element: BoardElement, from: XY, to: XY, radius: number) {
  const b = bounds(element), padding = element.type === 'shape' ? element.size / 2 : 0;
  const margin = padding + (element.type === 'shape' && element.kind === 'arrow' ? element.size * 3 : 0);
  const sweep = { x: Math.min(from.x, to.x) - radius, y: Math.min(from.y, to.y) - radius, width: Math.abs(to.x - from.x) + radius * 2, height: Math.abs(to.y - from.y) + radius * 2 };
  if (!intersects({ x: b.x - margin, y: b.y - margin, width: b.width + margin * 2, height: b.height + margin * 2 }, sweep)) return false;
  const edge = (a: XY, b: XY) => segmentsTouch(from, to, a, b, radius + padding);
  if (element.type === 'shape' && (element.kind === 'line' || element.kind === 'arrow')) {
    const end = { x: element.x + element.w, y: element.y + element.h };
    if (edge(element, end)) return true;
    if (element.kind === 'line') return false;
    const angle = Math.atan2(element.h, element.w), length = element.size * 3, halfWidth = length / 2;
    return [-1, 1].some(sign => edge(end, { x: end.x - Math.cos(angle) * length + sign * Math.sin(angle) * halfWidth, y: end.y - Math.sin(angle) * length - sign * Math.cos(angle) * halfWidth }));
  }
  if (element.type === 'shape' && element.kind === 'ellipse') {
    // Follow the outline: passing through a hollow shape must not erase it.
    const rx = b.width / 2, ry = b.height / 2, steps = Math.min(256, Math.max(24, Math.ceil(Math.PI * Math.hypot(rx, ry) / Math.max(1, radius + padding))));
    const point = (i: number) => ({ x: b.x + rx + rx * Math.cos(i * 2 * Math.PI / steps), y: b.y + ry + ry * Math.sin(i * 2 * Math.PI / steps) });
    for (let i = 0; i < steps; i++) if (edge(point(i), point(i + 1))) return true;
    return false;
  }
  if (element.type !== 'stroke') {
    const corners = [{ x: b.x, y: b.y }, { x: b.x + b.width, y: b.y }, { x: b.x + b.width, y: b.y + b.height }, { x: b.x, y: b.y + b.height }];
    if (corners.some((point, i) => edge(point, corners[(i + 1) % 4]!))) return true;
    return element.type !== 'shape' && [from, to].some(p => p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height);
  }
  const pts = unpack(element.points), threshold = radius + element.size / 2;
  for (let i = 0; i < pts.length; i++) {
    const p = { x: pts[i]![0], y: pts[i]![1] };
    if (segmentDistance(p, from, to) <= threshold) return true;
    if (i && segmentsTouch(from, to, { x: pts[i - 1]![0], y: pts[i - 1]![1] }, p, threshold)) return true;
  }
  return false;
}
export function transformElement(e: BoardElement, dx: number, dy: number, sx: number, sy: number): BoardElement {
  if (e.type === 'stroke') return { ...e, points: flatten(unpack(e.points).map(([x, y, p]) => [x * sx + dx, y * sy + dy, p])), size: e.size * Math.sqrt(Math.abs(sx * sy)) };
  if (e.type === 'text') return { ...e, x: dx, y: dy, width: e.width * sx, fontSize: e.fontSize * sy };
  return { ...e, x: dx, y: dy, w: e.w * sx, h: e.h * sy };
}
// Preserve the ordering of early development documents, which used repeated U keys.
export function nextZ(last = ''): string { return generateKeyBetween(!last || /^U+$/.test(last) ? null : last, null); }
export const compareZ = (a: BoardElement, b: BoardElement) => a.z < b.z ? -1 : a.z > b.z ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
