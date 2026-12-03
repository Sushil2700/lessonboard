import type { FastifyInstance } from 'fastify';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { z } from 'zod';
import * as Y from 'yjs';
import { id } from '@lessonboard/shared';
import { db } from './db.js';
import { autoPayers, boards, guardians, pairs, users, yjsDocuments } from './schema.js';
import { fail, pairAccess } from './access.js';
import { settings } from './config.js';
import { boardSessionExpiry, startBoardSession } from './board-session.js';

export const signingKey = new TextEncoder().encode(settings.SESSION_SECRET);
export async function boardRoutes(app: FastifyInstance) {
  app.post('/api/pairs/:pairId/board-session', async req => {
    const pairId = id.parse((req.params as { pairId: string }).pairId); await pairAccess(req.user, pairId);
    return startBoardSession(req.user.id, req.sessionId, pairId);
  });
  app.post('/api/pairs/:pairId/room-token', async req => {
    const pairId = id.parse((req.params as { pairId: string }).pairId); await pairAccess(req.user, pairId);
    const token = await new SignJWT({ boardId: `room:${pairId}`, sessionId: req.sessionId, boardSessionExpiresAt: await boardSessionExpiry(req.body, req.user.id, req.sessionId, pairId) }).setProtectedHeader({ alg: 'HS256' }).setSubject(req.user.id).setIssuer(settings.APP_URL).setAudience('sync').setIssuedAt().setExpirationTime(`${settings.TOKEN_TTL_SECONDS}s`).sign(signingKey);
    return { token };
  });
  app.post('/api/pairs/:pairId/calculator-token', async req => {
    const pairId = id.parse((req.params as { pairId: string }).pairId);
    const { readOnly } = await pairAccess(req.user, pairId);
    const token = await new SignJWT({ boardId: `calculator:${pairId}`, sessionId: req.sessionId, readOnly, boardSessionExpiresAt: await boardSessionExpiry(req.body, req.user.id, req.sessionId, pairId) }).setProtectedHeader({ alg: 'HS256' }).setSubject(req.user.id).setIssuer(settings.APP_URL).setAudience('sync').setIssuedAt().setExpirationTime(`${settings.TOKEN_TTL_SECONDS}s`).sign(signingKey);
    return { token, readOnly };
  });
  app.get('/api/boards/:id/snapshot', async req => {
    const boardId = id.parse((req.params as { id: string }).id);
    const [board] = await db.select().from(boards).where(eq(boards.id, boardId)); if (!board) return fail(404, 'Board not found');
    await pairAccess(req.user, board.pairId);
    const [stored] = await db.select().from(yjsDocuments).where(eq(yjsDocuments.name, boardId));
    const doc = new Y.Doc(); if (stored) Y.applyUpdate(doc, stored.state);
    const result = { board, elements: [...doc.getMap('elements').values()], code: doc.getText('code').toString(), meta: doc.getMap('meta').toJSON() }; doc.destroy(); return result;
  });
  app.get('/api/pairs', async req => {
    const linked = await db.select({ id: guardians.studentId }).from(guardians).where(and(eq(guardians.parentId, req.user.id), isNull(guardians.revokedAt)));
    const list = await db.select().from(pairs).where(or(eq(pairs.tutorId, req.user.id), eq(pairs.studentId, req.user.id), inArray(pairs.studentId, linked.map(l => l.id))));
    if (!list.length) return [];
    const people = await db.select({ id: users.id, name: users.name, email: users.email, dateOfBirth: users.dateOfBirth, status: users.status }).from(users).where(inArray(users.id, [...list.map(p => p.studentId), ...list.map(p => p.tutorId)]));
    const payers = await db.select({ pairId: autoPayers.pairId, name: users.name }).from(autoPayers).innerJoin(users, eq(users.id, autoPayers.payerId)).where(inArray(autoPayers.pairId, list.map(p => p.id)));
    return list.map(pair => {
      const student = people.find(u => u.id === pair.studentId)!, tutor = people.find(u => u.id === pair.tutorId)!;
      return { ...pair, studentName: student.name, studentEmail: student.email, dateOfBirth: student.dateOfBirth, status: student.status, tutorName: tutor.name, parentNames: [], autoPayer: payers.find(p => p.pairId === pair.id)?.name ?? null };
    });
  });
  app.get('/api/pairs/:pairId/boards', async req => {
    const { pairId } = z.object({ pairId: id }).parse(req.params); await pairAccess(req.user, pairId);
    return db.select().from(boards).where(eq(boards.pairId, pairId)).orderBy(asc(boards.sortOrder));
  });
  app.post('/api/pairs/:pairId/boards', async req => {
    const { pairId } = z.object({ pairId: id }).parse(req.params); await pairAccess(req.user, pairId, 'write');
    const body = z.object({ title: z.string().trim().min(1).max(100), kind: z.enum(['whiteboard', 'code']).default('whiteboard') }).parse(req.body);
    return db.transaction(async tx => {
      await tx.execute(sql`select id from pairs where id=${pairId} for update`);
      const totals = await tx.select({ max: sql<number>`coalesce(max(${boards.sortOrder}), -1)` }).from(boards).where(eq(boards.pairId, pairId));
      const [board] = await tx.insert(boards).values({ ...body, pairId, sortOrder: Number(totals[0]!.max) + 1 }).returning(); return board;
    });
  });
  app.post('/api/pairs/:pairId/boards/reorder', async req => {
    const pairId = id.parse((req.params as { pairId: string }).pairId); await pairAccess(req.user, pairId, 'write');
    const data = z.object({ boardId: id, beforeId: id.nullable() }).parse(req.body);
    return db.transaction(async tx => {
      await tx.execute(sql`select id from pairs where id=${pairId} for update`);
      const list = await tx.select().from(boards).where(and(eq(boards.pairId, pairId), isNull(boards.archivedAt))).orderBy(asc(boards.sortOrder), asc(boards.id));
      if (!list.some(board => board.id === data.boardId) || (data.beforeId && !list.some(board => board.id === data.beforeId))) fail(404, 'Active board not found in this workspace');
      if (data.boardId !== data.beforeId) {
        const reordered = list.filter(board => board.id !== data.boardId), moved = list.find(board => board.id === data.boardId)!;
        reordered.splice(data.beforeId ? reordered.findIndex(board => board.id === data.beforeId) : reordered.length, 0, moved);
        for (const [sortOrder, board] of reordered.entries()) await tx.update(boards).set({ sortOrder }).where(eq(boards.id, board.id));
      }
      return { ok: true };
    });
  });
  app.patch('/api/boards/:id', async req => {
    const boardId = id.parse((req.params as { id: string }).id);
    const [board] = await db.select().from(boards).where(eq(boards.id, boardId)); if (!board) return fail(404, 'Board not found');
    await pairAccess(req.user, board.pairId, 'write');
    const data = z.object({ title: z.string().trim().min(1).max(100).optional(), archived: z.boolean().optional(), sortOrder: z.number().int().min(0).optional() }).parse(req.body);
    return db.transaction(async tx => {
      await tx.execute(sql`select id from pairs where id=${board.pairId} for update`);
      let sortOrder = data.sortOrder;
      if (data.archived === false && board.archivedAt) {
        const [last] = await tx.select({ max: sql<number>`coalesce(max(${boards.sortOrder}), -1)` }).from(boards).where(and(eq(boards.pairId, board.pairId), isNull(boards.archivedAt)));
        sortOrder = Number(last!.max) + 1;
      }
      const [updated] = await tx.update(boards).set({ title: data.title, sortOrder, archivedAt: data.archived === undefined ? undefined : data.archived ? new Date() : null }).where(eq(boards.id, boardId)).returning(); return updated;
    });
  });
  app.post('/api/boards/:id/token', async req => {
    const boardId = id.parse((req.params as { id: string }).id);
    const [board] = await db.select().from(boards).where(eq(boards.id, boardId)); if (!board) return fail(404, 'Board not found');
    const { readOnly } = await pairAccess(req.user, board.pairId);
    const jwt = await new SignJWT({ boardId, sessionId: req.sessionId, readOnly, boardSessionExpiresAt: await boardSessionExpiry(req.body, req.user.id, req.sessionId, board.pairId) }).setProtectedHeader({ alg: 'HS256' }).setSubject(req.user.id).setIssuer(settings.APP_URL).setAudience('sync').setIssuedAt().setExpirationTime(`${settings.TOKEN_TTL_SECONDS}s`).sign(signingKey);
    return { token: jwt, readOnly };
  });
}
