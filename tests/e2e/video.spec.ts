import { expect, test } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { apiCall, login } from './helpers';
const fixturePath = process.env.VIDEO_FIXTURE ?? '.local/video-fixture.json';
test('local LiveKit call carries media and the board survives a call disconnect', async ({ browser }) => {
  test.skip(!process.env.TEST_VIDEO || !existsSync(fixturePath), 'Requires the explicit development LiveKit fixture; no real provider payment is implied');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as { bookingId: string; pairId: string };
  const first = await browser.newContext({ permissions: ['camera', 'microphone'] }), second = await browser.newContext({ permissions: ['camera', 'microphone'] });
  for (const context of [first, second]) await context.addInitScript(() => {
    const peers: RTCPeerConnection[] = [], Original = window.RTCPeerConnection;
    Object.assign(window, { mediaPeers: peers });
    window.RTCPeerConnection = class extends Original { constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) { super(...args); peers.push(this); } };
  });
  const student = await first.newPage(), tutor = await second.newPage(); await login(student, 'sam@example.test'); await login(tutor, 'tutor@example.test');
  const board = await apiCall<{ id: string }>(student, `/pairs/${fixture.pairId}/boards`, { title: 'Local video acceptance' });
  const path = `/room/${fixture.pairId}?board=${board.id}&booking=${fixture.bookingId}`; await student.goto(path); await tutor.goto(path);
  for (const page of [student, tutor]) {
    await expect(page.getByRole('meter', { name: 'Microphone input level' })).toBeVisible();
    await page.getByRole('button', { name: 'Join lesson', exact: true }).click();
  }
  for (const page of [student, tutor]) {
    await expect(page.locator('.video-drag')).toContainText('Lesson call', { timeout: 45000 });
    await expect(page.locator('.video-tile video')).toHaveCount(2);
    await expect.poll(() => page.locator('.video-tile video').evaluateAll(videos => videos.every(video => (video as HTMLVideoElement).videoWidth > 0)), { timeout: 45000 }).toBe(true);
    await expect(page.getByRole('button', { name: 'Mute microphone', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => page.evaluate(async () => {
      const peers = (window as unknown as { mediaPeers: RTCPeerConnection[] }).mediaPeers;
      const stats = await Promise.all(peers.filter(p => p.connectionState !== 'closed').map(p => p.getStats()));
      return stats.some(report => [...report.values()].some(stat => stat.type === 'inbound-rtp' && stat.kind === 'audio' && stat.packetsReceived > 0));
    })).toBe(true);
  }
  // Collapsing remote video must keep the same audio element and stream playing.
  await student.getByRole('button', { name: 'Float video', exact: true }).click();
  const remoteAudio = student.locator('.video-tile:not(.self) audio');
  await expect.poll(() => remoteAudio.evaluate(element => !!(element as HTMLAudioElement).srcObject && !(element as HTMLAudioElement).paused)).toBe(true);
  const streamId = await remoteAudio.evaluate(element => ((element as HTMLAudioElement).srcObject as MediaStream).id);
  await student.getByRole('button', { name: 'Collapse video', exact: true }).click();
  await expect(student.locator('.video-tiles')).toBeHidden();
  await expect.poll(() => remoteAudio.evaluate(element => ({ id: ((element as HTMLAudioElement).srcObject as MediaStream)?.id, playing: !(element as HTMLAudioElement).paused })) ).toEqual({ id: streamId, playing: true });
  await student.getByRole('button', { name: 'Show video', exact: true }).click();
  await student.getByRole('button', { name: 'Dock video to the side', exact: true }).click();
  await tutor.getByRole('button', { name: 'Lock student view to this screen', exact: true }).click(); await expect(student.locator('.view-lock-notice')).toBeVisible();
  await tutor.getByRole('button', { name: 'Unlock student view', exact: true }).click(); await expect(student.locator('.view-lock-notice')).toHaveCount(0);
  const tabletContext = await browser.newContext({ permissions: ['camera', 'microphone'] }), tablet = await tabletContext.newPage();
  await login(tablet, 'sam@example.test'); await tablet.goto(path);
  await tablet.getByRole('button', { name: 'Draw without call', exact: true }).click(); await expect(tablet.locator('.video-panel')).toHaveCount(0);
  await expect(student.locator('.video-drag')).toContainText('Lesson call');
  await tablet.getByRole('button', { name: 'Join call', exact: true }).click();
  await tablet.getByRole('button', { name: 'Join lesson', exact: true }).click();
  await expect(tablet.locator('.video-drag')).toContainText('Lesson call', { timeout: 45000 });
  await expect(tutor.locator('.video-tile video')).toHaveCount(3); await expect(student.locator('.video-drag')).toContainText('Lesson call');
  await expect(student.locator('.video-tile video')).toHaveCount(2); // Do not play back the same account's other microphone.
  await tablet.getByRole('button', { name: 'Leave call', exact: true }).click(); await expect(tutor.locator('.video-tile video')).toHaveCount(2);
  await tabletContext.close();
  await student.getByRole('button', { name: 'Mute microphone', exact: true }).click(); await expect(tutor.locator('.video-caption').filter({ hasText: 'Sam Okafor' })).toContainText('Muted');
  await student.getByRole('button', { name: 'Call devices', exact: true }).click(); await student.getByLabel('Audio only', { exact: true }).check(); await expect(student.getByRole('button', { name: 'Turn camera on' })).toBeDisabled();
  await student.screenshot({ path: 'evidence/local-video-audio-only.png' });
  await student.getByRole('button', { name: 'Leave call', exact: true }).click(); await expect(student.getByRole('button', { name: 'Reconnect call' })).toBeVisible();
  await student.mouse.move(150, 200); await student.mouse.down(); await student.mouse.move(400, 250, { steps: 6 }); await student.mouse.up();
  await expect.poll(async () => (await apiCall<{ elements: unknown[] }>(tutor, `/boards/${board.id}/snapshot`)).elements.length).toBe(1);
  await student.getByRole('button', { name: 'Reconnect call' }).click(); await expect(student.locator('.video-drag')).toContainText('Lesson call', { timeout: 45000 });
  await expect(student.getByRole('button', { name: 'Unmute microphone', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await student.getByRole('button', { name: 'Unmute microphone', exact: true }).click();
  await student.getByLabel('Audio only', { exact: true }).uncheck();
  await expect.poll(() => tutor.locator('.video-tile video').evaluateAll(videos => videos.every(video => (video as HTMLVideoElement).videoWidth > 0))).toBe(true);
  await student.getByRole('button', { name: 'Turn camera off', exact: true }).click();
  await student.getByLabel('Audio only', { exact: true }).check(); await student.getByLabel('Audio only', { exact: true }).uncheck();
  await expect(student.getByRole('button', { name: 'Turn camera on', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await student.getByRole('button', { name: 'Turn camera on', exact: true }).click();
  if (process.env.TEST_END_CALL) {
    await apiCall(tutor, `/bookings/${fixture.bookingId}/end`, {});
    await expect(student.getByText('The lesson call has ended. Your whiteboard stays available.')).toBeVisible();
    const response = await student.request.post(`/api/bookings/${fixture.bookingId}/join`, { headers: { Origin: new URL(student.url()).origin, 'x-csrf-token': (await apiCall<{ csrf: string }>(student, '/me')).csrf }, data: {} });
    expect(response.status()).toBe(403); expect(await response.text()).toContain('ended this lesson call');
  }
  await apiCall(student, `/boards/${board.id}`, { archived: true }, 'PATCH'); await first.close(); await second.close();
});
