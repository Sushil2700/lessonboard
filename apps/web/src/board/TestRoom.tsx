import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import type { Board } from '@lessonboard/shared';
import { useApp } from '../App';
import { api, socketUrl } from '../api';
import { Page } from '../BookingPages';
import { createConnection, destroyConnection, type Connection } from './connection';
import { LessonRoom } from './Room';

type Tab = { kind: Board['kind']; title: string; order: number };
export function TestRoom() {
  const { id } = useParams(), { settings } = useApp();
  const test = useQuery({ queryKey: ['connection-test', id], queryFn: () => api<{ id: string; expiresAt: string }>(`/connection-tests/${id}`), retry: false });
  const [now, setNow] = useState(Date.now());
  const remaining = test.data ? Math.max(0, Math.ceil((new Date(test.data.expiresAt).getTime() - now) / 1000)) : 0;
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(timer); }, []);
  if (test.data && remaining > 0) return <TestWorkspace id={test.data.id} remaining={remaining} />;
  return <Page title="Connection test" back="/"><p role="status">{test.error?.message || (test.isPending ? 'Opening your test…' : `This ${settings.connectionTestMin}-minute connection test has ended. Your camera and microphone have stopped.`)} <Link to="/">Back to Home</Link></p></Page>;
}
/**
 * A private copy of the lesson room. Its tab list is a Yjs document (`test:<id>`) and each tab is its own
 * document (`test:<id>/<tab>`). Tabs, drawings and video are shown as received back from the servers.
 */
function TestWorkspace({ id, remaining }: { id: string; remaining: number }) {
  const { user } = useApp(), [tabs, setTabs] = useState<Connection | null>(null), [boards, setBoards] = useState<Board[]>();
  useEffect(() => {
    const connection = createConnection(`test:${id}`, socketUrl('/sync'), user), sent = connection.doc.getMap<Tab>('tabs'), shown = connection.mirror.getMap<Tab>('tabs');
    const list = () => setBoards([...shown.entries()].map(([tab, value]) => ({ id: `test:${id}/${tab}`, pairId: id, kind: value.kind, title: value.title, sortOrder: value.order, archivedAt: null })).sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)));
    // Every device writes the same first tab, so starting on two devices at once still gives one tab.
    const synced = ({ state }: { state: boolean }) => { if (state && !shown.size) connection.doc.transact(() => sent.set(id, { kind: 'whiteboard', title: 'Whiteboard', order: 0 }), connection.origin); };
    shown.observe(list); connection.echo?.provider.on('synced', synced); setTabs(connection);
    return () => { shown.unobserve(list); connection.echo?.provider.off('synced', synced); destroyConnection(connection); setTabs(null); setBoards(undefined); };
  }, [id, user.id]);
  const map = () => tabs!.doc.getMap<Tab>('tabs'), tabId = (boardId: string) => boardId.slice(boardId.indexOf('/') + 1);
  const change = (write: (tabs: ReturnType<typeof map>) => void) => { if (!tabs) throw new Error('The test is still connecting'); tabs.doc.transact(() => write(map()), tabs.origin); };
  return <LessonRoom workspace={{
    key: id, boards, pending: !boards, refresh: () => undefined, test: { remaining },
    add: async (kind, title) => {
      const tab = crypto.randomUUID();
      change(tabs => tabs.set(tab, { kind, title: title ?? (kind === 'code' ? 'Code' : 'Whiteboard'), order: Math.max(0, ...[...tabs.values()].map(t => t.order + 1)) }));
      return `test:${id}/${tab}`;
    },
    update: async (boardId, data) => change(tabs => { const tab = tabs.get(tabId(boardId)); if (!tab) return; if (data.archived) tabs.delete(tabId(boardId)); else if (data.title) tabs.set(tabId(boardId), { ...tab, title: data.title }); }),
    move: async (boardId, beforeId) => change(tabs => {
      const order = [...tabs.entries()].sort(([, a], [, b]) => a.order - b.order).map(([key]) => key).filter(key => key !== tabId(boardId));
      order.splice(beforeId ? Math.max(0, order.indexOf(tabId(beforeId))) : order.length, 0, tabId(boardId));
      order.forEach((key, index) => tabs.set(key, { ...tabs.get(key)!, order: index }));
    }),
  }} />;
}
