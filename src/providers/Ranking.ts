import { Env, RankingEntry, RankingEventData, RankingPayload, RankingUnison } from "../types";
import { observe } from "../observability";
import { SHARED_CACHE_TTL_MS, UNISON_TIMEOUT_MS, UnisonCaller, UnisonLiveRequest, unisonBaseUrl, unisonHeaders } from "./Unison";

export type RankingLiveResult = { ranking: RankingPayload } | { error: Error };

/** A live ranking lookup: either Unison's `/rankings` or the ranking riding on the `/lyrics` call. */
export interface RankingLiveRequest {
    startedAt: number;
    /** Whether the lookup carried the caller's Unison session, so the ranking has their votes. */
    personal: boolean;
    result: Promise<RankingLiveResult>;
}

interface SharedRanking {
    version: number;
    ranking: RankingPayload;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRankingVersion(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A light structural check: enough to trust the fields the Worker reads and to reject a foreign video. */
export function isRankingPayload(value: unknown, videoId: string): value is RankingPayload {
    return isPlainObject(value)
        && value.schema === 1
        && value.videoId === videoId
        && isRankingVersion(value.version)
        && Array.isArray(value.entries)
        && value.entries.every(isPlainObject)
        && isPlainObject(value.priors)
        && (value.unison === null || isPlainObject(value.unison));
}

/**
 * The fields a shared copy keeps, as allowlists, so a per-user field Unison adds later never reaches D1
 * and other listeners. Typed as records over the types' keys, so a field added to a type without being
 * listed here (or a listed field that doesn't exist) fails to compile.
 */
const SHARED_RANKING_FIELDS: Record<Exclude<keyof RankingPayload, "entries" | "unison">, true> = {
    schema: true, videoId: true, version: true, priorsVersion: true, priors: true, w: true, voting: true,
};
const SHARED_ENTRY_FIELDS: Record<Exclude<keyof RankingEntry, "userVote">, true> = {
    fingerprint: true, providers: true, syncType: true, lineCount: true, rank: true, voteScore: true,
    effectiveScore: true, voteCount: true, effectiveVotes: true, upvotes: true, downvotes: true,
    confidence: true, proven: true, hidden: true,
};
const SHARED_UNISON_FIELDS: Record<keyof RankingUnison, true> = {
    id: true, syncType: true, rank: true, voteScore: true, effectiveScore: true, voteCount: true,
    effectiveVotes: true, upvotes: true, downvotes: true, confidence: true, proven: true, sealed: true,
};

/** Copies only the allowlisted fields that are present. */
function pick<T extends object>(value: T, fields: Partial<Record<keyof T, true>>): Partial<T> {
    const picked: Partial<T> = {};
    for (const key of Object.keys(fields) as (keyof T)[]) {
        if (value[key] !== undefined) picked[key] = value[key];
    }
    return picked;
}

/** Unison's `providerRanking.maxEntries` default: the most entries a shared ranking lists. */
export const SHARED_RANKING_MAX_ENTRIES = 50;

/**
 * The shared copy of a ranking, as Unison's `buildSharedRanking` would cache it in `r:<videoId>`. A personal
 * payload appends entries only the caller has voted on (held votes with no counted votes, or entries past
 * the cap), so they are filtered out with the same rules: with voting on, only entries a vote counts on or
 * that are hidden, hidden first, then by vote count, capped. Only the allowlisted fields are copied, so
 * `userVote` (and any other per-user field) is left out.
 * The sort is stable, so Unison's own order (its last tiebreak is the entry id) is kept among equals.
 */
export function sharedRanking(ranking: RankingPayload): RankingPayload {
    const entries = ranking.voting
        ? ranking.entries
            .filter(entry => entry.voteCount > 0 || entry.hidden === true)
            .map((entry, index) => ({ entry, index }))
            .sort((a, b) => Number(b.entry.hidden === true) - Number(a.entry.hidden === true)
                || b.entry.voteCount - a.entry.voteCount
                || a.index - b.index)
            .slice(0, SHARED_RANKING_MAX_ENTRIES)
            .map(({ entry }) => pick(entry, SHARED_ENTRY_FIELDS) as RankingEntry)
        : [];
    return {
        ...pick(ranking, SHARED_RANKING_FIELDS),
        entries,
        unison: ranking.unison ? pick(ranking.unison, SHARED_UNISON_FIELDS) as RankingUnison : null,
    } as RankingPayload;
}

export class Ranking {
    private env: Env;

    constructor(env: Env) {
        this.env = env;
    }

    async getShared(videoId: string): Promise<SharedRanking | null> {
        try {
            const row = await this.env.DB.prepare(`
                SELECT version, payload FROM ranking_cache
                WHERE video_id = ?1 AND payload IS NOT NULL AND fetched_at > ?2
            `).bind(videoId, Date.now() - SHARED_CACHE_TTL_MS).first<{ version: number; payload: string }>();

            return row ? { version: row.version, ranking: JSON.parse(row.payload) } : null;
        } catch (e: any) {
            observe({ rankingSharedReadError: e?.message ?? String(e) });
            return null;
        }
    }

    /**
     * Writes back a live ranking. It replaces a stored one only when its version is newer, or equal while
     * the stored row is a tombstone or past its TTL. Never over an invalidation that landed after the fetch began.
     */
    async saveShared(videoId: string, ranking: RankingPayload, fetchStartedAt: number): Promise<void> {
        await this.env.DB.prepare(`
            INSERT INTO ranking_cache (video_id, version, payload, fetched_at, invalidated_at)
            VALUES (?1, ?2, ?3, ?4, 0)
            ON CONFLICT(video_id) DO UPDATE SET
                version = excluded.version,
                payload = excluded.payload,
                fetched_at = excluded.fetched_at
            WHERE ranking_cache.invalidated_at <= excluded.fetched_at
              AND (excluded.version > ranking_cache.version
                OR (excluded.version = ranking_cache.version
                    AND (ranking_cache.payload IS NULL OR ranking_cache.fetched_at <= ?5)))
        `).bind(
            videoId,
            ranking.version,
            JSON.stringify(sharedRanking(ranking)),
            fetchStartedAt,
            Date.now() - SHARED_CACHE_TTL_MS,
        ).run();
    }

    /**
     * A refresh push from Unison: written when `version` is newer than the stored one, or equal to it while
     * the row holds a payload. Unison caches a version before pushing it, so a live write-back can store
     * that same version first; the push is the authoritative copy and must still land. Equal versions never
     * replace a tombstone.
     */
    refreshStatement(videoId: string, version: number, ranking: RankingPayload, now: number): D1PreparedStatement {
        return this.env.DB.prepare(`
            INSERT INTO ranking_cache (video_id, version, payload, fetched_at, invalidated_at)
            VALUES (?1, ?2, ?3, ?4, 0)
            ON CONFLICT(video_id) DO UPDATE SET
                version = excluded.version,
                payload = excluded.payload,
                fetched_at = excluded.fetched_at
            WHERE excluded.version > ranking_cache.version
               OR (excluded.version = ranking_cache.version AND ranking_cache.payload IS NOT NULL)
        `).bind(videoId, version, JSON.stringify(sharedRanking(ranking)), now);
    }

    /**
     * Tombstones the given videos in one statement (an invalidation can carry hundreds of ids). The stored
     * version is kept, or raised to the video's entry in `versions` when that is higher, so a push built
     * before the removal can't land after it.
     */
    invalidateStatement(videoIds: string[], now: number, versions?: ReadonlyMap<string, number>): D1PreparedStatement {
        const rows = videoIds.map(videoId => [videoId, versions?.get(videoId) ?? null]);
        return this.env.DB.prepare(`
            INSERT INTO ranking_cache (video_id, version, payload, fetched_at, invalidated_at)
            SELECT json_extract(value, '$[0]'), COALESCE(json_extract(value, '$[1]'), 0), NULL, 0, ?2
            FROM json_each(?1) WHERE true
            ON CONFLICT(video_id) DO UPDATE SET
                payload = NULL,
                invalidated_at = ?2,
                version = MAX(ranking_cache.version, excluded.version)
        `).bind(JSON.stringify(rows), now);
    }

    async purgeExpired(): Promise<number> {
        const cutoff = Date.now() - SHARED_CACHE_TTL_MS;
        const result = await this.env.DB.prepare(
            "DELETE FROM ranking_cache WHERE fetched_at < ?1 AND invalidated_at < ?1"
        ).bind(cutoff).run();
        return result.meta.changes ?? 0;
    }

    /** `GET /rankings?v=`, used when the request doesn't also stream Unison lyrics. Never rejects. */
    startLive(videoId: string, caller: UnisonCaller): RankingLiveRequest {
        const startedAt = Date.now();
        const result = (async (): Promise<RankingLiveResult> => {
            const url = new URL(`${unisonBaseUrl(this.env)}/rankings`);
            url.searchParams.set("v", videoId);
            const response = await fetch(url.toString(), {
                headers: unisonHeaders(this.env, caller),
                redirect: "manual",
                signal: AbortSignal.timeout(UNISON_TIMEOUT_MS),
            });
            observe({ rankingFetch: { responseStatus: response.status } });
            if (!response.ok) throw new Error(`Unison rankings request failed with ${response.status}`);

            const ranking = await response.json();
            if (!isRankingPayload(ranking, videoId)) throw new Error("Unison returned an invalid ranking");
            return { ranking };
        })().catch(error => ({ error: error instanceof Error ? error : new Error(String(error)) }));
        return { startedAt, personal: caller.session !== null, result };
    }

    /**
     * Reuses the ranking from the live `/lyrics?ranking=1` call instead of making a second request.
     * `caller` is who that call was made for.
     */
    static fromUnisonLive(videoId: string, live: UnisonLiveRequest, caller: UnisonCaller): RankingLiveRequest {
        return {
            startedAt: live.startedAt,
            personal: caller.session !== null,
            result: live.result.then((result): RankingLiveResult => {
                if ("error" in result) return result;
                if (!isRankingPayload(result.ranking, videoId)) return { error: new Error("Unison returned no ranking") };
                return { ranking: result.ranking };
            }),
        };
    }

    /**
     * Emits `shared` from D1 when it holds a current copy, then `personal` from the live lookup (or an
     * error), and writes the live ranking back when it is newer than the shared copy. Unison returns the
     * caller's votes only for a session, so a lookup made without one (a bare key id or nothing) is sent as
     * `shared` too: the extension lets a `personal` ranking override the listener's own votes. A failed lookup is still a `personal` error,
     * which tells the extension to ask Unison itself.
     */
    async stream(
        videoId: string,
        live: RankingLiveRequest,
        emit: (data: RankingEventData) => Promise<void>,
        waitUntil: (promise: Promise<unknown>) => void,
    ): Promise<void> {
        const shared = await this.getShared(videoId);
        observe({ rankingSharedHit: shared !== null });
        if (shared) {
            await emit({ stage: "shared", ranking: shared.ranking });
        }

        const fresh = await live.result;
        if ("error" in fresh) {
            observe({ rankingError: fresh.error.message });
            await emit({ stage: "personal", error: true });
            return;
        }

        await emit(live.personal
            ? { stage: "personal", ranking: fresh.ranking }
            : { stage: "shared", ranking: fresh.ranking });

        if (!shared || fresh.ranking.version > shared.version) {
            waitUntil(this.saveShared(videoId, fresh.ranking, live.startedAt).catch((e: any) => {
                observe({ rankingSharedWriteError: e?.message ?? String(e) });
            }));
        }
    }
}
