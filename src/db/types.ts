/**
 * Kysely table types. Hand-written in kysely-codegen's output shape for P0
 * (migration 001 only); `pnpm db:codegen` regenerates this file from the live
 * schema once the DB is up. Commit the regenerated file.
 */
import type { ColumnType } from 'kysely';

export type Generated<T> =
  T extends ColumnType<infer S, infer I, infer U>
    ? ColumnType<S, I | undefined, U>
    : ColumnType<T, T | undefined, T>;

export type Int8 = ColumnType<string, bigint | number | string, bigint | number | string>;

export type Numeric = ColumnType<string, number | string, number | string>;

export type Timestamp = ColumnType<Date, Date | string, Date | string>;

export interface LlmCalls {
  attempts: Generated<number>;
  backend: string;
  cache_hit: Generated<boolean>;
  cached_tokens: Generated<number>;
  cost_usd: Generated<Numeric>;
  created_at: Generated<Timestamp>;
  error: string | null;
  error_code: string | null;
  finish_reason: string | null;
  id: Generated<Int8>;
  input_audio_tokens: Generated<number>;
  input_tokens: Generated<number>;
  latency_ms: number | null;
  model: string;
  model_version: string | null;
  output_tokens: Generated<number>;
  price_version: string | null;
  prompt_version: string | null;
  purpose: string;
  request_hash: string | null;
  run_id: string | null;
  schema_version: string | null;
  status: string;
  subject_ref: string | null;
  tenant_id: string | null;
  thinking_tokens: Generated<number>;
}

export interface Tenants {
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  name: string;
  slug: string;
}

export interface DB {
  llm_calls: LlmCalls;
  tenants: Tenants;
}
