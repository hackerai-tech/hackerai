# Provider error recovery

Agent provider failures may arrive as an HTTP rejection or as an error inside
an already-open SSE stream. A numeric SSE `code` in the 5xx range is eligible
for the same bounded disconnect continuation as an HTTP `statusCode`. A bare
abort without an upstream status remains ineligible; user cancellation always
wins. Recovery retains completed tool results and removes only the incomplete
tail. The existing model selection, billing, authorization, and retry limits
still apply.

Agent transport recovery excludes Together from the recovery leg when
OpenRouter identifies it on the failing request or its generation lookup.
Prior successful steps' attribution is never used to exclude a provider.
Changing model alone can
otherwise return to the same unhealthy provider. The exclusion merges with
existing provider privacy/routing constraints, lasts only for that run's
recovery, and does not increase the retry budget. Unknown provider display
names are not guessed into routing slugs.

Paid, non-Max DeepSeek Agent routes get a three-leg chain. A retriable
transport failure first retries the same model with the failed upstream in
`provider.ignore`; when OpenRouter does not name a known upstream, the retry
uses a fresh sticky-routing session instead. Only the first recovery leg can
skip, and it takes precedence over the auxiliary vision summary. Any provider
failure of the skip leg, such as no remaining endpoint, moves on. The next leg
is Ergo on any OpenRouter provider, or Grok 4.6 on Bedrock when the
continuation has images or PDFs, and the last is Kimi K3. Ergo and Kimi share
upstreams with DeepSeek, so every failed upstream OpenRouter identifies on a
paid route stays ignored for the rest of that run's recovery; the paid Ask
retry ignores it too. Every OpenRouter request is zero-data-retention, enforced
by the shared transport, and Ergo is never pinned to a single provider. Each leg must fit the recovery model's own Agent budget,
including its transparent fallbacks; because paid Kimi keeps its Grok fallback,
a continuation too large for Grok skips both. Paid routes never fall back to
GLM 5.3 models; Free routing is unchanged. Recovery steps served by Ergo, Grok
4.6 or Kimi on a paid route the user did not select are billed at no more than
DeepSeek V4.1 Flash 1017 rates for the same tokens; measured cost keeps the
actual model price. Ask keeps its single bounded retry, so paid Ask uses only
the provider skip (or the model switch when no skip applies). Agent attempt
events record `ignored_providers` and `session_reset`; the chat outcome adds
`provider_recovery_ignored_providers`, `provider_recovery_session_reset` and
`provider_recovery_served_model`. None of these fields carry user content.

A retained local tool call can lack its result even before a completed sibling
or later step. Continuation preserves that call as an error with an explicitly
unknown execution outcome, so the next request has a matching result without
claiming success or user cancellation. The model must verify its effects before
considering another execution; this marker alone does not prove whether the
tool ran. Completed results and provider-executed calls remain unchanged.

The local provider watchdog distinguishes waiting for a response from waiting
for a streamed chunk. A response timeout can leave only completed tool results
in the transcript, with no new step or partial tail to trim. That specific local
error may retain the completed tail for the existing bounded continuation;
provider-supplied error wording alone does not enable it.

Image-description requests have a separate two-attempt budget: a 20-second
initial deadline and one 35-second retry for a local timeout or transient
provider failure. Cancellation prevents retries. Inference image preparation
also bounds the entire batch to 120 seconds and stops new calls/retries once
reported vision spend reaches $0.25; already-running calls still settle and
their reported charges count. Permanent input errors and content blocks are
not retried.

Completed attachment descriptions are saved through the existing owner-checked
file cache before a sibling failure is reported. Later runs reuse descriptions
from the server's attachment metadata reload, including when signed URLs have
changed. Raw images remain stored unchanged. Tool screenshots only use the
current run's content cache because they do not have a durable owned-file
identity. Timeout errors retain their cause and surface as
`category=timeout origin=auxiliary_vision`, with image-specific retry guidance.

A rejection delivered through `streamText.onError` before any output can use
the existing fallback, including the selected baseline model after an
Inference security route fails. The baseline request carries the usual platform
authorization context. This does not enable replay of arbitrary output-bearing 400 failures.
The recognized Fireworks image-format rejection uses the existing image-tool
recovery path. Generic invalid-parameter errors are not assumed to be images.

Storage compaction preserves step boundaries in retained history. For Inference
requests, request preparation splits assistant batches exceeding
128 calls only when every call has exactly one adjacent result. Calls, results,
and their IDs are retained; incomplete or ambiguous batches are left unchanged
and reported by shape diagnostics. Storage's hard byte limit can still remove
old parts as before.

Conversation compaction shares the `inference_cyber_v1` rollout control with
eligible security generation. With the flag enabled and Inference configured,
all plans use Inference for ordinary and expanded-context summaries, with
DeepSeek V4.1 Flash through OpenRouter as the first recovery model, followed by
GLM 5.3 Flash. The summary must
finish normally and contain every required checkpoint section before it can
replace history; discarded output usage is still accounted to its actual
model. Cancellation stops the chain. Disabling the flag restores the previous
compaction policy for new runs; an active run retains its initial assignment.

Eligible Free three-step treatment uses the same Inference-first provider
route. Before Inference, the same experiment keys also covered Abliteration.ai;
compare outcomes by actual provider and release, not the experiment key alone.

## Diagnosing a failure

Inspect the existing `provider_streaming_error` / `provider_stream_terminated`
event and the primary stream's `provider_recovery_decision` event in the same
Trigger run. The decision records eligibility or the skip reason, cancellation,
retry budget state, completed tool count, safe continuation availability, and
provider correlation IDs. Later recovery attempts/outcomes continue to use
`agent_provider_disconnect_recovery_attempted` and
`agent_provider_disconnect_recovery_completed`.

The provider request diagnostics include the maximum calls per assistant,
unmatched call/result counts, duplicate calls within a batch, and the number of
oversized batches repaired in that request. Error extraction retains known
schema parameter paths with numeric indices normalized, when supplied by the
provider. No new diagnostic includes prompts, tool arguments/results, image
contents, or signed URLs. URL image counts also classify recognized SigV4
expiry hints at the diagnostic snapshot as elapsed, within five minutes, later,
or unknown. These counts do not validate signatures, credentials or access;
unsupported, malformed, duplicate or future-dated hints remain unknown. Input
URLs are unchanged and no image fetch is added.

Generic `invalid_request` responses still require an upstream request ID and
these shape diagnostics to identify the rejected constraint. An image fetch
403 is not proof of expiration: check storage authorization and URL freshness
before changing image handling. This change does not refresh signed URLs.

## Verification

Automated regression tests exercise real AI SDK streaming: execute a tool,
inject an SSE 504, preserve its result, and complete fallback through the UI
message parser without executing that tool twice. They also exercise an HTTP
rejection delivered asynchronously, cancellation/retry guards, storage-to-SDK
round trips, and 148-call legacy histories with complete and ambiguous pairs.

Before promotion, use the PR's Preview with an internal account:

1. Start a disposable Agent chat and ask it to write a short marker to a
   temporary file, read it, and report completion. Reload the chat; the tool
   results and final response should remain visible.
2. Attach a small PNG and request a short description. Confirm completion and
   that no raw image or signed URL appears in the new diagnostics.
3. If an upstream failure occurs, inspect the matching Preview Trigger run.
   It should record recovery eligibility/skip reason, preserve completed work,
   and obey the existing retry budget. Canceling must prevent a new model leg.

Fault injection is covered locally; do not replay customer runs to manufacture
these failures. Production verification requires the new Trigger worker
deployment and new runs; existing failed runs do not change retroactively.
