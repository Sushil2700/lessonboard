import { useEffect, useRef, type ReactNode, type PointerEvent as ReactPointerEvent } from 'react';
import { Icon } from '../icons';
import { constrainPanel, type PanelBox } from './panel-geometry';

/** Pointer movement updates only this element, leaving the canvas and call out of React's render path. */
export function FloatingPanel({ title, storageKey, hidden, close, children }: { title: string; storageKey: string; hidden: boolean; close(): void; children: ReactNode }) {
  const panel = useRef<HTMLElement>(null), box = useRef<PanelBox>({ x: 16, y: 16, width: 340, height: 580 }), cancelGesture = useRef<(() => void) | undefined>(undefined);
  const apply = (next: PanelBox) => {
    const element = panel.current, parent = element?.parentElement; if (!element || !parent) return;
    box.current = constrainPanel(next, { width: parent.clientWidth, height: parent.clientHeight });
    const { x, y, width, height } = box.current;
    Object.assign(element.style, { transform: `translate(${x}px,${y}px)`, width: `${width}px`, height: `${height}px` });
  };
  const save = () => localStorage.setItem(storageKey, JSON.stringify(box.current));
  useEffect(() => {
    try { const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); if (saved && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(saved[key]))) box.current = saved; } catch { /* Use the default layout. */ }
    const observer = new ResizeObserver(() => apply(box.current)); if (panel.current?.parentElement) observer.observe(panel.current.parentElement);
    apply(box.current); return () => { cancelGesture.current?.(); observer.disconnect(); };
  }, [storageKey]);
  useEffect(() => { if (hidden) cancelGesture.current?.(); else apply(box.current); }, [hidden]);
  const gesture = (event: ReactPointerEvent<HTMLElement>, resizing: boolean) => {
    if (event.button !== 0 || (!resizing && (event.target as Element).closest('button'))) return;
    event.preventDefault(); cancelGesture.current?.();
    const target = event.currentTarget, start = { ...box.current }, x = event.clientX, y = event.clientY;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => apply(resizing ? { ...start, width: start.width + e.clientX - x, height: start.height + e.clientY - y } : { ...start, x: start.x + e.clientX - x, y: start.y + e.clientY - y });
    const end = () => { target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', end); target.removeEventListener('pointercancel', end); target.removeEventListener('lostpointercapture', end); cancelGesture.current = undefined; save(); };
    cancelGesture.current = end; target.addEventListener('pointermove', move); target.addEventListener('pointerup', end); target.addEventListener('pointercancel', end); target.addEventListener('lostpointercapture', end);
  };
  return <section ref={panel} className="room-panel" data-room-panel hidden={hidden} role="region" aria-label={title} onKeyDown={e => e.stopPropagation()}>
    <header className="room-panel-title" onPointerDown={e => gesture(e, false)}>
      <span role="button" tabIndex={0} aria-label={`Move ${title}`} title="Drag to move · Arrow keys move 20 pixels" onKeyDown={e => { if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return; e.preventDefault(); apply({ ...box.current, x: box.current.x + (e.key === 'ArrowLeft' ? -20 : e.key === 'ArrowRight' ? 20 : 0), y: box.current.y + (e.key === 'ArrowUp' ? -20 : e.key === 'ArrowDown' ? 20 : 0) }); save(); }}>{title}</span>
      <button aria-label="Reset calculator layout" title="Reset layout" onClick={() => { apply({ x: 16, y: 16, width: 340, height: 580 }); save(); }}><Icon name="fit" size={16} /></button><button aria-label="Minimise calculator" title="Minimise on this device" onClick={close}>−</button>
    </header>
    <div className="room-panel-body">{children}</div>
    <button className="room-panel-resize" aria-label={`Resize ${title}`} title="Drag to resize · Arrow keys resize" onPointerDown={e => gesture(e, true)} onKeyDown={e => { if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return; e.preventDefault(); apply({ ...box.current, width: box.current.width + (e.key === 'ArrowLeft' ? -20 : e.key === 'ArrowRight' ? 20 : 0), height: box.current.height + (e.key === 'ArrowUp' ? -20 : e.key === 'ArrowDown' ? 20 : 0) }); save(); }}>◢</button>
  </section>;
}
