import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import { publicSettings } from '@lessonboard/shared/settings';
import { settings } from './config.js';
import { pool } from './db.js';
import { authHooks, authRoutes } from './auth.js';
import { boardRoutes } from './boards.js';
import { HttpError } from './access.js';
import { legalRoutes } from './legal.js';
import { accountRoutes } from './accounts.js';
import { fileRoutes } from './files.js';
import { bookingRoutes } from './bookings.js';
import { paymentRoutes } from './payment-routes.js';
import { invoiceRoutes } from './invoices.js';
import { autoPayRoutes } from './auto-pay.js';
import type { PaymentGateway } from './stripe.js';
import { lessonRoutes } from './lessons.js';
import { lessonReportRoutes } from './lesson-reports.js';
import { connectionTestRoutes } from './connection-tests.js';
import { confirmationPermissionRoutes } from './confirmation-permissions.js';
import { messageRoutes } from './messages.js';
import { eventRoutes } from './events.js';
import { preferenceRoutes } from './preferences.js';
import { dataRoutes } from './data-rights.js';
import { mailSettingsRoutes } from './mail-settings.js';
import { adminRoutes } from './admin.js';
import { setupNeeded, setupRoutes } from './setup.js';
import { logStream, pruneLogs } from './logging.js';

export async function buildApp(options: { gateway?: PaymentGateway } = {}) {
  if (settings.NODE_ENV === 'production') pruneLogs();
  // Only Caddy is exposed by Compose; trust exactly the immediate proxy hop.
  const app = Fastify({ logger: settings.NODE_ENV === 'test' ? false : { stream: logStream('api') }, disableRequestLogging: true, bodyLimit: 1_048_576, trustProxy: (_address, hop) => hop === 0 });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (error instanceof HttpError) return reply.code(error.statusCode).send({ error: error.message });
    const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
    if (code === '23P01') return reply.code(409).send({ error: 'That time is no longer available' });
    if (code === '23505') return reply.code(409).send({ error: 'This record already exists' });
    // A Stripe 401/403 means our key was refused, not the user's session: never pass provider statuses through.
    const provider = (error as { type?: unknown }).type;
    if (typeof provider === 'string' && provider.startsWith('Stripe')) {
      req.log.error({ requestId: req.id, code: provider }, 'Payment provider request failed');
      return reply.code(502).send({ error: 'The payment provider could not be reached. Please try again in a few minutes.' });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (error as Error).message });
    req.log.error({ requestId: req.id, code: code ?? 'INTERNAL' }, 'Request failed');
    return reply.code(500).send({ error: 'Something went wrong. Please try again.' });
  });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'same-origin');
  });
  await authHooks(app);
  app.get('/api/health', async () => { await pool.query('select 1'); return { ok: true }; });
  app.get('/api/settings/public', async () => ({ ...publicSettings(settings), setupNeeded: await setupNeeded() }));
  await setupRoutes(app);
  await authRoutes(app);
  await legalRoutes(app);
  await accountRoutes(app);
  await fileRoutes(app);
  await bookingRoutes(app);
  await paymentRoutes(app);
  await invoiceRoutes(app, options.gateway);
  await autoPayRoutes(app, options.gateway);
  await lessonRoutes(app);
  await lessonReportRoutes(app);
  await connectionTestRoutes(app);
  await confirmationPermissionRoutes(app);
  await messageRoutes(app);
  await eventRoutes(app);
  await preferenceRoutes(app);
  await dataRoutes(app);
  await mailSettingsRoutes(app);
  await boardRoutes(app);
  await app.register(adminRoutes);
  return app;
}
