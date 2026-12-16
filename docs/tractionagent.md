# Traction Agent: Spec (TypeScript / Node.js)

Six independent tools. Each takes its own input and returns its own output. Failures are isolated: a failed tool returns `null` plus an entry in `errors`.

## LLM

Only the **Revenue** tool uses an LLM. Use only this import, nothing else:

```typescript
import { createGeminiModel, DEFAULT_GEMINI_MODEL } from "../../services/gemini";
```

Read `services/gemini` first to see the factory's arguments and what it returns. Use `DEFAULT_GEMINI_MODEL` as the model name. Confirm the returned model supports structured output (`withStructuredOutput`). If it doesn't, prompt for JSON and validate it with `zod`.

## Env

All keys are loaded from the `.env` file at startup (`node --env-file=.env` or `dotenv`). Keys are never passed in the request.

| Var | Purpose | Cost |
|---|---|---|
| `SIMILARWEB_API_KEY` | Similarweb REST API key (Traffic tool) | Paid |
| `SEARXNG_URL` | Self-hosted SearXNG (Docker) | Free |

## Request

```json
{
  "company": "Acme",
  "domain": "acme.com",
  "playPackage": "com.acme.app",
  "keyword": "privacy",
  "country": "us",
  "claimed": {
    "monthlyWebTraffic": 120000,
    "foundedYear": 2019,
    "linkedin": { "followers": 5400, "employees": "11-50" }
  },
  "docs": ["pitch.pdf"]
}
```

| Field | Used by |
|---|---|
| `docs` | Revenue |
| `domain`, `claimed.monthlyWebTraffic` | Traffic |
| `playPackage`, `keyword`, `country` | App Ranking |
| `claimed.linkedin` | LinkedIn |
| `domain`, `claimed.foundedYear` | Internet Archive |
| `keyword`, `domain` | SearXNG |

No tool asks the company for access to its own analytics. Everything the agent measures comes from independent sources.

## Response

```json
{
  "revenue": { "value": 480000, "currency": "USD", "period": "FY25", "source": "pitch.pdf p.7", "trust": "claimed" },
  "traffic": {
    "claimed": 120000,
    "estimate": {
      "source": "similarweb",
      "status": "ok",
      "monthsUsed": 3,
      "monthlyVisits": 84000,
      "last12Months": [{ "month": "2026-11", "visits": 86000 }],
      "trust": "measured"
    },
    "verdict": "mismatch"
  },
  "appRanking":       { "rank": 23, "keyword": "privacy", "country": "us", "checkedAt": "2026-12-15", "trust": "measured" },
  "linkedinInsights": { "followers": 5400, "employees": "11-50", "trust": "claimed" },
  "internetArchive":  { "firstSnapshot": "2019-03-12", "ageYears": 7.8 },
  "searxng":          { "position": 4, "query": "privacy", "found": true },
  "flags": ["traffic_mismatch"],
  "errors": [{ "tool": "linkedinInsights", "reason": "no linkedin data" }]
}
```

Rules:
- A failed tool returns `null` for its field, and the reason goes in `errors`.
- Each tool has a 20s timeout.
- `flags` come from the cross-checks below.

## Tools

### 1. Revenue
- **Receives:** PDF paths (pitch deck, financials)
- **Working:** Extract the text per page, then the LLM pulls the latest annual revenue with a page citation. It must not guess and returns `null` if no figure is found.
- **Returns:** `{ value, currency, period, source, trust: "claimed" }`
- **Libs:** `pdf-parse`, the Gemini import above, `zod`
- **Caveat:** It is the company's own claim and isn't verified.

### 2. Traffic

One independent source: **Similarweb**. No founder-supplied data (no GA4, no CSV, no Search Console, no OAuth token). One source, one status, one verdict. There is no fallback to another source.

**Tool definition**

| Item | Value |
|---|---|
| Name | `traffic_check` |
| Description | Estimates a domain's monthly web visits from Similarweb and compares them to the company's claimed traffic. Returns a verdict and flags. Estimates are `measured`, not `verified`. |
| Timeout | 20s |
| Never throws for expected failures | Returns status `failed` with a `reason`. The orchestrator only sets `traffic: null` if the tool throws. |

**Input (validated with `zod`)**

| Field | Type | Required | Notes |
|---|---|---|---|
| `domain` | string (min 3 chars) | yes | Normalized before use: lowercase, strip protocol, strip `www.`, strip path. |
| `claimedMonthlyTraffic` | positive number | no | Monthly visits the company claims. |

**Output (validated with `zod`)**

| Field | Type | Notes |
|---|---|---|
| `claimed` | number or null | Echo of the claim. |
| `estimate.source` | `"similarweb"` | Constant. |
| `estimate.status` | `ok` / `skipped` / `failed` | See below. |
| `estimate.reason` | string, optional | Set on `failed`, `skipped`, or a clean "no data". |
| `estimate.monthsUsed` | number | Months averaged (up to 3). |
| `estimate.monthlyVisits` | number or null | Average of the last 3 full months. |
| `estimate.last12Months` | `{ month, visits }[]` | Oldest first. |
| `estimate.trust` | `"measured"` | Never `verified`. |
| `verdict` | enum | `no_claim`, `mismatch`, `consistent`, `implausible`, `unverifiable`. |
| `flags` | string[] | From the verdict table. |

**Working**
1. Read `SIMILARWEB_API_KEY` from env. If missing, status `skipped`.
2. Call Similarweb's total-traffic-and-engagement visits endpoint for the domain: world, monthly granularity, last 12 **full** months. The current partial month is excluded.
3. On a 429, retry once after 1s.
4. Validate the response shape with `zod`. An unexpected shape is `failed`.
5. Sort months oldest first. `monthlyVisits` is the average of the last 3 full months. If fewer than 3 exist, use what exists and report it in `monthsUsed`.
6. Compute the verdict.

**Status values**

| Status | Meaning |
|---|---|
| `ok` | Call worked. Data returned, or a clean "no data for this domain" answer. A "no data" answer is data, not an error. |
| `skipped` | No API key or no domain. No call was made. |
| `failed` | Auth error, rate limit after retry, 5xx, parse error, timeout or network error. `reason` holds the error. Never treated as "no data". |

**Verdict.** Rules are checked in order. The first match wins.

| # | Condition | Verdict | Flag |
|---|---|---|---|
| 1 | `claimed` is missing | `no_claim` | none |
| 2 | status `ok`, data present, `claimed` > 2× `monthlyVisits` | `mismatch` | `traffic_mismatch` |
| 3 | status `ok`, data present, `claimed` ≤ 2× `monthlyVisits` | `consistent` | none |
| 4 | status `ok`, no data for the domain, `claimed` ≥ 100k | `implausible` | `traffic_implausible` |
| 5 | Anything else (failed, skipped, or no data with a small claim) | `unverifiable` | none |

- The 2× ratio is looser than a first-party check would use, because third-party estimates carry real error. Both the 2× ratio and the 100k threshold are heuristics and are configurable.
- `unverifiable` is not a pass. It means the agent couldn't check.

**Libs:** `zod`, native `fetch`

**Caveats**
- These are modeled estimates, not exact counts. They are weakest for small sites.
- Similarweb counts *visits*, which are not identical to GA4 *sessions*.
- Flags catch large exaggerations, not small ones.
- Paid dependency. Confirm the exact endpoint, parameters, plan limits and the status code used for "no data for domain" against Similarweb's current docs before shipping.

### 3. App Ranking (Play Store)
- **Receives:** `playPackage`, `keyword`, `country`
- **Working:** Search the keyword (up to 250 results) and find the app's index. Store the keyword and date with the result.
- **Returns:** `{ rank | null, keyword, country, checkedAt, trust: "measured" }`
- **Libs:** `google-play-scraper`
- **Caveat:** There is no official ranking API. This is scraping and breaks when Google changes its markup. Position varies by user and location, and the rank is capped at the 250 results fetched.

### 4. LinkedIn Insights
- **Receives:** Followers and headcount range, supplied by the user or a licensed data vendor
- **Working:** Validate with `zod` and pass through.
- **Returns:** `{ followers, employees, trust: "claimed" }`
- **Libs:** `zod`
- **Caveat:** Scraping LinkedIn violates its ToS and gets blocked. The official API needs partner approval. Do not scrape.

### 5. Internet Archive (domain age)
- **Receives:** `domain`
- **Working:** Call `https://web.archive.org/cdx/search/cdx?url=<domain>&limit=1&output=json&fl=timestamp`. Results are sorted oldest first, so row 1 is the first snapshot. Age = today minus that date. If there are no rows, return nulls.
- **Returns:** `{ firstSnapshot, ageYears }`
- **Libs:** Native `fetch` (Node 18+)
- **Caveat:** It gives the domain's web age, not the incorporation date. A boolean can't prove age, so return the date.

### 6. SearXNG (search rank)
- **Receives:** `keyword`, `domain`
- **Working:** Query the Docker instance at `${SEARXNG_URL}/search?q=<keyword>&format=json&pageno=N` for pages 1 to 3. Count results in order and return the first position whose hostname matches the domain (strip `www.`).
- **Returns:** `{ position | null, query, found }`
- **Libs:** Native `fetch`, SearXNG in Docker
- **Caveat:** SearXNG aggregates several engines, so this approximates Google and isn't an exact Google rank. Results can change between runs.

#### SearXNG Docker setup

1. Create `searxng/settings.yml`:

```yaml
use_default_settings: true
server:
  secret_key: "replace-with-random-string"
  limiter: false          # otherwise API calls get blocked with 403
search:
  formats:
    - html
    - json                # JSON is off by default
```

2. Run it:

```bash
docker run -d --name searxng -p 8080:8080 \
  -v "$(pwd)/searxng:/etc/searxng" \
  searxng/searxng
```

3. Set `SEARXNG_URL=http://localhost:8080` in the agent's env.
4. Test: `curl "http://localhost:8080/search?q=test&format=json"` should return JSON. A 403 means `json` isn't enabled or the limiter is on.

Keep the instance private. With the limiter off, it shouldn't be exposed publicly.

## Flags

| Flag | Set when |
|---|---|
| `traffic_mismatch` | Traffic verdict is `mismatch` |
| `traffic_implausible` | Traffic verdict is `implausible` |
| `age_mismatch` | Claimed company age is over 3 years but the first Wayback snapshot is under 1 year old |

## Trust levels

| Level | Tools |
|---|---|
| verified | Internet Archive (domain age only) |
| measured | Traffic estimate (Similarweb), App Ranking, SearXNG |
| claimed | Revenue, LinkedIn, the claimed traffic number |

Never present `claimed` or `measured` data as verified.

## Libraries

`pdf-parse`, `google-play-scraper`, `zod`, plus the Gemini import above. Native `fetch` handles Similarweb, Archive and SearXNG.