import type { FastifyInstance } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { id } from '@lessonboard/shared';
import { db } from './db.js';
import { guardians, users } from './schema.js';
import { fail, pairAccess } from './access.js';
export async function confirmationPermissionRoutes(app: FastifyInstance) {
  app.get('/api/pairs/:id/confirmation-permission', async req => {
    const { pair } = await pairAccess(req.user, id.parse((req.params as { id: string }).id));
    const links = await db.select({ parentId: guardians.parentId, allowed: guardians.allowBookingConfirmation }).from(guardians).innerJoin(users, eq(users.id, guardians.parentId)).where(and(eq(guardians.studentId, pair.studentId), isNull(guardians.revokedAt), eq(users.status, 'active')));
    return { allowed: links.some(link => link.allowed), ownAllowed: links.find(link => link.parentId === req.user.id)?.allowed ?? false };
  });
  app.put('/api/pairs/:id/confirmation-permission', async req => {
    if (req.user.role !== 'parent') fail(403, 'Only a linked parent can change confirmation permission');
    const { pair } = await pairAccess(req.user, id.parse((req.params as { id: string }).id));
    const { allowed } = z.object({ allowed: z.boolean() }).parse(req.body);
    const changed = await db.update(guardians).set({ allowBookingConfirmation: allowed }).where(and(eq(guardians.parentId, req.user.id), eq(guardians.studentId, pair.studentId), isNull(guardians.revokedAt))).returning({ id: guardians.id });
    if (!changed.length) fail(403, 'Parent access is no longer linked');
    return { ok: true };
  });
}
