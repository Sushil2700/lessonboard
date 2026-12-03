import { Server } from '@hocuspocus/server';
import { randomUUID } from 'node:crypto';
import { Database } from '@hocuspocus/extension-database';
import * as Y from 'yjs';
import { jwtVerify } from 'jose';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { db } from '@lessonboard/api/db';
import { boards, boardEvents, calculators, sessions, users, yjsDocuments } from '@lessonboard/api/schema';
import { loadTestDocument, parseTestDocument, saveTestDocument, testAccess } from '@lessonboard/api/connection-tests';
import { pairAccess } from '@lessonboard/api/access';
import { safeUser } from '@lessonboard/api/auth';
import { settings } from '@lessonboard/api/config';
import { needsConsent } from '@lessonboard/api/legal';
import { log } from '@lessonboard/api/logging';
import { roomMessageSchema, type RoomDevice } from '@lessonboard/shared';
import { activeBoardLesson } from '@lessonboard/api/board-session';
import { RoomPresence } from './room-state.js';

type Context = { userId: string; sessionId: string; readOnly: boolean; name: string; colour: string; deviceId: string; role: RoomDevice['role']; expiresAt?: Date; boardSessionExpiresAt?: number; timer?: ReturnType<typeof setTimeout> };
const rooms = new Map<string, RoomPresence>();
const isRoom = (name: string) => name.startsWith('room:');
const isCalculator = (name: string) => /^calculator:[0-9a-f-]{36}$/.test(name);
const isTest = (name: string) => name.startsWith('test:');
const key = new TextEncoder().encode(settings.SESSION_SECRET);
const previous = new Map<string, Map<string, unknown>>();
const writes = new Map<string, Promise<void>>();
function queue(name: string, write: () => Promise<void>) {
  const next = (writes.get(name) ?? Promise.resolve()).then(async () => {
    for (let attempt = 0; ; attempt++) {
      try { await write(); return; }
      catch (error) {
        const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
        if (code === '23503') { if (isCalculator(name)) return; const [board] = await db.select({ id: boards.id }).from(boards).where(eq(boards.id, name)); if (!board) return; }
        log('sync', 'Retrying board persistence', { boardId: name, code });
        await new Promise(resolve => setTimeout(resolve, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))));
      }
    }
  });
  writes.set(name, next); next.catch(error => { log('sync', 'Board persistence failed', { boardId: name, code: (error as { code?: string }).code }); });
  return next;
}
async function saveCalculator(name: string, state: Uint8Array) {
  await queue(name, async () => {
    await db.insert(calculators).values({ pairId: name.slice(11), state: Buffer.from(state) }).onConflictDoUpdate({ target: calculators.pairId, set: { state: Buffer.from(state), updatedAt: new Date() } });
  });
}
async function access(context: Context, boardId: string) {
  const [entry] = await db.select({ user: users }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(and(eq(sessions.id, context.sessionId), eq(sessions.userId, context.userId), gt(sessions.expiresAt, new Date())));
  if (!entry) throw new Error('Session is no longer available');
  if (await needsConsent(entry.user.id)) throw new Error('Accept the updated terms before opening this board');
  if (entry.user.role === 'admin') throw new Error('Administrators do not join lesson boards');
  context.name = entry.user.name; context.role = entry.user.role; context.colour = entry.user.role === 'tutor' ? '#1f3fa8' : '#7040a0';
  if (isTest(boardId)) { const test = await testAccess(safeUser(entry.user), parseTestDocument(boardId).testId); context.expiresAt = test.expiresAt; return { readOnly: false }; }
  const board = isCalculator(boardId) ? { pairId: boardId.slice(11) } : isRoom(boardId) ? { pairId: boardId.slice(5) } : (await db.select().from(boards).where(eq(boards.id, boardId)))[0];
  if (!board) throw new Error('Board is no longer available');
  const membership = await pairAccess(safeUser(entry.user), board.pairId);
  if (context.boardSessionExpiresAt && Date.now() >= context.boardSessionExpiresAt && !await activeBoardLesson(board.pairId)) throw new Error('Board session finished');
  return membership;
}
const server = new Server<Context>({
  port: settings.SYNC_PORT, debounce: 2000, maxDebounce: 2000,
  extensions: [new Database({
    async fetch({ documentName }) { if (isRoom(documentName)) return null; if (isTest(documentName)) return loadTestDocument(documentName); if (isCalculator(documentName)) return (await db.select().from(calculators).where(eq(calculators.pairId, documentName.slice(11))))[0]?.state ?? null; const [row] = await db.select().from(yjsDocuments).where(eq(yjsDocuments.name, documentName)); return row?.state ?? null; },
    async store({ documentName, state }) {
      if (isRoom(documentName)) return;
      if (isTest(documentName)) { await saveTestDocument(documentName, state); return; }
      if (isCalculator(documentName)) { await saveCalculator(documentName, state); return; }
      await queue(documentName, async () => {
        await db.insert(yjsDocuments).values({ name: documentName, state: Buffer.from(state) }).onConflictDoUpdate({ target: yjsDocuments.name, set: { state: Buffer.from(state), updatedAt: new Date() } });
      });
    },
  })],
  async onAuthenticate(data) {
    const { payload } = await jwtVerify(data.token, key, { issuer: settings.APP_URL, audience: 'sync', algorithms: ['HS256'] });
    if (payload.boardId !== data.documentName || !payload.sub || typeof payload.sessionId !== 'string') throw new Error('Invalid board token');
    const context: Context = { userId: payload.sub, sessionId: payload.sessionId, readOnly: false, name: '', colour: '', deviceId: randomUUID(), role: 'student', boardSessionExpiresAt: typeof payload.boardSessionExpiresAt === 'number' ? payload.boardSessionExpiresAt : Date.now() + settings.BOARD_SESSION_MIN * 60_000 };
    const membership = await access(context, data.documentName);
    context.readOnly = membership.readOnly; data.connectionConfig.readOnly = isRoom(data.documentName) || membership.readOnly;
    return context;
  },
  async connected({ documentName, connection, context }) {
    if (isTest(documentName) && context.expiresAt) { context.timer = setTimeout(() => { connection.close({ code: 4403, reason: 'Connection test expired' }); connection.webSocket.close(4403, 'Connection test expired'); }, Math.max(0, context.expiresAt.getTime() - Date.now())); context.timer.unref(); return; }
    if (!isRoom(documentName)) return;
    let room = rooms.get(documentName); if (!room) { room = new RoomPresence(); rooms.set(documentName, room); }
    room.join({ id: context.deviceId, userId: context.userId, name: context.name, role: context.role });
    connection.sendStateless(JSON.stringify({ type: 'welcome', deviceId: context.deviceId }));
    connection.document.broadcastStateless(JSON.stringify({ type: 'room', ...room.snapshot() }));
  },
  async onStateless({ documentName, document, connection, payload }) {
    if (!isRoom(documentName)) {
      if (isTest(documentName) || payload.length > 200) return;
      try {
        const message = JSON.parse(payload);
        if (message.type !== 'persist' || typeof message.id !== 'string' || message.id.length > 100) return;
        await access(connection.context, documentName);
        // A barrier on the same socket: capture the current document and acknowledge only after its database write.
        const state = Buffer.from(Y.encodeStateAsUpdate(document));
        if (isCalculator(documentName)) await saveCalculator(documentName, state);
        else await queue(documentName, async () => {
          await db.insert(yjsDocuments).values({ name: documentName, state }).onConflictDoUpdate({ target: yjsDocuments.name, set: { state, updatedAt: new Date() } });
        });
        connection.sendStateless(JSON.stringify({ type: 'persisted', id: message.id }));
      } catch { connection.sendStateless(JSON.stringify({ type: 'persist-error' })); }
      return;
    }
    const context = connection.context as Context, room = rooms.get(documentName); if (!room) return;
    try {
      if (payload.length > 4096) throw new Error('Room message is too large');
      const message = roomMessageSchema.parse(JSON.parse(payload));
      if (message.type === 'view' && message.boardId) {
        const [board] = await db.select({ id: boards.id }).from(boards).where(and(eq(boards.id, message.boardId), eq(boards.pairId, documentName.slice(5)), isNull(boards.archivedAt)));
        if (!board) throw new Error('Active board not found in this workspace');
      }
      room.receive(context.deviceId, message);
      if (message.type === 'hello') connection.sendStateless(JSON.stringify({ type: 'welcome', deviceId: context.deviceId }));
      document.broadcastStateless(JSON.stringify({ type: 'room', ...room.snapshot() }));
    } catch (error) { connection.sendStateless(JSON.stringify({ type: 'room-error', message: error instanceof Error ? error.message : 'Invalid room message' })); }
  },
  async onDisconnect({ documentName, document, context }) {
    if (context?.timer) clearTimeout(context.timer);
    if (!isRoom(documentName) || !context?.deviceId) return;
    const room = rooms.get(documentName); room?.leave(context.deviceId);
    if (room) document.broadcastStateless(JSON.stringify({ type: 'room', ...room.snapshot() }));
  },
  async beforeHandleMessage({ context, documentName, connection }) {
    const membership = await access(context, documentName);
    connection.readOnly = isRoom(documentName) || membership.readOnly;
  },
  async beforeHandleAwareness({ context, states }) {
    if (!context) return;
    for (const state of states.values()) if (state.user) Object.assign(state.user, { id: context.userId, name: context.name, colour: context.colour, color: context.colour });
  },
  async afterLoadDocument({ documentName, document }) {
    if (isRoom(documentName) || isTest(documentName) || isCalculator(documentName)) return;
    previous.set(documentName, new Map(document.getMap('elements').entries()));
  },
  async onChange({ documentName, document, context }) {
    if (isRoom(documentName)) return;
    if (isTest(documentName)) { await saveTestDocument(documentName, Y.encodeStateAsUpdate(document)); return; }
    if (isCalculator(documentName)) { await saveCalculator(documentName, Y.encodeStateAsUpdate(document)); return; }
    const old = previous.get(documentName) ?? new Map<string, unknown>();
    const current = new Map(document.getMap('elements').entries());
    const events: (typeof boardEvents.$inferInsert)[] = [];
    for (const [elementId, value] of current) if (JSON.stringify(value) !== JSON.stringify(old.get(elementId))) events.push({ boardId: documentName, userId: context?.userId, op: old.has(elementId) ? 'update' : 'add', elementId, elementJson: value });
    for (const elementId of old.keys()) if (!current.has(elementId)) events.push({ boardId: documentName, userId: context?.userId, op: 'delete', elementId });
    previous.set(documentName, current);
    const state = Buffer.from(Y.encodeStateAsUpdate(document));
    // Committed changes are durable immediately; pointer previews use awareness only.
    // The database extension also takes debounced snapshots and flushes on shutdown.
    await queue(documentName, async () => {
      await db.transaction(async tx => {
        await tx.insert(yjsDocuments).values({ name: documentName, state }).onConflictDoUpdate({ target: yjsDocuments.name, set: { state, updatedAt: new Date() } });
        if (events.length) await tx.insert(boardEvents).values(events);
      });
    });
  },
  async afterUnloadDocument({ documentName }) { rooms.delete(documentName); previous.delete(documentName); await writes.get(documentName); writes.delete(documentName); },
});
/** Starts the collaboration server; the returned function stops it after pending saves finish. */
export async function startSync() {
  await server.listen();
  // Read-only clients may send nothing. Recheck them too after logout, guardian
  // removal or account deletion instead of relying on their next incoming edit.
  let checking = false;
  const accessCheck = setInterval(async () => {
    if (checking) return; checking = true;
    try {
      for (const document of server.hocuspocus.documents.values()) for (const connection of document.getConnections()) {
        try { connection.readOnly = (await access(connection.context, document.name)).readOnly || isRoom(document.name); }
        catch { connection.close({ code: 4403, reason: 'Access is no longer available' }); connection.webSocket.close(4403, 'Access is no longer available'); }
      }
    } finally { checking = false; }
  }, 30_000);
  accessCheck.unref();
  return async () => { clearInterval(accessCheck); await server.destroy(); await Promise.all(writes.values()); };
}
