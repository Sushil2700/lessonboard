import type { FastifyInstance } from 'fastify';
import { verify } from '@node-rs/argon2';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { dataRequestSchema, id, type User } from '@lessonboard/shared';
import { isMinor } from '@lessonboard/shared/policy';
import { db, type Db } from './db.js';
import { dataRequests, guardians, users } from './schema.js';
import { settings } from './config.js';
import { fail } from './access.js';
import { storage } from './storage.js';
import { queueEmail } from './email.js';
const key = new TextEncoder().encode(settings.SESSION_SECRET);
export async function dataAccess(actor: User, userId: string, database: Db = db) {
  const [subject] = await database.select().from(users).where(eq(users.id, userId)); if (!subject) return fail(404, 'Account not found');
  if (actor.id === subject.id) { if (isMinor(actor, settings.ADULT_AGE, new Date(), settings.DEFAULT_TIMEZONE)) fail(403, 'Ask your parent to request your data'); return subject; }
  if (actor.role !== 'parent' || !isMinor(subject, settings.ADULT_AGE, new Date(), settings.DEFAULT_TIMEZONE)) fail(403, 'An adult must request their own data');
  const [link] = await database.select().from(guardians).where(and(eq(guardians.studentId, userId), eq(guardians.parentId, actor.id), isNull(guardians.revokedAt)));
  if (!link) fail(403, 'Parent access is no longer linked'); return subject;
}
export async function dataRoutes(app: FastifyInstance) {
  app.get('/api/data-requests', async req => (await db.select().from(dataRequests).where(eq(dataRequests.requestedBy, req.user.id)).orderBy(desc(dataRequests.createdAt))).map(({ storageKey: _key, ...row }) => row));
  app.post('/api/data-requests', async req => {
    const input = dataRequestSchema.parse(req.body); const subject = await dataAccess(req.user, input.userId);
    if (input.kind === 'delete') {
      if (subject.role === 'tutor' || subject.role === 'admin') fail(403, 'Staff accounts must be removed through server administration');
      const [actor] = await db.select().from(users).where(eq(users.id, req.user.id));
      if (!input.password || !actor || !await verify(actor.passwordHash, input.password)) fail(403, 'Enter your current password to confirm deletion');
      if (subject.role === 'parent') {
        const links = await db.select().from(guardians).where(and(eq(guardians.parentId, subject.id), isNull(guardians.revokedAt)));
        for (const link of links) {
          const [child] = await db.select().from(users).where(eq(users.id, link.studentId)); if (!child || !isMinor(child, settings.ADULT_AGE, new Date(), settings.DEFAULT_TIMEZONE)) continue;
          const parents = await db.select().from(guardians).where(and(eq(guardians.studentId, child.id), isNull(guardians.revokedAt)));
          if (parents.length < 2) fail(409, 'Link another parent for each under-age child, or delete the child account first');
        }
      }
    }
    return db.transaction(async tx => {
      await tx.select().from(users).where(eq(users.id, subject.id)).for('update');
      const [existing] = await tx.select().from(dataRequests).where(and(eq(dataRequests.userId, subject.id), eq(dataRequests.requestedBy, req.user.id), eq(dataRequests.kind, input.kind), inArray(dataRequests.status, ['pending', 'processing']))); if (existing) return { id: existing.id, status: existing.status };
      const [request] = await tx.insert(dataRequests).values({ userId: subject.id, requestedBy: req.user.id, kind: input.kind }).returning();
      await queueEmail(req.user.id, 'data_request', input.kind === 'delete'
        ? { title: 'We’ve received your deletion request', body: 'Active bookings will be cancelled under their saved cancellation policies, and your learning data will then be removed. We’ll email you when this is done.', note: 'Minimal payment and consent records are kept for the legal retention period.' }
        : { title: 'We’ve received your data request', body: 'We’re preparing a copy of your data and will email you when it’s ready to download.' }, {}, tx);
      return { id: request!.id, status: request!.status };
    });
  });
  app.get('/api/data-requests/:id/url', async req => {
    const requestId = id.parse((req.params as { id: string }).id), [request] = await db.select().from(dataRequests).where(eq(dataRequests.id, requestId));
    if (!request || request.requestedBy !== req.user.id || !request.userId) return fail(404, 'Data download not found');
    await dataAccess(req.user, request.userId);
    if (request.status !== 'ready' || !request.expiresAt || request.expiresAt < new Date()) fail(410, 'This data download is not available');
    const token = await new SignJWT({ requestId }).setProtectedHeader({ alg: 'HS256' }).setSubject(req.user.id).setAudience('data-export').setIssuer(settings.APP_URL).setExpirationTime(`${settings.DOWNLOAD_TTL_SECONDS}s`).sign(key);
    return { url: `/api/data-requests/${requestId}/download?token=${token}` };
  });
  app.get('/api/data-requests/:id/download', async (req, reply) => {
    const requestId = id.parse((req.params as { id: string }).id), { token } = z.object({ token: z.string() }).parse(req.query);
    let payload; try { payload = (await jwtVerify(token, key, { audience: 'data-export', issuer: settings.APP_URL, algorithms: ['HS256'] })).payload; } catch { return fail(403, 'This download link has expired'); }
    if (payload.sub !== req.user.id || payload.requestId !== requestId) fail(403, 'Invalid download link');
    const [request] = await db.select().from(dataRequests).where(and(eq(dataRequests.id, requestId), eq(dataRequests.requestedBy, req.user.id)));
    if (!request?.userId || !request.storageKey || request.status !== 'ready' || !request.expiresAt || request.expiresAt < new Date()) return fail(410, 'This data download is not available');
    await dataAccess(req.user, request.userId);
    return reply.type('application/zip').header('Content-Disposition', 'attachment; filename="my-data.zip"').send(await storage.get(request.storageKey));
  });
}
