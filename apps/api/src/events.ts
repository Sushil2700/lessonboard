import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { and, eq, gt } from 'drizzle-orm';
import { db, pool } from './db.js';
import { sessions, users } from './schema.js';
import { needsConsent } from './legal.js';

export async function eventRoutes(app: FastifyInstance) {
  const clients = new Set<{ userId: string; send: (data: string) => void; close: () => void }>();
  let listener: PoolClient | undefined, reconnect: ReturnType<typeof setTimeout> | undefined, closed = false;
  const listen = async () => {
    if (closed) return;
    try {
      const connection = await pool.connect(); listener = connection;
      connection.on('notification', notice => { if (!notice.payload) return; const { users, ...event } = JSON.parse(notice.payload) as { users: string[]; kind: string; threadId?: string; pairId?: string }; for (const client of clients) if (users.includes(client.userId)) client.send(JSON.stringify(event)); });
      connection.on('error', () => { connection.release(true); listener = undefined; if (!closed) reconnect = setTimeout(() => void listen(), 1000); });
      await connection.query('LISTEN app_events');
    } catch { if (!closed) reconnect = setTimeout(() => void listen(), 1000); }
  };
  app.addHook('onReady', listen);
  app.addHook('preClose', async () => { for (const client of clients) client.close(); });
  app.addHook('onClose', async () => { closed = true; clearTimeout(reconnect); for (const client of clients) client.close(); if (listener) { await listener.query('UNLISTEN app_events'); listener.release(); } });
  app.get('/api/events', async (req, reply) => {
    reply.hijack(); reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (data: string) => { if (!reply.raw.destroyed && !reply.raw.write(`data: ${data}\n\n`)) close(); };
    const close = () => { clearInterval(heartbeat); clients.delete(client); reply.raw.end(); };
    const client = { userId: req.user.id, send, close };
    const heartbeat = setInterval(() => { void (async () => {
      const [session] = await db.select({ status: users.status }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(and(eq(sessions.id, req.sessionId), gt(sessions.expiresAt, new Date())));
      if (session?.status !== 'active' || (req.user.role !== 'admin' && await needsConsent(req.user.id))) close(); else if (!reply.raw.destroyed) reply.raw.write(': heartbeat\n\n');
    })().catch(close); }, 25_000);
    clients.add(client); reply.raw.on('close', close); send(JSON.stringify({ kind: 'connected' }));
  });
}
