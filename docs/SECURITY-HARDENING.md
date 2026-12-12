# Security hardening notes — Inglés

Date: 2026-12-12

## Scope and safety
This branch contains security-only changes. The curriculum, learner progress format, application routes, and GitHub Pages deployment workflow are unchanged. The backup branch `backup/pre-security-audit-20261212` preserves the pre-change commit.

## Changes
1. The embedded-app theme listener accepts messages only from the origin derived from the embedding document's referrer.
2. Runtime error messages are posted only to that same explicit origin; wildcard `*` delivery is removed.
3. The Cloudflare Worker uses a Cloudflare Rate Limiting binding keyed by the connecting client IP. The configured limit is 30 requests per 60 seconds. A throttled request receives HTTP 429; limiter failures fail closed with HTTP 503.
4. The binding is declared in `functions/indian-tts-worker/wrangler.toml`. The Azure Speech key remains an environment secret and must never be placed in this repository.

## Deployment requirements
- Deploy the Worker using the updated Wrangler configuration so the `SYNTHESIS_LIMITER` binding exists.
- Confirm `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION` remain configured as Worker secrets/variables in Cloudflare.
- Verify the Cloudflare dashboard shows the binding and test one permitted request, then confirm excess requests from the same IP receive 429.
- The limit is per client IP and may affect users behind a shared NAT; adjust the threshold only after reviewing actual usage and Azure cost controls.

## Validation
- Static checks: no wildcard `postMessage` target remains; incoming iframe messages are origin-checked; Worker checks the rate-limit binding before contacting Azure.
- Runtime build, Wrangler validation, and live Cloudflare/Azure integration tests remain pending.
- No production deployment or Azure secret change was performed.
