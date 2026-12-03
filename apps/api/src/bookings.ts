import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { availabilitySchema, bookingAcceptSchema, bookingEditSchema, bookingInputSchema, cancelSchema, id, reasonSchema, rescheduleDecisionSchema, rescheduleInputSchema } from '@lessonboard/shared';
import { policyForOffer, snapshot } from '@lessonboard/shared/policy';
import { db } from './db.js';
import { availability, bookings, payments, refunds, reschedules, series, users } from './schema.js';
import { accessiblePairs, fail, pairAccess, tutor } from './access.js';
import { bookingAccess, bookingDto, cancelBooking, decideReschedule, editBooking, materialiseSeries, payPrompt, queueRefund, requestReschedule } from './booking-service.js';
import { bookingAutoPay, ownCard } from './auto-pay.js';
import { availableDates, availableSlots, lockTutor, requireSlot } from './timetable.js';
import { settings } from './config.js';
import { bookingNotice } from './notifications.js';
import { isSimulatedPayment } from './stripe.js';

export async function bookingRoutes(app: FastifyInstance) {
  app.get('/api/bookings', async req => {
    const pairIds = (await accessiblePairs(req.user)).map(p => p.id);
    return (await db.select().from(bookings).where(inArray(bookings.pairId, pairIds)).orderBy(asc(bookings.startAt))).map(bookingDto);
  });
  app.get('/api/bookings/:id', async req => {
    const { booking } = await bookingAccess(req.user, id.parse((req.params as { id: string }).id));
    const paymentRows = await db.select().from(payments).where(eq(payments.bookingId, booking.id));
    const refundsRows = await db.select().from(refunds).where(inArray(refunds.paymentId, paymentRows.map(p => p.id)));
    const requests = await db.select().from(reschedules).where(eq(reschedules.bookingId, booking.id));
    return { booking: bookingDto(booking), autoPay: await bookingAutoPay(booking), savedCard: await ownCard(req.user, booking), payments: paymentRows.map(({ id, amountMinor, vatMinor, currency, paidAt, receiptUrl, stripePaymentIntent }) => ({ id, amountMinor, vatMinor, currency, paidAt, receiptUrl, simulated: isSimulatedPayment(stripePaymentIntent) })), refunds: refundsRows.map(({ id, amountMinor, reason, status, createdAt }) => ({ id, amountMinor, reason, status, createdAt })), reschedules: requests };
  });
  app.get('/api/pairs/:id/payments', async req => {
    const pairId = id.parse((req.params as { id: string }).id); await pairAccess(req.user, pairId);
    const rows = await db.select({ id: payments.id, bookingId: bookings.id, startAt: bookings.startAt, bookingStatus: bookings.status, amountMinor: payments.amountMinor, vatMinor: payments.vatMinor, currency: payments.currency, paidAt: payments.paidAt, receiptUrl: payments.receiptUrl, stripePaymentIntent: payments.stripePaymentIntent }).from(payments).innerJoin(bookings, eq(payments.bookingId, bookings.id)).where(eq(bookings.pairId, pairId)).orderBy(desc(payments.paidAt));
    const refundsRows = await db.select().from(refunds).where(inArray(refunds.paymentId, rows.map(p => p.id)));
    return rows.map(({ stripePaymentIntent, ...payment }) => ({ ...payment, simulated: isSimulatedPayment(stripePaymentIntent), refunds: refundsRows.filter(r => r.paymentId === payment.id).map(({ id, amountMinor, reason, status, createdAt }) => ({ id, amountMinor, reason, status, createdAt })) }));
  });
  app.get('/api/pairs/:id/slots', async req => {
    const pairId = id.parse((req.params as { id: string }).id), { pair } = await pairAccess(req.user, pairId);
    const input = z.object({ date: z.iso.date(), duration: z.coerce.number().int().positive(), bookingId: id.optional() }).parse(req.query);
    const moving = input.bookingId ? (await bookingAccess(req.user, input.bookingId)).booking : undefined;
    if (moving && moving.pairId !== pairId) fail(403, 'Booking does not belong to this workspace');
    return availableSlots(pair.tutorId, input.date, input.duration, new Date(), input.bookingId, !!moving?.seriesId);
  });
  app.get('/api/pairs/:id/calendar', async req => {
    const pairId = id.parse((req.params as { id: string }).id), { pair } = await pairAccess(req.user, pairId);
    const input = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), duration: z.coerce.number().int().positive(), bookingId: id.optional() }).parse(req.query);
    const moving = input.bookingId ? (await bookingAccess(req.user, input.bookingId)).booking : undefined;
    if (moving && moving.pairId !== pairId) fail(403, 'Booking does not belong to this workspace');
    return availableDates(pair.tutorId, input.month, input.duration, new Date(), input.bookingId, !!moving?.seriesId);
  });
  app.get('/api/availability', async req => { tutor(req.user); return db.select().from(availability).where(eq(availability.tutorId, req.user.id)).orderBy(availability.weekday, availability.startTime); });
  app.put('/api/availability', async req => {
    tutor(req.user); const input = availabilitySchema.array().max(100).parse(req.body);
    for (const rule of input) { try { new Intl.DateTimeFormat('en', { timeZone: rule.timezone }); } catch { fail(400, 'Invalid timezone'); } for (const time of [rule.startTime, rule.endTime]) if (Number(time.slice(0, 2)) > 23 || Number(time.slice(3)) > 59) fail(400, 'Invalid availability time'); }
    await db.transaction(async tx => { await lockTutor(tx, req.user.id); await tx.delete(availability).where(eq(availability.tutorId, req.user.id)); if (input.length) await tx.insert(availability).values(input.map(({ id: _id, ...rule }) => ({ ...rule, tutorId: req.user.id }))); });
    return { ok: true };
  });
  app.post('/api/bookings', async req => {
    const input = bookingInputSchema.parse(req.body), { pair } = await pairAccess(req.user, input.pairId);
    const isTutor = req.user.id === pair.tutorId;
    if (input.recurring && !isTutor) fail(403, 'Ask your tutor to set up recurring lessons');
    if (isTutor && input.priceMinor === undefined) fail(400, 'Set the lesson price (0 for a free lesson)');
    const now = new Date(), startAt = new Date(input.startAt);
    const result = await db.transaction(async tx => {
      await lockTutor(tx, pair.tutorId);
      const [student] = await tx.select({ status: users.status }).from(users).where(eq(users.id, pair.studentId)).for('update');
      if (student?.status !== 'active') fail(403, 'The student needs an active account and parent consent before booking');
      await requireSlot(pair.tutorId, startAt, input.durationMin, now, tx);
      if (input.recurring) { const [rule] = await tx.insert(series).values({ pairId: pair.id, firstStartAt: startAt, durationMin: input.durationMin, priceMinor: input.priceMinor!, note: input.note, createdBy: req.user.id, timezone: settings.DEFAULT_TIMEZONE }).returning(); return { seriesId: rule!.id }; }
      const [booking] = await tx.insert(bookings).values({ pairId: pair.id, tutorId: pair.tutorId, startAt, endAt: new Date(startAt.getTime() + input.durationMin * 60_000), durationMin: input.durationMin, priceMinor: isTutor ? input.priceMinor : null, status: isTutor ? 'awaiting_payment' : 'requested', createdBy: req.user.id, note: input.note, policySnapshot: policyForOffer(snapshot(settings), startAt, now) }).returning();
      await bookingNotice(tx, booking!, isTutor ? 'Lesson ready to confirm' : 'Lesson requested', isTutor ? await payPrompt(tx, booking!, now) : 'Your tutor will review the request and set the price.'); return { booking: bookingDto(booking!) };
    });
    if ('seriesId' in result) await materialiseSeries(result.seriesId!, now);
    return result;
  });
  app.post('/api/bookings/:id/accept', async req => {
    tutor(req.user); const bookingId = id.parse((req.params as { id: string }).id), input = bookingAcceptSchema.parse(req.body);
    return db.transaction(async tx => {
      const { pair } = await bookingAccess(req.user, bookingId, tx); if (pair.tutorId !== req.user.id) fail(403, 'Only this tutor can accept the request');
      await lockTutor(tx, pair.tutorId); const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
      if (!booking || booking.status !== 'requested') return fail(409, 'This request has already been reviewed');
      const now = new Date(); await requireSlot(pair.tutorId, booking.startAt, booking.durationMin, now, tx);
      const [updated] = await tx.update(bookings).set({ status: 'awaiting_payment', priceMinor: input.priceMinor, policySnapshot: policyForOffer(booking.policySnapshot, booking.startAt, now) }).where(eq(bookings.id, booking.id)).returning();
      await bookingNotice(tx, booking, 'Your lesson request was accepted', await payPrompt(tx, updated!, now)); return bookingDto(updated!);
    });
  });
  app.post('/api/bookings/:id/decline', async req => {
    tutor(req.user); const bookingId = id.parse((req.params as { id: string }).id), { reason } = reasonSchema.parse(req.body);
    return db.transaction(async tx => {
      const { booking, pair } = await bookingAccess(req.user, bookingId, tx); if (pair.tutorId !== req.user.id) fail(403, 'Only this tutor can decline the request');
      const [updated] = await tx.update(bookings).set({ status: 'declined', cancelReason: reason }).where(and(eq(bookings.id, booking.id), eq(bookings.status, 'requested'))).returning(); if (!updated) fail(409, 'This request has already been reviewed');
      await bookingNotice(tx, booking, 'Lesson request declined', reason || 'Please choose another available time.'); return bookingDto(updated!);
    });
  });
  app.post('/api/bookings/:id/edit', async req => editBooking(req.user, id.parse((req.params as { id: string }).id), bookingEditSchema.parse(req.body)));
  app.post('/api/bookings/:id/cancel', async req => { const input = cancelSchema.parse(req.body); return cancelBooking(req.user, id.parse((req.params as { id: string }).id), input.reason, input.statutory, new Date(), input.scope); });
  app.post('/api/bookings/:id/reschedule', async req => { const input = rescheduleInputSchema.parse(req.body); return requestReschedule(req.user, id.parse((req.params as { id: string }).id), new Date(input.newStartAt)); });
  app.post('/api/reschedules/:id/decide', async req => { const input = rescheduleDecisionSchema.parse(req.body); return decideReschedule(req.user, id.parse((req.params as { id: string }).id), input.accept); });
  app.get('/api/reschedules', async req => { const pairIds = (await accessiblePairs(req.user)).map(p => p.id); const allBookings = await db.select({ id: bookings.id }).from(bookings).where(inArray(bookings.pairId, pairIds)); return db.select().from(reschedules).where(and(inArray(reschedules.bookingId, allBookings.map(b => b.id)), eq(reschedules.status, 'pending'))); });
  app.get('/api/series', async req => { const pairIds = (await accessiblePairs(req.user)).map(p => p.id); return db.select().from(series).where(inArray(series.pairId, pairIds)); });
  app.delete('/api/series/:id', async req => { tutor(req.user); const seriesId = id.parse((req.params as { id: string }).id); const [rule] = await db.select().from(series).where(eq(series.id, seriesId)); if (!rule) return fail(404, 'Recurring series not found'); await pairAccess(req.user, rule.pairId, 'write'); await db.update(series).set({ active: false }).where(eq(series.id, seriesId)); return { ok: true }; });
  app.post('/api/bookings/:id/refund', async req => {
    tutor(req.user); const { reason } = z.object({ reason: z.enum(['statutory', 'manual']) }).parse(req.body), { booking, pair } = await bookingAccess(req.user, id.parse((req.params as { id: string }).id)); if (pair.tutorId !== req.user.id) fail(403, 'Tutor access required');
    await db.transaction(async tx => { const records = await tx.select().from(payments).where(eq(payments.bookingId, booking.id)).for('update'); if (!records.length) fail(400, 'There is no payment to refund'); for (const payment of records) await queueRefund(tx, payment, reason); }); return { ok: true };
  });
}
