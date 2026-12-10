# Rules Scout

An AI agent that reads a hackathon or challenge page (Devpost, DEV, Kaggle, lablab ...) and tells one specific entrant whether it is worth entering. Built for the DEV [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02): the interesting part is not the agent, it is what Sentry Agent Tracing shows about it.

Input: a URL plus an entrant profile (default: Azerbaijan, solo, 18+, not a student).
Output: a structured verdict and a readable report with, for each of `eligible_country`, `solo_allowed`, `students_only`, `cash_prize` (real cash vs credits/swag), `deadline` (with timezone), `what_to_submit` and `red_flags`:

- the value,
- a short **verbatim evidence quote** and the URL it came from,
- or `unverified` when the quote is missing or does not occur on a page the agent actually fetched. Never a guess.

There are three versions of the agent, selectable with `--version v1|v2|v3`. v1 is the realistic naive first attempt; v2 fixes what v1's traces showed; v3 fixes what v2's traces showed (too many sequential model calls, a 59 s stall nobody could explain). All three stay in the repo so the traces can be compared. The write-up is about the traces that explain the differences. See [docs/POST.md](docs/POST.md) (a skeleton: v3 numbers are TODO until it has been run live).

## Status

Everything here builds and `npm test` passes **without any API key** (mock Gemini, mock sites, in-memory Sentry transport). All three versions were run live on 2026-12-10 (`gemini-3.5-flash`, real Sentry; one run each, so these are single runs, not medians; the files are in `runs/`): v1 used 163,436 input tokens in 4 calls (17.8 s); v2 used 77,975 in 10 calls (83.5 s, one call alone took 59.2 s after two retries whose cause was not recorded); v3 used 26,321 in 5 calls (22.6 s, 6 of 6 fields verified). Later v1 runs failed on the **free-tier quota** (429 `RESOURCE_EXHAUSTED`, server delay 37 s then about an hour); those runs are kept too and are shown as failures, never averaged into the medians. Run `npm run eval` yourself for more samples.

## Setup

Node 22.12+ (developed on 22.21), Windows/macOS/Linux.

```
npm install
npm test            # unit tests, no keys, no network
npm run typecheck
```

### Environment variables

The CLI reads **only** environment variables (no `.env` loading) and exits with code 2 and a clear message if a required one is missing. Run it through your own secrets wrapper.

| Variable | Required | Meaning |
|---|---|---|
| `GEMINI_API_KEY` | yes | Google AI Studio key |
| `SENTRY_DSN` | yes, unless `--no-sentry` | DSN of the Sentry project that receives the traces |
| `GEMINI_MODEL` | no | default `gemini-3.5-flash` |
| `SENTRY_ORG` | no | org slug, only used to build "view trace" links |
| `SENTRY_DEBUG=1` | no | Sentry SDK debug logging |
| `SCOUT_INJECT_BLOCK` | no | see "Fault injection" |
| `SCOUT_RUNS_DIR` | no | where run summaries go (default `./runs`) |
| `GEMINI_BASE_URL` | no | point the Gemini SDK at another server (used by the keyless smoke tests) |

## Commands

```
npm run scout -- <url> [--version v1|v2|v3] [--country X] [--team] [--age N] [--student] [--model M] [--json] [--no-sentry]
npm run eval  -- --version v1|v2|v3 [--case <id>] [--delay-ms 6000]
npm run web                      # http://127.0.0.1:4317 (SCOUT_PORT=4318 to change the port)
npm test
```

- `--model <name>` (scout and eval) overrides `GEMINI_MODEL`, which overrides the built-in default (`gemini-3.5-flash`).
- `scout` prints the verdict report, the run totals and the trace id, and writes `runs/<timestamp>-<version>.json`.
- `eval` runs every case in `eval/cases.json` sequentially (one Sentry trace and one conversation each) and prints a table: per case, correct / unknown / wrong, steps, tokens in/out, latency, estimated cost, tool errors; plus a per-field strip. Use `--delay-ms` on free-tier keys (requests-per-minute limits). If the API quota is exhausted (outcome `quota_exhausted`) the **whole batch stops**: it prints what finished and what was not completed, saves the eval file with a `stopped` entry, and exits with code 3 (1 = some case had no verdict, 2 = bad usage). The table is also saved as `runs/eval-*.json`.
- `web` is a tiny local UI (paste URL, segmented v1/v2/v3 toggle, verdict card with evidence quotes, "view trace in Sentry" link, v1/v2/v3 comparison and run history). Each run is a child process of the CLI, so every run gets its own Sentry environment and flush. It listens on 127.0.0.1 only and rejects foreign `Host`/`Origin` headers. Minimal styling on purpose.
- Keyless smoke tests of the real entry points: `npm run verify:tracing` (real SDK + local mock Gemini + in-memory Sentry transport, prints the captured span tree), `npm run e2e:local` (real CLI + `src/instrument.ts` + real HTTP transport into a local sink; fetches the real DEV page), `npm run e2e:web` (web server end to end).

### Eval set

`eval/cases.json` has six URLs. Expectations are filled in **only** for the three that were verified by hand (`dev-sentry`, `dev-presage`, `devpost-codegeist`); the other three have `expected: null` and an "unverified" hint, and are run but not graded.

## Architecture

```
                 npm run scout / eval / web
                            |
                  src/instrument.ts  (--import, before anything else)
                  Sentry.init + googleGenAIIntegration
                            |
                      src/agent/run.ts
   +---------------------------------------------------------------+
   | span gen_ai.invoke_agent  "invoke_agent Rules Scout v3"        |  manual
   |   loop (max steps):                                            |
   |     history view (v3: older tool results -> digests,           |
   |                        remaining budget added)                 |
   |     LlmClient.generate()  --> @google/genai --> Gemini         |
   |         span gen_ai.generate_content  (model, tokens, I/O)     |  automatic
   |           span http.client POST generativelanguage...          |  automatic
   |     on 429/5xx: span retry.backoff (status, code, quota,       |  manual
   |                 server delay, wait), then try again            |
   |     for each function call (v3: fetches, then extract):        |
   |         span gen_ai.execute_tool "execute_tool <name>"         |  manual
   |           span http.client GET <page>                          |  automatic
   |   finish -> verdict -> evidence check (v2) -> runs/*.json      |
   +---------------------------------------------------------------+
        tools:  fetch_page (v1/v2) | fetch_pages (v3)   devpost_listing   extract_sections (v2/v3)   finish
                    |               |                  |
                src/http.ts     src/html.ts       src/sections.ts      src/verdict.ts (zod)
              (SSRF guard,    (HTML -> text,
               redirects,      outline, links)
               byte cap)
```

## v1 vs v2 vs v3

| | v1 (naive) | v2 (fixed) | v3 (batched) |
|---|---|---|---|
| fetching | `fetch_page`: raw HTML, first 200,000 chars, straight into the model context | `fetch_page`: `page_id`, title, size, headings outline, relevant links (no text) | `fetch_pages(urls[])`: up to 6 pages **in parallel**, same per-page result as v2; a failed URL is a typed error inside a successful call |
| reading a page | the model reads the HTML | `extract_sections(page_id, keywords)`: paragraphs around keyword hits, capped at 6,000 chars | `extract_sections(page_ids?, keywords)`: **several pages, many keywords, one call** (default: every cached page), capped at 7,000 chars in total |
| calls in one model turn | run concurrently | run concurrently | fetches first, then `extract_sections` (so it sees pages fetched in the same turn), then `finish` |
| history | everything, every turn | everything, every turn | only the latest tool turn in full; older tool results are replaced by a **digest** (page ids, titles, up to 6 keyword-bearing lines per page cut at 220 chars) |
| HTTP 403 / 404 / 5xx | returned as plain text (the error page body) | typed error (`blocked`, `not_found`, `rate_limited`, `server_error`, `network`, ...) with a suggested fallback (`devpost_listing`) | same |
| URL retries | none tracked, the model may repeat forever | a blocked URL is never requested again; a transient failure gets exactly one retry | same |
| model-call retries | 429/500/503/504, max 3, server `retryDelay` or 2 s * 2^n, capped at 45 s | same | 429/500/503/504 **and dropped connections**, max 4, exponential backoff with **full jitter** (server `retryDelay` + a little jitter), at most **30 s of total waiting** per model call, then fail fast |
| retries visible | `model_retries` count only | count, plus each retry (status, API code, quota metric, server delay, wait) in the run JSON and as a `retry.backoff` span | same as v2 with v3's policy |
| step budget | 30 model calls (a safety fuse only) | 10, and `finish` is forced on the last step | 6, `finish` forced on the last; the model is **told** the calls remaining in the first prompt and in every tool result, with a target of 5 |
| output tokens | uncapped | `maxOutputTokens: 4096` | same as v2 |
| verdict | whatever the model sends is accepted | zod schema; every non-"unknown" claim needs a quote that **really occurs** in a fetched page, else it is forced to `unverified` (the original claim is kept in `claimed`) | same as v2 |
| evidence audit | quotes are audited (`validation.audit`) but nothing is changed | enforced | enforced |

All versions: Gemini function calling in `ANY` mode (the model must call a tool every turn and ends with `finish`). Retries of the model call are v1/v2 `RETRY_LEGACY` and v3 `RETRY_V3` in `src/agent/retry.ts`.

The caps in v3 (7,000 chars per extraction, 6 digest lines of 220 chars, keep 1 recent tool turn, 30 s retry budget, 6 steps with a target of 5) are design choices, not tuned values; they are constants in `src/tools/extractSectionsTool.ts`, `src/agent/run.ts` and `src/agent/retry.ts`.

### Quota exhaustion (all versions)

On the free tier the API answers 429 `RESOURCE_EXHAUSTED` and says how long to wait. In the live runs that was 37 s once and then about an hour; the old loop capped each wait at 45 s and retried three times blind (about two minutes per run, then `model_error`). Now one classifier (`isQuotaExhausted` in `src/agent/retry.ts`) is shared by all versions: a 429 whose server delay is longer than the remaining retry budget, or a per-day quota id, is **not retried**. The run ends as `quota_exhausted`; the budget is the policy's difference: v3 has 30 s of total waiting, v1/v2 have no total, so for them one 45 s wait is the budget (a 37 s hint is still waited out, an hour is not). It is recorded in `steps[].failure` and `quota` of the run JSON (metric, id, server delay, remaining budget) and as a `retry.give_up` span with status error. In the web UI the compare table takes medians only over runs that ended in a verdict and shows a "Failed" column (count and main reason, e.g. "3 × 429 quota").

### Why a retry happened (v3 and v2 records)

The `@google/genai` error carries the whole API error body in its message. `parseApiError` (`src/agent/llm.ts`) pulls out the API status (`RESOURCE_EXHAUSTED`, `UNAVAILABLE`, ...), the human message, the delay the server asked for (`RetryInfo.retryDelay`) and the quota that was hit (`QuotaFailure.violations[].quotaMetric`, which separates a per-minute request limit from a token limit). `src/agent/retry.ts` stores one record per retry in `steps[].retries[]` of the run JSON (a failed step keeps its records and `failure.reason`: `non_retryable`, `retries_exhausted` or `retry_budget_exhausted`) and wraps the wait in a `retry.backoff` span:

```
retry.backoff  "retry_backoff #1 after 429 RESOURCE_EXHAUSTED"
  scout.step, scout.retry.attempt, scout.retry.wait_ms, scout.retry.policy_jitter
  scout.retry.status, scout.retry.error_code, scout.retry.quota_metric, scout.retry.server_delay_ms, scout.retry.message
  error.type = RESOURCE_EXHAUSTED
```

so a long gap between two `gen_ai.generate_content` spans is attributable to a specific API error. `npm run scout` prints one `Retry:` line per retry.

## Sentry integration (what is automatic, what is manual)

Docs followed: [Agent Tracing for Node](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/), [manual instrumentation (span ops and attributes)](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/), [Google Gen AI integration](https://docs.sentry.io/platforms/javascript/guides/node/configuration/integrations/google-genai/). The first link in the original brief (`.../tracing/instrumentation/ai-agents-module/`) now only points to the manual-instrumentation page.

- **SDK**: `@sentry/node` 11.25.0 (v11 is current; auto-instrumentation of AI SDKs starts at 11.0.0). `tracesSampleRate: 1.0`, `environment` = agent version, `tracePropagationTargets: []` (so `sentry-trace`/`baggage` headers are not sent to devpost.com, dev.to or Google). No `sendDefaultPii`: in v11 `recordInputs`/`recordOutputs` default to on and are set explicitly.
- **Automatic**: `googleGenAIIntegration({ recordInputs: true, recordOutputs: true })` creates one span per `models.generateContent` call. It needs the runtime hook, hence `--import ./src/instrument.ts` in every npm script. Observed op/name: `gen_ai.generate_content` / `generate_content <model>` (not `gen_ai.chat`), with `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` (thinking tokens included), `gen_ai.conversation.id`, input/output messages and tool definitions. Outgoing `fetch` calls are traced by the SDK as `http.client` child spans.
- **Manual**: `gen_ai.invoke_agent` (`invoke_agent Rules Scout v1|v2|v3`) around the run, `gen_ai.execute_tool` (`execute_tool <tool>`) around each tool call, `retry.backoff` around each wait between model-call attempts, following the documented attribute names (`gen_ai.agent.name`, `gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` (truncated to 2,000 chars), `error.type`, span status set to error with the error type as message on failure).
- **Conversations**: `Sentry.setConversationId()` (one id per run, or `--conversation <id>`) and `Sentry.setUser()` inside `Sentry.withIsolationScope`, so every AI span carries `gen_ai.conversation.id` and `user.id`.
- **Custom attributes** (`scout.*`): on the agent span `version`, `url`, `outcome`, `steps`, `tool_calls`, `tool_errors`, `tokens_in`, `tokens_out`, `tokens_total`, `thinking_tokens`, `cost_usd_estimate`, `page_bytes_raw`, `tool_output_chars`, `model_retries`, `retry_wait_ms`, `retry_policy`, `repeated_url_fetches`, `partial_tool_failures`, `max_calls_per_turn`, `context_chars_max`, `history_pruning`, `budget_aim`, `forced_unverified`; on tool spans `tool.output_chars`, `tool.raw_bytes`, `tool.ok`, `tool.batch_size`, `tool.batch_failed`, `tool.batch_error_types`, `http_status`, `step`, `fault_injected`; on retry spans `scout.retry.*` (above). Aggregates deliberately do not reuse `gen_ai.usage.*` on the agent span, to avoid double counting in Sentry's token charts.
- The CLI/eval call `Sentry.flush()` before exit. Gen AI spans are sent as standalone span envelope items in this SDK version (`sentry.trace_lifecycle: stream`).

### Cost estimate

`src/pricing.ts` holds one price table per model (USD per 1M tokens, source URL in a comment next to each entry, with a `verified` flag). Output price is applied to candidate **and** thinking tokens. Cached-input discounts are not modelled. On the free tier the real bill is $0, so this is the paid-tier equivalent. The default model's price (`gemini-3.5-flash`: $1.50 in / $9.00 out) is **not** on Google's pricing page any more as of 2026-12-10; it comes from a third-party article citing the launch announcement and is flagged unverified. Unknown models give `n/a`, never a made-up number.

### Fault injection (demo only)

On 2026-12-10 the Devpost sub-pages (`/rules`) returned HTTP 200 to plain GET requests from the author's machine, so a real 403 was not observed. To exercise the blocked-page path deterministically, `--inject-block devpost.com` (or `SCOUT_INJECT_BLOCK`, or the checkbox in the web UI) makes the HTTP layer answer sub-pages of that host with a synthetic 403 **without contacting the server**. Such runs are labelled everywhere: `fault_injection` in the run JSON, `scout.fault_injected=true` on spans, a notice in the report. Do not present them as real 403s.

## Safety notes

- Fetched pages are untrusted input (prompt injection). The v2/v3 system prompts say so, and `fetch_page`/`fetch_pages` refuse non-http(s) URLs, `localhost`, private/loopback/link-local addresses, and re-checks every redirect hop.
- The web UI never renders page text as HTML (`textContent` only) and sends a strict CSP.

## Limitations

- v3 has one live run (see Status), not a sample: its prompt and caps have not been tuned against the real model. The 59 s v2 call is attributed to the free-tier quota but was not recorded as such, because that run predates the retry records.
- The evidence check proves that a quote exists on a fetched page, not that it supports the claim. Numbers and dates in the verdict are not cross-checked against the quote.
- v2 and v3 cap output at 4,096 tokens including thinking; a model that thinks longer would hit `MAX_TOKENS` and the run ends as `no_verdict`.
- HTML to text is regex-based: JavaScript-rendered pages come back as `empty_page`, PDFs as `unsupported_content`.
- The finish schema is sent as `parametersJsonSchema` (JSON Schema). It was verified against the SDK types and a mock server, not against the live Gemini API.
- Trace links need `SENTRY_ORG`; the URL pattern (`https://<org>.sentry.io/explore/traces/trace/<id>/`) was not verified against a live org.
- The SSRF guard resolves DNS before connecting, so a DNS-rebinding race is theoretically possible.
- One run at a time in the web UI; history is read from `runs/`.
- The design of the web UI is a placeholder.
