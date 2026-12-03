import { and, eq, inArray } from 'drizzle-orm';
import { addMonths, declineGrace, HOUR } from '@lessonboard/shared/policy';
import { db, type Db } from './db.js';
import { bookings, checkouts, invoices, lessons, pairs, reschedules, series, users } from './schema.js';
import { settings } from './config.js';
import { bookingNotice } from './notifications.js';
import { queueEmail } from './email.js';
import { lockTutor } from './timetable.js';
import { materialiseSeries } from './booking-service.js';
import { paymentGateway, type PaymentGateway } from './stripe.js';

export async function completeLesson(database: Db, booking: typeof bookings.$inferSelect, now: Date) {
  if (booking.status !== 'confirmed') return;
  await database.update(bookings).set({ status: 'completed' }).where(eq(bookings.id, booking.id));
  await database.update(lessons).set({ endedAt: now }).where(eq(lessons.bookingId, booking.id));
  const [pair] = await database.select().from(pairs).where(eq(pairs.id, booking.pairId));
  if (pair) {
    const [student] = await database.select().from(users).where(eq(users.id, pair.studentId)).for('update');
    if (student) { const lastLessonAt = new Date(Math.max(now.getTime(), student.lastLessonAt?.getTime() ?? 0)); await database.update(users).set({ lastLessonAt, deletionDueAt: addMonths(new Date(Math.max(lastLessonAt.getTime(), student.lastLoginAt?.getTime() ?? 0)), settings.DATA_RETENTION_MONTHS), deletionWarnedAt: null }).where(eq(users.id, student.id)); }
  }
}
export async function maintainBookings(now = new Date()) {
  const active = await db.select().from(bookings).where(inArray(bookings.status, ['requested', 'awaiting_payment', 'confirmed']));
  for (const initial of active) await db.transaction(async tx => {
    await lockTutor(tx, initial.tutorId);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, initial.id)).for('update'); if (!booking) return;
    const hours = (booking.startAt.getTime() - now.getTime()) / HOUR;
    if ((booking.status === 'awaiting_payment' && hours <= booking.policySnapshot.unpaidExpiryHours) || (booking.status === 'requested' && hours <= 0)) {
      await tx.update(bookings).set({ status: 'expired' }).where(eq(bookings.id, booking.id));
      await bookingNotice(tx, booking, 'Lesson offer expired', 'The lesson was not confirmed before its deadline. You can request another available time.', `expired:${booking.id}`);
    }
    if (booking.status === 'confirmed') {
      const requests = await tx.select().from(reschedules).where(and(eq(reschedules.bookingId, booking.id), eq(reschedules.status, 'pending'))).for('update');
      for (const request of requests) if (hours <= booking.policySnapshot.rescheduleCutoffHours) {
        const graceUntil = declineGrace(booking.policySnapshot, request.hoursBeforeStart, now);
        await tx.update(reschedules).set({ status: 'expired', decidedAt: now }).where(eq(reschedules.id, request.id));
        await tx.update(bookings).set({ graceUntil }).where(eq(bookings.id, booking.id));
        await bookingNotice(tx, booking, 'Reschedule request expired', `The original lesson time stands.${graceUntil ? ` You may cancel for a full refund within ${booking.policySnapshot.declineGraceHours} hours of this notice.` : ''}`, `reschedule-expired:${request.id}`);
      }
      const autoEndAt = new Date(booking.endAt.getTime() + settings.LESSON_AUTO_END_MIN * 60_000);
      if (autoEndAt <= now) await completeLesson(tx, booking, autoEndAt);
      else if (hours > 0 && hours <= settings.REMINDER_HOURS) {
        const [pair] = await tx.select().from(pairs).where(eq(pairs.id, booking.pairId));
        if (pair) for (const userId of new Set([pair.tutorId, pair.studentId, ...(booking.paidBy ? [booking.paidBy] : [])])) {
          const people = await tx.select({ id: users.id, name: users.name, timezone: users.timezone }).from(users).where(inArray(users.id, [userId, pair.tutorId, pair.studentId]));
          const timezone = people.find(p => p.id === userId)?.timezone || settings.DEFAULT_TIMEZONE, other = people.find(p => p.id === (userId === pair.tutorId ? pair.studentId : pair.tutorId))?.name ?? '';
          const when = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(booking.startAt);
          await queueEmail(userId, 'lesson_reminder', { title: 'Upcoming lesson', body: `Your ${booking.durationMin}-minute lesson${other ? ` with ${other}` : ''} is on ${when}.`, actionLabel: 'View lesson', actionUrl: `${settings.APP_URL}/bookings/${booking.id}`, note: `You can join from ${settings.LESSON_JOIN_EARLY_MIN} minutes before the start.` }, { category: 'reminder', dedupeKey: `reminder:${booking.id}:${booking.startAt.toISOString()}:${userId}` }, tx); }
      }
    }
  });
}
export async function extendRecurring(now = new Date()) { for (const rule of await db.select({ id: series.id }).from(series).where(eq(series.active, true))) await materialiseSeries(rule.id, now); }
export async function expireCheckouts(gateway: PaymentGateway = paymentGateway) {
  const rows = await db.select({ checkout: checkouts, status: bookings.status, invoiceStatus: invoices.status }).from(checkouts).leftJoin(bookings, eq(bookings.id, checkouts.bookingId)).leftJoin(invoices, eq(invoices.id, checkouts.invoiceId)).where(inArray(checkouts.status, ['pending', 'open']));
  for (const { checkout, status, invoiceStatus } of rows) {
    if (checkout.stripeId) {
      // A checkout stays open only while its booking or invoice can still be paid; saving a card has neither and expires at Stripe.
      if (checkout.request.mode !== 'setup' && (checkout.invoiceId ? invoiceStatus !== 'open' : status !== 'awaiting_payment')) await gateway.expireCheckout(checkout.stripeId);
      const session = await gateway.checkout(checkout.stripeId);
      if (session.status === 'expired') await db.update(checkouts).set({ status: 'expired' }).where(eq(checkouts.id, checkout.id));
    }
  }
}
