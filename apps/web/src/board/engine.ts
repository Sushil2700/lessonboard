import Konva from 'konva';
import type { BoardElement, RoomDevice, Viewport } from '@lessonboard/shared';
import { drawViewOutlines } from './view-outlines';
import { bounds, compareZ, flatten, intersects, nextZ, strokePath, touches, transformElement, unpack, type Point, type XY } from './geometry';
import type { Connection } from './connection';

export type Tool = 'pen' | 'highlighter' | 'eraser' | 'shape' | 'text' | 'select' | 'hand';
export type ToolSettings = { tool: Tool; colour: string; size: number; shape: 'line' | 'arrow' | 'rect' | 'ellipse' };
type Live = { points: Point[]; colour: string; size: number; tool: string; simulatePressure: boolean };
type AwarenessState = { user?: { name: string; colour: string }; pointer?: XY; stroke?: Live };
let penSeenThisSession = false;

export class BoardEngine {
  private stage: Konva.Stage;
  private background = new Konva.Layer({ listening: false });
  private layer = new Konva.Layer({ listening: false });
  private selection = new Konva.Layer();
  private transformer = new Konva.Transformer({ rotateEnabled: false, flipEnabled: false, anchorSize: 12, borderStroke: '#1f3fa8', anchorStroke: '#1f3fa8' });
  private live: HTMLCanvasElement;
  private context: CanvasRenderingContext2D;
  private resize: ResizeObserver;
  private abort = new AbortController();
  private frame = 0;
  private raf = 0;
  private lastFrame = performance.now();
  private measuredAt = performance.now();
  private stats = { fps: 0, frameTime: 0, points: 0 };
  private width = 0;
  private height = 0;
  private view = { x: 0, y: 0, scale: 1 };
  private following: Viewport | null = null;
  private peers: RoomDevice[] = [];
  private outlines = document.createElement('div');
  private points: Point[] = [];
  private predicted: Point[] = [];
  private penSeen = penSeenThisSession;
  private pointerId: number | null = null;
  private drawingTool: Tool = 'pen';
  private simulatePressure = false;
  private touches = new Map<number, XY>();
  private touchStart: { centre: XY; distance: number; view: { x: number; y: number; scale: number } } | null = null;
  private start: XY = { x: 0, y: 0 };
  private last: XY = { x: 0, y: 0 };
  private lastPresence = 0;
  private lastStrokeBroadcast = 0;
  private selected = new Set<string>();
  private manipulating = false;
  private space = false;
  private panning = false;
  private textarea?: HTMLTextAreaElement;
  private images = new Map<string, HTMLImageElement>();
  private loading = new Set<string>();
  private destroyed = false;
  private sharpness = 1;
  private sharpenTimer?: ReturnType<typeof setTimeout>;
  private dirty = true;
  private renderPending = false;
  private nodes = new Map<string, { element: BoardElement; node: Konva.Shape; image?: HTMLImageElement }>();
  private boxes = new WeakMap<BoardElement, ReturnType<typeof bounds>>();
  private ordered?: BoardElement[];
  private box(element: BoardElement) { let box = this.boxes.get(element); if (!box) { box = bounds(element); this.boxes.set(element, box); } return box; }
  private invalidate() { this.dirty = true; if (!this.raf && !this.destroyed) this.raf = requestAnimationFrame(this.tick); }
  private documentChanged = () => { this.ordered = undefined; this.render(); };
  private options: ToolSettings = { tool: 'pen', colour: '#17181a', size: 3, shape: 'rect' };
  onView?: (scale: number) => void;
  onViewport?: (viewport: Viewport) => void;
  onStats?: (stats: typeof this.stats) => void;
  onError?: (message: string) => void;
  onPage?: (elementId: string) => void;
  loadDocument?: (element: Extract<BoardElement, { type: 'image' | 'pdfPage' }>, scale: number) => Promise<HTMLImageElement>;

  private get relay() { return this.connection.echo?.provider ?? this.connection.provider; }
  constructor(private host: HTMLDivElement, private connection: Connection, private readOnly: boolean) {
    if (connection.view) this.view = { ...connection.view };
    const stageHost = document.createElement('div'); stageHost.className = 'board-stage'; host.append(stageHost);
    this.stage = new Konva.Stage({ container: stageHost, width: 1, height: 1 });
    this.stage.add(this.background, this.layer, this.selection); this.selection.add(this.transformer);
    this.transformer.on('transformstart', () => { this.manipulating = true; this.connection.undo.stopCapturing(); });
    this.transformer.on('transformend', () => this.commitTransforms());
    this.live = document.createElement('canvas'); this.live.className = 'live-canvas'; host.append(this.live);
    this.outlines.className = 'viewport-outlines'; host.append(this.outlines);
    // No desynchronized (low-latency) context: Samsung/Android GPUs composite it as an opaque black layer over the board.
    this.context = this.live.getContext('2d')!;
    const signal = this.abort.signal;
    // Pointer events never set React state. Only a committed gesture updates Yjs/Konva.
    host.addEventListener('pointerdown', this.down, { signal });
    host.addEventListener('pointermove', this.move, { signal });
    host.addEventListener('pointerup', this.up, { signal });
    host.addEventListener('pointercancel', this.cancel, { signal });
    host.addEventListener('contextmenu', e => e.preventDefault(), { signal });
    host.addEventListener('wheel', this.wheel, { passive: false, signal });
    host.addEventListener('dblclick', this.editText, { signal });
    window.addEventListener('keydown', this.keydown, { signal });
    window.addEventListener('keyup', e => { if (e.code === 'Space') this.space = false; }, { signal });
    window.addEventListener('blur', () => { this.space = false; if (this.pointerId !== null) { this.commitStroke(); this.pointerId = null; this.panning = false; this.connection.provider.setAwarenessField('stroke', null); this.invalidate(); } }, { signal });
    this.resize = new ResizeObserver(() => this.resizeCanvas()); this.resize.observe(host);
    connection.shown.observe(this.documentChanged); this.relay.awareness?.on('change', this.awarenessChanged);
    this.resizeCanvas();
  }
  setTool(options: ToolSettings) { this.options = options; this.layer.listening(options.tool === 'select' && !this.readOnly); this.host.style.cursor = this.readOnly || options.tool === 'hand' ? 'grab' : options.tool === 'text' ? 'text' : options.tool === 'select' ? 'default' : 'crosshair'; if (options.tool !== 'select') this.selected.clear(); this.render(); }
  get viewport(): Viewport { return { x: -this.view.x / this.view.scale, y: -this.view.y / this.view.scale, width: this.width / this.view.scale, height: this.height / this.view.scale }; }
  setPeers(peers: RoomDevice[]) { this.peers = peers; drawViewOutlines(this.outlines, this.viewport, peers); }
  follow(view: Viewport | null) {
    const released = this.following && !view; this.following = view;
    if (!view) { if (released && this.connection.view) { this.view = { ...this.connection.view }; this.render(); this.onView?.(this.view.scale); } return; }
    const scale = Math.min(this.width / view.width, this.height / view.height);
    const next = { scale, x: (this.width - view.width * scale) / 2 - view.x * scale, y: (this.height - view.height * scale) / 2 - view.y * scale };
    if (JSON.stringify(next) === JSON.stringify(this.view)) return;
    this.commitStroke(); this.pointerId = null; this.panning = false; this.touchStart = null; this.touches.clear();
    this.connection.provider.setAwarenessField('stroke', null); this.textarea?.blur();
    if (this.manipulating) { this.transformer.stopTransform(); this.transformer.nodes().forEach(node => node.stopDrag()); this.commitTransforms(); }
    this.view = next; this.render(); this.onView?.(scale);
  }
  private resizeCanvas() {
    this.width = this.host.clientWidth; this.height = this.host.clientHeight;
    this.stage.size({ width: this.width, height: this.height });
    const dpr = devicePixelRatio || 1; this.live.width = this.width * dpr; this.live.height = this.height * dpr;
    this.live.style.width = `${this.width}px`; this.live.style.height = `${this.height}px`; if (this.following) this.follow(this.following); this.render();
  }
  private screen(e: PointerEvent): XY { const r = this.host.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  private board(p: XY): XY { return { x: (p.x - this.view.x) / this.view.scale, y: (p.y - this.view.y) / this.view.scale }; }
  private point(e: PointerEvent): Point { const p = this.board(this.screen(e)); return [p.x, p.y, e.pointerType === 'pen' ? e.pressure : .5]; }
  private effectiveTool(e: PointerEvent): Tool { return e.pointerType === 'pen' && (e.buttons & 2) !== 0 ? 'eraser' : this.options.tool; }
  private down = (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest('textarea')) return;
    if (e.button > 2) return;
    if (e.pointerType === 'pen') {
      this.penSeen = penSeenThisSession = true;
      // A palm can land first. Pen contact takes priority over an unfinished touch gesture.
      if (this.touches.size) { this.points = []; this.predicted = []; this.pointerId = null; this.touches.clear(); this.touchStart = null; }
    }
    if (e.pointerType === 'touch') {
      // Palm contact during writing must not discard the active pen stroke or move the paper.
      if (this.pointerId !== null && !this.simulatePressure) return;
      this.touches.set(e.pointerId, this.screen(e));
      if (this.penSeen || this.touches.size > 1 || this.readOnly) {
        if (this.points.length) { this.points = []; this.pointerId = null; }
        this.beginTouch(); this.host.setPointerCapture(e.pointerId); return;
      }
    }
    if (this.pointerId !== null) return;
    this.connection.undo.stopCapturing();
    this.start = this.last = this.board(this.screen(e));
    this.panning = this.space || e.button === 1 || (e.button === 2 && e.pointerType !== 'pen') || this.options.tool === 'hand' || this.readOnly;
    if (this.panning && this.following) return;
    this.drawingTool = this.effectiveTool(e);
    if (this.drawingTool === 'select' && !this.panning) {
      const node = this.stage.getIntersection(this.screen(e));
      if (node && (node.getParent() === this.transformer)) return;
      const found = [...this.connection.shown.values()].sort(compareZ).reverse().find(el => !(('locked' in el) && el.locked) && intersects(this.box(el), { ...this.start, width: 0, height: 0 }));
      if (!e.shiftKey && (!found || !this.selected.has(found.id))) this.selected.clear();
      if (found) { this.selected.add(found.id); this.updateSelection(); return; }
      this.render();
    }
    if (this.drawingTool === 'text' && !this.panning) { e.preventDefault(); this.openText(this.start); return; }
    this.pointerId = e.pointerId; this.host.setPointerCapture(e.pointerId);
    this.simulatePressure = e.pointerType !== 'pen';
    if (!this.panning && ['pen', 'highlighter'].includes(this.drawingTool)) this.points = [this.point(e)];
    if (!this.panning && this.drawingTool === 'eraser') this.erase(this.start, this.start);
    this.invalidate();
  };
  private move = (e: PointerEvent) => {
    const screen = this.screen(e), p = this.board(screen), now = performance.now();
    if (now - this.lastPresence > 50) { this.connection.provider.setAwarenessField('pointer', p); this.lastPresence = now; }
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, screen);
      if (this.touchStart) { this.panTouch(); return; }
      if (this.penSeen) return;
    }
    if (this.pointerId !== e.pointerId) return;
    if (this.panning) { this.view.x += (p.x - this.last.x) * this.view.scale; this.view.y += (p.y - this.last.y) * this.view.scale; this.render(); return; }
    const effective = this.effectiveTool(e);
    if (effective !== this.drawingTool && (effective === 'eraser' || this.drawingTool === 'eraser')) { this.commitStroke(); this.drawingTool = effective; }
    if (this.drawingTool === 'eraser') this.erase(this.last, p);
    if (['pen', 'highlighter'].includes(this.drawingTool)) {
      const coalesced = e.getCoalescedEvents?.() ?? [];
      for (const sample of coalesced.length ? coalesced : [e]) this.points.push(this.point(sample));
      // Predictions improve only the preview. Never persist or broadcast predictions.
      const predicted = (e as PointerEvent & { getPredictedEvents?: () => PointerEvent[] }).getPredictedEvents?.() ?? [];
      this.predicted = predicted.map(event => this.point(event));
      if (now - this.lastStrokeBroadcast > 1000 / 30) { this.connection.provider.setAwarenessField('stroke', this.currentStroke()); this.lastStrokeBroadcast = now; }
    }
    this.last = p; this.invalidate();
  };
  private up = (e: PointerEvent) => {
    this.touches.delete(e.pointerId); if (this.touchStart) { this.beginTouch(); return; }
    if (e.pointerId !== this.pointerId) return;
    if (!this.panning) {
      if (['pen', 'highlighter'].includes(this.drawingTool)) { const point = this.point(e), last = this.points.at(-1); if (last && (last[0] !== point[0] || last[1] !== point[1])) this.points.push(point); this.commitStroke(); }
      if (this.drawingTool === 'shape') { const end = this.board(this.screen(e)); this.commit({ ...this.base(), type: 'shape', kind: this.options.shape, x: this.start.x, y: this.start.y, w: end.x - this.start.x, h: end.y - this.start.y, colour: this.options.colour, size: this.options.size }); }
      if (this.drawingTool === 'select') { const rect = this.selectionRect(); this.selected = new Set([...this.connection.shown.values()].filter(el => !(('locked' in el) && el.locked) && intersects(this.box(el), rect)).map(el => el.id)); this.render(); }
    }
    this.pointerId = null; this.points = []; this.predicted = []; this.panning = false; this.invalidate();
    this.connection.provider.setAwarenessField('stroke', null);
    this.connection.undo.stopCapturing();
  };
  private cancel = (e: PointerEvent) => {
    const touch = this.touches.delete(e.pointerId);
    if (this.pointerId === e.pointerId) { this.commitStroke(); this.pointerId = null; this.predicted = []; this.invalidate(); this.connection.provider.setAwarenessField('stroke', null); }
    if (touch) this.beginTouch();
  };
  private beginTouch() { const points = [...this.touches.values()]; if (!points.length) { this.touchStart = null; return; } const a = points[0]!, b = points[1] ?? a; this.touchStart = { centre: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y), view: { ...this.view } }; }
  private panTouch() {
    if (this.following) return;
    const points = [...this.touches.values()], start = this.touchStart; if (!start || !points.length) return;
    const a = points[0]!, b = points[1] ?? a, centre = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const factor = start.distance > 0 ? Math.hypot(a.x - b.x, a.y - b.y) / start.distance : 1;
    const scale = Math.max(.1, Math.min(8, start.view.scale * factor));
    this.view = { scale, x: centre.x - (start.centre.x - start.view.x) * scale / start.view.scale, y: centre.y - (start.centre.y - start.view.y) * scale / start.view.scale }; this.render(); this.onView?.(scale);
  }
  private wheel = (e: WheelEvent) => { e.preventDefault(); if (this.following) return; if (e.ctrlKey || e.metaKey) { const rect = this.host.getBoundingClientRect(); this.zoom(Math.exp(-e.deltaY * .01), { x: e.clientX - rect.left, y: e.clientY - rect.top }); } else { this.view.x -= e.deltaX; this.view.y -= e.deltaY; this.render(); } };
  zoom(factor: number, around = { x: this.width / 2, y: this.height / 2 }) { if (this.following) return; const point = this.board(around); this.view.scale = Math.max(.1, Math.min(8, this.view.scale * factor)); this.view.x = around.x - point.x * this.view.scale; this.view.y = around.y - point.y * this.view.scale; this.render(); this.onView?.(this.view.scale); }
  fit() { if (this.following) return; const boxes = [...this.connection.shown.values()].map(element => this.box(element)); if (!boxes.length) { this.view = { x: 0, y: 0, scale: 1 }; } else { const x = Math.min(...boxes.map(b => b.x)), y = Math.min(...boxes.map(b => b.y)), w = Math.max(...boxes.map(b => b.x + b.width)) - x, h = Math.max(...boxes.map(b => b.y + b.height)) - y; const scale = Math.max(.1, Math.min(8, (this.width - 80) / Math.max(w, 1), (this.height - 160) / Math.max(h, 1))); this.view = { x: (this.width - w * scale) / 2 - x * scale, y: 40 - y * scale, scale }; } this.render(); this.onView?.(this.view.scale); }
  goTo(element: BoardElement) { if (this.following) return; const b = bounds(element); this.view.x = (this.width - b.width * this.view.scale) / 2 - b.x * this.view.scale; this.view.y = 40 - b.y * this.view.scale; this.render(); }
  private base() { const z = [...this.connection.shown.values()].map(el => el.z).sort().at(-1); return { id: crypto.randomUUID(), authorId: this.connection.origin.userId, createdAt: new Date().toISOString(), z: nextZ(z) }; }
  private commit(element: BoardElement) { if (this.readOnly) return; this.connection.doc.transact(() => this.connection.elements.set(element.id, element), this.connection.origin); }
  private currentStroke(): Live { return { points: this.points, colour: this.options.colour, size: this.options.size, tool: this.drawingTool, simulatePressure: this.simulatePressure }; }
  private commitStroke() { if (!this.points.length || this.readOnly) return; this.stats.points = this.points.length; this.commit({ ...this.base(), type: 'stroke', tool: this.drawingTool === 'highlighter' ? 'highlighter' : 'pen', colour: this.options.colour, size: this.options.size, points: flatten(this.points), simulatePressure: this.simulatePressure }); this.points = []; }
  private erase(from: XY, to: XY) { if (this.readOnly) return; const radius = this.options.size / this.view.scale, area = { x: Math.min(from.x, to.x) - radius, y: Math.min(from.y, to.y) - radius, width: Math.abs(to.x - from.x) + 2 * radius, height: Math.abs(to.y - from.y) + 2 * radius }; const ids = [...this.connection.shown.values()].filter(el => !(('locked' in el) && el.locked) && intersects(this.box(el), area) && touches(el, from, to, radius)).map(el => el.id); this.connection.doc.transact(() => ids.forEach(id => this.connection.elements.delete(id)), this.connection.origin); }
  deleteSelected() { if (this.readOnly) return; this.connection.undo.stopCapturing(); this.connection.doc.transact(() => this.selected.forEach(id => this.connection.elements.delete(id)), this.connection.origin); this.connection.undo.stopCapturing(); this.selected.clear(); this.render(); }
  duplicateSelected() {
    if (this.readOnly || !this.selected.size) return;
    const copies: BoardElement[] = []; let z = [...this.connection.elements.values()].map(element => element.z).sort().at(-1);
    for (const id of this.selected) {
      const element = this.connection.elements.get(id); if (!element || ('locked' in element && element.locked)) continue;
      const offset = 24 / this.view.scale;
      const copy = transformElement(element, element.type === 'stroke' ? offset : element.x + offset, element.type === 'stroke' ? offset : element.y + offset, 1, 1);
      copies.push({ ...copy, ...this.base(), z: z = nextZ(z) });
    }
    this.connection.undo.stopCapturing(); this.connection.doc.transact(() => copies.forEach(copy => this.connection.elements.set(copy.id, copy)), this.connection.origin); this.connection.undo.stopCapturing();
    this.selected = new Set(copies.map(copy => copy.id)); this.render();
  }
  unlockDocuments() { if (this.readOnly) return; this.connection.undo.stopCapturing(); this.connection.doc.transact(() => this.connection.elements.forEach((el, id) => { if ('locked' in el) this.connection.elements.set(id, { ...el, locked: false }); }), this.connection.origin); this.connection.undo.stopCapturing(); }
  private selectionRect() { return { x: Math.min(this.start.x, this.last.x), y: Math.min(this.start.y, this.last.y), width: Math.abs(this.last.x - this.start.x), height: Math.abs(this.last.y - this.start.y) }; }
  private keydown = (e: KeyboardEvent) => { if ((e.target as HTMLElement).closest('input,textarea,select,button,[contenteditable=true],[data-room-panel]') || document.querySelector('.modal-backdrop')) return; if (e.code === 'Space') { e.preventDefault(); this.space = true; } if (this.readOnly || e.isComposing) return; if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.deleteSelected(); } if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') { e.preventDefault(); this.duplicateSelected(); } if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); this.selected = new Set([...this.connection.shown.values()].filter(el => !('locked' in el && el.locked)).map(el => el.id)); this.render(); } if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) this.connection.undo.redo(); else this.connection.undo.undo(); } };
  flushPending() { this.commitStroke(); this.textarea?.blur(); }
  pasteText(text: string) {
    if (this.readOnly || this.destroyed || !text.trim()) return;
    const v = this.viewport;
    this.connection.undo.stopCapturing();
    this.commit({ ...this.base(), type: 'text', x: v.x + v.width * .2, y: v.y + v.height * .2, width: Math.max(200, Math.min(600, v.width * .6)), text, colour: this.options.colour, fontSize: 20 });
    this.connection.undo.stopCapturing();
  }
  private editText = (e: MouseEvent) => { if (this.readOnly) return; const p = this.board(this.screen(e as PointerEvent)); const element = [...this.connection.shown.values()].find(el => el.type === 'text' && intersects(this.box(el), { ...p, width: 0, height: 0 })); if (element?.type === 'text') this.openText(p, element); };
  private openText(point: XY, existing?: Extract<BoardElement, { type: 'text' }>) {
    if (this.readOnly) return; this.textarea?.blur();
    const area = document.createElement('textarea'), element = existing ?? { ...this.base(), type: 'text' as const, x: point.x, y: point.y, width: 280, text: '', colour: this.options.colour, fontSize: 20 };
    area.className = 'board-text-editor'; area.value = element.text; area.setAttribute('aria-label', 'Board text');
    Object.assign(area.style, { left: `${element.x * this.view.scale + this.view.x}px`, top: `${element.y * this.view.scale + this.view.y}px`, width: `${element.width * this.view.scale}px`, fontSize: `${element.fontSize * this.view.scale}px`, color: element.colour });
    area.addEventListener('blur', () => { if (area.value.trim()) this.commit({ ...element, text: area.value, width: area.offsetWidth / this.view.scale }); area.remove(); this.textarea = undefined; }, { once: true });
    area.addEventListener('keydown', e => { if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) area.blur(); });
    this.host.append(area); this.textarea = area; area.focus();
  }
  private updateSelection() { this.transformer.nodes(this.layer.getChildren().filter(node => this.selected.has(node.id()))); this.selection.batchDraw(); }
  private commitTransforms() {
    this.connection.doc.transact(() => {
      for (const node of this.transformer.nodes()) {
        const element = this.connection.elements.get(node.id()); if (!element) continue;
        let x = node.x(), y = node.y();
        if (element.type === 'shape' && element.kind === 'ellipse') { x -= element.w / 2 * node.scaleX(); y -= element.h / 2 * node.scaleY(); }
        this.connection.elements.set(element.id, transformElement(element, x, y, node.scaleX(), node.scaleY()));
      }
    }, this.connection.origin);
    this.connection.undo.stopCapturing(); this.manipulating = false; this.render();
  }
  render = () => { this.renderPending = true; this.invalidate(); };
  private paint = () => {
    if (this.destroyed || this.manipulating) return;
    if (this.sharpness !== this.view.scale) { clearTimeout(this.sharpenTimer); this.sharpenTimer = setTimeout(() => { this.sharpness = this.view.scale; this.render(); }, 180); }
    const visible = new Set<string>(); let foreground = 0, background = 0;
    for (const layer of [this.background, this.layer, this.selection]) { layer.position({ x: this.view.x, y: this.view.y }); layer.scale({ x: this.view.scale, y: this.view.scale }); }
    const viewport = { x: -this.view.x / this.view.scale, y: -this.view.y / this.view.scale, width: this.width / this.view.scale, height: this.height / this.view.scale };
    if (!this.following) this.connection.view = { ...this.view };
    this.host.dataset.viewport = JSON.stringify(viewport); this.onViewport?.(viewport); drawViewOutlines(this.outlines, viewport, this.peers);
    const elements = this.ordered ??= [...this.connection.shown.values()].sort((a, b) => {
      const priority = (e: BoardElement) => e.type === 'stroke' && e.tool === 'highlighter' ? 0 : 1;
      return priority(a) - priority(b) || compareZ(a, b);
    });
    for (const element of elements) {
      if (!intersects(this.box(element), viewport) && !this.selected.has(element.id)) continue;
      visible.add(element.id);
      const cached = this.nodes.get(element.id);
      let image: HTMLImageElement | undefined;
      if (element.type === 'image' || element.type === 'pdfPage') {
        const key = `${element.id}:${Math.max(.1, Math.round(this.sharpness * 4) / 4)}`;
        image = this.images.get(key) ?? [...this.images.entries()].find(([key]) => key.startsWith(`${element.id}:`))?.[1];
        if (!this.images.has(key) && !this.loading.has(key) && this.loadDocument) {
          this.loading.add(key);
          this.loadDocument(element, this.sharpness).then(image => { if (this.destroyed) return; this.images.set(key, image); if (this.images.size > 12) this.images.delete(this.images.keys().next().value!); this.loading.delete(key); this.render(); }).catch(error => { if (!this.destroyed) this.onError?.((error as Error).message); this.loading.delete(key); });
        }
      }
      let node: Konva.Shape;
      if (cached && cached.element === element && cached.image === image) node = cached.node;
      else {
        cached?.node.destroy();
        if (element.type === 'stroke') node = new Konva.Path({ data: strokePath(unpack(element.points), element.size, element.simulatePressure ?? false), fill: element.colour, opacity: element.tool === 'highlighter' ? .35 : 1, globalCompositeOperation: element.tool === 'highlighter' ? 'multiply' : 'source-over' });
        else if (element.type === 'text') node = new Konva.Text({ x: element.x, y: element.y, width: element.width, text: element.text, fontSize: element.fontSize, fontFamily: 'Public Sans', fill: element.colour, lineHeight: 1.4 });
        else if (element.type === 'shape') {
          const attrs = { x: element.x, y: element.y, stroke: element.colour, strokeWidth: element.size };
          if (element.kind === 'line' || element.kind === 'arrow') node = element.kind === 'arrow' ? new Konva.Arrow({ ...attrs, points: [0, 0, element.w, element.h], fill: element.colour, pointerLength: element.size * 3, pointerWidth: element.size * 3 }) : new Konva.Line({ ...attrs, points: [0, 0, element.w, element.h] });
          else if (element.kind === 'rect') node = new Konva.Rect({ ...attrs, width: element.w, height: element.h });
          else node = new Konva.Ellipse({ ...attrs, x: element.x + element.w / 2, y: element.y + element.h / 2, radiusX: Math.abs(element.w / 2), radiusY: Math.abs(element.h / 2) });
        } else {
          node = image ? new Konva.Image({ x: element.x, y: element.y, width: element.w, height: element.h, image }) : new Konva.Rect({ x: element.x, y: element.y, width: element.w, height: element.h, fill: '#f7f6f3', stroke: '#e3e1dc' });
        }
        node.id(element.id); node.draggable(this.options.tool === 'select' && !this.readOnly);
        // Konva moves the other selected nodes. Commit once after all dragend handlers finish.
        node.on('dragstart', () => { if (!this.manipulating) { this.manipulating = true; this.connection.undo.stopCapturing(); } });
        node.on('dragend', () => queueMicrotask(() => { if (this.manipulating) this.commitTransforms(); }));
        this.nodes.set(element.id, { element, node, image });
      }
      node.draggable(this.options.tool === 'select' && !this.readOnly && !('locked' in element && element.locked));
      const target = 'locked' in element && element.locked ? this.background : this.layer;
      if (node.getParent() !== target) node.moveTo(target);
      const index = target === this.background ? background++ : foreground++;
      if (node.zIndex() !== index) node.zIndex(index);
    }
    for (const [id, cached] of this.nodes) if (!visible.has(id)) { cached.node.destroy(); this.nodes.delete(id); }
    const page = elements.filter(e => e.type === 'pdfPage').sort((a, b) => Math.abs(bounds(a).y - viewport.y) - Math.abs(bounds(b).y - viewport.y))[0];
    if (page) this.onPage?.(page.id);
    this.updateSelection(); this.stage.batchDraw(); this.dirty = true;
  };
  private awarenessChanged = () => { this.invalidate(); };
  private drawLive(stroke: Live) {
    if (!stroke.points.length) return;
    this.context.save(); this.context.fillStyle = stroke.colour; this.context.globalAlpha = stroke.tool === 'highlighter' ? .35 : 1;
    this.context.globalCompositeOperation = stroke.tool === 'highlighter' ? 'multiply' : 'source-over';
    this.context.fill(new Path2D(strokePath(stroke.points, stroke.size, stroke.simulatePressure, false))); this.context.restore();
  }
  private tick = (now: number) => {
    this.raf = 0;
    if (this.renderPending) { this.renderPending = false; this.paint(); }
    this.frame++; this.stats.frameTime = now - this.lastFrame; this.lastFrame = now;
    if (now - this.measuredAt >= 1000) { this.stats.fps = Math.round(this.frame * 1000 / (now - this.measuredAt)); this.frame = 0; this.measuredAt = now; this.onStats?.(this.stats); }
    if (this.dirty) {
      const ctx = this.context, dpr = devicePixelRatio || 1; ctx.resetTransform(); ctx.clearRect(0, 0, this.live.width, this.live.height);
      ctx.setTransform(dpr * this.view.scale, 0, 0, dpr * this.view.scale, dpr * this.view.x, dpr * this.view.y);
      // With an echo connection, this device's own pen stroke is also drawn from the copy the server relays back.
      for (const [clientId, raw] of this.relay.awareness?.getStates() ?? []) {
        if (clientId === this.connection.doc.clientID && !this.connection.echo) continue;
        const state = raw as AwarenessState; if (state.stroke) this.drawLive(state.stroke);
        if (state.pointer && state.user) { ctx.fillStyle = state.user.colour; ctx.beginPath(); ctx.arc(state.pointer.x, state.pointer.y, 5 / this.view.scale, 0, Math.PI * 2); ctx.fill(); ctx.font = `${12 / this.view.scale}px Public Sans`; ctx.fillText(state.user.name.slice(0, 1), state.pointer.x + 9 / this.view.scale, state.pointer.y + 4 / this.view.scale); }
      }
      if (this.points.length && !this.connection.echo) this.drawLive({ ...this.currentStroke(), points: [...this.points, ...this.predicted] });
      if (this.pointerId !== null && !this.panning && ['shape', 'select'].includes(this.drawingTool)) {
        ctx.strokeStyle = this.drawingTool === 'select' ? '#1f3fa8' : this.options.colour; ctx.lineWidth = this.options.size; ctx.beginPath();
        const w = this.last.x - this.start.x, h = this.last.y - this.start.y;
        if (this.drawingTool === 'select' || this.options.shape === 'rect') { if (this.drawingTool === 'select') ctx.setLineDash([5 / this.view.scale, 5 / this.view.scale]); ctx.rect(this.start.x, this.start.y, w, h); }
        else if (this.options.shape === 'ellipse') ctx.ellipse(this.start.x + w / 2, this.start.y + h / 2, Math.abs(w / 2), Math.abs(h / 2), 0, 0, Math.PI * 2);
        else { ctx.moveTo(this.start.x, this.start.y); ctx.lineTo(this.last.x, this.last.y); }
        ctx.stroke(); ctx.setLineDash([]);
      }
      this.dirty = false;
    }
  };
  destroy() { this.commitStroke(); this.connection.provider.setAwarenessField('stroke', null); this.textarea?.blur(); this.destroyed = true; clearTimeout(this.sharpenTimer); this.abort.abort(); this.resize.disconnect(); cancelAnimationFrame(this.raf); this.connection.shown.unobserve(this.documentChanged); this.relay.awareness?.off('change', this.awarenessChanged); this.connection.provider.setAwarenessField('pointer', null); this.images.clear(); this.nodes.clear(); this.stage.destroy(); this.live.remove(); this.host.replaceChildren(); }
}
