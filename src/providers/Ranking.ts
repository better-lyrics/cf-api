import { Env, RankingEventData, RankingPayload } from "../types";
import { observe } from "../observability";
import { SHARED_CACHE_TTL_MS, UNISON_TIMEOUT_MS, UnisonLiveRequest, unisonBaseUrl, unisonHeaders } from "./Unison";

export type RankingLiveResult = { ranking: RankingPayload } | { error: Error };

/** A live ranking lookup: either Unison's `/rankings` or the ranking riding on the `/lyrics` call. */
export interface RankingLiveRequest {
    startedAt: number;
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

/** The shared copy of a ranking: the same payload with every entry's `userVote` removed. */
export function sharedRanking(ranking: RankingPayload): RankingPayload {
    return {
        ...ranking,
        entries: ranking.entries.map(entry => {
            const { userVote: _userVote, ...rest } = entry;
            return rest;
        }),
    };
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

    /** A refresh push from Unison: written only when `version` is newer than the stored one. */
    refreshStatement(videoId: string, version: number, ranking: RankingPayload, now: number): D1PreparedStatement {
        return this.env.DB.prepare(`
            INSERT INTO ranking_cache (video_id, version, payload, fetched_at, invalidated_at)
            VALUES (?1, ?2, ?3, ?4, 0)
            ON CONFLICT(video_id) DO UPDATE SET
                version = excluded.version,
                payload = excluded.payload,
                fetched_at = excluded.fetched_at
            WHERE excluded.version > ranking_cache.version
        `).bind(videoId, version, JSON.stringify(sharedRanking(ranking)), now);
    }

    /**
     * Tombstones the given videos in one statement (an invalidation can carry hundreds of ids). The stored
     * version is kept, so an older push still can't land.
     */
    invalidateStatement(videoIds: string[], now: number): D1PreparedStatement {
        return this.env.DB.prepare(`
            INSERT INTO ranking_cache (video_id, version, payload, fetched_at, invalidated_at)
            SELECT value, 0, NULL, 0, ?2 FROM json_each(?1) WHERE true
            ON CONFLICT(video_id) DO UPDATE SET payload = NULL, invalidated_at = ?2
        `).bind(JSON.stringify(videoIds), now);
    }

    async purgeExpired(): Promise<number> {
        const cutoff = Date.now() - SHARED_CACHE_TTL_MS;
        const result = await this.env.DB.prepare(
            "DELETE FROM ranking_cache WHERE fetched_at < ?1 AND invalidated_at < ?1"
        ).bind(cutoff).run();
        return result.meta.changes ?? 0;
    }

    /** `GET /rankings?v=`, used when the request doesn't also stream Unison lyrics. Never rejects. */
    startLive(videoId: string, keyId: string | null): RankingLiveRequest {
        const startedAt = Date.now();
        const result = (async (): Promise<RankingLiveResult> => {
            const url = new URL(`${unisonBaseUrl(this.env)}/rankings`);
            url.searchParams.set("v", videoId);
            const response = await fetch(url.toString(), {
                headers: unisonHeaders(this.env, keyId),
                signal: AbortSignal.timeout(UNISON_TIMEOUT_MS),
            });
            observe({ rankingFetch: { responseStatus: response.status } });
            if (!response.ok) throw new Error(`Unison rankings request failed with ${response.status}`);

            const ranking = await response.json();
            if (!isRankingPayload(ranking, videoId)) throw new Error("Unison returned an invalid ranking");
            return { ranking };
        })().catch(error => ({ error: error instanceof Error ? error : new Error(String(error)) }));
        return { startedAt, result };
    }

    /** Reuses the ranking from the live `/lyrics?ranking=1` call instead of making a second request. */
    static fromUnisonLive(videoId: string, live: UnisonLiveRequest): RankingLiveRequest {
        return {
            startedAt: live.startedAt,
            result: live.result.then((result): RankingLiveResult => {
                if ("error" in result) return result;
                if (!isRankingPayload(result.ranking, videoId)) return { error: new Error("Unison returned no ranking") };
                return { ranking: result.ranking };
            }),
        };
    }

    /**
     * Emits `shared` from D1 when it holds a current copy, then `personal` from the live lookup (or an
     * error), and writes the live ranking back when it is newer than the shared copy.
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

        const personal = await live.result;
        if ("error" in personal) {
            observe({ rankingError: personal.error.message });
            await emit({ stage: "personal", error: true });
            return;
        }

        await emit({ stage: "personal", ranking: personal.ranking });

        if (!shared || personal.ranking.version > shared.version) {
            waitUntil(this.saveShared(videoId, personal.ranking, live.startedAt).catch((e: any) => {
                observe({ rankingSharedWriteError: e?.message ?? String(e) });
            }));
        }
    }
}
