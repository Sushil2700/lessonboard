import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { Board } from '@lessonboard/shared';
import { Icon } from '../icons';

type Props = { boards: Board[]; active?: string; readOnly: boolean; locked: boolean; busy: boolean; select: (id: string) => void; edit: (board: Board) => void; remove: (board: Board) => void; reorder: (id: string, beforeId: string | null) => void; add: (kind?: 'whiteboard' | 'code') => void };
export function BoardTabs({ boards, active, readOnly, locked, busy, select, edit, remove, reorder, add }: Props) {
  const host = useRef<HTMLDivElement>(null), [dragging, setDragging] = useState(''), [before, setBefore] = useState<string | null | undefined>();
  useEffect(() => { const resize = new ResizeObserver(() => host.current?.querySelector('[aria-selected=true]')?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' })); if (host.current) resize.observe(host.current); return () => resize.disconnect(); }, []);
  const drag = (event: PointerEvent<HTMLButtonElement>, id: string) => {
    if (event.button !== 0 || busy) return;
    event.preventDefault(); const target = event.currentTarget, start = event.clientX;
    target.setPointerCapture(event.pointerId); let destination: string | null | undefined, frame = 0, x = start;
    const position = () => {
      const rect = host.current!.getBoundingClientRect();
      if (x < rect.left + 36) host.current!.scrollLeft -= 12;
      if (x > rect.right - 36) host.current!.scrollLeft += 12;
      const nodes = [...host.current!.querySelectorAll<HTMLElement>('[data-board-id]')].filter(node => node.dataset.boardId !== id);
      destination = nodes.find(node => { const r = node.getBoundingClientRect(); return x < r.left + r.width / 2; })?.dataset.boardId ?? null;
      setBefore(destination);
    };
    const tick = () => { position(); frame = requestAnimationFrame(tick); };
    const move = (e: globalThis.PointerEvent) => {
      x = e.clientX; if (Math.abs(x - start) < 5 && destination === undefined) return;
      setDragging(id); position(); if (!frame) frame = requestAnimationFrame(tick);
    };
    const end = (e: globalThis.PointerEvent) => {
      target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', end); target.removeEventListener('pointercancel', end);
      cancelAnimationFrame(frame); setDragging(''); setBefore(undefined);
      if (e.type === 'pointerup' && destination !== undefined) reorder(id, destination);
    };
    target.addEventListener('pointermove', move); target.addEventListener('pointerup', end); target.addEventListener('pointercancel', end);
  };
  return <div ref={host} className="board-tabs" role="tablist" aria-label="Whiteboards">{boards.map((board, index) => <div key={board.id} data-board-id={board.id} className={`board-tab-group ${active === board.id ? 'active' : ''} ${dragging === board.id ? 'dragging' : ''} ${dragging && before === board.id ? 'drop-before' : ''}`}>
    {!readOnly && <button className="tab-handle" title={`Move ${board.title}`} aria-label={`Move ${board.title}`} disabled={busy || locked} onPointerDown={event => drag(event, board.id)} onKeyDown={event => { if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return; event.preventDefault(); const direction = event.key === 'ArrowLeft' ? -1 : 1; if (index + direction < 0 || index + direction >= boards.length) return; reorder(board.id, direction === -1 ? boards[index - 1]!.id : boards[index + 2]?.id ?? null); }}><span aria-hidden="true">⠿</span></button>}
    <button role="tab" aria-selected={active === board.id} className="board-tab" disabled={locked && active !== board.id} onClick={() => select(board.id)} onDoubleClick={() => !readOnly && !locked && edit(board)}>{board.kind === 'code' ? '‹/› ' : ''}{board.title}</button>
    {!readOnly && <button className="tab-delete" title={`Delete ${board.title}`} aria-label={`Delete ${board.title}`} disabled={busy || locked} onClick={() => remove(board)}><Icon name="close" size={14} /></button>}
  </div>)}{!readOnly && <><button className={`icon-button board-tab ${dragging && before === null ? 'drop-before' : ''}`} title="Add board" disabled={busy || locked} onClick={() => add()}><Icon name="plus" /></button><button className="board-tab" disabled={busy || locked} onClick={() => add('code')}>‹/› Code</button></>}</div>;
}
