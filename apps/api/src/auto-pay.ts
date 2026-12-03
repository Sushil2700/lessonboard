import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import type Stripe from 'stripe';
import { autoPaySwitchSchema, cardSetupSchema, checkoutSchema, id, money, type User } from '@lessonboard/shared';
import { autoPayAt, HOUR, isMinor } from '@lessonboard/shared/policy';
import { db, type Db } from './db.js';
import { autoCharges, autoPayers, bookings, cardRemovals, checkouts, payments, savedCards, users } from './schema.js';
import { accessiblePairs, fail, HttpError } from './access.js';
import { settings } from './config.js';
import { safeUser } from './auth.js';
import { bookingAccess, mayPay, mayPayFor, type BookingRow } from './booking-service.js';
import { confirmFromPayment, queueReceipt } from './payment-service.js';
import { bookingNotice } from './notifications.js';
import { queueEmail } from './email.js';
import { lockTutor } from './timetable.js';
import { log } from './logging.js';
import { isSimulatedCard, isSimulatedPayment, paymentGateway, simulatedPaymentGateway, type Charge, type PaymentGateway, type SavedCard } from './stripe.js';

/**
 * Automatic payments. A payer saves one card on Stripe's own page; only Stripe's references to it are stored here.
 * Each workspace has at most one automatic payer. Every unpaid lesson is charged on its own,
 * AUTO_PAY_LEAD_HOURS before its payment deadline, at the price and time it has at that moment: an edited lesson
 * is charged as edited, a cancelled one is never charged, and a lesson cancelled after payment is refunded by the
 * ordinary cancellation rules. Nothing is taken for lessons further ahead.
 */
type CardRow = typeof savedCards.$inferSelect;
type ChargeRow = typeof autoCharges.$inferSelect;
const cardName = (card: Pick<CardRow, 'brand' | 'last4'>) => `${card.brand[0]?.toUpperCase() ?? ''}${card.brand.slice(1)} card ending ${card.last4}`;
const when = (date: Date, timezone: string | null) => new Intl.DateTimeFormat('en-GB', { timeZone: timezone || settings.DEFAULT_TIMEZONE, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }).format(date);
const deadline = (booking: BookingRow) => new Date(booking.startAt.getTime() - booking.policySnapshot.unpaidExpiryHours * HOUR);
/** An unpaid lesson inside its automatic-payment window: from the lead time until the payment deadline. */
function isDue(booking: BookingRow, now: Date) {
  const at = autoPayAt(booking, settings.AUTO_PAY_LEAD_HOURS);
  return booking.status === 'awaiting_payment' && booking.priceMinor !== null && !!at && now >= at && now < deadline(booking);
}
/** Adults pay automatically: a parent, or a student old enough to pay for themselves. */
const mayHoldCard = (user: User) => (user.role === 'parent' || user.role === 'student') && !isMinor(user, settings.ADULT_AGE, new Date(), settings.DEFAULT_TIMEZONE);
async function canPay(user: User, pairId: string, database: Db) {
  try { await mayPayFor(user, pairId, database); return true; } catch (error) { if (!(error instanceof HttpError)) throw error; return false; }
}
async function payable(user: User, database: Db = db) {
  const result = [];
  for (const pair of await accessiblePairs(user, database)) if (await canPay(user, pair.id, database)) result.push(pair);
  return result;
}
const queueRemoval = async (tx: Db, paymentMethod: string) => { if (!isSimulatedCard(paymentMethod)) await tx.insert(cardRemovals).values({ stripePaymentMethodId: paymentMethod }).onConflictDoNothing(); };

export async function autoPayStatus(user: User) {
  if (!mayHoldCard(user)) return { card: null, eligible: false, workspaces: [] };
  const [card] = await db.select().from(savedCards).where(eq(savedCards.userId, user.id)), list = await payable(user);
  if (!list.length) return { card: card ? cardDto(card) : null, eligible: true, workspaces: [] };
  const payers = await db.select({ pairId: autoPayers.pairId, payerId: autoPayers.payerId, name: users.name }).from(autoPayers).innerJoin(users, eq(users.id, autoPayers.payerId)).where(inArray(autoPayers.pairId, list.map(p => p.id)));
  const people = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, list.flatMap(p => [p.studentId, p.tutorId])));
  const name = (userId: string) => people.find(p => p.id === userId)?.name ?? '';
  return { card: card ? cardDto(card) : null, eligible: true, workspaces: list.map(pair => {
    const payer = payers.find(p => p.pairId === pair.id);
    return { pairId: pair.id, studentName: name(pair.studentId), tutorName: name(pair.tutorId), enabled: payer?.payerId === user.id, otherPayer: payer && payer.payerId !== user.id ? payer.name : null };
  }) };
}
const cardDto = (card: CardRow) => ({ brand: card.brand, last4: card.last4, expMonth: card.expMonth, expYear: card.expYear, simulated: isSimulatedCard(card.stripePaymentMethodId) });

/** Sends the payer to Stripe's page to enter a card. Nothing is saved here until Stripe reports the card. */
export async function startCardSetup(user: User, now = new Date(), gateway: PaymentGateway = paymentGateway) {
  if (!mayHoldCard(user)) fail(403, user.role === 'student' ? 'Your parent sets up automatic payments' : 'Only a student or parent can save a card');
  if (!(await payable(user)).length) fail(409, 'There are no lessons for you to pay for yet');
  const [existing] = await db.select().from(savedCards).where(eq(savedCards.userId, user.id)), back = `${settings.APP_URL}/settings`;
  if ((settings.PAYMENT_MODE === 'simulated') && gateway === paymentGateway) {
    await db.transaction(tx => saveCard(tx, user.id, { customer: `cus_simulated_${user.id}`, paymentMethod: `pm_simulated_${randomUUID()}`, brand: 'test', last4: '0000', expMonth: 12, expYear: now.getUTCFullYear() + 5 }, now));
    return { url: `${back}?card=saved` };
  }
  const checkoutId = randomUUID(), metadata = { checkout_id: checkoutId, payer_id: user.id, purpose: 'saved_card' };
  // A replacement card joins the payer's existing Stripe customer.
  const request: Stripe.Checkout.SessionCreateParams = { mode: 'setup', allowed_payment_method_types: ['card'], currency: settings.CURRENCY.toLowerCase(), client_reference_id: user.id, metadata, setup_intent_data: { metadata },
    ...(existing && !isSimulatedCard(existing.stripePaymentMethodId) ? { customer: existing.stripeCustomerId } : { customer_creation: 'always', customer_email: user.email }),
    success_url: `${back}?card=saved`, cancel_url: `${back}?card=cancelled` };
  await db.insert(checkouts).values({ id: checkoutId, payerId: user.id, payerName: user.name, vatMinor: 0, request, createdAt: now });
  const session = await gateway.createCheckout(request, `checkout-${checkoutId}`);
  await db.update(checkouts).set({ stripeId: session.id, status: 'open' }).where(eq(checkouts.id, checkoutId));
  if (!session.url) fail(502, 'The payment provider did not return a page. Please try again.');
  return { url: session.url! };
}
/** Stores the card Stripe reports for a payer, replacing an earlier one. A first card pays every workspace nobody else pays for. */
export async function saveCard(tx: Db, payerId: string | null, card: SavedCard, now: Date) {
  const [row] = payerId ? await tx.select().from(users).where(eq(users.id, payerId)).for('update') : [];
  const payer = row && safeUser(row);
  if (!payer || payer.status !== 'active' || !mayHoldCard(payer)) return queueRemoval(tx, card.paymentMethod);
  const [previous] = await tx.select().from(savedCards).where(eq(savedCards.userId, payer.id));
  if (previous && previous.stripePaymentMethodId !== card.paymentMethod) await queueRemoval(tx, previous.stripePaymentMethodId);
  const details = { stripeCustomerId: card.customer, stripePaymentMethodId: card.paymentMethod, brand: card.brand, last4: card.last4, expMonth: card.expMonth, expYear: card.expYear, consentedAt: now };
  await tx.insert(savedCards).values({ userId: payer.id, ...details }).onConflictDoUpdate({ target: savedCards.userId, set: details });
  if (!previous) for (const pair of await payable(payer, tx)) await tx.insert(autoPayers).values({ pairId: pair.id, payerId: payer.id }).onConflictDoNothing();
  await queueEmail(payer.id, 'card_saved', { title: 'Card saved for automatic payments', body: `Your ${cardName(card)} is saved with our payment provider, Stripe. Lessons you pay for are charged to it automatically, ${settings.UNPAID_EXPIRY_HOURS + settings.AUTO_PAY_LEAD_HOURS} hours before each lesson starts.\n\nYou can switch automatic payments off or remove the card at any time in Settings.`,
    actionLabel: 'Open settings', actionUrl: `${settings.APP_URL}/settings`, note: 'If you did not save this card, remove it in Settings and contact us.' }, { category: 'booking' }, tx);
}
/** Forgets a payer's card and stops their automatic payments; the worker then removes the card at Stripe. */
export async function forgetCard(tx: Db, userId: string) {
  const [card] = await tx.select().from(savedCards).where(eq(savedCards.userId, userId)).for('update');
  if (card) await queueRemoval(tx, card.stripePaymentMethodId);
  await tx.delete(autoPayers).where(eq(autoPayers.payerId, userId));
  await tx.delete(savedCards).where(eq(savedCards.userId, userId));
}
export async function setAutoPay(user: User, pairId: string, enabled: boolean) {
  return db.transaction(async tx => {
    if (!enabled) { await tx.delete(autoPayers).where(and(eq(autoPayers.pairId, pairId), eq(autoPayers.payerId, user.id))); return { ok: true }; }
    if (!mayHoldCard(user)) fail(403, 'Only an adult student or a parent can pay automatically');
    await mayPayFor(user, pairId, tx);
    const [card] = await tx.select({ id: savedCards.userId }).from(savedCards).where(eq(savedCards.userId, user.id));
    if (!card) fail(409, 'Save a card first');
    const [current] = await tx.select().from(autoPayers).where(eq(autoPayers.pairId, pairId)).for('update');
    if (current && current.payerId !== user.id) {
      const [other] = await tx.select().from(users).where(eq(users.id, current.payerId));
      if (other && await canPay(safeUser(other), pairId, tx)) fail(409, `${other.name} already pays for these lessons automatically`);
    }
    await tx.insert(autoPayers).values({ pairId, payerId: user.id }).onConflictDoUpdate({ target: autoPayers.pairId, set: { payerId: user.id } });
    return { ok: true };
  });
}
/** What the booking page says about automatic payment of an unpaid lesson; null when it is paid by hand. */
export async function bookingAutoPay(booking: BookingRow, database: Db = db) {
  const at = autoPayAt(booking, settings.AUTO_PAY_LEAD_HOURS);
  if (booking.status !== 'awaiting_payment' || booking.priceMinor === null || !at) return null;
  const [auto] = await database.select({ name: users.name, method: savedCards.stripePaymentMethodId }).from(autoPayers).innerJoin(users, eq(users.id, autoPayers.payerId)).innerJoin(savedCards, eq(savedCards.userId, autoPayers.payerId)).where(eq(autoPayers.pairId, booking.pairId));
  if (!auto) return null;
  const tried = await database.select({ status: autoCharges.status }).from(autoCharges).where(and(eq(autoCharges.bookingId, booking.id), eq(autoCharges.stripePaymentMethodId, auto.method), eq(autoCharges.amountMinor, booking.priceMinor)));
  return { payer: auto.name, at: at.toISOString(), failed: tried.some(charge => charge.status !== 'pending') };
}

/** Worker job: pays due lessons from saved cards and finishes any charge an earlier run left open. */
export async function processAutoPayments(now = new Date(), gateway: PaymentGateway = paymentGateway) {
  let failures = 0;
  const attempt = async (work: () => Promise<unknown>, context: Record<string, string>) => { try { await work(); } catch { failures++; log('worker', 'Automatic payment will retry', context); } };
  for (const charge of await db.select().from(autoCharges).where(eq(autoCharges.status, 'pending'))) await attempt(() => runCharge(charge, now, gateway), { chargeId: charge.id });
  const unpaid = await db.select({ booking: bookings }).from(bookings).innerJoin(autoPayers, eq(autoPayers.pairId, bookings.pairId)).where(eq(bookings.status, 'awaiting_payment'));
  for (const { booking } of unpaid) if (isDue(booking, now)) await attempt(async () => { const charge = await openCharge(booking.id, now, gateway); if (charge) await runCharge(charge, now, gateway); }, { bookingId: booking.id });
  if (failures) throw new Error(`${failures} automatic payments need retrying`);
}
/** Closes a payment page the payer left open, so the lesson cannot be paid twice. Null when a payment there has just completed. */
async function closePages(bookingId: string, gateway: PaymentGateway) {
  const closed: string[] = [];
  for (const checkout of await db.select().from(checkouts).where(and(eq(checkouts.bookingId, bookingId), inArray(checkouts.status, ['pending', 'open'])))) {
    if (checkout.stripeId) { await gateway.expireCheckout(checkout.stripeId); if ((await gateway.checkout(checkout.stripeId)).status === 'complete') return null; }
    closed.push(checkout.id);
  }
  return closed;
}
/** Marks the closed pages expired; false when the payer opened another one meanwhile. */
async function pagesClosed(tx: Db, bookingId: string, closed: string[]) {
  const pages = await tx.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.bookingId, bookingId), inArray(checkouts.status, ['pending', 'open'])));
  if (pages.some(page => !closed.includes(page.id))) return false;
  if (pages.length) await tx.update(checkouts).set({ status: 'expired' }).where(inArray(checkouts.id, pages.map(page => page.id)));
  return true;
}
const attempt = (booking: BookingRow, payer: typeof users.$inferSelect | User, card: CardRow, now: Date) => ({ bookingId: booking.id, payerId: payer.id, payerName: payer.name, payerEmail: payer.email, amountMinor: booking.priceMinor!,
  vatMinor: settings.VAT_REGISTERED ? Math.round(booking.priceMinor! * settings.VAT_RATE / (100 + settings.VAT_RATE)) : 0, stripeCustomerId: card.stripeCustomerId, stripePaymentMethodId: card.stripePaymentMethodId, createdAt: now });
/**
 * The payer confirms a lesson themselves and pays with their saved card instead of typing a card in. This is how a
 * short-notice lesson is paid: it is never charged without this confirmation, and the payer may decline it instead.
 */
export async function payWithSavedCard(user: User, bookingId: string, acceptTerms: boolean, now = new Date(), gateway: PaymentGateway = paymentGateway) {
  const closed = await closePages(bookingId, gateway); if (!closed) return fail(409, 'A payment for this lesson is being confirmed. Refresh this booking.');
  const charge = await db.transaction(async tx => {
    const { pair } = await bookingAccess(user, bookingId, tx); await lockTutor(tx, pair.tutorId);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
    if (!booking || booking.status !== 'awaiting_payment' || booking.priceMinor === null) return fail(409, 'This booking is not awaiting payment');
    await mayPay(user, booking, tx);
    if (now >= deadline(booking)) fail(409, 'The payment deadline has passed');
    if (!acceptTerms) fail(400, 'Please accept the Terms of Service');
    if (booking.priceMinor === 0) fail(400, 'This lesson is free: confirm it without a payment');
    const [card] = await tx.select().from(savedCards).where(eq(savedCards.userId, user.id)); if (!card) return fail(409, 'Save a card in Settings first');
    const [pending] = await tx.select({ id: autoCharges.id }).from(autoCharges).where(and(eq(autoCharges.bookingId, booking.id), eq(autoCharges.status, 'pending')));
    if (pending || !await pagesClosed(tx, booking.id, closed)) fail(409, 'A payment for this lesson is already in progress. Refresh this booking in a moment.');
    await tx.update(bookings).set({ termsAcceptedAt: now }).where(eq(bookings.id, booking.id));
    return (await tx.insert(autoCharges).values(attempt(booking, user, card, now)).returning())[0]!;
  });
  // The payer is waiting for the answer, so a refusal is shown to them now and not emailed.
  await runCharge(charge, now, gateway, false);
  const [done] = await db.select().from(autoCharges).where(eq(autoCharges.id, charge.id));
  if (done?.status === 'failed') fail(402, `Your saved card could not be charged: ${declines[done.failure ?? ''] ?? 'the card was declined'}. You can pay with a different card instead.`);
  return { confirmed: done?.status === 'succeeded' };
}
/** The viewer's own saved card, for offering one-step payment on a lesson they may pay for. */
export async function ownCard(user: User, booking: BookingRow) {
  if (booking.status !== 'awaiting_payment' || !mayHoldCard(user) || !await canPay(user, booking.pairId, db)) return null;
  const [card] = await db.select().from(savedCards).where(eq(savedCards.userId, user.id));
  return card ? cardDto(card) : null;
}
/** Records the intention to charge before Stripe hears of it. One automatic attempt is made per lesson, card and amount. */
async function openCharge(bookingId: string, now: Date, gateway: PaymentGateway) {
  const closed = await closePages(bookingId, gateway); if (!closed) return null;
  return db.transaction(async tx => {
    const [initial] = await tx.select({ tutorId: bookings.tutorId }).from(bookings).where(eq(bookings.id, bookingId)); if (!initial) return null;
    await lockTutor(tx, initial.tutorId);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
    if (!booking || booking.priceMinor === null || !isDue(booking, now)) return null;
    const [auto] = await tx.select().from(autoPayers).where(eq(autoPayers.pairId, booking.pairId)).for('update'); if (!auto) return null;
    const [payer] = await tx.select().from(users).where(eq(users.id, auto.payerId)), [card] = await tx.select().from(savedCards).where(eq(savedCards.userId, auto.payerId));
    // A payer who may no longer pay here (an unlinked parent, a disabled account) stops paying automatically.
    if (!payer || !card || !await canPay(safeUser(payer), booking.pairId, tx)) { await tx.delete(autoPayers).where(eq(autoPayers.pairId, booking.pairId)); return null; }
    if (!await pagesClosed(tx, booking.id, closed)) return null; // The payer has just opened the payment page; look again next run.
    const [tried] = await tx.select({ id: autoCharges.id }).from(autoCharges).where(and(eq(autoCharges.bookingId, booking.id), eq(autoCharges.stripePaymentMethodId, card.stripePaymentMethodId), eq(autoCharges.amountMinor, booking.priceMinor)));
    if (tried) return null;
    if (booking.priceMinor === 0) {
      await tx.update(bookings).set({ status: 'confirmed', paidBy: payer.id, termsAcceptedAt: now }).where(eq(bookings.id, booking.id));
      await bookingNotice(tx, booking, 'Lesson confirmed', 'This lesson is free and was confirmed automatically.'); return null;
    }
    return (await tx.insert(autoCharges).values(attempt(booking, payer, card, now)).returning())[0]!;
  });
}
/** Takes an open charge, or withdraws it when its lesson has meanwhile been cancelled, paid, repriced or passed its deadline. */
async function runCharge(charge: ChargeRow, now: Date, gateway: PaymentGateway, notify = true) {
  const provider = isSimulatedCard(charge.stripePaymentMethodId) ? simulatedPaymentGateway : gateway;
  const [booking] = charge.bookingId ? await db.select().from(bookings).where(eq(bookings.id, charge.bookingId)) : [];
  // An attempt exists only because its window opened or the payer asked for it; it stays wanted while the lesson is payable at that price.
  const wanted = !!booking && booking.status === 'awaiting_payment' && booking.priceMinor === charge.amountMinor && now < deadline(booking);
  let intent = charge.stripePaymentIntent;
  if (!intent) {
    // Nothing has been taken yet, so a charge that is no longer wanted simply ends here.
    if (!wanted) return finishCharge(charge, { status: 'failed', reason: 'abandoned' }, null, now, notify);
    intent = await provider.createCharge({ amount: charge.amountMinor, currency: settings.CURRENCY.toLowerCase(), customer: charge.stripeCustomerId, payment_method: charge.stripePaymentMethodId, allowed_payment_method_types: ['card'],
      description: `${booking.durationMin}-minute lesson · ${booking.startAt.toISOString()}`, metadata: { booking_id: booking.id, auto_charge_id: charge.id, payer_id: charge.payerId ?? '' } }, `auto-charge-${charge.id}`);
    await db.update(autoCharges).set({ stripePaymentIntent: intent }).where(eq(autoCharges.id, charge.id));
  }
  const result = wanted ? await provider.confirmCharge(intent, `auto-confirm-${charge.id}`) : await provider.abandonCharge(intent);
  if (result.status === 'processing') return; // The next run reads the outcome.
  await finishCharge({ ...charge, stripePaymentIntent: intent }, result, result.status === 'succeeded' ? await provider.receipt(intent) : null, now, notify);
}
const declines: Record<string, string> = { authentication_required: 'your bank needs you to approve the payment yourself', expired_card: 'the card has expired', insufficient_funds: 'the card did not have enough funds' };
async function finishCharge(charge: ChargeRow, result: Charge, receipt: string | null, now: Date, notify: boolean) {
  await db.transaction(async tx => {
    const [initial] = charge.bookingId ? await tx.select({ tutorId: bookings.tutorId }).from(bookings).where(eq(bookings.id, charge.bookingId)) : [];
    if (initial) await lockTutor(tx, initial.tutorId);
    const [booking] = initial ? await tx.select().from(bookings).where(eq(bookings.id, charge.bookingId!)).for('update') : [];
    const [closed] = await tx.update(autoCharges).set({ status: result.status === 'succeeded' ? 'succeeded' : 'failed', failure: result.reason ?? null }).where(and(eq(autoCharges.id, charge.id), eq(autoCharges.status, 'pending'))).returning();
    if (!closed) return; // Another worker finished this charge.
    if (result.status !== 'succeeded') {
      if (!notify || result.reason === 'abandoned' || booking?.status !== 'awaiting_payment' || !charge.payerId) return;
      const [payer] = await tx.select({ timezone: users.timezone }).from(users).where(eq(users.id, charge.payerId));
      await queueEmail(charge.payerId, 'auto_payment_failed', { title: 'Automatic payment did not go through', body: `We could not take ${money(charge.amountMinor)} from your saved card for the lesson on ${when(booking.startAt, payer?.timezone ?? null)}: ${declines[result.reason ?? ''] ?? 'the card was declined'}.\n\nPlease pay by ${when(deadline(booking), payer?.timezone ?? null)} to keep the lesson. We will not try this card again for this lesson.`,
        actionLabel: 'Pay for this lesson', actionUrl: `${settings.APP_URL}/bookings/${booking.id}/payment` }, { category: 'booking' }, tx);
      return;
    }
    const [payment] = await tx.insert(payments).values({ bookingId: charge.bookingId, payerName: charge.payerName, payerEmail: charge.payerEmail, amountMinor: charge.amountMinor, vatMinor: charge.vatMinor, currency: settings.CURRENCY, stripePaymentIntent: charge.stripePaymentIntent!, receiptUrl: receipt, paidAt: now }).onConflictDoNothing().returning();
    if (!payment) return;
    // The saved-card consent covers the Terms for each lesson it pays, so the lesson records acceptance at payment.
    await confirmFromPayment(tx, booking, charge.payerId, payment, now, { termsAcceptedAt: now }, isSimulatedPayment(payment.stripePaymentIntent) ? 'Test payment approved with the saved test card. Your lesson is confirmed. No money was charged.' : 'Paid with the saved card. Your lesson is confirmed.');
    await queueReceipt(tx, payment, charge.payerName, receipt);
  });
}
/** Worker job: removes forgotten cards at Stripe. A failure leaves the row for the next run. */
export async function removeCards(gateway: PaymentGateway = paymentGateway) {
  for (const { stripePaymentMethodId } of await db.select().from(cardRemovals)) { await gateway.removeCard(stripePaymentMethodId); await db.delete(cardRemovals).where(eq(cardRemovals.stripePaymentMethodId, stripePaymentMethodId)); }
}

export async function autoPayRoutes(app: FastifyInstance, gateway: PaymentGateway = paymentGateway) {
  app.get('/api/auto-pay', async req => autoPayStatus(req.user));
  app.post('/api/auto-pay/card', async req => { cardSetupSchema.parse(req.body); return startCardSetup(req.user, new Date(), gateway); });
  app.delete('/api/auto-pay/card', async req => { await db.transaction(tx => forgetCard(tx, req.user.id)); return { ok: true }; });
  app.post('/api/bookings/:id/pay-saved', async req => payWithSavedCard(req.user, id.parse((req.params as { id: string }).id), checkoutSchema.parse(req.body).acceptTerms, new Date(), gateway));
  app.put('/api/pairs/:id/auto-pay', async req => setAutoPay(req.user, id.parse((req.params as { id: string }).id), autoPaySwitchSchema.parse(req.body).enabled));
}
