import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash, verify, Algorithm } from '@node-rs/argon2';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { credentialsSchema, userSchema, type User } from '@lessonboard/shared';
import { addMonths, DAY } from '@lessonboard/shared/policy';
import { settings } from './config.js';
import { db } from './db.js';
import { guardians, sessions, users } from './schema.js';
import { fail } from './access.js';
import { needsConsent } from './legal.js';

declare module 'fastify' { interface FastifyRequest { user: User; sessionId: string; csrf: string } }
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');
export const passwordHash = (password: string) => hash(password, { algorithm: Algorithm.Argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
export const safeUser = (user: typeof users.$inferSelect) => userSchema.parse({ ...user, lastLoginAt: user.lastLoginAt?.toISOString() ?? null });
const secure = settings.APP_URL.startsWith('https://');
const cookieName = secure ? '__Host-lessonboard' : 'lessonboard';
const cookieOptions = { path: '/', httpOnly: true, secure, sameSite: 'lax' as const };

export async function createSession(user: typeof users.$inferSelect, reply: FastifyReply) {
  const raw = token(), csrf = token(), now = new Date(), due = addMonths(now, settings.DATA_RETENTION_MONTHS);
  await db.transaction(async tx => {
    await tx.insert(sessions).values({ tokenHash: digest(raw), csrf, userId: user.id, expiresAt: new Date(now.getTime() + settings.SESSION_TTL_DAYS * DAY) });
    await tx.update(users).set({ lastLoginAt: now, deletionDueAt: due, deletionWarnedAt: null }).where(eq(users.id, user.id));
    if (user.role === 'parent') {
      const links = await tx.select({ id: guardians.studentId }).from(guardians).where(and(eq(guardians.parentId, user.id), isNull(guardians.revokedAt)));
      if (links.length) await tx.update(users).set({ lastLoginAt: now, deletionDueAt: due, deletionWarnedAt: null }).where(inArray(users.id, links.map(l => l.id)));
    }
  });
  reply.setCookie(cookieName, raw, { ...cookieOptions, maxAge: settings.SESSION_TTL_DAYS * DAY / 1000 });
  return { user: safeUser({ ...user, lastLoginAt: now }), csrf, needsConsent: user.role !== 'admin' && await needsConsent(user.id) };
}
/** Read on each request so saved settings apply without a restart. */
export const authRateLimit = { max: () => settings.AUTH_RATE_LIMIT, timeWindow: () => settings.AUTH_RATE_WINDOW_MIN * 60_000 };
/** The configured address, or the address the browser used, such as another port while trying the app out. */
const sameOrigin = (origin?: string, host?: string) => !!origin && (origin === new URL(settings.APP_URL).origin || (URL.canParse(origin) && new URL(origin).host === host));
const publicPaths = new Set(['/api/health', '/api/settings/public', '/api/auth/login', '/api/auth/reset', '/api/auth/reset/complete', '/api/invites/accept', '/api/register', '/api/guardians/accept', '/api/stripe/webhook', '/api/setup']);
export async function authHooks(app: FastifyInstance) {
  app.decorateRequest('user'); app.decorateRequest('sessionId', ''); app.decorateRequest('csrf', '');
  app.addHook('preHandler', async req => {
    // Decide on the matched route, not the raw URL: the router decodes escapes such as /%61pi/ that a text prefix check would miss.
    const path = req.routeOptions.url ?? req.url.split('?')[0]!;
    if (!path.startsWith('/api/')) return;
    const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (mutation && path !== '/api/stripe/webhook' && !sameOrigin(req.headers.origin, req.headers.host)) fail(403, 'Invalid request origin');
    const raw = req.cookies[cookieName];
    if (raw) {
      const [entry] = await db.select({ session: sessions, user: users }).from(sessions).innerJoin(users, eq(users.id, sessions.userId)).where(and(eq(sessions.tokenHash, digest(raw)), gt(sessions.expiresAt, new Date())));
      if (entry && entry.user.status !== 'disabled') { req.user = safeUser(entry.user); req.sessionId = entry.session.id; req.csrf = entry.session.csrf; }
    }
    const isPublic = publicPaths.has(path) || (req.method === 'GET' && (path.startsWith('/api/legal/') || path.startsWith('/api/invites/')));
    if (isPublic) return;
    if (!req.user) fail(401, 'Sign in to continue');
    if (mutation) {
      const provided = req.headers['x-csrf-token'];
      if (typeof provided !== 'string' || Buffer.byteLength(provided) !== Buffer.byteLength(req.csrf) || !timingSafeEqual(Buffer.from(provided), Buffer.from(req.csrf))) fail(403, 'Your session changed. Refresh and try again.');
    }
    if (req.user.status === 'pending_parent' && !['/api/me', '/api/auth/logout', '/api/parent-invite', '/api/legal/accept'].includes(path)) fail(403, 'Waiting for your parent');
    // The administrator runs the service and publishes these documents rather than agreeing to them.
    if (req.user.role !== 'admin' && !['/api/me', '/api/auth/logout', '/api/parent-invite'].includes(path) && !path.startsWith('/api/legal/') && await needsConsent(req.user.id)) fail(428, 'Please review and accept the updated terms');
  });
}
export async function authRoutes(app: FastifyInstance) {
  const rateLimit = authRateLimit;
  app.post('/api/auth/login', { config: { rateLimit } }, async (req, reply) => {
    const data = credentialsSchema.parse(req.body);
    const [user] = await db.select().from(users).where(eq(users.email, data.email.toLowerCase()));
    // Perform an expensive hash even for unknown addresses to avoid a fast enumeration path.
    const valid = user ? await verify(user.passwordHash, data.password) : (await passwordHash(data.password), false);
    if (!user || !valid || user.status === 'disabled') return fail(401, 'Email or password is incorrect');
    return createSession(user, reply);
  });
  app.post('/api/auth/logout', async (req, reply) => {
    await db.delete(sessions).where(eq(sessions.id, req.sessionId));
    reply.clearCookie(cookieName, cookieOptions); return { ok: true };
  });
  app.get('/api/me', async (req: FastifyRequest) => ({ user: req.user, csrf: req.csrf, needsConsent: req.user.role !== 'admin' && await needsConsent(req.user.id) }));
}
