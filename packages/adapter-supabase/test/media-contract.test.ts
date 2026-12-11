import { describe, it } from 'vitest';
import { runMediaAdapterContract } from '@mosto-cms/core/testing';
import { fakeMediaContractSetup } from '../src/testing/index.js';

// The core's media adapter contract (gallery photos: child rows + Storage), on
// the in-memory fake of PostgREST and Storage with row-level security and
// storage policies that check the parent row. Nothing here talks to a network.
runMediaAdapterContract(fakeMediaContractSetup(), { describe, it, name: 'adapter-supabase media on the in-memory fake' });
