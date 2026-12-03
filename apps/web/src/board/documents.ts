import type { PDFDocumentLoadingTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { BoardElement, FileRecord } from '@lessonboard/shared';
import { bounds, nextZ } from './geometry';
import { api } from '../api';
import type { Connection } from './connection';
type DocumentElement = Extract<BoardElement, { type: 'image' | 'pdfPage' }>;
const decode = (url: string) => new Promise<HTMLImageElement>((resolve, reject) => { const image = new Image(); image.onload = () => resolve(image); image.onerror = () => reject(new Error('Could not open the image')); image.src = url; });
export class Documents {
  private pdfs = new Map<string, Promise<PDFDocumentLoadingTask>>();
  private imageFiles = new Map<string, Promise<HTMLImageElement>>();
  private async url(fileId: string) { return (await api<{ url: string }>(`/files/${fileId}/url`)).url; }
  private async pdf(fileId: string) {
    let task = this.pdfs.get(fileId);
    if (!task) { task = this.url(fileId).then(async url => { const { GlobalWorkerOptions, getDocument } = await import('pdfjs-dist'); GlobalWorkerOptions.workerSrc = workerUrl; return getDocument({ url, withCredentials: true }); }); this.pdfs.set(fileId, task); task.catch(() => this.pdfs.delete(fileId)); }
    return (await task).promise;
  }
  private image(fileId: string) { let entry = this.imageFiles.get(fileId); if (!entry) { entry = this.url(fileId).then(decode); this.imageFiles.set(fileId, entry); entry.catch(() => this.imageFiles.delete(fileId)); } return entry; }
  load = async (element: DocumentElement, scale: number) => {
    if (element.type === 'image') return this.image(element.fileId);
    const pdf = await this.pdf(element.fileId), page = await pdf.getPage(element.page), base = page.getViewport({ scale: 1 });
    const sharpness = Math.max(.1, scale) * (devicePixelRatio || 1) * element.w / base.width;
    const viewport = page.getViewport({ scale: sharpness }), canvas = document.createElement('canvas');
    // Limit a single page bitmap to 16 megapixels on memory-constrained tablets.
    const limit = Math.min(1, Math.sqrt(16_000_000 / (viewport.width * viewport.height))), view = page.getViewport({ scale: sharpness * limit });
    canvas.width = Math.ceil(view.width); canvas.height = Math.ceil(view.height);
    await page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: view }).promise;
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve)); if (!blob) throw new Error('Could not render this PDF page');
    const url = URL.createObjectURL(blob); try { return await decode(url); } finally { URL.revokeObjectURL(url); canvas.width = 0; canvas.height = 0; page.cleanup(); }
  };
  async add(file: FileRecord, connection: Connection, authorId: string) {
    let y = [...connection.elements.values()].reduce((max, el) => { const b = bounds(el); return Math.max(max, b.y + b.height + 40); }, 0);
    let z = [...connection.elements.values()].map(el => el.z).sort().at(-1);
    const elements: DocumentElement[] = [];
    const base = () => ({ id: crypto.randomUUID(), authorId, createdAt: new Date().toISOString(), z: z = nextZ(z), fileId: file.id, x: 0, y, w: 1000, locked: true });
    if (file.mime === 'application/pdf') {
      const pdf = await this.pdf(file.id);
      for (let page = 1; page <= pdf.numPages; page++) { const info = await pdf.getPage(page), view = info.getViewport({ scale: 1 }), h = view.height * 1000 / view.width; elements.push({ ...base(), type: 'pdfPage', page, h }); y += h + 40; }
    } else { const image = await this.image(file.id); elements.push({ ...base(), type: 'image', h: image.naturalHeight * 1000 / image.naturalWidth }); }
    connection.undo.stopCapturing(); connection.doc.transact(() => { for (const element of elements) connection.elements.set(element.id, element); }, connection.origin); connection.undo.stopCapturing();
    return elements;
  }
  destroy() { for (const task of this.pdfs.values()) void task.then(t => t.destroy()).catch(() => {}); this.pdfs.clear(); this.imageFiles.clear(); }
}
