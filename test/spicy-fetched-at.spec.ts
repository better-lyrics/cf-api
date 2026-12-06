import { describe, expect, it } from 'vitest';
import { LyricsService } from '../src/services/LyricsService';

describe('Spicy lyrics fetch time', () => {
    it('is sent with the lyrics so caches can drop them 30 days after we fetched them', async () => {
        const service = new LyricsService({} as any) as any;
        const none = { getLrc: async () => null };
        service.goLyrics = service.qqLyrics = service.kugouLyrics = service.binimum = none;
        service.lrcLib = { getLyrics: async () => null };
        service.spicy = {
            getLrc: async () => ({ lyrics: '<tt/>', timingType: 'line', attribution: null, action: 'same', timestamp: 1_700_000_000 }),
        };

        const events: any[] = [];
        const result = await service.getLyricsStreaming(
            new URLSearchParams({ videoId: 'vid', song: 'Song', artist: 'Artist', album: 'Album', duration: '200' }),
            (event: any) => events.push(event),
        );

        expect(events.find(event => event.data?.provider === 'spicy')?.data.results).toEqual({
            lyrics: '<tt/>', timingType: 'line', attribution: null, fetchedAt: 1_700_000_000,
        });
        expect(result.spicyFetchedAt).toBe(1_700_000_000);
    });
});
