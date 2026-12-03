import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { secretKeys, settingFields, settingKeys, type SettingKey } from '@lessonboard/shared/settings';
import { db, pool } from './db.js';
import { adminAudit, users } from './schema.js';
import { saveSettings, settings } from './config.js';
import { admin, fail } from './access.js';
import { authRateLimit, createSession, passwordHash } from './auth.js';
import { createSampleAccounts } from './demo.js';
import { currentLegal, publishDocument } from './legal.js';

let adminExists = false;
/** True until the first administrator is created; checked again only while it is still needed. */
export async function setupNeeded() {
  if (!adminExists) adminExists = !!(await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin')).limit(1)).length;
  return !adminExists;
}
const setupSchema = z.object({
  name: z.string().trim().min(1).max(100), email: z.email(), password: z.string().max(1024),
  businessName: z.string().trim().min(1).max(200), timezone: z.string(), currency: z.string(), samples: z.boolean().default(false),
});

/** First-run administrator creation, then the administrator's settings and legal documents. */
export async function setupRoutes(app: FastifyInstance) {
  app.post('/api/setup', { config: { rateLimit: authRateLimit } }, async (req, reply) => {
    const input = setupSchema.parse(req.body);
    if (input.password.length < settings.PASSWORD_MIN_LENGTH) fail(400, `Use at least ${settings.PASSWORD_MIN_LENGTH} characters`);
    const hash = await passwordHash(input.password);
    const user = await db.transaction(async tx => {
      // Serialises concurrent first visits: only one can create the administrator.
      await tx.execute(sql`select pg_advisory_xact_lock(903750)`);
      if ((await tx.select({ id: users.id }).from(users).where(eq(users.role, 'admin')).limit(1)).length) fail(409, 'This installation is already set up. Sign in instead.');
      const [created] = await tx.insert(users).values({ role: 'admin', name: input.name, email: input.email.toLowerCase(), passwordHash: hash }).returning();
      return created!;
    });
    adminExists = true;
    await saveSettings(pool, { TRADING_NAME: input.businessName, DEFAULT_TIMEZONE: input.timezone, CURRENCY: input.currency.toUpperCase(), CONTACT_EMAIL: input.email.toLowerCase() })
      .catch(error => req.log.warn({ error: (error as Error).message }, 'Setup kept the default settings'));
    if (input.samples) await createSampleAccounts(hash);
    return createSession(user, reply);
  });

  app.register(async admins => {
    admins.addHook('preHandler', async req => admin(req.user));
    const audit = (actorId: string, action: string, details: Record<string, unknown>) => db.insert(adminAudit).values({ actorId, action, targetId: null, details });
    admins.get('/api/admin/settings', async () => ({
      fields: settingKeys.map(key => { const { schema: _schema, ...field } = settingFields[key]; return { key, ...field }; }),
      // Secrets never leave the server; the page only learns whether one is set.
      values: Object.fromEntries(settingKeys.map(key => [key, secretKeys.includes(key) ? (settings[key] ? '••••••••' : '') : settings[key]])),
    }));
    admins.put('/api/admin/settings', async req => {
      const changes = Object.fromEntries(Object.entries(z.record(z.string(), z.unknown()).parse(req.body))
        .filter(([key, value]) => settingKeys.includes(key as SettingKey) && !(secretKeys.includes(key as SettingKey) && (value === '••••••••' || value === undefined))));
      try { await saveSettings(pool, changes); } catch (error) { fail(400, (error as Error).message.replace(/^Invalid settings: /, '')); }
      await audit(req.user.id, 'settings_changed', { keys: Object.keys(changes) });
      return { ok: true };
    });
    admins.get('/api/admin/legal', async () => (await currentLegal()).map(d => ({ kind: d.kind, version: d.version, publishedAt: d.publishedAt, content: d.contentMd })));
    admins.put('/api/admin/legal/:kind', async req => {
      const kind = z.enum(['terms', 'privacy']).parse((req.params as { kind: string }).kind), { content } = z.object({ content: z.string().trim().min(1).max(100_000) }).parse(req.body);
      let version = ''; try { version = await db.transaction(tx => publishDocument(kind, content, tx)); } catch (error) { fail(400, (error as Error).message); }
      await audit(req.user.id, 'legal_published', { kind, version });
      return { version };
    });
  });
}
