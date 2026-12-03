import type { FastifyInstance } from 'fastify';
import { checkoutSchema, id } from '@lessonboard/shared';
import { createCheckout, processPaymentEvent } from './payment-service.js';
import { stripeClient } from './stripe.js';
import { settings } from './config.js';
import { fail } from './access.js';
export async function paymentRoutes(app: FastifyInstance) {
  app.post('/api/bookings/:id/checkout', async req => {
    const input = checkoutSchema.parse(req.body); return createCheckout(req.user, id.parse((req.params as { id: string }).id), input.acceptTerms);
  });
  await app.register(async webhook => {
    webhook.removeContentTypeParser('application/json');
    webhook.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    webhook.post('/api/stripe/webhook', async req => {
      const signature = req.headers['stripe-signature']; if (typeof signature !== 'string') return fail(400, 'Missing webhook signature');
      let event; try { event = stripeClient().webhooks.constructEvent(req.body as Buffer, signature, settings.STRIPE_WEBHOOK_SECRET); } catch { return fail(400, 'Invalid webhook signature'); }
      return processPaymentEvent(event);
    });
  });
}
