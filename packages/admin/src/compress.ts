/**
 * Client-side image compression before upload. Photos straight from a phone
 * are often 4-12 MB; the site only needs a web-sized copy. Videos are not
 * re-encoded in the browser: they only get the size check.
 */

/** Longest side of a compressed image, in pixels. */
export const MAX_DIMENSION = 2400;
/** Below this size an image within MAX_DIMENSION is uploaded untouched. */
export const COMPRESS_ABOVE_BYTES = 1.5 * 1024 * 1024;

const COMPRESSIBLE = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function fitWithin(width: number, height: number, max = MAX_DIMENSION): { width: number; height: number } {
  if (width <= max && height <= max) return { width, height };
  const scale = max / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** What to do with a file before upload. */
export function compressionPlan(
  file: { type: string; size: number },
  dims: { width: number; height: number } | null,
  accept: string[],
): { compress: false } | { compress: true; type: string; quality: number } {
  if (!COMPRESSIBLE.has(file.type) || !dims) return { compress: false };
  const big = dims.width > MAX_DIMENSION || dims.height > MAX_DIMENSION;
  if (!big && file.size <= COMPRESS_ABOVE_BYTES) return { compress: false };
  // WebP keeps transparency and is much smaller; JPEG when the site does not accept WebP.
  if (accept.includes('image/webp')) return { compress: true, type: 'image/webp', quality: 0.82 };
  if (file.type === 'image/png') return big ? { compress: true, type: 'image/png', quality: 1 } : { compress: false };
  return { compress: true, type: 'image/jpeg', quality: 0.85 };
}

function renamed(name: string, type: string): string {
  const ext = type === 'image/webp' ? 'webp' : type === 'image/png' ? 'png' : 'jpg';
  return `${name.replace(/\.[^.]+$/, '') || 'image'}.${ext}`;
}

/** Compress an image in the browser when it helps; returns the original otherwise. */
export async function prepareUpload(file: File, accept: string[]): Promise<File> {
  if (!COMPRESSIBLE.has(file.type) || typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }
  const plan = compressionPlan(file, { width: bitmap.width, height: bitmap.height }, accept);
  if (!plan.compress) {
    bitmap.close?.();
    return file;
  }
  const size = fitWithin(bitmap.width, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return file;
  ctx.drawImage(bitmap, 0, 0, size.width, size.height);
  bitmap.close?.();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, plan.type, plan.quality));
  if (!blob || blob.type !== plan.type || blob.size >= file.size) return file;
  return new File([blob], renamed(file.name, plan.type), { type: plan.type });
}

export function readAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/* -------------------------- photos of record lists -------------------------- */

/**
 * Photos of a `gallery` field travel inside the JSON request (base64, +33%),
 * and serverless functions refuse bodies over 4.5 MB (Vercel). So every photo
 * is made web-sized in the browser first: longest side 2000 px, JPEG or WebP
 * at quality 0.82, and smaller still until it is under the target.
 */
export const GALLERY_MAX_DIMENSION = 2000;
export const GALLERY_QUALITY = 0.82;
/** Aim for this size per file (well under 3.5 MB, so the base64 request stays far below 4.5 MB). */
export const GALLERY_TARGET_BYTES = 2.5 * 1024 * 1024;
/** Kept as they are when already this small and within the size limit (no re-encoding of AVIF or PNG). */
export const GALLERY_KEEP_BELOW_BYTES = 1024 * 1024;

export type GalleryPrepared = { file: Blob; type: string; size: number; width?: number; height?: number; compressed: boolean };

export type CanvasLike = {
  width: number;
  height: number;
  getContext(kind: '2d'): { drawImage(img: unknown, x: number, y: number, w: number, h: number): void } | null;
  toBlob(cb: (b: Blob | null) => void, type?: string, quality?: number): void;
};

/** What the browser offers for decoding and encoding (replaceable in tests). */
export type ImageTools = {
  decode(file: Blob): Promise<{ width: number; height: number; image: unknown; close?(): void } | null>;
  canvas(): CanvasLike | null;
};

export const browserImageTools: ImageTools = {
  async decode(file) {
    if (typeof createImageBitmap !== 'function') return null;
    try {
      const b = await createImageBitmap(file);
      return { width: b.width, height: b.height, image: b, close: () => b.close?.() };
    } catch {
      return null;
    }
  },
  canvas() {
    return typeof document === 'undefined' ? null : (document.createElement('canvas') as unknown as CanvasLike);
  },
};

/**
 * Make a photo ready for a gallery: within `accept`, at most `maxBytes`, web
 * sized. Throws `Error('too_large')` or `Error('unsupported')` when it cannot.
 * - JPEG/PNG/WebP (and AVIF when the browser decodes it) are redrawn at most
 *   2000 px on the longest side, as WebP when accepted, else JPEG, quality 0.82,
 *   then at lower quality and size until under the target.
 * - A file that is already small (under 1 MB, within limits and accepted) is
 *   sent as it is: AVIF and PNG are kept only then.
 */
export async function prepareGalleryUpload(
  file: Blob & { type: string; size: number },
  opts: { accept: string[]; maxBytes: number },
  tools: ImageTools = browserImageTools,
): Promise<GalleryPrepared> {
  const accepted = opts.accept.includes(file.type);
  const target = Math.min(opts.maxBytes, GALLERY_TARGET_BYTES);
  const decoded = await tools.decode(file);
  const fits = decoded ? decoded.width <= GALLERY_MAX_DIMENSION && decoded.height <= GALLERY_MAX_DIMENSION : true;
  if (accepted && file.size <= Math.min(target, GALLERY_KEEP_BELOW_BYTES) && fits) {
    decoded?.close?.();
    return { file, type: file.type, size: file.size, ...(decoded ? { width: decoded.width, height: decoded.height } : {}), compressed: false };
  }
  const outType = opts.accept.includes('image/webp') ? 'image/webp' : opts.accept.includes('image/jpeg') ? 'image/jpeg' : null;
  if (!decoded || !outType) {
    decoded?.close?.();
    if (accepted && file.size <= opts.maxBytes) return { file, type: file.type, size: file.size, compressed: false };
    throw new Error(accepted ? 'too_large' : 'unsupported');
  }
  try {
    // Quality first, then size: 0.82 at 2000 px, then 0.72, 0.62 at 1600 px, 0.6 at 1280 px.
    const steps: Array<[number, number]> = [
      [GALLERY_MAX_DIMENSION, GALLERY_QUALITY],
      [GALLERY_MAX_DIMENSION, 0.72],
      [1600, 0.62],
      [1280, 0.6],
    ];
    let best: Blob | null = null;
    let dims = { width: decoded.width, height: decoded.height };
    for (const [max, quality] of steps) {
      const size = fitWithin(decoded.width, decoded.height, max);
      const canvas = tools.canvas();
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) break;
      canvas.width = size.width;
      canvas.height = size.height;
      ctx.drawImage(decoded.image, 0, 0, size.width, size.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, outType, quality));
      if (!blob || blob.type !== outType) break;
      best = blob;
      dims = size;
      if (blob.size <= target) break;
    }
    if (best && best.size <= opts.maxBytes) return { file: best, type: outType, size: best.size, width: dims.width, height: dims.height, compressed: true };
    if (accepted && file.size <= opts.maxBytes) return { file, type: file.type, size: file.size, compressed: false };
    throw new Error(best ? 'too_large' : accepted ? 'too_large' : 'unsupported');
  } finally {
    decoded.close?.();
  }
}

/** "842 KB", "2.4 MB". */
export function formatBytes(n: number, lang = 'en'): string {
  const fmt = (v: number, d: number) => v.toLocaleString(lang === 'it' ? 'it-IT' : 'en-GB', { maximumFractionDigits: d });
  if (n < 1024 * 1024) return `${fmt(Math.max(1, Math.round(n / 1024)), 0)} KB`;
  return `${fmt(n / (1024 * 1024), 1)} MB`;
}
