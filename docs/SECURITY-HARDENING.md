# Security hardening notes — Inglés

Date: 2026-12-12

## Scope and safety
This branch contains security-only changes. The curriculum, learner progress format, application routes, and GitHub Pages deployment workflow are unchanged. The backup branch `backup/pre-security-audit-20261212` preserves the pre-change commit.

## Changes
1. The embedded-app theme listener accepts messages only from the origin derived from the embedding document's referrer.
2. Runtime error messages are posted only to that same explicit origin; wildcard `*` delivery is removed.
3. The Cloudflare Worker uses a Cloudflare Rate Limiting binding keyed by the connecting client IP: 30 requests per 60 seconds.
4. A SQLite-backed Durable Object (`SpeechQuota`) applies strongly consistent, atomic daily and monthly quotas before Azure is contacted:
   - Per IP: 100 requests and 50,000 characters per UTC day.
   - Global: 3,000 requests and 1,000,000 characters per UTC day.
   - Global: 10,000,000 characters per UTC month.
   - Raw IP addresses are hashed before storage. Daily records are pruned as the day changes.
5. Requests over quota receive HTTP 429. If rate limiting or quota enforcement is unavailable, the Worker fails closed with HTTP 503 and does not contact Azure.
6. `SPEECH_ENABLED=false` is an emergency kill switch that pauses billable synthesis without changing the app or its progress data.
7. The Durable Object binding and SQLite namespace migration are declared in `functions/indian-tts-worker/wrangler.toml`. The Azure Speech key remains an environment secret and must never be placed in this repository.

## Deployment requirements
- Deploy the Worker using the updated Wrangler configuration so both `SYNTHESIS_LIMITER` and `SPEECH_QUOTA` bindings exist and the `SpeechQuota` SQLite namespace is provisioned.
- Confirm `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION` remain configured as Worker secrets/variables in Cloudflare.
- Keep `SPEECH_ENABLED` unset/true for normal operation; set it to `false` to pause synthesis immediately.
- Verify the dashboard shows both bindings. Test permitted requests, the 30/minute rate limit, per-IP daily request/character limits, global daily limits, and monthly global limit. Confirm excess requests receive 429 and that no Azure request is made when quotas are exhausted.
- Configure an Azure Cost Management budget with alerts (for example 50%, 75%, 90%, and 100%) and review Speech resource usage daily during initial rollout. Budget alerts are notifications, not a guaranteed hard spending cap.
- The per-IP limits may affect users behind a shared NAT; adjust only after reviewing real usage. Global quotas are the hard application-level ceiling for billable text characters.

## Validation
- Static source/config checks: no wildcard `postMessage` target remains; incoming iframe messages are origin-checked; rate-limit and Durable Object bindings are declared; per-IP and global daily/monthly quotas are enforced atomically before Azure; quota failures fail closed; emergency kill switch is present.
- Runtime build, Wrangler validation, and live Cloudflare/Azure integration tests remain pending.
- No production deployment or Azure secret change was performed.
