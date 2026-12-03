import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import { bookingSchema, money, type bookingEditSchema, type User } from '@lessonboard/shared';
import { autoPayAt, bookingInWindow, cancellation, dateInZone, declineGrace, HOUR, isMinor, policyForOffer, recurringStart, rescheduleRule, snapshot, DAY } from '@lessonboard/shared/policy';
import { db, type Db } from './db.js';
import { autoPayers, bookings, checkouts, guardians, pairs, payments, refunds, reschedules, series, users } from './schema.js';
import { settings } from './config.js';
import { fail, HttpError, pairAccess } from './access.js';
import { bookingNotice } from './notifications.js';
import { isAvailable, lockTutor, requireSlot } from './timetable.js';
import { paymentGateway, type PaymentGateway } from './stripe.js';
export type BookingRow = typeof bookings.$inferSelect;
export const bookingDto = (row: BookingRow) => bookingSchema.parse(JSON.parse(JSON.stringify(row)));
export async function bookingAccess(user: User, bookingId: string, database: Db = db) {
  const [booking] = await database.select().from(bookings).where(eq(bookings.id, bookingId));
  if (!booking) return fail(404, 'Booking not found');
  const access = await pairAccess(user, booking.pairId, 'read', database); return { booking, ...access };
}
export async function mayPay(user: User, booking: BookingRow, database: Db = db) { await mayPayFor(user, booking.pairId, database); }
/** The adult student, a student whose parent allows confirmation, or a linked parent pays for a workspace; never its tutor. */
export async function mayPayFor(user: User, pairId: string, database: Db = db) {
  const { pair } = await pairAccess(user, pairId, 'read', database);
  if (user.id === pair.tutorId) fail(403, 'The student or linked parent needs to pay');
  if (isMinor(user, settings.ADULT_AGE, new Date(), settings.DEFAULT_TIMEZONE)) {
    const [permission] = await database.select({ id: guardians.id }).from(guardians).innerJoin(users, eq(users.id, guardians.parentId)).where(and(eq(guardians.studentId, user.id), eq(guardians.allowBookingConfirmation, true), isNull(guardians.revokedAt), eq(users.status, 'active'))).for('share');
    if (!permission) fail(403, 'Your parent needs to confirm and pay');
  }
  if (user.role === 'parent') { const [link] = await database.select().from(guardians).where(and(eq(guardians.parentId, user.id), eq(guardians.studentId, pair.studentId), isNull(guardians.revokedAt))); if (!link) fail(403, 'Parent access is no longer linked'); }
}
export const confirmPrompt = (priceMinor: number) => priceMinor === 0 ? 'This lesson is free. Confirm it and accept the terms to keep this time.' : 'Confirm and pay to keep this lesson time.';
/** What an offer says about payment when a saved card will pay it, or null when the family confirms by hand. */
async function autoPrompt(database: Db, booking: Pick<BookingRow, 'pairId' | 'startAt' | 'priceMinor' | 'policySnapshot'>, now: Date) {
  const at = autoPayAt(booking, settings.AUTO_PAY_LEAD_HOURS);
  if (!at || booking.priceMinor === null) return null;
  const [auto] = await database.select({ pairId: autoPayers.pairId }).from(autoPayers).where(eq(autoPayers.pairId, booking.pairId));
  if (!auto) return null;
  const when = at <= now ? 'shortly' : `${booking.policySnapshot.unpaidExpiryHours + settings.AUTO_PAY_LEAD_HOURS} hours before the lesson`;
  return booking.priceMinor === 0 ? `This lesson is free and will be confirmed automatically ${when}.`
    : `No action is needed: ${money(booking.priceMinor)} will be taken from the saved card ${when}. Cancel the lesson before then if the time does not suit you.`;
}
/** What a new offer asks of the family: nothing when a saved card will pay it. */
export async function payPrompt(database: Db, booking: Pick<BookingRow, 'pairId' | 'startAt' | 'priceMinor' | 'policySnapshot'>, now: Date) {
  const auto = await autoPrompt(database, booking, now); if (auto) return auto;
  const [saved] = booking.priceMinor ? await database.select({ pairId: autoPayers.pairId }).from(autoPayers).where(eq(autoPayers.pairId, booking.pairId)) : [];
  // A short-notice lesson is never charged unasked: the payer confirms it with the saved card, or declines it.
  return saved ? 'This lesson is at short notice, so it is not paid automatically. Open it to confirm and pay with your saved card in one step, or to decline it.' : confirmPrompt(booking.priceMinor ?? 0);
}
const open: string[] = ['requested', 'awaiting_payment', 'confirmed'];
/** Where a lesson sits in its series: the weekly slot it was generated for, even if it was moved since. */
const occurrenceOf = (booking: BookingRow) => booking.seriesOccurrenceAt ?? booking.startAt;
export async function queueRefund(database: Db, payment: typeof payments.$inferSelect, reason: string) {
  await database.select({ id: payments.id }).from(payments).where(eq(payments.id, payment.id)).for('update');
  const base = `refund-${payment.bookingId ?? payment.id}`;
  const [existing] = await database.select().from(refunds).where(eq(refunds.idempotencyKey, base));
  const refunded = await database.select().from(refunds).where(eq(refunds.paymentId, payment.id));
  const idempotencyKey = existing ? `${base}-${payment.id}-${refunded.length + 1}` : base;
  const remaining = payment.amountMinor - refunded.filter(r => ['pending', 'processing', 'succeeded'].includes(r.status)).reduce((sum, r) => sum + r.amountMinor, 0);
  if (remaining > 0) await database.insert(refunds).values({ paymentId: payment.id, amountMinor: remaining, reason, idempotencyKey }).onConflictDoNothing();
}
async function cancelOne(tx: Db, user: User, isTutor: boolean, bookingId: string, reason: string, statutory: boolean, now: Date) {
  const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
  if (!booking || !open.includes(booking.status)) return fail(409, 'This booking cannot be cancelled');
  if (statutory && !isTutor) fail(403, 'Ask your tutor for a statutory refund');
  if (isMinor(user, settings.ADULT_AGE, new Date(), settings.DEFAULT_TIMEZONE) && (booking.status !== 'requested' || booking.createdBy !== user.id)) fail(403, 'Your parent needs to cancel this booking');
  const outcome = cancellation(bookingDto(booking), isTutor ? 'tutor' : 'payer', now, statutory);
  await tx.update(bookings).set({ status: 'cancelled', cancelledAt: now, cancelledBy: user.id, cancelReason: reason }).where(eq(bookings.id, booking.id));
  await tx.update(reschedules).set({ status: 'expired', decidedAt: now }).where(and(eq(reschedules.bookingId, booking.id), eq(reschedules.status, 'pending')));
  if (outcome.refund) for (const payment of await tx.select().from(payments).where(eq(payments.bookingId, booking.id))) await queueRefund(tx, payment, outcome.reason);
  return { booking, refund: outcome.refund };
}
/** Cancel one lesson, or (tutor only, `following`) this lesson and every later one of its series, which also stops the series. */
export async function cancelBooking(user: User, bookingId: string, reason: string, statutory: boolean, now = new Date(), scope: 'one' | 'following' = 'one') {
  return db.transaction(async tx => {
    const { booking: initial, pair } = await bookingAccess(user, bookingId, tx), isTutor = user.id === pair.tutorId;
    await lockTutor(tx, pair.tutorId);
    if (scope === 'following' && !isTutor) fail(403, 'Only the tutor can cancel a recurring series');
    if (scope === 'following' && !initial.seriesId) fail(400, 'This lesson is not part of a recurring series');
    const first = await cancelOne(tx, user, isTutor, initial.id, reason, statutory, now);
    if (scope === 'one') {
      await bookingNotice(tx, first.booking, 'Lesson cancelled', first.refund ? 'Any payment will be refunded in full.' : 'This cancellation is outside the full-refund window. Contact the tutor if statutory rights apply.');
      return { refund: first.refund };
    }
    const later = await tx.select({ id: bookings.id }).from(bookings).where(and(eq(bookings.seriesId, initial.seriesId!), gt(bookings.seriesOccurrenceAt, occurrenceOf(initial)), inArray(bookings.status, open as BookingRow['status'][])));
    for (const next of later) await cancelOne(tx, user, isTutor, next.id, reason, statutory, now);
    await tx.update(series).set({ active: false }).where(eq(series.id, initial.seriesId!));
    // One notice for the whole series, not one per lesson.
    await bookingNotice(tx, first.booking, 'Recurring lessons cancelled', `This lesson and ${later.length} later lesson${later.length === 1 ? '' : 's'} in the series were cancelled, and no more will be created. Any payments will be refunded in full.`);
    return { refund: first.refund, cancelled: later.length + 1 };
  });
}
type Change = Omit<z.input<typeof bookingEditSchema>, 'scope'>;
type PairRow = typeof pairs.$inferSelect;
/** What an edit would really change; values equal to the saved ones are ignored. */
function editChanges(booking: BookingRow, input: Change) {
  return {
    ...(input.startAt !== undefined && new Date(input.startAt).getTime() !== booking.startAt.getTime() ? { startAt: new Date(input.startAt) } : {}),
    ...(input.durationMin !== undefined && input.durationMin !== booking.durationMin ? { durationMin: input.durationMin } : {}),
    ...(input.priceMinor !== undefined && input.priceMinor !== booking.priceMinor ? { priceMinor: input.priceMinor } : {}),
    ...(input.note !== undefined && input.note !== booking.note ? { note: input.note } : {}),
  };
}
/** Close the payer's open Stripe checkout before a tutor changes an offer, so nobody pays for the old terms. */
async function closeCheckouts(booking: BookingRow, input: Change, gateway: PaymentGateway) {
  const first = editChanges(booking, input), closed: string[] = [];
  if (booking.status !== 'awaiting_payment' || !(first.startAt || first.durationMin !== undefined || first.priceMinor !== undefined)) return closed;
  for (const checkout of await db.select().from(checkouts).where(and(eq(checkouts.bookingId, booking.id), inArray(checkouts.status, ['pending', 'open'])))) {
    if (checkout.stripeId) { await gateway.expireCheckout(checkout.stripeId); if ((await gateway.checkout(checkout.stripeId)).status === 'complete') fail(409, 'A payment for this lesson is being confirmed. Try again in a moment.'); }
    closed.push(checkout.id);
  }
  return closed;
}
/**
 * One lesson's edit, inside a transaction that holds the tutor lock. The tutor may change the time, length, price and
 * note of an unpaid offer, and the time and note of a confirmed lesson (the price and length were agreed at
 * confirmation, so those need a cancellation and a new booking). Moving a confirmed lesson gives the payer the
 * decline-grace window to cancel for a full refund. A requester may change the time, length and note of their own
 * unreviewed request. `link` also files the lesson under a series slot.
 */
async function applyEdit(tx: Db, user: User, pair: PairRow, bookingId: string, input: Change, now: Date, closed: string[], link: { seriesId: string; seriesOccurrenceAt: Date } | null = null) {
  const isTutor = user.id === pair.tutorId;
  const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
  if (!booking || !open.includes(booking.status)) return fail(409, 'This booking can no longer be changed');
  if (now >= booking.startAt) fail(409, 'This lesson has already started');
  if (!isTutor) {
    if (booking.status !== 'requested') fail(403, 'Ask your tutor to change this lesson');
    if (isMinor(user, settings.ADULT_AGE, new Date(), settings.DEFAULT_TIMEZONE) && booking.createdBy !== user.id) fail(403, 'Your parent needs to change this request');
    if (input.priceMinor !== undefined) fail(403, 'Your tutor sets the price');
  }
  const set = editChanges(booking, input), confirmed = booking.status === 'confirmed';
  const timing = !!set.startAt || set.durationMin !== undefined, terms = timing || set.priceMinor !== undefined;
  if (set.priceMinor !== undefined && booking.status === 'requested') fail(400, 'Set the price when you accept the request');
  if (confirmed && (set.priceMinor !== undefined || set.durationMin !== undefined)) fail(409, 'This lesson is already confirmed. Cancel it and create a new booking to change its price or length.');
  const names = [set.startAt && 'time', set.durationMin !== undefined && 'length', set.priceMinor !== undefined && 'price', set.note !== undefined && 'note'].filter(Boolean) as string[];
  if (!names.length && !link) return { booking, before: booking, names, movedPaid: false };
  const startAt = set.startAt ?? booking.startAt, durationMin = set.durationMin ?? booking.durationMin;
  // A lesson of a series may sit anywhere in the series' horizon, beyond the window for single bookings.
  if (timing) await requireSlot(pair.tutorId, startAt, durationMin, now, tx, booking.id, !!booking.seriesId);
  if (booking.status === 'awaiting_payment' && terms) {
    const pending = await tx.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.bookingId, booking.id), inArray(checkouts.status, ['pending', 'open'])));
    if (pending.some(checkout => !closed.includes(checkout.id))) fail(409, 'The payer has just opened the payment page. Try again in a moment.');
    if (pending.length) await tx.update(checkouts).set({ status: 'expired' }).where(inArray(checkouts.id, pending.map(checkout => checkout.id)));
  }
  const [updated] = await tx.update(bookings).set({ ...set, ...link, ...(timing ? { endAt: new Date(startAt.getTime() + durationMin * 60_000) } : {}),
    // A changed offer gets a fresh payment deadline; a moved paid lesson keeps its policy and gains a refund window.
    ...(timing && !confirmed ? { policySnapshot: policyForOffer({ ...booking.policySnapshot, unpaidExpiryHours: settings.UNPAID_EXPIRY_HOURS }, startAt, now) } : {}),
    ...(set.startAt && confirmed ? { graceUntil: new Date(now.getTime() + booking.policySnapshot.declineGraceHours * HOUR) } : {}) }).where(eq(bookings.id, booking.id)).returning();
  if (set.startAt && confirmed) await tx.update(reschedules).set({ status: 'expired', decidedAt: now }).where(and(eq(reschedules.bookingId, booking.id), eq(reschedules.status, 'pending')));
  return { booking: updated!, before: booking, names, movedPaid: !!set.startAt && confirmed };
}
/** The one notice an edit sends. `later` counts the later lessons of the series changed with it. */
async function editNotice(tx: Db, booking: BookingRow, before: BookingRow, names: string[], movedPaid: boolean, now: Date, later = 0) {
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  const what = `The ${list} of this lesson${later ? ` and ${later} later lesson${later === 1 ? '' : 's'} in the series` : ''} ${names.length > 1 ? 'were' : 'was'} changed.`;
  const unpaid = before.status === 'awaiting_payment' ? ` ${await autoPrompt(tx, booking, now) ?? 'Check the details before you confirm.'}` : '';
  const moved = movedPaid ? ` ${before.priceMinor ? 'Your payment carries over to the new time. ' : ''}If the new time does not suit you, you can cancel${before.priceMinor ? ' for a full refund' : ''} within ${before.policySnapshot.declineGraceHours} hours of this notice.` : '';
  await bookingNotice(tx, booking, later ? 'Recurring lessons updated' : before.status === 'requested' ? 'Lesson request updated' : 'Lesson updated', `${what}${unpaid}${moved}`);
}
/** Edit a lesson that has not started (see `applyEdit`), or with `scope: 'following'` the rest of its series too. */
export async function editBooking(user: User, bookingId: string, input: z.input<typeof bookingEditSchema>, now = new Date(), gateway: PaymentGateway = paymentGateway) {
  const { scope, ...change } = input, { booking: initial, pair } = await bookingAccess(user, bookingId);
  if (scope === 'following') return editSeries(user, initial, pair, change, now, gateway);
  const closed = user.id === pair.tutorId ? await closeCheckouts(initial, change, gateway) : [];
  return db.transaction(async tx => {
    await lockTutor(tx, pair.tutorId);
    const { booking, before, names, movedPaid } = await applyEdit(tx, user, pair, bookingId, change, now, closed);
    if (names.length) await editNotice(tx, booking, before, names, movedPaid, now);
    return bookingDto(booking);
  });
}
/**
 * A tutor's change to this lesson and every later lesson of its series; future lessons are generated the same way.
 * Paid lessons keep their agreed price and length. A later lesson that cannot take the change (its new time is
 * taken, or it was moved separately) keeps what it cannot change and is reported back, not forced.
 */
async function editSeries(user: User, initial: BookingRow, pair: PairRow, change: Change, now: Date, gateway: PaymentGateway) {
  if (user.id !== pair.tutorId) fail(403, 'Only the tutor can change a recurring series');
  const [rule] = initial.seriesId ? await db.select().from(series).where(eq(series.id, initial.seriesId)) : [];
  if (!rule) return fail(400, 'This lesson is not part of a recurring series');
  const slot = change.startAt !== undefined && new Date(change.startAt).getTime() !== initial.startAt.getTime() ? new Date(change.startAt) : null;
  const later = await db.select().from(bookings).where(and(eq(bookings.seriesId, rule.id), gt(bookings.seriesOccurrenceAt, occurrenceOf(initial)))).orderBy(bookings.seriesOccurrenceAt);
  const noon = (booking: BookingRow) => Date.parse(`${dateInZone(occurrenceOf(booking), rule.timezone)}T12:00Z`);
  const skipped: { startAt: string; reason: string }[] = [];
  let kept = 0;
  const plan = [initial, ...later].flatMap(booking => {
    const first = booking.id === initial.id, editable = first || (open.includes(booking.status) && booking.startAt > now);
    let occurrence: Date | null = null;
    // Each lesson moves to the same weekday and local time as the edited one, a whole number of weeks away.
    if (slot) try { occurrence = first ? slot : recurringStart(slot, Math.round((noon(booking) - noon(initial)) / (7 * DAY)), rule.timezone); }
      catch { if (editable) skipped.push({ startAt: booking.startAt.toISOString(), reason: 'The new time does not exist on this date because the clocks change' }); return []; }
    const paid = booking.status === 'confirmed', apart = !first && booking.startAt.getTime() !== occurrenceOf(booking).getTime();
    if (editable && paid && ((change.durationMin !== undefined && change.durationMin !== booking.durationMin) || (change.priceMinor !== undefined && change.priceMinor !== booking.priceMinor))) kept++;
    if (editable && occurrence && apart) skipped.push({ startAt: booking.startAt.toISOString(), reason: 'This lesson was moved separately, so it keeps its own time' });
    const own: Change = { note: change.note, ...(paid ? {} : { durationMin: change.durationMin, priceMinor: change.priceMinor }), ...(occurrence && !apart ? { startAt: occurrence.toISOString() } : {}) };
    return [{ booking, first, editable, own, link: occurrence ? { seriesOccurrenceAt: occurrence } : null }];
  });
  const closed: string[] = [];
  for (const item of plan) if (item.editable) closed.push(...await closeCheckouts(item.booking, item.own, gateway));
  return db.transaction(async tx => {
    await lockTutor(tx, pair.tutorId);
    const terms = { durationMin: change.durationMin ?? rule.durationMin, priceMinor: change.priceMinor ?? rule.priceMinor, note: change.note ?? rule.note };
    let seriesId = rule.id;
    if (slot) {
      // A new weekly time starts a new series from this lesson. Earlier lessons stay with the old one, which stops generating.
      const [next] = await tx.insert(series).values({ ...terms, pairId: rule.pairId, firstStartAt: slot, timezone: rule.timezone, active: rule.active, createdBy: rule.createdBy, generatedThrough: rule.generatedThrough }).returning();
      await tx.update(series).set({ active: false }).where(eq(series.id, rule.id)); seriesId = next!.id;
    } else await tx.update(series).set(terms).where(eq(series.id, rule.id));
    const names = new Set<string>();
    let changed = 0, movedPaid = false, saved = initial;
    // Moving later, the last lesson moves first, so each one finds the slot the next has just left.
    for (const { booking, first, editable, own, link } of slot && slot > initial.startAt ? [...plan].reverse() : plan) {
      const filed = link && { seriesId, ...link };
      const attempt = (fields: Change) => first ? applyEdit(tx, user, pair, booking.id, fields, now, closed, filed) : tx.transaction(point => applyEdit(point, user, pair, booking.id, fields, now, closed, filed));
      let result: Awaited<ReturnType<typeof applyEdit>> | undefined;
      if (editable) try { result = await attempt(own); } catch (error) {
        if (first || !(error instanceof HttpError)) throw error;
        skipped.push({ startAt: booking.startAt.toISOString(), reason: error.message });
        // Whatever stopped the move, the rest of the change may still apply.
        try { result = await attempt({ ...own, startAt: undefined }); } catch (again) { if (!(again instanceof HttpError)) throw again; }
      }
      // A lesson that keeps its own time still belongs to the new series, so its week is not generated twice.
      if (!result && filed) await tx.update(bookings).set(filed).where(eq(bookings.id, booking.id));
      if (!result) continue;
      for (const name of result.names) names.add(name);
      if (first) saved = result.booking; else if (result.names.length) changed++;
      movedPaid ||= result.movedPaid;
    }
    if (names.size) await editNotice(tx, saved, initial, ['time', 'length', 'price', 'note'].filter(name => names.has(name)), movedPaid, now, changed);
    return { ...bookingDto(saved), series: { changed, kept, skipped: skipped.sort((a, b) => a.startAt.localeCompare(b.startAt)) } };
  });
}
export async function requestReschedule(user: User, bookingId: string, newStartAt: Date, now = new Date()) {
  return db.transaction(async tx => {
    const { pair } = await bookingAccess(user, bookingId, tx);
    await lockTutor(tx, pair.tutorId);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
    if (!booking) return fail(404, 'Booking not found');
    if (booking.status !== 'confirmed') fail(409, 'Only confirmed lessons can be rescheduled');
    if (isMinor(user, settings.ADULT_AGE, new Date(), settings.DEFAULT_TIMEZONE)) fail(403, 'Your parent needs to request a reschedule');
    const rule = rescheduleRule(bookingDto(booking), now); if (!rule.allowed) fail(400, `Rescheduling closes ${booking.policySnapshot.rescheduleCutoffHours} hours before the lesson`);
    await requireSlot(pair.tutorId, newStartAt, booking.durationMin, now, tx, booking.id);
    const [request] = await tx.insert(reschedules).values({ bookingId, requestedBy: user.id, newStartAt, requestedAt: now, hoursBeforeStart: rule.hours }).returning();
    await bookingNotice(tx, booking, 'Reschedule requested', `The original lesson remains booked until the tutor accepts the new time.${rule.late ? ' This request is inside the late-reschedule window.' : ''}`); return request;
  });
}
export async function decideReschedule(user: User, requestId: string, accept: boolean, now = new Date()) {
  return db.transaction(async tx => {
    const [request] = await tx.select().from(reschedules).where(eq(reschedules.id, requestId)); if (!request) return fail(404, 'Reschedule request not found');
    const { booking: original, pair } = await bookingAccess(user, request.bookingId, tx);
    if (pair.tutorId !== user.id) fail(403, 'Only the tutor can decide this request');
    await lockTutor(tx, pair.tutorId);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, original.id)).for('update');
    const [current] = await tx.select().from(reschedules).where(eq(reschedules.id, requestId)).for('update');
    if (!booking || booking.status !== 'confirmed' || !current || current.status !== 'pending') return fail(409, 'This request is no longer pending');
    const expired = now.getTime() >= booking.startAt.getTime() - booking.policySnapshot.rescheduleCutoffHours * HOUR;
    if (accept && expired) fail(409, 'This reschedule request has expired');
    if (accept) {
      await requireSlot(pair.tutorId, request.newStartAt, booking.durationMin, now, tx, booking.id);
      await tx.update(bookings).set({ startAt: request.newStartAt, endAt: new Date(request.newStartAt.getTime() + booking.durationMin * 60_000), graceUntil: null }).where(eq(bookings.id, booking.id));
    } else await tx.update(bookings).set({ graceUntil: declineGrace(booking.policySnapshot, request.hoursBeforeStart, now) }).where(eq(bookings.id, booking.id));
    await tx.update(reschedules).set({ status: expired ? 'expired' : accept ? 'accepted' : 'declined', decidedAt: now }).where(eq(reschedules.id, requestId));
    await bookingNotice(tx, booking, accept ? 'New lesson time confirmed' : 'Reschedule declined', accept ? 'Your payment carries over to the new time.' : `The original lesson stands.${request.hoursBeforeStart >= booking.policySnapshot.lateRescheduleHours ? ` You can cancel for a full refund within ${booking.policySnapshot.declineGraceHours} hours of this notice.` : ''}`);
    return { ok: true };
  });
}
export async function materialiseSeries(seriesId: string, now = new Date()) {
  return db.transaction(async tx => {
    const [initial] = await tx.select().from(series).where(eq(series.id, seriesId)); if (!initial?.active || !initial.createdBy) return;
    const [tutor] = await tx.select().from(users).where(eq(users.id, initial.createdBy)); if (!tutor) return;
    const user = { ...tutor, lastLoginAt: tutor.lastLoginAt?.toISOString() ?? null };
    const { pair } = await pairAccess(user, initial.pairId, 'write', tx); await lockTutor(tx, pair.tutorId);
    const [student] = await tx.select({ status: users.status }).from(users).where(eq(users.id, pair.studentId)).for('update'); if (student?.status !== 'active') return;
    const [rule] = await tx.select().from(series).where(eq(series.id, seriesId)).for('update'); if (!rule?.active) return;
    const horizon = new Date(now.getTime() + settings.RECURRING_HORIZON_WEEKS * 7 * DAY);
    const startWeek = Math.max(0, Math.floor((now.getTime() - rule.firstStartAt.getTime()) / (7 * DAY)) - 1);
    for (let week = startWeek; ; week++) {
      let start: Date; try { start = recurringStart(rule.firstStartAt, week, rule.timezone); } catch { continue; }
      if (start > horizon) break;
      if (!bookingInWindow(start, now, settings, true)) continue;
      const [existing] = await tx.select({ id: bookings.id }).from(bookings).where(and(eq(bookings.seriesId, seriesId), eq(bookings.seriesOccurrenceAt, start))); if (existing) continue;
      if (!await isAvailable(pair.tutorId, start, rule.durationMin, tx)) continue;
      const [booking] = await tx.insert(bookings).values({ pairId: pair.id, tutorId: pair.tutorId, startAt: start, endAt: new Date(start.getTime() + rule.durationMin * 60_000), durationMin: rule.durationMin, priceMinor: rule.priceMinor, status: 'awaiting_payment', createdBy: rule.createdBy, note: rule.note, seriesId, seriesOccurrenceAt: start, policySnapshot: policyForOffer(snapshot(settings), start, now) }).returning();
      await bookingNotice(tx, booking!, 'Recurring lesson ready to confirm', await payPrompt(tx, booking!, now), `recurring:${booking!.id}`);
    }
    await tx.update(series).set({ generatedThrough: horizon }).where(eq(series.id, seriesId));
  });
}
