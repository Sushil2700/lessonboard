import { PgBoss } from 'pg-boss';
import { settings } from '@lessonboard/api/config';
import { sendOutbox } from './email.js';
import { maintainBookings, extendRecurring, expireCheckouts } from '@lessonboard/api/maintenance';
import { processRefunds } from '@lessonboard/api/payment-service';
import { processAutoPayments, removeCards } from '@lessonboard/api/auto-pay';
import { sendPush } from './push.js';
import { birthdayNotices, deleteObjects, retentionSweep } from './retention.js';
import { processDataRequests } from './data.js';
import { backup } from './backup.js';
import { log } from '@lessonboard/api/logging';
import { closeExpiredCalls } from '@lessonboard/api/lessons';
import { expireConnectionTests } from '@lessonboard/api/connection-tests';
/** Starts scheduled jobs; the returned function stops them. */
export async function startWorker() {
  let cleaningTests = false;
  const testTimer = setInterval(async () => { if (cleaningTests) return; cleaningTests = true; try { const results = await Promise.allSettled([expireConnectionTests(), closeExpiredCalls()]); if (results.some(result => result.status === 'rejected')) log('worker', 'Call and connection-test cleanup will retry'); } finally { cleaningTests = false; } }, 1000);
  testTimer.unref();
  const boss = new PgBoss({ connectionString: settings.DATABASE_URL, schema: 'jobs' });
  boss.on('error', error => log('worker', 'Background job failed', { name: error.name }));
  await boss.start();
  // The once-per-second room sweep replaces this persisted minute schedule.
  await boss.unschedule('call-cleanup');
  for (const [name, work, cron] of [
    ['email-outbox', sendOutbox, '* * * * *'], ['booking-clock', maintainBookings, '* * * * *'],
    ['recurring', extendRecurring, '0 * * * *'], ['checkout-expiry', expireCheckouts, '* * * * *'],
    ['refunds', processRefunds, '* * * * *'], ['push', sendPush, '* * * * *'],
    ['auto-payments', processAutoPayments, '* * * * *'], ['card-removals', removeCards, '* * * * *'],
    ['data-requests', processDataRequests, '* * * * *'], ['object-deletion', deleteObjects, '* * * * *'],
    ['retention', retentionSweep, '0 2 * * *'], ['birthdays', birthdayNotices, '0 0 * * *'],
  ] as const) {
    await boss.createQueue(name, { retryLimit: settings.EMAIL_MAX_ATTEMPTS, retryBackoff: true });
    await boss.work(name, async () => { await work(); }); await boss.schedule(name, cron, null, { tz: settings.DEFAULT_TIMEZONE }); await boss.send(name);
  }
  await boss.createQueue('backup', { retryLimit: settings.EMAIL_MAX_ATTEMPTS, retryBackoff: true });
  await boss.work('backup', async () => { await backup(); }); await boss.schedule('backup', '0 3 * * *', null, { tz: settings.DEFAULT_TIMEZONE });
  log('worker', 'Background worker ready');
  return async () => { clearInterval(testTimer); await boss.stop(); };
}
