/**
 * A demo store for the shop's record collections: an in-memory table (fake
 * data, reset on every restart). It shows the record list and form in
 * /admin without a database. A real site passes its own `RecordAdapter`
 * instead (for example the Supabase adapter, with the signed-in person's own
 * client), see docs/records.md.
 *
 * Turned on with MOSTO_CMS_DEMO_RECORDS=1 (see mosto-cms.config.ts).
 */
import { createMemoryRecordAdapter, type MemoryRecordAdapter, type Values } from '@mosto-cms/core';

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
      product('p-1', 'Red wine glass', 'Calice da rosso', 'glass', 12, 'c-1', '/gallery/wine.svg'),
      product('p-2', 'Water tumbler', 'Bicchiere da acqua', 'glass', 6.5, 'c-1', '/gallery/wine.svg', { online: false }),
      product('p-3', 'Olive oil 500 ml', 'Olio d’oliva 500 ml', 'food', 14.9, 'c-2', '/gallery/kitchen.svg'),
      product('p-4', 'Tomato passata', 'Passata di pomodoro', 'food', 3.8, 'c-2', '/gallery/kitchen.svg'),
      product('p-5', 'Linen tablecloth', 'Tovaglia di lino', 'linen', 48, 'c-3', '/gallery/table.svg'),
      product('p-6', 'Cotton napkins', 'Tovaglioli di cotone', 'linen', 18, 'c-3', '/gallery/table.svg', { stock: 0 }),
      product('p-7', 'Espresso cups', 'Tazzine da caffè', 'glass', 22, 'c-1', '/gallery/wine.svg'),
      product('p-8', 'Dried oregano', 'Origano secco', 'food', 4.2, 'c-2', '/gallery/kitchen.svg', { online: false }),
      product('p-9', 'Serving board', 'Tagliere', 'linen', 36, 'c-3', '/gallery/table.svg'),
      product('p-10', 'Chili oil', 'Olio al peperoncino', 'food', 7.5, 'c-2', '/gallery/kitchen.svg'),
      product('p-11', 'Carafe', 'Caraffa', 'glass', 19, 'c-1', '/gallery/wine.svg'),
      product('p-12', 'Sea salt', 'Sale marino', 'food', 3.2, 'c-2', '/gallery/kitchen.svg'),
    ],
  };
}

const KEY = Symbol.for('mosto-cms.starter.demo-records');

/** One store per server process (route handlers may load this module more than once). */
export function demoRecords(): MemoryRecordAdapter {
  const g = globalThis as { [KEY]?: MemoryRecordAdapter };
  g[KEY] ??= createMemoryRecordAdapter({ rows: demoRows(), newId: (c, n) => `${c.key === 'shop' ? 'p' : 'c'}-new-${n}` });
  return g[KEY];
}
