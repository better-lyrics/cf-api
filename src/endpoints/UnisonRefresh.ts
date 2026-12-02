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
    if (!isRankingPayload(ranking, videoId)) return null;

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
        description: "Called by Unison with recomputed shared payloads. Each item is written only when its version is newer than the cached one.",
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
        if (!(await matchesAnySecret(provided, [c.env.UNISON_INVALIDATE_SECRET]))) {
            return c.json({ ok: false, error: "Unauthorized" }, 403);
        }

        const body = await c.req.json().catch(() => null) as { items?: unknown } | null;
        if (!body || !Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_ITEMS) {
            return c.json({ ok: false, error: `items must be an array of 1 to ${MAX_ITEMS} entries` }, 400);
        }

        const items = body.items.map(parseItem).filter((item): item is RefreshItem => item !== null);
        const skipped = body.items.length - items.length;
        if (skipped > 0) observe({ unisonRefreshSkipped: skipped });
        if (items.length === 0) return c.json({ ok: true, written: 0 });

        const unison = new Unison(c.env);
        const ranking = new Ranking(c.env);
        const now = Date.now();
        const results = await c.env.DB.batch(items.flatMap(item => [
            unison.refreshStatement(item.videoId, item.unison, item.version, now),
            ranking.refreshStatement(item.videoId, item.version, item.ranking, now),
        ]));

        // An item counts as written when either of its two caches took the new version.
        let written = 0;
        for (let i = 0; i < items.length; i++) {
            if ((results[2 * i].meta.changes ?? 0) > 0 || (results[2 * i + 1].meta.changes ?? 0) > 0) written++;
        }
        return c.json({ ok: true, written });
    }
}
