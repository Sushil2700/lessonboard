import { expect, test } from '@playwright/test';
import { apiCall, fixturePdf, login } from './helpers';
import type { Thread } from '../../packages/shared/src';

test('SSE delivers messages, unread counts, attachments and read receipts', async ({ browser }) => {
  const one = await browser.newContext(), two = await browser.newContext(), student = await one.newPage(), tutor = await two.newPage();
  await login(student, 'sam@example.test'); await login(tutor, 'tutor@example.test');
  const [thread] = await apiCall<Thread[]>(student, '/threads');
  await tutor.goto(`/messages/${thread!.id}`); await expect(tutor.getByRole('textbox')).toBeVisible();
  const text = `Please review the practice question ${Date.now()}.`;
  await tutor.getByRole('textbox').fill(text); await tutor.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(student.locator('nav .badge')).toBeVisible({ timeout: 5000 });
  await student.goto('/messages'); await expect(student.getByText(text, { exact: true })).toBeVisible();
  await expect(student.locator('nav .badge')).toHaveCount(0);
  await expect(tutor.locator('.message').filter({ hasText: text })).toContainText('Read', { timeout: 5000 });
  await student.locator('input[type=file]').setInputFiles({ name: 'practice-answer.pdf', mimeType: 'application/pdf', buffer: fixturePdf(1) });
  await expect(student.locator('.attachment-preview')).toContainText('practice-answer.pdf');
  await student.getByRole('textbox').fill('Here is my working.'); await student.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(tutor.getByRole('button', { name: /practice-answer.pdf/ }).last()).toBeVisible({ timeout: 5000 });
  await student.setViewportSize({ width: 390, height: 844 }); await student.screenshot({ path: 'evidence/messages-390.png' });
  await tutor.setViewportSize({ width: 1440, height: 900 }); await tutor.screenshot({ path: 'evidence/tutor-messages-1440.png' });
  await one.close(); await two.close();
});
