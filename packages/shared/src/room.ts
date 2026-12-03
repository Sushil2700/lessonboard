import { z } from 'zod';

export const viewportSchema = z.object({ x: z.number().finite(), y: z.number().finite(), width: z.number().positive().finite(), height: z.number().positive().finite() });
export type Viewport = z.infer<typeof viewportSchema>;
export const roomMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello') }),
  z.object({ type: z.literal('view'), boardId: z.uuid().nullable(), viewport: viewportSchema.nullable(), device: z.string().trim().min(1).max(40) }),
  z.object({ type: z.literal('lock'), deviceId: z.uuid().nullable() }),
]);
export type RoomMessage = z.infer<typeof roomMessageSchema>;
export type RoomDevice = { id: string; userId: string; name: string; role: 'tutor' | 'student' | 'parent'; device: string; boardId: string | null; viewport: Viewport | null };
export type RoomState = { devices: RoomDevice[]; leaderId: string | null };
