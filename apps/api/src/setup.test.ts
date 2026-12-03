import { afterAll, describe, expect, it } from 'vitest';
import { db, settings, disposeDatabase } from './test-fixture.js';
const { buildApp } = await import('./app.js');
const { seedLegal } = await import('./legal.js');
const { users } = await import('./schema.js');
const app = await buildApp(), origin = settings.APP_URL, password = 'Setup-only!48163';
await seedLegal();
afterAll(async () => { await app.close(); await disposeDatabase(); });
const setup = (email: string) => app.inject({ method: 'POST', url: '/api/setup', headers: { origin }, payload: { name: 'Owner', email, password, businessName: 'Riverside Lessons', timezone: 'America/New_York', currency: 'usd' } });
const signIn = async (email: string) => {
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { origin }, payload: { email, password } });
  return { cookie: login.cookies.map(c => `${c.name}=${c.value}`).join('; '), 'x-csrf-token': login.json().csrf as string, origin };
};

describe('first-run setup and administrator settings', () => {
  it('creates exactly one administrator, then refuses', async () => {
    expect((await app.inject({ url: '/api/settings/public' })).json().setupNeeded).toBe(true);
    const [first, second] = await Promise.all([setup('owner@tests.invalid'), setup('intruder@tests.invalid')]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    expect((await db.select().from(users)).filter(u => u.role === 'admin')).toHaveLength(1);
    const after = (await app.inject({ url: '/api/settings/public' })).json();
    expect(after).toMatchObject({ setupNeeded: false, tradingName: 'Riverside Lessons', currency: 'USD', timezone: 'America/New_York' });
  });
  it('lets only the administrator read and change settings, validating the whole set', async () => {
    const [owner] = (await db.select().from(users)).filter(u => u.role === 'admin');
    const admin = await signIn(owner!.email);
    await db.insert(users).values({ role: 'tutor', name: 'Tutor', email: 'tutor@tests.invalid', passwordHash: owner!.passwordHash });
    const tutor = await signIn('tutor@tests.invalid');
    expect((await app.inject({ url: '/api/admin/settings', headers: tutor })).statusCode).toBe(428); // Must accept the terms first; never reaches the settings.
    expect((await app.inject({ method: 'PUT', url: '/api/admin/settings', headers: tutor, payload: { CURRENCY: 'EUR' } })).statusCode).toBeGreaterThanOrEqual(403);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/settings', headers: admin, payload: { PAYMENT_MODE: 'stripe', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/settings', headers: admin, payload: { STRIPE_SECRET_KEY: 'sk_test_saved', SLOT_STEP_MIN: 30 } })).statusCode).toBe(200);
    const read = (await app.inject({ url: '/api/admin/settings', headers: admin })).json();
    expect(read.values.STRIPE_SECRET_KEY).toBe('••••••••'); expect(JSON.stringify(read)).not.toContain('sk_test_saved');
    // Saving the masked value back keeps the stored secret.
    expect((await app.inject({ method: 'PUT', url: '/api/admin/settings', headers: admin, payload: { STRIPE_SECRET_KEY: '••••••••' } })).statusCode).toBe(200);
    expect(settings.STRIPE_SECRET_KEY).toBe('sk_test_saved'); expect(settings.SLOT_STEP_MIN).toBe(30);
    expect((await app.inject({ url: '/api/settings/public' })).json().slotStepMin).toBe(30);
  });
  it('publishes a new legal version that everyone must accept', async () => {
    const [owner] = (await db.select().from(users)).filter(u => u.role === 'admin');
    const admin = await signIn(owner!.email);
    const published = await app.inject({ method: 'PUT', url: '/api/admin/legal/terms', headers: admin, payload: { content: '# Terms\n\nProvided by {{BUSINESS_NAME}}.' } });
    expect(published.json()).toEqual({ version: '2' });
    expect((await app.inject({ url: '/api/legal/terms' })).json().content).toContain(`Provided by ${settings.BUSINESS_NAME}.`);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/legal/terms', headers: admin, payload: { content: '{{SESSION_SECRET}}' } })).statusCode).toBe(400);
  });
});
