import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { Board, BoardElement } from '../../packages/shared/src';
import { apiCall, login } from './helpers';

const paste = (page: Page, text: string) => page.evaluate(text => {
  const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', text);
  document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}, text);
const contents = async (page: Page, board: Board) => (await apiCall<{ elements: BoardElement[] }>(page, `/boards/${board.id}/snapshot`)).elements;
const saved = (page: Page) => expect(page.locator('.board-save-status')).toHaveText('All changes saved');
async function openBoard(page: Page, board: Board) {
  await page.goto(`/room/${board.pairId}?board=${board.id}`);
  await expect(page.locator('.live-canvas')).toBeVisible(); await saved(page);
}

test('outside lessons, tutor and student paste text/images, undo and reload; parent remains read-only', async ({ browser }) => {
  const student = await browser.newPage(), tutor = await browser.newPage(), parent = await browser.newPage();
  await login(student, 'maya@example.test'); await login(tutor, 'tutor@example.test'); await login(parent, 'priya@example.test');
  const [pair] = await apiCall<{ id: string }[]>(student, '/pairs');
  const board = await apiCall<Board>(student, `/pairs/${pair!.id}/boards`, { title: 'Clipboard and saving' });
  try {
    for (const page of [student, tutor, parent]) await openBoard(page, board);
    await paste(student, 'Pasted student text\nSecond line'); await saved(student);
    await paste(tutor, 'Pasted tutor text'); await saved(tutor);
    await student.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 80; canvas.height = 60;
      canvas.getContext('2d')!.fillRect(0, 0, 80, 60);
      const blob = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!)));
      const clipboardData = new DataTransfer(); clipboardData.items.add(new File([blob], 'pasted.png', { type: 'image/png' }));
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    });
    await expect.poll(async () => (await contents(student, board)).filter(el => el.type === 'image').length).toBe(1); await saved(student);
    await paste(parent, 'Parent must not write');
    expect((await contents(student, board)).length).toBe(3);
    await student.getByRole('button', { name: 'Undo', exact: true }).click(); await saved(student);
    expect((await contents(student, board)).length).toBe(2);
    await student.getByRole('button', { name: 'Redo', exact: true }).click(); await saved(student);
    await student.reload(); await saved(student);
    expect((await contents(student, board)).length).toBe(3);
    await student.setViewportSize({ width: 390, height: 844 });
    await student.screenshot({ path: '.local/board-clipboard-phone.png' });
    await student.getByRole('button', { name: 'Full screen', exact: true }).click();
    await expect(student.getByRole('button', { name: 'Exit full screen', exact: true })).toBeVisible();
    await student.getByRole('button', { name: 'Exit full screen', exact: true }).click();
  } finally { await apiCall(student, `/boards/${board.id}`, { archived: true }, 'PATCH'); await Promise.all([student, tutor, parent].map(page => page.close())); }
});

test('offline edits in two browser tabs recover after both tabs close, then clear only after database save', async ({ browser }) => {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    const sockets: WebSocket[] = [], Native = window.WebSocket; let blocked = false;
    window.WebSocket = class extends Native { constructor(...args: ConstructorParameters<typeof WebSocket>) { super(...args); if (args[1] !== 'vite-hmr') { sockets.push(this); if (blocked) this.close(); } } };
    Object.assign(window, { closeBoardTestSockets: () => { blocked = true; sockets.forEach(socket => socket.close()); } });
  });
  const first = await context.newPage();
  await login(first, 'sam@example.test'); const second = await context.newPage();
  const [pair] = await apiCall<{ id: string }[]>(first, '/pairs');
  const board = await apiCall<Board>(first, `/pairs/${pair!.id}/boards`, { title: 'Offline tab recovery' });
  await openBoard(first, board); await openBoard(second, board);
  await context.setOffline(true);
  // Chromium's offline emulation leaves existing WebSockets open; explicitly drop those transports too.
  for (const page of [first, second]) await page.evaluate(() => (window as unknown as { closeBoardTestSockets(): void }).closeBoardTestSockets());
  await paste(first, 'Offline first tab'); await paste(second, 'Offline second tab');
  const drafts = (page: Page) => page.evaluate(boardId => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open('board-recovery', 1);
    request.onsuccess = () => { const db = request.result, rows = db.transaction('drafts').objectStore('drafts').getAll(); rows.onsuccess = () => { resolve(rows.result.filter(row => row.owner.endsWith(boardId)).length); db.close(); }; rows.onerror = () => reject(rows.error); };
  }), board.id);
  await expect.poll(() => drafts(first)).toBe(2);
  await first.close(); await second.close(); await context.setOffline(false);
  const restored = await context.newPage();
  try {
    await restored.goto('/'); expect((await contents(restored, board)).length).toBe(0);
    await openBoard(restored, board);
    await expect.poll(async () => (await contents(restored, board)).map(el => el.type === 'text' ? el.text : '').sort()).toEqual(['Offline first tab', 'Offline second tab']);
    await saved(restored); await expect.poll(() => drafts(restored)).toBe(0);
    await restored.reload(); await saved(restored); expect((await contents(restored, board)).length).toBe(2);
  } finally { await apiCall(restored, `/boards/${board.id}`, { archived: true }, 'PATCH'); await context.close(); }
});

test('both roles see scheduled-end and five-minute warnings, and the board remains usable after ten minutes', async ({ browser }) => {
  const tutor = await browser.newPage(), student = await browser.newPage();
  await login(tutor, 'tutor@example.test'); await login(student, 'sam@example.test');
  const [pair] = await apiCall<{ id: string }[]>(student, '/pairs');
  const board = await apiCall<Board>(student, `/pairs/${pair!.id}/boards`, { title: 'Lesson warning timing' });
  const id = randomUUID(), now = Date.now(), end = now + 10000;
  // Only booking time is a fixture; board authentication, sync and snapshots use the real servers.
  const booking = { id, pairId: pair!.id, startAt: new Date(end - 30 * 60000).toISOString(), durationMin: 30, priceMinor: 0, status: 'confirmed', createdBy: null, paidBy: null, note: '', createdAt: new Date(now).toISOString(), earlyStartRequestedAt: null, cancelledAt: null, cancelledBy: null, cancelReason: null, seriesId: null, graceUntil: null, policySnapshot: { cancelCutoffHours: 23, lateRescheduleHours: 24, rescheduleCutoffHours: 6, declineGraceHours: 2, unpaidExpiryHours: 24, coolingOffDays: 14 } };
  try {
    for (const page of [tutor, student]) {
      await page.clock.install({ time: now });
      await page.route(`**/api/bookings/${id}`, route => route.fulfill({ json: { booking, payments: [], refunds: [], reschedules: [] } }));
      await page.goto(`/room/${pair!.id}?board=${board.id}&booking=${id}`);
      await page.getByRole('button', { name: 'Draw without call' }).click({ force: true });
      await page.clock.fastForward(10000); await expect(page.getByRole('alert')).toContainText(/Lesson finished, auto-ending in (10:00|9:[0-5]\d)/);
      await page.clock.fastForward(5 * 60000); await expect(page.getByRole('alert')).toContainText(/Lesson finished, auto-ending in (5:00|4:[0-5]\d)/);
    }
    await student.setViewportSize({ width: 390, height: 844 });
    await student.screenshot({ path: '.local/board-warning-phone.png' });
    await paste(student, 'Final lesson work'); await student.clock.runFor(2000); await saved(student);
    for (const page of [tutor, student]) { await page.clock.fastForward(5 * 60000); await expect(page.getByRole('button', { name: 'Join call', exact: true })).toHaveCount(0); await expect(page.getByText('Lesson finished. The call has ended; your whiteboards remain available.')).toBeVisible(); }
    await paste(student, 'Work after the lesson'); await student.clock.runFor(2000); await saved(student);
    expect((await contents(student, board)).length).toBe(2);
  } finally { await apiCall(student, `/boards/${board.id}`, { archived: true }, 'PATCH'); await tutor.close(); await student.close(); }
});

test('standalone board visit times out after an hour without discarding saved work', async ({ page }) => {
  await login(page, 'sam@example.test'); const [pair] = await apiCall<{ id: string }[]>(page, '/pairs');
  const board = await apiCall<Board>(page, `/pairs/${pair!.id}/boards`, { title: 'Board timeout' });
  try {
    const now = Date.now(); await page.clock.install({ time: now });
    await openBoard(page, board); await paste(page, 'Saved before timeout'); await page.clock.runFor(2000); await saved(page);
    await page.clock.fastForward(60 * 60000);
    await expect(page.getByRole('dialog', { name: 'Board session finished' })).toBeVisible();
    expect((await contents(page, board)).length).toBe(1);
    await page.clock.setSystemTime(Date.now());
    await page.getByRole('button', { name: 'Start new board session' }).evaluate(button => (button as HTMLButtonElement).click());
    await expect(page.getByRole('dialog', { name: 'Board session finished' })).toHaveCount(0);
    await paste(page, 'Saved in next session'); await page.clock.runFor(2000); await saved(page);
    expect((await contents(page, board)).length).toBe(2);
  } finally { await apiCall(page, `/boards/${board.id}`, { archived: true }, 'PATCH'); }
});

test('save confirmation waits for database commit even when later edits arrive during a blocked write', async ({ page }) => {
  test.skip(process.env.TEST_BOARD_DATABASE !== 'true', 'Requires an explicitly disposable database');
  expect(process.env.NODE_ENV).not.toBe('production');
  const pg = createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg') as typeof import('pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }), lock = await pool.connect();
  await login(page, 'sam@example.test'); const [pair] = await apiCall<{ id: string }[]>(page, '/pairs');
  const board = await apiCall<Board>(page, `/pairs/${pair!.id}/boards`, { title: 'Database durability' });
  try {
    await openBoard(page, board); await paste(page, 'Before blocked write'); await saved(page);
    await lock.query('begin'); await lock.query('select name from yjs_documents where name=$1 for update', [board.id]);
    await paste(page, 'First blocked edit');
    await expect(page.locator('.board-save-status')).toContainText('Saving changes');
    await paste(page, 'Second blocked edit');
    // More than one save-barrier interval, while PostgreSQL deliberately prevents the write.
    await page.waitForTimeout(2200);
    expect((await contents(page, board)).length).toBe(1);
    await expect(page.locator('.board-save-status')).toContainText('Saving changes');
    await lock.query('commit'); await saved(page);
    expect((await contents(page, board)).length).toBe(3);
    await page.reload(); await saved(page); expect((await contents(page, board)).length).toBe(3);
  } finally { await lock.query('rollback'); lock.release(); await pool.end(); await apiCall(page, `/boards/${board.id}`, { archived: true }, 'PATCH'); }
});

test('manual End lesson commits unfinished ink and keeps the board open for both participants', async ({ browser }) => {
  test.skip(process.env.TEST_BOARD_DATABASE !== 'true', 'Requires an explicitly disposable database');
  expect(process.env.NODE_ENV).not.toBe('production');
  const pg = createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg') as typeof import('pg');
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }), bookingId = randomUUID();
  const tutor = await browser.newPage(), student = await browser.newPage();
  await login(tutor, 'tutor@example.test'); await login(student, 'sam@example.test');
  const [pair] = await apiCall<{ id: string }[]>(student, '/pairs');
  const board = await apiCall<Board>(tutor, `/pairs/${pair!.id}/boards`, { title: 'Manual end persistence' });
  try {
    const policy = { cancelCutoffHours: 23, lateRescheduleHours: 24, rescheduleCutoffHours: 6, declineGraceHours: 2, unpaidExpiryHours: 24, coolingOffDays: 14 };
    await pool.query("insert into bookings(id,pair_id,tutor_id,start_at,end_at,duration_min,price_minor,status,policy_snapshot) select $1,id,tutor_id,now()-interval '1 minute',now()+interval '29 minutes',30,0,'confirmed',$3 from pairs where id=$2", [bookingId, pair!.id, policy]);
    for (const page of [tutor, student]) {
      await page.goto(`/room/${pair!.id}?board=${board.id}&booking=${bookingId}`);
      await page.getByRole('button', { name: 'Draw without call' }).click();
    }
    await tutor.mouse.move(180, 220); await tutor.mouse.down(); await tutor.mouse.move(360, 300, { steps: 5 });
    await tutor.getByRole('button', { name: 'End lesson', exact: true }).evaluate(button => (button as HTMLButtonElement).click());
    await expect.poll(async () => (await apiCall<{ booking: { status: string } }>(tutor, `/bookings/${bookingId}`)).booking.status).toBe('completed');
    await tutor.mouse.up(); await saved(tutor); await expect(tutor).toHaveURL(/\/room\//);
    expect((await contents(tutor, board)).filter(el => el.type === 'stroke').length).toBe(1);
    await paste(student, 'After manual ending'); await saved(student);
    expect((await contents(tutor, board)).length).toBe(2);
  } finally { await pool.query('delete from bookings where id=$1', [bookingId]); await pool.end(); await apiCall(tutor, `/boards/${board.id}`, { archived: true }, 'PATCH'); await tutor.close(); await student.close(); }
});
