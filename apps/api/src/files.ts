import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { SignJWT, jwtVerify } from 'jose';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { fileSchema, id } from '@lessonboard/shared';
import { db } from './db.js';
import { files } from './schema.js';
import { settings } from './config.js';
import { fail, pairAccess, threadAccess } from './access.js';
import { storage } from './storage.js';
const key = new TextEncoder().encode(settings.SESSION_SECRET);
function mimeOf(buffer: Buffer) {
  if (buffer.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg';
  if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return fail(415, 'Upload a PDF, PNG, JPEG or WebP file');
}
export async function fileRoutes(app: FastifyInstance) {
  await app.register(multipart, { limits: { files: 1, fields: 4, fileSize: Math.max(settings.PDF_MAX_MB, settings.IMAGE_MAX_MB) * 1024 * 1024 } });
  app.post('/api/pairs/:id/files', async req => {
    const pairId = id.parse((req.params as { id: string }).id);
    const { threadId } = z.object({ threadId: id.optional() }).parse(req.query);
    if (threadId) { const { thread } = await threadAccess(req.user, threadId, true); if (thread.pairId !== pairId) fail(403, 'Conversation does not belong to this workspace'); }
    else await pairAccess(req.user, pairId, 'write');
    const upload = await req.file(); if (!upload) return fail(400, 'Choose a file');
    const content = await upload.toBuffer(), mime = mimeOf(content);
    const max = threadId ? settings.MESSAGE_MAX_MB : mime === 'application/pdf' ? settings.PDF_MAX_MB : settings.IMAGE_MAX_MB;
    if (content.length > max * 1024 * 1024) return fail(413, `The file must be at most ${max} MB`);
    let pageCount: number | null = null;
    if (mime === 'application/pdf') {
      try { const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs'); const loading = getDocument({ data: new Uint8Array(content), useSystemFonts: true }); const doc = await loading.promise; pageCount = doc.numPages; await loading.destroy(); }
      catch { return fail(400, 'This PDF could not be opened. Use an unencrypted PDF.'); }
    }
    const fileId = randomUUID(), storageKey = `${pairId}/${fileId}`;
    await storage.put(storageKey, content, mime);
    try { const [file] = await db.insert(files).values({ id: fileId, pairId, uploaderId: req.user.id, name: upload.filename.replace(/[\x00-\x1f]/g, '').slice(0, 255), mime, sizeBytes: content.length, storageKey, pageCount, threadId }).returning(); return fileSchema.parse(file); }
    catch (error) { await storage.delete(storageKey); throw error; }
  });
  app.get('/api/files/:id/url', async req => {
    const fileId = id.parse((req.params as { id: string }).id); const [file] = await db.select().from(files).where(eq(files.id, fileId)); if (!file) return fail(404, 'File not found');
    if (file.threadId) await threadAccess(req.user, file.threadId); else await pairAccess(req.user, file.pairId);
    const signed = await new SignJWT({ fileId, sessionId: req.sessionId }).setProtectedHeader({ alg: 'HS256' }).setSubject(req.user.id).setAudience('file').setIssuer(settings.APP_URL).setExpirationTime(`${settings.DOWNLOAD_TTL_SECONDS}s`).sign(key);
    return { url: `/api/files/${fileId}/content?token=${signed}`, file: fileSchema.parse(file) };
  });
  app.get('/api/files/:id/content', async (req, reply) => {
    const fileId = id.parse((req.params as { id: string }).id), { token } = z.object({ token: z.string() }).parse(req.query);
    let payload; try { payload = (await jwtVerify(token, key, { audience: 'file', issuer: settings.APP_URL, algorithms: ['HS256'] })).payload; } catch { return fail(403, 'This file link has expired'); }
    if (payload.fileId !== fileId || payload.sub !== req.user.id || payload.sessionId !== req.sessionId) return fail(403, 'This file link is not valid for your session');
    const [file] = await db.select().from(files).where(eq(files.id, fileId)); if (!file) return fail(404, 'File not found');
    if (file.threadId) await threadAccess(req.user, file.threadId); else await pairAccess(req.user, file.pairId);
    const content = await storage.get(file.storageKey);
    reply.type(file.mime).header('Accept-Ranges', 'bytes').header('Content-Disposition', `inline; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
    if (req.headers.range) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range); if (!range) return reply.code(416).header('Content-Range', `bytes */${content.length}`).send();
      const start = Number(range[1]), end = Math.min(content.length - 1, range[2] ? Number(range[2]) : content.length - 1);
      if (start > end) return reply.code(416).header('Content-Range', `bytes */${content.length}`).send();
      return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${content.length}`).send(content.subarray(start, end + 1));
    }
    return reply.send(content);
  });
}
