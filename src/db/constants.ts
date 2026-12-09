/**
 * Fixed id of the `mvp` tenant created by `pnpm db:seed` (P1 contract C2).
 * A real RFC 9562 v4 UUID: `withTenant` validates with `z.uuid()`, which
 * rejects ids such as 00000000-0000-0000-0000-000000000001.
 */
export const MVP_TENANT_ID = '5c1f8e3a-7b24-4d6e-9a0f-3e2b8c4d1a57';
export const MVP_TENANT_SLUG = 'mvp';
export const MVP_TENANT_NAME = 'MVP';
