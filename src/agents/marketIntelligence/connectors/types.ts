// src\agents\marketIntelligence\connectors\types.ts
import type { MonthlyViews, TrancoReading } from "../../../types/marketIntelligence";

export interface TrafficSource {
    /** Null rank when the domain is outside the list; throws on transport errors. */
    rank(domain: string): Promise<TrancoReading>;
}

export interface InterestSource {
    /** Resolves a topic to an article; null when no article fits. */
    findArticle(topic: string): Promise<string | null>;
    monthlyViews(article: string, from: Date, to: Date): Promise<MonthlyViews>;
}
