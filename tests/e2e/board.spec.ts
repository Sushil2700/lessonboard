import { test, expect, type Page } from '@playwright/test';
import { apiCall, login } from './helpers';
async function stroke(page: Page, y: number) { await page.mouse.move(150, y); await page.mouse.down(); await page.mouse.move(450, y + 100, { steps: 5 }); await page.mouse.up(); }
test('sign-in design at phone and desktop sizes', async ({ page }) => {
  await page.goto('/'); await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  for (const size of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) { await page.setViewportSize(size); await page.screenshot({ path: `evidence/login-${size.width}.png` }); }
});
test('two clients draw, undo locally, and retain the board after reload', async ({ browser }) => {
  const first = await browser.newContext(), second = await browser.newContext();
  const student = await first.newPage(), tutor = await second.newPage();
  const errors: string[] = []; student.on('pageerror', e => errors.push(e.message)); tutor.on('pageerror', e => errors.push(e.message));
  await login(student, 'sam@example.test'); await student.getByRole('button', { name: 'Open whiteboards' }).click();
  await student.getByRole('button', { name: 'Add board', exact: true }).click();
  await expect(student.getByRole('tab', { name: 'Untitled board' }).last()).toBeVisible();
  const workspaceUrl = student.url(); await login(tutor, 'tutor@example.test'); await tutor.goto(workspaceUrl);
  await tutor.getByRole('tab', { name: 'Untitled board' }).last().click();
  await expect(student.locator('.live-canvas')).toBeVisible(); await expect(tutor.locator('.live-canvas')).toBeVisible();
  await expect(student.locator('.board-presence[role="status"]')).toHaveCount(0); await expect(tutor.locator('.board-presence[role="status"]')).toHaveCount(0);
  const boardId = await student.evaluate(async () => { const id = location.pathname.split('/').at(-1); const list = await (await fetch(`/api/pairs/${id}/boards`)).json(); return list.at(-1).id as string; });
  const snapshot = async () => (await (await student.request.get(`/api/boards/${boardId}/snapshot`)).json()).elements as { authorId: string }[];
  await stroke(student, 200); await stroke(tutor, 420);
  await expect.poll(async () => (await snapshot()).length).toBe(2);
  await student.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(async () => (await snapshot()).length).toBe(1);
  const remaining = await snapshot();
  const tutorSession = await (await tutor.request.get('/api/me')).json();
  expect(remaining[0]?.authorId).toBe(tutorSession.user.id);
  await student.screenshot({ path: 'evidence/board-after-local-undo.png' });
  await student.reload(); await expect(student.getByRole('tab', { name: 'Untitled board' }).last()).toBeVisible();
  await student.getByRole('tab', { name: 'Untitled board' }).last().click();
  await expect(student.locator('.board-presence[role="status"]')).toHaveCount(0);
  await expect.poll(async () => (await snapshot()).length).toBe(1);
  await student.screenshot({ path: 'evidence/board-reloaded.png' });
  expect(errors).toEqual([]);
  await apiCall(student, `/boards/${boardId}`, { archived: true }, 'PATCH');
  await first.close(); await second.close();
});
