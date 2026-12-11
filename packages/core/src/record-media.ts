/**
 * Photos of record collections (`gallery` fields): the checks the core runs
 * BEFORE the media adapter (file type from its bytes, size, count, alt text),
 * shared by every adapter and by clients that check a file before sending it.
 */
import { CmsError } from './errors.js';
import type { MediaItem, ValueIssue } from './records.js';
import { GALLERY_DEFAULTS, type FieldDef } from './schema.js';

/** The options of a gallery field with every default applied. */
export type GalleryOptions = {
  accept: string[];
  maxBytes: number;
  maxItems: number;
  altRequired: boolean;
  altMaxLength: number;
};

export function galleryOptions(field: Pick<FieldDef, 'accept' | 'maxBytes' | 'maxItems' | 'altRequired' | 'altMaxLength'>): GalleryOptions {
  return {
    accept: field.accept && field.accept.length > 0 ? [...field.accept] : [...GALLERY_DEFAULTS.accept],
    maxBytes: field.maxBytes ?? GALLERY_DEFAULTS.maxBytes,
    maxItems: field.maxItems ?? GALLERY_DEFAULTS.maxItems,
    altRequired: field.altRequired ?? false,
    altMaxLength: field.altMaxLength ?? GALLERY_DEFAULTS.altMaxLength,
  };
}

/** File extension of each image type a gallery may hold. The stored name never uses the uploader's file name. */
export const MEDIA_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};

const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/**
 * The image type of a file from its first bytes (magic numbers), or null.
 * The declared content type of an upload must match it.
 */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => bytes[i] === v)) return 'image/png';
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 16 && ascii(bytes, 4, 8) === 'ftyp') {
    // ISO-BMFF: major brand at 8, compatible brands after the minor version (box size from the first 4 bytes).
    const box = Math.min(((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0, bytes.length, 64);
    const brands = [ascii(bytes, 8, 12)];
    for (let i = 16; i + 4 <= box; i += 4) brands.push(ascii(bytes, i, i + 4));
    if (brands.includes('avif') || brands.includes('avis')) return 'image/avif';
  }
  return null;
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Decode base64 (a `data:` prefix and whitespace are allowed). `bad_request` when it is not base64. */
export function decodeBase64(data: string): Uint8Array {
  const clean = String(data || '').replace(/^data:[^;,]+;base64,/, '').replace(/\s/g, '');
  if (!clean || clean.length % 4 === 1 || !B64.test(clean)) throw new CmsError('bad_request', 'dataBase64 must be non-empty base64');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Size in bytes of base64 data without decoding it. */
export function base64Size(data: string): number {
  const clean = String(data || '').replace(/^data:[^;,]+;base64,/, '').replace(/\s/g, '');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Check a photo description against the gallery. Returns the cleaned value
 * (trimmed; empty → null) or the first problem.
 */
export function checkMediaAlt(field: Pick<FieldDef, 'path' | 'altRequired' | 'altMaxLength'>, alt: unknown): { value: string | null } | { issue: ValueIssue } {
  const path = `${field.path}.alt`;
  const max = field.altMaxLength ?? GALLERY_DEFAULTS.altMaxLength;
  if (alt !== null && alt !== undefined && typeof alt !== 'string') return { issue: { path, code: 'type', message: 'expects a text' } };
  const v = typeof alt === 'string' ? alt.trim() : '';
  if (!v) return field.altRequired ? { issue: { path, code: 'required', message: 'every photo needs a description' } } : { value: null };
  if (CONTROL_CHARS.test(v)) return { issue: { path, code: 'control_chars', message: 'contains control characters' } };
  if (/[\r\n]/.test(v)) return { issue: { path, code: 'single_line', message: 'must be a single line' } };
  if ([...v].length > max) return { issue: { path, code: 'max_length', message: `longer than ${max} characters` } };
  return { value: v };
}

/**
 * Check an upload for a gallery: declared type accepted, bytes of that type,
 * size within `maxBytes`. Returns the file ready for the adapter.
 */
export function checkMediaFile(
  field: FieldDef,
  input: { contentType: unknown; dataBase64: unknown },
): { bytes: Uint8Array; contentType: string; ext: string; size: number } {
  const opts = galleryOptions(field);
  const type = String(input.contentType ?? '').toLowerCase().split(';')[0]!.trim();
  if (!opts.accept.includes(type) || !MEDIA_EXTENSIONS[type]) {
    throw new CmsError('unsupported', `this gallery does not accept "${String(input.contentType)}"`, { accept: opts.accept });
  }
  if (typeof input.dataBase64 !== 'string') throw new CmsError('bad_request', 'input.dataBase64 must be a string');
  // Size first, from the base64 length: a huge upload is refused before it is decoded.
  const declared = base64Size(input.dataBase64);
  if (declared > opts.maxBytes) {
    throw new CmsError('too_large', `the file is ${declared} bytes, max ${opts.maxBytes}`, { maxBytes: opts.maxBytes, bytes: declared });
  }
  const bytes = decodeBase64(input.dataBase64);
  if (bytes.length === 0) throw new CmsError('bad_request', 'the file is empty');
  if (bytes.length > opts.maxBytes) {
    throw new CmsError('too_large', `the file is ${bytes.length} bytes, max ${opts.maxBytes}`, { maxBytes: opts.maxBytes, bytes: bytes.length });
  }
  const sniffed = sniffImageType(bytes);
  if (sniffed !== type) {
    throw new CmsError('unsupported', sniffed ? `the file is ${sniffed}, not ${type}` : `the file is not a ${type} image`, { accept: opts.accept });
  }
  return { bytes, contentType: type, ext: MEDIA_EXTENSIONS[type] as string, size: bytes.length };
}

const DANGEROUS_URL = /^\s*(javascript|vbscript|data):/i;

/**
 * A media adapter's list, checked and numbered: ordered by position (then
 * id), positions renumbered 0…n-1, URLs with a dangerous scheme dropped.
 */
export function normalizeMediaItems(items: unknown, adapterName: string): MediaItem[] {
  if (!Array.isArray(items)) throw new CmsError('internal', `the ${adapterName} media adapter returned an invalid list`);
  const clean: MediaItem[] = [];
  for (const raw of items) {
    const it = raw as Partial<MediaItem> | null;
    if (!it || (typeof it.id !== 'string' && typeof it.id !== 'number') || typeof it.url !== 'string') {
      throw new CmsError('internal', `the ${adapterName} media adapter returned an invalid item`);
    }
    if (DANGEROUS_URL.test(it.url)) continue;
    clean.push({
      id: String(it.id),
      url: it.url,
      alt: typeof it.alt === 'string' && it.alt ? it.alt : null,
      position: typeof it.position === 'number' && Number.isFinite(it.position) ? it.position : 0,
    });
  }
  clean.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return clean.map((it, i) => ({ ...it, position: i }));
}
