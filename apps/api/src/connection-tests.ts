import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { z } from 'zod';
import { id, type User } from '@lessonboard/shared';
import { db } from './db.js';
import { connectionTestDocuments, connectionTests } from './schema.js';
import { fail } from './access.js';
import { settings } from './config.js';
import { signingKey } from './boards.js';

const media = new RoomServiceClient(settings.LIVEKIT_INTERNAL_URL, settings.LIVEKIT_API_KEY, settings.LIVEKIT_API_SECRET);
// Document names: `test:<test>` holds the tab list; `test:<test>/<tab>` holds one tab's content.
const documentName = /^test:([0-9a-f-]{36})(?:\/([0-9a-f-]{36}))?$/;
export function parseTestDocument(name: string) {
  const match = documentName.exec(name); if (!match) throw new Error('Invalid connection test document');
  return { testId: id.parse(match[1]), tabId: match[2] ? id.parse(match[2]) : null };
}
const live = (testId: string) => and(eq(connectionTests.id, testId), gt(connectionTests.expiresAt, new Date()));
export async function loadTestDocument(name: string) {
  const { testId, tabId } = parseTestDocument(name);
  if (!tabId) return (await db.select({ state: connectionTests.state }).from(connectionTests).where(live(testId)))[0]?.state ?? null;
  const [row] = await db.select({ state: connectionTestDocuments.state }).from(connectionTestDocuments).innerJoin(connectionTests, eq(connectionTests.id, connectionTestDocuments.testId)).where(and(live(testId), eq(connectionTestDocuments.tabId, tabId)));
  return row?.state ?? null;
}
/** Saves only while the test is live, so a late write cannot recreate expired test work. */
export async function saveTestDocument(name: string, state: Uint8Array) {
  const { testId, tabId } = parseTestDocument(name), data = Buffer.from(state);
  if (!tabId) { await db.update(connectionTests).set({ state: data }).where(live(testId)); return; }
  await db.execute(sql`insert into connection_test_documents (test_id, tab_id, state) select ${testId}, ${tabId}, ${data} where exists (select 1 from connection_tests where id = ${testId} and expires_at > now()) on conflict (test_id, tab_id) do update set state = excluded.state`);
}
export async function testAccess(user: User, testId: string, now = new Date()) {
  if (user.status !== 'active' || !['tutor', 'student'].includes(user.role)) fail(403, 'Connection tests are available to tutors and students');
  const [test] = await db.select().from(connectionTests).where(eq(connectionTests.id, id.parse(testId)));
  if (!test || test.userId !== user.id) return fail(404, 'Connection test not found');
  if (test.expiresAt <= now) fail(410, 'This connection test has expired. Start a new test from Home.');
  return test;
}
export async function expireConnectionTests(now = new Date(), client: { deleteRoom(name: string): Promise<void> } = media) {
  const expired = await db.select().from(connectionTests).where(lte(connectionTests.expiresAt, now));
  for (const test of expired) {
    // Retain only the expired row on provider failure so closure retries after a restart.
    await db.update(connectionTests).set({ state: null }).where(eq(connectionTests.id, test.id));
    await db.delete(connectionTestDocuments).where(eq(connectionTestDocuments.testId, test.id));
    try { await client.deleteRoom(`test-${test.id}`); await db.delete(connectionTests).where(eq(connectionTests.id, test.id)); }
    catch (error) { if ((error as { code?: string }).code === 'not_found') await db.delete(connectionTests).where(eq(connectionTests.id, test.id)); /* Other closure failures retry. Access already expired. */ }
  }
}
export async function connectionTestRoutes(app: FastifyInstance) {
  app.post('/api/connection-tests', async req => {
    if (!['tutor', 'student'].includes(req.user.role)) fail(403, 'Connection tests are available to tutors and students');
    return db.transaction(async tx => {
      await tx.execute(sql`select id from users where id=${req.user.id} for update`);
      const [existing] = await tx.select().from(connectionTests).where(and(eq(connectionTests.userId, req.user.id), gt(connectionTests.expiresAt, new Date())));
      if (existing) return { id: existing.id, expiresAt: existing.expiresAt };
      const [test] = await tx.insert(connectionTests).values({ userId: req.user.id, expiresAt: new Date(Date.now() + settings.CONNECTION_TEST_MIN * 60_000) }).returning();
      return { id: test!.id, expiresAt: test!.expiresAt };
    });
  });
  app.get('/api/connection-tests/:id', async req => {
    const test = await testAccess(req.user, (req.params as { id: string }).id);
    return { id: test.id, expiresAt: test.expiresAt };
  });
  app.post('/api/connection-tests/:id/token', async req => {
    const test = await testAccess(req.user, (req.params as { id: string }).id);
    const { tab } = z.object({ tab: id.optional() }).parse(req.body ?? {});
    const token = await new SignJWT({ boardId: tab ? `test:${test.id}/${tab}` : `test:${test.id}`, sessionId: req.sessionId }).setProtectedHeader({ alg: 'HS256' }).setSubject(req.user.id).setIssuer(settings.APP_URL).setAudience('sync').setIssuedAt().setExpirationTime(Math.floor(test.expiresAt.getTime() / 1000)).sign(signingKey);
    return { token };
  });
  app.post('/api/connection-tests/:id/join', async req => {
    const test = await testAccess(req.user, (req.params as { id: string }).id);
    // An echo receiver is a hidden, subscribe-only participant used to show a device its own media as relayed by the media server.
    const { echo } = z.object({ echo: z.boolean().default(false) }).parse(req.body ?? {});
    const token = new AccessToken(settings.LIVEKIT_API_KEY, settings.LIVEKIT_API_SECRET, { identity: `${req.user.id}:${echo ? 'echo:' : ''}${randomUUID()}`, name: req.user.name, ttl: Math.max(1, Math.floor((test.expiresAt.getTime() - Date.now()) / 1000)) });
    token.addGrant({ roomJoin: true, room: `test-${test.id}`, canPublish: !echo, canSubscribe: true, canPublishData: false, hidden: echo });
    return { token: await token.toJwt(), url: '/livekit' };
  });
}
