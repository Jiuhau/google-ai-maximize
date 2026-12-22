# Gemini direct transport

`gemini-webapi` is a separate provider for authenticated Gemini chat. Browser and local
transport selection is unchanged. There is no fallback between transports.

The provider invokes project-root `direct/worker.py` with the fixed interpreter
`direct/.venv/Scripts/python.exe`, or the absolute executable configured in the trusted
process environment variable `GAM_DIRECT_PYTHON`. It never accepts paths from the account or
request. The working directory is the project root. `GAM_HOME` is the resolved data root.
The worker must isolate account data under the requested account ID. The interpreter and worker
must be installed locally before using this transport.

Each fresh probe or chat starts one child process, as does each [deep research](direct-research.md) step. The request and response are single UTF-8 JSON
lines via stdin and stdout. Stderr is discarded. Only account ID, task ID, the opaque
expectedIdentity binding for chat and the required
chat fields are forwarded. Prompts and local identity bindings never appear in process
arguments or provider error messages. Unknown error codes and untrusted messages become a
fixed error. The process has a 10-second OS startup timeout, a 60-second probe budget or
360-second chat budget (including SDK initialization, preflight and generation), an output limit, and is
terminated on cancellation or provider close.

The standalone provider can probe an unbound account for onboarding. Execution requires an
enabled account with a matching opaque identity, verified chat operation, a fresh probe,
both quota windows with remaining allowance and confirmed disabled paid fallback.
A bound account can reuse its last observation up to its original deadline (at most 15
seconds), including gateway selection and execute checks. The observation is consumed
before chat and discarded after every execution attempt. Unbound onboarding always probes
the worker. A missing quota API is reported as an empty windows array. Unknown billing is reported
as null. Neither permits dispatch. The default logical model is Auto. Explicit models
must be independently advertised; the result must identify the exact requested logical
model. Actual model is optional. The gateway also applies its own account, model,
quota and authorization checks. Its current model check requires the probe's model to
match an explicit request.

Immediately before delivering the chat request to the worker, the provider rechecks expiry,
invokes the synchronous gateway beforeSend callback and creates a durable attempt receipt.
An ambiguous result blocks further submissions for the account within the provider
instance. The gateway persists pending submissions across restarts. The remote conversation
ID is bound to the receipt
after a validated reply. The worker must independently validate its current authenticated
account binding, current subscription quota and paid fallback state before submitting chat.
In particular, a replacement of the on-disk account binding between the two subprocesses
must not authorize a different account. This requirement cannot be inferred from a
successful earlier probe alone. The chat request includes expectedIdentity from the bound
account. The worker compares it to the current dedicated account binding before authenticating
and again immediately before sending. The worker's notStarted state is trusted only when it has established
that no remote submission occurred.

`DirectError` exposes a fixed safe code, message, remoteState and retryable=false.
`directDiagnostic(error)` yields only a provider-owned diagnostic string, for gateway
integration. The separate account integration translates fixed codes for CLI and gateway diagnostics.

Offline tests use real subprocess stdin/stdout with a synthetic worker. The direct SDK,
actual account login and subscription quota observation require the separate worker
implementation and local authenticated integration verification.

The pinned SDK has a 35-second authentication budget, a 90-second request budget and a
100-second generation budget; the quota adapter has a 10-second read budget. Callers
must allow sufficient time for legitimate SDK initialization and usage checks.
The account CLI and provider use a 60-second probe deadline. The stdio call
forwarding deadline is 75 seconds, while discovery still returns promptly.

Offline cross-worktree verification invoked the real Python 3.13 worker with an empty
temporary application data root and the account CLI adapter. LOGIN_REQUIRED, missing
worker/interpreter and a timed-out Python child produced distinct fixed messages.
No authenticated network call was made.
