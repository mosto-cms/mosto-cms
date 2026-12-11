import { describe, it } from 'vitest';
import { runRecordAdapterContract } from '@mosto-cms/core/testing';
import { fakeContractSetup } from '../src/testing/index.js';

// The core's record adapter contract, on the in-memory fake of PostgREST with
// row-level security in the fake store. Nothing here talks to a network.
runRecordAdapterContract(fakeContractSetup(), { describe, it, name: 'adapter-supabase on the in-memory fake (rights: rule)' });
runRecordAdapterContract(fakeContractSetup({ rights: 'probe' }), { describe, it, name: 'adapter-supabase on the in-memory fake (rights: database probe)' });
runRecordAdapterContract(fakeContractSetup({ rights: 'none' }), { describe, it, name: 'adapter-supabase on the in-memory fake (no rights hook)' });
