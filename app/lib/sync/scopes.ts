/**
 * The scopes the per-vendor sync apps ask for: read-only, nothing else.
 * In its own file (not *.server.ts) because the team page shows them.
 */
export const SYNC_SCOPES = ["read_products", "read_inventory"] as const;

export const syncScopesText = SYNC_SCOPES.join(", ");
