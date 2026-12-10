# Rules Scout

An AI agent that reads a hackathon or challenge page (Devpost, DEV, Kaggle, lablab ...) and tells one specific entrant whether it is worth entering. Built for the DEV [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02): the interesting part is not the agent, it is what Sentry Agent Tracing shows about it.

Input: a URL plus an entrant profile (default: Azerbaijan, solo, 18+, not a student).
Output: a structured verdict and a readable report with, for each of `eligible_country`, `solo_allowed`, `students_only`, `cash_prize` (real cash vs credits/swag), `deadline` (with timezone), `what_to_submit` and `red_flags`:

- the value,
- a short **verbatim evidence quote** and the URL it came from,
- or `unverified` when the quote is missing or does not occur on a page the agent actually fetched. Never a guess.

There are three versions of the agent, selectable with `--version v1|v2|v3`. v1 is the realistic naive first attempt; v2 fixes what v1's traces showed; v3 fixes what v2's traces showed (too many sequential model calls, a 59 s stall nobody could explain). All three stay in the repo so the traces can be compared. The write-up is about the traces that explain the differences. See [docs/POST.md](docs/POST.md) (a skeleton: v3 numbers are TODO until it has been run live).

## Status

Everything here builds and `npm test` passes **without any API key** (mock Gemini, mock sites, in-memory Sentry transport). All three versions were run live on 2026-12-10 (`gemini-3.5-flash`, real Sentry; one run each, so these are single runs, not medians; the files are in `runs/`): v1 used 163,436 input tokens in 4 calls (17.8 s); v2 used 77,975 in 10 calls (83.5 s, one call alone took 59.2 s after two retries whose cause was not recorded); v3 used 26,321 in 5 calls (22.6 s, 6 of 6 fields verified). Later v1 runs failed on the **free-tier quota** (429 `RESOURCE_EXHAUSTED`, server delay 37 s then about an hour); those runs are kept too and are shown as failures, never averaged into the medians.

A second live batch the same day used `gemini-3.5-flash-lite` (`runs/20261210-0714*` to `0716*`, `runs/eval-2026-12-10T07-1*`). There **Devpost really answered HTTP 403** to the page fetches of several cases (v1 recorded `http_403`, v2/v3 the typed error `blocked`), and the per-minute free-tier quota (429, server delay 59 s) stopped each eval batch part-way. That batch exposed four defects, all fixed in v3 or the eval runner only (v1 and v2 are unchanged on purpose): a double slash in a model-built URL, listing facts that could not verify, a digest that dropped the prize and deadline lines, and an eval runner that gave up on a one-minute quota (see "What the live runs found"). Run `npm run eval` yourself for more samples.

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
- `eval` runs every case in `eval/cases.json` sequentially (one Sentry trace and one conversation each) and prints a table: per case, correct / unknown / wrong, steps, tokens in/out, latency, estimated cost, tool errors; plus a per-field strip. Use `--delay-ms` on free-tier keys (requests-per-minute limits). If a case ends `quota_exhausted` with a server delay of 120 s or less on a per-minute quota, the runner waits that delay (plus jitter), logs it, re-runs that case once, and records the wait in `quota_waits` of the eval file. If the API quota is exhausted (a longer delay, a per-day quota, or the second attempt failed too) (outcome `quota_exhausted`) the **whole batch stops**: it prints what finished and what was not completed, saves the eval file with a `stopped` entry, and exits with code 3 (1 = some case had no verdict, 2 = bad usage). The table is also saved as `runs/eval-*.json`.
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
| fetching | `fetch_page`: raw HTML, first 200,000 chars, straight into the model context | `fetch_page`: `page_id`, title, size, headings outline, relevant links (no text) | `fetch_pages(urls[])`: up to 6 pages **in parallel**, same per-page result as v2; the result starts with **`rules_links`** (rules/terms/eligibility pages found on the fetched pages, best first); **only the input URL and links seen on a fetched page are accepted**, anything else is refused without a request as `url_not_discovered` (with `allowed_rules_links`); a failed URL is a typed error inside a successful call; URLs are normalised first (`//rules` becomes `/rules`, fragments dropped) |
| reading a page | the model reads the HTML | `extract_sections(page_id, keywords)`: paragraphs around keyword hits, capped at 6,000 chars | `extract_sections(page_ids?, keywords)`: **several pages, many keywords, one call** (default: every cached page), one shared budget of 8,000 chars spread **coverage-first** (every keyword and every page gets its best paragraph before any gets a second) |
| calls in one model turn | run concurrently | run concurrently | fetches first, then `extract_sections` (so it sees pages fetched in the same turn), then `finish` |
| history | everything, every turn | everything, every turn | only the latest tool turn in full; older tool results are replaced by a **digest** (page ids, titles, up to 10 key lines per extraction cut at 260 chars; a hit line is kept together with the line after it, and lines with an amount or a date rank first, so a heading like "Top Prize" does not lose its "$300 USD each") |
| HTTP 403 / 404 / 5xx | returned as plain text (the error page body); a live Devpost 403 page was read like any other page | typed error (`blocked`, `not_found`, `rate_limited`, `server_error`, `network`, ...) with a suggested fallback (`devpost_listing`) | same, plus a `next_action` hint in the result and a prompt rule: after a blocked `*.devpost.com` page the next turn calls `devpost_listing`, and the listing JSON is stored as evidence (labelled "devpost listing API" in the report) so quotes from it verify |
| URL retries | none tracked, the model may repeat forever | a blocked URL is never requested again; a transient failure gets exactly one retry | same |
| model-call retries | 429/500/503/504, max 3, server `retryDelay` or 2 s * 2^n, capped at 45 s | same | 429/500/503/504 **and dropped connections**, max 4, exponential backoff with **full jitter** (server `retryDelay` + a little jitter), at most **30 s of total waiting** per model call, then fail fast |
| retries visible | `model_retries` count only | count, plus each retry (status, API code, quota metric, server delay, wait) in the run JSON and as a `retry.backoff` span | same as v2 with v3's policy |
| step budget | 30 model calls (a safety fuse only) | 10, and `finish` is forced on the last step | 6, `finish` forced on the last; the model is **told** the calls remaining in the first prompt and in every tool result, with a target of 5 |
| output tokens | uncapped | `maxOutputTokens: 4096` | same as v2 |
| verdict | whatever the model sends is accepted | zod schema; every non-"unknown" claim needs a quote that **really occurs** in a fetched page, else it is forced to `unverified` (the original claim is kept in `claimed`) | same as v2, but the quote check ignores **formatting only** (see below) and every forced claim is logged with the quote and the closest page text |
| evidence audit | quotes are audited (`validation.audit`) but nothing is changed | enforced | enforced |

All versions: Gemini function calling in `ANY` mode (the model must call a tool every turn and ends with `finish`). Retries of the model call are v1/v2 `RETRY_LEGACY` and v3 `RETRY_V3` in `src/agent/retry.ts`.

The caps in v3 (8,000 chars per extraction across all pages, 10 digest lines of 260 chars, keep 1 recent tool turn, 30 s retry budget, 6 steps with a target of 5) are design choices, not tuned values; they are constants in `src/tools/extractSectionsTool.ts`, `src/sections.ts`, `src/agent/run.ts` and `src/agent/retry.ts`.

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

### What the live runs found (2026-12-10, `gemini-3.5-flash-lite`)

Source files are in `runs/`; one run per case and version, so these are observations, not rates.

- **Devpost 403 is real.** Plain GET requests to `*.devpost.com` pages succeeded earlier that day and were refused (HTTP 403) in this batch: v1 `fetch_page` recorded `error_type: http_403` (`runs/20261210-071633-985-v1.json`, cloud9, steps 1 and 3), v2/v3 returned the typed error `blocked` (`runs/20261210-071431-400-v3.json`, zyrelyx). Both blocked v3 runs (zyrelyx, cloud9) called `devpost_listing` on the very next step.
- **v1 answers anyway.** On cloud9 both page fetches were 403, yet v1 returned a full verdict with 5 quotes, and its own audit found **0 of 5** on any fetched page (`validation.audit`: `claims_with_quote: 5`, `quotes_found: 0`). Three of them are generic statements with an empty `source_url` that appear nowhere (for example "Devpost hackathons standardly allow solo participants unless specified otherwise in rules."); two (cash prize, deadline) were lifted from the raw `devpost_listing` JSON, which v1's audit does not search. v1 marks nothing unverified, so the reader sees a confident answer.
- **v3 on zyrelyx: honest, but two defects.** Four claims ended `unverified` with `quote_not_found`; the cash prize (15,000 USD) and the deadline (2026-12-31) the model claimed came from the listing. (a) The model built `https://zyrelyx-global-ai-hackathon.devpost.com//rules`; v3 now normalises URLs inside `fetch_pages` and reports `normalised_urls`. (b) The listing output was never in the evidence store, and its quotes use JSON field names (`"prize_amount":"$15,000"`) while the stored text for a page uses labels; v3 now stores the listing JSON (compact, pretty-printed and one line per key) as evidence for `https://devpost.com/api/hackathons...`, shown as "devpost listing API". v2's corpus is unchanged. The listing carries no eligibility information, so those fields stay `unknown`.
- **v3 on presage: prize and deadline lost (a v3 defect, not model noise).** v2 on the same page verified both (`Four winners: $300 USD each`, `Submissions due: December 27, 2026 11:59 PM PT`); v3 returned `unknown` for both (`runs/20261210-071415-056-v3.json`). Cause: the digest of old extractions kept only the keyword-hit lines, so the amount line and the date line (`- Submissions due:` with `December 27, 2026 11:59 PM PT` on the next line) were dropped from the history, and the page-order extraction budget was spent on boilerplate before it reached them. Fix: extraction is coverage-first with one shared budget, and the digest keeps each hit with the line after it and ranks lines with an amount or a date first. Re-checked against the live dev.to pages with the same keywords (no model involved): both lines are now in the extraction output and in the digest. Not re-run live with the model.
- **Eval batches stopped on a one-minute quota.** Each batch ended with 429 `GenerateRequestsPerMinutePerProjectPerModel-FreeTier`, server delay 59 s (`stopped` in the `runs/eval-2026-12-10T07-1*` files). The eval runner now waits that delay (plus up to 10 % jitter), logs it and re-runs that case **once**, but only when the delay is 120 s or less and the quota is not a per-day one; anything longer still stops the batch. This is in the eval runner only: a single run still stops at once, as described above.

### Second `gemini-3.5-flash-lite` eval (07:35 to 07:41): recall dropped, two causes

Files: `runs/eval-2026-12-10T07-37-15-799Z-v3.json` (v3), `...07-39-15-320Z-v2.json`, `...07-41-09-306Z-v1.json` and the `runs/20261210-0735*..0741*` runs. Each batch hit the one-minute quota once and **waited it out and re-ran the case** (`quota_waits`: 53.3 s, 54.7 s, 54.6 s), so for the first time no batch stopped part-way. Input tokens over the six cases: v3 80,754, v2 125,207, v1 234,202. On the three graded cases (10 fields) v3 had 4 correct and 6 unknown, v2 6 correct, v1 10 correct (v1's claims are unchecked: it reads the raw listing JSON and 403 pages without verifying anything). So v3 was the cheapest and had the worst recall. Two causes are visible in its runs:

- **It guessed URLs.** On dev-sentry it fetched `https://dev.to/sentry-agent-tracing-challenge-contest-rules` and `https://dev.to/general-contest-official-rules` (both `not_found`), on dev-presage a github.com path, and never fetched the real rules pages (`/page/sentry-2026-12-02-contest-rules`, `/page/official-hackathon-rules`) that were linked from the challenge page. Fix (v3 only): `fetch_pages` puts `rules_links` at the top of its result and **refuses** any URL that is neither the input URL, nor a page already fetched, nor a link seen on a fetched page (rules/terms/eligibility links of any host, any other link of the same site). A refused URL costs no request: the error is `url_not_discovered` and carries `allowed_rules_links`. A second URL in the same call (`<event>`, `<event>/rules`) waits for the first page, so it is allowed only if the event page really links to it. The prompt says never to construct URLs.
- **Correct claims were rejected by the quote check.** The model copied the digest's two-line form (`Top Prize / Three winners: $1000 USD each`, `- Submissions due: / December 27, 2026`), or a listing field as `prize_amount: "$25,000"` where the stored JSON reads `"prize_amount":"$<span data-currency-value>25,000</span>"`. The exact matcher said `quote_not_found`. Fix (v3 only): the matcher ignores **formatting only**, on both sides: case, whitespace and line breaks, curly vs straight quotes and dashes, quote marks, list/heading/blockquote markers at the start of a line, markdown emphasis, table pipes, HTML tags, a ` / ` joining two lines, and the space around punctuation. A quote may contain `...`, `…` or `[...]`: each fragment must occur, in order. No fuzzy or semantic matching: a paraphrase, a changed number or date, or fragments in the wrong order are still rejected, and a quote must stay a contiguous run of page text between its ellipses. A claim that passes only because of this is marked `match: "formatting_tolerant"` in the run JSON and in the report. v1 (audit) and v2 (enforcement) keep the exact matcher.
- **Rejected claims are now explainable.** `validation.rejected` in the run JSON (v3) lists, per forced field, the claimed quote, the claimed source and the best-matching page text (the one or two consecutive lines sharing the most words with the quote, with the share of words). It is diagnostic only; it never accepts a claim. The CLI report and the web UI print it.

Offline re-check of the 11 claims the 07:35 to 07:37 v3 runs forced to unverified (`scripts/recheck-rejected.ts`: replays each run's own `fetch_pages` / `devpost_listing` calls against the live pages, then asks both matchers): **5 now pass** (dev-sentry cash and deadline, dev-presage cash, cloud9 cash and deadline) and **6 still fail**, correctly: they are statements about the 403 ("The Devpost event page was blocked (HTTP 403), so submission requirements could not be fetched."), not text of any page. Not re-run live with the model.

### Fault injection (demo only)

The 403 above is now a real observation. Earlier the same day the Devpost sub-pages (`/rules`) returned HTTP 200 from the author's machine, so the blocked-page path could not be shown on demand. `--inject-block devpost.com` (or `SCOUT_INJECT_BLOCK`, or the checkbox in the web UI) still makes the HTTP layer answer sub-pages of that host with a synthetic 403 **without contacting the server**, so the demo and the tests are repeatable whatever Devpost does that day. Such runs are labelled everywhere: `fault_injection` in the run JSON, `scout.fault_injected=true` on spans, a notice in the report. Do not present them as real 403s; the real ones have `fault_injected: false`.

## Safety notes

- Fetched pages are untrusted input (prompt injection). The v2/v3 system prompts say so, and `fetch_page`/`fetch_pages` refuse non-http(s) URLs, `localhost`, private/loopback/link-local addresses, and re-checks every redirect hop.
- The web UI never renders page text as HTML (`textContent` only) and sends a strict CSP.

## Limitations

- v3 has a handful of live runs (see Status), not a sample: its prompt and caps have not been tuned against the real model, and the fixes made after the two `flash-lite` batches (URL discovery, tolerant matcher, coverage-first extraction) have not been re-run live.
- The URL gate trusts links on fetched pages: a page that links to something irrelevant makes it fetchable, and a rules page reachable only through a page that was blocked is not.
- The tolerant matcher is deliberately narrow. A model that paraphrases still gets `unverified`; that is a feature. The 59 s v2 call is attributed to the free-tier quota but was not recorded as such, because that run predates the retry records.
- The evidence check proves that a quote exists on a fetched page, not that it supports the claim. Numbers and dates in the verdict are not cross-checked against the quote.
- v2 and v3 cap output at 4,096 tokens including thinking; a model that thinks longer would hit `MAX_TOKENS` and the run ends as `no_verdict`.
- HTML to text is regex-based: JavaScript-rendered pages come back as `empty_page`, PDFs as `unsupported_content`.
- The finish schema is sent as `parametersJsonSchema` (JSON Schema). It was verified against the SDK types and a mock server, not against the live Gemini API.
- Trace links need `SENTRY_ORG`; the URL pattern (`https://<org>.sentry.io/explore/traces/trace/<id>/`) was not verified against a live org.
- The SSRF guard resolves DNS before connecting, so a DNS-rebinding race is theoretically possible.
- One run at a time in the web UI; history is read from `runs/`.
- The design of the web UI is a placeholder.
