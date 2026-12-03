import { z } from 'zod';
export * from './contracts.js';

export const id = z.uuid();
export const instant = z.iso.datetime({ offset: true });
export const roleSchema = z.enum(['admin', 'tutor', 'student', 'parent']);
export const bookingStatusSchema = z.enum(['requested', 'awaiting_payment', 'confirmed', 'completed', 'declined', 'cancelled', 'expired']);
export const policySchema = z.object({
  cancelCutoffHours: z.number(), lateRescheduleHours: z.number(), rescheduleCutoffHours: z.number(),
  declineGraceHours: z.number(), unpaidExpiryHours: z.number(), coolingOffDays: z.number(),
});
export const userSchema = z.object({
  id, role: roleSchema, name: z.string(), email: z.email(), dateOfBirth: z.iso.date().nullable(),
  status: z.enum(['active', 'pending_parent', 'disabled']), lastLoginAt: instant.nullable(), timezone: z.string().nullable(),
});
export const pairSchema = z.object({ id, tutorId: id, studentId: id, tutorName: z.string(), studentName: z.string(), studentEmail: z.string(), dateOfBirth: z.string().nullable(), status: z.string(), parentNames: z.array(z.string()).default([]), autoPayer: z.string().nullable().default(null) });
export const bookingSchema = z.object({
  id, pairId: id, startAt: instant, durationMin: z.number(), priceMinor: z.number().nullable(), status: bookingStatusSchema,
  createdBy: id.nullable(), paidBy: id.nullable(), note: z.string(), policySnapshot: policySchema, createdAt: instant,
  earlyStartRequestedAt: instant.nullable(), cancelledAt: instant.nullable(), cancelledBy: id.nullable(), cancelReason: z.string().nullable(),
  seriesId: id.nullable(), graceUntil: instant.nullable(), studentName: z.string().optional(), tutorName: z.string().optional(),
});
export const boardSchema = z.object({ id, pairId: id, kind: z.enum(['whiteboard', 'code']), title: z.string(), sortOrder: z.number(), archivedAt: instant.nullable() });
export const rescheduleSchema = z.object({ id, bookingId: id, requestedBy: id, newStartAt: instant, requestedAt: instant, hoursBeforeStart: z.number(), status: z.enum(['pending', 'accepted', 'declined', 'expired']), decidedAt: instant.nullable() });
export const fileSchema = z.object({ id, pairId: id, name: z.string(), mime: z.string(), sizeBytes: z.number(), pageCount: z.number().nullable() });
export const messageSchema = z.object({ id, threadId: id, senderId: id, body: z.string(), fileId: id.nullable(), createdAt: instant, readAt: instant.nullable(), file: fileSchema.nullable().optional() });
export const threadSchema = z.object({ id, pairId: id, kind: z.enum(['student_tutor', 'parent_tutor']), parentId: id.nullable(), name: z.string(), studentName: z.string().optional(), unread: z.number(), readOnly: z.boolean() });
export const credentialsSchema = z.object({ email: z.email(), password: z.string().min(1).max(1024) });
export const registerSchema = z.object({ name: z.string().trim().min(1).max(100), email: z.email(), dateOfBirth: z.iso.date(), password: z.string().max(1024), parentName: z.string().trim().max(100).optional(), parentEmail: z.email().optional(), terms: z.literal(true), privacy: z.literal(true), versions: z.record(z.string(), z.string()) });
export const registrationApproveSchema = z.object({ tutorId: id.optional() });
export const inviteAcceptSchema = z.object({ token: z.string().min(32), name: z.string().trim().min(1).max(100), dateOfBirth: z.iso.date(), password: z.string().max(1024), parentName: z.string().max(100).optional(), parentEmail: z.email().optional(), terms: z.literal(true), privacy: z.literal(true), versions: z.record(z.string(), z.string()) });
export const guardianAcceptSchema = z.object({ token: z.string().min(32), name: z.string().trim().min(1).max(100), password: z.string().max(1024).optional(), guardian: z.literal(true), terms: z.literal(true), privacy: z.literal(true), versions: z.record(z.string(), z.string()) });
export const bookingInputSchema = z.object({ pairId: id, startAt: instant, durationMin: z.number().int().positive(), note: z.string().max(2000).default(''), priceMinor: z.number().int().min(0).max(10000000).optional(), recurring: z.boolean().default(false) });
export const availabilitySchema = z.object({ id: id.optional(), weekday: z.number().int().min(0).max(6), startTime: z.string().regex(/^\d{2}:\d{2}$/), endTime: z.string().regex(/^\d{2}:\d{2}$/), timezone: z.string() }).refine(v => v.startTime < v.endTime, 'End must be after start');
const base = { id: z.string(), authorId: z.string(), createdAt: z.string(), z: z.string() };
export const elementSchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.literal('stroke'), tool: z.enum(['pen', 'highlighter']), colour: z.string(), size: z.number(), points: z.array(z.number()), simulatePressure: z.boolean().optional() }),
  z.object({ ...base, type: z.literal('shape'), kind: z.enum(['line', 'arrow', 'rect', 'ellipse']), x: z.number(), y: z.number(), w: z.number(), h: z.number(), colour: z.string(), size: z.number() }),
  z.object({ ...base, type: z.literal('text'), x: z.number(), y: z.number(), width: z.number(), text: z.string(), colour: z.string(), fontSize: z.number() }),
  z.object({ ...base, type: z.literal('image'), fileId: id, x: z.number(), y: z.number(), w: z.number(), h: z.number(), locked: z.boolean() }),
  z.object({ ...base, type: z.literal('pdfPage'), fileId: id, page: z.number().int().positive(), x: z.number(), y: z.number(), w: z.number(), h: z.number(), locked: z.boolean() }),
]);
export const languageSchema = z.enum(['python', 'java', 'sql', 'html']);
export type User = z.infer<typeof userSchema>;
export type Pair = z.infer<typeof pairSchema>;
export type Booking = z.infer<typeof bookingSchema>;
export type Policy = z.infer<typeof policySchema>;
export type Board = z.infer<typeof boardSchema>;
export type BoardElement = z.infer<typeof elementSchema>;
export type Thread = z.infer<typeof threadSchema>;
export type Message = z.infer<typeof messageSchema>;
export type Reschedule = z.infer<typeof rescheduleSchema>;
export type FileRecord = z.infer<typeof fileSchema>;
export type Language = z.infer<typeof languageSchema>;
let currency = 'USD';
/** Set from the administrator's settings on the server and from the public settings in the browser. */
export const setCurrency = (code: string) => { currency = code; };
export const money = (minor: number) => new Intl.NumberFormat('en-GB', { style: 'currency', currency, minimumFractionDigits: minor % 100 ? 2 : 0 }).format(minor / 100);
export const currencySymbol = () => new Intl.NumberFormat('en-GB', { style: 'currency', currency }).formatToParts(0).find(part => part.type === 'currency')?.value ?? currency;
export * from './room.js';
