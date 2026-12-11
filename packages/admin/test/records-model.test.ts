import { describe, expect, it } from 'vitest';

import type { FieldDef } from '@mosto-cms/core';

import { translator } from '../src/i18n.js';
import {
  buildFilters,
  cellText,
  changedValues,
  checkValues,
  createValues,
  fromInput,
  initialInputs,
  isWritable,
  issuesByField,
  issueText,
  nextSort,
  toggledStatus,
  toInput,
} from '../src/records-model.js';

const f = (path: string, kind: FieldDef['kind'], extra: Partial<FieldDef> = {}): FieldDef => ({ path, kind, label: path, ...extra });
const fields: FieldDef[] = [
  f('name', 'text', { required: true, maxLength: 10 }),
  f('price', 'number', { min: 0, step: 0.5 }),
  f('stock', 'number', { integer: true }),
  f('online', 'boolean'),
  f('kind', 'select', { options: [{ value: 'lamp', label: { en: 'Lamp', it: 'Lampada' } }] }),
  f('day', 'date'),
  f('at', 'date', { time: true }),
  f('category', 'relation', { target: 'categories' }),
  f('tags', 'list'),
  f('cover', 'image'),
  f('updatedAt', 'date', { readOnly: true }),
];
const t = translator('en');

describe('form inputs and protocol values', () => {
  it('round-trips every kind and treats empty controls as a cleared field', () => {
    const values = { name: 'Lamp', price: 12.5, stock: 3, online: true, kind: 'lamp', day: '2026-03-01', category: 'c-1', tags: ['a', 'b'], cover: '/x.png' };
    const inputs = initialInputs(fields, values);
    expect(inputs).toMatchObject({ name: 'Lamp', price: '12.5', stock: '3', online: true, kind: 'lamp', day: '2026-03-01', category: 'c-1', tags: ['a', 'b'], at: '' });
    for (const fd of fields) if (fd.path in values) expect(fromInput(fd, inputs[fd.path] ?? null)).toEqual(values[fd.path as keyof typeof values]);
    expect(fromInput(fields[1]!, '')).toBeNull();
    expect(fromInput(fields[1]!, '1,5')).toBe(1.5);
    expect(fromInput(fields[1]!, 'abc')).toBe('abc');
    expect(fromInput(fields[0]!, '')).toBeNull();
    expect(fromInput(fields[8]!, [])).toBeNull();
    expect(toInput(fields[3]!, null)).toBeNull();
  });

  it('converts date-times through the local datetime input', () => {
    const at = fields[6]!;
    const local = toInput(at, '2026-03-01T10:30:00.000Z') as string;
    expect(local).toMatch(/^2026-03-0[12]T\d{2}:30$/);
    expect(fromInput(at, local)).toBe('2026-03-01T10:30:00.000Z');
  });

  it('sends only changed writable fields on update, and given ones on create', () => {
    const original = { name: 'Lamp', price: 12.5, stock: null, online: null, tags: [], cover: '/x.png', updatedAt: '2026-01-01' };
    const inputs = initialInputs(fields, original);
    expect(changedValues(fields, original, inputs)).toEqual({});
    inputs.price = '13';
    inputs.online = false;
    inputs.cover = '/y.png'; // media of records: not sent (no media adapter yet)
    inputs.updatedAt = '2027-01-01'; // read-only: never sent
    expect(changedValues(fields, original, inputs)).toEqual({ price: 13, online: false });
    expect(createValues(fields, { ...initialInputs(fields), name: 'New', stock: '2' })).toEqual({ name: 'New', stock: 2 });
    expect(isWritable(fields[9]!)).toBe(false);
    expect(isWritable(fields[10]!)).toBe(false);
  });

  it('checks values like the server: required on create, ranges, steps, whole numbers', () => {
    expect(checkValues(fields, {}, 'create').map((i) => [i.path, i.code])).toEqual([['name', 'required']]);
    expect(checkValues(fields, {}, 'update')).toEqual([]);
    expect(checkValues(fields, { name: null, price: -1, stock: 1.5 }, 'update').map((i) => [i.path, i.code])).toEqual([
      ['name', 'required'],
      ['price', 'min'],
      ['stock', 'integer'],
    ]);
    expect(checkValues(fields, { price: 1.2 }, 'update')[0]?.code).toBe('step');
    expect(checkValues(fields, { name: 'x'.repeat(11) }, 'update')[0]?.code).toBe('max_length');
  });

  it('maps server issues to fields (list items to their list) and to readable text', () => {
    const byField = issuesByField([{ path: 'tags.1', code: 'max_length', message: 'x' }, { path: 'price', code: 'step', message: 'y' }, { path: 'nope', code: 'type' }, 'junk'], fields);
    expect(Object.keys(byField)).toEqual(['tags', 'price', 'nope']);
    expect(issueText(byField.price!, fields[1], t)).toBe('Use steps of 0.5.');
    expect(issueText({ path: 'name', code: 'max_length', message: '' }, fields[0], t)).toBe('Too long: at most 10 characters.');
    expect(issueText({ path: 'x', code: 'unknown' as never, message: '' }, undefined, t)).toBe('This value does not fit here.');
    expect(issuesByField(undefined, fields)).toEqual({});
  });
});

describe('list helpers', () => {
  it('builds typed filters from the controls and leaves empty ones out', () => {
    const declared = [
      { field: 'kind', op: 'in' as const },
      { field: 'price', op: 'range' as const },
      { field: 'online', op: 'eq' as const },
      { field: 'category', op: 'eq' as const },
      { field: 'day', op: 'gte' as const },
      { field: 'stock', op: 'in' as const },
    ];
    expect(buildFilters(declared, fields, {})).toEqual([]);
    expect(buildFilters(declared, fields, { 0: [], 1: { min: '', max: '' }, 2: [], 3: '' })).toEqual([]);
    expect(
      buildFilters(declared, fields, { 0: ['lamp'], 1: { min: '10', max: '' }, 2: ['false'], 3: ['c-2'], 4: '2026-01-01', 5: '1, 2' }),
    ).toEqual([
      { field: 'kind', op: 'in', value: ['lamp'] },
      { field: 'price', op: 'range', value: { min: 10 } },
      { field: 'online', op: 'eq', value: false },
      { field: 'category', op: 'eq', value: 'c-2' },
      { field: 'day', op: 'gte', value: '2026-01-01' },
      { field: 'stock', op: 'in', value: [1, 2] },
    ]);
  });

  it('sorts ascending first, then toggles', () => {
    expect(nextSort(null, 'price')).toEqual({ field: 'price', dir: 'asc' });
    expect(nextSort({ field: 'price', dir: 'asc' }, 'price')).toEqual({ field: 'price', dir: 'desc' });
    expect(nextSort({ field: 'price', dir: 'desc' }, 'name')).toEqual({ field: 'name', dir: 'asc' });
  });

  it('toggles the status between the published and draft values', () => {
    const status = { field: 'state', published: 'live', draft: 'draft' };
    expect(toggledStatus(status, 'live')).toBe('draft');
    expect(toggledStatus(status, 'draft')).toBe('live');
    expect(toggledStatus(status, 'retired')).toBe('live');
    expect(toggledStatus({ field: 'online', published: true, draft: false }, null)).toBe(true);
  });

  it('writes cells for people: option labels, yes/no, dates, numbers, relation titles', () => {
    const ctx = { lang: 'en', locales: ['en', 'it'], t, relationTitle: (id: string) => (id === 'c-1' ? 'Lighting' : undefined) };
    expect(cellText(fields[4]!, 'lamp', ctx)).toBe('Lamp');
    expect(cellText(fields[4]!, 'lamp', { ...ctx, lang: 'it', t: translator('it') })).toBe('Lampada');
    expect(cellText(fields[3]!, false, ctx)).toBe('No');
    expect(cellText(fields[5]!, '2026-03-01', ctx)).toBe('1 Mar 2026');
    expect(cellText(fields[1]!, 1234.5, ctx)).toBe('1,234.5');
    expect(cellText(fields[7]!, 'c-1', ctx)).toBe('Lighting');
    expect(cellText(fields[7]!, 'c-9', ctx)).toBe('c-9');
    expect(cellText(fields[8]!, ['a', 'b'], ctx)).toBe('a, b');
    expect(cellText(fields[0]!, null, ctx)).toBe('');
  });
});
