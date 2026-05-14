import type { CatalogStore, EmbeddingRow } from "../catalog/store.js";
import { cosineSimilarity, type EmbeddingPipeline } from "../embed/pipeline.js";
import type { ServerConfig } from "../config.js";

export interface DatabaseCandidate {
  database: string;
  routingScore: number;
  rollupScore: number;
  topTableScore: number | null;
  evidence: Array<{ kind: "database" | "table"; text: string; score: number }>;
}

export interface RoutingDecision {
  intent: string;
  candidates: DatabaseCandidate[];
  selected: DatabaseCandidate | null;
  reason: "selected" | "ambiguous" | "no_candidates" | "below_threshold";
  thresholds: {
    minMargin: number;
    minAbsolute: number;
  };
}

export class SchemaRouter {
  constructor(
    private readonly catalog: CatalogStore,
    private readonly embeddings: EmbeddingPipeline,
    private readonly config: ServerConfig,
  ) {}

  async routeIntent(
    intent: string,
    options: { topK?: number; restrictTo?: string[] } = {},
  ): Promise<RoutingDecision> {
    const topK = options.topK ?? this.config.routing.topKCandidates;
    const restrict = options.restrictTo
      ? new Set(options.restrictTo)
      : undefined;
    const queryVec = await this.embeddings.embed(intent);
    const dbRows = this.catalog.loadEmbeddings("database");
    const tableRows = this.catalog.loadEmbeddings("table");
    if (dbRows.length === 0) {
      return {
        intent,
        candidates: [],
        selected: null,
        reason: "no_candidates",
        thresholds: {
          minMargin: this.config.routing.minMargin,
          minAbsolute: this.config.routing.minAbsolute,
        },
      };
    }

    const tablesByDb = new Map<string, EmbeddingRow[]>();
    for (const row of tableRows) {
      const existing = tablesByDb.get(row.database) ?? [];
      existing.push(row);
      tablesByDb.set(row.database, existing);
    }

    const candidates: DatabaseCandidate[] = [];
    for (const dbRow of dbRows) {
      if (restrict && !restrict.has(dbRow.database)) continue;
      const rollupScore = cosineSimilarity(queryVec, dbRow.vector);
      const tableScores = (tablesByDb.get(dbRow.database) ?? [])
        .map((t) => ({
          score: cosineSimilarity(queryVec, t.vector),
          text: t.text,
        }))
        .sort((a, b) => b.score - a.score);
      const topThree = tableScores.slice(0, 3);
      const topTableAvg =
        topThree.length > 0
          ? topThree.reduce((acc, t) => acc + t.score, 0) / topThree.length
          : null;
      const routingScore =
        topTableAvg === null
          ? rollupScore
          : 0.55 * rollupScore + 0.45 * topTableAvg;
      const evidence: DatabaseCandidate["evidence"] = [
        { kind: "database", text: dbRow.text, score: rollupScore },
        ...topThree.map((t) => ({
          kind: "table" as const,
          text: t.text,
          score: t.score,
        })),
      ];
      candidates.push({
        database: dbRow.database,
        routingScore,
        rollupScore,
        topTableScore: topThree[0]?.score ?? null,
        evidence,
      });
    }

    candidates.sort((a, b) => b.routingScore - a.routingScore);
    const ranked = candidates.slice(0, topK);
    const top = ranked[0];
    const second = ranked[1];

    const reason = decideReason(
      top,
      second,
      this.config.routing.minMargin,
      this.config.routing.minAbsolute,
    );
    return {
      intent,
      candidates: ranked,
      selected: reason === "selected" && top ? top : null,
      reason,
      thresholds: {
        minMargin: this.config.routing.minMargin,
        minAbsolute: this.config.routing.minAbsolute,
      },
    };
  }
}

function decideReason(
  top: DatabaseCandidate | undefined,
  second: DatabaseCandidate | undefined,
  minMargin: number,
  minAbsolute: number,
): RoutingDecision["reason"] {
  if (!top) return "no_candidates";
  if (top.routingScore < minAbsolute) return "below_threshold";
  if (!second) return "selected";
  if (top.routingScore - second.routingScore < minMargin) return "ambiguous";
  return "selected";
}
