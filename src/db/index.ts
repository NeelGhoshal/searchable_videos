// Public surface of src/db. Raw pools and unscoped Kysely instances
// (`database()`, `createDatabase()` in ./client.js) are deliberately NOT
// exported here: all access goes through withTenant/withSystem (CLAUDE.md §1.4).
export { closeDatabase, withSystem, withTenant } from './client.js';
export type { Tx, TxRunner } from './client.js';
export { createPgLedger, llmCallToRow } from './ledger.js';
export { MVP_TENANT_ID } from './constants.js';
export { createPgDescriptionStore, rowToDescriptionRecord } from './descriptionStore.js';
export { createPgVideoStore } from './videoStore.js';
export type { DB, LlmCalls, Tenants, VideoAspects, VideoDescriptions, Videos } from './types.js';
