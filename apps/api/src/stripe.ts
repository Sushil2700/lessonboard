import Stripe from 'stripe';
import { settings } from './config.js';

let client: { key: string; stripe: Stripe } | undefined;
/** Built from the key the administrator saved most recently. */
export function stripeClient() {
  if (!settings.STRIPE_SECRET_KEY) throw new Error('Stripe is not configured');
  if (client?.key !== settings.STRIPE_SECRET_KEY) client = { key: settings.STRIPE_SECRET_KEY, stripe: new Stripe(settings.STRIPE_SECRET_KEY, { maxNetworkRetries: 2, timeout: 15_000 }) };
  return client.stripe;
}
export interface PaymentGateway {
  createCheckout(params: Stripe.Checkout.SessionCreateParams, key: string): Promise<Stripe.Checkout.Session>;
  checkout(id: string): Promise<Stripe.Checkout.Session>;
  expireCheckout(id: string): Promise<void>;
  receipt(paymentIntent: string): Promise<string | null>;
  refund(paymentIntent: string, amount: number, key: string, refundId: string): Promise<Stripe.Refund>;
  refunds(paymentIntent: string): Promise<Stripe.Refund[]>;
  /** The card a completed setup checkout saved. */
  savedCard(setupIntent: string): Promise<SavedCard>;
  /** Prepares a charge to a saved card without taking money; `confirmCharge` takes it. */
  createCharge(params: Stripe.PaymentIntentCreateParams, key: string): Promise<string>;
  /** Takes a prepared charge while the payer is away, or reports what already happened to it. */
  confirmCharge(paymentIntent: string, key: string): Promise<Charge>;
  /** Reports a charge without taking money, and withdraws it if it was never taken. */
  abandonCharge(paymentIntent: string): Promise<Charge>;
  removeCard(paymentMethod: string): Promise<void>;
}
export type SavedCard = { customer: string; paymentMethod: string; brand: string; last4: string; expMonth: number; expYear: number };
export type Charge = { status: 'succeeded' | 'processing' | 'failed'; reason?: string };
const providerId = (value: string | { id: string } | null) => typeof value === 'string' ? value : value?.id ?? '';
const chargeOf = (intent: Stripe.PaymentIntent): Charge => intent.status === 'succeeded' ? { status: 'succeeded' } : intent.status === 'processing' ? { status: 'processing' } : { status: 'failed', reason: intent.last_payment_error?.code ?? intent.status };
const isCardError = (error: unknown) => (error as { type?: unknown }).type === 'StripeCardError';
export const paymentGateway: PaymentGateway = {
  createCheckout: (params, idempotencyKey) => stripeClient().checkout.sessions.create(params, { idempotencyKey }),
  checkout: id => stripeClient().checkout.sessions.retrieve(id),
  async expireCheckout(id) { const session = await stripeClient().checkout.sessions.retrieve(id); if (session.status === 'open') await stripeClient().checkout.sessions.expire(id); },
  async receipt(id) { const payment = await stripeClient().paymentIntents.retrieve(id, { expand: ['latest_charge'] }); return typeof payment.latest_charge === 'object' ? payment.latest_charge?.receipt_url ?? null : null; },
  refund: (payment_intent, amount, idempotencyKey, refundId) => stripeClient().refunds.create({ payment_intent, amount, metadata: { refund_id: refundId } }, { idempotencyKey }),
  async refunds(payment_intent) { const result: Stripe.Refund[] = []; for await (const refund of stripeClient().refunds.list({ payment_intent })) result.push(refund); return result; },
  async savedCard(id) {
    const setup = await stripeClient().setupIntents.retrieve(id, { expand: ['payment_method'] }), method = setup.payment_method;
    if (!method || typeof method === 'string' || !method.card || !setup.customer) throw new Error('The setup checkout did not save a card');
    return { customer: providerId(setup.customer), paymentMethod: method.id, brand: method.card.brand, last4: method.card.last4, expMonth: method.card.exp_month, expYear: method.card.exp_year };
  },
  createCharge: async (params, idempotencyKey) => (await stripeClient().paymentIntents.create(params, { idempotencyKey })).id,
  async confirmCharge(id, idempotencyKey) {
    const intent = await stripeClient().paymentIntents.retrieve(id);
    if (intent.status !== 'requires_confirmation') return chargeOf(intent);
    // A declined card, or a bank that insists the payer approves in person, is an answer and not an outage.
    try { return chargeOf(await stripeClient().paymentIntents.confirm(id, { off_session: true }, { idempotencyKey })); }
    catch (error) { if (!isCardError(error)) throw error; return { status: 'failed', reason: (error as { code?: string }).code ?? 'card_declined' }; }
  },
  async abandonCharge(id) {
    const intent = await stripeClient().paymentIntents.retrieve(id);
    if (intent.status === 'succeeded' || intent.status === 'processing') return chargeOf(intent);
    if (intent.status !== 'canceled') await stripeClient().paymentIntents.cancel(id);
    return { status: 'failed', reason: 'abandoned' };
  },
  async removeCard(id) {
    try { await stripeClient().paymentMethods.detach(id); }
    catch (error) { if ((error as { type?: unknown }).type !== 'StripeInvalidRequestError') throw error; } // Already detached or deleted at Stripe.
  },
};

export const isSimulatedPayment = (id: string) => id.startsWith('pi_simulated_');
export const isSimulatedCard = (id: string) => id.startsWith('pm_simulated_');
function requireSimulation(id: string) {
  if (!isSimulatedPayment(id)) throw new Error('Only simulated payments can use this provider');
}
async function unsupportedSimulation(): Promise<never> { throw new Error('Simulated checkout is managed locally'); }
// Simulation IDs are durable database references; retries never contact Stripe.
export const simulatedPaymentGateway: PaymentGateway = {
  createCheckout: unsupportedSimulation, checkout: unsupportedSimulation, expireCheckout: unsupportedSimulation,
  savedCard: unsupportedSimulation, async removeCard() {},
  async createCharge(_params, key) { return `pi_simulated_${key}`; },
  async confirmCharge(id) { requireSimulation(id); return { status: 'succeeded' }; },
  async abandonCharge(id) { requireSimulation(id); return { status: 'failed', reason: 'abandoned' }; },
  async receipt(id) { requireSimulation(id); return null; },
  async refunds(id) { requireSimulation(id); return []; },
  async refund(payment_intent, amount, _key, refundId) {
    requireSimulation(payment_intent);
    return { id: `re_simulated_${refundId}`, object: 'refund', payment_intent, amount, status: 'succeeded', currency: settings.CURRENCY.toLowerCase(), metadata: { refund_id: refundId },
      created: Math.floor(Date.now() / 1000), balance_transaction: null, charge: null, customer: null, customer_account: null, payment_method: null,
      reason: null, receipt_number: null, source_transfer_reversal: null, transfer_reversal: null };
  },
};
