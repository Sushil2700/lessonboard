import { test, expect } from '@playwright/test';
import type { Board } from '../../packages/shared/src/index';
import { login, apiCall, syncAddress } from './helpers';

test('shared scientific calculator follows edits, mode and history across tabs, offline and reload', async ({ browser }) => {
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  const [tutor, student, parent] = await Promise.all(contexts.map(context => context.newPage()));
  await login(tutor!, 'tutor@example.test'); await login(student!, 'maya@example.test'); await login(parent!, 'priya@example.test');
  const [pair] = await apiCall<{ id: string }[]>(student!, '/pairs');
  const board = await apiCall<Board>(tutor!, `/pairs/${pair!.id}/boards`, { title: 'Calculator check', kind: 'whiteboard' });
  const code = await apiCall<Board>(tutor!, `/pairs/${pair!.id}/boards`, { title: 'Calculator code check', kind: 'code' });
  const room = `/room/${pair!.id}?board=${board.id}`;
  try {
    await Promise.all([tutor!, student!, parent!].map(page => page.goto(room)));
    for (const page of [tutor!, student!, parent!]) await expect(page.locator('.calculator-status')).toContainText('up to date');
    // Opening presents the calculator to everyone already connected.
    await tutor!.getByRole('button', { name: 'Shared calculator', exact: true }).click();
    for (const page of [tutor!, student!, parent!]) await expect(page.getByRole('region', { name: 'Shared calculator', exact: true })).toBeVisible();
    const input = (page: typeof tutor) => page!.getByRole('textbox', { name: 'Shared expression', exact: true });
    await tutor!.getByRole('button', { name: 'DEG', exact: true }).click();
    await input(tutor).fill('sin(30)+2^3'); await expect(input(student)).toHaveValue('sin(30)+2^3');
    await input(student).press('Enter');
    for (const page of [tutor!, student!, parent!]) {
      await expect(page.getByLabel('Calculation history')).toContainText('8.5');
      await expect(page.getByLabel('Calculator result')).toHaveText('8.5');
    }
    await expect(input(parent)).toHaveAttribute('readonly', ''); await expect(parent!.getByRole('button', { name: 'Calculate', exact: true })).toBeDisabled();
    await tutor!.locator(`[data-board-id="${code.id}"]`).getByRole('tab').click();
    await expect(tutor!.locator('.cm-content')).toBeVisible(); await expect(input(tutor)).toHaveValue('sin(30)+2^3');
    await student!.getByRole('button', { name: 'RAD', exact: true }).click(); await expect(tutor!.getByRole('button', { name: 'RAD', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await contexts[1]!.setOffline(true); await input(student).fill('sqrt(81)'); await expect(input(tutor)).not.toHaveValue('sqrt(81)');
    await contexts[1]!.setOffline(false); await expect(input(tutor)).toHaveValue('sqrt(81)'); await input(tutor).press('Enter');
    await tutor!.reload(); await tutor!.getByRole('button', { name: 'Shared calculator', exact: true }).click();
    await expect(tutor!.getByLabel('Calculation history')).toContainText('sqrt(81)');
    const panel = tutor!.getByRole('region', { name: 'Shared calculator', exact: true });
    const before = (await panel.boundingBox())!;
    await tutor!.getByRole('button', { name: 'Move Shared calculator', exact: true }).focus(); await tutor!.keyboard.press('ArrowRight');
    await expect.poll(async () => (await panel.boundingBox())!.x).toBe(before.x + 20);
    await tutor!.getByRole('button', { name: 'Resize Shared calculator', exact: true }).focus(); await tutor!.keyboard.press('ArrowRight');
    await expect.poll(async () => (await panel.boundingBox())!.width).toBe(before.width + 20);
    await tutor!.setViewportSize({ width: 390, height: 844 });
    await expect.poll(async () => { const box = (await panel.boundingBox())!; return box.x >= 0 && box.x + box.width <= 390; }).toBe(true);
    await tutor!.getByRole('button', { name: 'Minimise calculator', exact: true }).click(); await expect(panel).toBeHidden();
    await expect(student!.getByRole('region', { name: 'Shared calculator', exact: true })).toBeVisible();
  } finally {
    await apiCall(tutor!, `/boards/${board.id}`, { archived: true }, 'PATCH'); await apiCall(tutor!, `/boards/${code.id}`, { archived: true }, 'PATCH');
    await Promise.all(contexts.map(context => context.close()));
  }
});

test('sync rejects forged calculator writes and tokens for a different workspace document', async ({ browser }) => {
  const { HocuspocusProvider } = await import('@hocuspocus/provider'), Y = await import('yjs');
  const tutor = await browser.newPage(), parent = await browser.newPage();
  await login(tutor, 'tutor@example.test'); await login(parent, 'priya@example.test');
  const [pair] = await apiCall<{ id: string }[]>(parent, '/pairs'), syncUrl = syncAddress(tutor);
  const clients: { provider: InstanceType<typeof HocuspocusProvider>; doc: InstanceType<typeof Y.Doc>; synced: boolean; closed: boolean }[] = [];
  const connect = async (page: typeof tutor) => {
    const { token } = await apiCall<{ token: string }>(page, `/pairs/${pair!.id}/calculator-token`, {}), doc = new Y.Doc();
    const client = { doc, synced: false, closed: false, provider: null as unknown as InstanceType<typeof HocuspocusProvider> };
    client.provider = new HocuspocusProvider({ url: syncUrl, name: `calculator:${pair!.id}`, document: doc, token, onSynced: ({ state }) => { client.synced = state; }, onClose: () => { client.closed = true; } });
    clients.push(client); await expect.poll(() => client.synced).toBe(true); return client;
  };
  try {
    const writer = await connect(tutor), reader = await connect(parent);
    const text = writer.doc.getText('expression'); text.delete(0, text.length); text.insert(0, '2+3');
    await expect.poll(() => reader.doc.getText('expression').toString()).toBe('2+3');
    reader.doc.getText('expression').insert(0, 'FORGED');
    // Read-only connections stay open but the server drops their updates, as for whiteboards.
    writer.doc.getMap('calculator').set('mode', 'rad'); await expect.poll(() => reader.doc.getMap('calculator').get('mode')).toBe('rad');
    expect(text.toString()).toBe('2+3'); const fresh = await connect(tutor); expect(fresh.doc.getText('expression').toString()).toBe('2+3');
    const { token } = await apiCall<{ token: string }>(tutor, `/pairs/${pair!.id}/calculator-token`, {});
    let rejected = false; const wrong = new HocuspocusProvider({ url: syncUrl, name: `calculator:${crypto.randomUUID()}`, document: new Y.Doc(), token, onAuthenticationFailed: () => { rejected = true; } });
    try { await expect.poll(() => rejected).toBe(true); } finally { wrong.destroy(); wrong.document.destroy(); }
    const revocable = await connect(parent); await apiCall(parent, '/auth/logout', {});
    revocable.provider.sendStateless('recheck'); await expect.poll(() => revocable.closed).toBe(true);
  } finally { clients.forEach(client => { client.provider.destroy(); client.doc.destroy(); }); await Promise.all([tutor.close(), parent.close()]); }
});
