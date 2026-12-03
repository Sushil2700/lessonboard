import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { id } from '@lessonboard/shared';
import { db } from './db.js';
import { lessonReports } from './schema.js';
import { bookingAccess } from './booking-service.js';
import { fail } from './access.js';

const reportSchema = z.object({ summary: z.string().trim().min(1).max(6000), homework: z.string().trim().max(6000).default(''), nextSteps: z.string().trim().max(6000).default('') });
export async function lessonReportRoutes(app: FastifyInstance) {
  app.get('/api/bookings/:id/report', async req => {
    const bookingId = id.parse((req.params as { id: string }).id);
    await bookingAccess(req.user, bookingId);
    return (await db.select().from(lessonReports).where(eq(lessonReports.bookingId, bookingId)))[0] ?? null;
  });
  app.put('/api/bookings/:id/report', async req => {
    const bookingId = id.parse((req.params as { id: string }).id), data = reportSchema.parse(req.body);
    return db.transaction(async tx => {
      const { booking, pair } = await bookingAccess(req.user, bookingId, tx);
      if (req.user.role !== 'tutor' || req.user.id !== pair.tutorId) fail(403, 'Only this lesson’s tutor can write its report');
      if (booking.status !== 'completed' && !(booking.status === 'confirmed' && booking.endAt <= new Date())) fail(409, 'Reports are available after the lesson ends');
      const [report] = await tx.insert(lessonReports).values({ bookingId, ...data }).onConflictDoUpdate({ target: lessonReports.bookingId, set: { ...data, updatedAt: new Date() } }).returning();
      return report;
    });
  });
}
