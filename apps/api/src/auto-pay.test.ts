import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type Stripe from 'stripe';
import { DAY, HOUR, snapshot } from '@lessonboard/shared/policy';
import { db, settings, FakePayments, disposeDatabase } from './test-fixture.js';
const { buildApp } = await import('./app.js');
const { passwordHash, safeUser } = await import('./auth.js');
const { acceptLegal, seedLegal } = await import('./legal.js');
const { cancelBooking, editBooking, materialiseSeries } = await import('./booking-service.js');
const { createCheckout, processPaymentEvent, processRefunds } = await import('./payment-service.js');
const { payWithSavedCard, processAutoPayments, removeCards } = await import('./auto-pay.js');
const { expireCheckouts } = await import('./maintenance.js');
const { availableSlots } = await import('./timetable.js');
const { users, pairs, guardians, availability, bookings, payments, refunds, checkouts, emailOutbox, series, savedCards, autoPayers, autoCharges, cardRemovals } = await import('./schema.js');
const gateway = new FakePayments(), app = await buildApp({ gateway }), now = new Date('2026-10-09T08:00Z');
const password = 'Integration-only!4816';
const actors: Record<string, ReturnType<typeof safeUser>> = {};
let childPair: string, adultPair: string;
beforeAll(async () => {
  await seedLegal(); const hash = await passwordHash(password);
  for (const [key, role, dateOfBirth] of [['tutor', 'tutor', null], ['adult', 'student', '2000-01-01'], ['child', 'student', '2012-01-01'], ['parent', 'parent', null], ['parent2', 'parent', null], ['stranger', 'student', '2000-01-01']] as const) {
    const [row] = await db.insert(users).values({ role, name: key, email: `${key}@tests.invalid`, dateOfBirth, passwordHash: hash }).returning(); actors[key] = safeUser(row!); await acceptLegal(row!.id, '127.0.0.1');
  }
  const created = await db.insert(pairs).values([{ tutorId: actors.tutor!.id, studentId: actors.child!.id }, { tutorId: actors.tutor!.id, studentId: actors.adult!.id }]).returning();
  childPair = created[0]!.id; adultPair = created[1]!.id;
  await db.insert(guardians).values(['parent', 'parent2'].map(key => ({ parentId: actors[key]!.id, studentId: actors.child!.id, consentedAt: now, termsVersion: 'test', consentIp: '127.0.0.1' })));
  await db.insert(availability).values(Array.from({ length: 7 }, (_, weekday) => ({ tutorId: actors.tutor!.id, weekday, startTime: '00:00', endTime: '23:59', timezone: 'UTC' })));
});
afterAll(async () => { await app.close(); await disposeDatabase(); });

const sessions: Record<string, Record<string, string>> = {};
async function loginAs(key: string) {
  if (sessions[key]) return sessions[key];
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: actors[key]!.email, password }, headers: { origin: settings.APP_URL } });
  expect(login.statusCode).toBe(200);
  return sessions[key] = { cookie: login.cookies.map(c => `${c.name}=${c.value}`).join('; '), 'x-csrf-token': login.json().csrf as string, origin: settings.APP_URL };
}
const call = async (key: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url, headers: await loginAs(key), ...(payload ? { payload } : {}) });
const at = (hours: number) => new Date(now.getTime() + hours * HOUR);
function event(type: Stripe.Event.Type, object: unknown) { return { id: `evt_${randomUUID()}`, type, created: Math.floor(now.getTime() / 1000), data: { object } } as Stripe.Event; }
async function offer(startAt: Date, pairId = childPair, extra: Partial<typeof bookings.$inferInsert> = {}) {
  const [row] = await db.insert(bookings).values({ pairId, tutorId: actors.tutor!.id, createdBy: actors.tutor!.id, startAt, endAt: new Date(startAt.getTime() + HOUR), durationMin: 60, priceMinor: 3000, status: 'awaiting_payment', policySnapshot: snapshot(settings), ...extra }).returning(); return row!;
}
const fresh = async (bookingId: string) => (await db.select().from(bookings).where(eq(bookings.id, bookingId)))[0]!;
const attempts = (bookingId: string) => db.select().from(autoCharges).where(eq(autoCharges.bookingId, bookingId));
const paidFor = (bookingId: string) => db.select().from(payments).where(eq(payments.bookingId, bookingId));
const mail = (key: string, template: string) => db.select().from(emailOutbox).where(and(eq(emailOutbox.userId, actors[key]!.id), eq(emailOutbox.template, template)));
const titled = (key: string, title: string) => db.select().from(emailOutbox).where(and(eq(emailOutbox.userId, actors[key]!.id), sql`${emailOutbox.data}->>'title' = ${title}`));
/** Each case starts with no lessons that an earlier case left payable. */
const reset = () => db.update(bookings).set({ status: 'cancelled' }).where(inArray(bookings.status, ['requested', 'awaiting_payment', 'confirmed']));
/** The payer enters a card on Stripe's page; the card is stored only when Stripe's webhook reports it. */
async function saveCardAs(key: string) {
  const response = await call(key, 'POST', '/api/auto-pay/card', { consent: true }); expect(response.statusCode).toBe(200);
  const setups = (await db.select().from(checkouts).where(eq(checkouts.payerId, actors[key]!.id))).filter(row => row.request.mode === 'setup' && row.status === 'open');
  const session = await gateway.checkout(setups.at(-1)!.stripeId!); session.status = 'complete';
  await processPaymentEvent(event('checkout.session.completed', session), now, gateway);
  return (await db.select().from(savedCards).where(eq(savedCards.userId, actors[key]!.id)))[0]!;
}
async function payByHand(bookingId: string, key = 'parent') {
  await createCheckout(actors[key]!, bookingId, true, now, gateway);
  const [checkout] = await db.select().from(checkouts).where(and(eq(checkouts.bookingId, bookingId), eq(checkouts.status, 'open')));
  const session = await gateway.checkout(checkout!.stripeId!); session.payment_status = 'paid'; session.status = 'complete';
  await processPaymentEvent(event('checkout.session.completed', session), now, gateway);
}

describe('automatic payments from a saved card', () => {
  it('saves a card only from Stripe’s finished setup page, for adults with lessons to pay for, and never stores or returns card references', async () => {
    expect((await call('child', 'POST', '/api/auto-pay/card', { consent: true })).statusCode).toBe(403);
    expect((await call('tutor', 'POST', '/api/auto-pay/card', { consent: true })).statusCode).toBe(403);
    expect((await call('stranger', 'POST', '/api/auto-pay/card', { consent: true })).statusCode).toBe(409);
    expect((await call('parent', 'POST', '/api/auto-pay/card', {})).statusCode).toBe(400);
    expect((await call('child', 'GET', '/api/auto-pay')).json()).toEqual({ card: null, eligible: false, workspaces: [] });
    const started = await call('parent', 'POST', '/api/auto-pay/card', { consent: true }); expect(started.json().url).toMatch(/^https:\/\/checkout\.stripe\.com/);
    const [setup] = await db.select().from(checkouts).where(eq(checkouts.payerId, actors.parent!.id));
    expect(setup).toMatchObject({ bookingId: null, invoiceId: null, status: 'open' }); expect(setup!.request).toMatchObject({ mode: 'setup', customer_creation: 'always' });
    // Opening the page saves nothing, and the checkout-expiry job leaves a setup page open.
    expect(await db.select().from(savedCards)).toHaveLength(0);
    await expireCheckouts(gateway); const session = await gateway.checkout(setup!.stripeId!); expect(session.status).toBe('open');
    session.status = 'complete'; const completed = event('checkout.session.completed', session);
    await processPaymentEvent(completed, now, gateway); await processPaymentEvent(completed, now, gateway);
    const [card] = await db.select().from(savedCards); expect(card).toMatchObject({ userId: actors.parent!.id, brand: 'visa', last4: '4242', stripeCustomerId: session.customer });
    expect(await db.select().from(autoPayers)).toMatchObject([{ pairId: childPair, payerId: actors.parent!.id }]);
    expect(await mail('parent', 'card_saved')).toHaveLength(1);
    const status = await call('parent', 'GET', '/api/auto-pay');
    expect(status.json()).toEqual({ card: { brand: 'visa', last4: '4242', expMonth: 12, expYear: 2031, simulated: false }, eligible: true, workspaces: [{ pairId: childPair, studentName: 'child', tutorName: 'tutor', enabled: true, otherPayer: null }] });
    expect(status.body).not.toMatch(/pm_|cus_|seti_/);
    expect((await call('tutor', 'GET', '/api/pairs')).json().find((pair: { id: string }) => pair.id === childPair).autoPayer).toBe('parent');
  });
  it('charges each lesson once, two days before it starts, and nothing further ahead or at short notice', async () => {
    await reset();
    const due = await offer(at(40)), later = await offer(at(120)), shortNotice = await offer(at(10), childPair, { policySnapshot: { ...snapshot(settings), unpaidExpiryHours: 0 } });
    expect((await call('parent', 'GET', `/api/bookings/${later.id}`)).json().autoPay).toEqual({ payer: 'parent', at: at(72).toISOString(), failed: false });
    expect((await call('parent', 'GET', `/api/bookings/${shortNotice.id}`)).json().autoPay).toBeNull();
    await Promise.all([processAutoPayments(now, gateway), processAutoPayments(now, gateway)]); await processAutoPayments(now, gateway);
    expect(await fresh(due.id)).toMatchObject({ status: 'confirmed', paidBy: actors.parent!.id, termsAcceptedAt: now });
    const [payment] = await paidFor(due.id); expect(await paidFor(due.id)).toHaveLength(1); expect(payment).toMatchObject({ amountMinor: 3000, payerEmail: actors.parent!.email, currency: 'GBP' });
    const [card] = await db.select().from(savedCards).where(eq(savedCards.userId, actors.parent!.id)), charge = gateway.charges.get(payment!.stripePaymentIntent)!;
    expect(charge).toMatchObject({ state: 'succeeded', params: { amount: 3000, currency: 'gbp', customer: card!.stripeCustomerId, payment_method: card!.stripePaymentMethodId } });
    expect(await attempts(due.id)).toMatchObject([{ status: 'succeeded' }]);
    expect((await fresh(later.id)).status).toBe('awaiting_payment'); expect((await fresh(shortNotice.id)).status).toBe('awaiting_payment');
    expect([...(await attempts(later.id)), ...(await attempts(shortNotice.id))]).toHaveLength(0);
    // The same lesson becomes payable exactly when its window opens.
    await processAutoPayments(new Date(at(72).getTime() - 1), gateway); expect((await fresh(later.id)).status).toBe('awaiting_payment');
    await processAutoPayments(at(72), gateway); expect((await fresh(later.id)).status).toBe('confirmed');
    expect((await db.select().from(emailOutbox).where(and(eq(emailOutbox.toAddress, actors.parent!.email), eq(emailOutbox.template, 'payment_receipt')))).length).toBeGreaterThanOrEqual(2);
  });
  it('charges an edited lesson at its new price and time, never charges a cancelled one, and refunds a paid lesson the tutor cancels', async () => {
    await reset();
    const edited = await offer(at(120)), cancelled = await offer(at(41));
    const moved = await editBooking(actors.tutor!, edited.id, { startAt: at(42).toISOString(), priceMinor: 4500 }, now, gateway); expect(moved).toMatchObject({ priceMinor: 4500, startAt: at(42).toISOString() });
    expect((await titled('parent', 'Lesson updated')).at(-1)!.data.body).toContain('£45 will be taken from the saved card');
    await cancelBooking(actors.tutor!, cancelled.id, 'Tutor unavailable', false, now);
    await processAutoPayments(now, gateway); await processAutoPayments(now, gateway);
    expect(await paidFor(edited.id)).toMatchObject([{ amountMinor: 4500 }]); expect((await fresh(edited.id)).status).toBe('confirmed');
    expect(await attempts(cancelled.id)).toHaveLength(0); expect(await paidFor(cancelled.id)).toHaveLength(0);
    await cancelBooking(actors.tutor!, edited.id, 'Tutor unavailable', false, now); await processRefunds(gateway);
    const [payment] = await paidFor(edited.id); expect(await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id))).toMatchObject([{ amountMinor: 4500, status: 'succeeded' }]);
    await processAutoPayments(now, gateway); expect(await attempts(edited.id)).toHaveLength(1);
  });
  it('tells the payer about a declined card, tries once, and then accepts payment by hand or from a replacement card', async () => {
    await reset();
    const byHand = await offer(at(40)), retried = await offer(at(41));
    gateway.decline = 'authentication_required';
    try { await processAutoPayments(now, gateway); await processAutoPayments(now, gateway); } finally { gateway.decline = null; }
    await processAutoPayments(now, gateway);
    for (const booking of [byHand, retried]) { expect((await fresh(booking.id)).status).toBe('awaiting_payment'); expect(await attempts(booking.id)).toMatchObject([{ status: 'failed', failure: 'authentication_required' }]); expect(await paidFor(booking.id)).toHaveLength(0); }
    const notices = await mail('parent', 'auto_payment_failed'); expect(notices).toHaveLength(2);
    expect(notices[0]!.data.body).toContain('your bank needs you to approve the payment yourself'); expect(notices[0]!.data.actionUrl).toMatch(/\/payment$/);
    expect(await mail('tutor', 'auto_payment_failed')).toHaveLength(0);
    expect((await call('tutor', 'GET', `/api/bookings/${byHand.id}`)).json().autoPay).toMatchObject({ failed: true });
    await payByHand(byHand.id); expect((await fresh(byHand.id)).status).toBe('confirmed');
    // A replacement card gets one attempt of its own, and the old card is removed at Stripe.
    const [old] = await db.select().from(savedCards).where(eq(savedCards.userId, actors.parent!.id)), replacement = await saveCardAs('parent');
    expect(replacement.stripePaymentMethodId).not.toBe(old!.stripePaymentMethodId); expect(replacement.stripeCustomerId).toBe(old!.stripeCustomerId);
    expect(await db.select().from(autoPayers).where(eq(autoPayers.pairId, childPair))).toHaveLength(1);
    await removeCards(gateway); expect(gateway.removedCards).toEqual([old!.stripePaymentMethodId]); expect(await db.select().from(cardRemovals)).toHaveLength(0);
    await processAutoPayments(now, gateway);
    expect((await fresh(retried.id)).status).toBe('confirmed'); expect((await attempts(retried.id)).map(a => a.status).sort()).toEqual(['failed', 'succeeded']);
  });
  it('finishes a charge that was interrupted: withdrawn if nothing was taken, refunded if money moved for a lesson no longer payable', async () => {
    await reset();
    const unsent = await offer(at(40)), taken = await offer(at(41));
    const create = gateway.createCharge.bind(gateway), confirm = gateway.confirmCharge.bind(gateway);
    // Stripe never hears of the first charge; it takes the second, but the answer is lost.
    gateway.createCharge = async (params, key) => { if (params.metadata?.booking_id === unsent.id) throw new Error('Simulated provider timeout'); return create(params, key); };
    gateway.confirmCharge = async id => { await confirm(id); throw new Error('Simulated lost response'); };
    try { await expect(processAutoPayments(now, gateway)).rejects.toThrow('retrying'); } finally { gateway.createCharge = create; gateway.confirmCharge = confirm; }
    expect(await attempts(unsent.id)).toMatchObject([{ status: 'pending', stripePaymentIntent: null }]); expect(await paidFor(taken.id)).toHaveLength(0);
    await expect(createCheckout(actors.parent!, unsent.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    await cancelBooking(actors.tutor!, unsent.id, '', false, now); await cancelBooking(actors.tutor!, taken.id, '', false, now);
    const before = gateway.charges.size; await processAutoPayments(now, gateway); await processAutoPayments(now, gateway);
    expect(gateway.charges.size).toBe(before);
    expect(await attempts(unsent.id)).toMatchObject([{ status: 'failed', failure: 'abandoned' }]); expect(await paidFor(unsent.id)).toHaveLength(0);
    const [payment] = await paidFor(taken.id); expect(payment).toMatchObject({ amountMinor: 3000 }); expect((await fresh(taken.id)).status).toBe('cancelled');
    await processRefunds(gateway); expect(await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id))).toMatchObject([{ amountMinor: 3000, status: 'succeeded' }]);
    // An interrupted charge for a lesson that is still payable simply completes.
    const resumed = await offer(at(42)); gateway.confirmCharge = async id => { await confirm(id); throw new Error('Simulated lost response'); };
    try { await expect(processAutoPayments(now, gateway)).rejects.toThrow('retrying'); } finally { gateway.confirmCharge = confirm; }
    await processAutoPayments(now, gateway); expect((await fresh(resumed.id)).status).toBe('confirmed'); expect(await paidFor(resumed.id)).toHaveLength(1);
  });
  it('pays a short-notice lesson from the saved card only when the payer confirms it, and lets them decline it instead', async () => {
    await reset();
    const shortNotice = { policySnapshot: { ...snapshot(settings), unpaidExpiryHours: 0 } }, accepted = await offer(at(10), childPair, shortNotice), declined = await offer(at(12), childPair, shortNotice);
    await processAutoPayments(now, gateway); expect(await attempts(accepted.id)).toHaveLength(0);
    expect((await call('parent', 'GET', `/api/bookings/${accepted.id}`)).json().savedCard).toMatchObject({ brand: 'visa', last4: '4242' });
    for (const key of ['tutor', 'child', 'parent2']) expect((await call(key, 'GET', `/api/bookings/${accepted.id}`)).json().savedCard).toBeNull();
    for (const key of ['tutor', 'child', 'stranger']) await expect(payWithSavedCard(actors[key]!, accepted.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 403 });
    await expect(payWithSavedCard(actors.parent2!, accepted.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    await expect(payWithSavedCard(actors.parent!, accepted.id, false, now, gateway)).rejects.toMatchObject({ statusCode: 400 });
    expect(await attempts(accepted.id)).toHaveLength(0);
    // A page the payer left open on Stripe is closed, so the lesson cannot be paid twice.
    await createCheckout(actors.parent!, accepted.id, true, now, gateway); const [page] = await db.select().from(checkouts).where(eq(checkouts.bookingId, accepted.id));
    expect(await payWithSavedCard(actors.parent!, accepted.id, true, now, gateway)).toEqual({ confirmed: true });
    expect((await gateway.checkout(page!.stripeId!)).status).toBe('expired');
    expect(await fresh(accepted.id)).toMatchObject({ status: 'confirmed', paidBy: actors.parent!.id, termsAcceptedAt: now }); expect(await paidFor(accepted.id)).toMatchObject([{ amountMinor: 3000 }]);
    await expect(payWithSavedCard(actors.parent!, accepted.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    // A refusal is shown to the payer at once, not emailed, and the lesson stays open to pay another way or decline.
    const emails = (await mail('parent', 'auto_payment_failed')).length; gateway.decline = 'card_declined';
    try { await expect(payWithSavedCard(actors.parent!, declined.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 402 }); } finally { gateway.decline = null; }
    expect((await fresh(declined.id)).status).toBe('awaiting_payment'); expect((await mail('parent', 'auto_payment_failed')).length).toBe(emails);
    expect(await cancelBooking(actors.parent!, declined.id, 'Too short notice', false, now)).toMatchObject({ refund: false });
    await expect(payWithSavedCard(actors.parent!, declined.id, true, now, gateway)).rejects.toMatchObject({ statusCode: 409 });
    await processAutoPayments(now, gateway); expect(await paidFor(declined.id)).toHaveLength(0);
    // The offer email tells the payer they can confirm with the saved card or decline.
    const created = await call('tutor', 'POST', '/api/bookings', { pairId: childPair, startAt: new Date(Math.ceil((Date.now() + 2 * HOUR) / (15 * 60_000)) * 15 * 60_000).toISOString(), durationMin: 60, priceMinor: 3000 }); expect(created.statusCode).toBe(200);
    expect((await titled('parent', 'Lesson ready to confirm')).at(-1)!.data.body).toContain('confirm and pay with your saved card in one step, or to decline it');
  });
  it('keeps one automatic payer per workspace, drops a payer who may no longer pay, and stops when the card is removed', async () => {
    await reset();
    expect((await call('parent2', 'PUT', `/api/pairs/${childPair}/auto-pay`, { enabled: true })).statusCode).toBe(409);
    for (const key of ['child', 'tutor', 'stranger']) expect((await call(key, 'PUT', `/api/pairs/${childPair}/auto-pay`, { enabled: true })).statusCode).toBe(403);
    const second = await saveCardAs('parent2');
    expect((await call('parent2', 'GET', '/api/auto-pay')).json().workspaces).toEqual([{ pairId: childPair, studentName: 'child', tutorName: 'tutor', enabled: false, otherPayer: 'parent' }]);
    expect((await call('parent2', 'PUT', `/api/pairs/${childPair}/auto-pay`, { enabled: true })).json().error).toContain('parent already pays');
    // The first parent is unlinked: their card must not be charged again.
    await db.update(guardians).set({ revokedAt: now }).where(eq(guardians.parentId, actors.parent!.id));
    const orphaned = await offer(at(40)); await processAutoPayments(now, gateway);
    expect(await attempts(orphaned.id)).toHaveLength(0); expect(await db.select().from(autoPayers).where(eq(autoPayers.pairId, childPair))).toHaveLength(0);
    expect((await call('parent2', 'PUT', `/api/pairs/${childPair}/auto-pay`, { enabled: true })).statusCode).toBe(200);
    await processAutoPayments(now, gateway);
    expect(await fresh(orphaned.id)).toMatchObject({ status: 'confirmed', paidBy: actors.parent2!.id }); expect(await attempts(orphaned.id)).toMatchObject([{ stripePaymentMethodId: second.stripePaymentMethodId }]);
    // Removing the card stops automatic payment and queues its removal at Stripe.
    expect((await call('parent2', 'DELETE', '/api/auto-pay/card')).statusCode).toBe(200);
    expect(await db.select().from(savedCards).where(eq(savedCards.userId, actors.parent2!.id))).toHaveLength(0); expect(await db.select().from(cardRemovals)).toMatchObject([{ stripePaymentMethodId: second.stripePaymentMethodId }]);
    const unpaid = await offer(at(41)); await processAutoPayments(now, gateway); expect(await attempts(unpaid.id)).toHaveLength(0);
    await removeCards(gateway); expect(gateway.removedCards).toContain(second.stripePaymentMethodId);
    await db.update(guardians).set({ revokedAt: null }).where(eq(guardians.parentId, actors.parent!.id));
    expect((await call('parent', 'PUT', `/api/pairs/${childPair}/auto-pay`, { enabled: true })).statusCode).toBe(200);
    expect((await call('parent', 'PUT', `/api/pairs/${childPair}/auto-pay`, { enabled: false })).statusCode).toBe(200);
    await processAutoPayments(now, gateway); expect(await attempts(unpaid.id)).toHaveLength(0);
    expect((await call('parent', 'PUT', `/api/pairs/${childPair}/auto-pay`, { enabled: true })).statusCode).toBe(200);
  });
  it('lets an adult student pay their own lessons automatically, confirms free lessons, and removes the card when the account is deleted', async () => {
    await reset();
    const card = await saveCardAs('adult'); expect(await db.select().from(autoPayers).where(eq(autoPayers.pairId, adultPair))).toMatchObject([{ payerId: actors.adult!.id }]);
    const lesson = await offer(at(40), adultPair), free = await offer(at(41), adultPair, { priceMinor: 0 });
    const before = gateway.charges.size; await processAutoPayments(now, gateway);
    expect(await fresh(lesson.id)).toMatchObject({ status: 'confirmed', paidBy: actors.adult!.id }); expect(await fresh(free.id)).toMatchObject({ status: 'confirmed', paidBy: actors.adult!.id });
    expect(gateway.charges.size - before).toBe(1); expect(await paidFor(free.id)).toHaveLength(0);
    await reset();
    const { deleteLearningData } = await import('../../worker/src/retention.js');
    expect(await deleteLearningData(actors.adult!.id, at(200))).toBe(true);
    expect(await db.select().from(cardRemovals)).toMatchObject([{ stripePaymentMethodId: card.stripePaymentMethodId }]);
    expect(await db.select().from(savedCards).where(eq(savedCards.userId, actors.adult!.id))).toHaveLength(0);
    await removeCards(gateway);
  });
});

describe('changing a recurring series in one go', () => {
  const lessonsOf = async (seriesId: string) => (await db.select().from(bookings).where(eq(bookings.seriesId, seriesId))).sort((a, b) => a.seriesOccurrenceAt!.getTime() - b.seriesOccurrenceAt!.getTime());
  async function weekly(firstStartAt: Date, timezone: string) {
    const [rule] = await db.insert(series).values({ pairId: childPair, createdBy: actors.tutor!.id, firstStartAt, timezone, durationMin: 60, priceMinor: 3000 }).returning();
    await materialiseSeries(rule!.id, now); return { rule: rule!, lessons: await lessonsOf(rule!.id) };
  }
  it('applies a tutor’s edit to this and every later lesson only when asked, keeping paid terms, separate moves and taken slots', async () => {
    await reset();
    // Mondays 16:00 in London: 15:00 UTC until the clocks go back on 25 October, 16:00 UTC after.
    const { rule, lessons } = await weekly(new Date('2026-10-12T15:00:00Z'), 'Europe/London'); expect(lessons).toHaveLength(20);
    const first = lessons[0]!, edited = lessons[1]!, paidLesson = lessons[3]!, apart = lessons[5]!, gone = lessons[6]!, blocked = lessons[8]!;
    expect((await titled('parent', 'Recurring lesson ready to confirm')).at(-1)!.data.body).toContain('will be taken from the saved card 48 hours before the lesson');
    await payByHand(paidLesson.id);
    await editBooking(actors.tutor!, apart.id, { startAt: new Date(apart.startAt.getTime() + 2 * HOUR).toISOString() }, now, gateway);
    await cancelBooking(actors.tutor!, gone.id, '', false, now);
    await offer(new Date('2026-12-08T17:30:00Z'), childPair, { status: 'confirmed' }); // The tutor is already booked at the new time in one week.
    // Editing one lesson still changes only that lesson.
    await editBooking(actors.tutor!, first.id, { note: 'Bring the textbook' }, now, gateway);
    expect((await lessonsOf(rule.id)).filter(lesson => lesson.note === 'Bring the textbook')).toHaveLength(1);
    await expect(editBooking(actors.parent!, edited.id, { note: 'x', scope: 'following' }, now, gateway)).rejects.toMatchObject({ statusCode: 403 });
    await expect(editBooking(actors.tutor!, (await offer(at(300))).id, { note: 'x', scope: 'following' }, now, gateway)).rejects.toMatchObject({ statusCode: 400 });
    const updates = (await titled('parent', 'Recurring lessons updated')).length;
    // From the second lesson on: Tuesdays 17:30 London, at a new price.
    const result = await editBooking(actors.tutor!, edited.id, { startAt: '2026-10-20T16:30:00Z', priceMinor: 4000, note: 'New weekly time', scope: 'following' }, now, gateway);
    expect(result).toMatchObject({ startAt: '2026-10-20T16:30:00.000Z', priceMinor: 4000, series: { changed: 17, kept: 1, skipped: [{ startAt: new Date(apart.startAt.getTime() + 2 * HOUR).toISOString(), reason: 'This lesson was moved separately, so it keeps its own time' }, { startAt: blocked.startAt.toISOString(), reason: 'That time is no longer available' }] } });
    expect((await titled('parent', 'Recurring lessons updated')).length - updates).toBe(1);
    expect((await titled('parent', 'Recurring lessons updated')).at(-1)!.data.body).toContain('The time, price and note of this lesson and 17 later lessons in the series were changed.');
    const [old] = await db.select().from(series).where(eq(series.id, rule.id)), [next] = await db.select().from(series).where(and(eq(series.pairId, childPair), eq(series.active, true)));
    expect(old!.active).toBe(false); expect(next).toMatchObject({ firstStartAt: new Date('2026-10-20T16:30:00Z'), priceMinor: 4000, note: 'New weekly time', timezone: 'Europe/London' });
    expect(await lessonsOf(rule.id)).toMatchObject([{ id: first.id, startAt: first.startAt, priceMinor: 3000 }]);
    const after = await lessonsOf(next!.id), byId = (id: string) => after.find(lesson => lesson.id === id)!; expect(after).toHaveLength(19);
    // The same local time across the clock change: 17:30 London is 17:30 UTC from 27 October.
    expect(after[1]).toMatchObject({ startAt: new Date('2026-10-27T17:30:00Z'), priceMinor: 4000, note: 'New weekly time', status: 'awaiting_payment' });
    expect(byId(paidLesson.id)).toMatchObject({ startAt: new Date('2026-11-03T17:30:00Z'), priceMinor: 3000, status: 'confirmed', graceUntil: new Date(now.getTime() + paidLesson.policySnapshot.declineGraceHours * HOUR) });
    expect(await paidFor(paidLesson.id)).toHaveLength(1);
    expect(byId(apart.id)).toMatchObject({ startAt: new Date(apart.startAt.getTime() + 2 * HOUR), priceMinor: 4000, seriesOccurrenceAt: new Date('2026-11-17T17:30:00Z') });
    expect(byId(gone.id)).toMatchObject({ status: 'cancelled', priceMinor: 3000 });
    expect(byId(blocked.id)).toMatchObject({ startAt: blocked.startAt, priceMinor: 4000, note: 'New weekly time' });
    expect(after.at(-1)).toMatchObject({ startAt: new Date('2027-02-23T17:30:00Z'), priceMinor: 4000 });
    // Generation follows the new rule and repeats no week, including the cancelled and kept ones.
    await materialiseSeries(next!.id, now); await materialiseSeries(rule.id, now); expect(await lessonsOf(next!.id)).toHaveLength(19); expect(await lessonsOf(rule.id)).toHaveLength(1);
    await materialiseSeries(next!.id, new Date(now.getTime() + 7 * DAY)); expect((await lessonsOf(next!.id)).at(-1)).toMatchObject({ startAt: new Date('2027-03-02T17:30:00Z'), priceMinor: 4000, note: 'New weekly time' });
    // A change without a new time keeps the series and reprices only unpaid lessons from that point.
    const repriced = await editBooking(actors.tutor!, after[2]!.id, { priceMinor: 5000, scope: 'following' }, now, gateway);
    expect(repriced).toMatchObject({ priceMinor: 3000, status: 'confirmed', series: { kept: 1, skipped: [] } });
    const final = await lessonsOf(next!.id); expect(final.slice(0, 2).map(lesson => lesson.priceMinor)).toEqual([4000, 4000]);
    expect(final.slice(3).filter(lesson => lesson.status === 'awaiting_payment').every(lesson => lesson.priceMinor === 5000)).toBe(true);
    expect((await db.select().from(series).where(eq(series.id, next!.id)))[0]).toMatchObject({ priceMinor: 5000, active: true });
  });
  it('lets a series lesson be moved anywhere in the series horizon, beyond the window for single bookings', async () => {
    const [lesson] = await db.select().from(bookings).where(and(eq(bookings.status, 'awaiting_payment'), sql`${bookings.seriesId} is not null`)).limit(1);
    expect(await availableSlots(actors.tutor!.id, '2026-12-15', 60, now)).toHaveLength(0);
    expect((await availableSlots(actors.tutor!.id, '2026-12-15', 60, now, lesson!.id, true)).length).toBeGreaterThan(0);
    expect(await editBooking(actors.tutor!, lesson!.id, { startAt: '2026-12-15T09:00:00Z' }, now, gateway)).toMatchObject({ startAt: '2026-12-15T09:00:00.000Z' });
  });
  it('pays a series one lesson at a time, and cancels this and every later lesson in one go with one notice and full refunds', async () => {
    await reset();
    const { rule, lessons } = await weekly(new Date('2026-10-14T10:00:00Z'), 'UTC'), first = lessons[0]!, second = lessons[1]!, third = lessons[2]!;
    // Two days before the first lesson only that lesson is charged; the other nineteen wait their turn.
    await processAutoPayments(new Date(first.startAt.getTime() - 47 * HOUR), gateway);
    expect((await lessonsOf(rule.id)).filter(lesson => lesson.status === 'confirmed').map(lesson => lesson.id)).toEqual([first.id]);
    await payByHand(third.id);
    await expect(cancelBooking(actors.parent!, second.id, '', false, now, 'following')).rejects.toMatchObject({ statusCode: 403 });
    const notices = (await titled('parent', 'Recurring lessons cancelled')).length, single = (await titled('parent', 'Lesson cancelled')).length;
    expect(await cancelBooking(actors.tutor!, second.id, 'Term has ended', false, now, 'following')).toEqual({ refund: true, cancelled: 19 });
    const after = await lessonsOf(rule.id); expect(after.map(lesson => lesson.status)).toEqual(['confirmed', ...Array.from({ length: 19 }, () => 'cancelled')]);
    expect((await db.select().from(series).where(eq(series.id, rule.id)))[0]!.active).toBe(false);
    expect((await titled('parent', 'Recurring lessons cancelled')).length - notices).toBe(1); expect((await titled('parent', 'Lesson cancelled')).length).toBe(single);
    await processRefunds(gateway); const [payment] = await paidFor(third.id); expect(await db.select().from(refunds).where(eq(refunds.paymentId, payment!.id))).toMatchObject([{ amountMinor: 3000, status: 'succeeded' }]);
    // Nothing more is charged or generated for the cancelled lessons.
    const charges = gateway.charges.size; await processAutoPayments(new Date(second.startAt.getTime() - 47 * HOUR), gateway); expect(gateway.charges.size).toBe(charges);
    await materialiseSeries(rule.id, new Date(now.getTime() + 7 * DAY)); expect(await lessonsOf(rule.id)).toHaveLength(20);
  });
});
