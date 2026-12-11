/**
 * Backwards compatibility: a v1 site (file collections only, in the shape of
 * the sites in production: localized page copy, list collections with
 * galleries, lists, videos, links and AI-locked fields) must parse and behave
 * byte for byte as before record collections existed, for every v1 client,
 * also when the site adds record collections to its schema.
 */
import { describe, expect, it } from 'vitest';

import {
  createCms,
  createMemoryAdapter,
  createMemoryRecordAdapter,
  handleRequest,
  validateSchema,
  type MostoCmsSchema,
} from '../src/index.js';

const v1Schema = {
  version: 1,
  site: { name: 'Example Coast', url: 'https://example.test' },
  locales: ['it', 'en'],
  defaultLocale: 'it',
  media: { dir: 'public/uploads', publicPath: '/uploads', maxBytes: 5_000_000 },
  collections: [
    {
      key: 'content',
      file: 'app/data/content.json',
      idField: 'id',
      type: 'single',
      label: { it: 'Testi del sito', en: 'Site copy' },
      fields: [
        { path: 'it.hero.title', kind: 'text', label: 'Titolo (IT)', required: true, maxLength: 60, ai: { instructions: 'Short.' } },
        { path: 'en.hero.title', kind: 'text', label: 'Title (EN)' },
        { path: 'it.hero.subtitle', kind: 'multiline', label: 'Sottotitolo (IT)' },
        { path: 'hero.video', kind: 'video', label: 'Video', accept: ['video/mp4'] },
        { path: 'contact.url', kind: 'url', label: 'Booking link' },
      ],
    },
    {
      key: 'recipes',
      file: 'app/data/recipes.json',
      idField: 'slug',
      type: 'list',
      titleField: '{locale}.name',
      label: { it: 'Ricette', en: 'Recipes' },
      fields: [
        { path: 'it.name', kind: 'text', label: 'Nome (IT)' },
        { path: 'en.name', kind: 'text', label: 'Name (EN)' },
        { path: 'cover', kind: 'image', label: 'Copertina' },
        { path: 'gallery', kind: 'imageList', label: 'Galleria', maxItems: 6 },
        { path: 'it.highlights', kind: 'list', label: 'Punti forti' },
        { path: 'price', kind: 'text', label: 'Prezzo', ai: { locked: true } },
      ],
    },
  ],
} as const;

const files = {
  'app/data/content.json':
    JSON.stringify({ id: 'home', it: { hero: { title: 'Benvenuti', subtitle: 'Il mare' } }, en: { hero: { title: 'Welcome' } }, hero: { video: '/v.mp4' }, contact: { url: 'https://example.test/book' } }, null, 2) + '\n',
  'app/data/recipes.json':
    JSON.stringify(
      [
        { slug: 'north', it: { name: 'Nord', highlights: ['Vista', 'Sole'] }, en: { name: 'North' }, cover: '/n.jpg', gallery: ['/n1.jpg', '/n2.jpg'], price: '100' },
        { slug: 'south', it: { name: 'Sud' }, en: { name: 'South' }, cover: '/s.jpg', gallery: [], price: '80', internal: { id: 7 } },
      ],
      null,
      2,
    ) + '\n',
};

/** The same site after adding record collections (schema v2), with a record adapter configured. */
function withRecords(): MostoCmsSchema {
  const s = structuredClone(v1Schema) as unknown as MostoCmsSchema;
  s.version = 2;
  s.collections.push({
    key: 'catalogue',
    storage: 'records',
    label: 'Catalogue',
    fields: [
      { path: 'name', kind: 'text', label: 'Name', required: true },
      { path: 'price', kind: 'number', label: 'Price' },
    ],
    list: { search: ['name'] },
  });
  return s;
}

/** Every v1 operation, in order, against a fresh store. Returns each HTTP-level answer serialized. */
async function transcript(make: (adapter: ReturnType<typeof createMemoryAdapter>) => Parameters<typeof handleRequest>[0]): Promise<string[]> {
  const adapter = createMemoryAdapter(files);
  const cms = make(adapter);
  const calls: unknown[] = [
    { op: 'describe' },
    { op: 'listEditableFields' },
    { op: 'listEditableFields', input: { collection: 'recipes' } },
    { op: 'listEntries', input: { collection: 'recipes', locale: 'en' } },
    { op: 'getField', input: { collection: 'content', id: 'home' } },
    { op: 'getField', input: { collection: 'recipes', id: 'north', path: 'gallery.1' } },
    { op: 'getField', input: { collection: 'recipes', id: 'south', path: 'internal.id' } },
    { op: 'previewChange', input: { changes: [{ collection: 'content', id: 'home', path: 'it.hero.title', value: 'Ciao' }] } },
    {
      op: 'publish',
      input: {
        message: 'Spring copy',
        changes: [
          { collection: 'content', id: 'home', path: 'it.hero.title', value: 'Ciao', before: 'Benvenuti' },
          { collection: 'recipes', id: 'north', path: 'gallery.0', value: '/n9.jpg' },
        ],
      },
    },
    { op: 'publish', input: { changes: [{ collection: 'content', id: 'home', path: 'it.hero.title', value: 'Ciao', before: 'Benvenuti' }] } },
    { op: 'publish', input: { changes: [{ collection: 'content', id: 'home', path: 'it.hero.title', value: 'x'.repeat(61) }] } },
    { op: 'publish', input: { changes: [{ collection: 'content', id: 'home', path: 'nope', value: 'x' }] } },
    { op: 'history', input: { limit: 5 } },
    { op: 'revert', input: { revision: 'r2' } },
    { op: 'uploadAsset', input: { filename: 'Photo.JPG', contentType: 'image/jpeg', dataBase64: 'AAAA' } },
    { op: 'queryEntries', input: { collection: 'catalogue' } },
    { op: 'listEntries', input: { collection: 'catalogue' } },
    { op: 'nope' },
  ];
  const out: string[] = [];
  for (const body of calls) out.push(JSON.stringify(await handleRequest(cms, body)));
  out.push(JSON.stringify(adapter.files()));
  return out;
}

describe('v1 compatibility', () => {
  it('a v1 schema still parses unchanged (unknown properties still ignored on file collections)', () => {
    expect(validateSchema(v1Schema)).toEqual(v1Schema);
    const lenient = structuredClone(v1Schema) as unknown as { collections: Array<Record<string, unknown> & { fields: Array<Record<string, unknown>> }> };
    lenient.collections[1]!.status = 'ignored';
    lenient.collections[1]!.fields[0]!.min = 3;
    expect(() => validateSchema(lenient)).not.toThrow();
  });

  it('v1 clients get the same answers, byte for byte, when the site adds record collections', async () => {
    const before = await transcript((adapter) => createCms({ schema: v1Schema as unknown as MostoCmsSchema, adapter, randomId: () => 'fixed000' }));
    const after = await transcript((adapter) =>
      createCms({
        schema: withRecords(),
        adapter,
        randomId: () => 'fixed000',
        records: createMemoryRecordAdapter({ rows: { catalogue: [{ id: 'c1', values: { name: 'Lamp', price: 30 } }] } }),
        principal: { id: 'u1', email: 'editor@example.test', name: 'Editor', roles: ['manager'], via: 'editor-session' },
      }),
    );
    expect(after).toEqual(before);
    // Sanity: the transcript exercises successes and failures.
    expect(before.filter((x) => x.includes('"ok":true')).length).toBeGreaterThan(8);
    expect(before.filter((x) => x.includes('"ok":false')).length).toBeGreaterThan(3);
  });

  it('v2 clients get the same file-collection answers too (only describe/listEditableFields gain fields)', async () => {
    const v1 = await transcript((adapter) => createCms({ schema: v1Schema as unknown as MostoCmsSchema, adapter, randomId: () => 'fixed000' }));
    const v2 = await transcript((adapter) =>
      createCms({ schema: withRecords(), adapter, randomId: () => 'fixed000', protocol: 'mosto-cms/2', records: createMemoryRecordAdapter() }),
    );
    const strip = (s: string) => s.replace('"protocol":"mosto-cms/2"', '"protocol":"mosto-cms/1"');
    // describe, listEditableFields x2 differ (additive); record ops and unknown op differ by design.
    for (const i of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 18]) expect(strip(v2[i] as string)).toBe(v1[i]);
    expect(JSON.parse(v2[2] as string).body.result[0]).toEqual({ ...JSON.parse(v1[2] as string).body.result[0], storage: 'file' });
  });
});
