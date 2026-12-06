import { applyD1Migrations, env } from 'cloudflare:test';

declare module 'cloudflare:test' {
    interface ProvidedEnv {
        DB: D1Database;
        TEST_MIGRATIONS: D1Migration[];
    }
}

// Runs before every test file. Applying is idempotent: migrations already recorded in d1_migrations are skipped.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
