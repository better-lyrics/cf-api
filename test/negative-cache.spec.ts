import { env } from 'cloudflare:test';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { CacheService } from '../src/services/CacheService';

// Always write, so these tests see every entry; the sampling has its own test.
const cache = new CacheService({ ...env, NEGATIVE_WRITE_CHANCE: '1' } as any);
const DAY = 86400;

beforeAll(async () => {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS negative_mappings (
        source_platform TEXT NOT NULL, source_track_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (source_platform, source_track_id)
    )`).run();
});

beforeEach(async () => {
    await env.DB.prepare('DELETE FROM negative_mappings').run();
});

async function createdAt(platform: string, videoId: string): Promise<number | undefined> {
    const row = await env.DB.prepare('SELECT created_at FROM negative_mappings WHERE source_platform = ?1 AND source_track_id = ?2')
        .bind(platform, videoId).first<{ created_at: number }>();
    return row?.created_at;
}

async function age(seconds: number) {
    await env.DB.prepare('UPDATE negative_mappings SET created_at = created_at - ?1').bind(seconds).run();
}

describe('negative cache', () => {
    it('trusts a "no lyrics" answer for two days', async () => {
        await cache.saveNegative('golyrics', 'vid');
        expect(await cache.getNegative('golyrics', 'vid')).toEqual({ hit: true, stale: false });

        await age(DAY + 60);
        expect(await cache.getNegative('golyrics', 'vid')).toEqual({ hit: true, stale: false });

        await age(DAY);
        expect(await cache.getNegative('golyrics', 'vid')).toEqual({ hit: true, stale: true });
    });

    it('rechecks LRCLib after one day', async () => {
        await cache.saveNegative('lrclib', 'vid');
        expect(await cache.getNegative('lrclib', 'vid')).toEqual({ hit: true, stale: false });

        await age(DAY + 60);
        expect(await cache.getNegative('lrclib', 'vid')).toEqual({ hit: true, stale: true });
    });

    it('does not rewrite an entry written in the last hour', async () => {
        await cache.saveNegative('qq', 'vid');
        await age(120);
        const first = await createdAt('qq', 'vid');

        await cache.saveNegative('qq', 'vid');
        expect(await createdAt('qq', 'vid')).toBe(first);
    });

    it('restarts the TTL when a stale entry is re-affirmed', async () => {
        await cache.saveNegative('kugou', 'vid');
        await age(3 * DAY);
        expect(await cache.getNegative('kugou', 'vid')).toMatchObject({ stale: true });

        await cache.saveNegative('kugou', 'vid');
        expect(await cache.getNegative('kugou', 'vid')).toEqual({ hit: true, stale: false });
    });

    it('writes only a sample of "no lyrics" answers', async () => {
        const sampled = new CacheService(env as any);
        await sampled.saveNegative('spicy', 'skipped', () => 0.25);
        await sampled.saveNegative('spicy', 'written', () => 0.24);
        expect(await createdAt('spicy', 'skipped')).toBeUndefined();
        expect(await createdAt('spicy', 'written')).toBeDefined();
    });
});
