import { expect, test } from '@playwright/test';
import { loadEnvFile } from 'node:process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import * as Y from 'yjs';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { apiCall, login, syncAddress } from './helpers';
const apiRequire = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const pg = apiRequire('pg') as typeof import('pg');

test('logout and expired sessions provide a route back to sign in', async ({ browser }) => {
  const page = await browser.newPage(); await login(page, 'sam@example.test');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/); await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await page.goto('/lessons'); await expect(page.getByRole('heading', { name: 'Sign in to continue' })).toBeVisible();
  await page.getByRole('link', { name: 'Go to sign in' }).click(); await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
  await login(page, 'sam@example.test'); await apiCall(page, '/auth/logout', {});
  await page.getByRole('link', { name: 'Lessons', exact: true }).click();
  await page.getByRole('link', { name: 'Request a lesson', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to continue' })).toBeVisible();
  await page.getByRole('link', { name: 'Go to sign in' }).click(); await expect(page).toHaveURL(/\/login$/);
  await page.close();
});

test('every role can preview devices and leaving the lobby releases them', async ({ browser }) => {
  test.skip(!process.env.TEST_VIDEO, 'Needs synthetic media devices');
  for (const [email, width] of [['sam@example.test', 1440], ['tutor@example.test', 1280], ['priya@example.test', 390]] as const) {
    const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width, height: 900 } }), page = await context.newPage();
    await context.addInitScript(() => { const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); const streams: MediaStream[] = []; Object.assign(window, { lobbyStreams: streams }); navigator.mediaDevices.getUserMedia = async constraints => { const stream = await original(constraints); streams.push(stream); return stream; }; });
    await login(page, email); await page.getByRole('link', { name: 'Camera and microphone lobby' }).click();
    await expect(page.getByText('Devices ready', { exact: true })).toBeVisible();
    await expect.poll(() => page.locator('.camera-preview').evaluate(video => (video as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
    await expect.poll(() => page.getByRole('meter', { name: 'Microphone input level' }).evaluate(meter => (meter as HTMLMeterElement).value)).toBeGreaterThan(0);
    await page.screenshot({ path: `evidence/device-lobby-${width}.png`, fullPage: true });
    await page.getByRole('link', { name: 'Back', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { lobbyStreams: MediaStream[] }).lobbyStreams.every(stream => stream.getTracks().every(track => track.readyState === 'ended')))).toBe(true);
    await context.close();
  }
});

test('private connection test synchronises drawing, carries media and expires on the server', async ({ browser }) => {
  test.skip(!process.env.TEST_VIDEO, 'Needs synthetic media devices');
  loadEnvFile('.env'); expect(process.env.NODE_ENV).not.toBe('production');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] }), page = await context.newPage();
  let provider: HocuspocusProvider | undefined, doc: Y.Doc | undefined, testId = '';
  try {
    await login(page, 'sam@example.test'); await page.getByRole('button', { name: 'Test connection and whiteboard' }).click();
    await expect(page).toHaveURL(/\/connection-test\//); testId = page.url().split('/').at(-1)!;
    const session = await apiCall<{ id: string; expiresAt: string }>(page, `/connection-tests/${testId}`); expect(new Date(session.expiresAt).getTime() - Date.now()).toBeGreaterThan(290_000);
    // The first tab is named after the test, so every device opens the same `test:<id>/<id>` document.
    const token = await apiCall<{ token: string }>(page, `/connection-tests/${testId}/token`, { tab: testId }), settings = { syncUrl: syncAddress(page) };
    doc = new Y.Doc(); let synced = false;
    provider = new HocuspocusProvider({ url: settings.syncUrl, name: `test:${testId}/${testId}`, document: doc, token: token.token, onSynced: ({ state }) => { synced = state; } });
    await expect.poll(() => synced).toBe(true); await expect(page.getByText(/Showing what the server sends back/)).toBeVisible();
    const box = (await page.locator('.live-canvas').boundingBox())!;
    await page.mouse.move(box.x + 30, box.y + 50); await page.mouse.down(); await page.mouse.move(box.x + 160, box.y + 100, { steps: 10 }); await page.mouse.up();
    await expect.poll(() => doc!.getMap('elements').size).toBe(1); await expect(page.getByText(/Shown after server round trip · \d+ ms/)).toBeVisible();
    await expect.poll(async () => { const row = (await pool.query('select state from connection_test_documents where test_id=$1 and tab_id=$1', [testId])).rows[0]; if (!row?.state) return 0; const copy = new Y.Doc(); Y.applyUpdate(copy, row.state); const count = copy.getMap('elements').size; copy.destroy(); return count; }).toBe(1);
    await page.reload(); await expect(page.getByText(/Showing what the server sends back/)).toBeVisible();
    await page.getByRole('button', { name: 'Connect test call', exact: true }).click();
    await expect(page.locator('.video-drag')).toContainText('Test call'); await expect.poll(() => page.locator('.video-tile video').evaluate(video => (video as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
    await page.screenshot({ path: 'evidence/connection-test-active.png', fullPage: true });
    // Shorten only this disposable test row, then authenticate a modified client
    // with its new deadline so we can prove the server closes an idle connection.
    provider.destroy(); doc.destroy(); doc = new Y.Doc(); let closed = 0, connected = false;
    await pool.query("update connection_tests set expires_at=now()+interval '4 seconds' where id=$1", [testId]);
    const shortToken = await apiCall<{ token: string }>(page, `/connection-tests/${testId}/token`, {});
    provider = new HocuspocusProvider({ url: settings.syncUrl, name: `test:${testId}`, document: doc, token: shortToken.token, onSynced: ({ state }) => { connected = state; }, onClose: () => { closed++; } });
    await expect.poll(() => connected).toBe(true); provider.awareness?.setLocalState(null);
    await expect.poll(() => closed, { timeout: 8000 }).toBeGreaterThan(0);
    await expect(page.getByText('The lesson call has ended. Your whiteboard stays available.')).toBeVisible();
    const denied = await page.request.get(`/api/connection-tests/${testId}`); expect([404, 410]).toContain(denied.status());
    await expect.poll(async () => (await pool.query('select id from connection_tests where id=$1', [testId])).rowCount).toBe(0);
    await page.reload(); await expect(page.getByRole('link', { name: 'Back to Home' })).toBeVisible();
  } finally { provider?.destroy(); doc?.destroy(); if (testId) await pool.query('update connection_tests set expires_at=now() where id=$1', [testId]); await context.close(); await pool.end(); }
});

test('parent permission enables child confirmation and can be withdrawn', async ({ browser }) => {
  const parent = await browser.newPage({ viewport: { width: 390, height: 900 } }), child = await browser.newPage(), tutor = await browser.newPage();
  let bookingId = '', pairId = '', original = false;
  try {
    await login(parent, 'priya@example.test'); await login(child, 'maya@example.test'); await login(tutor, 'tutor@example.test');
    test.skip(!(await apiCall<{ testPaymentsAutoApprove: boolean }>(child, '/settings/public')).testPaymentsAutoApprove, 'Set Payments to simulated in Settings');
    const [pair] = await apiCall<{ id: string }[]>(parent, '/pairs'); pairId = pair!.id; original = (await apiCall<{ ownAllowed: boolean }>(parent, `/pairs/${pairId}/confirmation-permission`)).ownAllowed;
    await apiCall(parent, `/pairs/${pairId}/confirmation-permission`, { allowed: false }, 'PUT');
    let startAt: string | undefined; for (let days = 3; days < 10 && !startAt; days++) { const date = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10); [startAt] = await apiCall<string[]>(tutor, `/pairs/${pairId}/slots?date=${date}&duration=30`); }
    expect(startAt).toBeTruthy(); const result = await apiCall<{ booking: { id: string } }>(tutor, '/bookings', { pairId, startAt, durationMin: 30, priceMinor: 3000, note: 'Parent permission browser test' }); bookingId = result.booking.id;
    await child.goto(`/bookings/${bookingId}`); await expect(child.getByText('Your parent needs to confirm and pay.')).toBeVisible();
    await parent.goto('/settings'); const toggle = parent.getByRole('switch', { name: 'Allow Maya Patel to confirm bookings' }); await toggle.check(); await expect(toggle).toBeChecked();
    await parent.reload(); await expect(toggle).toBeChecked(); await parent.screenshot({ path: 'evidence/parent-confirmation-permission.png', fullPage: true });
    await child.reload(); await child.getByRole('link', { name: 'Confirm and pay £30', exact: true }).click();
    await child.getByRole('checkbox').check(); await child.getByRole('button', { name: 'Pay £30', exact: true }).click(); await expect(child).toHaveURL(/\/payment\/success$/);
    const detail = await apiCall<{ booking: { status: string } }>(child, `/bookings/${bookingId}`); expect(detail.booking.status).toBe('confirmed');
    await toggle.uncheck(); await expect(toggle).not.toBeChecked(); await expect.poll(async () => (await apiCall<{ allowed: boolean }>(child, `/pairs/${pairId}/confirmation-permission`)).allowed).toBe(false);
  } finally { if (bookingId) await apiCall(tutor, `/bookings/${bookingId}/cancel`, { reason: 'Permission test complete' }); if (pairId) await apiCall(parent, `/pairs/${pairId}/confirmation-permission`, { allowed: original }, 'PUT'); await parent.close(); await child.close(); await tutor.close(); }
});

test('tutor can save and edit a report after a lesson and the family can read it', async ({ browser }) => {
  loadEnvFile('.env'); expect(process.env.NODE_ENV).not.toBe('production'); const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }), bookingId = randomUUID();
  const tutor = await browser.newPage(), child = await browser.newPage(), parent = await browser.newPage();
  try {
    await pool.query("insert into bookings(id,pair_id,tutor_id,start_at,end_at,duration_min,price_minor,status,policy_snapshot,note) select $1,p.id,p.tutor_id,now()-interval '2 days',now()-interval '2 days'+interval '30 minutes',30,3000,'completed',b.policy_snapshot,'Disposable lesson-report browser fixture' from pairs p join users u on u.id=p.student_id join bookings b on b.pair_id=p.id where u.email='maya@example.test' limit 1", [bookingId]);
    await login(tutor, 'tutor@example.test'); await tutor.goto(`/bookings/${bookingId}`);
    await tutor.getByLabel('Lesson summary', { exact: true }).fill('We practised equivalent fractions.'); await tutor.getByLabel('Homework', { exact: true }).fill('Complete questions 1–5.'); await tutor.getByLabel('Next steps', { exact: true }).fill('Adding fractions.'); await tutor.getByRole('button', { name: 'Save lesson report' }).click(); await expect(tutor.getByText('Lesson report saved.')).toBeVisible();
    await tutor.reload(); await tutor.getByRole('button', { name: 'Edit lesson report' }).click(); await tutor.getByLabel('Lesson summary', { exact: true }).fill('We practised equivalent fractions and simplifying.'); await tutor.getByRole('button', { name: 'Save lesson report' }).click();
    for (const [page, email] of [[child, 'maya@example.test'], [parent, 'priya@example.test']] as const) { await login(page, email); await page.goto(`/bookings/${bookingId}`); await expect(page.getByText('We practised equivalent fractions and simplifying.', { exact: true })).toBeVisible(); await expect(page.getByRole('button', { name: 'Edit lesson report' })).toHaveCount(0); }
    await parent.screenshot({ path: 'evidence/lesson-report-family.png', fullPage: true });
  } finally { await pool.query('delete from bookings where id=$1', [bookingId]); await pool.end(); await tutor.close(); await child.close(); await parent.close(); }
});
