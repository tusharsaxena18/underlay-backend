// src\tests\aiVisibility\persistence.test.ts
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
import test from "node:test";
import { emptyCheckpoint, type CheckpointMetadata } from "@langchain/langgraph";
import { resumeVisibilityAudit, runVisibilityAudit } from "../../agents/aiVisibility/aiVisibilityAgent";
import { MongoCheckpointSaver } from "../../services/persistence/mongoCheckpointSaver";
import {
    FileVisibilityStore,
    InMemoryVisibilityStore,
    MongoVisibilityStore,
    deriveStartupId,
    type VisibilityStore,
} from "../../services/persistence/visibilityStore";
import type { CallLogEntry } from "../../types/aiVisibility";
import { runStoreContract } from "./storeContract";
import { FakeDb } from "./fakeDb";
import { auditOptions, FULL_INPUT, fakeProvider, noEscalation } from "./harness";

// The same contract runs against every backend, so they cannot drift apart.
test("in-memory store satisfies the store contract", async () => runStoreContract(new InMemoryVisibilityStore()));
test("MongoDB store satisfies the store contract (against an in-memory driver double)", async () => runStoreContract(new MongoVisibilityStore(new FakeDb().asDb())));
test("file store satisfies the store contract", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vis-store-"));
    await runStoreContract(new FileVisibilityStore(dir));
    await fs.rm(dir, { recursive: true, force: true });
});

test("the file store never writes outside its directory, whatever the ids contain", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vis-safe-"));
    const store = new FileVisibilityStore(path.join(dir, "inside"));
    const entry: CallLogEntry = { ts: "2026-12-15T00:00:00.000Z", kind: "node", run_id: "x", detail: {} };
    await store.saveTrace("../../escape", [entry]);
    assert.deepEqual(await fs.readdir(dir), ["inside"]);
    assert.equal((await store.getTrace("../../escape"))?.length, 1);
    await fs.rm(dir, { recursive: true, force: true });
});

test("startup ids are derived consistently", () => {
    assert.equal(deriveStartupId("  Ledgerly, Inc. "), "ledgerly_inc");
});

// ---- the MongoDB checkpointer ----

const metadata = (step: number): CheckpointMetadata => ({ source: "loop", step, parents: {} }) as CheckpointMetadata;

test("the MongoDB checkpointer stores checkpoints, parents, metadata and pending writes like MemorySaver", async () => {
    const saver = new MongoCheckpointSaver(new FakeDb().asDb());
    await saver.ensureIndexes();
    const root = { configurable: { thread_id: "t1", checkpoint_ns: "" } };

    const first = emptyCheckpoint();
    const savedFirst = await saver.put(root, first, metadata(0));
    assert.equal(savedFirst.configurable?.checkpoint_id, first.id);

    const second = { ...emptyCheckpoint(), id: `${first.id}~` };
    const savedSecond = await saver.put(savedFirst, second, metadata(1));

    const latest = await saver.getTuple(root);
    assert.equal(latest?.checkpoint.id, second.id, "the latest checkpoint is returned when no id is given");
    assert.equal(latest?.metadata?.step, 1);
    assert.equal(latest?.parentConfig?.configurable?.checkpoint_id, first.id);

    await saver.putWrites(savedSecond, [["notes", { a: 1 }], ["other", "x"]], "task-1", "path-a");
    await saver.putWrites(savedSecond, [["notes", { a: 999 }]], "task-1", "path-a");
    const withWrites = await saver.getTuple(savedSecond);
    assert.deepEqual(withWrites?.pendingWrites, [["task-1", "notes", { a: 1 }], ["task-1", "other", "x"]], "ordinary writes are write-once");

    const all: string[] = [];
    for await (const tuple of saver.list(root)) all.push(tuple.checkpoint.id);
    assert.deepEqual(all, [second.id, first.id]);
    const limited: string[] = [];
    for await (const tuple of saver.list(root, { limit: 1 })) limited.push(tuple.checkpoint.id);
    assert.deepEqual(limited, [second.id]);
    const older: string[] = [];
    for await (const tuple of saver.list(root, { before: savedSecond })) older.push(tuple.checkpoint.id);
    assert.deepEqual(older, [first.id]);

    await saver.deleteThread("t1");
    assert.equal(await saver.getTuple(root), undefined);
});

test("checkpoints of different threads never mix", async () => {
    const saver = new MongoCheckpointSaver(new FakeDb().asDb());
    const a = await saver.put({ configurable: { thread_id: "a", checkpoint_ns: "" } }, emptyCheckpoint(), metadata(0));
    await saver.put({ configurable: { thread_id: "b", checkpoint_ns: "" } }, { ...emptyCheckpoint(), id: "zzz" }, metadata(0));
    assert.equal((await saver.getTuple({ configurable: { thread_id: "a" } }))?.checkpoint.id, a.configurable?.checkpoint_id);
    await saver.deleteThread("a");
    assert.ok(await saver.getTuple({ configurable: { thread_id: "b" } }));
});

test("a run that crashes can be resumed from the MongoDB checkpointer without repeating model calls", async () => {
    const db = new FakeDb().asDb();
    const checkpointer = new MongoCheckpointSaver(db);
    const store: VisibilityStore = new MongoVisibilityStore(db);
    const provider = fakeProvider("gemini");
    const base = { store, providers: [provider], checkpointer, runId: "run_mongo_resume", escalate: async () => noEscalation };

    const crashed = await runVisibilityAudit(FULL_INPUT, auditOptions({ ...base, overrides: { buildSourceTrace: async () => { throw new Error("crash"); } } }));
    assert.equal(crashed.status, "failed");
    const calls = provider.calls.length;
    assert.ok(calls > 0);

    const resumed = await resumeVisibilityAudit("run_mongo_resume", auditOptions(base));
    assert.notEqual(resumed.status, "failed", resumed.limitations.join(" | "));
    assert.equal(provider.calls.length, calls);
    assert.ok(await store.getTrace("run_mongo_resume"), "the resumed run's trace was stored");
    const stored = await store.getLatestRun("ledgerly");
    assert.equal(stored?.run_id, "run_mongo_resume");
});

