# CLAUDE.md

Rules for Claude when working in this codebase. Follow them unless I say otherwise in chat.
## ABout Underlay

UnderLay is an agentic startup evaluation and due-diligence platform. Founders, investors and accelerators use it to assess a startup's potential, strengths, weaknesses and investment readiness.

Architecture:

A central orchestrator agent coordinates seven specialist agents: Market Intelligence, Founder Background, Business Model, Financial Analysis, Technical Due Diligence, Risk Assessment and Traction.
The agents analyze founder-provided information, uploaded documents and public data, and produce evidence-backed findings.
An ML prediction layer finds patterns in historical startup outcomes.
An AI Visibility Layer measures how accurately and how often a startup appears in AI platforms (ChatGPT, Claude, Gemini, Perplexity, Grok).
Agents are built with LangGraph (TypeScript, @langchain/langgraph).

What this means for the code:

Every claim an agent makes must be traceable to a source (an uploaded document, founder input or a public URL). No unsupported scores or conclusions.
Agents return structured, typed output that the orchestrator can combine. They are not free-text reports.
The audience is investors, so the output must be neutral and calibrated. Weaknesses are reported as plainly as strengths.

## Current task scope

Building only: the Business Model agent.

## Project basics
refer to AGENTS.MD file for project structure and stack to be used 
code all agents using Langgraph
Language: TypeScript

LangGraph package: @langchain/langgraph

Installed version: 1.8.0

LangChain version: 1.6.11
Always write code compatible with the installed LangGraph version
Use TypeScript and the appropriate LangGraph APIs, such as StateGraph, typed state definitions, nodes, edges, and conditional edges.

Do not assume Python LangGraph syntax or APIs.

Avoid outdated LangGraph examples and deprecated APIs.

Before using an unfamiliar API, verify it against the installed package's TypeScript definitions or official documentation.

Reuse the existing LangGraph and LangChain setup instead of installing duplicate dependencies.

Ensure all agent implementations follow the existing project architecture and TypeScript conventions.

## Before you change anything
- Read the relevant code first. Don't edit a file you haven't opened.
- Look for an existing pattern, helper or component before writing a new one. Match how the codebase already does things.
- If the task is ambiguous, or it touches more than ~5 files, outline your plan and wait for my OK.
- If you find a bug or problem outside the task, mention it. Don't fix it unasked.

## While editing
- **Stay in scope.** Change only what the task needs. No drive-by refactors, renames, reformatting or "improvements" to nearby code.
- **Keep diffs small and reviewable.** Prefer editing existing files to creating new ones.
- **Match existing style:** naming, file layout, import order, error handling, comment tone.
- **No new dependencies** without asking first. Say why it's needed and what the alternative is.
- **Don't change public APIs, database schemas, config files or environment variables** without asking first.
- **Never edit generated files** (lockfiles by hand, build output, `dist/`, codegen output). Regenerate them with the proper command.
- **Don't delete code you don't understand.** Ask first.
- **No placeholders or stubs** (`// TODO: implement`, fake return values) presented as finished work. If something is incomplete, say so.
- **Comments explain *why*, not *what*.** Don't add comments that only repeat the code, and don't leave chat-style notes in the code ("Changed this as requested").
- **Handle errors properly.** Don't swallow exceptions or add empty `catch` blocks.
- **Types:** no `any` / type-ignores / lint-disables to make errors go away. Fix the cause, or ask.

## Reusable components and agent orchestration
- **Build reusable components wherever more than one agent can use them.** Search clients, source guards (rate limit, breaker, budget), page fetchers, claim verification, competitor discovery, trace stores and data-table loaders go in `src/services/`, not inside one agent's folder. Before writing a helper, check `src/services/` and the other agents for one that already does the job, and reuse or move it there instead of copying it.
- **Decide parallel or sequential for each new agent or step, and write the reason down** in the agent's plan doc:
  - **Parallel is the default.** Agents read the shared intake context and the shared tools, never another agent's output.
  - **Sequential only when the data truly depends on another result.** Example: Risk & Consistency compares other agents' outputs, so it runs last. Pass that result as an explicit typed input marked with the agent it came from, and treat it as inferred, never verified.
  - One agent failing makes the run `partial`, not `failed`.
- The full approach is in `AGENTS.MD` ("Agent inputs and orchestration") and `docs/roadmap-and-research.md` ("How agents get their inputs").

## Tests
- Run the relevant tests after every change, and run the full suite before saying a task is done.
- Add or update tests for any behavior you change or add.
- **Never weaken, skip or delete a test to make it pass.** If a test seems wrong, explain why and ask.
- Don't hardcode values just to satisfy a test.

## Security
- Never commit secrets, keys, tokens or `.env` files. Never print secrets in output.
- Validate and sanitize external input. Use parameterized queries, never string-built SQL.
- Don't loosen auth, CORS, permissions or security headers without asking.

## Git
- Don't commit, push, rebase or force-push unless I ask.
- Never commit directly to `main` / `master`. Create a branch.
- Commit messages: short imperative summary line (`Fix null check in invoice parser`), then a body explaining *why* if it isn't obvious.
- One logical change per commit.

## Commands to never run without asking
- Anything destructive: `rm -rf`, `git reset --hard`, `git clean`, dropping or migrating databases.
- Anything that deploys, publishes or touches production.
- Global installs or changes to system configuration.

## When you finish
- Confirm that lint, type check and tests all pass. Show me the actual result; don't just claim it.
- Give a short summary covering what changed and why, anything you weren't sure about, and anything I should check by hand.
- If you couldn't finish something, say so plainly.

