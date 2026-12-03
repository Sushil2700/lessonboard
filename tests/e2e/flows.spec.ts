import { expect, test } from '@playwright/test';
import { apiCall, fixturePdf, login } from './helpers';
type Pair = { id: string; studentName: string; studentId: string };
test('student request, tutor price, checkout consent and cancellation', async ({ browser }) => {
  const student = await browser.newPage({ viewport: { width: 390, height: 844 } }), tutor = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await login(tutor, 'tutor@example.test');
  await apiCall(tutor, '/availability', Array.from({ length: 7 }, (_, weekday) => ({ weekday, startTime: '08:00', endTime: '22:00', timezone: 'Europe/London' })), 'PUT');
  await login(student, 'sam@example.test'); await student.getByRole('link', { name: 'Request a lesson', exact: true }).click();
  await student.getByRole('button', { name: 'Show more dates' }).click();
  const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  await student.getByLabel('Date', { exact: true }).fill(date);
  const firstSlot = student.locator('.slot-options').first().getByRole('button').first(); await expect(firstSlot).toBeVisible(); await firstSlot.click();
  await student.getByLabel('Note (optional)').fill('Browser acceptance lesson'); await student.getByRole('button', { name: 'Send request', exact: true }).click();
  await expect(student).toHaveURL(/\/bookings\/[0-9a-f-]+$/); const id = student.url().split('/').at(-1)!;
  await expect(student.locator('main .status').last()).toHaveText('Requested');
  await tutor.goto(`/bookings/${id}`); await tutor.getByLabel('Price for Sam Okafor').fill('30'); await tutor.getByRole('button', { name: 'Accept for £30', exact: true }).click();
  await expect(tutor.locator('main .status').first()).toHaveText('Awaiting payment');
  await student.reload(); await student.getByRole('link', { name: 'Confirm and pay £30', exact: true }).click();
  await expect(student.getByRole('button', { name: 'Pay £30', exact: true })).toBeDisabled();
  await student.getByRole('checkbox').check(); await expect(student.getByRole('button', { name: 'Pay £30', exact: true })).toBeEnabled();
  await student.screenshot({ path: 'evidence/checkout-consent-390.png', fullPage: true });
  // Provider confirmation is covered by signed-webhook server tests, not by a fabricated success redirect.
  await student.goto(`/bookings/${id}/payment/success`); await expect(student.getByRole('heading', { name: 'Confirming your payment' })).toBeVisible();
  await student.goto(`/bookings/${id}`); await student.getByRole('button', { name: 'Cancel booking', exact: true }).click();
  await expect(student.locator('.modal')).toContainText('Full refund'); await student.locator('.modal').getByRole('button', { name: 'Cancel booking', exact: true }).click();
  await expect(student.locator('main .status').first()).toHaveText('Cancelled');
  await student.close(); await tutor.close();
});
test('PDF upload, all 40 pages, navigation and zoom', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 }); await login(page, 'sam@example.test');
  const pairs = await apiCall<Pair[]>(page, '/pairs'); await page.goto(`/room/${pairs[0]!.id}`);
  await page.locator('input[type=file]').setInputFiles({ name: 'forty-pages.pdf', mimeType: 'application/pdf', buffer: fixturePdf(40) });
  await expect(page.getByRole('heading', { name: 'Where should this go?' })).toBeVisible();
  await page.screenshot({ path: 'evidence/upload-choice-1280.png' });
  await page.getByRole('button', { name: 'Open on a new board', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'forty-pages.pdf', exact: true }).last()).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('PDF page', { exact: true }).locator('option')).toHaveCount(40);
  await page.getByLabel('PDF page', { exact: true }).selectOption({ index: 39 });
  await expect(page.getByLabel('PDF page', { exact: true })).toHaveValue(await page.getByLabel('PDF page', { exact: true }).locator('option').last().getAttribute('value') as string);
  await expect.poll(() => page.locator('.konvajs-content canvas').first().evaluate(canvas => {
    const el = canvas as HTMLCanvasElement, pixels = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data;
    let ink = 0; for (let i = 0; i < pixels.length; i += 4) if (pixels[i]! < 100 && pixels[i + 1]! < 100 && pixels[i + 2]! < 100 && pixels[i + 3]! > 200) ink++;
    return ink;
  })).toBeGreaterThan(100);
  await page.screenshot({ path: 'evidence/pdf-page-40.png' });
  for (let i = 0; i < 5; i++) await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(page.locator('.zoom-controls')).toContainText('305%');
  await page.screenshot({ path: 'evidence/pdf-40-pages-305-percent.png' });
  const boards = await apiCall<{ id: string; title: string }[]>(page, `/pairs/${pairs[0]!.id}/boards`), board = boards.filter(b => b.title === 'forty-pages.pdf').at(-1)!;
  await expect.poll(async () => (await apiCall<{ elements: { type: string }[] }>(page, `/boards/${board.id}/snapshot`)).elements.filter(e => e.type === 'pdfPage').length).toBe(40);
  await apiCall(page, `/boards/${board.id}`, { archived: true }, 'PATCH');
});
test('a minor sees parent payment guidance and their parent can cancel from home', async ({ browser }) => {
  const tutor = await browser.newPage(), child = await browser.newPage(), parent = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await login(tutor, 'tutor@example.test'); await login(child, 'maya@example.test'); await login(parent, 'priya@example.test');
  const [pair] = await apiCall<Pair[]>(child, '/pairs'), date = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10);
  const slots = await apiCall<string[]>(tutor, `/pairs/${pair!.id}/slots?date=${date}&duration=60`);
  const { booking } = await apiCall<{ booking: { id: string } }>(tutor, '/bookings', { pairId: pair!.id, startAt: slots[0], durationMin: 60, priceMinor: 3000, note: 'Parent browser acceptance' });
  await child.reload(); await expect(child.getByText('Your parent confirms and pays', { exact: true })).toBeVisible();
  await expect(child.getByRole('link', { name: 'Confirm and pay £30', exact: true })).toHaveCount(0);
  await parent.reload(); await expect(parent.locator(`a[href="/bookings/${booking.id}/payment"]`)).toBeVisible();
  await parent.screenshot({ path: 'evidence/parent-home-payment-390.png' });
  await parent.locator(`a[href="/bookings/${booking.id}?cancel=1"]`).click();
  await expect(parent.locator('.modal')).toContainText('Full refund');
  await parent.locator('.modal').getByRole('button', { name: 'Cancel booking', exact: true }).click();
  await expect(parent.locator('main .status').first()).toHaveText('Cancelled');
  await tutor.close(); await child.close(); await parent.close();
});
test('both clients converge after thirty seconds offline', async ({ browser }) => {
  const a = await browser.newContext(), b = await browser.newContext(), student = await a.newPage(), tutor = await b.newPage();
  await login(student, 'sam@example.test'); await login(tutor, 'tutor@example.test');
  const pairs = await apiCall<Pair[]>(student, '/pairs');
  const board = await apiCall<{ id: string }>(student, `/pairs/${pairs[0]!.id}/boards`, { title: `Offline ${Date.now()}` });
  const path = `/room/${pairs[0]!.id}?board=${board.id}`; await student.goto(path); await tutor.goto(path);
  for (const page of [student, tutor]) { await expect(page.locator('.live-canvas')).toBeVisible(); await expect(page.locator('.board-presence[role="status"]')).toHaveCount(0); }
  await a.setOffline(true);
  for (const [page, y] of [[student, 200], [tutor, 400]] as const) { await page.mouse.move(150, y); await page.mouse.down(); await page.mouse.move(440, y + 80, { steps: 8 }); await page.mouse.up(); }
  await student.waitForTimeout(30_000); await a.setOffline(false);
  const count = async () => (await apiCall<{ elements: unknown[] }>(student, `/boards/${board.id}/snapshot`)).elements.length;
  await expect.poll(count, { timeout: 30_000 }).toBe(2);
  await student.getByRole('button', { name: 'Undo', exact: true }).click(); await expect.poll(count).toBe(1);
  await student.screenshot({ path: 'evidence/offline-reconvergence.png' });
  await apiCall(student, `/boards/${board.id}`, { archived: true }, 'PATCH'); await a.close(); await b.close();
});
