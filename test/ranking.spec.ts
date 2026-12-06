import { env, createExecutionContext, createScheduledController, fetchMock, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import worker from '../src/index';
import { Ranking, SHARED_RANKING_MAX_ENTRIES, sharedRanking } from '../src/providers/Ranking';
import { MAX_REFRESH_BODY_BYTES } from '../src/endpoints/UnisonRefresh';
import { Unison, UNISON_SESSION_HEADER } from '../src/providers/Unison';
import { RankingEntry, RankingPayload } from '../src/types';
import { clearCacheTables, postJson, postLyrics, SseEvent, testEnv, UNISON_ORIGIN } from './helpers';

const primary = { id: 7, videoId: 'vid', lyrics: '[00:01.00] hello', format: 'lrc', voteCount: 3, userVote: 1, variant: 'primary' };
const challenger = { id: 9, videoId: 'vid', lyrics: '[00:01.00] hi', format: 'lrc', voteCount: 0, variant: 'explore' };

function makeRanking(videoId: string, version: number, userVote?: 1 | -1 | null): RankingPayload {
    return {
        schema: 1,
        videoId,
        version,
        priorsVersion: 1,
        priors: { 'bLyrics-richsynced': 1, 'lrclib-plain': 0 },
        w: 1,
        voting: true,
        entries: [{
            fingerprint: `blf1:${'a'.repeat(64)}`,
            providers: ['bLyrics-richsynced'],
            syncType: 'syllable',
            lineCount: 40,
            rank: 1.2,
            voteScore: 0.2,
            effectiveScore: 0.5,
            voteCount: 3,
            confidence: 'low',
            proven: false,
            hidden: false,
            ...(userVote !== undefined ? { userVote } : {}),
        }],
        unison: null,
    };
}

function withoutUserVotes(ranking: RankingPayload): RankingPayload {
    return { ...ranking, entries: ranking.entries.map(({ userVote: _u, ...rest }) => rest) };
}

const SESSION = 'c2Vzc2lvbi10b2tlbi1mb3ItdGhlLXRlc3Qtc3VpdGU';
const withSession = { [UNISON_SESSION_HEADER]: SESSION };
const headers = { 'x-blyrics-api-key': 'api-key', authorization: `Bearer ${SESSION}` };
/** What an extension that predates sessions gets forwarded: its bare key id. */
const keyHeaders = { 'x-blyrics-api-key': 'api-key', 'x-key-id': 'key' };

function mockLyrics(path: string, status: number, body?: unknown, delayMs = 0, expected: Record<string, string> = headers) {
    const scope = fetchMock.get(UNISON_ORIGIN)
        .intercept({ path, headers: expected })
        .reply(status, body === undefined ? '' : JSON.stringify(body));
    if (delayMs) scope.delay(delayMs);
}

async function storedRanking(videoId: string) {
    return env.DB.prepare('SELECT version, payload FROM ranking_cache WHERE video_id = ?1')
        .bind(videoId).first<{ version: number; payload: string | null }>();
}

async function storedUnison(videoId: string) {
    return env.DB.prepare('SELECT found, payload, version FROM unison_cache WHERE video_id = ?1')
        .bind(videoId).first<{ found: number | null; payload: string | null; version: number }>();
}

async function seedRanking(videoId: string, version: number) {
    await new Ranking(testEnv).refreshStatement(videoId, version, makeRanking(videoId, version), Date.now() - 10).run();
}

const rankingEvents = (events: SseEvent[]) => events.filter(e => e.type === 'ranking').map(e => e.data);
const unisonEvents = (events: SseEvent[]) => events.filter(e => e.type === 'provider' && e.data.provider === 'unison').map(e => e.data.results);

beforeEach(async () => {
    await clearCacheTables();
    fetchMock.activate();
    fetchMock.disableNetConnect();
});

afterEach(() => {
    fetchMock.assertNoPendingInterceptors();
    fetchMock.deactivate();
});

// No provider upstream is mocked, so the provider pipeline takes its error path in every request below.
describe('POST /v2/lyrics with ranking=1 and unison=1', () => {
    it('sends the shared ranking from D1, then the personal one from the single Unison call', async () => {
        await seedRanking('rv1', 1);
        const personal = makeRanking('rv1', 2, 1);
        mockLyrics('/lyrics?v=rv1&ranking=1&explore=client', 200, {
            data: { ...primary, videoId: 'rv1' },
            ranking: personal,
            challenger: { ...challenger, videoId: 'rv1' },
        });

        const events = await postLyrics({ videoId: 'rv1', unison: '1', ranking: '1', explore: 'client' }, withSession);

        expect(rankingEvents(events)).toEqual([
            { stage: 'shared', ranking: makeRanking('rv1', 1) },
            { stage: 'personal', ranking: personal },
        ]);
        expect(unisonEvents(events)).toEqual([
            { stage: 'personal', found: true, data: { ...primary, videoId: 'rv1' }, challenger: { ...challenger, videoId: 'rv1' } },
        ]);

        // The newer ranking is written back without userVote, and the shared lyric takes its version.
        const ranking = await storedRanking('rv1');
        expect(ranking?.version).toBe(2);
        expect(JSON.parse(ranking!.payload!)).toEqual(withoutUserVotes(personal));
        const unison = await storedUnison('rv1');
        expect(unison?.version).toBe(2);
        expect(JSON.parse(unison!.payload!)).not.toHaveProperty('userVote');
    });

    it('sends the ranking from a keyless Unison call as shared, never personal', async () => {
        const live = makeRanking('rv8', 2);
        fetchMock.get(UNISON_ORIGIN)
            .intercept({ path: '/lyrics?v=rv8&ranking=1', headers: { 'x-blyrics-api-key': 'api-key' } })
            .reply(200, (opts) => {
                expect(new Headers(opts.headers as HeadersInit).has('x-key-id')).toBe(false);
                return JSON.stringify({ data: { ...primary, videoId: 'rv8' }, ranking: live });
            });

        const events = await postLyrics({ videoId: 'rv8', unison: '1', ranking: '1' });

        expect(rankingEvents(events)).toEqual([{ stage: 'shared', ranking: live }]);
        expect((await storedRanking('rv8'))?.version).toBe(2);
    });

    it('forwards the session as a bearer instead of the key id', async () => {
        const personal = makeRanking('rv9', 2, -1);
        fetchMock.get(UNISON_ORIGIN)
            .intercept({ path: '/lyrics?v=rv9&ranking=1', headers })
            .reply(200, (opts) => {
                expect(new Headers(opts.headers as HeadersInit).has('x-key-id')).toBe(false);
                return JSON.stringify({ data: { ...primary, videoId: 'rv9' }, ranking: personal });
            });

        const events = await postLyrics({ videoId: 'rv9', unison: '1', unisonKeyId: 'key', ranking: '1' }, withSession);

        expect(rankingEvents(events)).toEqual([{ stage: 'personal', ranking: personal }]);
        expect(JSON.parse((await storedRanking('rv9'))!.payload!)).toEqual(withoutUserVotes(personal));
    });

    it('sends the ranking for a bare key id as shared: Unison gives a key id no votes', async () => {
        const live = makeRanking('rv10', 2);
        mockLyrics('/lyrics?v=rv10&ranking=1', 200, { data: { ...primary, videoId: 'rv10' }, ranking: live }, 0, keyHeaders);

        const events = await postLyrics({ videoId: 'rv10', unison: '1', unisonKeyId: 'key', ranking: '1' });

        expect(rankingEvents(events)).toEqual([{ stage: 'shared', ranking: live }]);
    });

    it('ignores a malformed session header and falls back to the key id', async () => {
        const live = makeRanking('rv11', 2);
        mockLyrics('/lyrics?v=rv11&ranking=1', 200, { data: null, ranking: live }, 0, keyHeaders);

        const events = await postLyrics(
            { videoId: 'rv11', unison: '1', unisonKeyId: 'key', ranking: '1' },
            { [UNISON_SESSION_HEADER]: 'not a token!' },
        );

        expect(rankingEvents(events)).toEqual([{ stage: 'shared', ranking: live }]);
    });

    it('sends personal errors when Unison rejects the session, so the extension renews it', async () => {
        mockLyrics('/lyrics?v=rv12&ranking=1', 401, { success: false, error: 'SESSION_INVALID' });

        const events = await postLyrics({ videoId: 'rv12', unison: '1', ranking: '1' }, withSession);

        expect(rankingEvents(events)).toEqual([{ stage: 'personal', error: true }]);
        expect(unisonEvents(events)).toEqual([{ stage: 'personal', error: true }]);
        expect(await storedRanking('rv12')).toBeNull();
    });

    it('keeps ranking and challenger out of the lyric data it sends and caches', async () => {
        mockLyrics('/lyrics?v=rv2&ranking=1', 200, {
            data: { ...primary, videoId: 'rv2', ranking: { nested: true }, challenger: { nested: true } },
            ranking: makeRanking('rv2', 1),
        });

        const events = await postLyrics({ videoId: 'rv2', unison: '1', ranking: '1' }, withSession);

        expect(unisonEvents(events)).toEqual([{ stage: 'personal', found: true, data: { ...primary, videoId: 'rv2' } }]);
        const { userVote: _u, variant: _v, ...shared } = { ...primary, videoId: 'rv2' };
        expect(JSON.parse((await storedUnison('rv2'))!.payload!)).toEqual(shared);
    });

    it('maps data: null to a not-found personal event and still sends the ranking', async () => {
        const ranking = makeRanking('rv3', 0);
        mockLyrics('/lyrics?v=rv3&ranking=1', 200, { data: null, ranking });

        const events = await postLyrics({ videoId: 'rv3', unison: '1', ranking: '1' }, withSession);

        expect(unisonEvents(events)).toEqual([{ stage: 'personal', found: false }]);
        expect(rankingEvents(events)).toEqual([{ stage: 'personal', ranking }]);
        expect((await storedRanking('rv3'))?.version).toBe(0);
    });

    it('sends a personal ranking error when Unison fails, after the shared copy', async () => {
        await seedRanking('rv4', 3);
        mockLyrics('/lyrics?v=rv4&ranking=1', 500, { success: false });

        const events = await postLyrics({ videoId: 'rv4', unison: '1', ranking: '1' }, withSession);

        expect(rankingEvents(events)).toEqual([
            { stage: 'shared', ranking: makeRanking('rv4', 3) },
            { stage: 'personal', error: true },
        ]);
        expect(unisonEvents(events)).toEqual([{ stage: 'personal', error: true }]);
    });

    it('sends a personal ranking error when Unison answers without a ranking', async () => {
        mockLyrics('/lyrics?v=rv5&ranking=1', 404);

        const events = await postLyrics({ videoId: 'rv5', unison: '1', ranking: '1' }, withSession);

        expect(unisonEvents(events)).toEqual([{ stage: 'personal', found: false }]);
        expect(rankingEvents(events)).toEqual([{ stage: 'personal', error: true }]);
    });

    it('does not roll the shared ranking back to an older live version', async () => {
        await seedRanking('rv6', 5);
        const older = makeRanking('rv6', 4);
        mockLyrics('/lyrics?v=rv6&ranking=1', 200, { data: { ...primary, videoId: 'rv6' }, ranking: older });

        const events = await postLyrics({ videoId: 'rv6', unison: '1', ranking: '1' }, withSession);

        expect(rankingEvents(events)[1]).toEqual({ stage: 'personal', ranking: older });
        expect((await storedRanking('rv6'))?.version).toBe(5);
    });

    it('never holds back the provider events, and closes the stream once the ranking is sent', async () => {
        mockLyrics('/lyrics?v=rv7&ranking=1', 200, { data: null, ranking: makeRanking('rv7', 1) }, 300);

        const events = await postLyrics({ videoId: 'rv7', unison: '1', ranking: '1' }, withSession);

        const types = events.map(e => e.type);
        const pipelineEnd = types.findIndex(t => t === 'done' || t === 'error');
        const personalRanking = events.findIndex(e => e.type === 'ranking' && e.data.stage === 'personal');
        expect(pipelineEnd).toBeGreaterThanOrEqual(0);
        expect(personalRanking).toBeGreaterThan(pipelineEnd);
    });
});

describe('POST /v2/lyrics with ranking=1 and no unison', () => {
    it('gets the personal ranking from /rankings with the caller key', async () => {
        await seedRanking('rr1', 1);
        const personal = makeRanking('rr1', 2, -1);
        mockLyrics('/rankings?v=rr1', 200, personal);

        const events = await postLyrics({ videoId: 'rr1', ranking: '1', explore: 'client' }, withSession);

        expect(rankingEvents(events)).toEqual([
            { stage: 'shared', ranking: makeRanking('rr1', 1) },
            { stage: 'personal', ranking: personal },
        ]);
        expect(unisonEvents(events)).toEqual([]);
        expect(JSON.parse((await storedRanking('rr1'))!.payload!)).toEqual(withoutUserVotes(personal));
    });

    it('sends a personal error when /rankings fails or returns another video', async () => {
        mockLyrics('/rankings?v=rr2', 503);
        expect(rankingEvents(await postLyrics({ videoId: 'rr2', ranking: '1' }, withSession)))
            .toEqual([{ stage: 'personal', error: true }]);

        mockLyrics('/rankings?v=rr3', 200, makeRanking('someone-else', 1));
        expect(rankingEvents(await postLyrics({ videoId: 'rr3', ranking: '1' }, withSession)))
            .toEqual([{ stage: 'personal', error: true }]);
    });

    it('sends a ranking fetched without a key as shared, never personal', async () => {
        await seedRanking('rr4', 1);
        const live = makeRanking('rr4', 2);
        fetchMock.get(UNISON_ORIGIN)
            .intercept({ path: '/rankings?v=rr4', headers: { 'x-blyrics-api-key': 'api-key' } })
            .reply(200, (opts) => {
                expect(new Headers(opts.headers as HeadersInit).has('x-key-id')).toBe(false);
                return JSON.stringify(live);
            });

        const events = await postLyrics({ videoId: 'rr4', ranking: '1' });

        expect(rankingEvents(events)).toEqual([
            { stage: 'shared', ranking: makeRanking('rr4', 1) },
            { stage: 'shared', ranking: live },
        ]);
        expect((await storedRanking('rr4'))?.version).toBe(2);
    });

    it('skips the ranking for an invalid video id', async () => {
        expect(rankingEvents(await postLyrics({ videoId: 'not valid!', ranking: '1' }))).toEqual([]);
    });
});

describe('POST /v2/lyrics without ranking=1', () => {
    it('makes the same Unison request and sends the same events as before', async () => {
        await seedRanking('legacy1', 1);
        // A Unison that ignored the flag would still answer with the legacy shape.
        mockLyrics('/lyrics?v=legacy1', 200, { success: true, data: { ...primary, videoId: 'legacy1' } }, 0, keyHeaders);

        const events = await postLyrics({ videoId: 'legacy1', unison: '1', unisonKeyId: 'key', explore: 'client' });

        expect(rankingEvents(events)).toEqual([]);
        expect(events.filter(e => e.type === 'provider')).toEqual([
            { type: 'provider', data: { provider: 'unison', results: { stage: 'personal', found: true, data: { ...primary, videoId: 'legacy1' } } } },
        ]);
        expect(events.map(e => e.type).filter(t => t !== 'provider')).toEqual(['error']);

        // The legacy write-back keeps the stored version untouched.
        expect((await storedUnison('legacy1'))?.version).toBe(0);
    });

    it('makes no Unison call at all without unison=1', async () => {
        const events = await postLyrics({ videoId: 'legacy2', unisonKeyId: 'key' });
        expect(events.map(e => e.type)).toEqual(['error']);
    });
});

describe('POST /unison/refresh', () => {
    const item = (videoId: string, version: number, extra: Record<string, unknown> = {}) => ({
        videoId,
        version,
        unison: { found: true, data: { ...primary, videoId } },
        ranking: makeRanking(videoId, version, 1),
        ...extra,
    });

    it('rejects a missing or wrong secret', async () => {
        expect((await postJson('/unison/refresh', null, { items: [item('a', 1)] })).status).toBe(403);
        expect((await postJson('/unison/refresh', 'Bearer nope', { items: [item('a', 1)] })).status).toBe(403);
        expect((await postJson('/unison/refresh', 'refresh-secret', { items: [item('a', 1)] })).status).toBe(403);
        expect(await storedRanking('a')).toBeNull();
    });

    it('takes only its own secret, any of the comma-separated ones, and not the invalidate secret', async () => {
        expect((await postJson('/unison/refresh', 'Bearer test-secret', { items: [item('a', 1)] })).status).toBe(403);
        expect(await storedRanking('a')).toBeNull();
        expect((await postJson('/unison/refresh', 'Bearer refresh-old', { items: [item('a', 1)] })).status).toBe(200);
        expect((await postJson('/unison/refresh', 'Bearer refresh-secret', { items: [item('a', 2)] })).status).toBe(200);
        expect((await storedRanking('a'))?.version).toBe(2);
        // And the refresh secret can't invalidate.
        expect((await postJson('/unison/invalidate', 'Bearer refresh-secret', { videoIds: ['a'] })).status).toBe(403);
    });

    it('rejects every push when UNISON_REFRESH_SECRET is not set', async () => {
        const ctx = createExecutionContext();
        const response = await worker.fetch(
            new Request('http://localhost/unison/refresh', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-secret' },
                body: JSON.stringify({ items: [item('a', 1)] }),
            }),
            { ...testEnv, UNISON_REFRESH_SECRET: undefined },
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status).toBe(403);
    });

    it('rejects a body without 1 to 100 items', async () => {
        for (const body of [null, {}, { items: 'x' }, { items: [] }, { items: Array.from({ length: 101 }, (_, i) => item(`v${i}`, 1)) }]) {
            const response = await postJson('/unison/refresh', 'Bearer refresh-secret', body);
            expect(response.status).toBe(400);
            expect(await response.json()).toMatchObject({ ok: false });
        }
    });

    it('answers 413 to a body over the size limit, with or without Content-Length, and writes nothing', async () => {
        const big = JSON.stringify({ items: [item('big', 1, { pad: 'x'.repeat(MAX_REFRESH_BODY_BYTES) })] });
        const send = async (body: BodyInit) => {
            const ctx = createExecutionContext();
            const response = await worker.fetch(
                new Request('http://localhost/unison/refresh', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer refresh-secret' },
                    body,
                }),
                testEnv,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            return response;
        };

        const declared = await send(big);
        expect(declared.status).toBe(413);
        expect(await declared.json()).toMatchObject({ ok: false });

        const bytes = new TextEncoder().encode(big);
        const streamed = await send(new ReadableStream({
            start(controller) {
                for (let i = 0; i < bytes.length; i += 64 * 1024) controller.enqueue(bytes.slice(i, i + 64 * 1024));
                controller.close();
            },
        }));
        expect(streamed.status).toBe(413);
        expect(await storedRanking('big')).toBeNull();

        // A body within the limit is parsed as usual.
        const fits = JSON.stringify({ items: [item('fits', 1)] });
        expect((await send(fits)).status).toBe(200);
    });

    it('writes both caches without personal fields', async () => {
        const response = await postJson('/unison/refresh', 'Bearer refresh-secret', {
            items: [
                item('p1', 3),
                { videoId: 'p2', version: 1, unison: { found: false }, ranking: makeRanking('p2', 1) },
            ],
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true, written: 2 });

        const { userVote: _u, variant: _v, ...sharedLyric } = { ...primary, videoId: 'p1' };
        expect(await new Unison(testEnv).getShared('p1')).toEqual({ found: true, data: sharedLyric });
        expect((await storedUnison('p1'))?.version).toBe(3);
        expect(await new Ranking(testEnv).getShared('p1')).toEqual({ version: 3, ranking: withoutUserVotes(makeRanking('p1', 3, 1)) });

        expect(await new Unison(testEnv).getShared('p2')).toEqual({ found: false });
        expect((await storedRanking('p2'))?.version).toBe(1);
    });

    it('tombstones the videos of invalid items in the same batch, and does not count them', async () => {
        const refresh = (body: unknown) => postJson('/unison/refresh', 'Bearer refresh-secret', body).then(r => r.json());
        const ids = ['bad1', 'bad2', 'bad3', 'bad4'];
        expect(await refresh({ items: ids.map(id => item(id, 1)) })).toEqual({ ok: true, written: 4 });

        expect(await refresh({
            items: [
                item('bad1', 2, { version: -1 }),
                item('bad2', 2, { unison: { found: true } }),
                item('bad3', 2, { ranking: makeRanking('other', 2) }),
                item('bad4', 2, { ranking: makeRanking('bad4', 3) }), // ranking.version must equal version
                item('not valid!', 2),
                'not an item',
                item('ok1', 2),
            ],
        })).toEqual({ ok: true, written: 1 });

        for (const videoId of ids) {
            expect(await new Unison(testEnv).getShared(videoId)).toBeNull();
            expect(await new Ranking(testEnv).getShared(videoId)).toBeNull();
            // The tombstone keeps the version, so a stale push still can't land, but a newer one can.
            expect(await storedRanking(videoId)).toEqual({ version: 1, payload: null });
        }
        expect((await new Ranking(testEnv).getShared('ok1'))?.version).toBe(2);
        expect(await refresh({ items: [item('bad1', 2)] })).toEqual({ ok: true, written: 1 });
    });

    it('writes only versions newer than the stored one, or equal over a live copy', async () => {
        const refresh = (body: unknown) => postJson('/unison/refresh', 'Bearer refresh-secret', body).then(r => r.json());

        expect(await refresh({ items: [item('g1', 5)] })).toEqual({ ok: true, written: 1 });
        expect(await refresh({ items: [item('g1', 4, { unison: { found: false } })] })).toEqual({ ok: true, written: 0 });
        expect((await new Unison(testEnv).getShared('g1'))?.found).toBe(true);
        expect((await storedRanking('g1'))?.version).toBe(5);

        expect(await refresh({ items: [item('g1', 6, { unison: { found: false } }), item('g1', 2)] })).toEqual({ ok: true, written: 1 });
        expect(await new Unison(testEnv).getShared('g1')).toEqual({ found: false });
        expect((await storedRanking('g1'))?.version).toBe(6);
    });

    it('wins over a live write-back that stored the same version first', async () => {
        // Unison caches version 4 before pushing it; a live request in between writes its view of version 4.
        const stale = { ...makeRanking('eq1', 4), entries: [] };
        await new Ranking(testEnv).saveShared('eq1', stale, Date.now() - 10);
        await new Unison(testEnv).saveShared('eq1', { found: false }, Date.now() - 10, 4);
        expect((await storedRanking('eq1'))?.version).toBe(4);

        const response = await postJson('/unison/refresh', 'Bearer refresh-secret', { items: [item('eq1', 4)] });
        expect(await response.json()).toEqual({ ok: true, written: 1 });
        expect(await new Ranking(testEnv).getShared('eq1')).toEqual({ version: 4, ranking: withoutUserVotes(makeRanking('eq1', 4, 1)) });
        expect((await new Unison(testEnv).getShared('eq1'))?.found).toBe(true);
    });

    it('does not replace a tombstone at the same version', async () => {
        const refresh = (body: unknown) => postJson('/unison/refresh', 'Bearer refresh-secret', body).then(r => r.json());
        await refresh({ items: [item('eq2', 3)] });
        await postJson('/unison/invalidate', 'Bearer test-secret', { videoIds: ['eq2'] });

        expect(await refresh({ items: [item('eq2', 3)] })).toEqual({ ok: true, written: 0 });
        expect(await new Ranking(testEnv).getShared('eq2')).toBeNull();
        expect(await new Unison(testEnv).getShared('eq2')).toBeNull();
    });

    it('keeps a versioned invalidation from being undone by a push built before the removal', async () => {
        const refresh = (body: unknown) => postJson('/unison/refresh', 'Bearer refresh-secret', body).then(r => r.json());
        const invalidate = (body: unknown) => postJson('/unison/invalidate', 'Bearer test-secret', body);
        await refresh({ items: [item('vt1', 3)] });

        // Unison removes the lyric and bumps the version to 5. A push it built at 4, before the removal, lands late.
        expect((await invalidate({ videoIds: ['vt1'], versions: { vt1: 5 } })).status).toBe(200);
        expect(await storedRanking('vt1')).toEqual({ version: 5, payload: null });
        expect((await storedUnison('vt1'))?.version).toBe(5);

        expect(await refresh({ items: [item('vt1', 4)] })).toEqual({ ok: true, written: 0 });
        expect(await refresh({ items: [item('vt1', 5)] })).toEqual({ ok: true, written: 0 });
        expect(await new Ranking(testEnv).getShared('vt1')).toBeNull();
        expect(await new Unison(testEnv).getShared('vt1')).toBeNull();

        // The push that follows the removal is newer, and lands.
        expect(await refresh({ items: [item('vt1', 6, { unison: { found: false } })] })).toEqual({ ok: true, written: 1 });
        expect(await new Unison(testEnv).getShared('vt1')).toEqual({ found: false });
        expect((await new Ranking(testEnv).getShared('vt1'))?.version).toBe(6);
    });

    it('keeps the higher version when the invalidation carries an older one, and tombstones unknown videos at it', async () => {
        const invalidate = (body: unknown) => postJson('/unison/invalidate', 'Bearer test-secret', body);
        await postJson('/unison/refresh', 'Bearer refresh-secret', { items: [item('vt2', 8)] });

        expect((await invalidate({ videoIds: ['vt2', 'vt3', 'vt4'], versions: { vt2: 2, vt3: 7 } })).status).toBe(200);
        expect(await storedRanking('vt2')).toEqual({ version: 8, payload: null });
        expect((await storedUnison('vt2'))?.version).toBe(8);
        expect(await storedRanking('vt3')).toEqual({ version: 7, payload: null });
        expect((await storedUnison('vt3'))?.version).toBe(7);
        expect(await storedRanking('vt4')).toEqual({ version: 0, payload: null });
    });

    it('rejects a malformed versions map without tombstoning anything', async () => {
        await postJson('/unison/refresh', 'Bearer refresh-secret', { items: [item('vt5', 1)] });
        for (const versions of [null, [], 'x', { vt5: -1 }, { vt5: 1.5 }, { vt5: '2' }, { vt5: Number.MAX_SAFE_INTEGER + 1 }, { other: 2 }, { vt5: 2, other: 2 }]) {
            const response = await postJson('/unison/invalidate', 'Bearer test-secret', { videoIds: ['vt5'], versions });
            expect(response.status).toBe(400);
        }
        expect((await new Ranking(testEnv).getShared('vt5'))?.version).toBe(1);
        expect((await new Unison(testEnv).getShared('vt5'))?.found).toBe(true);
    });

    it('replaces an invalidation tombstone with a newer push', async () => {
        const refresh = (body: unknown) => postJson('/unison/refresh', 'Bearer refresh-secret', body);
        await refresh({ items: [item('t1', 1)] });

        expect((await postJson('/unison/invalidate', 'Bearer test-secret', { videoIds: ['t1'] })).status).toBe(200);
        expect(await new Unison(testEnv).getShared('t1')).toBeNull();
        expect(await new Ranking(testEnv).getShared('t1')).toBeNull();

        await refresh({ items: [item('t1', 2)] });
        expect((await new Ranking(testEnv).getShared('t1'))?.version).toBe(2);
        expect((await new Unison(testEnv).getShared('t1'))?.found).toBe(true);
    });
});

describe('Ranking shared cache', () => {
    const entry = (n: number, voteCount: number, extra: Partial<RankingEntry> = {}): RankingEntry => ({
        ...makeRanking('x', 0).entries[0],
        fingerprint: `blf1:${n.toString(16).padStart(64, '0')}`,
        voteCount,
        ...extra,
    });

    it('keeps personal-only entries out of the shared copy, as Unison builds r:', async () => {
        // Unison's personal payload: the shared entries in order, then entries only this caller voted on.
        const personal: RankingPayload = {
            ...makeRanking('f1', 2),
            entries: [
                entry(1, 0, { hidden: true, userVote: null }),
                entry(2, 5, { userVote: 1 }),
                entry(3, 2, { userVote: null }),
                entry(4, 0, { userVote: -1 }), // a held vote: no counted votes yet
                entry(5, 0, { userVote: 1 }),
            ],
        };
        mockLyrics('/rankings?v=f1', 200, personal);

        const events = await postLyrics({ videoId: 'f1', ranking: '1' }, withSession);

        expect(rankingEvents(events)).toEqual([{ stage: 'personal', ranking: personal }]);
        const stored = JSON.parse((await storedRanking('f1'))!.payload!) as RankingPayload;
        expect(stored.entries).toEqual([entry(1, 0, { hidden: true }), entry(2, 5), entry(3, 2)]);
    });

    it('copies only known fields to the shared D1 copy, so an unknown per-user field never reaches it', async () => {
        const unison = {
            id: 7, syncType: 'line', rank: 1, voteScore: 0, effectiveScore: 0, voteCount: 1, effectiveVotes: 1,
            upvotes: 1, downvotes: 0, confidence: 'low', proven: false, sealed: false,
        } as const;
        const personal = {
            ...makeRanking('u1', 2, 1),
            unison: { ...unison, userVote: 1, viewerKeyId: 'key' },
            viewerKeyId: 'key', // top-level fields Unison might add for the caller
            userVotes: { [`blf1:${'a'.repeat(64)}`]: 1 },
        };
        personal.entries = personal.entries.map(e => ({ ...e, mySubmission: true, userReport: 'bad_sync' }));
        mockLyrics('/rankings?v=u1', 200, personal);

        const events = await postLyrics({ videoId: 'u1', ranking: '1' }, withSession);

        expect(rankingEvents(events)).toEqual([{ stage: 'personal', ranking: personal }]);
        const stored = JSON.parse((await storedRanking('u1'))!.payload!);
        expect(stored).toEqual({ ...withoutUserVotes(makeRanking('u1', 2)), unison });
        expect(JSON.stringify(stored)).not.toMatch(/viewerKeyId|userVote|mySubmission|userReport/);
    });

    it('orders hidden entries first, then by vote count, and caps at Unison\'s maxEntries', () => {
        const entries = [
            ...Array.from({ length: SHARED_RANKING_MAX_ENTRIES }, (_, i) => entry(100 + i, 1, { userVote: null })),
            entry(1, 9, { userVote: 1 }), // past the shared cap in the personal payload, but listed by vote count
            entry(2, 1, { hidden: true, userVote: null }),
        ];
        const shared = sharedRanking({ ...makeRanking('cap', 1), entries });

        expect(shared.entries).toHaveLength(SHARED_RANKING_MAX_ENTRIES);
        expect(shared.entries.slice(0, 3).map(e => e.fingerprint)).toEqual([entry(2, 1).fingerprint, entry(1, 9).fingerprint, entry(100, 1).fingerprint]);
        expect(shared.entries.every(e => !('userVote' in e))).toBe(true);
        expect(sharedRanking({ ...makeRanking('off', 1), voting: false }).entries).toEqual([]);
    });

    it('ignores a live write-back that started before an invalidation', async () => {
        const ranking = new Ranking(testEnv);
        const startedAt = Date.now() - 1000;
        await ranking.invalidateStatement(['w1'], Date.now()).run();
        await ranking.saveShared('w1', makeRanking('w1', 1), startedAt);
        expect(await ranking.getShared('w1')).toBeNull();

        await ranking.saveShared('w1', makeRanking('w1', 1), Date.now() + 1);
        expect((await ranking.getShared('w1'))?.version).toBe(1);
    });

    it('logs a failed purge in the hourly cron instead of rejecting', async () => {
        await env.DB.prepare('DROP TABLE ranking_cache').run();
        const ctx = createExecutionContext();
        await worker.scheduled!(createScheduledController({ cron: '0 * * * *' }), testEnv, ctx);
        await expect(waitOnExecutionContext(ctx)).resolves.toBeUndefined();
    });

    it('purges expired rows', async () => {
        const ranking = new Ranking(testEnv);
        await ranking.refreshStatement('old', 1, makeRanking('old', 1), Date.now() - 25 * 60 * 60 * 1000).run();
        await ranking.refreshStatement('new', 1, makeRanking('new', 1), Date.now()).run();
        expect(await ranking.purgeExpired()).toBe(1);
        expect(await storedRanking('old')).toBeNull();
        expect(await storedRanking('new')).not.toBeNull();
    });
});
