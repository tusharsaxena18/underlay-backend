// src\tests\aiVisibility\fakeDb.ts
// Just enough of the MongoDB driver for the store and checkpointer: equality filters, upserts, find, delete.
import type { Db } from "mongodb";

type Doc = Record<string, unknown>;

const matches = (doc: Doc, filter: Doc): boolean => Object.entries(filter).every(([key, value]) => doc[key] === value);

class FakeCollection {
    readonly docs: Doc[] = [];

    async createIndex(): Promise<string> {
        return "index";
    }

    async findOne(filter: Doc): Promise<Doc | null> {
        const found = this.docs.find((doc) => matches(doc, filter));
        return found ? { ...found } : null;
    }

    find(filter: Doc) {
        return { toArray: async (): Promise<Doc[]> => this.docs.filter((doc) => matches(doc, filter)).map((doc) => ({ ...doc })) };
    }

    async updateOne(filter: Doc, update: { $set?: Doc; $setOnInsert?: Doc }, options: { upsert?: boolean } = {}): Promise<void> {
        const existing = this.docs.find((doc) => matches(doc, filter));
        if (existing) {
            Object.assign(existing, update.$set ?? {});
            return;
        }
        if (options.upsert) this.docs.push({ ...filter, ...(update.$setOnInsert ?? {}), ...(update.$set ?? {}) });
    }

    async deleteMany(filter: Doc): Promise<void> {
        for (let i = this.docs.length - 1; i >= 0; i -= 1) if (matches(this.docs[i] as Doc, filter)) this.docs.splice(i, 1);
    }
}

export class FakeDb {
    private readonly collections = new Map<string, FakeCollection>();

    collection(name: string): FakeCollection {
        let collection = this.collections.get(name);
        if (!collection) {
            collection = new FakeCollection();
            this.collections.set(name, collection);
        }
        return collection;
    }

    asDb(): Db {
        return this as unknown as Db;
    }
}
