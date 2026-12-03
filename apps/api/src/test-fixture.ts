import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Charge, PaymentGateway, SavedCard } from './stripe.js';
import type Stripe from 'stripe';
if (existsSync('.env')) process.loadEnvFile('.env');
process.env.NODE_ENV = 'test';
// Integration cases use a Stripe double and the business values their expectations were written for.
Object.assign(process.env, { PAYMENT_MODE: 'stripe', STRIPE_SECRET_KEY: 'sk_test_double', STRIPE_WEBHOOK_SECRET: 'whsec_double', CURRENCY: 'GBP', DEFAULT_TIMEZONE: 'Europe/London',
  BUSINESS_NAME: 'Example Tutoring', BUSINESS_ADDRESS: '1 Example Street', CONTACT_EMAIL: 'tutor@example.test', MAIL_FROM: 'tutor@example.test', APP_URL: 'https://localhost',
  EMAIL_TRANSPORT: 'smtp', SMTP_HOST: 'smtp.example.test', INVOICE_CHARGE_TYPES: 'Lesson,Lesson outside the platform,Homework marking,Materials,Exam preparation,Late cancellation fee,Other' });
for (const [name, value] of Object.entries({ SESSION_SECRET: 'test-session-secret-0123456789', LIVEKIT_API_SECRET: 'test-livekit-secret-0123456789', BACKUP_ENCRYPTION_KEY: '0'.repeat(64), VAPID_PUBLIC_KEY: 'test', VAPID_PRIVATE_KEY: 'test' })) process.env[name] ??= value;
process.env.AUTH_RATE_LIMIT = '1000'; // Independent integration cases share one loopback IP.
const temporary = await mkdtemp(join(tmpdir(), 'lessonboard-test-'));
process.env.STORAGE_PATH = temporary;
process.env.BACKUP_PATH = join(temporary, 'backups'); process.env.BACKUP_DESTINATION = join(temporary, 'backup-copy');
process.env.LOG_PATH = join(temporary, 'logs');
const testDatabase = `lessonboard_test_${randomUUID().replaceAll('-', '')}`;
const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await admin.query(`create database ${testDatabase}`);
const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${testDatabase}`; process.env.DATABASE_URL = url.toString();
export const { db, pool } = await import('./db.js');
await migrate(db, { migrationsFolder: new URL('../migrations', import.meta.url).pathname });
export const { settings } = await import('./config.js');
const extraDatabases: string[] = [];
export async function restoreDatabase() { const name = `${testDatabase}_restore`; await admin.query(`create database ${name}`); extraDatabases.push(name); const target = new URL(url); target.pathname = `/${name}`; return target.toString(); }
export async function disposeDatabase() { await pool.end(); for (const name of [testDatabase, ...extraDatabases]) await admin.query(`drop database ${name} with (force)`); await admin.end(); await rm(temporary, { recursive: true, force: true }); }

/** A deterministic provider double; never makes a network request or confirms a booking itself. */
export class FakePayments implements PaymentGateway {
  sessions = new Map<string, Stripe.Checkout.Session>();
  refundRows: Stripe.Refund[] = [];
  creates = 0; refundsCreated = 0;
  async createCheckout(params: Stripe.Checkout.SessionCreateParams, key: string) {
    const existing = this.sessions.get(key); if (existing) return existing;
    this.creates++;
    const base = { id: `cs_${randomUUID()}`, object: 'checkout.session', status: 'open', url: 'https://checkout.stripe.com/test', metadata: params.metadata, mode: params.mode, currency: 'gbp' };
    // A setup checkout takes no money: it ends with a setup intent holding the saved card.
    const session = (params.mode === 'setup' ? { ...base, payment_status: 'no_payment_required', amount_total: null, payment_intent: null, setup_intent: `seti_${randomUUID()}`, customer: params.customer ?? `cus_${randomUUID()}` }
      : { ...base, payment_status: 'unpaid', amount_total: params.line_items!.reduce((sum, item) => sum + item.price_data!.unit_amount! * (item.quantity ?? 1), 0), payment_intent: `pi_${randomUUID()}` }) as Stripe.Checkout.Session;
    this.sessions.set(key, session); return session;
  }
  async checkout(id: string) { const session = [...this.sessions.values()].find(s => s.id === id); if (!session) throw new Error('Unknown test checkout'); return session; }
  async expireCheckout(id: string) { (await this.checkout(id)).status = 'expired'; }
  async receipt(id: string) { return `https://pay.stripe.com/receipts/${id}`; }
  async refunds(id: string) { return this.refundRows.filter(r => r.payment_intent === id); }
  async refund(payment_intent: string, amount: number, key: string, refundId: string) {
    const existing = this.refundRows.find(r => r.metadata?.key === key); if (existing) return existing;
    this.refundsCreated++;
    const refund = { id: `re_${randomUUID()}`, object: 'refund', payment_intent, amount, status: 'succeeded', currency: 'gbp', metadata: { refund_id: refundId, key } } as unknown as Stripe.Refund;
    this.refundRows.push(refund); return refund;
  }
  /** Saved-card charges by payment intent. Set `decline` to a Stripe decline code to refuse the next confirmations. */
  charges = new Map<string, { key: string; params: Stripe.PaymentIntentCreateParams; state: 'prepared' | 'succeeded' | 'failed' | 'cancelled'; reason?: string }>();
  decline: string | null = null; removedCards: string[] = [];
  async savedCard(setupIntent: string): Promise<SavedCard> {
    const session = [...this.sessions.values()].find(s => s.setup_intent === setupIntent); if (!session) throw new Error('Unknown test setup');
    return { customer: session.customer as string, paymentMethod: `pm_${setupIntent.slice(5)}`, brand: 'visa', last4: '4242', expMonth: 12, expYear: 2031 };
  }
  async createCharge(params: Stripe.PaymentIntentCreateParams, key: string) {
    const existing = [...this.charges].find(([, charge]) => charge.key === key); if (existing) return existing[0];
    const id = `pi_${randomUUID()}`; this.charges.set(id, { key, params, state: 'prepared' }); return id;
  }
  private outcome(id: string): Charge { const charge = this.charges.get(id)!; return charge.state === 'succeeded' ? { status: 'succeeded' } : { status: 'failed', reason: charge.reason ?? charge.state }; }
  async confirmCharge(id: string) {
    const charge = this.charges.get(id); if (!charge) throw new Error('Unknown test charge');
    if (charge.state === 'prepared') { charge.state = this.decline ? 'failed' : 'succeeded'; charge.reason = this.decline ?? undefined; }
    return this.outcome(id);
  }
  async abandonCharge(id: string) {
    const charge = this.charges.get(id); if (!charge) throw new Error('Unknown test charge');
    if (charge.state !== 'succeeded') { charge.state = 'cancelled'; charge.reason = 'abandoned'; }
    return this.outcome(id);
  }
  async removeCard(paymentMethod: string) { this.removedCards.push(paymentMethod); }
}
