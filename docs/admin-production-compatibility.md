# Administrative storage compatibility without a generated-client replacement

Prepared over `559a2a59a07cf62da37ff3229c7afac479e3f6d9`. The cold baseline uses the locked Prisma 6.5.0 and TypeScript 5.9.3 versions reported by production; compare its existing main/storage-service hashes to the host before installation. The source Prisma schema and production generated client remain unchanged.

`storage-token-state` reads metadata for the additive token_enc column and enriches the existing Storage model through bound raw SELECTs scoped by both ID and tenant. A missing column preserves ordinary storage reads and fields, identifies the secret field as unavailable and refuses secret mutation. Database errors and missing records are not mistaken for absent schema. Token replacement/removal updates token_enc and clears plaintext inside the same owner transaction as the configuration and redacted receipt. No SQL migration occurs from a request.

Bootstrap, explicit Apply, and the existing legacy update path use the enriched state so encrypted tokens survive a later restart or ordinary edit. An encrypted token that cannot be opened never falls back to the legacy value. Explicit Apply builds candidates before replacing only the selected tenant's cached storage clients; Save only persists configuration, without moving files or calling storage agents.

Production requires the owning transactional receipt table, an actual additive-column preflight and its own FILES_SECRETS_KEY before encrypted credential changes. The additive migration is a reviewed separate operation. No package, generated client, .env, storage account, tenant parameter or active process is changed by preparing this port. New tests use isolated fixtures; production SQL and credentials are not imported.
