import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { messageSchema, fileSchema, type FileRecord } from '@lessonboard/shared';
import { z } from 'zod';
import { useApp } from './App';
import { api } from './api';
import { useAction, useThreads } from './hooks';
import { formatDate, formatTime } from './BookingPages';
import { uploadFile } from './uploads';
import { Icon } from './icons';
const pageSchema = z.object({ hasMore: z.boolean(), messages: messageSchema.array() });
export function MessagesPage({ threadId }: { threadId?: string }) {
  const params = useParams(), id = threadId ?? params.id, { user, settings } = useApp(), threads = useThreads(), navigate = useNavigate(), query = useQueryClient();
  // A student with one tutor goes straight to that conversation; several tutors get the conversation list.
  const list = user.role !== 'student' || (threads.data?.length ?? 0) > 1, selected = threads.data?.find(t => t.id === id) ?? (!list ? threads.data?.[0] : undefined);
  const history = useInfiniteQuery({ queryKey: ['messages', selected?.id], queryFn: async ({ pageParam }) => pageSchema.parse(await api(`/threads/${selected!.id}/messages${pageParam ? `?before=${pageParam}` : ''}`)), enabled: !!selected, initialPageParam: '', getNextPageParam: page => page.hasMore ? page.messages[0]?.id : undefined, refetchInterval: 30_000 });
  const { run, error, busy } = useAction(), [text, setText] = useState(''), [attachment, setAttachment] = useState<FileRecord | null>(null), bottom = useRef<HTMLDivElement>(null), upload = useRef<HTMLInputElement>(null);
  const activeThread = useRef(selected?.id); activeThread.current = selected?.id;
  const messages = history.data?.pages.slice().reverse().flatMap(p => p.messages) ?? [], last = messages.at(-1), tz = user.timezone || settings.timezone;
  useEffect(() => { setText(''); setAttachment(null); }, [selected?.id]);
  useEffect(() => {
    if (!selected || !last) return; bottom.current?.scrollIntoView({ block: 'end' });
    const markRead = () => { if (!selected.readOnly && document.visibilityState === 'visible') void api(`/threads/${selected.id}/read`, { lastId: last.id }).then(() => query.invalidateQueries({ queryKey: ['threads'] })).catch(() => {}); };
    markRead(); document.addEventListener('visibilitychange', markRead); return () => document.removeEventListener('visibilitychange', markRead);
  }, [selected?.id, last?.id]);
  const openFile = async (fileId: string) => { const { url } = await api<{ url: string }>(`/files/${fileId}/url`); window.open(url, '_blank', 'noopener'); };
  const Container = threadId ? 'div' : 'main';
  return <Container className={`messages-layout ${threadId ? 'embedded-conversation' : ''} ${selected ? 'conversation-open' : ''}`}>
    {!threadId && list && <aside className="conversation-list"><h1>Messages</h1>{threads.data?.filter(t => !t.readOnly || t.id === selected?.id).map(thread => <Link className={`sidebar-item ${selected?.id === thread.id ? 'active' : ''}`} key={thread.id} to={`/messages/${thread.id}`}><strong>{thread.name}</strong><small>{user.role === 'student' ? 'Your tutor' : thread.kind === 'parent_tutor' ? `Parent conversation · ${thread.studentName}` : thread.readOnly ? `Read-only · ${thread.studentName}` : thread.studentName}</small>{thread.unread > 0 && <span className="badge">{thread.unread}</span>}</Link>)}</aside>}
    {selected ? <section className="conversation"><header className="conversation-header">{list && <button className="mobile-back" aria-label="Back to conversations" onClick={() => navigate('/messages')}>‹</button>}<div className="avatar">{selected.name.slice(0, 1)}</div><div><h2>{selected.name}</h2><small>{selected.readOnly ? 'Student–tutor conversation · read-only' : selected.kind === 'parent_tutor' ? 'Private parent–tutor conversation' : user.role === 'student' ? 'Your tutor' : 'Student conversation'}</small></div></header>
      <div className="message-history">{history.hasNextPage && <button disabled={history.isFetchingNextPage} onClick={() => history.fetchNextPage()}>{history.isFetchingNextPage ? 'Loading…' : 'Load earlier messages'}</button>}{history.isPending ? <p role="status">Loading messages…</p> : !history.error && !messages.length && <div className="empty"><h2>No messages yet</h2><p className="muted">Your conversation starts here.</p></div>}{messages.map((message, i) => <div key={message.id}><p className="message-date">{i === 0 || message.createdAt.slice(0, 10) !== messages[i - 1]?.createdAt.slice(0, 10) ? formatDate(message.createdAt, tz) : ''}</p><div className={`message ${message.senderId === user.id ? 'mine' : ''}`}>{message.body && <div className="bubble">{message.body}</div>}{message.file && <button className="attachment" onClick={() => run(() => openFile(message.file!.id))}><span className="file-icon">{message.file.mime === 'application/pdf' ? 'PDF' : 'IMG'}</span><span><strong>{message.file.name}</strong><small>{message.file.pageCount ? `${message.file.pageCount} pages · ` : ''}{(message.file.sizeBytes / 1024 / 1024).toFixed(1)} MB</small></span></button>}<small>{formatTime(message.createdAt, tz)}{message.senderId === user.id && message.readAt ? ' · Read' : ''}</small></div></div>)}<div ref={bottom} /></div>
      {(error || history.error) && <p className="error" role="alert">{error || history.error?.message}</p>}
      {selected.readOnly ? <p className="notice">You can read your child’s conversation. Use your own tutor thread to send messages.</p> : <form className="message-composer" onSubmit={e => { e.preventDefault(); void run(async () => { await api(`/threads/${selected.id}/messages`, { body: text, fileId: attachment?.id }); if (activeThread.current === selected.id) { setText(current => current === text ? '' : current); setAttachment(current => current?.id === attachment?.id ? null : current); } await query.invalidateQueries({ queryKey: ['messages', selected.id] }); await query.invalidateQueries({ queryKey: ['threads'] }); }); }}>
        {attachment && <div className="attachment-preview"><span>{attachment.name}</span><button type="button" onClick={() => setAttachment(null)} aria-label="Remove attachment">×</button></div>}
        <input type="file" hidden ref={upload} accept="application/pdf,image/png,image/jpeg,image/webp" onChange={e => { const file = e.target.files?.[0]; if (file) void run(async () => { const result = await uploadFile(file, selected.pairId, settings, selected.id); if (activeThread.current === selected.id) setAttachment(fileSchema.parse(result)); }); e.target.value = ''; }} />
        <button type="button" className="icon-button" title="Attach a file" disabled={busy} onClick={() => upload.current?.click()}><Icon name="attachment" size={24} /></button><textarea aria-label={`Message ${selected.name}`} value={text} onChange={e => setText(e.target.value)} placeholder={`Message ${selected.name}`} maxLength={10000} rows={1} /><button className="primary message-send" aria-label="Send" disabled={busy || !text.trim() && !attachment}><Icon name="arrow" size={24} /></button>
      </form>}
    </section> : <div className="empty"><h2>Messages</h2><p className="muted">Choose a conversation.</p>{threads.error && <p className="error">{threads.error.message}</p>}</div>}
  </Container>;
}
