import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { BoardElement, User } from '@lessonboard/shared';
import { api } from '../api';
import { BoardRecovery } from './recovery';
export type Connection = ReturnType<typeof createConnection>;
export function createConnection(boardId: string, url: string, user: User, boardSession?: string, notify = () => {}) {
  const doc = new Y.Doc(), origin = { userId: user.id };
  const elements = doc.getMap<BoardElement>('elements');
  const undo = new Y.UndoManager(elements, { trackedOrigins: new Set([origin]), captureTimeout: Number.MAX_SAFE_INTEGER });
  const test = boardId.match(/^test:([^/]+)(?:\/(.+))?$/);
  const calculator = boardId.startsWith('calculator:');
  const tokenPath = calculator ? `/pairs/${boardId.slice(11)}/calculator-token` : test ? `/connection-tests/${test[1]}/token` : `/boards/${boardId}/token`, body = test?.[2] ? { tab: test[2] } : { boardSession };
  const token = async () => (await api<{ token: string }>(tokenPath, body)).token;
  const provider = new HocuspocusProvider({ url, name: boardId, document: doc, token });
  provider.setAwarenessField('user', { id: user.id, name: user.name, colour: user.role === 'tutor' ? '#1f3fa8' : '#7040a0', color: user.role === 'tutor' ? '#1f3fa8' : '#7040a0', colorLight: '#e8ecf8' });
  // Connection tests display a second, receive-only copy of the document on its own socket. It contains only
  // what the sync server has accepted and sent back, so the screen proves the round trip instead of showing local edits.
  const echo = test ? createEcho(boardId, url, token, doc) : null;
  const recovery = !test && user.role !== 'parent' ? new BoardRecovery(doc, provider, `${user.id}:${boardId}`, notify) : null;
  return { doc, origin, elements, undo, provider, recovery, usedAt: Date.now(), echo, view: null as { x: number; y: number; scale: number } | null, mirror: echo?.doc ?? doc, shown: echo?.doc.getMap<BoardElement>('elements') ?? elements };
}
function createEcho(name: string, url: string, token: () => Promise<string>, sent: Y.Doc) {
  const doc = new Y.Doc(), provider = new HocuspocusProvider({ url, name, document: doc, token });
  provider.awareness?.setLocalState(null);
  const pending: { clock: number; at: number }[] = [], listeners = new Set<() => void>();
  const state = { provider, doc, roundTripMs: null as number | null, get waiting() { return pending.length; }, listeners };
  const notify = () => listeners.forEach(listener => listener());
  sent.on('afterTransaction', transaction => { if (transaction.local && transaction.afterState.get(sent.clientID) !== transaction.beforeState.get(sent.clientID)) { pending.push({ clock: transaction.afterState.get(sent.clientID)!, at: performance.now() }); notify(); } });
  doc.on('update', () => {
    const received = Y.decodeStateVector(Y.encodeStateVector(doc)).get(sent.clientID) ?? 0; let changed = false;
    while (pending[0] && pending[0].clock <= received) { state.roundTripMs = Math.round(performance.now() - pending.shift()!.at); changed = true; }
    if (changed) notify();
  });
  return state;
}
export class BoardConnections {
  private entries = new Map<string, Connection>();
  private sharedEntries = new Map<string, Connection>();
  private listeners = new Set<() => void>();
  private stopped = false;
  constructor(private url: string, private user: User, private boardSession?: string) {}
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private notify = () => this.listeners.forEach(listener => listener());
  snapshot = () => {
    const all = [...this.entries.values(), ...this.sharedEntries.values()];
    const error = all.find(c => c.recovery?.error)?.recovery?.error;
    return (error && (this.unsaved ? error : 'All changes saved. Browser recovery unavailable for offline edits.')) || (this.unsaved ? 'Saving changes… Keep this tab open.' : 'All changes saved');
  };
  async flush() {
    const all = [...this.entries.values(), ...this.sharedEntries.values()];
    all.forEach(c => { c.provider.connect(); c.recovery?.checkpoint(); });
    const deadline = Date.now() + 10000;
    while (this.unsaved && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
    if (this.unsaved) throw new Error('Changes are still saving. Keep this tab open and try again when connected.');
  }
  suspend() { this.stopped = true; [...this.entries.values(), ...this.sharedEntries.values()].forEach(c => c.provider.disconnect()); }

  get(id: string) {
    let entry = this.entries.get(id);
    if (!entry) { entry = createConnection(id, this.url, this.user, this.boardSession, this.notify); this.entries.set(id, entry); }
    entry.usedAt = Date.now(); if (!this.stopped) entry.provider.connect(); void entry.echo?.provider.connect();
    // Keep documents in memory for offline changes, with three recent tabs connected; unsaved tabs stay connected until saved.
    const recent = [...this.entries.values()].sort((a, b) => b.usedAt - a.usedAt);
    recent.slice(3).filter(c => !c.provider.hasUnsyncedChanges && !c.recovery?.unsaved).forEach(c => { c.provider.disconnect(); c.echo?.provider.disconnect(); });
    return entry;
  }
  shared(id: string) {
    let connection = this.sharedEntries.get(id);
    if (!connection) { connection = createConnection(id, this.url, this.user, this.boardSession, this.notify); this.sharedEntries.set(id, connection); }
    return connection;
  }
  get unsaved() { return [...this.entries.values(), ...this.sharedEntries.values()].some(c => c.provider.hasUnsyncedChanges || !!c.recovery?.unsaved); }
  destroy() { this.entries.forEach(destroyConnection); this.sharedEntries.forEach(destroyConnection); this.entries.clear(); this.sharedEntries.clear(); }
}
export function destroyConnection(c: Connection) { c.recovery?.destroy(); c.provider.destroy(); c.echo?.provider.destroy(); c.undo.destroy(); c.doc.destroy(); c.echo?.doc.destroy(); }
