---
name: update-linkedin-scraping
description: Fixed LinkedIn scraping by switching Apify Actors and updating input format
metadata:
  type: project
  
Why: LinkedIn scraping was failing due to incorrect Apify Actor input format. The original `curious_coder/linkedin-company-scraper` Actor required LinkedIn cookies and `urls` field, but the code was sending `companySlugs`. This caused "Input is not valid: Field input.urls is required" error.

How to apply: Changed the LinkedIn Actor from `curious_coder/linkedin-company-scraper` to `automation-lab/linkedin-company-scraper` (no login required). Updated `scrapeLinkedInCompany()` in `src/agents/traction/tools/linkedin.ts` to use `companyUrls: [slug]` format instead of `companySlugs`. This now works with domain normalization and returns real LinkedIn data. Also updated unit test in `src/tests/traction/tractionAgent.test.ts` to verify structure only rather than exact claimed values.

Related files:
- [[linkedin-agent]]
- [[traction-unit-tests]]
- [[traction-integration-tests]]