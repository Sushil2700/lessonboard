import { describe, expect, it } from 'vitest';
import { RoomPresence } from './room-state';
const viewport = { x: 40, y: 80, width: 1000, height: 700 };
function setup() {
  const room = new RoomPresence();
  for (const [id, userId, role] of [['tablet', 'tutor', 'tutor'], ['laptop', 'tutor', 'tutor'], ['student-tablet', 'student', 'student'], ['student-laptop', 'student', 'student'], ['parent', 'parent', 'parent']] as const) {
    room.join({ id, userId, name: userId, role }); room.receive(id, { type: 'view', boardId: 'board-one', viewport, device: id });
  }
  return room;
}
describe('device-level view controls', () => {
  it('keeps independent devices under one account and lets the tutor select a source', () => {
    const room = setup(); room.receive('laptop', { type: 'lock', deviceId: 'tablet' });
    expect(room.snapshot().devices).toHaveLength(5); expect(room.snapshot().leaderId).toBe('tablet');
    room.receive('tablet', { type: 'view', boardId: 'board-two', viewport: null, device: 'Tablet' });
    expect(room.snapshot().leaderId).toBe('tablet');
    room.receive('tablet', { type: 'view', boardId: 'board-two', viewport: { ...viewport, x: 200 }, device: 'Tablet' });
    expect(room.snapshot().devices.find(device => device.id === 'laptop')?.boardId).toBe('board-one');
    expect(room.snapshot().devices.find(device => device.id === 'tablet')?.viewport?.x).toBe(200);
  });
  it('rejects student and parent lock changes and non-tutor sources', () => {
    const room = setup(); room.receive('tablet', { type: 'lock', deviceId: 'tablet' });
    for (const id of ['student-tablet', 'parent']) expect(() => room.receive(id, { type: 'lock', deviceId: null })).toThrow('Only the tutor');
    expect(() => room.receive('tablet', { type: 'lock', deviceId: 'student-tablet' })).toThrow('connected tutor device');
    expect(room.snapshot().leaderId).toBe('tablet');
  });
  it('releases only when the leader leaves, closes its board, or the tutor releases it', () => {
    const room = setup(); room.receive('tablet', { type: 'lock', deviceId: 'tablet' });
    room.leave('student-tablet'); expect(room.snapshot().leaderId).toBe('tablet');
    room.leave('tablet'); expect(room.snapshot().leaderId).toBeNull(); expect(room.snapshot().devices).toHaveLength(3);
    room.receive('laptop', { type: 'lock', deviceId: 'laptop' }); room.receive('laptop', { type: 'lock', deviceId: null }); expect(room.snapshot().leaderId).toBeNull();
    room.receive('laptop', { type: 'lock', deviceId: 'laptop' }); room.receive('laptop', { type: 'view', boardId: null, viewport: null, device: 'Laptop' }); expect(room.snapshot().leaderId).toBeNull();
  });
});
