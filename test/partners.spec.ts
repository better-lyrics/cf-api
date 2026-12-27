import { env, createExecutionContext, waitOnExecutionContext, fetchMock } from 'cloudflare:test';
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import worker from '../src/index';
import {
    checkPartnerLimits,
    findPartner,
    getPartners,
    invalidateAfterSave,
    invalidateIfNegativeCleared,
    queuePartnerInvalidation,
    sendQueuedInvalidations,
    DEFAULT_DAILY_LIMIT,
} from '../src/partners';

const KEY = 'k'.repeat(40);
const OTHER_KEY = 'o'.repeat(40);
const partnersConfig = [
    { id: 'proxy', key: KEY, dailyLimit: 500, callbackUrl: 'https://proxy.test/invalidate', callbackSecret: 'proxy-secret' },
    { id: 'other', key: OTHER_KEY, callbackUrl: 'https://other.test/invalidate', callbackSecret: 'other-secret' },
];
// The test runtime has no rate limit bindings, so stand one in that always allows.
const testEnv = {
    ...env,
    BYPASS_AUTH: 'false',
    PARTNERS: JSON.stringify(partnersConfig),
    PARTNER_RATE_LIMIT: { limit: async () => ({ success: true }) },
} as any;

beforeAll(async () => {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS partner_usage (
        partner_id TEXT NOT NULL, day TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (partner_id, day)
    ) WITHOUT ROWID`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS partner_invalidations (
        video_id TEXT PRIMARY KEY, queued_at INTEGER NOT NULL, until_delivered INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID`).run();
});

beforeEach(async () => {
    await env.DB.prepare('DELETE FROM partner_usage').run();
    await env.DB.prepare('DELETE FROM partner_invalidations').run();
});

async function queued(): Promise<{ video_id: string, queued_at: number, until_delivered: number }[]> {
    const { results } = await env.DB.prepare('SELECT video_id, queued_at, until_delivered FROM partner_invalidations ORDER BY video_id')
        .all<{ video_id: string, queued_at: number, until_delivered: number }>();
    return results;
}

async function ageQueue(seconds: number) {
    await env.DB.prepare('UPDATE partner_invalidations SET queued_at = queued_at - ?1').bind(seconds).run();
}

describe('partner config', () => {
    it('parses partners and applies the default daily limit', () => {
        expect(getPartners(testEnv)).toEqual([
            partnersConfig[0],
            { ...partnersConfig[1], dailyLimit: DEFAULT_DAILY_LIMIT },
        ]);
    });

    it('skips entries with short keys and turns off callbacks without a secret', () => {
        const partners = getPartners({ PARTNERS: JSON.stringify([
            { id: 'short', key: 'too-short' },
            { id: 'no-secret', key: KEY, callbackUrl: 'https://x.test/invalidate' },
        ]) } as any);
        expect(partners).toEqual([{ id: 'no-secret', key: KEY, dailyLimit: DEFAULT_DAILY_LIMIT }]);
    });

    it('accepts no keys when the config is not valid JSON', async () => {
        expect(getPartners({ PARTNERS: '{nope' } as any)).toEqual([]);
        expect(await findPartner({ PARTNERS: '{nope' } as any, KEY)).toBeNull();
    });

    it('finds the partner a key belongs to', async () => {
        expect((await findPartner(testEnv, OTHER_KEY))?.id).toBe('other');
        expect(await findPartner(testEnv, KEY + 'x')).toBeNull();
        expect(await findPartner(testEnv, '')).toBeNull();
    });
});

describe('POST /v2/lyrics with a partner key', () => {
    async function lyrics(headers: Record<string, string>, envOverride: any = testEnv) {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request('http://localhost/v2/lyrics', {
                method: 'POST',
                headers,
                body: new URLSearchParams({ videoId: 'abc' }),
            }),
            envOverride,
            ctx,
        );
        return { response, ctx };
    }

    beforeEach(() => {
        fetchMock.activate();
        fetchMock.disableNetConnect();
    });

    afterEach(() => {
        fetchMock.deactivate();
    });

    it('rejects an unknown key', async () => {
        const { response, ctx } = await lyrics({ 'x-api-key': 'wrong'.repeat(10) });
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'Invalid API key', reason: 'invalid_api_key' });
    });

    it('still requires a JWT without a key', async () => {
        const { response, ctx } = await lyrics({});
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ reason: 'missing_token' });
    });

    it('streams lyrics for a valid key without a JWT', async () => {
        const { response, ctx } = await lyrics({ 'x-api-key': KEY });
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Type')).toBe('text/event-stream');
        expect(await response.text()).toContain('event:');
        await waitOnExecutionContext(ctx);
    });

    it('answers 429 with Retry-After when the per-minute limit is hit', async () => {
        const limitedEnv = { ...testEnv, PARTNER_RATE_LIMIT: { limit: async () => ({ success: false }) } };
        const { response, ctx } = await lyrics({ 'x-api-key': KEY }, limitedEnv);
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(429);
        expect(response.headers.get('Retry-After')).toBe('60');
        expect(await response.json()).toEqual({ error: 'Rate limit exceeded', reason: 'rate_limited' });
    });

    it('answers 429 until the next UTC day once the daily limit is reached', async () => {
        const capped = { id: 'capped', key: 'c'.repeat(40), dailyLimit: 15 };
        const cappedEnv = { ...testEnv, PARTNERS: JSON.stringify([capped]) };
        const always = () => 0;

        expect(await checkPartnerLimits(cappedEnv, getPartners(cappedEnv)[0], always)).toEqual({ allowed: true });
        const over = await checkPartnerLimits(cappedEnv, getPartners(cappedEnv)[0], always);
        expect(over).toMatchObject({ allowed: false, reason: 'daily_limit_reached' });

        const { response, ctx } = await lyrics({ 'x-api-key': capped.key }, cappedEnv);
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(429);
        const retryAfter = Number(response.headers.get('Retry-After'));
        expect(retryAfter).toBeGreaterThan(0);
        expect(retryAfter).toBeLessThanOrEqual(86400);
        expect(await response.json()).toEqual({ error: 'Rate limit exceeded', reason: 'daily_limit_reached' });
    });
});

describe('partner usage counting', () => {
    it('counts sampled requests in batches and leaves unsampled ones uncounted', async () => {
        const partner = { id: 'counted', key: KEY, dailyLimit: 1000 };
        expect(await checkPartnerLimits(testEnv, partner, () => 0.99)).toEqual({ allowed: true });
        expect(await env.DB.prepare('SELECT requests FROM partner_usage WHERE partner_id = ?1').bind('counted').first()).toBeNull();

        await checkPartnerLimits(testEnv, partner, () => 0);
        await checkPartnerLimits(testEnv, partner, () => 0);
        expect(await env.DB.prepare('SELECT requests FROM partner_usage WHERE partner_id = ?1').bind('counted').first())
            .toEqual({ requests: 20 });
    });
});

describe('partner invalidation callbacks', () => {
    function recorder(status = 200) {
        const calls: { url: string, auth: string | null, body: any }[] = [];
        const fetcher = (async (url: string, init: RequestInit) => {
            calls.push({ url, auth: new Headers(init.headers).get('Authorization'), body: JSON.parse(init.body as string) });
            return new Response(null, { status });
        }) as unknown as typeof fetch;
        return { calls, fetcher };
    }

    it('queues only saves that replaced earlier lyrics, and only once they land', async () => {
        await invalidateAfterSave(testEnv, 'first', false, Promise.resolve(true));
        await invalidateAfterSave(testEnv, 'failed', true, Promise.resolve(false));
        await invalidateAfterSave(testEnv, 'changed', true, Promise.resolve(true));
        expect((await queued()).map(row => row.video_id)).toEqual(['changed']);
    });

    it('queues a video when finding lyrics cleared a "no lyrics" entry', async () => {
        const cleared = (changes: number) => Promise.resolve({ meta: { changes } } as unknown as D1Result);
        await invalidateIfNegativeCleared(testEnv, 'never-negative', cleared(0));
        await invalidateIfNegativeCleared(testEnv, 'was-negative', cleared(1));
        expect((await queued()).map(row => row.video_id)).toEqual(['was-negative']);
    });

    it('does not queue anything when no partner has a callback', async () => {
        await queuePartnerInvalidation({ ...testEnv, PARTNERS: JSON.stringify([{ id: 'p', key: KEY }]) }, ['vid']);
        expect(await queued()).toEqual([]);
    });

    it('waits for a change to settle before sending it', async () => {
        await queuePartnerInvalidation(testEnv, ['fresh']);
        const { calls, fetcher } = recorder();
        expect(await sendQueuedInvalidations(testEnv, fetcher)).toEqual({ sent: 0, retrying: 0, dropped: 0 });
        expect(calls).toEqual([]);
        expect(await queued()).toHaveLength(1);
    });

    it('sends each partner the queued videos with its own secret, then clears them', async () => {
        await queuePartnerInvalidation(testEnv, ['a', 'b', 'a']);
        await ageQueue(120);
        const { calls, fetcher } = recorder();

        expect(await sendQueuedInvalidations(testEnv, fetcher)).toEqual({ sent: 2, retrying: 0, dropped: 0 });
        expect(calls).toEqual([
            { url: 'https://proxy.test/invalidate', auth: 'Bearer proxy-secret', body: { videoIds: ['a', 'b'] } },
            { url: 'https://other.test/invalidate', auth: 'Bearer other-secret', body: { videoIds: ['a', 'b'] } },
        ]);
        expect(await queued()).toEqual([]);
    });

    it('sends at most 10 videos per callback', async () => {
        await queuePartnerInvalidation(testEnv, Array.from({ length: 15 }, (_, i) => `v${i}`));
        await ageQueue(120);
        const { calls, fetcher } = recorder();

        await sendQueuedInvalidations(testEnv, fetcher);
        expect(calls.map(call => call.body.videoIds.length)).toEqual([10, 10, 5, 5]);
        expect(await queued()).toEqual([]);
    });

    it('stops starting batches once a run has used its time budget, leaving the rest queued', async () => {
        await queuePartnerInvalidation(testEnv, Array.from({ length: 30 }, (_, i) => `v${i}`));
        await ageQueue(120);
        const { calls, fetcher } = recorder();
        // Each callback round takes three minutes, so the third batch would start past the five-minute budget.
        let time = 0;
        const slowFetcher = (async (...args: Parameters<typeof fetch>) => {
            time += 90_000;
            return fetcher(...args);
        }) as typeof fetch;

        expect(await sendQueuedInvalidations(testEnv, slowFetcher, () => time)).toEqual({ sent: 20, retrying: 0, dropped: 0 });
        expect(calls).toHaveLength(4);
        expect(await queued()).toHaveLength(10);
    });

    it('keeps videos for a retry when a partner fails, and drops them after a day', async () => {
        await queuePartnerInvalidation(testEnv, ['retry']);
        await ageQueue(120);
        const failing = recorder(502);

        expect(await sendQueuedInvalidations(testEnv, failing.fetcher)).toEqual({ sent: 0, retrying: 1, dropped: 0 });
        expect(await queued()).toHaveLength(1);

        await ageQueue(2 * 86400);
        expect(await sendQueuedInvalidations(testEnv, failing.fetcher)).toEqual({ sent: 0, retrying: 0, dropped: 1 });
        expect(await queued()).toEqual([]);
    });

    it('keeps retrying videos queued untilDelivered past a day, until partners accept them', async () => {
        await queuePartnerInvalidation(testEnv, ['spicy'], { untilDelivered: true });
        await queuePartnerInvalidation(testEnv, ['other']);
        await ageQueue(2 * 86400);

        expect(await sendQueuedInvalidations(testEnv, recorder(502).fetcher)).toEqual({ sent: 0, retrying: 1, dropped: 1 });
        expect((await queued()).map(row => row.video_id)).toEqual(['spicy']);

        expect(await sendQueuedInvalidations(testEnv, recorder().fetcher)).toEqual({ sent: 1, retrying: 0, dropped: 0 });
        expect(await queued()).toEqual([]);
    });

    it('upgrades a queued video to untilDelivered but never downgrades it', async () => {
        await queuePartnerInvalidation(testEnv, ['up']);
        await queuePartnerInvalidation(testEnv, ['down'], { untilDelivered: true });
        await ageQueue(30);
        const before = await queued();

        await queuePartnerInvalidation(testEnv, ['up'], { untilDelivered: true });
        await invalidateAfterSave(testEnv, 'down', true, Promise.resolve(true));

        expect(await queued()).toEqual(before.map(row => ({ ...row, until_delivered: 1 })));
    });
});
