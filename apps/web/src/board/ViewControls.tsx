import type { User } from '@lessonboard/shared';
import { Icon } from '../icons';
import type { RoomPresence } from './presence';

/** One button: open lock when no view is locked, plain lock when another device leads, yellow lock when this screen leads. */
export function ViewLock({ presence, state, user }: { presence: RoomPresence; state: ReturnType<RoomPresence['getSnapshot']>; user: User }) {
  const leader = state.devices.find(device => device.id === state.leaderId), mine = !!leader && leader.id === state.selfId, self = state.devices.find(device => device.id === state.selfId);
  const tutor = user.role === 'tutor', ready = tutor && state.connected && !!self?.boardId && !!self.viewport;
  const label = mine ? 'Unlock student view' : leader ? tutor ? `Locked to ${leader.device}. Lock to this screen instead` : `View locked by ${leader.name}` : tutor ? 'Lock student view to this screen' : 'View not locked';
  return <button className={`icon-button view-lock ${mine ? 'mine' : ''}`} title={label} aria-label={label} aria-pressed={!!leader} disabled={!tutor || (!mine && !ready)} onClick={() => presence.lock(mine ? null : state.selfId)}><Icon name={leader ? 'lock' : 'unlock'} /></button>;
}
