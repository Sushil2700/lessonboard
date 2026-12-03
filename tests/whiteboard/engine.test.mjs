// Real BoardEngine methods with canvas/CRDT doubles. Not a browser or frame-rate benchmark.
// Run: node --experimental-vm-modules tests/whiteboard/engine.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { SourceTextModule, SyntheticModule } from 'node:vm';

const frames = new Map(); let nextFrame = 0, paths = 0, transactions = 0;
globalThis.requestAnimationFrame = callback => { frames.set(++nextFrame, callback); return nextFrame; };
globalThis.cancelAnimationFrame = id => frames.delete(id);
globalThis.devicePixelRatio = 1;
globalThis.Path2D = class {};
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
const context = new Proxy({}, { get: () => () => {} });
function element() { return { className: '', style: {}, dataset: {}, children: [], clientWidth: 1000, clientHeight: 700, addEventListener() {}, append(...children) { this.children.push(...children); }, replaceChildren() {}, remove() {}, getContext: () => context, getBoundingClientRect: () => ({ left: 0, top: 0 }), setPointerCapture() {} }; }
globalThis.document = { createElement: element, querySelector: () => null };
globalThis.window = { addEventListener() {} };
class Node {
  constructor(attrs = {}) { this.attrs = attrs; this.children = []; }
  add(...nodes) { nodes.forEach(node => node.moveTo(this)); }
  moveTo(parent) { this.destroy(); parent.children.push(this); this.parent = parent; }
  getParent() { return this.parent; }
  getChildren() { return this.children; }
  destroy() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; }
  position() {} scale() {} size() {} batchDraw() {} listening() {} on() {}
  draggable(value) { this.attrs.draggable = value; }
  id(value) { if (value !== undefined) this.attrs.id = value; return this.attrs.id; }
  zIndex(index) { const parent = this.parent; if (!parent) return; if (index === undefined) return parent.children.indexOf(this); parent.children.splice(parent.children.indexOf(this), 1); parent.children.splice(index, 0, this); }
  nodes(nodes) { if (nodes) this.selectedNodes = nodes; return this.selectedNodes ?? []; }
}
const Konva = Object.fromEntries(['Stage','Layer','Transformer','Text','Arrow','Line','Rect','Ellipse','Image'].map(name => [name, Node]));
Konva.Path = class extends Node { constructor(attrs) { super(attrs); paths++; } };
const geometry = {
  bounds: element => element.type === 'stroke' ? { x: 10, y: 10, width: 60, height: 20 } : { x: element.x, y: element.y, width: element.w, height: element.h },
  intersects: (a, b) => a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y,
  compareZ: (a, b) => a.z.localeCompare(b.z), nextZ: (last = '') => last + 'U',
  strokePath: () => 'M0 0', unpack: value => value, flatten: value => value.flat(), touches: () => false,
  transformElement: (element, x, y) => ({ ...element, x, y }),
};
const dependencies = { konva: { default: Konva }, './view-outlines': { drawViewOutlines() {} }, './geometry': geometry };
const code = stripTypeScriptTypes(await readFile(new URL('../../apps/web/src/board/engine.ts', import.meta.url), 'utf8'), { mode: 'transform' });
const module = new SourceTextModule(code);
await module.link(name => { const values = dependencies[name]; assert.ok(values, name); return new SyntheticModule(Object.keys(values), function() { for (const [key,value] of Object.entries(values)) this.setExport(key,value); }); });
await module.evaluate(); const { BoardEngine } = module.namespace;
function fixture(readOnly = false) {
  let observer; const elements = new Map(), awareness = new Map();
  const connection = { origin: { userId: 'tutor' }, elements, shown: { values: () => elements.values(), observe: callback => { observer = callback; }, unobserve() {} },
    doc: { transact: callback => { transactions++; callback(); observer?.(); } },
    undo: { stopCapturing() {} }, provider: { setAwarenessField: (key, value) => awareness.set(key, value), awareness: { on() {}, off() {}, getStates: () => new Map() } }, view: null };
  const host = element(), engine = new BoardEngine(host, connection, readOnly);
  const flush = () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(performance.now()); } };
  return { engine, connection, host, awareness, flush, changed: () => observer() };
}
const stroke = id => ({ id, authorId: 'student', createdAt: new Date().toISOString(), z: id, type: 'stroke', tool: 'pen', colour: '#000', size: 3, points: [10,10,.5,60,30,.5] });
const pointer = (id, x, y, button = 0, type = 'mouse') => ({ target: { closest: () => null }, pointerId: id, clientX: x, clientY: y, button, buttons: button === 2 ? 2 : 1, pointerType: type, preventDefault() {} });

test('batches renders, reuses unchanged paths and stops requesting frames while idle', () => {
  const f = fixture(); f.connection.elements.set('a', stroke('a')); f.connection.elements.set('b', stroke('b')); f.changed();
  const before = paths; for (let i=0;i<20;i++) f.engine.render(); assert.equal(frames.size,1); f.flush(); assert.equal(paths-before,2); assert.equal(frames.size,0);
  for (let i=0;i<20;i++) f.engine.render(); f.flush(); assert.equal(paths-before,2);
  f.connection.elements.set('a', {...stroke('a'), colour:'#f00'}); f.changed(); f.flush(); assert.equal(paths-before,3);
  assert.equal(f.engine.layer.children.length,2); f.engine.destroy(); assert.equal(frames.size,0);
});
test('hand tool and right-mouse drag pan without creating or erasing ink', () => {
  const f = fixture(); f.flush(); const before = transactions;
  f.engine.down(pointer(1,100,100,2)); f.engine.move(pointer(1,200,180,2)); f.engine.up(pointer(1,200,180,2)); f.flush();
  assert.equal(f.engine.viewport.x,-100); assert.equal(f.engine.viewport.y,-80); assert.equal(transactions,before);
  f.engine.setTool({tool:'hand',colour:'#000',size:3,shape:'rect'}); f.engine.down(pointer(2,100,100)); f.engine.move(pointer(2,150,120)); f.engine.up(pointer(2,150,120)); f.flush();
  assert.equal(f.engine.viewport.x,-150); assert.equal(f.connection.elements.size,0); f.engine.destroy();
});
test('keeps independent viewport across tab remount and restores it after following', () => {
  const f=fixture(); f.flush(); f.engine.zoom(1.5); f.flush(); const saved={...f.engine.viewport};
  f.engine.follow({x:100,y:100,width:400,height:300}); f.flush(); assert.notEqual(f.engine.viewport.x,saved.x);
  f.engine.follow(null); f.flush(); assert.deepEqual(f.engine.viewport,saved);
  const connection=f.connection; f.engine.destroy(); const restored=new BoardEngine(element(),connection,false); f.flush(); assert.deepEqual(restored.viewport,saved); restored.destroy();
});
test('selection duplication is one transaction and leaves originals unchanged; parent cannot duplicate', () => {
  const f=fixture(); f.connection.elements.set('a',{id:'a',z:'a',authorId:'student',type:'shape',kind:'rect',x:100,y:100,w:40,h:40}); f.changed(); f.flush(); f.engine.selected=new Set(['a']); const before=transactions;
  f.engine.duplicateSelected(); f.flush(); assert.equal(transactions-before,1); assert.equal(f.connection.elements.size,2); assert.equal(f.connection.elements.get('a').x,100);
  const copy=[...f.connection.elements.values()].find(value=>value.id!=='a'); assert.equal(copy.x,124); assert.equal(copy.authorId,'tutor'); assert.ok(f.engine.selected.has(copy.id)); f.engine.destroy();
  const parent=fixture(true); parent.connection.elements.set('a',stroke('a')); parent.engine.selected=new Set(['a']); parent.engine.duplicateSelected(); assert.equal(parent.connection.elements.size,1); parent.engine.destroy();
});
test('destroying a board commits unfinished ink and clears relayed previews', () => {
  const f=fixture(); f.flush(); f.engine.down(pointer(1,10,10)); f.engine.move(pointer(1,30,30)); f.engine.destroy();
  assert.equal(f.connection.elements.size,1); assert.equal(f.awareness.get('stroke'),null); assert.equal(f.awareness.get('pointer'),null); assert.equal(frames.size,0);
});
