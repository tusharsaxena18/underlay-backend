// Storage for AI Visibility Advisor plans and their call logs. Mirrors VisibilityStore: files by default, memory for
// tests, MongoDB in production, all behind one interface so the advisor never depends on a backend.
import fs from "fs/promises";
import path from "path";
import type { Db } from "mongodb";
import type { CallLogEntry } from "../../types/aiVisibility";
import type { ActionEvent, AdvisorPlan, ProgressReport } from "../../types/aiVisibilityAdvisor";
import { readJson, safeName } from "./visibilityStore";

export interface AdvisorStore {
    savePlan(plan: AdvisorPlan): Promise<void>;
    getPlan(planId: string): Promise<AdvisorPlan | null>;
    saveTrace(planId: string, entries: CallLogEntry[]): Promise<void>;
    /** Resolves a plan's `raw_trace_id` to its call log, or null when it is unknown. */
    getTrace(planId: string): Promise<CallLogEntry[] | null>;
    /** Appends a status change; saving the same event_id again is a no-op. */
    saveActionEvent(event: ActionEvent): Promise<void>;
    /** A plan's status changes, oldest first. */
    getActionEvents(planId: string): Promise<ActionEvent[]>;
    /** One report per plan and follow-up run: saving again replaces it. */
    saveProgressReport(report: ProgressReport): Promise<void>;
    getProgressReport(planId: string, followupRunId: string): Promise<ProgressReport | null>;
    /** Every stored plan, oldest first (research export). */
    listPlans(): Promise<AdvisorPlan[]>;
    /** A plan's progress reports, ordered by follow-up run id. */
    listProgressReports(planId: string): Promise<ProgressReport[]>;
}

const byGenerated = (plans: AdvisorPlan[]): AdvisorPlan[] =>
    [...plans].sort((a, b) => a.generated_at.localeCompare(b.generated_at) || a.plan_id.localeCompare(b.plan_id));
const byFollowup = (reports: ProgressReport[]): ProgressReport[] =>
    [...reports].sort((a, b) => a.followup_run_id.localeCompare(b.followup_run_id));

const byTime = (events: ActionEvent[]): ActionEvent[] => [...events].sort((a, b) => a.ts.localeCompare(b.ts) || a.event_id.localeCompare(b.event_id));

// ==================== In memory ====================

export class InMemoryAdvisorStore implements AdvisorStore {
    readonly plans = new Map<string, AdvisorPlan>();
    readonly traces = new Map<string, CallLogEntry[]>();
    readonly events = new Map<string, ActionEvent>();
    readonly reports = new Map<string, ProgressReport>();

    // Copies on the way in and out, so a caller mutating a plan cannot change what is stored.
    async savePlan(plan: AdvisorPlan): Promise<void> { this.plans.set(plan.plan_id, structuredClone(plan)); }
    async getPlan(planId: string): Promise<AdvisorPlan | null> {
        const plan = this.plans.get(planId);
        return plan ? structuredClone(plan) : null;
    }
    async saveTrace(planId: string, entries: CallLogEntry[]): Promise<void> { this.traces.set(planId, structuredClone(entries)); }
    async getTrace(planId: string): Promise<CallLogEntry[] | null> { return this.traces.get(planId) ?? null; }
    async saveActionEvent(event: ActionEvent): Promise<void> {
        if (!this.events.has(event.event_id)) this.events.set(event.event_id, structuredClone(event));
    }
    async getActionEvents(planId: string): Promise<ActionEvent[]> {
        return byTime([...this.events.values()].filter((e) => e.plan_id === planId).map((e) => structuredClone(e)));
    }
    async saveProgressReport(report: ProgressReport): Promise<void> {
        this.reports.set(`${report.plan_id}|${report.followup_run_id}`, structuredClone(report));
    }
    async getProgressReport(planId: string, followupRunId: string): Promise<ProgressReport | null> {
        const report = this.reports.get(`${planId}|${followupRunId}`);
        return report ? structuredClone(report) : null;
    }
    async listPlans(): Promise<AdvisorPlan[]> { return byGenerated([...this.plans.values()].map((p) => structuredClone(p))); }
    async listProgressReports(planId: string): Promise<ProgressReport[]> {
        return byFollowup([...this.reports.values()].filter((r) => r.plan_id === planId).map((r) => structuredClone(r)));
    }
}

// ==================== Files ====================

export class FileAdvisorStore implements AdvisorStore {
    constructor(private readonly dir: string = process.env.AI_VISIBILITY_ADVISOR_DIR ?? path.join(process.cwd(), ".traces", "ai-visibility-advisor")) {}

    private file(kind: "plans" | "traces" | "events", id: string): string {
        return path.join(this.dir, kind, `${safeName(id)}.json`);
    }

    private async write(file: string, value: unknown): Promise<void> {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify(value), "utf-8");
    }

    async savePlan(plan: AdvisorPlan): Promise<void> { await this.write(this.file("plans", plan.plan_id), plan); }
    async getPlan(planId: string): Promise<AdvisorPlan | null> { return readJson<AdvisorPlan>(this.file("plans", planId)); }
    async saveTrace(planId: string, entries: CallLogEntry[]): Promise<void> { await this.write(this.file("traces", planId), entries); }
    async getTrace(planId: string): Promise<CallLogEntry[] | null> { return readJson<CallLogEntry[]>(this.file("traces", planId)); }

    // One file per plan holding all its events: updates are rare and small, so read-append-write is enough here.
    async saveActionEvent(event: ActionEvent): Promise<void> {
        const events = await this.getActionEvents(event.plan_id);
        if (events.some((e) => e.event_id === event.event_id)) return;
        await this.write(this.file("events", event.plan_id), byTime([...events, event]));
    }
    async getActionEvents(planId: string): Promise<ActionEvent[]> { return (await readJson<ActionEvent[]>(this.file("events", planId))) ?? []; }
    async saveProgressReport(report: ProgressReport): Promise<void> {
        await this.write(path.join(this.dir, "progress", safeName(report.plan_id), `${safeName(report.followup_run_id)}.json`), report);
    }
    async getProgressReport(planId: string, followupRunId: string): Promise<ProgressReport | null> {
        return readJson<ProgressReport>(path.join(this.dir, "progress", safeName(planId), `${safeName(followupRunId)}.json`));
    }

    async listPlans(): Promise<AdvisorPlan[]> {
        return byGenerated(await this.readAll<AdvisorPlan>(path.join(this.dir, "plans")));
    }
    async listProgressReports(planId: string): Promise<ProgressReport[]> {
        return byFollowup(await this.readAll<ProgressReport>(path.join(this.dir, "progress", safeName(planId))));
    }

    private async readAll<T>(folder: string): Promise<T[]> {
        let names: string[];
        try {
            names = await fs.readdir(folder);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
        }
        const items: (T | null)[] = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => readJson<T>(path.join(folder, n))));
        return items.filter((item): item is T => item !== null);
    }
}

// ==================== MongoDB ====================

export interface AdvisorCollectionNames {
    plans: string;
    traces: string;
    events: string;
    progress: string;
}

const DEFAULT_COLLECTIONS: AdvisorCollectionNames = {
    plans: "ai_visibility_advisor_plans",
    traces: "ai_visibility_advisor_traces",
    events: "ai_visibility_advisor_action_events",
    progress: "ai_visibility_advisor_progress_reports",
};

/** Uses the application's existing `Db` (see config/dbConn.ts) and never connects on its own. */
export class MongoAdvisorStore implements AdvisorStore {
    private readonly names: AdvisorCollectionNames;

    constructor(private readonly db: Db, names: Partial<AdvisorCollectionNames> = {}) {
        this.names = { ...DEFAULT_COLLECTIONS, ...names };
    }

    async ensureIndexes(): Promise<void> {
        await this.db.collection(this.names.plans).createIndex({ plan_id: 1 }, { unique: true });
        await this.db.collection(this.names.plans).createIndex({ run_id: 1 });
        await this.db.collection(this.names.traces).createIndex({ plan_id: 1 }, { unique: true });
        await this.db.collection(this.names.events).createIndex({ event_id: 1 }, { unique: true });
        await this.db.collection(this.names.events).createIndex({ plan_id: 1, ts: 1 });
        await this.db.collection(this.names.progress).createIndex({ plan_id: 1, followup_run_id: 1 }, { unique: true });
    }

    async savePlan(plan: AdvisorPlan): Promise<void> {
        await this.db.collection(this.names.plans).updateOne({ plan_id: plan.plan_id }, { $set: plan }, { upsert: true });
    }

    async getPlan(planId: string): Promise<AdvisorPlan | null> {
        const doc = await this.db.collection(this.names.plans).findOne({ plan_id: planId });
        if (!doc) return null;
        const { _id, ...rest } = doc;
        return rest as unknown as AdvisorPlan;
    }

    async saveTrace(planId: string, entries: CallLogEntry[]): Promise<void> {
        await this.db.collection(this.names.traces).updateOne({ plan_id: planId }, { $set: { plan_id: planId, entries } }, { upsert: true });
    }

    async getTrace(planId: string): Promise<CallLogEntry[] | null> {
        const doc = await this.db.collection(this.names.traces).findOne({ plan_id: planId });
        return doc ? (doc.entries as CallLogEntry[]) : null;
    }

    async saveActionEvent(event: ActionEvent): Promise<void> {
        // $setOnInsert keeps the first write: an event is a fact about the past and is never rewritten.
        await this.db.collection(this.names.events).updateOne({ event_id: event.event_id }, { $setOnInsert: event }, { upsert: true });
    }

    async getActionEvents(planId: string): Promise<ActionEvent[]> {
        const docs = await this.db.collection(this.names.events).find({ plan_id: planId }).toArray();
        return byTime(docs.map(({ _id, ...rest }) => rest as unknown as ActionEvent));
    }

    async saveProgressReport(report: ProgressReport): Promise<void> {
        await this.db.collection(this.names.progress).updateOne(
            { plan_id: report.plan_id, followup_run_id: report.followup_run_id },
            { $set: report },
            { upsert: true },
        );
    }

    async getProgressReport(planId: string, followupRunId: string): Promise<ProgressReport | null> {
        const doc = await this.db.collection(this.names.progress).findOne({ plan_id: planId, followup_run_id: followupRunId });
        if (!doc) return null;
        const { _id, ...rest } = doc;
        return rest as unknown as ProgressReport;
    }

    async listPlans(): Promise<AdvisorPlan[]> {
        const docs = await this.db.collection(this.names.plans).find({}).toArray();
        return byGenerated(docs.map(({ _id, ...rest }) => rest as unknown as AdvisorPlan));
    }

    async listProgressReports(planId: string): Promise<ProgressReport[]> {
        const docs = await this.db.collection(this.names.progress).find({ plan_id: planId }).toArray();
        return byFollowup(docs.map(({ _id, ...rest }) => rest as unknown as ProgressReport));
    }
}
