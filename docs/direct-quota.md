# Direct Gemini Apps quota

Developer note from the initial implementation (2026-12-21). The service has since read real subscription quotas with this adapter; `.\direct-check.cmd --check` shows them.

## Interface and scope

`await observe_usage(client)` accepts the application's own authenticated, running `gemini_webapi.GeminiClient` (including subclasses) and returns both Apps compute windows, in 5-hour then weekly order. `remainingPercent` is calculated from the server's fraction used. `resetAt`, when supplied, is UTC ISO 8601. The explicit overage AI credits preference is inverted into `paidFallbackDisabled`; absent or non-boolean values remain `null`. Timestamps are epoch milliseconds, with a 15-second validity period. There is no local usage estimate or cache fallback. The caller must confirm its own session during normal SDK authentication and keep it open during observation. An unavailable session, rejected request, unsupported version, or incomplete/malformed response raises `UsageUnavailable` with a fixed message.

## Evidence and implementation choice (2026-12-21)

- Gemini-API 2.1.1 (`gemini-webapi`, AGPL-3.0) was inspected from the locally cached published package. `GeminiClient._fetch_usage_info()` already uses `GRPC.GET_USAGE_INFO` (`jSf9Qc`), an empty payload, and `/usage`. Its implementation identifies metric types 1 and 2 as the 5-hour and weekly compute pools, type 3 as AI credits, the metric's second field as the used fraction, and the response's third field as the overage AI credits preference. Its `usage_info` property is a stored snapshot without observation time.
- CodexBar PR #4535 (merged October 16, 2026; repository MIT) establishes the separate Gemini Apps web quota source; commit `85f2b44` specifically corrects the interpretation of `percentageUsed` as a fraction. The Apps windows differ from Gemini CLI quota. See https://github.com/steipete/CodexBar/pull/4535/files.
- SelectorsHub Gemini Usage Meter documents the Apps compute windows and used-percentage semantics, including separate per-feature limits for some accounts. It documents another RPC for the in-chat meter. No license grant was visible in the repository, so its code is not reused. See https://github.com/SelectorsHub/Gemini-Usage-Meter.
- The current package's transport decorator retries API errors after closing the session and may initialize again. For this read-only operation, the adapter checks SDK account availability and live-session state explicitly, calls only the existing SDK batch transport's undecorated single-attempt function, disables close-on-error and redirects, and uses the SDK response frame decoder. The adapter implements its own narrow response projection and handles rejected/missing data with a fixed error. This avoids adding login, generation, cookie handling, new RPC discovery, or retries. It relies on private SDK interfaces, so it is version-pinned and must be reviewed before an SDK upgrade.

The project contains independently written adapter and synthetic test data, with Gemini-API left as a separately installed dependency under its original AGPL license. This work is for local personal use; no upstream source is bundled, and distribution licensing would require separate review.

## Verification

From the repository root, run `uv run --offline --no-project --python 3.13 --with gemini-webapi==2.1.1 python -B -m unittest direct.test_quota -v`. The tests construct the actual SDK client without initialization and replace only its HTTP transport with fixed, synthetic response samples. They exercise real SDK request serialization and response framing, quota direction, optional reset and preference, failure and session guards, and redacted exceptions. No account files or real authentication are used. The current Google server response and real user's quota remain to be verified during authorized application acceptance.
