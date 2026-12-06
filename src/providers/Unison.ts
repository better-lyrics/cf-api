import { Env } from "../types";
import { observe } from "../observability";

const DEFAULT_UNISON_API_URL = "https://unison.betterlyrics.org";
export const UNISON_TIMEOUT_MS = 4000;
// Invalidation and refresh pushes from Unison keep entries fresh; the TTL only bounds how long a missed one can linger.
export const SHARED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// Unison's tokens are 43 base64url characters (32 random bytes); the bounds leave room for a longer one.
const SESSION_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
/** Request header carrying the caller's Unison session token, forwarded to Unison as a bearer. */
export const UNISON_SESSION_HEADER = 'x-unison-session';
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The `data` object Unison returns from `GET /lyrics?v=`. Only the fields we inspect are typed. */
export interface UnisonLyrics {
    id: number;
    lyrics?: string;
    userVote?: 1 | -1 | null;
    variant?: "primary" | "own" | "explore";
    [key: string]: unknown;
}

export type UnisonLookup =
    | { found: true; data: UnisonLyrics }
    | { found: false };

export type UnisonEventResults =
    | { stage: "shared"; found: true; data: UnisonLyrics }
    | { stage: "personal"; found: true; unchanged?: true; data: UnisonLyrics; challenger?: UnisonLyrics }
    | { stage: "personal"; found: false; challenger?: UnisonLyrics }
    | { stage: "personal"; error: true };

export interface UnisonLiveOptions {
    /** Adds `ranking=1`, so the response also carries the ranking (and maybe a `challenger`). */
    ranking?: boolean;
    /** Adds `explore=client`. Only sent together with `ranking`. */
    exploreClient?: boolean;
}

export type UnisonLiveResult =
    | {
        lookup: UnisonLookup;
        /** The raw `ranking` field, only when the request asked for it. Validate before use. */
        ranking?: unknown;
        challenger?: UnisonLyrics;
    }
    | { error: Error };

/** A live `GET /lyrics` call, started once and shared by the Unison and ranking streams. */
export interface UnisonLiveRequest {
    startedAt: number;
    result: Promise<UnisonLiveResult>;
}

interface SharedEntry {
    lookup: UnisonLookup;
    version: number;
}

/**
 * Who a live Unison lookup is made for. A session (from Unison's `POST /auth/session`) proves the key, so
 * Unison answers with the caller's votes. A bare key id is public: Unison still uses it for the caller's own
 * lyric and the exploration bucket, but never returns its votes for it.
 */
export interface UnisonCaller {
    session: string | null;
    keyId: string | null;
}

export function normalizeUnisonKeyId(value: unknown): string | null {
    return typeof value === "string" && KEY_ID_PATTERN.test(value) ? value : null;
}

export function normalizeUnisonSession(value: unknown): string | null {
    return typeof value === "string" && SESSION_PATTERN.test(value) ? value : null;
}

export function isValidVideoId(value: unknown): value is string {
    return typeof value === "string" && VIDEO_ID_PATTERN.test(value);
}

export function unisonBaseUrl(env: Env): string {
    return (env.UNISON_API_URL || DEFAULT_UNISON_API_URL).replace(/\/$/, "");
}

/** The session goes as a bearer and stands in for the key id, which Unison reads from it. */
export function unisonHeaders(env: Env, caller: UnisonCaller): Record<string, string> {
    const headers: Record<string, string> = {};
    if (caller.session) headers.authorization = `Bearer ${caller.session}`;
    else if (caller.keyId) headers["x-key-id"] = caller.keyId;
    if (env.UNISON_API_KEY) headers["x-blyrics-api-key"] = env.UNISON_API_KEY;
    return headers;
}

export function isUnisonLyrics(value: unknown): value is UnisonLyrics {
    return typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "number";
}

/** Drops the response-level fields a ranking-aware Unison might nest, so they never reach events or the cache. */
function lyricOnly(data: UnisonLyrics): UnisonLyrics {
    const { ranking: _ranking, challenger: _challenger, ...rest } = data;
    return rest as UnisonLyrics;
}

export function sharedPayload(data: UnisonLyrics): UnisonLyrics {
    const { userVote: _userVote, variant: _variant, ...rest } = data;
    return rest as UnisonLyrics;
}

/** Normalizes a pushed or fetched lookup for the shared cache: no personal or ranking fields. */
export function sharedLookup(lookup: UnisonLookup): UnisonLookup {
    return lookup.found ? { found: true, data: sharedPayload(lyricOnly(lookup.data)) } : lookup;
}

function rankingVersion(ranking: unknown): number | null {
    const version = (ranking as { version?: unknown } | null | undefined)?.version;
    return typeof version === "number" && Number.isSafeInteger(version) && version >= 0 ? version : null;
}

function sameLookup(cached: UnisonLookup | null, fresh: UnisonLookup): boolean {
    if (!cached || cached.found !== fresh.found) return false;
    if (!cached.found || !fresh.found) return true;
    return JSON.stringify(cached.data) === JSON.stringify(sharedPayload(fresh.data));
}

export class Unison {
    private env: Env;

    constructor(env: Env) {
        this.env = env;
    }

    async getShared(videoId: string): Promise<UnisonLookup | null> {
        return (await this.getSharedEntry(videoId))?.lookup ?? null;
    }

    private async getSharedEntry(videoId: string): Promise<SharedEntry | null> {
        try {
            const row = await this.env.DB.prepare(`
                SELECT found, payload, version FROM unison_cache
                WHERE video_id = ?1 AND found IS NOT NULL AND fetched_at > ?2
            `).bind(videoId, Date.now() - SHARED_CACHE_TTL_MS).first<{ found: number; payload: string | null; version: number }>();

            if (!row) return null;
            if (!row.found) return { lookup: { found: false }, version: row.version };
            return row.payload ? { lookup: { found: true, data: JSON.parse(row.payload) }, version: row.version } : null;
        } catch (e: any) {
            observe({ unisonSharedReadError: e?.message ?? String(e) });
            return null;
        }
    }

    /**
     * Writes a shared lookup unless an invalidation or a newer fetch landed after this fetch started.
     * With a `version` (from a ranking-aware lookup), it also never replaces a newer pushed version;
     * without one, the stored version is kept.
     */
    async saveShared(videoId: string, lookup: UnisonLookup, fetchStartedAt: number, version: number | null = null): Promise<void> {
        const payload = lookup.found ? JSON.stringify(sharedPayload(lookup.data)) : null;
        await this.env.DB.prepare(`
            INSERT INTO unison_cache (video_id, found, payload, fetched_at, invalidated_at, version)
            VALUES (?1, ?2, ?3, ?4, 0, COALESCE(?5, 0))
            ON CONFLICT(video_id) DO UPDATE SET
                found = excluded.found,
                payload = excluded.payload,
                fetched_at = excluded.fetched_at,
                version = CASE WHEN ?5 IS NULL THEN unison_cache.version ELSE excluded.version END
            WHERE unison_cache.invalidated_at <= excluded.fetched_at
              AND unison_cache.fetched_at <= excluded.fetched_at
              AND (?5 IS NULL OR excluded.version >= unison_cache.version)
        `).bind(videoId, lookup.found ? 1 : 0, payload, fetchStartedAt, version).run();
    }

    /**
     * A refresh push from Unison: written when `version` is newer than the stored one, or equal to it while
     * the row isn't a tombstone (a live write-back can store a version before its push arrives).
     */
    refreshStatement(videoId: string, lookup: UnisonLookup, version: number, now: number): D1PreparedStatement {
        const shared = sharedLookup(lookup);
        return this.env.DB.prepare(`
            INSERT INTO unison_cache (video_id, found, payload, fetched_at, invalidated_at, version)
            VALUES (?1, ?2, ?3, ?4, 0, ?5)
            ON CONFLICT(video_id) DO UPDATE SET
                found = excluded.found,
                payload = excluded.payload,
                fetched_at = excluded.fetched_at,
                version = excluded.version
            WHERE excluded.version > unison_cache.version
               OR (excluded.version = unison_cache.version AND unison_cache.found IS NOT NULL)
        `).bind(videoId, shared.found ? 1 : 0, shared.found ? JSON.stringify(shared.data) : null, now, version);
    }

    /**
     * Tombstones the given videos. With a version for a video (Unison's counter after the removal), the
     * tombstone keeps the higher of it and the stored version, so a push built before the removal that
     * lands after it can't bring the removed lyric back. Without one, the stored version is kept.
     */
    invalidateStatements(videoIds: string[], now: number, versions?: ReadonlyMap<string, number>): D1PreparedStatement[] {
        const statement = this.env.DB.prepare(`
            INSERT INTO unison_cache (video_id, found, payload, fetched_at, invalidated_at, version)
            VALUES (?1, NULL, NULL, 0, ?2, COALESCE(?3, 0))
            ON CONFLICT(video_id) DO UPDATE SET
                found = NULL,
                payload = NULL,
                invalidated_at = ?2,
                version = MAX(unison_cache.version, excluded.version)
        `);
        return videoIds.map(videoId => statement.bind(videoId, now, versions?.get(videoId) ?? null));
    }

    async invalidate(videoIds: string[]): Promise<void> {
        if (videoIds.length === 0) return;
        await this.env.DB.batch(this.invalidateStatements(videoIds, Date.now()));
    }

    async purgeExpired(): Promise<number> {
        const cutoff = Date.now() - SHARED_CACHE_TTL_MS;
        const result = await this.env.DB.prepare(
            "DELETE FROM unison_cache WHERE fetched_at < ?1 AND invalidated_at < ?1"
        ).bind(cutoff).run();
        return result.meta.changes ?? 0;
    }

    /** Starts the live lookup. The result never rejects; failures come back as `{ error }`. */
    startLive(videoId: string, caller: UnisonCaller, options: UnisonLiveOptions = {}): UnisonLiveRequest {
        const startedAt = Date.now();
        const result = this.fetchLive(videoId, caller, options).catch(error => ({
            error: error instanceof Error ? error : new Error(String(error)),
        }));
        return { startedAt, result };
    }

    private async fetchLive(videoId: string, caller: UnisonCaller, options: UnisonLiveOptions): Promise<UnisonLiveResult> {
        const url = new URL(`${unisonBaseUrl(this.env)}/lyrics`);
        url.searchParams.set("v", videoId);
        if (options.ranking) {
            url.searchParams.set("ranking", "1");
            if (options.exploreClient) url.searchParams.set("explore", "client");
        }

        const response = await fetch(url.toString(), {
            headers: unisonHeaders(this.env, caller),
            signal: AbortSignal.timeout(UNISON_TIMEOUT_MS),
        });
        observe({ unisonFetch: { responseStatus: response.status } });

        if (response.status === 404) return { lookup: { found: false } };
        if (!response.ok) throw new Error(`Unison request failed with ${response.status}`);

        if (!options.ranking) {
            const body = await response.json() as { data?: UnisonLyrics };
            if (!body.data || typeof body.data.id !== "number") throw new Error("Unison returned no data");
            return { lookup: { found: true, data: body.data } };
        }

        // With ranking=1, Unison answers 200 for every valid id, with `data: null` when it has no lyric.
        const body = await response.json() as { data?: unknown; ranking?: unknown; challenger?: unknown };
        let lookup: UnisonLookup;
        if (body.data === null) lookup = { found: false };
        else if (isUnisonLyrics(body.data)) lookup = { found: true, data: lyricOnly(body.data) };
        else throw new Error("Unison returned no data");

        return {
            lookup,
            ranking: body.ranking,
            ...(isUnisonLyrics(body.challenger) ? { challenger: lyricOnly(body.challenger) } : {}),
        };
    }

    /**
     * Emits up to two events: `shared` from our cache (only when it holds a lyric), then `personal` from
     * a live Unison lookup made for the caller. `personal` omits `lyrics` when they match what `shared`
     * sent, and carries `challenger` when Unison returned one. A cached 404 is never sent: it can predate
     * a lyric, or hide one only this caller is served, and a client that showed "no lyrics" from it would
     * then swap lyrics in.
     */
    async stream(
        videoId: string,
        caller: UnisonCaller,
        emit: (results: UnisonEventResults) => Promise<void>,
        waitUntil: (promise: Promise<unknown>) => void,
        live: UnisonLiveRequest = this.startLive(videoId, caller),
    ): Promise<void> {
        const sharedEntry = await this.getSharedEntry(videoId);
        const shared = sharedEntry?.lookup ?? null;
        observe({ unisonSharedHit: shared !== null });
        if (shared?.found) {
            await emit({ stage: "shared", found: true, data: shared.data });
        }

        const personal = await live.result;
        if ("error" in personal) {
            observe({ unisonError: personal.error.message });
            await emit({ stage: "personal", error: true });
            return;
        }

        const { lookup } = personal;
        const challenger = personal.challenger ? { challenger: personal.challenger } : {};
        if (!lookup.found) {
            await emit({ stage: "personal", found: false, ...challenger });
        } else if (shared?.found && shared.data.id === lookup.data.id && shared.data.lyrics === lookup.data.lyrics) {
            const { lyrics: _lyrics, ...rest } = lookup.data;
            await emit({ stage: "personal", found: true, unchanged: true, data: rest as UnisonLyrics, ...challenger });
        } else {
            await emit({ stage: "personal", found: true, data: lookup.data, ...challenger });
        }

        // A 404 is the same for every caller. A hit is only shareable when Unison says it served the
        // primary lyric rather than the caller's own submission or an exploration arm.
        const shareable = !lookup.found || lookup.data.variant === "primary";
        const version = "ranking" in personal ? rankingVersion(personal.ranking) : null;
        const newer = version !== null && version > (sharedEntry?.version ?? 0);
        if (shareable && (newer || !sameLookup(shared, lookup))) {
            waitUntil(this.saveShared(videoId, lookup, live.startedAt, version).catch((e: any) => {
                observe({ unisonSharedWriteError: e?.message ?? String(e) });
            }));
        }
    }
}
