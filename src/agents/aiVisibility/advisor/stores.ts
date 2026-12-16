// Default storage for the advisor's entry points (CLI and HTTP): MongoDB when MONGO_URI is set, otherwise JSON files.
// Uses the application's shared connection from config/dbConn.ts and never opens one of its own.
import { FileAdvisorStore, MongoAdvisorStore, type AdvisorStore } from "../../../services/persistence/advisorStore";
import { FileVisibilityStore, MongoVisibilityStore, type VisibilityStore } from "../../../services/persistence/visibilityStore";

export interface AdvisorStores {
    visibilityStore: VisibilityStore;
    advisorStore: AdvisorStore;
}

export async function createDefaultAdvisorStores(): Promise<AdvisorStores> {
    if (!process.env.MONGO_URI) return { visibilityStore: new FileVisibilityStore(), advisorStore: new FileAdvisorStore() };
    // Imported only when needed: dbConn loads .env as a side effect, which must not happen just by importing the routes.
    const { getDb } = await import("../../../config/dbConn");
    const db = await getDb();
    const advisorStore = new MongoAdvisorStore(db);
    await advisorStore.ensureIndexes();
    return { visibilityStore: new MongoVisibilityStore(db), advisorStore };
}
