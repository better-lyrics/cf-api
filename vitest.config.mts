import path from 'node:path';
import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig(async () => {
	// Tests run against the real D1 schema, so a migration that drifts from the code fails here.
	const migrations = await readD1Migrations(path.join(__dirname, 'migrations'));

	return {
		test: {
			setupFiles: ['./test/apply-migrations.ts'],
			poolOptions: {
				workers: {
					wrangler: { configPath: './wrangler.toml' },
					miniflare: {
						bindings: { TEST_MIGRATIONS: migrations },
					},
				},
			},
		},
	};
});
