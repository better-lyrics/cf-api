import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import worker from '../src/index';
import { matchesAnySecret } from '../src/auth';

describe('matchesAnySecret', () => {
    it('accepts a secret that matches any configured one', async () => {
        expect(await matchesAnySecret('second', ['first', 'second'])).toBe(true);
        expect(await matchesAnySecret('first', ['first'])).toBe(true);
    });

    it('rejects wrong, prefixed, and partial secrets', async () => {
        expect(await matchesAnySecret('nope', ['first', 'second'])).toBe(false);
        expect(await matchesAnySecret('firs', ['first'])).toBe(false);
        expect(await matchesAnySecret('first-and-more', ['first'])).toBe(false);
    });

    it('never matches when either side is empty', async () => {
        expect(await matchesAnySecret('', ['', 'first'])).toBe(false);
        expect(await matchesAnySecret(null, ['first'])).toBe(false);
        expect(await matchesAnySecret('first', [])).toBe(false);
        expect(await matchesAnySecret('first', [undefined, ''])).toBe(false);
    });
});

describe('DELETE /cache admin key', () => {
    const testEnv = { ...env, BYPASS_AUTH: 'false', ADMIN_KEYS: 'key-one,key-two' } as any;

    async function deleteCache(adminKey: string) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request('http://localhost/cache?videoId=vid', { method: 'DELETE', headers: { 'x-admin-key': adminKey } }),
            testEnv,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        return response;
    }

    it('rejects a key that is not configured', async () => {
        const response = await deleteCache('key-three');
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({
            error: 'Unauthorized',
            failures: [{ method: 'admin_key', reason: 'invalid_admin_key' }],
        });
    });
});
