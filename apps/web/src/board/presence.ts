import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { HocuspocusProvider } from '@hocuspocus/provider';
import * as Y from 'yjs';
import type { RoomMessage, RoomState, Viewport } from '@lessonboard/shared';
import { api } from '../api';

type State = RoomState & { selfId: string; connected: boolean; error: string };
export class RoomPresence {
  private provider?: HocuspocusProvider;
  private document?: Y.Doc;
  private listeners = new Set<() => void>();
  private state: State = { devices: [], leaderId: null, selfId: '', connected: false, error: '' };
  private view: Extract<RoomMessage, { type: 'view' }> = { type: 'view', boardId: null, viewport: null, device: localStorage.getItem('board-device-name') || (/Android|iPad|iPhone/i.test(navigator.userAgent) ? 'Tablet' : 'Computer') };
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private url: string, private pairId: string, private boardSession?: string) {}
  get deviceName() { return this.view.device; }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private change(data: Partial<State>) { this.state = { ...this.state, ...data }; this.listeners.forEach(listener => listener()); }
  connect() {
    this.document = new Y.Doc();
    this.provider = new HocuspocusProvider({ url: this.url, name: `room:${this.pairId}`, document: this.document,
      token: async () => (await api<{ token: string }>(`/pairs/${this.pairId}/room-token`, { boardSession: this.boardSession })).token,
      onSynced: ({ state }) => { if (state) { this.change({ connected: true, error: '' }); this.send({ type: 'hello' }); this.send(this.view); } },
      onDisconnect: () => this.change({ connected: false, devices: [], leaderId: null }),
      onStateless: ({ payload }) => {
        const message = JSON.parse(payload);
        if (message.type === 'welcome') this.change({ selfId: message.deviceId });
        if (message.type === 'room') this.change({ devices: message.devices, leaderId: message.leaderId });
        if (message.type === 'room-error') this.change({ error: message.message });
      },
    });
  }
  private send(message: RoomMessage) { if (this.state.connected) this.provider?.sendStateless(JSON.stringify(message)); }
  setView(boardId: string | null, viewport: Viewport | null) {
    if (this.view.boardId === boardId && JSON.stringify(this.view.viewport) === JSON.stringify(viewport)) return;
    this.view = { ...this.view, boardId, viewport };
    this.timer ??= setTimeout(() => { this.timer = undefined; this.send(this.view); }, 50);
  }
  rename(device: string) { this.view.device = device.trim().slice(0, 40) || 'Device'; localStorage.setItem('board-device-name', this.view.device); this.send(this.view); }
  lock(deviceId: string | null) { this.change({ error: '' }); this.send({ type: 'lock', deviceId }); }
  destroy() { clearTimeout(this.timer); this.timer = undefined; this.provider?.destroy(); this.document?.destroy(); }
}
/** A null pair (a connection test) has no shared view presence. */
export function useRoomPresence(url: string, pairId: string | null, boardSession?: string) {
  const presence = useMemo(() => new RoomPresence(url, pairId ?? '', boardSession), [url, pairId, boardSession]);
  useEffect(() => { if (pairId) presence.connect(); return () => presence.destroy(); }, [presence, pairId]);
  return { presence, state: useSyncExternalStore(presence.subscribe, presence.getSnapshot) };
}
