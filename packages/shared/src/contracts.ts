import { z } from 'zod';
const id = z.uuid(), time = z.iso.datetime({ offset: true });
export const inviteInputSchema = z.object({ email: z.email(), name: z.string().trim().max(100).default(''), kind: z.enum(['student', 'parent']).default('student'), studentId: id.optional(), parentId: id.optional() });
export const parentInviteSchema = z.object({ name: z.string().trim().min(1).max(100), email: z.email() });
export const resetInputSchema = z.object({ email: z.email() });
export const resetCompleteSchema = z.object({ token: z.string().min(32), password: z.string().max(1024) });
export const legalAcceptSchema = z.object({ terms: z.literal(true), privacy: z.literal(true), versions: z.record(z.string(), z.string()) });
// A price of 0 is a free lesson (test, meeting, make-up): confirmed with terms acceptance and no Stripe payment.
export const bookingAcceptSchema = z.object({ priceMinor: z.number().int().min(0).max(10000000) });
export const reasonSchema = z.object({ reason: z.string().max(2000).default('') });
// `following` applies a tutor's change or cancellation to this lesson and every later lesson of its recurring series.
export const seriesScopeSchema = z.enum(['one', 'following']).default('one');
export const cancelSchema = z.object({ reason: z.string().max(2000).default(''), statutory: z.boolean().default(false), scope: seriesScopeSchema });
export const checkoutSchema = z.object({ acceptTerms: z.boolean().default(false) });
// A tutor edits an offer or moves a confirmed lesson; a requester edits their own unreviewed request. Omitted fields stay as they are.
export const bookingEditSchema = z.object({ startAt: time.optional(), durationMin: z.number().int().positive().optional(), priceMinor: z.number().int().min(0).max(10000000).optional(), note: z.string().max(2000).optional() , scope: seriesScopeSchema });
export const seriesEditSchema = z.object({ changed: z.number(), kept: z.number(), skipped: z.object({ startAt: time, reason: z.string() }).array() });
// Automatic payments: the payer saves one card at Stripe and chooses which workspaces it pays for.
export const cardSetupSchema = z.object({ consent: z.literal(true) });
export const autoPaySwitchSchema = z.object({ enabled: z.boolean() });
export const savedCardSchema = z.object({ brand: z.string(), last4: z.string(), expMonth: z.number(), expYear: z.number(), simulated: z.boolean().default(false) });
export const autoPaySchema = z.object({ card: savedCardSchema.nullable(), eligible: z.boolean(), workspaces: z.object({ pairId: id, studentName: z.string(), tutorName: z.string(), enabled: z.boolean(), otherPayer: z.string().nullable() }).array() });
export const bookingAutoPaySchema = z.object({ payer: z.string(), at: time, failed: z.boolean() });
export const rescheduleInputSchema = z.object({ newStartAt: time });
export const rescheduleDecisionSchema = z.object({ accept: z.boolean() });
export const boardCreateSchema = z.object({ title: z.string().trim().min(1).max(100), kind: z.enum(['whiteboard', 'code']).default('whiteboard') });
export const boardUpdateSchema = z.object({ title: z.string().trim().min(1).max(100).optional(), archived: z.boolean().optional(), sortOrder: z.number().int().min(0).optional() });
export const messageInputSchema = z.object({ body: z.string().trim().max(10000).default(''), fileId: id.optional() }).refine(v => !!v.body || !!v.fileId, 'Write a message or attach a file');
export const profileUpdateSchema = z.object({ name: z.string().trim().min(1).max(100).optional(), timezone: z.string().optional(), dateOfBirth: z.iso.date().optional() });
export const preferenceSchema = z.object({ reminder: z.boolean(), digest: z.boolean() });
export const testEmailSchema = z.object({ email: z.email().optional() });
export const dataRequestSchema = z.object({ userId: id, kind: z.enum(['export', 'delete']), password: z.string().max(1024).optional() });
export const pushSchema = z.object({ endpoint: z.url().startsWith('https://'), keys: z.object({ p256dh: z.string().min(10), auth: z.string().min(10) }) });
export const paymentSchema = z.object({ id, amountMinor: z.number(), vatMinor: z.number(), currency: z.string(), paidAt: time, receiptUrl: z.url().nullable(), simulated: z.boolean().default(false) });
export const refundSchema = z.object({ id, amountMinor: z.number(), reason: z.string(), status: z.string(), createdAt: time });
export const paymentHistorySchema = paymentSchema.extend({ bookingId: id, startAt: time, bookingStatus: z.string(), refunds: refundSchema.array() });
// Invoices for charges outside a booking. Charge types come from INVOICE_CHARGE_TYPES; the server checks them.
export const invoiceItemInputSchema = z.object({ chargeType: z.string().trim().min(1).max(60), description: z.string().trim().max(200).default(''), serviceDate: z.iso.date().optional(), quantity: z.number().int().min(1).max(100), unitMinor: z.number().int().min(1).max(10000000) });
export const invoiceInputSchema = z.object({ pairId: id, items: invoiceItemInputSchema.array().min(1).max(50), note: z.string().trim().max(2000).default(''), dueDate: z.iso.date().optional() });
export const invoiceStatusSchema = z.enum(['open', 'paid', 'void']);
export const invoiceItemSchema = z.object({ id, chargeType: z.string(), description: z.string(), serviceDate: z.string().nullable(), quantity: z.number(), unitMinor: z.number() });
export const invoiceSchema = z.object({ id, number: z.number(), pairId: id.nullable(), studentName: z.string(), tutorName: z.string(), status: invoiceStatusSchema, totalMinor: z.number(), vatMinor: z.number(), note: z.string(), dueDate: z.string().nullable(), createdAt: time, paidAt: time.nullable(), settledOutside: z.string().nullable(), voidedAt: time.nullable() });
export const invoiceDetailSchema = z.object({ invoice: invoiceSchema, items: invoiceItemSchema.array(), payments: paymentSchema.extend({ refunds: refundSchema.array() }).array() });
export const invoiceSettleSchema = z.object({ method: z.string().trim().min(1).max(200) });
export const invoiceNumber = (number: number) => `INV-${String(number).padStart(4, '0')}`;
export const audienceSchema = z.enum(['all', 'tutor', 'student', 'parent']);
export const adminTutorSchema = z.object({ name: z.string().trim().min(1).max(100), email: z.email() });
export const adminUserUpdateSchema = z.object({ name: z.string().trim().min(1).max(100).optional(), email: z.email().optional(), timezone: z.string().optional(), dateOfBirth: z.iso.date().optional(), status: z.enum(['active', 'disabled']).optional() });
export const adminAssignSchema = z.object({ tutorId: id, studentId: id });
export const adminAnnouncementSchema = z.object({ audience: audienceSchema, subject: z.string().trim().min(1).max(200), body: z.string().trim().min(1) });
export const adminEmailQuerySchema = z.object({ status: z.enum(['all', 'sent', 'failed', 'retrying', 'pending', 'skipped']).default('all'), search: z.string().trim().max(200).default(''), page: z.coerce.number().int().min(1).max(100000).default(1) });
export const adminLogQuerySchema = z.object({ service: z.enum(['api', 'sync', 'worker']).default('api'), level: z.enum(['all', 'warn', 'error']).default('all') });
