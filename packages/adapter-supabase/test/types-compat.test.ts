import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { PostgrestClientLike, SupabaseLike } from '../src/client.js';
import type { createFakeSupabase } from '../src/testing/index.js';

// Compile-time checks: a real supabase-js client fits `SupabaseLike`, untyped
// or typed with a generated `Database`; the in-memory fake fits both views.
type Shop = {
  public: {
    Tables: {
      products: {
        Row: { id: string; name: string; price: number | null; updated_at: string };
        Insert: { id?: string; name: string; price?: number | null; updated_at?: string };
        Update: { id?: string; name?: string; price?: number | null; updated_at?: string };
        Relationships: [];
      };
    };
    Views: Record<never, never>;
    Functions: Record<never, never>;
    Enums: Record<never, never>;
    CompositeTypes: Record<never, never>;
  };
};

export const untyped = (client: SupabaseClient): SupabaseLike => client;
export const typed = (client: SupabaseClient<Shop>): SupabaseLike => client;
export const fakeAsHost = (client: ReturnType<ReturnType<typeof createFakeSupabase>['client']>): SupabaseLike => client;
export const fakeAsInner = (client: ReturnType<ReturnType<typeof createFakeSupabase>['client']>): PostgrestClientLike => client;

describe('supabase-js compatibility', () => {
  it('is checked by the type checker (this file compiles)', () => {
    expect([untyped, typed, fakeAsHost, fakeAsInner].every((f) => typeof f === 'function')).toBe(true);
  });
});
