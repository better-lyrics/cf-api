// src/partners.ts
//
// Partners are trusted services (for example a client's own caching proxy) that call /v2/lyrics with
// an API key instead of a Turnstile JWT. Each partner is capped per minute and per day, and can be told
// when lyrics we have served change, so its cache can drop them.
//
// Partners are configured in the PARTNERS secret, a JSON array:
//   [{ "id": "ytm-rs", "key": "<random key>", "dailyLimit": 1000000,
//      "callbackUrl": "https://proxy.example/invalidate", "callbackSecret": "<random secret>" }]

import { matchesAnySecret } from './auth';
import { observe } from './observability';
import { Env } from './types';

export const PARTNER_KEY_HEADER = 'x-api-key';
export const DEFAULT_DAILY_LIMIT = 1_000_000;

// Daily usage is counted in D1 on a sample of requests so it costs one write per USAGE_SAMPLE requests.
const USAGE_SAMPLE = 10;
// Changed videos wait at least this long before a callback, so a partner's own cache write for the
// request that triggered the change has settled before it is invalidated.
const CALLBACK_SETTLE_SECONDS = 60;
// Callbacks that keep failing are dropped after this long, unless they were queued untilDelivered.
const CALLBACK_MAX_AGE_SECONDS = 24 * 60 * 60;
// Partners are asked to accept up to 100 ids per call (also D1's bound-parameter limit), but small
// batches keep each call quick: a partner deleting every cached variant of 100 videos can take longer
// than the timeout.
const CALLBACK_BATCH_SIZE = 10;
const CALLBACK_ROWS_PER_RUN = 1000;
const CALLBACK_TIMEOUT_MS = 30_000;
// A run stops starting new batches after this long, so a slow partner can't push it past the next run.
const CALLBACK_RUN_BUDGET_MS = 5 * 60 * 1000;

export interface Partner {
    id: string;
    key: string;
    dailyLimit: number;
    callbackUrl?: string;
    callbackSecret?: string;
}

export type PartnerLimitResult =
    | { allowed: true }
    | { allowed: false; reason: 'rate_limited' | 'daily_limit_reached'; retryAfter: number };

let parsedFrom: string | undefined;
let parsedPartners: Partner[] = [];
// Per-isolate memo of partners known to be over their daily limit, so they are turned away without
// waiting for the next sampled count. Keyed by partner id, value is the UTC day it applies to.
const overDailyLimit = new Map<string, string>();

export function getPartners(env: Env): Partner[] {
    const raw = env.PARTNERS;
    if (raw === parsedFrom) return parsedPartners;
    parsedFrom = raw;
    parsedPartners = [];
    if (!raw) return parsedPartners;

    let config: unknown;
    try {
        config = JSON.parse(raw);
    } catch {
        console.error('PARTNERS is not valid JSON; no partner keys are accepted');
        return parsedPartners;
    }
    if (!Array.isArray(config)) {
        console.error('PARTNERS must be a JSON array; no partner keys are accepted');
        return parsedPartners;
    }

    for (const entry of config) {
        if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.key !== 'string' || entry.key.length < 32) {
            console.error('Skipping a PARTNERS entry without an id or a key of at least 32 characters');
            continue;
        }
        const hasCallback = typeof entry.callbackUrl === 'string' && typeof entry.callbackSecret === 'string' && !!entry.callbackSecret;
        if (typeof entry.callbackUrl === 'string' && !hasCallback) {
            console.error(`Partner ${entry.id} has a callbackUrl but no callbackSecret; callbacks are off for it`);
        }
        parsedPartners.push({
            id: entry.id,
            key: entry.key,
            dailyLimit: Number.isFinite(entry.dailyLimit) && entry.dailyLimit > 0 ? entry.dailyLimit : DEFAULT_DAILY_LIMIT,
            ...(hasCallback ? { callbackUrl: entry.callbackUrl, callbackSecret: entry.callbackSecret } : {}),
        });
    }
    return parsedPartners;
}

/**
 * Finds the partner a key belongs to. Every partner's key is checked so the response time doesn't
 * reveal which one matched.
 */
export async function findPartner(env: Env, providedKey: string | null): Promise<Partner | null> {
    if (!providedKey) return null;
    let found: Partner | null = null;
    for (const partner of getPartners(env)) {
        if (await matchesAnySecret(providedKey, [partner.key]) && !found) found = partner;
    }
    return found;
}

function utcDay(nowMs: number): string {
    return new Date(nowMs).toISOString().slice(0, 10);
}

function secondsUntilNextUtcDay(nowMs: number): number {
    const next = new Date(nowMs);
    next.setUTCHours(24, 0, 0, 0);
    return Math.max(1, Math.ceil((next.getTime() - nowMs) / 1000));
}

/**
 * Applies a partner's per-minute and daily limits. Fails open if the rate limiter or D1 is unavailable,
 * so an outage on our side doesn't take the partner's users down with it.
 */
export async function checkPartnerLimits(env: Env, partner: Partner, random: () => number = Math.random): Promise<PartnerLimitResult> {
    const nowMs = Date.now();
    const today = utcDay(nowMs);

    if (overDailyLimit.get(partner.id) === today) {
        return { allowed: false, reason: 'daily_limit_reached', retryAfter: secondsUntilNextUtcDay(nowMs) };
    }

    try {
        const { success } = await env.PARTNER_RATE_LIMIT.limit({ key: partner.id });
        if (!success) return { allowed: false, reason: 'rate_limited', retryAfter: 60 };
    } catch (e: any) {
        observe({ partnerRateLimitError: e?.message ?? String(e) });
    }

    if (random() < 1 / USAGE_SAMPLE) {
        try {
            const row = await env.DB.prepare(`
                INSERT INTO partner_usage (partner_id, day, requests) VALUES (?1, ?2, ?3)
                ON CONFLICT(partner_id, day) DO UPDATE SET requests = requests + ?3
                RETURNING requests
            `).bind(partner.id, today, USAGE_SAMPLE).first<{ requests: number }>();
            if (row && row.requests > partner.dailyLimit) {
                overDailyLimit.set(partner.id, today);
                return { allowed: false, reason: 'daily_limit_reached', retryAfter: secondsUntilNextUtcDay(nowMs) };
            }
        } catch (e: any) {
            observe({ partnerUsageError: e?.message ?? String(e) });
        }
    }

    return { allowed: true };
}

function hasCallbacks(env: Env): boolean {
    return getPartners(env).some(partner => partner.callbackUrl);
}

export interface InvalidationOptions {
    // Keep retrying the callback until every partner accepts it, instead of dropping it after a day.
    // Used for Spicy lyrics, which partners may not keep past 30 days from when we fetched them.
    untilDelivered?: boolean;
}

/**
 * Queues videos whose lyrics changed (or were removed) so partners are told to drop them from their
 * caches. Repeated changes to the same video before the next send collapse into one callback.
 */
export async function queuePartnerInvalidation(env: Env, videoIds: string[], options: InvalidationOptions = {}): Promise<void> {
    if (videoIds.length === 0 || !hasCallbacks(env)) return;
    const now = Math.floor(Date.now() / 1000);
    try {
        // A video already queued keeps its place; it is only upgraded to untilDelivered, never downgraded.
        await env.DB.batch([...new Set(videoIds)].map(videoId => env.DB.prepare(`
            INSERT INTO partner_invalidations (video_id, queued_at, until_delivered) VALUES (?1, ?2, ?3)
            ON CONFLICT(video_id) DO UPDATE SET until_delivered = 1
            WHERE excluded.until_delivered = 1 AND partner_invalidations.until_delivered = 0
        `).bind(videoId, now, options.untilDelivered ? 1 : 0)));
    } catch (e: any) {
        console.error('Failed to queue partner invalidations:', e?.message ?? e);
    }
}

/**
 * Wraps a provider cache save. When the save replaced lyrics we had already served, the video is
 * queued for partner callbacks once the save has landed, so a partner refetching it gets the new copy.
 * A first save needs no callback: the request that triggered it already returned those lyrics.
 */
export function invalidateAfterSave(env: Env, videoId: string, replacedEarlierLyrics: boolean, save: Promise<boolean>, options: InvalidationOptions = {}): Promise<unknown> {
    if (!replacedEarlierLyrics) return save;
    return save.then(saved => saved ? queuePartnerInvalidation(env, [videoId], options) : undefined);
}

/**
 * Wraps deleting a provider's "no lyrics" entry after it found lyrics. If an entry was there, we had been
 * answering "no lyrics" from that provider, so partners that cached that answer are told to refetch.
 */
export function invalidateIfNegativeCleared(env: Env, videoId: string, clear: Promise<D1Result>): Promise<unknown> {
    return clear.then(result => (result?.meta?.changes ?? 0) > 0 ? queuePartnerInvalidation(env, [videoId]) : undefined);
}

async function sendCallback(partner: Partner, videoIds: string[], fetcher: typeof fetch): Promise<boolean> {
    try {
        const response = await fetcher(partner.callbackUrl!, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${partner.callbackSecret}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ videoIds }),
            signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
        });
        if (!response.ok) {
            console.error(`Partner ${partner.id} callback answered ${response.status}`);
        }
        return response.ok;
    } catch (e: any) {
        console.error(`Partner ${partner.id} callback failed:`, e?.message ?? e);
        return false;
    }
}

export interface InvalidationRun {
    sent: number;
    retrying: number;
    dropped: number;
}

/**
 * Sends queued invalidations to every partner with a callback, in batches. A batch is removed from the
 * queue once every partner accepted it; otherwise it is retried on the next run until it is a day old,
 * or for as long as it takes if it was queued untilDelivered.
 */
export async function sendQueuedInvalidations(env: Env, fetcher: typeof fetch = fetch, clock: () => number = Date.now): Promise<InvalidationRun> {
    const run: InvalidationRun = { sent: 0, retrying: 0, dropped: 0 };
    const startedAt = clock();
    const partners = getPartners(env).filter(partner => partner.callbackUrl);
    const now = Math.floor(Date.now() / 1000);

    if (partners.length === 0) {
        await env.DB.prepare('DELETE FROM partner_invalidations').run();
        return run;
    }

    const { results } = await env.DB.prepare(
        'SELECT video_id, queued_at, until_delivered FROM partner_invalidations WHERE queued_at <= ?1 ORDER BY queued_at LIMIT ?2'
    ).bind(now - CALLBACK_SETTLE_SECONDS, CALLBACK_ROWS_PER_RUN).all<{ video_id: string, queued_at: number, until_delivered: number }>();

    for (let i = 0; i < results.length; i += CALLBACK_BATCH_SIZE) {
        // Videos left unsent stay queued for the next run.
        if (clock() - startedAt > CALLBACK_RUN_BUDGET_MS) break;
        const batch = results.slice(i, i + CALLBACK_BATCH_SIZE);
        const videoIds = batch.map(row => row.video_id);
        const delivered = await Promise.all(partners.map(partner => sendCallback(partner, videoIds, fetcher)));

        const done = delivered.every(Boolean)
            ? batch
            : batch.filter(row => !row.until_delivered && now - row.queued_at > CALLBACK_MAX_AGE_SECONDS);
        if (delivered.every(Boolean)) {
            run.sent += batch.length;
        } else {
            run.dropped += done.length;
            run.retrying += batch.length - done.length;
        }

        if (done.length > 0) {
            await env.DB.prepare(`DELETE FROM partner_invalidations WHERE video_id IN (${done.map((_, j) => `?${j + 1}`).join(', ')})`)
                .bind(...done.map(row => row.video_id)).run();
        }
    }

    return run;
}

export async function purgeOldPartnerUsage(env: Env): Promise<void> {
    await env.DB.prepare("DELETE FROM partner_usage WHERE day < date('now', '-35 days')").run();
}
