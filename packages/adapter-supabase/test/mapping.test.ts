import { describe, expect, it } from 'vitest';
import { defineSchema, type MostoCmsSchema } from '@mosto-cms/core';
import { createSupabaseRecordAdapter, MappingError, resolveMappings, type SupabaseCollectionMapping } from '../src/index.js';
import { productMapping, shopSchema } from './helpers.js';

const ok = { products: productMapping, suppliers: { table: 'suppliers' } };
const resolve = (collections: Record<string, SupabaseCollectionMapping>, schema: MostoCmsSchema = shopSchema) => () =>
  resolveMappings(schema, collections);

describe('mapping validation (at creation)', () => {
  it('accepts a complete mapping and applies the defaults', () => {
    const m = resolveMappings(shopSchema, ok).get('products')!;
    expect(m).toMatchObject({ table: 'products', id: 'id', revision: 'updated_at', count: 'exact', readOnly: false });
    expect(m.columnOf.get('live')).toBe('is_live');
    expect(m.columnOf.get('name')).toBe('name');
    expect(m.search).toEqual(['name', 'notes']);
  });

  it('createSupabaseRecordAdapter validates too, and needs a client factory', () => {
    expect(() => createSupabaseRecordAdapter({ schema: shopSchema, collections: { products: productMapping }, client: () => ({}) as never })).toThrow(
      /"suppliers".*no mapping/,
    );
    expect(() => createSupabaseRecordAdapter({ schema: shopSchema, collections: ok } as never)).toThrow(/options.client must be a function/);
  });

  it.each([
    [{ ...ok, nope: { table: 't' } }, /no collection "nope"/],
    [{ ...ok, home: { table: 't' } }, /"home" is a file collection/],
    [{ ...ok, products: { ...productMapping, tabel: 'x' } as never }, /tabel is not a mapping option/],
    [{ ...ok, products: { ...productMapping, table: 'products; drop table x' } }, /table must be a plain column or table name/],
    [{ ...ok, products: { ...productMapping, id: 'id"' } }, /id must be a plain/],
    [{ ...ok, products: { ...productMapping, columns: { ...productMapping.columns, ghost: 'g' } } }, /"ghost" is not a field of "products"/],
    [{ ...ok, products: { ...productMapping, columns: { ...productMapping.columns, sku: 'name' } } }, /"sku" and "name" both map to column "name"|"name" and "sku" both map/],
    [{ ...ok, products: { ...productMapping, columns: { ...productMapping.columns, price: 'id' } } }, /maps to the id column "id": declare it readOnly/],
    [{ ...ok, products: { ...productMapping, columns: { ...productMapping.columns, sku: 'sku,id' } } }, /must be a plain column/],
    [{ ...ok, products: { ...productMapping, search: [] } }, /search is empty/],
    [{ ...ok, products: { ...productMapping, search: ['name', 'x)y'] } }, /search\[1\] must be a plain/],
    [{ ...ok, products: { ...productMapping, select: ['ghost'] } }, /select: "ghost" is not a field/],
    [{ ...ok, products: { ...productMapping, count: 'all' as never } }, /count must be/],
    [{ ...ok, products: { ...productMapping, status: { column: 'live' } } }, /status.column is "live" but the schema's status field "live" maps to "is_live"/],
    [{ ...ok, products: { ...productMapping, status: { column: 'is_live', published: 'yes' } } }, /status.published is "yes" but the schema says true/],
    [{ ...ok, suppliers: { table: 'suppliers', status: { column: 'name' } } }, /has no status block/],
    [{ ...ok, products: { ...productMapping, scope: { store_id: 's1' } as never } }, /scope must be a function/],
    [{ ...ok, products: { ...productMapping, defaults: { 'bad col': 1 } } }, /defaults key must be a plain/],
  ])('refuses a bad mapping %#', (collections, message) => {
    expect(resolve(collections as Record<string, SupabaseCollectionMapping>)).toThrow(MappingError);
    expect(resolve(collections as Record<string, SupabaseCollectionMapping>)).toThrow(message);
  });

  it('a field whose path is not a column name needs a column', () => {
    const schema = defineSchema({
      version: 2,
      locales: ['en', 'it'],
      collections: [{ key: 'pages', storage: 'records', label: 'Pages', fields: [{ path: 'en.title', kind: 'text', label: 'T' }] }],
    });
    expect(() => resolveMappings(schema, { pages: { table: 'pages' } })).toThrow(/field "en.title" of "pages" needs a column/);
    expect(resolveMappings(schema, { pages: { table: 'pages', columns: { 'en.title': 'title_en' } } }).get('pages')!.columnOf.get('en.title')).toBe('title_en');
  });

  it('status matching the schema is accepted', () => {
    expect(() => resolveMappings(shopSchema, { ...ok, products: { ...productMapping, status: { column: 'is_live', published: true, draft: false } } })).not.toThrow();
  });

  it('select keeps the sort fields', () => {
    const m = resolveMappings(shopSchema, { ...ok, products: { ...productMapping, select: ['sku'] } }).get('products')!;
    expect(m.listFields.map((f) => f.path).sort()).toEqual(['launchedOn', 'live', 'name', 'price', 'rank', 'sku']);
  });

  describe('relations', () => {
    it('derives a read-only mapping for a target with no mapping of its own', () => {
      const m = resolveMappings(shopSchema, { products: { ...productMapping, relations: { supplier: { table: 'suppliers', label: 'name' } } } });
      expect(m.get('suppliers')).toMatchObject({ table: 'suppliers', id: 'id', revision: null, readOnly: true, search: ['name'] });
    });

    it('refuses a relations entry on a field that is not a relation, or that disagrees with the target mapping', () => {
      expect(resolve({ ...ok, products: { ...productMapping, relations: { sku: { table: 'suppliers', label: 'name' } } } })).toThrow(/"sku" is not a relation field/);
      expect(resolve({ ...ok, products: { ...productMapping, relations: { supplier: { table: 'vendors', label: 'name' } } } })).toThrow(
        /relations\["supplier"\].table is "vendors" but collections.suppliers.table is "suppliers"/,
      );
    });

    it('a derived target must have only its label field', () => {
      const schema = structuredClone(shopSchema) as MostoCmsSchema;
      (schema.collections[2] as { fields: unknown[] }).fields.push({ path: 'city', kind: 'text', label: 'City' });
      expect(() => resolveMappings(schema, { products: { ...productMapping, relations: { supplier: { table: 'suppliers', label: 'name' } } } })).toThrow(
        /declares more fields than the label \(city\)/,
      );
    });
  });
});
