// src\services\persistence\mongoCheckpointSaver.ts
// LangGraph checkpointer on MongoDB, so a run that crashed mid-graph can be resumed after a restart without repeating
// the model calls that already finished. It mirrors the semantics of LangGraph's built-in MemorySaver. It takes an
// existing `Db` and never opens a connection of its own. This is not the longitudinal store: scores and deltas live
// in visibilityStore.ts.
import type { RunnableConfig } from "@langchain/core/runnables";
import { BaseCheckpointSaver, copyCheckpoint, type Checkpoint, type CheckpointMetadata, type CheckpointTuple } from "@langchain/langgraph";
import type { Db } from "mongodb";

type PutArgs = Parameters<BaseCheckpointSaver["put"]>;
type ListOptions = Parameters<BaseCheckpointSaver["list"]>[1];
type PendingWrites = Parameters<BaseCheckpointSaver["putWrites"]>[1];

// LangGraph writes these channels at fixed negative indexes so a retry overwrites them instead of duplicating them.
const SPECIAL_WRITE_INDEX: Record<string, number> = { __error__: -1, __scheduled__: -2, __interrupt__: -3, __resume__: -4 };

interface CheckpointDoc {
    thread_id: string;
    checkpoint_ns: string;
    checkpoint_id: string;
    parent_checkpoint_id: string | null;
    checkpoint_type: string;
    checkpoint: Uint8Array;
    metadata_type: string;
    metadata: Uint8Array;
}

interface WriteDoc {
    thread_id: string;
    checkpoint_ns: string;
    checkpoint_id: string;
    task_id: string;
    task_path: string;
    idx: number;
    channel: string;
    value_type: string;
    value: Uint8Array;
}

export interface CheckpointCollectionNames {
    checkpoints: string;
    writes: string;
}

const DEFAULT_NAMES: CheckpointCollectionNames = { checkpoints: "ai_visibility_checkpoints", writes: "ai_visibility_checkpoint_writes" };

/** The driver returns BSON Binary values; the in-memory test double returns Buffers. */
function toBytes(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) return value;
    const buffer = (value as { buffer?: unknown } | null)?.buffer;
    if (buffer instanceof Uint8Array) return buffer;
    throw new Error("Checkpoint payload is not binary data");
}

const configurable = (config: RunnableConfig) => config.configurable ?? {};
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export class MongoCheckpointSaver extends BaseCheckpointSaver {
    private readonly names: CheckpointCollectionNames;

    constructor(private readonly db: Db, names: Partial<CheckpointCollectionNames> = {}) {
        super();
        this.names = { ...DEFAULT_NAMES, ...names };
    }

    private get checkpoints() {
        return this.db.collection<CheckpointDoc>(this.names.checkpoints);
    }

    private get writes() {
        return this.db.collection<WriteDoc>(this.names.writes);
    }

    async ensureIndexes(): Promise<void> {
        await this.checkpoints.createIndex({ thread_id: 1, checkpoint_ns: 1, checkpoint_id: 1 }, { unique: true });
        await this.writes.createIndex({ thread_id: 1, checkpoint_ns: 1, checkpoint_id: 1, task_id: 1, idx: 1 }, { unique: true });
    }

    private async pendingWrites(threadId: string, ns: string, checkpointId: string): Promise<NonNullable<CheckpointTuple["pendingWrites"]>> {
        const docs = await this.writes.find({ thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpointId }).toArray();
        docs.sort((a, b) => compare(a.task_path, b.task_path) || compare(a.task_id, b.task_id) || a.idx - b.idx);
        return Promise.all(docs.map(async (doc) => [doc.task_id, doc.channel, await this.serde.loadsTyped(doc.value_type, toBytes(doc.value))] as [string, string, unknown]));
    }

    private async toTuple(doc: CheckpointDoc): Promise<CheckpointTuple> {
        const tuple: CheckpointTuple = {
            config: { configurable: { thread_id: doc.thread_id, checkpoint_ns: doc.checkpoint_ns, checkpoint_id: doc.checkpoint_id } },
            checkpoint: (await this.serde.loadsTyped(doc.checkpoint_type, toBytes(doc.checkpoint))) as Checkpoint,
            metadata: (await this.serde.loadsTyped(doc.metadata_type, toBytes(doc.metadata))) as CheckpointMetadata,
            pendingWrites: await this.pendingWrites(doc.thread_id, doc.checkpoint_ns, doc.checkpoint_id),
        };
        if (doc.parent_checkpoint_id) {
            tuple.parentConfig = { configurable: { thread_id: doc.thread_id, checkpoint_ns: doc.checkpoint_ns, checkpoint_id: doc.parent_checkpoint_id } };
        }
        return tuple;
    }

    async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
        const { thread_id: threadId, checkpoint_ns: ns = "", checkpoint_id: checkpointId } = configurable(config) as { thread_id?: string; checkpoint_ns?: string; checkpoint_id?: string };
        if (threadId === undefined) return undefined;

        if (checkpointId) {
            const doc = await this.checkpoints.findOne({ thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpointId });
            return doc ? this.toTuple(doc) : undefined;
        }
        const docs = await this.checkpoints.find({ thread_id: threadId, checkpoint_ns: ns }).toArray();
        const latest = docs.sort((a, b) => compare(b.checkpoint_id, a.checkpoint_id))[0];
        return latest ? this.toTuple(latest) : undefined;
    }

    async *list(config: RunnableConfig, options?: ListOptions): AsyncGenerator<CheckpointTuple> {
        const { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpointId } = configurable(config) as { thread_id?: string; checkpoint_ns?: string; checkpoint_id?: string };
        const filter: Record<string, unknown> = {};
        if (threadId !== undefined) filter.thread_id = threadId;
        if (ns !== undefined) filter.checkpoint_ns = ns;

        const docs = (await this.checkpoints.find(filter).toArray()).sort((a, b) => compare(b.checkpoint_id, a.checkpoint_id));
        const before = options?.before?.configurable?.checkpoint_id as string | undefined;
        let remaining = options?.limit;

        for (const doc of docs) {
            if (checkpointId && doc.checkpoint_id !== checkpointId) continue;
            if (before && doc.checkpoint_id >= before) continue;
            const tuple = await this.toTuple(doc);
            const metadata = (tuple.metadata ?? {}) as Record<string, unknown>;
            if (options?.filter && !Object.entries(options.filter).every(([key, value]) => metadata[key] === value)) continue;
            if (remaining !== undefined) {
                if (remaining <= 0) break;
                remaining -= 1;
            }
            yield tuple;
        }
    }

    async put(config: PutArgs[0], checkpoint: PutArgs[1], metadata: PutArgs[2]): Promise<RunnableConfig> {
        const { thread_id: threadId, checkpoint_ns: ns = "", checkpoint_id: parentId } = configurable(config) as { thread_id?: string; checkpoint_ns?: string; checkpoint_id?: string };
        if (threadId === undefined) throw new Error('Failed to put checkpoint: the config has no "thread_id" in its "configurable" property.');

        const prepared = copyCheckpoint(checkpoint);
        const [[checkpointType, checkpointBytes], [metadataType, metadataBytes]] = await Promise.all([
            this.serde.dumpsTyped(prepared),
            this.serde.dumpsTyped(metadata),
        ]);
        const doc: CheckpointDoc = {
            thread_id: threadId,
            checkpoint_ns: ns,
            checkpoint_id: checkpoint.id,
            parent_checkpoint_id: parentId ?? null,
            checkpoint_type: checkpointType,
            checkpoint: Buffer.from(checkpointBytes),
            metadata_type: metadataType,
            metadata: Buffer.from(metadataBytes),
        };
        await this.checkpoints.updateOne(
            { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpoint.id },
            { $set: doc },
            { upsert: true },
        );
        return { configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpoint.id } };
    }

    async putWrites(config: RunnableConfig, writes: PendingWrites, taskId: string, taskPath = ""): Promise<void> {
        const { thread_id: threadId, checkpoint_ns: ns = "", checkpoint_id: checkpointId } = configurable(config) as { thread_id?: string; checkpoint_ns?: string; checkpoint_id?: string };
        if (threadId === undefined) throw new Error('Failed to put writes: the config has no "thread_id" in its "configurable" property.');
        if (checkpointId === undefined) throw new Error('Failed to put writes: the config has no "checkpoint_id" in its "configurable" property.');

        await Promise.all(writes.map(async ([channel, value], position) => {
            const special = SPECIAL_WRITE_INDEX[channel];
            const idx = special ?? position;
            const [valueType, valueBytes] = await this.serde.dumpsTyped(value);
            const doc: WriteDoc = {
                thread_id: threadId,
                checkpoint_ns: ns,
                checkpoint_id: checkpointId,
                task_id: taskId,
                task_path: taskPath,
                idx,
                channel,
                value_type: valueType,
                value: Buffer.from(valueBytes),
            };
            const key = { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: checkpointId, task_id: taskId, idx };
            // Ordinary writes are write-once (a replayed task must not duplicate them); special ones overwrite.
            await this.writes.updateOne(key, special === undefined ? { $setOnInsert: doc } : { $set: doc }, { upsert: true });
        }));
    }

    async deleteThread(threadId: string): Promise<void> {
        await this.checkpoints.deleteMany({ thread_id: threadId });
        await this.writes.deleteMany({ thread_id: threadId });
    }
}
