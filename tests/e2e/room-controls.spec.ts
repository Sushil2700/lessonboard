import { expect, test, type Page } from '@playwright/test';
import type { Board, Viewport } from '../../packages/shared/src/index';
import { apiCall, login, syncAddress } from './helpers';

const viewport = async (page: Page) => JSON.parse((await page.getByLabel('Whiteboard canvas').getAttribute('data-viewport'))!) as Viewport;
async function follows(page: Page, source: Page) {
  await expect.poll(async () => {
    const a = await viewport(page), b = await viewport(source);
    return Math.abs(a.x + a.width / 2 - b.x - b.width / 2) < 1 && Math.abs(a.y + a.height / 2 - b.y - b.height / 2) < 1 && a.width >= b.width - 1 && a.height >= b.height - 1 && Math.min(Math.abs(a.width - b.width), Math.abs(a.height - b.height)) < 1;
  }).toBe(true);
}
for (const pointerType of ['mouse', 'pen', 'touch']) test(`${pointerType} can move and delete tabs directly in the strip`, async ({ page }) => {
  await login(page, 'sam@example.test'); const [pair] = await apiCall<{ id: string }[]>(page, '/pairs');
  const original = (await apiCall<Board[]>(page, `/pairs/${pair!.id}/boards`)).filter(board => !board.archivedAt);
  const made: Board[] = [];
  try {
    for (const title of ['A', 'B', 'C']) made.push(await apiCall<Board>(page, `/pairs/${pair!.id}/boards`, { title: `${pointerType} tab ${title}` }));
    for (const board of made) await apiCall(page, `/pairs/${pair!.id}/boards/reorder`, { boardId: board.id, beforeId: original[0]?.id ?? null });
    await page.goto(`/room/${pair!.id}?board=${made[0]!.id}`); await expect(page.getByRole('tab', { selected: true })).toHaveText(made[0]!.title);
    const handle = page.getByRole('button', { name: `Move ${made[0]!.title}`, exact: true }), target = page.locator(`[data-board-id="${made[2]!.id}"]`);
    const from = (await handle.boundingBox())!, to = (await target.boundingBox())!;
    if (pointerType === 'mouse') { await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down(); await page.mouse.move(to.x + 4, from.y + from.height / 2, { steps: 12 }); await page.mouse.up(); }
    else await handle.evaluate((element, { pointerType, from, to }) => {
      element.setPointerCapture = () => {};
      for (const [type, x] of [['pointerdown', from.x + from.width / 2], ['pointermove', to.x + 4], ['pointerup', to.x + 4]] as const) element.dispatchEvent(new PointerEvent(type, { pointerType, pointerId: 17, button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true, clientX: x, clientY: from.y + from.height / 2 }));
    }, { pointerType, from, to });
    const order = async () => (await apiCall<Board[]>(page, `/pairs/${pair!.id}/boards`)).filter(board => made.some(item => item.id === board.id)).map(board => board.id);
    await expect.poll(order).toEqual([made[1]!.id, made[0]!.id, made[2]!.id]);
    await page.reload(); await expect(page.getByRole('tab', { selected: true })).toHaveText(made[0]!.title);
    await page.getByRole('button', { name: `Move ${made[0]!.title}`, exact: true }).press('ArrowLeft'); await expect.poll(order).toEqual(made.map(board => board.id));
    await page.getByRole('button', { name: `Delete ${made[0]!.title}`, exact: true }).click(); await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(page.getByRole('tab', { name: made[0]!.title, exact: true })).toBeVisible();
    await page.getByRole('button', { name: `Delete ${made[0]!.title}`, exact: true }).click(); await page.getByRole('button', { name: 'Delete tab', exact: true }).click();
    await expect(page.getByRole('tab', { name: made[0]!.title, exact: true })).toHaveCount(0); await expect(page.locator('.live-canvas')).toBeVisible();
    await page.reload(); await expect(page.getByRole('tab', { name: made[0]!.title, exact: true })).toHaveCount(0);
  } finally { for (const board of made) await apiCall(page, `/boards/${board.id}`, { archived: true }, 'PATCH'); }
});

test('four devices show independent outlines and follow the selected tutor device across boards', async ({ browser }) => {
  const contexts = await Promise.all([{ width: 1000, height: 760 }, { width: 1440, height: 900 }, { width: 900, height: 700 }, { width: 1280, height: 800 }].map(viewport => browser.newContext({ viewport })));
  const labels = ['Tutor tablet', 'Tutor laptop', 'Student tablet', 'Student laptop'];
  for (const [index, context] of contexts.entries()) await context.addInitScript(name => localStorage.setItem('board-device-name', name), labels[index]!);
  const [tutor, tutorLaptop, student, studentLaptop] = await Promise.all(contexts.map(context => context.newPage())) as [Page, Page, Page, Page];
  const pages = [tutor, tutorLaptop, student, studentLaptop], errors: string[] = [];
  pages.forEach(page => page.on('pageerror', error => errors.push(error.message)));
  const boards: Board[] = [];
  try {
    for (const [index, page] of pages.entries()) await login(page, index < 2 ? 'tutor@example.test' : 'sam@example.test');
    const [pair] = await apiCall<{ id: string }[]>(student, '/pairs');
    for (const title of ['View controls one', 'View controls two']) boards.push(await apiCall<Board>(student, `/pairs/${pair!.id}/boards`, { title }));
    boards.push(await apiCall<Board>(student, `/pairs/${pair!.id}/boards`, { title: 'View controls code', kind: 'code' }));
    for (const page of pages) await page.goto(`/room/${pair!.id}?board=${boards[0]!.id}`);
    for (const page of pages) await expect(page.locator('.viewport-outline')).toHaveCount(3);
    await tutor.getByRole('button', { name: 'Lock student view to this screen', exact: true }).click();
    await expect(tutorLaptop.getByRole('button', { name: /^Locked to Tutor tablet/ })).toBeVisible(); await expect(student.getByRole('button', { name: /^View locked by/ })).toBeDisabled();
    for (const page of [student, studentLaptop]) { await expect(page.locator('.view-lock-notice')).toContainText('Tutor tablet'); await follows(page, tutor); await expect(page.getByRole('button', { name: 'Zoom in', exact: true })).toBeDisabled(); }
    await tutor.mouse.move(600, 300); await tutor.mouse.wheel(160, 220); await tutor.getByRole('button', { name: 'Zoom in', exact: true }).click();
    for (const page of [student, studentLaptop]) await follows(page, tutor);
    await studentLaptop.reload(); await follows(studentLaptop, tutor); await expect(studentLaptop.locator('.view-lock-notice')).toContainText('Tutor tablet');
    await student.setViewportSize({ width: 390, height: 844 }); await follows(student, tutor); await student.screenshot({ path: 'evidence/view-tracking-phone.png' }); await student.setViewportSize({ width: 900, height: 700 }); await follows(student, tutor);
    // The phone-shaped view also passes `follows`; wait until the view is refitted to the larger canvas.
    await expect.poll(async () => { const view = await viewport(student), box = (await student.getByLabel('Whiteboard canvas').boundingBox())!; return Math.abs(view.width / view.height - box.width / box.height) < .01; }).toBe(true);
    const before = await viewport(student); await student.mouse.move(500, 400); await student.mouse.wheel(400, 500); await expect.poll(() => viewport(student)).toEqual(before);
    await student.mouse.move(150, 300); await student.mouse.down(); await student.mouse.move(350, 330, { steps: 6 }); await student.mouse.up();
    await expect.poll(async () => (await apiCall<{ elements: unknown[] }>(student, `/boards/${boards[0]!.id}/snapshot`)).elements.length).toBe(1);
    await tutor.locator(`[data-board-id="${boards[1]!.id}"]`).getByRole('tab').click();
    for (const page of [student, studentLaptop]) { await expect(page.getByRole('tab', { selected: true })).toHaveText(boards[1]!.title); await follows(page, tutor); }
    await expect(tutorLaptop.getByRole('tab', { selected: true })).toHaveText(boards[0]!.title);
    await tutor.locator(`[data-board-id="${boards[2]!.id}"]`).getByRole('tab').click();
    await tutor.locator('.cm-content').fill(Array.from({ length: 100 }, (_, index) => `print(${index})`).join('\n'));
    for (const page of [student, studentLaptop]) { await expect(page.getByRole('tab', { selected: true })).toContainText(boards[2]!.title); await expect(page.locator('.cm-content')).toContainText('print(99)'); }
    await tutor.locator('.cm-scroller').evaluate(element => { element.scrollTop = 400; });
    for (const page of [student, studentLaptop]) await expect.poll(async () => JSON.parse((await page.locator('.code-host').getAttribute('data-viewport'))!).y).toBe(400);
    await tutor.locator(`[data-board-id="${boards[1]!.id}"]`).getByRole('tab').click(); for (const page of [student, studentLaptop]) await follows(page, tutor);
    await tutor.getByRole('button', { name: 'Unlock student view', exact: true }).click(); await expect(student.locator('.view-lock-notice')).toHaveCount(0);
    const independent = await viewport(student); await student.mouse.move(500, 300); await student.mouse.wheel(0, 200); await expect.poll(async () => (await viewport(student)).y).toBeGreaterThan(independent.y);
    await tutor.getByRole('button', { name: 'Lock student view to this screen', exact: true }).click(); await expect(student.locator('.view-lock-notice')).toBeVisible();
    await contexts[0]!.close(); await expect(student.locator('.view-lock-notice')).toHaveCount(0); await expect(tutorLaptop.getByRole('button', { name: 'Lock student view to this screen', exact: true })).toBeVisible();
    await student.screenshot({ path: 'evidence/view-tracking-student.png' });
    expect(errors).toEqual([]);
  } finally { for (const board of boards) await apiCall(student, `/boards/${board.id}`, { archived: true }, 'PATCH'); await Promise.all(contexts.map(context => context.close())); }
});

test('room server rejects forged lock commands and cross-pair views', async ({ browser }) => {
  const { HocuspocusProvider } = await import('@hocuspocus/provider'), Y = await import('yjs');
  const tutor = await browser.newPage(), student = await browser.newPage(), parent = await browser.newPage();
  await login(tutor, 'tutor@example.test'); await login(student, 'maya@example.test'); await login(parent, 'priya@example.test');
  const [pair] = await apiCall<{ id: string }[]>(student, '/pairs'), other = (await apiCall<{ id: string }[]>(tutor, '/pairs')).find(item => item.id !== pair!.id)!;
  const board = await apiCall<Board>(tutor, `/pairs/${pair!.id}/boards`, { title: 'Presence permission check' }), [otherBoard] = await apiCall<Board[]>(tutor, `/pairs/${other.id}/boards`);
  const syncUrl = syncAddress(tutor);
  const clients: { provider: InstanceType<typeof HocuspocusProvider>; doc: InstanceType<typeof Y.Doc>; id: string; error: string; leaderId: string | null; closed: number }[] = [];
  try {
    for (const page of [tutor, student, parent]) {
      const { token } = await apiCall<{ token: string }>(page, `/pairs/${pair!.id}/room-token`, {}), doc = new Y.Doc();
      const client = { doc, id: '', error: '', leaderId: null as string | null, closed: 0, provider: null as unknown as InstanceType<typeof HocuspocusProvider> };
      client.provider = new HocuspocusProvider({ url: syncUrl, name: `room:${pair!.id}`, document: doc, token, onSynced: ({ state }) => { if (state) client.provider.sendStateless(JSON.stringify({ type: 'hello' })); }, onClose: () => { client.closed++; }, onStateless: ({ payload }) => {
        const message = JSON.parse(payload); if (message.type === 'welcome') client.id = message.deviceId; if (message.type === 'room-error') client.error = message.message; if (message.type === 'room') client.leaderId = message.leaderId;
      } }); clients.push(client);
    }
    for (const client of clients) await expect.poll(() => client.id).not.toBe('');
    const send = (index: number, message: object) => clients[index]!.provider.sendStateless(JSON.stringify(message));
    send(0, { type: 'view', boardId: board.id, device: 'Tutor tablet', viewport: { x: 10, y: 20, width: 500, height: 400 } });
    send(0, { type: 'lock', deviceId: clients[0]!.id }); await expect.poll(() => clients[1]!.leaderId).toBe(clients[0]!.id);
    send(1, { type: 'lock', deviceId: clients[1]!.id, role: 'tutor' }); await expect.poll(() => clients[1]!.error).toContain('Only the tutor');
    send(2, { type: 'lock', deviceId: null }); await expect.poll(() => clients[2]!.error).toContain('Only the tutor'); expect(clients[0]!.leaderId).toBe(clients[0]!.id);
    send(1, { type: 'view', boardId: otherBoard!.id, device: 'Forged view', viewport: { x: 0, y: 0, width: 100, height: 100 } }); await expect.poll(() => clients[1]!.error).toContain('Active board not found');
    await apiCall(student, '/auth/logout', {}); const before = clients[1]!.closed; send(1, { type: 'hello' }); await expect.poll(() => clients[1]!.closed).toBeGreaterThan(before);
  } finally { clients.forEach(client => { client.provider.destroy(); client.doc.destroy(); }); await apiCall(tutor, `/boards/${board.id}`, { archived: true }, 'PATCH'); await Promise.all([tutor, student, parent].map(page => page.close())); }
});
