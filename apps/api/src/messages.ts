import type { FastifyInstance } from 'fastify';
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { id, messageInputSchema } from '@lessonboard/shared';
import { db } from './db.js';
import { emailOutbox, files, guardians, messages, pushOutbox, threads, users } from './schema.js';
import { accessiblePairs, fail, threadAccess } from './access.js';
import { settings } from './config.js';
import { queueEmail } from './email.js';

export async function messageRoutes(app: FastifyInstance) {
  app.get('/api/threads', async req => {
    const pairs = await accessiblePairs(req.user);
    const rows = await db.select().from(threads).where(and(inArray(threads.pairId, pairs.map(p => p.id)), or(eq(threads.kind, 'student_tutor'), eq(threads.parentId, req.user.id), req.user.role === 'tutor' ? sql`true` : sql`false`)));
    const people = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, [...pairs.flatMap(p => [p.tutorId, p.studentId]), ...rows.flatMap(t => t.parentId ? [t.parentId] : [])]));
    const unread = await db.select({ threadId: messages.threadId, count: sql<number>`count(*)::int` }).from(messages).where(and(inArray(messages.threadId, rows.map(t => t.id)), isNull(messages.readAt), ne(messages.senderId, req.user.id))).groupBy(messages.threadId);
    return rows.map(thread => { const pair = pairs.find(p => p.id === thread.pairId)!, other = req.user.id === pair.tutorId ? thread.parentId ?? pair.studentId : pair.tutorId;
      const readOnly = req.user.role === 'parent' && thread.kind === 'student_tutor';
      return { ...thread, name: people.find(p => p.id === other)?.name ?? 'Conversation', studentName: people.find(p => p.id === pair.studentId)?.name, readOnly, unread: readOnly ? 0 : unread.find(u => u.threadId === thread.id)?.count ?? 0 };
    });
  });
  app.get('/api/threads/:id/messages', async req => {
    const threadId = id.parse((req.params as { id: string }).id); await threadAccess(req.user, threadId);
    const { before } = z.object({ before: id.optional() }).parse(req.query);
    const [cursor] = before ? await db.select().from(messages).where(and(eq(messages.id, before), eq(messages.threadId, threadId))) : [];
    if (before && !cursor) fail(400, 'Invalid message cursor');
    const rows = await db.select().from(messages).where(and(eq(messages.threadId, threadId), cursor ? sql`(${messages.createdAt}, ${messages.id}) < (select created_at, id from messages where id = ${cursor.id}::uuid)` : undefined)).orderBy(desc(messages.createdAt), desc(messages.id)).limit(51);
    const fileRows = await db.select().from(files).where(inArray(files.id, rows.flatMap(m => m.fileId ? [m.fileId] : [])));
    return { hasMore: rows.length > 50, messages: rows.slice(0, 50).reverse().map(message => { const file = fileRows.find(f => f.id === message.fileId); return { ...message, file: file ? { id: file.id, pairId: file.pairId, name: file.name, mime: file.mime, sizeBytes: file.sizeBytes, pageCount: file.pageCount } : null }; }) };
  });
  app.post('/api/threads/:id/messages', async req => {
    const threadId = id.parse((req.params as { id: string }).id), input = messageInputSchema.parse(req.body);
    return db.transaction(async tx => {
      const { thread, pair } = await threadAccess(req.user, threadId, true, tx);
      await tx.select().from(threads).where(eq(threads.id, threadId)).for('update');
      if (input.fileId) { const [file] = await tx.select().from(files).where(and(eq(files.id, input.fileId), eq(files.threadId, threadId), eq(files.uploaderId, req.user.id))); if (!file) fail(403, 'Attachment is not available in this conversation'); }
      const [message] = await tx.insert(messages).values({ threadId, senderId: req.user.id, body: input.body, fileId: input.fileId }).returning();
      const recipient = req.user.id === pair.tutorId ? thread.parentId ?? pair.studentId : pair.tutorId;
      const parents = thread.kind === 'student_tutor' ? await tx.select({ id: guardians.parentId }).from(guardians).where(and(eq(guardians.studentId, pair.studentId), isNull(guardians.revokedAt))) : [];
      await tx.execute(sql`select pg_notify('app_events', ${JSON.stringify({ kind: 'message', threadId, users: [...new Set([recipient, req.user.id, ...parents.map(p => p.id)])] })})`);
      await tx.insert(pushOutbox).values({ userId: recipient, title: 'New tutoring message', url: `/messages/${threadId}` });
      const [pending] = await tx.select().from(emailOutbox).where(and(eq(emailOutbox.userId, recipient), eq(emailOutbox.category, 'digest'), eq(emailOutbox.status, 'pending'), sql`${emailOutbox.data}->>'threadId' = ${threadId}`));
      if (!pending) {
        const [last] = await tx.select().from(emailOutbox).where(and(eq(emailOutbox.userId, recipient), eq(emailOutbox.category, 'digest'), sql`${emailOutbox.data}->>'threadId' = ${threadId}`)).orderBy(desc(emailOutbox.sentAt)).limit(1);
        const delay = settings.MESSAGE_DIGEST_MIN * 60_000;
        await queueEmail(recipient, 'unread_digest', { title: 'You have unread messages', body: 'You have new messages waiting. Open your conversation to read and reply.', threadId, actionLabel: 'View messages', actionUrl: `${settings.APP_URL}/messages/${threadId}` }, { category: 'digest', nextAttemptAt: new Date(Math.max(Date.now() + delay, (last?.sentAt?.getTime() ?? 0) + delay)) }, tx);
      }
      return message;
    });
  });
  app.post('/api/threads/:id/read', async req => {
    const threadId = id.parse((req.params as { id: string }).id), { lastId } = z.object({ lastId: id }).parse(req.body);
    const { readOnly, pair, thread } = await threadAccess(req.user, threadId); if (readOnly) return { ok: true };
    const [last] = await db.select().from(messages).where(and(eq(messages.id, lastId), eq(messages.threadId, threadId))); if (!last) return fail(404, 'Message not found');
    await db.transaction(async tx => {
      await tx.update(messages).set({ readAt: new Date() }).where(and(eq(messages.threadId, threadId), ne(messages.senderId, req.user.id), isNull(messages.readAt), sql`(${messages.createdAt}, ${messages.id}) <= (select created_at, id from messages where id = ${last.id}::uuid)`));
      await tx.execute(sql`select pg_notify('app_events', ${JSON.stringify({ kind: 'read', threadId, users: [pair.tutorId, thread.parentId ?? pair.studentId] })})`);
    }); return { ok: true };
  });
}
