export { createSupabaseRecordAdapter, fromColumn } from './adapter.js';
export type { AdapterOp, StoreErrorInfo, SupabaseRecordAdapterOptions } from './adapter.js';
export { isIdentifier, MappingError, resolveMappings } from './mapping.js';
export type { GalleryMapping, RelationMapping, ResolvedGallery, ResolvedMapping, RightsProbe, RightsRow, RightsRule, ScopeValue, SupabaseCollectionMapping } from './mapping.js';
export { mediaObjectName } from './media.js';
export { decodeHistoryCursor, encodeHistoryCursor, resolveHistory } from './history.js';
export type { ResolvedHistory, SupabaseHistoryColumns, SupabaseHistoryOptions } from './history.js';
export { assertNotServiceRole, serviceRoleReason } from './guard.js';
export { containsPattern, quoteValue } from './postgrest.js';
export type {
  PostgrestClientLike,
  PostgrestErrorLike,
  PostgrestFilterLike,
  PostgrestQueryLike,
  PostgrestResponseLike,
  StorageBucketLike,
  StorageClientLike,
  StorageErrorLike,
  StorageResponseLike,
  SupabaseLike,
} from './client.js';
