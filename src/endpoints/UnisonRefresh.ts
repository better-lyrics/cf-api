import { OpenAPIRoute, OpenAPIRouteSchema } from "chanfana";
import { z } from "zod";
import { AppContext, RankingPayload } from "../types";
import { observe } from "../observability";
import { isUnisonLyrics, isValidVideoId, Unison, UnisonLookup } from "../providers/Unison";
import { isRankingPayload, isRankingVersion, Ranking } from "../providers/Ranking";
import { matchesAnySecret } from "../auth";

const MAX_ITEMS = 100;

interface RefreshItem {
    videoId: string;
    version: number;
    unison: UnisonLookup;
    ranking: RankingPayload;
}

function parseItem(value: unknown): RefreshItem | null {
    if (typeof value !== "object" || value === null) return null;
    const { videoId, version, unison, ranking } = value as Record<string, unknown>;
    if (!isValidVideoId(videoId) || !isRankingVersion(version)) return null;
    if (!isRankingPayload(ranking, videoId) || ranking.version !== version) return null;

    const lookup = unison as { found?: unknown; data?: unknown } | null;
    if (lookup?.found === true && isUnisonLyrics(lookup.data)) {
        return { videoId, version, unison: { found: true, data: lookup.data }, ranking };
    }
    if (lookup?.found === false) {
        return { videoId, version, unison: { found: false }, ranking };
    }
    return null;
}

export class UnisonRefresh extends OpenAPIRoute {
    schema: OpenAPIRouteSchema = {
        summary: "Refresh cached Unison lookups and rankings",
        description: "Called by Unison with recomputed shared payloads, authorized with `UNISON_REFRESH_SECRET`. Each item is written only when its version is newer than the cached one.",
        tags: ["Cache"],
        security: [
            {
                bearerAuth: [],
            },
        ],
        request: {
            body: {
                content: {
                    "application/json": {
                        schema: z.object({
                            items: z.array(z.object({
                                videoId: z.string(),
                                version: z.number().int().nonnegative(),
                                unison: z.union([
                                    z.object({ found: z.literal(true), data: z.record(z.any()) }),
                                    z.object({ found: z.literal(false) }),
                                ]),
                                ranking: z.record(z.any()).describe("RankingPayload without userVote"),
                            })).min(1).max(MAX_ITEMS),
                        }),
                    },
                },
            },
        },
        responses: {
            "200": {
                description: "Items applied",
                content: {
                    "application/json": {
                        schema: z.object({ ok: z.boolean(), written: z.number() }),
                    },
                },
            },
            "400": { description: "Invalid body" },
            "403": { description: "Unauthorized" },
        },
    };

    async handle(c: AppContext) {
        const authorization = c.req.header("Authorization");
        const provided = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : null;
        // Its own secret: a refresh writes the lyrics every listener is served, while the invalidate secret only drops rows.
        const secrets = (c.env.UNISON_REFRESH_SECRET ?? "").split(",").map(secret => secret.trim());
        if (!(await matchesAnySecret(provided, secrets))) {
            return c.json({ ok: false, error: "Unauthorized" }, 403);
        }

        const body = await c.req.json().catch(() => null) as { items?: unknown } | null;
        if (!body || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_ITEMS) {
            return c.json({ ok: false, error: `items must be an array of 1 to ${MAX_ITEMS} entries` }, 400);
        }

        // An item that fails validation is still a sign its video changed. Unison only falls back to
        // invalidation when the whole push fails, so tombstone those videos here instead of keeping stale copies.
        const unison = new Unison(c.env);
        const ranking = new Ranking(c.env);
        const now = Date.now();
        const statements: D1PreparedStatement[] = [];
        const writes: number[] = []; // index of each valid item's first statement; it has two
        let skipped = 0;
        for (const raw of body.items) {
            const item = parseItem(raw);
            if (item) {
                writes.push(statements.length);
                statements.push(
                    unison.refreshStatement(item.videoId, item.unison, item.version, now),
                    ranking.refreshStatement(item.videoId, item.version, item.ranking, now),
                );
                continue;
            }
            skipped++;
            const videoId = (raw as { videoId?: unknown } | null)?.videoId;
            if (isValidVideoId(videoId)) {
                statements.push(...unison.invalidateStatements([videoId], now), ranking.invalidateStatement([videoId], now));
            }
        }
        if (skipped > 0) observe({ unisonRefreshSkipped: skipped });
        if (statements.length === 0) return c.json({ ok: true, written: 0 });

        const results = await c.env.DB.batch(statements);

        // An item counts as written when either of its two caches took the new version.
        let written = 0;
        for (const i of writes) {
            if ((results[i].meta.changes ?? 0) > 0 || (results[i + 1].meta.changes ?? 0) > 0) written++;
        }
        return c.json({ ok: true, written });
    }
}
