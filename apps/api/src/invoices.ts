import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type Stripe from 'stripe';
import { checkoutSchema, id, invoiceInputSchema, invoiceNumber, invoiceSettleSchema, money, type User } from '@lessonboard/shared';
import { db, type Db } from './db.js';
import { checkouts, guardians, invoiceItems, invoices, pairs, payments, pushOutbox, refunds, users } from './schema.js';
import { accessiblePairs, fail, pairAccess, tutor } from './access.js';
import { mayPayFor, queueRefund } from './booking-service.js';
import { settings } from './config.js';
import { queueEmail } from './email.js';
import { safeUser } from './auth.js';
import { isSimulatedPayment, paymentGateway, type PaymentGateway } from './stripe.js';

export type InvoiceRow = typeof invoices.$inferSelect;
const dto = ({ tutorId: _tutor, paidBy: _payer, termsAcceptedAt: _terms, ...row }: InvoiceRow) => JSON.parse(JSON.stringify(row)) as Omit<InvoiceRow, 'tutorId' | 'paidBy' | 'termsAcceptedAt'>;
const vatOf = (total: number) => settings.VAT_REGISTERED ? Math.round(total * settings.VAT_RATE / (100 + settings.VAT_RATE)) : 0;

/** Tutors see invoices they issued; students and linked parents see invoices for their workspaces. */
export async function invoiceAccess(user: User, invoiceId: string, database: Db = db) {
  const [invoice] = await database.select().from(invoices).where(eq(invoices.id, invoiceId));
  if (!invoice) return fail(404, 'Invoice not found');
  if (invoice.tutorId === user.id && user.role === 'tutor') return { invoice, isTutor: true };
  if (!invoice.pairId) return fail(404, 'Invoice not found');
  await pairAccess(user, invoice.pairId, 'read', database);
  return { invoice, isTutor: false };
}

/** Emails and pushes the student and linked parents; the tutor too when `tutorToo`. */
export async function invoiceNotice(database: Db, invoice: InvoiceRow, title: string, body: string, tutorToo = false) {
  if (!invoice.pairId) return;
  const [pair] = await database.select().from(pairs).where(eq(pairs.id, invoice.pairId)); if (!pair) return;
  const parents = await database.select({ id: guardians.parentId }).from(guardians).where(and(eq(guardians.studentId, pair.studentId), isNull(guardians.revokedAt)));
  const recipients = [...new Set([pair.studentId, ...parents.map(p => p.id), ...(tutorToo ? [pair.tutorId] : [])])];
  const url = `/invoices/${invoice.id}`, note = `Invoice ${invoiceNumber(invoice.number)} · ${money(invoice.totalMinor)} · for ${invoice.studentName}`;
  for (const userId of recipients) await queueEmail(userId, 'booking_update', { title, body, actionLabel: 'View invoice', actionUrl: `${settings.APP_URL}${url}`, note }, { category: 'booking' }, database);
  await database.insert(pushOutbox).values(recipients.map(userId => ({ userId, title, url })));
  await database.execute(sql`select pg_notify('app_events', ${JSON.stringify({ kind: 'invoice', pairId: pair.id, users: [...new Set([...recipients, pair.tutorId])] })})`);
}

export async function createInvoice(user: User, input: ReturnType<typeof invoiceInputSchema.parse>) {
  tutor(user);
  const { pair } = await pairAccess(user, input.pairId, 'write'); if (pair.tutorId !== user.id) fail(403, 'Only this student’s tutor can issue invoices');
  for (const item of input.items) if (!settings.INVOICE_CHARGE_TYPES.includes(item.chargeType)) fail(400, `Unknown charge type: ${item.chargeType}`);
  const total = input.items.reduce((sum, item) => sum + item.quantity * item.unitMinor, 0);
  if (total > 10_000_000) fail(400, 'The invoice total is too large');
  return db.transaction(async tx => {
    const [student] = await tx.select({ name: users.name }).from(users).where(eq(users.id, pair.studentId));
    const [invoice] = await tx.insert(invoices).values({ pairId: pair.id, tutorId: user.id, studentName: student?.name ?? '', tutorName: user.name, totalMinor: total, vatMinor: vatOf(total), note: input.note, dueDate: input.dueDate ?? null }).returning();
    await tx.insert(invoiceItems).values(input.items.map((item, position) => ({ invoiceId: invoice!.id, position, chargeType: item.chargeType, description: item.description, serviceDate: item.serviceDate ?? null, quantity: item.quantity, unitMinor: item.unitMinor })));
    const due = input.dueDate ? ` Please pay by ${new Date(`${input.dueDate}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}.` : '';
    await invoiceNotice(tx, invoice!, 'New invoice to pay', `${user.name} has sent an invoice for ${money(total)}.${due}${input.note ? `\n\n${input.note}` : ''}`);
    return dto(invoice!);
  });
}

export async function createInvoiceCheckout(user: User, invoiceId: string, acceptTerms: boolean, now = new Date(), gateway: PaymentGateway = paymentGateway) {
  if ((settings.PAYMENT_MODE === 'simulated') && gateway === paymentGateway) fail(503, 'Invoices need a Stripe test or live key; automatic test payments only cover lessons');
  const checkout = await db.transaction(async tx => {
    const { invoice: initial } = await invoiceAccess(user, invoiceId, tx);
    const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, initial.id)).for('update');
    if (!invoice || invoice.status !== 'open' || !invoice.pairId) return fail(409, invoice?.status === 'paid' ? 'This invoice is already paid' : 'This invoice can no longer be paid');
    await mayPayFor(user, invoice.pairId, tx);
    if (!acceptTerms) fail(400, 'Please accept the Terms of Service');
    const [existing] = await tx.select().from(checkouts).where(and(eq(checkouts.invoiceId, invoice.id), inArray(checkouts.status, ['pending', 'open'])));
    if (existing) { if (existing.payerId !== user.id) fail(409, 'Another payer already has an open checkout for this invoice. Ask your tutor if they cannot finish it.'); return existing; }
    const items = await tx.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, invoice.id)).orderBy(asc(invoiceItems.position));
    const checkoutId = randomUUID(), metadata = { invoice_id: invoice.id, checkout_id: checkoutId, payer_id: user.id }, currency = settings.CURRENCY.toLowerCase();
    const request: Stripe.Checkout.SessionCreateParams = { mode: 'payment', allowed_payment_method_types: ['card'], customer_creation: 'always', customer_email: user.email,
      client_reference_id: invoice.id, metadata, payment_intent_data: { metadata, description: `${invoiceNumber(invoice.number)} · ${invoice.studentName}` },
      line_items: items.map(item => ({ quantity: item.quantity, price_data: { currency, unit_amount: item.unitMinor, product_data: { name: [item.chargeType, item.description].filter(Boolean).join(' · ').slice(0, 250) } } })),
      success_url: `${settings.APP_URL}/invoices/${invoice.id}?payment=success`, cancel_url: `${settings.APP_URL}/invoices/${invoice.id}?payment=cancelled` };
    const [created] = await tx.insert(checkouts).values({ id: checkoutId, invoiceId: invoice.id, payerId: user.id, payerName: user.name, vatMinor: invoice.vatMinor, request, createdAt: now }).returning();
    await tx.update(invoices).set({ termsAcceptedAt: now }).where(eq(invoices.id, invoice.id));
    return created!;
  });
  // The persisted key and parameters make a retried request identical after a timeout or restart.
  const session = checkout.stripeId ? await gateway.checkout(checkout.stripeId) : await gateway.createCheckout(checkout.request, `checkout-${checkout.id}`);
  await db.update(checkouts).set({ stripeId: session.id, status: session.status === 'expired' ? 'expired' : session.status === 'complete' ? 'complete' : 'open' }).where(and(eq(checkouts.id, checkout.id), inArray(checkouts.status, ['pending', 'open'])));
  if (session.status !== 'open' || !session.url) fail(409, session.status === 'complete' ? 'Payment is being confirmed. Refresh this invoice.' : 'That checkout expired. Choose Pay again.');
  return { url: session.url };
}

/** Called inside the webhook transaction once a paid invoice checkout has its payment row. */
export async function settleInvoicePayment(tx: Db, checkout: typeof checkouts.$inferSelect, payment: typeof payments.$inferSelect, paidAt: Date) {
  const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, checkout.invoiceId!)).for('update');
  const [payer] = checkout.payerId ? await tx.select().from(users).where(eq(users.id, checkout.payerId)) : [];
  let allowed = !!invoice?.pairId && !!payer;
  if (allowed) { try { await mayPayFor(safeUser(payer!), invoice!.pairId!, tx); } catch { allowed = false; } }
  if (invoice?.status === 'open' && allowed && payment.amountMinor === invoice.totalMinor) {
    const [paid] = await tx.update(invoices).set({ status: 'paid', paidAt, paidBy: checkout.payerId }).where(eq(invoices.id, invoice.id)).returning();
    await invoiceNotice(tx, paid!, 'Invoice paid', `${invoiceNumber(invoice.number)} for ${money(invoice.totalMinor)} has been paid${isSimulatedPayment(payment.stripePaymentIntent) ? ' (test payment, no money was charged)' : ''}. Thank you.`, true);
  } else {
    // A void, already-settled or changed invoice keeps nobody's money.
    await queueRefund(tx, payment, 'policy');
    if (invoice) await invoiceNotice(tx, invoice, 'Invoice payment is being refunded', `This payment could not be applied to ${invoiceNumber(invoice.number)}, so a full refund has been queued.`, true);
  }
}

async function expireOpenCheckouts(invoiceId: string, gateway: PaymentGateway) {
  for (const checkout of await db.select().from(checkouts).where(and(eq(checkouts.invoiceId, invoiceId), inArray(checkouts.status, ['pending', 'open']))))
    if (checkout.stripeId) { try { await gateway.expireCheckout(checkout.stripeId); } catch { /* The checkout-expiry job retries every minute. */ } }
}

export async function invoiceRoutes(app: FastifyInstance, gateway: PaymentGateway = paymentGateway) {
  app.get('/api/invoices', async req => {
    if (req.user.role === 'tutor') return (await db.select().from(invoices).where(eq(invoices.tutorId, req.user.id)).orderBy(desc(invoices.createdAt))).map(dto);
    const pairIds = (await accessiblePairs(req.user)).map(p => p.id);
    return (await db.select().from(invoices).where(inArray(invoices.pairId, pairIds)).orderBy(desc(invoices.createdAt))).map(dto);
  });
  app.get('/api/invoices/:id', async req => {
    const { invoice } = await invoiceAccess(req.user, id.parse((req.params as { id: string }).id));
    const items = await db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, invoice.id)).orderBy(asc(invoiceItems.position));
    const paymentRows = await db.select().from(payments).where(eq(payments.invoiceId, invoice.id));
    const refundRows = await db.select().from(refunds).where(inArray(refunds.paymentId, paymentRows.map(p => p.id)));
    return { invoice: dto(invoice), items: items.map(({ invoiceId: _invoice, position: _position, ...item }) => item),
      payments: paymentRows.map(({ id, amountMinor, vatMinor, currency, paidAt, receiptUrl, stripePaymentIntent }) => ({ id, amountMinor, vatMinor, currency, paidAt, receiptUrl, simulated: isSimulatedPayment(stripePaymentIntent),
        refunds: refundRows.filter(r => r.paymentId === id).map(({ id, amountMinor, reason, status, createdAt }) => ({ id, amountMinor, reason, status, createdAt })) })) };
  });
  app.post('/api/invoices', async req => createInvoice(req.user, invoiceInputSchema.parse(req.body)));
  app.post('/api/invoices/:id/checkout', async req => { const input = checkoutSchema.parse(req.body); return createInvoiceCheckout(req.user, id.parse((req.params as { id: string }).id), input.acceptTerms, new Date(), gateway); });
  // Tutor actions: void an unpaid invoice, record payment made another way, or refund Stripe payments.
  const tutorAction = async (user: User, invoiceId: string, action: (invoice: InvoiceRow, tx: Db) => Promise<unknown>) => {
    tutor(user);
    return db.transaction(async tx => {
      const { invoice: initial, isTutor } = await invoiceAccess(user, invoiceId, tx); if (!isTutor) fail(403, 'Only the tutor who issued this invoice can change it');
      const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, initial.id)).for('update');
      return action(invoice!, tx);
    });
  };
  app.post('/api/invoices/:id/void', async req => {
    const invoiceId = id.parse((req.params as { id: string }).id);
    const result = await tutorAction(req.user, invoiceId, async (invoice, tx) => {
      if (invoice.status !== 'open') fail(409, 'Only unpaid invoices can be voided');
      const [updated] = await tx.update(invoices).set({ status: 'void', voidedAt: new Date() }).where(eq(invoices.id, invoice.id)).returning();
      await invoiceNotice(tx, updated!, 'Invoice cancelled', `${invoiceNumber(invoice.number)} for ${money(invoice.totalMinor)} has been cancelled. You don’t need to pay it.`);
      return dto(updated!);
    });
    await expireOpenCheckouts(invoiceId, gateway); return result;
  });
  app.post('/api/invoices/:id/mark-paid', async req => {
    const invoiceId = id.parse((req.params as { id: string }).id), { method } = invoiceSettleSchema.parse(req.body);
    const result = await tutorAction(req.user, invoiceId, async (invoice, tx) => {
      if (invoice.status !== 'open') fail(409, 'Only unpaid invoices can be marked as paid');
      const [updated] = await tx.update(invoices).set({ status: 'paid', paidAt: new Date(), settledOutside: method }).where(eq(invoices.id, invoice.id)).returning();
      await invoiceNotice(tx, updated!, 'Invoice marked as paid', `${req.user.name} has recorded ${invoiceNumber(invoice.number)} as paid (${method}). There is nothing more to pay.`);
      return dto(updated!);
    });
    await expireOpenCheckouts(invoiceId, gateway); return result;
  });
  app.post('/api/invoices/:id/refund', async req => tutorAction(req.user, id.parse((req.params as { id: string }).id), async (invoice, tx) => {
    const records = await tx.select().from(payments).where(eq(payments.invoiceId, invoice.id)).for('update');
    if (!records.length) fail(400, 'There is no card payment to refund. Payments recorded outside the app are refunded outside it too.');
    for (const payment of records) await queueRefund(tx, payment, 'manual');
    return { ok: true };
  }));
}
