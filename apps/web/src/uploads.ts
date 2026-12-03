import { fileSchema } from '@lessonboard/shared';
import { api, type PublicSettings } from './api';
export async function uploadFile(source: File, pairId: string, settings: PublicSettings, threadId?: string) {
  const image = ['image/png', 'image/jpeg', 'image/webp'].includes(source.type), pdf = source.type === 'application/pdf';
  if (!image && !pdf) throw new Error('Choose a PDF, PNG, JPEG or WebP file.');
  const max = threadId ? settings.messageMaxMb : pdf ? settings.pdfMaxMb : settings.imageMaxMb;
  if (source.size > max * 1024 * 1024) throw new Error(`Choose a file smaller than ${max} MB.`);
  let file = source;
  if (image) {
    const bitmap = await createImageBitmap(source), ratio = Math.min(1, settings.imageMaxEdge / Math.max(bitmap.width, bitmap.height));
    if (ratio < 1) { const canvas = document.createElement('canvas'); canvas.width = Math.round(bitmap.width * ratio); canvas.height = Math.round(bitmap.height * ratio); canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height); const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, source.type, .92)); if (!blob) throw new Error('Could not resize this image.'); file = new File([blob], source.name, { type: blob.type }); } bitmap.close();
  }
  const data = new FormData(); data.append('file', file); return fileSchema.parse(await api(`/pairs/${pairId}/files${threadId ? `?threadId=${threadId}` : ''}`, data));
}
