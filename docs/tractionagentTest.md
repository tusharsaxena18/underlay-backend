# Traction Agent: Test Implementation Spec

You are implementing tests for the Traction Agent (TypeScript / Node.js). The agent spec is in the project docs. This file says which tests to write and what each must assert. Do not add tests beyond this list.

## Ground rules

- Runner: `node:test` with `node:assert/strict`. Use `describe` and `it`. No Vitest, no Jest.
- Before writing anything, read the real source: tool function names, signatures, and `services/gemini`. Adapt names below to what exists. Do not invent exports.
- Run TypeScript the way the repo already does. If there is no setup, use `node --import tsx --test`.
- Two suites, kept separate:
  - `tests/unit/*.test.ts`: no network. Pure logic, validation, stubs where a real call cannot produce the case.
  - `tests/integration/*.integration.test.ts`: real network, real services.
- Add npm scripts: `test` (unit only) and `test:integration` (integration only).
- API keys come from `.env` (`node --env-file=.env`). Never put keys in test files.
- Every integration test must skip itself when its key or service is missing, for example `it("...", { skip: !process.env.SIMILARWEB_API_KEY }, ...)`. A missing key must never fail the suite.
- Integration tests assert shape and stable facts only. Never assert exact visit counts, ranks, or any live number.
- Similarweb is paid. Make at most 3 real Similarweb calls per integration run.
- Stub `fetch` with `mock.method(globalThis, "fetch", ...)` and restore it in `afterEach`.
- Freeze time with `mock.timers.enable({ apis: ["Date"], now })` for date math. Use fake timers for retry and timeout tests.
- Keep tests small and meaningful. If a test would only restate the implementation, do not write it.

## Fixtures

- `tests/fixtures/revenue-found.pdf`: one page that clearly states annual revenue (for example "FY25 revenue: USD 480,000") on a known page number.
- `tests/fixtures/revenue-none.pdf`: a PDF with no revenue figure.
- Generate both with a small script or commit them. Keep them tiny.
- Canned JSON files for SearXNG and Similarweb stub tests, with exact, hand-written result order.

---

# Unit tests (no network)

## U1. Traffic: input and normalization

| Test | Expected |
|---|---|
| Domain `https://www.Acme.com/pricing` | Normalized to `acme.com` before the request is built |
| `SIMILARWEB_API_KEY` unset | Estimate status `skipped`, `fetch` never called |

## U2. Traffic: HTTP behavior (stubbed `fetch`)

| Test | Expected |
|---|---|
| 200 with 12 months, unsorted | `last12Months` sorted oldest first |
| 200 with fewer than 3 months | `monthlyVisits` is the average of what exists, `monthsUsed` matches |
| 200 with 12 months | `monthlyVisits` is the average of the last 3 full months, `monthsUsed: 3`, `trust: "measured"`, `source: "similarweb"` |
| 200 clean "no data for domain" | Status `ok`, `monthlyVisits: null`, `reason` set, not `failed` |
| 401 or 403 | Status `failed` with a reason, one call only, no retry |
| 5xx | Status `failed`, no retry |
| 429 then 200 | Exactly one retry after 1s (fake timers), status `ok` |
| 429 then 429 | Status `failed`, exactly two calls |
| Network error, 20s timeout, or unexpected response shape | Status `failed`, the tool does not throw |
| Request parameters | World, monthly granularity, last 12 full months, current partial month excluded. Include a case with the clock frozen on Jan 1 |

## U3. Traffic: verdict (call the verdict logic directly, first match wins)

| Claimed vs estimate | Expected verdict | Flag |
|---|---|---|
| No claim, even if status is `failed` | `no_claim` | none |
| 200,001 vs 100,000 | `mismatch` | `traffic_mismatch` |
| 200,000 vs 100,000 | `consistent` (inclusive boundary) | none |
| Status `ok`, no data, claim 100,000 | `implausible` | `traffic_implausible` |
| Status `ok`, no data, claim 99,999 | `unverifiable` | none |
| Status `failed` or `skipped`, with a claim | `unverifiable` | none |

## U4. Revenue (stubbed model, because malformed output cannot be triggered on demand)

| Test | Expected |
|---|---|
| Model output missing the page citation | Rejected by `zod`, `revenue: null`, reason in `errors` |
| Model output malformed | Same |
| `docs` empty or absent | `revenue: null`, model is never called |
| PDF path unreadable | `revenue: null`, reason in `errors` |

## U5. LinkedIn Insights

| Test | Expected |
|---|---|
| Valid followers and employees range | Passed through with `trust: "claimed"` |
| `claimed.linkedin` absent | `null`, and `errors` contains `{ tool: "linkedinInsights", reason: "no linkedin data" }` |
| Negative followers or malformed employees range | `zod` failure, handled as a tool failure |
| Any run | `fetch` is never called |

## U6. Internet Archive (stubbed `fetch`, frozen clock)

| Test | Expected |
|---|---|
| Request URL | Contains `url=<domain>`, `limit=1`, `output=json`, `fl=timestamp` |
| Header row plus one data row `20190312...`, clock at 2026-12-15 | `firstSnapshot: "2019-03-12"`, `ageYears` about 7.8 |
| Empty array | `{ firstSnapshot: null, ageYears: null }` |
| Non-200, network error, or timeout | `internetArchive: null`, reason in `errors` |

## U7. SearXNG (stubbed `fetch` with canned JSON)

| Test | Expected |
|---|---|
| Domain at result 4 on page 1 | `position: 4`, `found: true`, no request for page 2 |
| Domain at result 3 on page 2, 10 results per page | `position: 13` |
| Domain absent from pages 1 to 3 | `position: null`, `found: false`, exactly 3 requests |
| Result host `www.acme.com`, domain `acme.com` | Matches |
| Result hosts `notacme.com` and `acme.com.evil.io` | Do not match |
| Request | Keyword is URL-encoded, `format=json`, `pageno` is correct |
| 403 or malformed JSON | `searxng: null`, reason in `errors` |

## U8. App Ranking (stubbed scraper, to check the call arguments)

| Test | Expected |
|---|---|
| Scraper call | Requests at most 250 results |
| Package at index 22 | `rank: 23` (1-based) |
| Scraper throws | `appRanking: null`, reason in `errors` |

## U9. Flags

| Test | Expected |
|---|---|
| Claimed age over 3 years, first snapshot under 1 year old | `age_mismatch` |
| Claimed age exactly 3, or snapshot exactly 1 year old | No flag (strict comparisons) |
| Archive returned no snapshot, or `foundedYear` absent | No `age_mismatch` |
| Multiple triggers at once | All flags present, no duplicates |
| Nothing triggered | `flags: []` |

Claimed age is derived from `foundedYear` and the current year, so freeze the clock.

## U10. Orchestrator (stub the individual tools)

| Test | Expected |
|---|---|
| All tools succeed | Full response shape, `errors: []` |
| One tool throws | Its field is `null`, `errors` has the tool name and reason, all other fields populated |
| One tool exceeds 20s (fake timers) | Its field is `null`, timeout entry in `errors`, other tools unaffected |
| Traffic returns status `failed` | `traffic` is still an object, not `null` |
| Tools run concurrently | Total time is bounded by the slowest tool, not the sum |
| API key included in the request body | Ignored. Keys come from env only |

---

# Integration tests (real network)

Each test skips itself when its key or service is missing.

## I1. Revenue (real Gemini)

| Test | Expected |
|---|---|
| `revenue-found.pdf` | `value`, `currency` and `period` match the fixture. `source` is `<file> p.<n>` with the correct page. `trust: "claimed"` |
| `revenue-none.pdf` | `revenue: null`, no error entry |

## I2. Traffic (real Similarweb, max 3 calls)

| Test | Expected |
|---|---|
| `google.com` | Status `ok`, `trust: "measured"`, up to 12 months sorted oldest first, `monthsUsed: 3`. No exact number assertions |
| Deliberately invalid API key | Status `failed` with a reason, the tool does not throw |
| A domain that cannot have traffic (random unregistered name) | Status `ok`, `monthlyVisits: null`, no error |

If the third case returns something other than a clean "no data" answer, record the real status code in a comment. The spec says to confirm this against Similarweb's current docs.

## I3. App Ranking (real Play Store)

| Test | Expected |
|---|---|
| Keyword `messaging`, package `com.whatsapp` | `rank` is null or an integer from 1 to 250, `checkedAt` is set. If non-null, that is the only rank assertion |
| Fake package name | `rank: null`, no error |

## I4. Internet Archive (real CDX)

| Test | Expected |
|---|---|
| `archive.org` or `google.com` | `firstSnapshot` is a valid date well in the past, `ageYears` over 10 |

## I5. SearXNG (real Docker instance at `SEARXNG_URL`)

| Test | Expected |
|---|---|
| Keyword `wikipedia`, domain `wikipedia.org` | `found: true`, position between 1 and 30 |
| Nonsense keyword (random string) | `found: false`, `position: null` |

## I6. Orchestrator end to end

| Test | Expected |
|---|---|
| One real request with a real domain, a real Play package, a keyword, and the revenue fixture | Response matches the full response schema (validate with `zod`). Nothing throws. Assert shape only, not values |

---

## Open decision (resolve before writing that assertion)

The spec lists Internet Archive as `verified` in the trust table, but the response example has no `trust` field on `internetArchive`. Either add `trust: "verified"` to the output and assert it in U6, or leave it out and write no trust assertion. Ask the owner if unclear.

## Definition of done

- `npm test` runs all unit tests offline and passes.
- `npm run test:integration` runs the integration suite and skips cleanly when keys or services are missing.
- No test asserts live numbers or rankings.
- No test exists outside this list.