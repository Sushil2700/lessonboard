import { expect, test } from '@playwright/test';
import { apiCall, login } from './helpers';

for (const payer of [{ role: 'student', email: 'sam@example.test', width: 1440 }, { role: 'parent', email: 'priya@example.test', width: 390 }]) {
  test(`${payer.role} can approve a test payment without Stripe`, async ({ browser }) => {
    const tutor = await browser.newPage(), page = await browser.newPage({ viewport: { width: payer.width, height: 900 } });
    let bookingId: string | undefined;
    try {
      await login(tutor, 'tutor@example.test'); await login(page, payer.email);
      const settings = await apiCall<{ testPaymentsAutoApprove: boolean }>(page, '/settings/public');
      test.skip(!settings.testPaymentsAutoApprove, 'Set Payments to simulated in Settings');
      const [pair] = await apiCall<{ id: string }[]>(page, '/pairs');
      let startAt: string | undefined;
      for (let days = 3; days < 10 && !startAt; days++) {
        const date = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        [startAt] = await apiCall<string[]>(tutor, `/pairs/${pair!.id}/slots?date=${date}&duration=60`);
      }
      expect(startAt, 'A free lesson slot is available').toBeTruthy();
      const { booking } = await apiCall<{ booking: { id: string } }>(tutor, '/bookings', { pairId: pair!.id, startAt, durationMin: 60, priceMinor: 3000, note: 'Automatic payment browser test' });
      bookingId = booking.id;
      const stripeRequests: string[] = [];
      page.on('request', request => { if (/(^|\.)stripe\.com$/.test(new URL(request.url()).hostname)) stripeRequests.push(request.url()); });
      await page.goto(`/bookings/${booking.id}/payment`);
      await expect(page.getByText('Testing mode: payment is approved automatically. No card details or real charge.')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Pay £30', exact: true })).toBeDisabled();
      await page.getByRole('checkbox').check();
      await page.screenshot({ path: `evidence/test-payment-${payer.role}-checkout.png`, fullPage: true });
      await page.getByRole('button', { name: 'Pay £30', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/bookings/${booking.id}/payment/success$`));
      await expect(page.getByText('Test payment approved automatically. Your lesson is confirmed. No money was charged.')).toBeVisible();
      await page.reload(); await expect(page.locator('.payment-result .status')).toHaveText('Confirmed');
      await page.screenshot({ path: `evidence/test-payment-${payer.role}-confirmed.png`, fullPage: true });
      const detail = await apiCall<{ booking: { status: string }; payments: { simulated: boolean; receiptUrl: string | null }[] }>(page, `/bookings/${booking.id}`);
      expect(detail.booking.status).toBe('confirmed'); expect(detail.payments).toHaveLength(1); expect(detail.payments[0]).toMatchObject({ simulated: true, receiptUrl: null });
      await page.goto(`/bookings/${booking.id}`); await expect(page.getByText(/Test payment \(no charge\)/)).toBeVisible();
      expect(stripeRequests).toEqual([]);
    } finally {
      if (bookingId) await apiCall(tutor, `/bookings/${bookingId}/cancel`, { reason: 'Automatic payment browser test complete' });
      await tutor.close(); await page.close();
    }
  });
}
