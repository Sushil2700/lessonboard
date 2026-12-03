import { createCanvas, loadImage, Path2D } from '@napi-rs/canvas';
import { elementSchema, type BoardElement } from '@lessonboard/shared';
import { bounds, compareZ, strokePath, unpack } from '@lessonboard/shared/geometry';
import { storage } from '@lessonboard/api/storage';
import type { files } from '@lessonboard/api/schema';
import type { PDFDocumentProxy } from 'pdfjs-dist';

export async function boardPng(rawElements: unknown[], fileRows: (typeof files.$inferSelect)[], code?: string) {
  const elements = rawElements.flatMap(raw => { const parsed = elementSchema.safeParse(raw); return parsed.success ? [parsed.data] : []; });
  const boxes = elements.map(bounds);
  const left = boxes.reduce((v, b) => Math.min(v, b.x), 0) - 24, top = boxes.reduce((v, b) => Math.min(v, b.y), 0) - 24;
  const width = boxes.reduce((v, b) => Math.max(v, b.x + b.width), code ? 1100 : 600) - left + 24;
  const height = boxes.reduce((v, b) => Math.max(v, b.y + b.height), code ? code.split('\n').length * 24 + 40 : 400) - top + 24;
  // Bound preview memory. The ZIP also includes full-resolution originals and exact board JSON.
  const scale = Math.min(1, 8192 / width, 8192 / height, Math.sqrt(16_000_000 / (width * height)));
  const canvas = createCanvas(Math.max(1, Math.ceil(width * scale)), Math.max(1, Math.ceil(height * scale))), ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.scale(scale, scale); ctx.translate(-left, -top);
  const documents = new Map<string, PDFDocumentProxy>();
  try {
    for (const element of elements.sort((a, b) => layer(a) - layer(b) || compareZ(a, b))) {
      ctx.save();
      if (element.type === 'stroke') { ctx.fillStyle = element.colour; if (element.tool === 'highlighter') { ctx.globalAlpha = .35; ctx.globalCompositeOperation = 'multiply'; } ctx.fill(new Path2D(strokePath(unpack(element.points), element.size, element.simulatePressure ?? false))); }
      else if (element.type === 'text') { ctx.fillStyle = element.colour; ctx.font = `${element.fontSize}px sans-serif`; ctx.textBaseline = 'top'; element.text.split('\n').forEach((line, index) => ctx.fillText(line, element.x, element.y + index * element.fontSize * 1.4, element.width)); }
      else if (element.type === 'shape') {
        ctx.strokeStyle = element.colour; ctx.lineWidth = element.size; ctx.beginPath();
        if (element.kind === 'rect') ctx.rect(element.x, element.y, element.w, element.h);
        else if (element.kind === 'ellipse') ctx.ellipse(element.x + element.w / 2, element.y + element.h / 2, Math.abs(element.w / 2), Math.abs(element.h / 2), 0, 0, Math.PI * 2);
        else { ctx.moveTo(element.x, element.y); ctx.lineTo(element.x + element.w, element.y + element.h); if (element.kind === 'arrow') { const angle = Math.atan2(element.h, element.w), size = element.size * 4; for (const delta of [-.5, .5]) { ctx.moveTo(element.x + element.w, element.y + element.h); ctx.lineTo(element.x + element.w - Math.cos(angle + delta) * size, element.y + element.h - Math.sin(angle + delta) * size); } } }
        ctx.stroke();
      } else {
        const file = fileRows.find(f => f.id === element.fileId);
        if (file) {
          if (element.type === 'image') ctx.drawImage(await loadImage(await storage.get(file.storageKey)), element.x, element.y, element.w, element.h);
          else {
            let doc = documents.get(file.id);
            if (!doc) { const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs'); doc = await getDocument({ data: new Uint8Array(await storage.get(file.storageKey)), useSystemFonts: true }).promise; documents.set(file.id, doc); }
            const page = await doc.getPage(element.page), viewport = page.getViewport({ scale: Math.max(.1, element.w * scale / page.getViewport({ scale: 1 }).width) });
            const pageCanvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
            await page.render({ canvasContext: pageCanvas.getContext('2d') as unknown as CanvasRenderingContext2D, canvas: pageCanvas as unknown as HTMLCanvasElement, viewport }).promise;
            ctx.drawImage(pageCanvas, element.x, element.y, element.w, element.h); page.cleanup();
          }
        } else { ctx.strokeStyle = '#888'; ctx.strokeRect(element.x, element.y, element.w, element.h); }
      }
      ctx.restore();
    }
    if (code !== undefined) { ctx.fillStyle = '#17181a'; ctx.font = '16px monospace'; ctx.textBaseline = 'top'; code.split('\n').forEach((line, i) => ctx.fillText(`${String(i + 1).padStart(4)}  ${line}`, 8, 8 + i * 24, 1050)); }
    return canvas.toBuffer('image/png');
  } finally { for (const document of documents.values()) await document.loadingTask.destroy(); }
}
function layer(element: BoardElement) { return element.type === 'image' || element.type === 'pdfPage' ? 0 : element.type === 'stroke' && element.tool === 'highlighter' ? 1 : 2; }
