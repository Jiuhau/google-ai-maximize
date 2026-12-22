# Gemini Deep Research candidate adapter

本页只讲网页账号（BrowserSkill 操作网页）。订阅直连账号见[对应说明](direct-research.md)。

The adapter follows the native plan → review/revise → start → observe → retrieve sequence described in the project specifications and HanaokaYuzu/Gemini-API v2.0.0 public workflow description. No AGPL source was imported. The MIT reference YorkOrz/gemini-web2api identified in the selection report has no Deep Research implementation. This module is independently implemented against the existing BrowserSkill session and DOM inspection boundary.

## Operation and activation

The exported operations are candidate handlers for `plan`, `revisePlan`, `confirmPlan`, `status`, `get`, `cancel` and `export`. The native research DOM contract has **not been verified on Gemini Apps**. The selectors in `research-page.js` are deliberately narrow expected semantic controls, tested using synthetic fixtures, and are not observations from a live page. Keep all research operations absent from runtime capabilities and account `verified` lists until the matching controls and behavior are individually validated through the authorized BrowserSkill connection. If the DOM differs, the handler fails closed. Never use general chat or a long answer as a research result.

- `plan` opens the tools menu on an empty homepage, selects the unique Deep Research entry and requires an explicit plan-creation control. It checks the model, submitted question and native panel, binds the observed conversation once, and rejects changes to either the conversation or research object while waiting for plan review. Auto mode, attachments, connected sources and custom language selection are unavailable.
- `revisePlan` and `confirmPlan` require the current native plan ID and the version fingerprint returned by the module. Confirmation additionally requires the trusted CLI `ctx.confirmed === true`. An arbitrary confirmation ID is insufficient. The gateway must resolve its local IDs to the bound remote conversation, research object, plan and current version, and validate that the confirmation belongs to the user, account, and exact plan version.
- `status` and `get` inspect a bound conversation, with no submission or attempt marking. Unknown research identity or state fails. The plan and report version fingerprints are local content identities, not remote object IDs. Historical versions are unavailable from the native page adapter.
- `cancel` acts only on a verified researching state, then requires the explicit cancelled state. Local task abortion does not cancel remote research.
- `export` supports local UTF-8 Markdown of the current completed report and source list, version checked. It does not request external downloads. Native PDF/DOCX downloads and uploads are unavailable until their controls, source semantics and format constraints are verified. No source URL is fetched.

Every submitted operation checks the deadline, invokes the synchronous gateway authorization and records a single attempt before dispatch. The page rechecks identity, route, snapshot and exact unobscured control. A failed or unobserved transition is surfaced for reconciliation without resending. The gateway remains responsible for persistent task receipts, version mapping, confirmation invalidation, per-account isolation, paid-fallback and quota checks.

## Validation

Run `node --test test/pool-research.test.js` on Node 24. Tests use synthetic DOM and fake isolated sessions. Live activation still requires authorized observation of the actual native mode and controls, plan creation and revision, confirmation, progress after reconnect, attributable final sources and citations, cancellation and export. BrowserSkill permission denial currently prevents this verification. No account, login state or live browser was accessed during development.
