import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type Stripe from 'stripe';
import { money, type User } from '@lessonboard/shared';
import { HOUR } from '@lessonboard/shared/policy';
import { db, type Db } from './db.js';
import { autoCharges, bookings, checkouts, payments, refunds, users, webhookEvents } from './schema.js';
import { bookingAccess, mayPay, queueRefund, type BookingRow } from './booking-service.js';
import { saveCard } from './auto-pay.js';
import { fail } from './access.js';
import { settings } from './config.js';
import { lockTutor } from './timetable.js';
import { isSimulatedPayment, paymentGateway, simulatedPaymentGateway, type PaymentGateway } from './stripe.js';
import { bookingNotice } from './notifications.js';
import { queueAddress } from './email.js';
import { safeUser } from './auth.js';
import { log } from './logging.js';
import { settleInvoicePayment } from './invoices.js';

export async function createCheckout(user: User, bookingId: string, acceptTerms: boolean, now = new Date(), gateway: PaymentGateway = paymentGateway) {
  const automatic = (settings.PAYMENT_MODE === 'simulated') && gateway === paymentGateway;
  const checkout = await db.transaction(async tx => {
    const { pair } = await bookingAccess(user, bookingId, tx); await lockTutor(tx, pair.tutorId);
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).for('update');
    if (booking && automatic && booking.status === 'confirmed' && booking.paidBy === user.id && booking.stripeCheckoutId?.startsWith('cs_simulated_')) {
      await mayPay(user, booking, tx);
      const [paid] = await tx.select().from(checkouts).where(and(eq(checkouts.bookingId, booking.id), eq(checkouts.stripeId, booking.stripeCheckoutId)));
      if (paid) return paid;
    }
    if (!booking || booking.status !== 'awaiting_payment' || booking.priceMinor === null) return fail(409, 'This booking is not awaiting payment');
    await mayPay(user, booking, tx);
    if (now.getTime() >= booking.startAt.getTime() - booking.policySnapshot.unpaidExpiryHours * HOUR) fail(409, 'The payment deadline has passed');
    if (!acceptTerms) fail(400, 'Please accept the Terms of Service');
    const [charging] = await tx.select({ id: autoCharges.id }).from(autoCharges).where(and(eq(autoCharges.bookingId, bookingId), eq(autoCharges.status, 'pending')));
    if (charging) fail(409, 'An automatic payment for this lesson is in progress. Refresh this booking in a moment.');
    // Free lessons confirm here with the same payer, deadline and terms checks, and never reach Stripe.
    if (booking.priceMinor === 0) {
      await tx.update(bookings).set({ status: 'confirmed', paidBy: user.id, termsAcceptedAt: now }).where(eq(bookings.id, bookingId));
      await bookingNotice(tx, booking, 'Lesson confirmed', 'This lesson is free. No payment is needed.');
      return null;
    }
    const [existing] = await tx.select().from(checkouts).where(and(eq(checkouts.bookingId, bookingId), inArray(checkouts.status, ['pending', 'open'])));
    if (existing) { if (existing.payerId !== user.id) fail(409, 'Another payer already has an open checkout. Contact your tutor if they cannot finish it.'); return existing; }
    const checkoutId = randomUUID(), metadata = { booking_id: booking.id, checkout_id: checkoutId, payer_id: user.id };
    const [created] = await tx.insert(checkouts).values({ id: checkoutId, bookingId, payerId: user.id, payerName: user.name,
      vatMinor: settings.VAT_REGISTERED ? Math.round(booking.priceMinor * settings.VAT_RATE / (100 + settings.VAT_RATE)) : 0,
      request: { mode: 'payment', allowed_payment_method_types: ['card'], customer_creation: 'always', customer_email: user.email,
        client_reference_id: booking.id, metadata, payment_intent_data: { metadata },
        line_items: [{ quantity: 1, price_data: { currency: settings.CURRENCY.toLowerCase(), unit_amount: booking.priceMinor, product_data: { name: `${booking.durationMin}-minute lesson · ${booking.startAt.toISOString()}` } } }],
        success_url: `${settings.APP_URL}/bookings/${booking.id}/payment/success`, cancel_url: `${settings.APP_URL}/bookings/${booking.id}/payment/cancelled`,
      }, createdAt: now }).returning();
    await tx.update(bookings).set({ termsAcceptedAt: now }).where(eq(bookings.id, bookingId));
    return created!;
  });
  if (!checkout) return { url: `${settings.APP_URL}/bookings/${bookingId}/payment/success` };
  if (automatic) {
    if (checkout.stripeId && !checkout.stripeId.startsWith('cs_simulated_')) fail(409, 'This booking already has a Stripe checkout. Use a new booking for automatic payment testing.');
    const price = checkout.request.line_items![0]!.price_data!;
    const session = { id: `cs_simulated_${checkout.id}`, object: 'checkout.session', status: 'complete', payment_status: 'paid', payment_intent: `pi_simulated_${checkout.id}`, amount_total: price.unit_amount, currency: price.currency, metadata: checkout.request.metadata } as Stripe.Checkout.Session;
    await processPaymentEvent({ id: `evt_simulated_${checkout.id}`, type: 'checkout.session.completed', created: Math.floor(now.getTime() / 1000), data: { object: session } } as Stripe.Event, now, simulatedPaymentGateway);
    return { url: checkout.request.success_url! };
  }
  // The provider key and parameters survive both a network timeout and a process restart.
  const session = checkout.stripeId ? await gateway.checkout(checkout.stripeId) : await gateway.createCheckout(checkout.request, `checkout-${checkout.id}`);
  await db.update(checkouts).set({ stripeId: session.id, status: session.status === 'expired' ? 'expired' : session.status === 'complete' ? 'complete' : 'open' }).where(and(eq(checkouts.id, checkout.id), inArray(checkouts.status, ['pending', 'open'])));
  await db.update(bookings).set({ stripeCheckoutId: session.id }).where(eq(bookings.id, bookingId));
  if (session.status !== 'open' || !session.url) fail(409, session.status === 'complete' ? 'Payment is being confirmed. Refresh this booking.' : 'That checkout expired. Choose Confirm and pay again.');
  return { url: session.url };
}

const providerId = (value: string | { id: string } | null) => typeof value === 'string' ? value : value?.id;
export async function reconcileRefund(database: Db, refund: Stripe.Refund) {
  const intent = providerId(refund.payment_intent); if (!intent) return;
  const [payment] = await database.select().from(payments).where(eq(payments.stripePaymentIntent, intent)).for('update');
  if (!payment) throw new Error('Payment has not arrived yet; retry this refund event');
  const [known] = await database.select().from(refunds).where(eq(refunds.stripeRefundId, refund.id));
  const localId = refund.metadata?.refund_id;
  const [queued] = localId ? await database.select().from(refunds).where(and(eq(refunds.id, localId), eq(refunds.paymentId, payment.id))) : [];
  const status = refund.status === 'succeeded' ? 'succeeded' : refund.status === 'failed' || refund.status === 'canceled' ? 'failed' : 'processing';
  const prior = known ?? queued;
  if (prior) await database.update(refunds).set({ stripeRefundId: refund.id, status, amountMinor: refund.amount }).where(eq(refunds.id, prior.id));
  else await database.insert(refunds).values({ paymentId: payment.id, stripeRefundId: refund.id, amountMinor: refund.amount, status, reason: 'manual', idempotencyKey: `stripe-${refund.id}` });
  if (status === 'succeeded' && prior?.status !== 'succeeded') await queueAddress(payment.payerEmail, 'refund_issued', isSimulatedPayment(intent)
    ? { title: 'Test refund completed', body: `A simulated refund of ${money(refund.amount)} has completed. No money was moved.`, name: payment.payerName }
    : { title: 'Refund issued', body: `We’ve refunded ${money(refund.amount)} to your original payment method.`, note: 'Refunds usually reach your account within 5–10 working days; your bank decides exactly when.', name: payment.payerName }, database);
  if (status === 'failed' && prior?.status !== 'failed') await queueAddress(settings.CONTACT_EMAIL, 'refund_failed', { title: 'A refund needs attention', body: `Refund ${refund.id} of ${money(refund.amount)} to ${payment.payerName} (${payment.payerEmail}) failed at Stripe.\n\nReview the payment in Stripe and contact the payer before trying again.`, actionLabel: 'Open Stripe', actionUrl: 'https://dashboard.stripe.com/payments' }, database);
}

/** Confirms a lesson from its recorded payment while the payer, price and deadline all still hold; otherwise queues a full refund. */
export async function confirmFromPayment(tx: Db, booking: BookingRow | undefined, payerId: string | null, payment: typeof payments.$inferSelect, now: Date, set: Partial<typeof bookings.$inferInsert>, notice: string) {
  const [payer] = payerId ? await tx.select().from(users).where(eq(users.id, payerId)) : [];
  let allowed = !!booking && !!payer;
  if (booking && payer) { try { await mayPay(safeUser(payer), booking, tx); } catch { allowed = false; } }
  // The amount must match the booking's current price: the tutor may have edited the offer since the payment began.
  if (booking?.status === 'awaiting_payment' && allowed && booking.priceMinor === payment.amountMinor && now.getTime() < booking.startAt.getTime() - booking.policySnapshot.unpaidExpiryHours * HOUR) {
    await tx.update(bookings).set({ status: 'confirmed', paidBy: payerId, ...set }).where(eq(bookings.id, booking.id));
    await bookingNotice(tx, booking, 'Lesson confirmed', notice); return true;
  }
  await queueRefund(tx, payment, 'policy'); return false;
}
export async function queueReceipt(tx: Db, payment: typeof payments.$inferSelect, payerName: string, receipt: string | null) {
  const vat = payment.vatMinor ? ` Includes ${settings.TAX_LABEL} ${money(payment.vatMinor)}; ${settings.TAX_LABEL} number ${settings.VAT_NUMBER}.` : '';
  const simulated = isSimulatedPayment(payment.stripePaymentIntent), seller = `${settings.BUSINESS_NAME}${settings.TRADING_NAME && settings.TRADING_NAME !== settings.BUSINESS_NAME ? ` trading as ${settings.TRADING_NAME}` : ''}`;
  await queueAddress(payment.payerEmail, 'payment_receipt', { title: simulated ? 'Test payment confirmation' : 'Payment received', name: payerName,
    body: `${simulated ? 'SIMULATED PAYMENT: no money was charged.\n\n' : ''}We’ve received your payment of ${money(payment.amountMinor)}. Thank you.${vat}`,
    note: `Payment reference: ${payment.id}\n${seller}\n${settings.BUSINESS_ADDRESS}`, ...(receipt ? { actionLabel: 'View receipt', actionUrl: receipt } : {}) }, tx);
}

export async function processPaymentEvent(event: Stripe.Event, now = new Date(), gateway: PaymentGateway = paymentGateway) {
  // Fetch provider details before taking database locks. A failure leaves the event retryable.
  const session = event.type.startsWith('checkout.session.') ? event.data.object as Stripe.Checkout.Session : undefined;
  const paid = session?.payment_status === 'paid' && ['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type);
  const intent = session ? providerId(session.payment_intent) : undefined;
  const receipt = paid && intent ? await gateway.receipt(intent) : null;
  // A finished card-setup checkout carries no payment: it reports the card Stripe now holds for the payer.
  const setup = session?.mode === 'setup' && event.type === 'checkout.session.completed' ? providerId(session.setup_intent) : undefined;
  const card = setup ? await gateway.savedCard(setup) : null;
  const charge = event.type === 'charge.refunded' ? event.data.object as Stripe.Charge : undefined;
  const chargeIntent = charge && providerId(charge.payment_intent);
  const providerRefunds = chargeIntent ? await gateway.refunds(chargeIntent) : [];
  return db.transaction(async tx => {
    const inserted = await tx.insert(webhookEvents).values({ id: event.id, type: event.type }).onConflictDoNothing().returning();
    if (!inserted.length) return { duplicate: true };
    if (session) {
      const checkoutId = session.metadata?.checkout_id;
      if (!checkoutId) return { ignored: true };
      const [checkout] = await tx.select().from(checkouts).where(eq(checkouts.id, checkoutId));
      if (!checkout) return { ignored: true };
      if (checkout.stripeId && checkout.stripeId !== session.id) throw new Error('Checkout identifier mismatch');
      const [initial] = checkout.bookingId ? await tx.select().from(bookings).where(eq(bookings.id, checkout.bookingId)) : [];
      if (initial) await lockTutor(tx, initial.tutorId);
      const [booking] = initial ? await tx.select().from(bookings).where(eq(bookings.id, initial.id)).for('update') : [];
      if (card) {
        await tx.update(checkouts).set({ status: 'complete', stripeId: session.id }).where(eq(checkouts.id, checkout.id));
        await saveCard(tx, checkout.payerId, card, now);
      }
      if (event.type === 'checkout.session.expired') {
        await tx.update(checkouts).set({ status: 'expired', stripeId: session.id }).where(and(eq(checkouts.id, checkout.id), inArray(checkouts.status, ['pending', 'open'])));
        if (booking?.status === 'awaiting_payment' && now.getTime() >= booking.startAt.getTime() - booking.policySnapshot.unpaidExpiryHours * HOUR) {
          await tx.update(bookings).set({ status: 'expired' }).where(eq(bookings.id, booking.id));
          await bookingNotice(tx, booking, 'Lesson offer expired', 'The payment deadline passed and the time is available again.');
        }
      }
      if (paid && intent && session.amount_total !== null && session.currency) {
        await tx.update(checkouts).set({ status: 'complete', stripeId: session.id }).where(eq(checkouts.id, checkout.id));
        const [payment] = await tx.insert(payments).values({ bookingId: checkout.bookingId, invoiceId: checkout.invoiceId, payerName: checkout.payerName, payerEmail: checkout.request.customer_email!, amountMinor: session.amount_total,
          vatMinor: checkout.vatMinor, currency: session.currency.toUpperCase(), stripePaymentIntent: intent, receiptUrl: receipt, paidAt: new Date(event.created * 1000) }).onConflictDoNothing().returning();
        if (!payment) return { duplicate: true };
        if (checkout.invoiceId) await settleInvoicePayment(tx, checkout, payment, new Date(event.created * 1000));
        else {
          const expected = checkout.request.line_items?.[0]?.price_data, charged = expected?.unit_amount === session.amount_total && expected.currency === session.currency;
          const confirmed = await confirmFromPayment(tx, charged ? booking : undefined, checkout.payerId, payment, now, { stripeCheckoutId: session.id }, isSimulatedPayment(intent) ? 'Test payment approved. Your lesson is confirmed. No money was charged.' : 'Payment received. Your lesson is confirmed.');
          if (!confirmed && booking?.status === 'awaiting_payment') {
            await tx.update(bookings).set({ status: 'expired' }).where(eq(bookings.id, booking.id));
            await bookingNotice(tx, booking, 'Payment is being refunded', 'This lesson could not be confirmed. A full refund has been queued.');
          }
        }
        await queueReceipt(tx, payment, checkout.payerName, receipt);
      }
    }
    for (const refund of providerRefunds) await reconcileRefund(tx, refund);
    if (['refund.created', 'refund.updated', 'refund.failed'].includes(event.type)) await reconcileRefund(tx, event.data.object as Stripe.Refund);
    return { ok: true };
  });
}

export async function processRefunds(gateway: PaymentGateway = paymentGateway) {
  const pending = await db.select().from(refunds).where(inArray(refunds.status, ['pending', 'processing']));
  let failures = 0;
  for (const item of pending) try { await db.transaction(async tx => {
    // Serialise with charge.refunded and other workers using the payment row.
    const [payment] = await tx.select().from(payments).where(eq(payments.id, item.paymentId)).for('update'); if (!payment) return;
    const provider = isSimulatedPayment(payment.stripePaymentIntent) ? simulatedPaymentGateway : gateway;
    const [current] = await tx.select().from(refunds).where(eq(refunds.id, item.id)); if (!current || !['pending', 'processing'].includes(current.status)) return;
    if (current.stripeRefundId) { for (const refund of await provider.refunds(payment.stripePaymentIntent)) await reconcileRefund(tx, refund); }
    else {
      // Reconcile a Dashboard refund which may have arrived before its webhook.
      for (const refund of await provider.refunds(payment.stripePaymentIntent)) await reconcileRefund(tx, refund);
      const [refreshed] = await tx.select().from(refunds).where(eq(refunds.id, item.id)); if (refreshed?.stripeRefundId) return;
      const [sum] = await tx.select({ total: sql<number>`coalesce(sum(${refunds.amountMinor}), 0)::int` }).from(refunds).where(and(eq(refunds.paymentId, payment.id), inArray(refunds.status, ['processing', 'succeeded'])));
      const remaining = payment.amountMinor - (sum?.total ?? 0);
      if (remaining <= 0) { await tx.update(refunds).set({ status: 'superseded' }).where(eq(refunds.id, item.id)); return; }
      const refund = await provider.refund(payment.stripePaymentIntent, Math.min(current.amountMinor, remaining), current.idempotencyKey, current.id);
      await reconcileRefund(tx, refund);
    }
  }); } catch { failures++; log('worker', 'Refund will retry', { refundId: item.id }); }
  if (failures) throw new Error(`${failures} refunds need retrying`);
}
