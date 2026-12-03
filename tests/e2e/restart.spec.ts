import { expect, test } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { apiCall, login } from './helpers';
import type { BoardElement, Pair } from '../../packages/shared/src';

// Run the two stages around an actual Compose restart. Kept explicit so an
// ordinary browser run never restarts a user's services.
test('board and login survive a full service restart', async ({ browser }) => {
  test.skip(!process.env.RESTART_STAGE, 'Requires before/after stages around an external Compose restart');
  const file = '.local/restart-fixture.json', stateFile = '.local/restart-session.json';
  if (process.env.RESTART_STAGE === 'before') {
    const context = await browser.newContext(), page = await context.newPage(); await login(page, 'sam@example.test');
    const pairs = await apiCall<Pair[]>(page, '/pairs'), pair = pairs[0]!;
    const board = await apiCall<{ id: string }>(page, `/pairs/${pair.id}/boards`, { title: 'Service restart acceptance' });
    const path = `/room/${pair.id}?board=${board.id}`; await page.goto(path);
    await expect(page.locator('.live-canvas')).toBeVisible(); await expect(page.locator('.board-presence[role="status"]')).toHaveCount(0);
    await page.mouse.move(200, 250); await page.mouse.down(); await page.mouse.move(420, 350, { steps: 7 }); await page.mouse.up();
    const snapshot = () => apiCall<{ elements: BoardElement[] }>(page, `/boards/${board.id}/snapshot`);
    await expect.poll(async () => (await snapshot()).elements.length).toBe(1);
    writeFileSync(file, JSON.stringify({ boardId: board.id, path, elements: (await snapshot()).elements }), { mode: 0o600 });
    writeFileSync(stateFile, JSON.stringify(await context.storageState()), { mode: 0o600 }); await context.close();
  } else {
    const fixture = JSON.parse(readFileSync(file, 'utf8')) as { boardId: string; path: string; elements: BoardElement[] };
    const context = await browser.newContext({ storageState: stateFile }), page = await context.newPage(); await page.goto(fixture.path);
    await expect(page.locator('.live-canvas')).toBeVisible(); await expect(page.locator('.board-presence[role="status"]')).toHaveCount(0);
    expect((await apiCall<{ elements: BoardElement[] }>(page, `/boards/${fixture.boardId}/snapshot`)).elements).toEqual(fixture.elements);
    const ink = await page.locator('.konvajs-content canvas').nth(1).evaluate(canvas => {
      const context = (canvas as HTMLCanvasElement).getContext('2d')!;
      return context.getImageData(210, 240, 220, 130).data.some((value, i) => i % 4 === 3 && value > 0);
    });
    expect(ink).toBe(true); await page.screenshot({ path: 'evidence/board-full-service-restart.png' });
    await apiCall(page, `/boards/${fixture.boardId}`, { archived: true }, 'PATCH'); await context.close();
  }
});
