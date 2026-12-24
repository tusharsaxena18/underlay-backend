// src\agents\founderDna\connectors\searxng.ts
// Moved to src/services/search so every agent shares one client.
export { createSearXngConnector, isCitableUrl, searXngFromEnv } from "../../../services/search/searxng";
