# Underlay Backend — Conventions Reference

## Stack
- **Runtime**: Node.js, TypeScript 5.9
- **API**: Express 5
- **DB**: MongoDB via Mongoose 9 + Typegoose 13
- **AI**: LangChain.js 1.5, LangGraph (`@langchain/langgraph` 1.8)
- **Validation**: zod
- **Env**: dotenv (loaded at entry point)

## Project Structure
```
src/
├── agents/           # LangGraph agents (one folder per agent)
│   ├── businessModel/
│   └── traction/
├── config/           # Infrastructure setup (dbConn.ts)
├── routes/           # Express route definitions
├── services/         # Business logic, model factories (gemini.ts)
├── tests/            # Test files (mirror agents/ structure)
├── types/            # Shared zod schemas + TS types (schema.ts, traction.ts)
└── server.ts         # Entry point
```

## Key Conventions

### 1. Database
- Single connection in `config/dbConn.ts` — never create new connections in services/routes/agents
- Models via Typegoose; if models grow, create `src/models/`

### 2. Environment Variables
- Loaded once at entry point (`server.ts`)
- Access via `process.env.VAR_NAME`
- Never hardcode secrets/API keys
- `.env` = local (gitignored), `.env.example` = documented required vars

### 3. LLM Usage (Gemini)
- **Only** use `createGeminiModel()` and `DEFAULT_GEMINI_MODEL` from `services/gemini.ts`
- Supports `withStructuredOutput(schema)` for typed responses
- Use `invokeStructured(model, zodSchema, name, content, options)` from `agents/businessModel/tools/structuredLlm.ts`

### 4. LangGraph Agents
- **State**: `Annotation.Root({ ... })` with `lastValue` reducer pattern
- **Nodes**: Pure async functions `(state) => Promise<Update>`
- **Edges**: `START → validateInput → [parallel tools] → computeFlags → assembleOutput → END`
- **Parallel execution**: Conditional edge returning array of node names
- **Entry point**: `run<Name>Agent(rawInput, options)` — always returns schema-valid output

### 5. Tool Pattern
Each tool in `agents/<name>/tools/`:
- Exports pure functions (testable, injectable `now = Date.now` for time)
- Handles own errors, returns `null` + error object on failure
- 20s timeout via `AbortController` for external calls
- Retry logic where appropriate (e.g., 429 once after 1s)

### 6. Types & Validation
- All types in `src/types/` — check before creating new
- zod schemas as source of truth; infer TS types via `z.infer<typeof Schema>`
- Input validated at graph entry (`validateInput` node)
- Output validated before return (`TractionOutputSchema.parse()`)

### 7. Error Handling
- Tools never throw — return `{ field: null, errors: [{ tool, reason }] }`
- Graph catches unexpected errors in entry point, returns valid output with `errors` array
- `fatalError` in state skips tool execution, goes straight to output

### 8. Testing
- **Runner**: `node --require dotenv/config --require ts-node/register --test`
- **Unit tests**: `src/tests/<agent>/*.test.ts` (offline, stubbed)
- **Integration tests**: `src/tests/<agent>/*.integration.test.ts` (real APIs, skipped if keys missing)
- **Fixtures**: `src/tests/<agent>/fixtures/` for sample data

### 9. Code Quality
- Small focused functions, explicit types, early validation
- No `any`, no dead code, no unused imports
- Comments for *why*, not *what*
- Follow existing patterns — don't introduce new style for single feature

### 10. Adding New Agents
1. Create `src/agents/<name>/` with `tools/` + `<name>Agent.ts`
2. Add types to `src/types/` (or new file there)
3. Create tests mirroring structure in `src/tests/<name>/`
4. Add npm scripts in `package.json` (e.g., `test:<name>-unit`, `test:<name>-integration`)
5. Wire into orchestrator/routes if needed

## Current Agents
| Agent | Entry Point | Tools |
|-------|-------------|-------|
| Business Model | `runBusinessModelAgent` | pitch deck analysis |
| Traction | `runTractionAgent` | revenue, traffic, appRanking, linkedin, internetArchive, searxng |
| Founder DNA | `runFounderDnaAgent` | identity gate, LinkedIn via Apify, SearXNG web/news, claim cross-reference, timeline gaps, adverse news, archetype |

## Scripts
```bash
npm run test:traction-unit        # Unit tests
npm run test:traction-integration # Integration tests (needs API keys)
npm run dev                       # Dev server (ts-node)
npm run build                     # tsc compile
```