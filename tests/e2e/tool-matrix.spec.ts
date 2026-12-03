import { expect, test, type Page } from '@playwright/test';
import type { BoardElement } from '../../packages/shared/src/index';
import { apiCall, login } from './helpers';

async function gesture(page: Page, pointerType: string, from: [number, number], to = from) {
  if (pointerType === 'mouse') { await page.mouse.move(...from); await page.mouse.down(); await page.mouse.move(...to, { steps: 8 }); await page.mouse.up(); return; }
  await page.getByLabel('Whiteboard canvas').evaluate((host, { pointerType, from, to }) => {
    // Synthetic input checks tool dispatch, not physical device pressure or latency.
    host.setPointerCapture = () => {};
    for (const [type, point] of [['pointerdown', from], ['pointermove', to], ['pointerup', to]] as const) host.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, pointerId: 41, clientX: point[0], clientY: point[1], pressure: .5, buttons: type === 'pointerup' ? 0 : 1 }));
  }, { pointerType, from, to });
}
for (const pointer of ['mouse', 'pen', 'touch']) test(`${pointer} tools create, erase and undo ink, shapes and text`, async ({ page }) => {
  await login(page, 'sam@example.test'); const [pair] = await apiCall<{ id: string }[]>(page, '/pairs');
  const board = await apiCall<{ id: string }>(page, `/pairs/${pair!.id}/boards`, { title: `${pointer} tools acceptance` });
  const snapshot = async () => (await apiCall<{ elements: BoardElement[] }>(page, `/boards/${board.id}/snapshot`)).elements;
  await page.goto(`/room/${pair!.id}?board=${board.id}`); await expect(page.locator('.live-canvas')).toBeVisible(); await expect(page.getByRole('tab', { selected: true })).toHaveText(`${pointer} tools acceptance`); await expect(page.locator('.board-presence[role="status"]')).toHaveCount(0);
  await gesture(page, pointer, [100, 160], [220, 180]); await expect.poll(async () => (await snapshot()).length).toBe(1);
  await page.getByRole('button', { name: 'Highlighter', exact: true }).click(); await gesture(page, pointer, [100, 230], [220, 230]);
  await expect.poll(async () => (await snapshot()).some(e => e.type === 'stroke' && e.tool === 'highlighter')).toBe(true);
  await page.getByRole('button', { name: 'Size', exact: true }).click(); await page.getByRole('button', { name: 'Size 4', exact: true }).click(); await page.getByTitle('Close tools').click();
  for (const [i, shape] of ['Line', 'Arrow', 'Rectangle', 'Ellipse'].entries()) {
    await page.getByRole('button', { name: 'Shapes', exact: true }).click(); await page.getByRole('button', { name: shape, exact: true }).click();
    await gesture(page, pointer, [320 + i * 170, 200], [440 + i * 170, 320]);
  }
  await expect.poll(async () => (await snapshot()).filter(e => e.type === 'shape').length).toBe(4);
  await page.getByRole('button', { name: 'Text', exact: true }).click(); await gesture(page, pointer, [150, 400]);
  await page.getByLabel('Board text', { exact: true }).fill('Working through the problem'); await page.getByLabel('Board text', { exact: true }).press('Control+Enter');
  await expect.poll(async () => (await snapshot()).filter(e => e.type === 'text').length).toBe(1);
  await page.getByRole('button', { name: 'Eraser', exact: true }).click();
  await gesture(page, pointer, [705, 250], [735, 270]); // Empty centre of the rectangle.
  expect((await snapshot()).length).toBe(7);
  await gesture(page, pointer, [775, 255], [785, 265]);
  await expect.poll(async () => (await snapshot()).length).toBe(6);
  await page.getByRole('button', { name: 'Undo', exact: true }).click(); await expect.poll(async () => (await snapshot()).length).toBe(7);
  await page.getByRole('button', { name: 'Select', exact: true }).click(); await gesture(page, pointer, [70, 130], [1020, 470]);
  await page.getByTitle('More tools').click(); await page.getByRole('button', { name: 'Delete selected', exact: true }).click();
  await expect.poll(async () => (await snapshot()).length).toBe(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click(); await expect.poll(async () => (await snapshot()).length).toBe(7);
  await apiCall(page, `/boards/${board.id}`, { archived: true }, 'PATCH');
});

test('board tabs add, rename, reorder, archive and restore without losing their content', async ({ page }) => {
  await login(page, 'tutor@example.test'); const [pair] = await apiCall<{ id: string }[]>(page, '/pairs');
  await page.goto(`/room/${pair!.id}`); await page.getByTitle('Add board', { exact: true }).click();
  await expect(page.getByRole('tab', { selected: true })).toHaveText('Untitled board');
  await page.getByTitle('Board options', { exact: true }).click(); const title = `Tab acceptance ${Date.now()}`;
  await page.getByLabel('Name', { exact: true }).fill(title); await page.getByRole('button', { name: 'Save name', exact: true }).click();
  await expect(page.getByRole('tab', { selected: true })).toHaveText(title);
  await gesture(page, 'mouse', [100, 200], [400, 240]);
  const boards = () => apiCall<{ id: string; title: string; archivedAt: string | null; sortOrder: number }[]>(page, `/pairs/${pair!.id}/boards`), original = (await boards()).find(b => b.title === title)!;
  await expect.poll(async () => (await apiCall<{ elements: BoardElement[] }>(page, `/boards/${original.id}/snapshot`)).elements.length).toBe(1);
  await page.getByTitle('Board options', { exact: true }).click(); await page.getByRole('button', { name: 'Move left', exact: true }).click();
  await expect.poll(async () => (await boards()).find(b => b.id === original.id)?.sortOrder).toBeLessThan(original.sortOrder);
  await page.getByRole('button', { name: 'Archive board', exact: true }).click(); await expect(page.getByRole('tab', { name: title, exact: true })).toHaveCount(0);
  await page.goto(`/students/${pair!.id}`); await page.locator('.list-row').filter({ hasText: title }).getByRole('button', { name: 'Restore', exact: true }).click();
  await page.goto(`/room/${pair!.id}?board=${original.id}`); await expect(page.getByRole('tab', { selected: true })).toHaveText(title);
  expect((await apiCall<{ elements: BoardElement[] }>(page, `/boards/${original.id}/snapshot`)).elements).toHaveLength(1);
  await apiCall(page, `/boards/${original.id}`, { archived: true }, 'PATCH');
});
