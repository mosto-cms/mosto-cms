export { createSupabaseRecordAdapter, fromColumn } from './adapter.js';
export type { AdapterOp, StoreErrorInfo, SupabaseRecordAdapterOptions } from './adapter.js';
export { isIdentifier, MappingError, resolveMappings } from './mapping.js';
export type { RelationMapping, ResolvedMapping, RightsProbe, RightsRow, RightsRule, ScopeValue, SupabaseCollectionMapping } from './mapping.js';
export { assertNotServiceRole, serviceRoleReason } from './guard.js';
export { containsPattern, quoteValue } from './postgrest.js';
export type {
  PostgrestClientLike,
  PostgrestErrorLike,
  PostgrestFilterLike,
  PostgrestQueryLike,
  PostgrestResponseLike,
  SupabaseLike,
} from './client.js';
