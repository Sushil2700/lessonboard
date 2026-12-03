import type { RoomDevice, RoomMessage, RoomState } from '@lessonboard/shared';

// Ephemeral, connection-scoped presence. Never persist a lock after its leader leaves.
export class RoomPresence {
  private devices = new Map<string, RoomDevice>();
  private leaderId: string | null = null;
  join(device: Pick<RoomDevice, 'id' | 'userId' | 'name' | 'role'>) {
    this.devices.set(device.id, { ...device, device: 'Device', boardId: null, viewport: null });
  }
  leave(id: string) { this.devices.delete(id); if (this.leaderId === id) this.leaderId = null; }
  receive(id: string, message: RoomMessage) {
    const device = this.devices.get(id); if (!device) throw new Error('Join the room first');
    if (message.type === 'view') {
      Object.assign(device, { boardId: message.boardId, viewport: message.viewport, device: message.device });
      if (this.leaderId === id && !device.boardId) this.leaderId = null;
    }
    if (message.type === 'lock') {
      if (device.role !== 'tutor') throw new Error('Only the tutor can control view locking');
      const leader = message.deviceId ? this.devices.get(message.deviceId) : null;
      if (message.deviceId && (!leader || leader.role !== 'tutor' || leader.userId !== device.userId || !leader.boardId || !leader.viewport)) throw new Error('Choose a connected tutor device with an open board');
      this.leaderId = message.deviceId;
    }
  }
  snapshot(): RoomState { return { devices: [...this.devices.values()].map(device => ({ ...device })), leaderId: this.leaderId }; }
}
