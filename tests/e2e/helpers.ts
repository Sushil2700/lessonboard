import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
const accounts = JSON.parse(readFileSync(process.env.DEMO_ACCOUNTS_FILE ?? '.local/demo-accounts.json', 'utf8')) as { password: string };
export async function login(page: Page, email: string) {
  await page.goto('/'); await page.getByLabel('Email', { exact: true }).fill(email); await page.getByLabel('Password', { exact: true }).fill(accounts.password);
  const response = page.waitForResponse(r => r.url().endsWith('/api/auth/login') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click(); const result = await response;
  expect(result.ok(), result.ok() ? 'Signed in' : await result.text()).toBe(true);
  if ((await result.json()).needsConsent) {
    await page.getByRole('checkbox', { name: 'I agree to the Terms and Privacy Policy.' }).check();
    await page.getByRole('button', { name: 'Accept updated terms', exact: true }).click();
  }
  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();
}
/** The collaboration socket on the server the page was opened from. */
export const syncAddress = (page: Page) => new URL('/sync', page.url()).href.replace(/^http/, 'ws');
export async function apiCall<T>(page: Page, path: string, data?: unknown, method?: string): Promise<T> {
  const me = (await (await page.request.get('/api/me')).json()) as { csrf: string };
  const response = await page.request.fetch(`/api${path}`, { method: method ?? (data === undefined ? 'GET' : 'POST'), headers: { Origin: new URL(page.url()).origin, 'X-CSRF-Token': me.csrf }, data });
  expect(response.ok(), await response.text()).toBe(true); return response.json();
}
export function fixturePdf(pages: number) {
  const objects: string[] = ['', '<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const children: string[] = [];
  for (let page = 1; page <= pages; page++) {
    const id = objects.length, text = `BT /F1 22 Tf 72 720 Td (PDF test - page ${page}) Tj ET`;
    children.push(`${id} 0 R`); objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`, `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`);
  }
  objects[2] = `<< /Type /Pages /Count ${pages} /Kids [${children.join(' ')}] >>`;
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  for (let i = 1; i < objects.length; i++) { offsets.push(Buffer.byteLength(pdf)); pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf); pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n `).join('\n')}\ntrailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}
