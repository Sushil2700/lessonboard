import { expect, test, type Page } from '@playwright/test';
import { apiCall, login, syncAddress } from './helpers';
import type { BoardElement } from '../../packages/shared/src/index';
type Pair = { id: string };
const codeText = (page: Page) => page.locator('.cm-content').evaluate(host => {
  const copy = host.cloneNode(true) as HTMLElement; copy.querySelectorAll('.cm-ySelectionCaret').forEach(node => node.remove());
  return [...copy.querySelectorAll('.cm-line')].map(line => line.textContent?.replace(/\u2060/g, '') ?? '').join('\n');
});
test('pen samples preserve pressure, discard predictions, reject palm ink and support the eraser button', async ({ page }) => {
  await login(page, 'sam@example.test'); const [pair] = await apiCall<Pair[]>(page, '/pairs');
  const board = await apiCall<{ id: string }>(page, `/pairs/${pair!.id}/boards`, { title: 'Pointer input acceptance' });
  await page.goto(`/room/${pair!.id}?board=${board.id}&debug=1`); await expect(page.locator('.board-presence[role="status"]')).toHaveCount(0);
  const snapshot = async () => (await apiCall<{ elements: BoardElement[] }>(page, `/boards/${board.id}/snapshot`)).elements;
  await page.getByLabel('Whiteboard canvas').evaluate(host => {
    // Synthetic events exercise coalesced/predicted samples; physical capture is covered by mouse tests.
    host.setPointerCapture = () => {};
    const r = host.getBoundingClientRect();
    const sample = (x: number, y: number, pressure: number) => new PointerEvent('pointermove', { pointerType: 'pen', pointerId: 10, clientX: x + r.left, clientY: y + r.top, pressure, buttons: 1 });
    host.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 98, clientX: r.left + 500, clientY: r.top + 300, buttons: 1 }));
    host.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'pen', pointerId: 10, clientX: r.left + 100, clientY: r.top + 200, pressure: .2, buttons: 1 }));
    host.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 99, clientX: r.left + 510, clientY: r.top + 310, buttons: 1 }));
    const move = sample(400, 200, .8);
    Object.defineProperty(move, 'getCoalescedEvents', { value: () => [sample(200, 200, .4), sample(400, 200, .8)] });
    Object.defineProperty(move, 'getPredictedEvents', { value: () => [sample(999, 999, .9)] }); host.dispatchEvent(move);
    host.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'pen', pointerId: 10, clientX: r.left + 400, clientY: r.top + 200 }));
    for (const pointerId of [98, 99]) host.dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', pointerId, clientX: r.left + 510, clientY: r.top + 310 }));
    for (const type of ['pointerdown', 'pointerup']) host.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', pointerId: 11, clientX: r.left + 500, clientY: r.top + 400, buttons: type === 'pointerdown' ? 1 : 0 }));
  });
  await expect.poll(async () => (await snapshot()).length).toBe(1);
  const element = (await snapshot())[0]!;
  expect(element.type === 'stroke' && element.points).toEqual([100, 200, .2, 200, 200, .4, 400, 200, .8]);
  expect(element.type === 'stroke' && element.simulatePressure).toBe(false);
  await page.getByLabel('Whiteboard canvas').evaluate(host => {
    const r = host.getBoundingClientRect();
    for (const [type, y] of [['pointerdown', 100], ['pointermove', 300], ['pointerup', 300]] as const) host.dispatchEvent(new PointerEvent(type, { pointerType: 'pen', pointerId: 12, clientX: r.left + 300, clientY: r.top + y, pressure: .5, buttons: type === 'pointerup' ? 0 : 2, button: 2 }));
  });
  await expect.poll(async () => (await snapshot()).length).toBe(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click(); await expect.poll(async () => (await snapshot()).length).toBe(1);
  await apiCall(page, `/boards/${board.id}`, { archived: true }, 'PATCH');
});
test('code edits converge and all four languages synchronise', async ({ browser }) => {
  const a = await browser.newContext(), b = await browser.newContext(), student = await a.newPage(), tutor = await b.newPage();
  await login(student, 'sam@example.test'); await login(tutor, 'tutor@example.test');
  const [pair] = await apiCall<Pair[]>(student, '/pairs');
  const board = await apiCall<{ id: string }>(student, `/pairs/${pair!.id}/boards`, { title: 'Collaborative code acceptance', kind: 'code' });
  const path = `/room/${pair!.id}?board=${board.id}`; await student.goto(path); await tutor.goto(path);
  await expect(student.locator('.cm-content')).toBeVisible(); await expect(tutor.locator('.cm-content')).toBeVisible();
  await Promise.all([student.locator('.cm-content').pressSequentially('student = 1\n'), tutor.locator('.cm-content').pressSequentially('tutor = 2\n')]);
  await expect.poll(async () => (await codeText(student)) === (await codeText(tutor))).toBe(true);
  // Concurrent character insertions may interleave, but every entered character is retained.
  const content = await codeText(student); expect([...content].sort().join('')).toBe([...'student = 1\ntutor = 2\n'].sort().join(''));
  for (const language of ['java', 'sql', 'html', 'python']) { await student.getByLabel('Code language').selectOption(language); await expect(tutor.getByLabel('Code language')).toHaveValue(language); }
  await student.screenshot({ path: 'evidence/code-two-client-light.png' });
  await student.getByRole('button', { name: 'Dark', exact: true }).click(); await expect(student.locator('.cm-editor')).toHaveCSS('background-color', 'rgb(22, 23, 25)');
  await expect(student.locator('.lesson-top')).toHaveCSS('background-color', 'rgb(28, 29, 32)');
  await student.screenshot({ path: 'evidence/code-two-client-dark.png' });
  await student.reload(); await expect.poll(() => codeText(student)).toBe(content);
  await apiCall(student, `/boards/${board.id}`, { archived: true }, 'PATCH'); await a.close(); await b.close();
});
test('lasso selection moves and resizes several objects as one undoable action', async ({ page }) => {
  await login(page, 'sam@example.test'); const [pair] = await apiCall<Pair[]>(page, '/pairs');
  const board = await apiCall<{ id: string }>(page, `/pairs/${pair!.id}/boards`, { title: 'Selection acceptance' });
  await page.goto(`/room/${pair!.id}?board=${board.id}`); await expect(page.locator('.board-presence[role="status"]')).toHaveCount(0);
  const snapshot = async () => (await apiCall<{ elements: BoardElement[] }>(page, `/boards/${board.id}/snapshot`)).elements;
  await page.getByRole('button', { name: 'Shapes', exact: true }).click(); await page.getByRole('button', { name: 'Rectangle', exact: true }).click();
  for (const x of [200, 400]) { await page.mouse.move(x, 200); await page.mouse.down(); await page.mouse.move(x + 100, 300, { steps: 4 }); await page.mouse.up(); }
  await expect.poll(async () => (await snapshot()).length).toBe(2); const originals = await snapshot();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.mouse.move(150, 150); await page.mouse.down(); await page.mouse.move(550, 350, { steps: 4 }); await page.mouse.up();
  await page.mouse.move(240, 200); await page.mouse.down(); await page.mouse.move(300, 250, { steps: 8 }); await page.mouse.up();
  await expect.poll(async () => (await snapshot()).map(e => 'x' in e ? e.x : 0).sort()).toEqual([260, 460]);
  await page.getByRole('button', { name: 'Undo', exact: true }).click(); await expect.poll(snapshot).toEqual(originals);
  await page.getByRole('button', { name: 'Redo', exact: true }).click(); await expect.poll(async () => (await snapshot()).map(e => 'x' in e ? e.x : 0).sort()).toEqual([260, 460]);
  const moved = await snapshot();
  // Bottom-right transform handle includes the shape's half-stroke width.
  await page.mouse.move(562, 352); await page.mouse.down(); await page.mouse.move(622, 382, { steps: 8 }); await page.mouse.up();
  await expect.poll(async () => (await snapshot()).every(e => 'w' in e && e.w > 110)).toBe(true);
  await page.getByRole('button', { name: 'Undo', exact: true }).click(); await expect.poll(snapshot).toEqual(moved);
  await apiCall(page, `/boards/${board.id}`, { archived: true }, 'PATCH');
});
test('a parent websocket cannot write even with a modified client', async ({ browser }) => {
  const { HocuspocusProvider } = await import('@hocuspocus/provider'), Y = await import('yjs');
  const parent = await browser.newPage(), tutor = await browser.newPage(); await login(parent, 'priya@example.test'); await login(tutor, 'tutor@example.test');
  const [pair] = await apiCall<Pair[]>(parent, '/pairs'); const board = await apiCall<{ id: string }>(tutor, `/pairs/${pair!.id}/boards`, { title: 'Read-only enforcement' });
  const { token } = await apiCall<{ token: string }>(parent, `/boards/${board.id}/token`, {});
  const syncUrl = syncAddress(parent);
  const doc = new Y.Doc(); let synced = false, disconnects = 0;
  const provider = new HocuspocusProvider({ url: syncUrl, name: board.id, document: doc, token, onSynced: () => { synced = true; }, onClose: () => { disconnects++; } });
  try {
    await expect.poll(() => synced).toBe(true);
    // A malicious client can edit its own document; the server must reject this update.
    doc.getText('code').insert(0, 'Unauthorised parent change');
    doc.getMap('elements').set('attempt', { type: 'text', text: 'Unauthorised' });
    await tutor.goto(`/room/${pair!.id}?board=${board.id}`); await expect(tutor.locator('.live-canvas')).toBeVisible(); await expect(tutor.locator('.board-presence[role="status"]')).toHaveCount(0);
    await tutor.mouse.move(150, 200); await tutor.mouse.down(); await tutor.mouse.move(300, 250, { steps: 4 }); await tutor.mouse.up();
    await expect.poll(() => doc.getMap('elements').size).toBe(2); // Remote tutor update arrived after the attempted write.
    const persisted = await apiCall<{ elements: BoardElement[]; code: string }>(tutor, `/boards/${board.id}/snapshot`);
    expect(persisted.elements).toHaveLength(1); expect(persisted.elements[0]!.type).toBe('stroke'); expect(persisted.code).toBe('');
    provider.awareness?.setLocalState(null); const before = disconnects;
    await apiCall(parent, '/auth/logout', {});
    await expect.poll(() => disconnects, { timeout: 35_000 }).toBeGreaterThan(before);
  } finally { provider.destroy(); doc.destroy(); await apiCall(tutor, `/boards/${board.id}`, { archived: true }, 'PATCH'); await parent.close(); await tutor.close(); }
});
