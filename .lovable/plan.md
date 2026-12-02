# Shared video analysis cache

## Outcome
Reuse completed study analysis for the same YouTube video across signed-in students, avoiding repeated transcript retrieval and AI generation.

## Build
- Add a private shared cache keyed by canonical YouTube video ID; store reusable study materials only, not account-specific progress.
- Check the cache before transcript and AI work; let one request generate while others wait, recover abandoned work, and cache only successful results.
- Continue creating a separate history entry for each requesting student so existing history and quiz-score behavior remains unchanged.
- Verify cache hits, concurrent requests, stale claims, and failed-generation recovery; inspect the deployed preview diagnostics.

## Technical details
Use a service-role-only database table with row-level security enabled. Keep cache reads and writes inside the authenticated analysis function; do not expose shared cache rows directly to browser clients.