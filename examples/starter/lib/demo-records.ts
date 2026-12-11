/**
 * A demo store for the shop's record collections: an in-memory table (fake
 * data, reset on every restart). It shows the record list and form in
 * /admin without a database. A real site passes its own `RecordAdapter`
 * instead (for example the Supabase adapter, with the signed-in person's own
 * client), see docs/records.md.
 *
 * Turned on with MOSTO_CMS_DEMO_RECORDS=1 (see mosto-cms.config.ts).
 */
import { createMemoryRecordAdapter, type Ctx, type MemoryRecordAdapter, type RecordCollectionDef, type Values } from '@mosto-cms/core';

import { DEMO_CONTRIBUTOR_ID as CONTRIBUTOR } from './demo-roles';

const product = (id: string, en: string, it: string, kind: string, price: number, category: string, cover: string, extra: Values = {}) => ({
  id,
  values: {
    'en.name': en,
    'it.name': it,
    price,
    stock: 4,
    kind,
    online: true,
    category,
    cover,
    launchedOn: '2026-02-01',
    updatedAt: '2026-03-01T09:00:00.000Z',
    ...extra,
  } satisfies Values,
});

export function demoRows() {
  return {
    categories: [
      { id: 'c-1', values: { name: 'Glassware' } },
      { id: 'c-2', values: { name: 'Pantry' } },
      { id: 'c-3', values: { name: 'Table' } },
    ],
    shop: [
      product('p-1', 'Red wine glass', 'Calice da rosso', 'glass', 12, 'c-1', '/gallery/wine.svg', { owner: CONTRIBUTOR }),
      product('p-2', 'Water tumbler', 'Bicchiere da acqua', 'glass', 6.5, 'c-1', '/gallery/wine.svg', { online: false }),
      product('p-3', 'Olive oil 500 ml', 'Olio d’oliva 500 ml', 'food', 14.9, 'c-2', '/gallery/kitchen.svg', {
        owner: CONTRIBUTOR,
        description: 'Cold pressed olive oil from Puglia, harvest 2025.',
      }),
      product('p-4', 'Tomato passata', 'Passata di pomodoro', 'food', 3.8, 'c-2', '/gallery/kitchen.svg'),
      product('p-5', 'Linen tablecloth', 'Tovaglia di lino', 'linen', 48, 'c-3', '/gallery/table.svg'),
      product('p-6', 'Cotton napkins', 'Tovaglioli di cotone', 'linen', 18, 'c-3', '/gallery/table.svg', { stock: 0, owner: CONTRIBUTOR }),
      product('p-7', 'Espresso cups', 'Tazzine da caffè', 'glass', 22, 'c-1', '/gallery/wine.svg'),
      product('p-8', 'Dried oregano', 'Origano secco', 'food', 4.2, 'c-2', '/gallery/kitchen.svg', { online: false, owner: CONTRIBUTOR }),
      product('p-9', 'Serving board', 'Tagliere', 'linen', 36, 'c-3', '/gallery/table.svg'),
      product('p-10', 'Chili oil', 'Olio al peperoncino', 'food', 7.5, 'c-2', '/gallery/kitchen.svg'),
      product('p-11', 'Carafe', 'Caraffa', 'glass', 19, 'c-1', '/gallery/wine.svg'),
      product('p-12', 'Sea salt', 'Sale marino', 'food', 3.2, 'c-2', '/gallery/kitchen.svg'),
    ],
  };
}

const KEY = Symbol.for('mosto-cms.starter.demo-records');

/**
 * The store's own row rules, like row-level security in a database (the
 * `owner` column is the store's, not a field of the schema, so the CMS never
 * shows it): a `contributor` reads the products that are online plus their
 * own, and changes or deletes only their own; everyone else (a `manager`, or
 * the CMS's own editor login, which has no roles) reads and changes everything.
 */
const contributorOnly = (ctx: Ctx) => ctx.principal.roles.includes('contributor') && !ctx.principal.roles.includes('manager');

function canRead(c: RecordCollectionDef, row: { values: Values }, ctx: Ctx): boolean {
  if (c.key !== 'shop' || !contributorOnly(ctx)) return true;
  return row.values.online === true || row.values.owner === ctx.principal.id;
}

function canWrite(c: RecordCollectionDef, row: { id: string | null; values: Values }, ctx: Ctx): boolean {
  if (!contributorOnly(ctx)) return true;
  // A contributor creates nothing (new rows would have no owner) and changes only their own products.
  return c.key === 'shop' && row.id !== null && row.values.owner === ctx.principal.id;
}

/** One store per server process (route handlers may load this module more than once). */
export function demoRecords(): MemoryRecordAdapter {
  const g = globalThis as { [KEY]?: MemoryRecordAdapter };
  g[KEY] ??= createMemoryRecordAdapter({
    rows: demoRows(),
    canRead,
    canWrite,
    newId: (c, n) => `${c.key === 'shop' ? 'p' : 'c'}-new-${n}`,
    // The record history (kept in memory too). One earlier change by an AI assistant, to show how it looks.
    history: {
      seed: {
        shop: {
          'p-3': [
            {
              id: 'demo-ai-1',
              date: new Date(Date.now() - 2 * 3600_000).toISOString(),
              op: 'update',
              actor: { id: 'demo-assistant', name: 'Assistant', label: 'Assistant', via: 'key', ai: true, onBehalfOf: 'anna@example.com' },
              changes: [{ path: 'description', before: 'Cold pressed olive oil.', after: 'Cold pressed olive oil from Puglia, harvest 2025.' }],
            },
          ],
        },
      },
    },
    // Photos of the `photos` gallery: uploads are kept in memory and served by app/demo-media.
    media: {
      url: (path) => `/demo-media/${path}`,
      photos: {
        shop: {
          'p-1': { photos: [{ url: '/gallery/wine.svg', alt: 'Red wine glass on a table' }, { url: '/gallery/table.svg', alt: null }] },
          'p-3': { photos: [{ url: '/gallery/kitchen.svg', alt: 'Olive oil bottle' }] },
        },
      },
    },
  });
  return g[KEY];
}
