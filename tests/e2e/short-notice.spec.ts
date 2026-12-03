import { expect, test } from '@playwright/test';
import { apiCall, login } from './helpers';
type Availability = { weekday: number; startTime: string; endTime: string; timezone: string };

test('today has quarter-hour starts and a short-notice lesson can be requested, accepted and paid', async ({ browser }) => {
  const tutor = await browser.newPage(), student = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let bookingId: string | undefined;
  let savedAvailability: Availability[] | undefined;
  try {
    await login(tutor, 'tutor@example.test'); await login(student, 'sam@example.test');
    const settings = await apiCall<{ testPaymentsAutoApprove: boolean; minBookingNoticeMin: number; slotStepMin: number; timezone: string }>(student, '/settings/public');
    test.skip(!settings.testPaymentsAutoApprove, 'Set Payments to simulated in Settings');
    expect(settings.minBookingNoticeMin).toBe(5); expect(settings.slotStepMin).toBe(15);
    savedAvailability = await apiCall<Availability[]>(tutor, '/availability');
    await apiCall(tutor, '/availability', Array.from({ length: 7 }, (_, weekday) => ({ weekday, startTime: '00:00', endTime: '23:59', timezone: settings.timezone })), 'PUT');
    const [pair] = await apiCall<{ id: string }[]>(student, '/pairs');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: settings.timezone }).format(new Date());
    const slots = await apiCall<string[]>(student, `/pairs/${pair!.id}/slots?date=${today}&duration=30`);
    // Leave a minute for the UI actions so the chosen slot cannot cross the five-minute boundary mid-test.
    const startAt = slots.find(value => new Date(value).getTime() >= Date.now() + 6 * 60_000);
    expect(startAt, 'An available short-notice slot today').toBeTruthy();
    expect(new Date(startAt!).getTime() - Date.now()).toBeLessThan(24 * 60 * 60_000);
    expect(slots.every(value => new Date(value).getUTCMinutes() % 15 === 0)).toBe(true);
    const label = new Intl.DateTimeFormat('en-GB', { timeZone: settings.timezone, hour: '2-digit', minute: '2-digit' }).format(new Date(startAt!));
    await student.goto('/bookings/new');
    await expect(student.getByText('Start times are every 15 minutes, at least 5 minutes from now.')).toBeVisible();
    await student.getByRole('button', { name: '30 min', exact: true }).click();
    await student.getByRole('button', { name: label, exact: true }).click();
    await student.screenshot({ path: 'evidence/short-notice-request-390.png', fullPage: true });
    await student.getByRole('button', { name: 'Send request', exact: true }).click();
    await expect(student).toHaveURL(/\/bookings\/[0-9a-f-]+$/); bookingId = student.url().split('/').at(-1)!;
    await tutor.goto(`/bookings/${bookingId}`); await tutor.getByLabel('Price for Sam Okafor').fill('30'); await tutor.getByRole('button', { name: 'Accept for £30', exact: true }).click();
    await expect(tutor.locator('main .status').first()).toHaveText('Awaiting payment');
    await student.goto(`/bookings/${bookingId}`); await expect(student.getByText(new RegExp(`Pay by .*${label} or the slot is released`))).toBeVisible();
    await student.getByRole('link', { name: 'Confirm and pay £30', exact: true }).click();
    await student.getByRole('checkbox').check(); await student.getByRole('button', { name: 'Pay £30', exact: true }).click();
    await expect(student.locator('.payment-result .status')).toHaveText('Confirmed');
    const detail = await apiCall<{ booking: { startAt: string; policySnapshot: { unpaidExpiryHours: number } } }>(student, `/bookings/${bookingId}`);
    expect(detail.booking.startAt).toBe(startAt); expect(detail.booking.policySnapshot.unpaidExpiryHours).toBe(0);
    await student.screenshot({ path: 'evidence/short-notice-confirmed-390.png', fullPage: true });
    await tutor.goto('/bookings/new'); await expect(tutor.getByLabel('Date', { exact: true })).toHaveValue(today);
    await expect(tutor.getByText('Start times are every 15 minutes, at least 5 minutes from now.')).toBeVisible();
    await tutor.screenshot({ path: 'evidence/short-notice-create-1280.png', fullPage: true });
  } finally {
    if (bookingId) await apiCall(tutor, `/bookings/${bookingId}/cancel`, { reason: 'Short-notice browser test complete' });
    if (savedAvailability) await apiCall(tutor, '/availability', savedAvailability, 'PUT');
    await tutor.close(); await student.close();
  }
});
