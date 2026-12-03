import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { elementSchema, type Board } from '@lessonboard/shared';
import { bounds } from '@lessonboard/shared/geometry';
import { api } from './api';

export function BoardPreview({ board }: { board: Board }) {
  const snapshot = useQuery({ queryKey: ['board-preview', board.id], queryFn: () => api<{ elements: unknown[]; code: string }>(`/boards/${board.id}/snapshot`), staleTime: 60_000 });
  const allElements = (snapshot.data?.elements ?? []).flatMap(raw => { const parsed = elementSchema.safeParse(raw); return parsed.success ? [parsed.data] : []; });
  const elements = allElements.slice(0, 200), boxes = elements.map(bounds), left = Math.min(0, ...boxes.map(b => b.x)) - 20, top = Math.min(0, ...boxes.map(b => b.y)) - 20;
  const width = Math.max(600, ...boxes.map(b => b.x + b.width)) - left + 20, height = Math.max(400, ...boxes.map(b => b.y + b.height)) - top + 20;
  const pages = allElements.filter(e => e.type === 'pdfPage').length;
  return <Link className="board-preview" to={`/room/${board.pairId}?board=${board.id}`}><div className="board-preview-paper">
    {snapshot.isPending ? <small>Loading…</small> : snapshot.error ? <small>Open board</small> : board.kind === 'code' ? <pre>{snapshot.data?.code.slice(0, 220) || 'Code'}</pre> : pages ? <span className="pdf-label">PDF · {pages} pages</span> : !elements.length ? <small>Blank board</small> : <svg viewBox={`${left} ${top} ${width} ${height}`} aria-hidden="true">{elements.map(e => e.type === 'stroke' ? <polyline key={e.id} points={e.points.filter((_, i) => i % 3 !== 2).join(' ')} fill="none" stroke={e.colour} strokeWidth={e.size} opacity={e.tool === 'highlighter' ? .35 : 1} strokeLinecap="round" /> : e.type === 'text' ? <text key={e.id} x={e.x} y={e.y + e.fontSize} fontSize={e.fontSize} fill={e.colour}>{e.text}</text> : e.type === 'shape' ? e.kind === 'rect' ? <rect key={e.id} {...bounds(e)} fill="none" stroke={e.colour} strokeWidth={e.size} /> : e.kind === 'ellipse' ? <ellipse key={e.id} cx={e.x + e.w / 2} cy={e.y + e.h / 2} rx={Math.abs(e.w / 2)} ry={Math.abs(e.h / 2)} fill="none" stroke={e.colour} strokeWidth={e.size} /> : <line key={e.id} x1={e.x} y1={e.y} x2={e.x + e.w} y2={e.y + e.h} stroke={e.colour} strokeWidth={e.size} /> : <rect key={e.id} {...bounds(e)} fill="#eeedea" />)}</svg>}
  </div><span>{board.title}</span></Link>;
}
