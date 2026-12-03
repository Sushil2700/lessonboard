import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { boardSchema, type Board, type BoardElement, type FileRecord } from '@lessonboard/shared';
import { useApp } from '../App';
import { api, socketUrl } from '../api';
import { Icon, type IconName } from '../icons';
import { BoardConnections } from './connection';
import { BoardEngine, type Tool, type ToolSettings } from './engine';
import { Documents } from './documents';
import { uploadFile } from '../uploads';
import { useAction } from '../hooks';
import { useBooking } from '../BookingPages';
import { BoardTabs } from './BoardTabs';
import { useRoomPresence } from './presence';
import { ViewLock } from './ViewControls';
import { DeviceCheck, type CallPreferences } from '../DeviceCheck';
import './room.css';
const CodeBoard = lazy(() => import('./CodeBoard').then(module => ({ default: module.CodeBoard })));
const Calculator = lazy(() => import('./Calculator').then(module => ({ default: module.Calculator })));
const Video = lazy(() => import('./Video').then(module => ({ default: module.Video })));

const colours = ['#17181a', '#1f5fd6', '#c62828', '#2e7d32', '#e8a13a', '#6b3fa0', '#8a8d93', '#ffffff'];
const tools: [Tool, IconName, string][] = [['pen', 'pen', 'Pen'], ['highlighter', 'highlighter', 'Highlighter'], ['eraser', 'eraser', 'Eraser'], ['shape', 'shape', 'Shapes'], ['text', 'text', 'Text'], ['select', 'select', 'Select'], ['hand', 'hand', 'Move canvas']];
const initial = (): ToolSettings => { try { return { tool: 'pen', shape: 'rect', colour: '#17181a', size: 3, ...JSON.parse(localStorage.getItem('pen') ?? '{}') }; } catch { return { tool: 'pen', shape: 'rect', colour: '#17181a', size: 3 }; } };
/** The tabs of a lesson room: a pair's saved boards, or a connection test's temporary tabs. */
export type Workspace = {
  key: string; boards?: Board[]; pending: boolean; error?: Error | null; refresh(): Promise<void> | void;
  add(kind: 'whiteboard' | 'code', title?: string): Promise<string>; update(id: string, data: { title?: string; archived?: boolean }): Promise<void>; move(id: string, beforeId: string | null): Promise<void>;
  test?: { remaining: number };
  session?: { token: string; expiresAt: number }; restartSession?(): Promise<void>;
};
export function Room() {
  const { pairId } = useParams(), query = useQueryClient();
  const boardQuery = useQuery({ queryKey: ['boards', pairId], queryFn: async () => boardSchema.array().parse(await api(`/pairs/${pairId}/boards`)), refetchInterval: 5000 });
  const refresh = () => query.invalidateQueries({ queryKey: ['boards', pairId] });
  const boardSession = useQuery({ queryKey: ['board-session', pairId], queryFn: () => api<{ token: string; expiresAt: number }>(`/pairs/${pairId}/board-session`, {}), staleTime: Infinity, gcTime: 0, retry: false });
  if (!boardSession.data) return <main className="card"><p>{boardSession.error?.message ?? 'Opening whiteboard…'}</p>{boardSession.error && <button onClick={() => void boardSession.refetch()}>Try again</button>}</main>;
  return <LessonRoom key={boardSession.data.token} workspace={{
    session: boardSession.data, restartSession: async () => { const result = await boardSession.refetch(); if (result.error) throw result.error; },
    key: pairId!, boards: boardQuery.data, pending: boardQuery.isPending, error: boardQuery.error, refresh,
    add: async (kind, title) => { const result = boardSchema.parse(await api(`/pairs/${pairId}/boards`, { title: title ?? (kind === 'code' ? 'Code' : 'Untitled board'), kind })); await refresh(); return result.id; },
    update: async (id, data) => { await api(`/boards/${id}`, data, 'PATCH'); await refresh(); },
    move: async (boardId, beforeId) => { await api(`/pairs/${pairId}/boards/reorder`, { boardId, beforeId }); await refresh(); },
  }} />;
}
export function LessonRoom({ workspace }: { workspace: Workspace }) {
  const { user, settings } = useApp(), navigate = useNavigate(), test = workspace.test, pairId = test ? undefined : workspace.key;
  const cache = useMemo(() => new BoardConnections(socketUrl('/sync'), user, workspace.session?.token), [user.id, workspace.key, workspace.session?.token]);
  const boardQuery = { data: workspace.boards, isPending: workspace.pending, error: workspace.error };
  const { presence, state: roomState } = useRoomPresence(socketUrl('/sync'), pairId ?? null, workspace.session?.token);
  const leader = roomState.devices.find(device => device.id === roomState.leaderId), locked = user.role === 'student' && !!leader;
  const [active, setActive] = useState(new URLSearchParams(location.search).get('board') ?? ''), [options, setOptions] = useState<ToolSettings>(initial), [popover, setPopover] = useState('');
  const [history, setHistory] = useState({ undo: false, redo: false }), [codeDark, setCodeDark] = useState(document.documentElement.dataset.theme === 'dark');
  const [editing, setEditing] = useState<Board | null>(null), [deleting, setDeleting] = useState<Board | null>(null), [error, setError] = useState(''), [zoom, setZoom] = useState(1), [status, setStatus] = useState('connecting');
  const [engine, setEngine] = useState<BoardEngine | null>(null); const host = useRef<HTMLDivElement>(null), debug = useRef<HTMLDivElement>(null);
  const board = boardQuery.data?.find(b => b.id === (locked ? leader.boardId : active) && !b.archivedAt) ?? boardQuery.data?.find(b => !b.archivedAt);
  const visibleBoards = boardQuery.data?.filter(board => !board.archivedAt) ?? [];
  const peers = roomState.devices.filter(device => device.id !== roomState.selfId && device.role !== 'parent' && device.boardId === board?.id);
  const bookingId = new URLSearchParams(location.search).get('booking') ?? undefined, booking = useBooking(bookingId);
  const [clock, setClock] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setClock(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const scheduledEnd = booking.data ? new Date(booking.data.booking.startAt).getTime() + booking.data.booking.durationMin * 60_000 : Infinity;
  const autoEnd = scheduledEnd + settings.lessonAutoEndMin * 60_000;
  const liveLesson = booking.data?.booking.status === 'confirmed' && clock < autoEnd && clock >= new Date(booking.data.booking.startAt).getTime() - settings.joinEarlyMin * 60_000;
  const expired = !!workspace.session && clock >= workspace.session.expiresAt && !liveLesson;
  const readOnly = user.role === 'parent' || expired;
  const saveStatus = useSyncExternalStore(cache.subscribe, cache.snapshot);
  const elapsed = Math.max(0, Math.floor((clock - new Date(booking.data?.booking.startAt ?? clock).getTime()) / 1000));
  const autoEndSeconds = Math.max(0, Math.ceil((autoEnd - clock) / 1000));
  const warningStage = clock >= scheduledEnd + settings.lessonEndWarningMin * 60_000 ? 2 : 1;

  useEffect(() => { document.querySelector('.board-tabs [aria-selected=true]')?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [board?.id]);
  useEffect(() => { if (locked && leader.boardId) { setActive(leader.boardId); void workspace.refresh(); } }, [locked, leader?.boardId]);
  useEffect(() => { presence.setView(board?.id ?? null, null); }, [presence, board?.id]);
  const documents = useMemo(() => new Documents(), [workspace.key]), upload = useRef<HTMLInputElement>(null);
  const [pendingFile, setPendingFile] = useState<FileRecord | null>(null), [pdfPages, setPdfPages] = useState<BoardElement[]>([]), [currentPage, setCurrentPage] = useState('');
  const { run, error: actionError, busy } = useAction();
  const [customColour, setCustomColour] = useState(() => localStorage.getItem('custom-colour') ?? '#00897b');
  useEffect(() => () => documents.destroy(), [documents]);
  useEffect(() => {
    if (!board || board.kind !== 'whiteboard' || !host.current) { setEngine(null); return; }
    const connection = cache.get(board.id), canvas = new BoardEngine(host.current, connection, readOnly);
    canvas.loadDocument = documents.load; canvas.setTool(options); canvas.onView = setZoom; canvas.onError = setError; canvas.onPage = id => setCurrentPage(id);
    canvas.onViewport = viewport => presence.setView(board.id, viewport); presence.setView(board.id, canvas.viewport);
    const pagesChanged = () => setPdfPages([...connection.shown.values()].filter(el => el.type === 'pdfPage').sort((a, b) => ('y' in a ? a.y : 0) - ('y' in b ? b.y : 0)));
    connection.shown.observe(pagesChanged); pagesChanged();
    const historyChanged = () => setHistory({ undo: connection.undo.undoStack.length > 0, redo: connection.undo.redoStack.length > 0 });
    const historyEvents = ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const;
    historyEvents.forEach(event => connection.undo.on(event, historyChanged)); historyChanged();
    canvas.onStats = stats => { if (debug.current) debug.current.textContent = `${stats.fps} fps · ${stats.frameTime.toFixed(1)} ms · ${stats.points} points`; };
    const change = ({ status }: { status: string }) => setStatus(status); connection.provider.on('status', change);
    setStatus(connection.provider.configuration.websocketProvider.status); setEngine(canvas);
    return () => { canvas.destroy(); historyEvents.forEach(event => connection.undo.off(event, historyChanged)); connection.shown.unobserve(pagesChanged); connection.provider.off('status', change); };
  }, [board?.id, board?.kind, cache, readOnly, documents, presence]);
  useEffect(() => { engine?.setPeers(peers); engine?.follow(locked && leader.boardId === board?.id ? leader.viewport : null); }, [engine, roomState, locked, board?.id]);
  useEffect(() => { engine?.setTool(options); if (options.tool === 'pen' || options.tool === 'highlighter') localStorage.setItem(options.tool, JSON.stringify({ colour: options.colour, size: options.size })); }, [engine, options]);
  useEffect(() => { const close = (e: KeyboardEvent) => { if (e.key === 'Escape') { setPopover(''); setEditing(null); setDeleting(null); } }; window.addEventListener('keydown', close); return () => window.removeEventListener('keydown', close); }, []);
  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      if (readOnly || !engine || board?.kind !== 'whiteboard' || document.querySelector('.modal-backdrop')) return;
      if ((event.target as Element)?.closest('input,textarea,select,[contenteditable=true],[data-room-panel]')) return;
      const files = Array.from(event.clipboardData?.items ?? []).filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is File => !!file);
      const text = event.clipboardData?.getData('text/plain') ?? '';
      if (!files.length && !text.trim()) return;
      event.preventDefault();
      if (files.length) {
        if (!pairId) { setError('Paste images into a saved workspace board.'); return; }
        if (busy) { setError('Wait for the current upload to finish before pasting another image.'); return; }
        const connection = cache.get(board.id), target = board.id;
        void run(async () => {
          for (const file of files) {
            const saved = await uploadFile(file, pairId, settings);
            const elements = await documents.add(saved, connection, user.id);
            // The captured connection keeps a slow upload on the board where it was pasted.
            if (activeBoard.current === target && elements[0]) currentEngine.current?.goTo(elements[0]);
          }
        });
      } else engine.pasteText(text);
    };
    window.addEventListener('paste', paste); return () => window.removeEventListener('paste', paste);
  }, [readOnly, engine, board?.id, board?.kind, pairId, cache, documents, busy]);
  const currentEngine = useRef(engine); currentEngine.current = engine;
  const activeBoard = useRef(board?.id); activeBoard.current = board?.id;
  const actionPending = useRef(busy); actionPending.current = busy;
  useEffect(() => { if (expired) { engine?.flushPending(); void cache.flush().finally(() => cache.suspend()).catch(() => {}); presence.destroy(); } }, [expired, cache, presence]);
  useEffect(() => { const warn = (e: BeforeUnloadEvent) => { currentEngine.current?.flushPending(); if (cache.unsaved || actionPending.current) { e.preventDefault(); e.returnValue = ''; } }; window.addEventListener('beforeunload', warn); return () => { window.removeEventListener('beforeunload', warn); cache.destroy(); }; }, [cache]);
  const addBoard = async (kind: 'whiteboard' | 'code' = 'whiteboard') => { try { setActive(await workspace.add(kind)); } catch (error) { setError((error as Error).message); } };
  const update = async (data: { title?: string; archived?: boolean }) => { if (!editing) return; try { await workspace.update(editing.id, data); setEditing(null); } catch (error) { setError((error as Error).message); } };
  const placeFile = async (newBoard: boolean) => {
    if (!pendingFile || !pairId) return; const target = board;
    let targetId = target?.id;
    if (newBoard || !target || target.kind !== 'whiteboard') { targetId = await workspace.add('whiteboard', pendingFile.name.slice(0, 100)); setActive(targetId); }
    const elements = await documents.add(pendingFile, cache.get(targetId!), user.id); setPendingFile(null); if (targetId === board?.id && elements[0]) { engine?.fit(); engine?.goTo(elements[0]); }
  };
  const moveBoard = (boardId: string, beforeId: string | null) => workspace.move(boardId, beforeId);
  const reorder = async (direction: number) => { if (!editing) return; const index = visibleBoards.findIndex(board => board.id === editing.id); if (index + direction < 0 || index + direction >= visibleBoards.length) return; await moveBoard(editing.id, direction === -1 ? visibleBoards[index - 1]!.id : visibleBoards[index + 2]?.id ?? null); };
  const selectTool = (tool: Tool) => { let saved = {}; try { saved = JSON.parse(localStorage.getItem(tool) ?? '{}'); } catch { /* Use defaults. */ } setOptions(o => ({ ...o, colour: tool === 'highlighter' ? '#e8a13a' : o.colour, size: tool === 'highlighter' ? 18 : tool === 'pen' ? 3 : o.size, ...saved, tool })); setPopover(tool === 'shape' ? 'shape' : ''); };
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.isComposing || readOnly || board?.kind !== 'whiteboard' || document.querySelector('.modal-backdrop')) return;
      if ((event.target as Element).closest('input,textarea,select,[contenteditable=true],[data-room-panel]')) return;
      const tool = ({ d: 'pen', h: 'highlighter', e: 'eraser', t: 'text', s: 'select', v: 'hand', r: 'shape' } as Record<string, Tool>)[event.key.toLowerCase()];
      if (tool) { event.preventDefault(); selectTool(tool); }
    };
    window.addEventListener('keydown', shortcut); return () => window.removeEventListener('keydown', shortcut);
  }, [readOnly, board?.kind]);
  // Connection tests report whether this board's changes have come back from the sync server, and how fast.
  const [echo, setEcho] = useState<{ waiting: number; roundTripMs: number | null; connected: boolean } | null>(null);
  useEffect(() => {
    const feed = board && test ? cache.get(board.id).echo : null; if (!feed) { setEcho(null); return; }
    let connected = feed.provider.configuration.websocketProvider.status === 'connected';
    const update = () => setEcho({ waiting: feed.waiting, roundTripMs: feed.roundTripMs, connected }), status = ({ status }: { status: string }) => { connected = status === 'connected'; update(); };
    feed.listeners.add(update); feed.provider.on('status', status); update();
    return () => { feed.listeners.delete(update); feed.provider.off('status', status); };
  }, [board?.id, cache, !!test]);
  // Call layout: docked in a resizable right-hand pane (default) or floating over the board. The drawing toolbar can be hidden.
  const showCall = !!test || (!!bookingId && !readOnly && liveLesson);
  const [docked, setDocked] = useState(() => localStorage.getItem('call-layout') !== 'floating'), [toolsHidden, setToolsHidden] = useState(() => localStorage.getItem('tools-hidden') === 'true');
  const [paneWidth, setPaneWidth] = useState(() => Number(localStorage.getItem('call-pane-width')) || (innerWidth < 600 ? 140 : 280));
  // Everyone who can join the call is asked on arrival: join with chosen devices, or draw without the call.
  const [call, setCall] = useState<CallPreferences | 'lobby' | 'drawing'>('lobby'), joined = showCall && typeof call === 'object', paneShown = joined && docked;
  const [fullscreen, setFullscreen] = useState(!!document.fullscreenElement);
  useEffect(() => { const change = () => setFullscreen(!!document.fullscreenElement); document.addEventListener('fullscreenchange', change); return () => document.removeEventListener('fullscreenchange', change); }, []);
  const toggleFullscreen = () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => undefined);
  const toggleDock = () => { localStorage.setItem('call-layout', docked ? 'floating' : 'docked'); setDocked(!docked); };
  const hideTools = (hidden: boolean) => { localStorage.setItem('tools-hidden', String(hidden)); setToolsHidden(hidden); setPopover(''); };
  const clampPane = (width: number) => Math.round(Math.max(120, Math.min(640, innerWidth - 220, width)));
  const resizePane = (width: number) => { const next = clampPane(width); localStorage.setItem('call-pane-width', String(next)); setPaneWidth(next); };
  const dragPane = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return; event.preventDefault(); const target = event.currentTarget, root = target.closest<HTMLElement>('.lesson-room'); target.setPointerCapture(event.pointerId);
    let width = paneWidth;
    // Resizing the canvas needs no React render of the toolbar, calculator or call for each pointer sample.
    const move = (e: PointerEvent) => { width = clampPane(innerWidth - e.clientX); root?.style.setProperty('--call-pane', `min(${width}px, max(120px, 100vw - 220px))`); };
    const end = () => { resizePane(width); target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', end); target.removeEventListener('pointercancel', end); target.removeEventListener('lostpointercapture', end); };
    target.addEventListener('pointermove', move); target.addEventListener('pointerup', end); target.addEventListener('pointercancel', end); target.addEventListener('lostpointercapture', end);
  };
  const zoomControls = board?.kind === 'whiteboard' && <div className="zoom-controls"><button disabled={locked} title="Zoom out" aria-label="Zoom out" onClick={() => engine?.zoom(.8)}>−</button><span>{Math.round(zoom * 100)}%</span><button disabled={locked} title="Zoom in" aria-label="Zoom in" onClick={() => engine?.zoom(1.25)}>+</button></div>;
  const leave = () => { if (busy) { setError('Wait for the current upload or save to finish before leaving.'); return; } engine?.flushPending(); if (cache.unsaved && !window.confirm('Some changes have not synced yet. Leave this board?')) return; navigate('/'); };
  const remaining = test ? `${Math.floor(test.remaining / 60)}:${String(test.remaining % 60).padStart(2, '0')}` : '';
  return <main style={paneShown ? { '--call-pane': `min(${paneWidth}px, max(120px, 100vw - 220px))` } as CSSProperties : undefined} className={`lesson-room ${paneShown ? 'call-docked' : ''} ${board?.kind === 'code' && codeDark ? 'code-dark' : ''} ${pdfPages.length && board?.kind === 'whiteboard' ? 'has-pdf' : ''}`} aria-label="Lesson room"><header className="lesson-top"><BoardTabs boards={visibleBoards} active={board?.id} readOnly={readOnly} locked={locked} busy={busy} select={setActive} edit={setEditing} remove={setDeleting} reorder={(id, beforeId) => run(() => moveBoard(id, beforeId))} add={addBoard} /><div className="row"><Suspense fallback={null}><Calculator cache={cache} workspace={workspace.key} test={!!test} readOnly={readOnly} author={user.name} /></Suspense>{!test && <ViewLock presence={presence} state={roomState} user={user} />}{showCall && (joined ? <button className="icon-button" title={docked ? 'Float video' : 'Dock video to the side'} aria-label={docked ? 'Float video' : 'Dock video to the side'} onClick={toggleDock}><Icon name={docked ? 'float' : 'dock'} /></button> : call === 'drawing' && <button className="icon-button" title="Join call" aria-label="Join call" onClick={() => setCall('lobby')}><Icon name="camera" /></button>)}{document.fullscreenEnabled && <button className="icon-button" title={fullscreen ? 'Exit full screen' : 'Full screen'} aria-label={fullscreen ? 'Exit full screen' : 'Full screen'} onClick={toggleFullscreen}><Icon name={fullscreen ? 'shrink' : 'expand'} /></button>}{board && !readOnly && !locked && <button className="icon-button" title="Board options" onClick={() => setEditing(board)}><Icon name="more" /></button>}{!test && <small className="board-save-status" role="status">{saveStatus}</small>}{bookingId && <><span className="time-display">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}<span className="muted"> / {booking.data?.booking.durationMin}:00</span></span>{user.role === 'tutor' && liveLesson && <button className="danger" disabled={busy} onClick={() => run(async () => { engine?.flushPending(); await cache.flush(); await api(`/bookings/${bookingId}/end`, {}); await booking.refetch(); })}>End lesson</button>}</>}{test && <span className="time-display" title="Time left in this connection test">Test · {remaining}</span>}<button onClick={leave}>{test ? 'Leave test' : bookingId ? 'Leave lesson' : 'Close board'}</button></div></header>
    {board?.kind === 'code' ? <Suspense fallback={<p className="board-presence">Opening the code editor…</p>}><CodeBoard board={board} cache={cache} readOnly={readOnly} dark={codeDark} setDark={setCodeDark} presence={presence} peers={peers} following={locked && leader.boardId === board.id ? leader.viewport : null} /></Suspense> : <div ref={host} className="board-host" aria-label="Whiteboard canvas" />}
    {bookingId && booking.data?.booking.status === 'confirmed' && clock >= scheduledEnd && clock < autoEnd && <div key={warningStage} className="lesson-end-warning" role="alert">Lesson finished, auto-ending in <span aria-live="off">{Math.floor(autoEndSeconds / 60)}:{String(autoEndSeconds % 60).padStart(2, '0')}</span></div>}
    {bookingId && clock >= autoEnd && <div className="lesson-end-warning" role="status">Lesson finished. The call has ended; your whiteboards remain available.</div>}
    {expired && <div className="modal-backdrop"><div className="modal" role="dialog" aria-modal="true" aria-label="Board session finished"><h2>Board session finished</h2><p>Your {settings.boardSessionMin}-minute session has ended. Start a new session to continue on this board.</p><p role="status">{saveStatus}</p><button className="primary" disabled={busy} onClick={() => run(async () => workspace.restartSession?.())}>Start new board session</button><button onClick={leave}>Close board</button>{actionError && <p role="alert" className="error">{actionError}</p>}</div></div>}
    {locked && <div className="view-lock-notice"><Icon name="lock" size={14} />Following {leader.name} · {leader.device}</div>}
    {/* One wrapper in both layouts, so switching does not remount (and leave) the call. */}
    {joined && <Suspense fallback={null}><aside className={docked ? 'call-pane' : 'call-float'} aria-label="Video call">{docked && <div className="pane-resize" role="separator" aria-orientation="vertical" aria-label="Resize video pane" tabIndex={0} onPointerDown={dragPane} onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); resizePane(paneWidth + (e.key === 'ArrowLeft' ? 20 : -20)); } }} />}<Video bookingId={test ? undefined : bookingId} testId={test ? workspace.key : undefined} docked={docked} preferences={call as CallPreferences} />{docked && zoomControls}</aside></Suspense>}
    {showCall && call === 'lobby' && createPortal(<div className="modal-backdrop call-lobby"><div className="modal"><DeviceCheck onJoin={setCall} close={() => setCall('drawing')} joinLabel={test ? 'Connect test call' : 'Join lesson'} closeLabel="Draw without call" /></div></div>, document.body)}
    {test && board && <div className={`test-banner ${board.kind} ${echo?.connected === false || (echo?.waiting ?? 0) > 0 ? 'waiting' : ''}`} role="status">{!echo?.connected ? 'Connecting the return feed from the server…' : echo.waiting ? `Waiting for the server to return ${echo.waiting} change${echo.waiting === 1 ? '' : 's'}…` : echo.roundTripMs === null ? `Showing ${board.kind === 'code' ? 'the server copy' : 'what the server sends back'} · Draw or type to measure` : `Shown after server round trip · ${echo.roundTripMs} ms`}</div>}
    {bookingId && booking.data && booking.data.booking.status !== 'confirmed' && <div className="board-presence">Lesson {booking.data.booking.status} · Whiteboards remain available.</div>}
    <input type="file" ref={upload} hidden accept="application/pdf,image/png,image/jpeg,image/webp" onChange={e => { const file = e.target.files?.[0]; if (file && pairId) void run(async () => { setPendingFile(await uploadFile(file, pairId, settings)); }); e.target.value = ''; }} />
    {board?.kind === 'whiteboard' && pdfPages.length > 0 && <div className="pdf-navigation"><button aria-label="Previous PDF page" disabled={locked || pdfPages.findIndex(p => p.id === currentPage) <= 0} onClick={() => { const page = pdfPages[pdfPages.findIndex(p => p.id === currentPage) - 1]; if (page) engine?.goTo(page); }}><Icon name="chevron" /></button><label><span className="screen-reader">Page</span><select disabled={locked} aria-label="PDF page" value={currentPage || pdfPages[0]?.id} onChange={e => { const page = pdfPages.find(p => p.id === e.target.value); if (page) engine?.goTo(page); }}>{pdfPages.map((page, index) => <option key={page.id} value={page.id}>{index + 1} / {pdfPages.length}</option>)}</select></label><button aria-label="Next PDF page" disabled={locked || pdfPages.findIndex(p => p.id === currentPage) >= pdfPages.length - 1} onClick={() => { const page = pdfPages[pdfPages.findIndex(p => p.id === currentPage) + 1]; if (page) engine?.goTo(page); }}><Icon name="chevron" /></button></div>}
    {(!board && !boardQuery.isPending) && <div className="empty" style={{ marginTop: 80 }}><h2>No whiteboards yet</h2>{!readOnly && <button className="primary" onClick={() => addBoard()}>Add a whiteboard</button>}</div>}
    {board?.kind === 'whiteboard' && status !== 'connected' && <div className="board-presence" role="status">Reconnecting · Keep writing — changes sync when you’re back.</div>}
    {user.role === 'parent' && <div className="board-presence">Read-only · Your child’s whiteboards</div>}
    {(error || boardQuery.error || actionError || roomState.error) && <div className="board-presence error" role="alert" onClick={() => setError('')}>{error || actionError || boardQuery.error?.message || roomState.error}</div>}
    {new URLSearchParams(location.search).has('debug') && <div ref={debug} className="debug-overlay" />}
    {board?.kind === 'whiteboard' && <>{!paneShown && zoomControls}{!readOnly && toolsHidden && <button className="tools-show" title="Show drawing tools" aria-label="Show drawing tools" onClick={() => hideTools(false)}><Icon name="pen" /><Icon name="chevron" size={16} /></button>}{!readOnly && !toolsHidden && <div className="lesson-tools" role="toolbar" aria-label="Drawing tools">
      {tools.map(([tool, icon, label]) => <button key={tool} className={`${options.tool === tool ? 'active' : ''} ${['shape', 'text', 'select', 'hand'].includes(tool) ? 'secondary-tool' : ''}`} title={`${label}${({ pen: ' (D)', highlighter: ' (H)', eraser: ' (E)', text: ' (T)', select: ' (S)', hand: ' (V)', shape: ' (R)' })[tool]}`} aria-label={label} aria-pressed={options.tool === tool} onClick={() => selectTool(tool)}><Icon name={icon} /></button>)}
      <span className="tool-divider" /><button aria-label="Colour" onClick={() => setPopover(popover === 'colour' ? '' : 'colour')}><span className="colour-dot" style={{ background: options.colour }} /></button><button aria-label="Size" className="secondary-tool" onClick={() => setPopover(popover === 'size' ? '' : 'size')}><span className="colour-dot" style={{ width: Math.min(20, options.size + 4), height: Math.min(20, options.size + 4), background: 'currentColor' }} /></button>
      {pairId && <><span className="tool-divider" /><button title="Add file" className="secondary-tool" disabled={busy} onClick={() => upload.current?.click()}><Icon name="file" /></button></>}<span className="tool-divider" /><button title="Undo" disabled={!history.undo} onClick={() => board && cache.get(board.id).undo.undo()}><Icon name="undo" /></button><button title="Redo" disabled={!history.redo} className="secondary-tool" onClick={() => board && cache.get(board.id).undo.redo()}><Icon name="redo" /></button><button title="More tools" onClick={() => setPopover(popover === 'more' ? '' : 'more')}><Icon name="more" /></button><span className="tool-divider" /><button className="tools-hide" title="Hide drawing tools" aria-label="Hide drawing tools" onClick={() => hideTools(true)}><Icon name="chevron" /></button>
      {popover && <div className="popover"><div className="row between"><small>{popover === 'colour' ? `${options.tool === 'highlighter' ? 'Highlighter' : 'Pen'} colour` : popover === 'size' ? 'Stroke size' : 'Tools'}</small><button title="Close tools" onClick={() => setPopover('')}><Icon name="close" size={16} /></button></div>
        {popover === 'colour' && <><div className="swatches">{colours.map(colour => <button key={colour} aria-label={`Colour ${colour}`} aria-pressed={options.colour === colour} onClick={() => setOptions(o => ({ ...o, colour }))}><span className="colour-dot" style={{ background: colour, outline: colour === options.colour ? '2px solid var(--accent)' : '' }} /></button>)}</div><div className="custom-colour"><button aria-label="Last custom colour" onClick={() => setOptions(o => ({ ...o, colour: customColour }))}><span className="colour-dot" style={{ background: customColour }} /></button><label className="button custom-picker">Custom colour…<input aria-label="Custom colour" type="color" value={customColour} onChange={e => { const colour = e.target.value; setCustomColour(colour); localStorage.setItem('custom-colour', colour); setOptions(o => ({ ...o, colour })); }} /></label></div></>}

        {popover === 'size' && <><div className="row">{[2, 4, 8, 16].map(size => <button key={size} aria-label={`Size ${size}`} onClick={() => setOptions(o => ({ ...o, size }))}><span className="colour-dot" style={{ width: size + 4, height: size + 4, background: 'currentColor' }} /></button>)}</div><input aria-label="Stroke size" type="range" min="1" max="40" value={options.size} onChange={e => setOptions(o => ({ ...o, size: Number(e.target.value) }))} /></>}
        {popover === 'shape' && <div className="stack-sm">{(['line', 'arrow', 'rect', 'ellipse'] as const).map(shape => <button key={shape} style={{ width: '100%' }} onClick={() => { setOptions(o => ({ ...o, shape, tool: 'shape' })); setPopover(''); }}>{shape === 'rect' ? 'Rectangle' : shape[0]!.toUpperCase() + shape.slice(1)}</button>)}</div>}
        {popover === 'more' && <div className="stack-sm">{pairId && <button style={{ width: '100%' }} disabled={busy} onClick={() => { setPopover(''); upload.current?.click(); }}>Add file</button>}{tools.slice(3).map(([tool, , label]) => <button style={{ width: '100%' }} key={tool} onClick={() => selectTool(tool)}>{label}</button>)}<button style={{ width: '100%' }} onClick={() => setPopover('size')}>Stroke size</button><button style={{ width: '100%' }} onClick={() => engine?.unlockDocuments()}>Unlock documents</button><button style={{ width: '100%' }} onClick={() => engine?.duplicateSelected()}>Duplicate selected · Ctrl/Cmd D</button><button style={{ width: '100%' }} onClick={() => engine?.deleteSelected()}>Delete selected</button></div>}
      </div>}
    </div>}</>}
    {editing && <div className="modal-backdrop" onClick={() => setEditing(null)}><form className="modal" onClick={e => e.stopPropagation()} onSubmit={e => { e.preventDefault(); update({ title: String(new FormData(e.currentTarget).get('title')) }); }}><h2>Board options</h2><label>Name<input name="title" defaultValue={editing.title} required maxLength={100} /></label><div className="row"><button type="button" disabled={busy || visibleBoards[0]?.id === editing.id} onClick={() => run(() => reorder(-1))}>Move left</button><button type="button" disabled={busy || visibleBoards.at(-1)?.id === editing.id} onClick={() => run(() => reorder(1))}>Move right</button></div><div className="modal-actions"><button type="button" className="danger" onClick={() => update({ archived: true })}>{test ? 'Delete tab' : 'Archive board'}</button><button className="primary">Save name</button></div></form></div>}
    {deleting && <div className="modal-backdrop"><div className="modal stack-sm" role="dialog" aria-modal="true" aria-labelledby="delete-tab-title"><h2 id="delete-tab-title">Delete “{deleting.title}”?</h2><p>{test ? 'This removes the tab from your test on every device.' : 'This removes the tab for both of you. Its contents can be restored from the student profile.'}</p><div className="modal-actions"><button disabled={busy} onClick={() => setDeleting(null)}>Cancel</button><button className="danger" disabled={busy} onClick={() => run(async () => { await workspace.update(deleting.id, { archived: true }); setDeleting(null); })}>Delete tab</button></div>{actionError && <p className="error" role="alert">{actionError}</p>}</div></div>}
    {pendingFile && <div className="modal-backdrop"><div className="modal stack-sm upload-choice"><header className="row"><span className="file-icon">{pendingFile.pageCount ? 'PDF' : 'IMG'}</span><div><h2>Where should this go?</h2><small>{pendingFile.name}{pendingFile.pageCount ? ` · ${pendingFile.pageCount} pages` : ''}</small></div></header><button className="upload-option selected" aria-label="Add to this board" disabled={busy || board?.kind !== 'whiteboard'} onClick={() => run(() => placeFile(false))}><Icon name="file" /><span><strong>Add to this board</strong><small>Pages go below what’s on “{board?.title}”</small></span></button><button className="upload-option" aria-label="Open on a new board" disabled={busy} onClick={() => run(() => placeFile(true))}><Icon name="plus" /><span><strong>Open on a new board</strong><small>New tab named “{pendingFile.name}”</small></span></button><button className="text-button upload-cancel" onClick={() => setPendingFile(null)}>Cancel</button>{actionError && <p className="error">{actionError}</p>}</div></div>}
  </main>;
}
