import { afterEach, describe, expect, it, vi } from 'vitest';
import { Binimum, BinimumParameters } from '../src/providers/Binimum';
import { flushObservability, getObservabilityData, runWithObservability } from '../src/observability';

const params: BinimumParameters = {
    song: 'Song',
    artist: 'Artist',
    album: null,
    duration: '200',
    videoId: 'vid',
    isrc: null,
};

async function lookUp(status: number) {
    const provider = new Binimum({} as any) as any;
    const saveNegative = vi.fn().mockResolvedValue(undefined);
    provider.cacheService = {
        getBinimumLyrics: vi.fn().mockResolvedValue(null),
        getNegative: vi.fn().mockResolvedValue({ hit: false, stale: false }),
        saveNegative,
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));

    const result = await runWithObservability(async () => {
        const lyrics = await provider.getLrc(params.videoId, params);
        await flushObservability();
        return lyrics;
    });
    return { result, saveNegative };
}

describe('Binimum', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('caches a 404 from the search as "no lyrics"', async () => {
        const { result, saveNegative } = await lookUp(404);
        expect(result).toBeNull();
        expect(saveNegative).toHaveBeenCalledWith('binimum', 'vid');
    });

    it('keeps serving cached lyrics when a background refetch fails', async () => {
        const provider = new Binimum({ REFETCH_CHANCE: '1' } as any) as any;
        provider.cacheService = {
            getBinimumLyrics: vi.fn().mockResolvedValue({
                lyrics: [{ format: 'ttml', content: '<tt>cached</tt>' }],
                lastUpdatedAt: 0,
                timingType: 'line',
            }),
            getNegative: vi.fn().mockResolvedValue({ hit: false, stale: false }),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 429 })));

        const flushed = await runWithObservability(async () => {
            const lyrics = await provider.getLrc(params.videoId, params);
            await flushObservability();
            return { lyrics, errors: getObservabilityData().binimumRefetchError };
        });
        expect(flushed.lyrics).toMatchObject({ lyrics: '<tt>cached</tt>', action: 'same' });
        expect(flushed.errors).toEqual(['Binimum search failed with 429']);
    });

    it('does not cache a failed search as "no lyrics"', async () => {
        const { result, saveNegative } = await lookUp(503);
        expect(result).toMatchObject({ lyrics: null, action: 'failed' });
        expect(saveNegative).not.toHaveBeenCalled();
    });
});
