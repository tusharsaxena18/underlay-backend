// src\agents\marketIntelligence\tools\confidence.ts
// Deterministic confidence. Each section, and the agent, is half the mean and half the weakest part, the rule
// Business Model and Founder DNA use, so one strong part cannot hide a weak one.
import type { MarketSize, ReconciliationResult, TimingClass, TimingSignal } from "../../../types/marketIntelligence";
import type { MarketIntelConfig } from "../config";

const round2 = (n: number): number => Math.round(n * 100) / 100;
const clamp = (n: number): number => Math.min(1, Math.max(0, n));

export function halfMeanHalfMin(parts: number[]): number {
    if (parts.length === 0) return 0;
    return 0.5 * (parts.reduce((s, p) => s + p, 0) / parts.length) + 0.5 * Math.min(...parts);
}

export function marketSizeConfidence(reconciliation: ReconciliationResult, size: MarketSize, config: MarketIntelConfig): number {
    const external = config.confidence.variance[reconciliation.variance_flag];
    // A bottom-up TAM from a quoted count and the founder's price is the primary estimate (spec §5).
    const bottomUp = size.tam !== null ? 0.7 : 0.2;
    let score = halfMeanHalfMin([external, bottomUp]);
    if (reconciliation.variance_flag === "high" || reconciliation.variance_flag === "insufficient_data") {
        score = Math.min(score, config.confidence.high_variance_cap);
    }
    return round2(clamp(score));
}

export function landscapeConfidence(total: number, placed: number): number {
    if (total === 0) return 0;
    const discovery = total >= 3 ? 0.7 : 0.4;
    const placement = (placed / total) * 0.8;
    return round2(clamp(halfMeanHalfMin([discovery, placement])));
}

export function timingConfidence(signals: TimingSignal[], classification: TimingClass, config: MarketIntelConfig): number {
    if (classification === "insufficient_data") return 0.1;
    const known = signals.filter((s) => s.direction !== "unknown");
    const unknownCount = signals.length - known.length;
    return round2(clamp(halfMeanHalfMin(known.map((s) => s.confidence)) - unknownCount * config.confidence.unknown_signal_penalty));
}

export const agentConfidence = (sections: number[]): number => round2(clamp(halfMeanHalfMin(sections)));
