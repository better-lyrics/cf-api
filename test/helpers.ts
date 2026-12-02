import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index';

export const UNISON_ORIGIN = 'https://unison.test';
export const testEnv = { ...env, UNISON_API_URL: UNISON_ORIGIN, UNISON_INVALIDATE_SECRET: 'test-secret', UNISON_API_KEY: 'api-key' } as any;

/** The tables the Unison and ranking caches use, as migrations 0015 and 0017 leave them. */
export async function createCacheTables(): Promise<void> {
    await env.DB.batch([
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS unison_cache (
            video_id TEXT PRIMARY KEY, found INTEGER, payload TEXT,
            fetched_at INTEGER NOT NULL DEFAULT 0, invalidated_at INTEGER NOT NULL DEFAULT 0,
            version INTEGER NOT NULL DEFAULT 0
        )`),
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS ranking_cache (
            video_id TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0, payload TEXT,
            fetched_at INTEGER NOT NULL DEFAULT 0, invalidated_at INTEGER NOT NULL DEFAULT 0
        )`),
    ]);
}

export async function clearCacheTables(): Promise<void> {
    await env.DB.batch([env.DB.prepare('DELETE FROM unison_cache'), env.DB.prepare('DELETE FROM ranking_cache')]);
}

export interface SseEvent {
    type: string;
    data: any;
}

export function parseEvents(text: string): SseEvent[] {
    return text.trim().split('\n\n').filter(Boolean).map(block => {
        const [eventLine, dataLine] = block.split('\n');
        return { type: eventLine.slice('event: '.length), data: JSON.parse(dataLine.slice('data: '.length)) };
    });
}

/** Posts to /v2/lyrics and returns every event, after all background work (including cache writes) settles. */
export async function postLyrics(fields: Record<string, string>): Promise<SseEvent[]> {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request('http://localhost/v2/lyrics', { method: 'POST', body: new URLSearchParams({ token: 'x', ...fields }) }),
        { ...testEnv, BYPASS_AUTH: 'true' },
        ctx,
    );
    if (response.status !== 200) throw new Error(`Unexpected status ${response.status}`);
    const text = await response.text();
    await waitOnExecutionContext(ctx);
    return parseEvents(text);
}

export async function postJson(path: string, authorization: string | null, body: unknown): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authorization) headers.Authorization = authorization;
    const ctx = createExecutionContext();
    const response = await worker.fetch(
        new Request(`http://localhost${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
        testEnv,
        ctx,
    );
    await waitOnExecutionContext(ctx);
    return response;
}
