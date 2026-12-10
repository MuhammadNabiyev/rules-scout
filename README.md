# Rules Scout

An AI agent that reads a hackathon or challenge page (Devpost, DEV, Kaggle, lablab ...) and tells one specific entrant whether it is worth entering. Built for the DEV [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02): the interesting part is not the agent, it is what Sentry Agent Tracing shows about it.

Input: a URL plus an entrant profile (default: Azerbaijan, solo, 18+, not a student).
Output: a structured verdict and a readable report with, for each of `eligible_country`, `solo_allowed`, `students_only`, `cash_prize` (real cash vs credits/swag), `deadline` (with timezone), `what_to_submit` and `red_flags`:

- the value,
- a short **verbatim evidence quote** and the URL it came from,
- or `unverified` when the quote is missing or does not occur on a page the agent actually fetched. Never a guess.

There are two versions of the agent, selectable with `--version v1|v2`. v1 is the realistic naive first attempt; v2 contains the fixes. The write-up is about the traces that explain the difference. See [docs/POST.md](docs/POST.md) (a skeleton: all numbers are TODO until live runs exist).

## Status

Everything here builds and `npm test` passes **without any API key**. The agent has not been run against the live Gemini API by the author of this code (no key was available while building), so this repo contains no live performance numbers. Run `npm run eval` yourself and take numbers from `runs/*.json` and from Sentry.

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
npm run scout -- <url> [--version v2] [--country X] [--team] [--age N] [--student] [--model M] [--json] [--no-sentry]
npm run eval  -- --version v1|v2 [--case <id>] [--delay-ms 6000]
npm run web                      # http://127.0.0.1:4317
npm test
```

- `scout` prints the verdict report, the run totals and the trace id, and writes `runs/<timestamp>-<version>.json`.
- `eval` runs every case in `eval/cases.json` sequentially (one Sentry trace and one conversation each) and prints a table: per case, correct / unknown / wrong, steps, tokens in/out, latency, estimated cost, tool errors; plus a per-field strip. Use `--delay-ms` on free-tier keys (requests-per-minute limits). The table is also saved as `runs/eval-*.json`.
- `web` is a tiny local UI (paste URL, segmented v1/v2 toggle, verdict card with evidence quotes, "view trace in Sentry" link, v1-vs-v2 comparison and run history). Each run is a child process of the CLI, so every run gets its own Sentry environment and flush. It listens on 127.0.0.1 only and rejects foreign `Host`/`Origin` headers. Minimal styling on purpose.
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
   | span gen_ai.invoke_agent  "invoke_agent Rules Scout v2"        |  manual
   |   loop (max steps):                                            |
   |     LlmClient.generate()  --> @google/genai --> Gemini         |
   |         span gen_ai.generate_content  (model, tokens, I/O)     |  automatic
   |           span http.client POST generativelanguage...          |  automatic
   |     for each function call:                                    |
   |         span gen_ai.execute_tool "execute_tool <name>"         |  manual
   |           span http.client GET <page>                          |  automatic
   |   finish -> verdict -> evidence check (v2) -> runs/*.json      |
   +---------------------------------------------------------------+
        tools:  fetch_page   devpost_listing   extract_sections (v2)   finish
                    |               |                  |
                src/http.ts     src/html.ts       src/sections.ts      src/verdict.ts (zod)
              (SSRF guard,    (HTML -> text,
               redirects,      outline, links)
               byte cap)
```

## v1 vs v2

| | v1 (naive) | v2 (fixed) |
|---|---|---|
| `fetch_page` result | raw HTML, first 200,000 chars, straight into the model context | `page_id`, title, size, headings outline, relevant links (no text) |
| reading a page | the model reads the HTML | `extract_sections(page_id, keywords)`: only paragraphs around keyword hits, capped at 6,000 chars |
| HTTP 403 / 404 / 5xx | returned as plain text (the error page body) | typed error (`blocked`, `not_found`, `rate_limited`, `server_error`, `network`, ...) with a suggested fallback (`devpost_listing`) |
| retries | none tracked, the model may repeat forever | a blocked URL is never requested again; a transient failure gets exactly one retry |
| step budget | 30 model calls (a safety fuse only) | 10, and `finish` is forced on the last step |
| output tokens | uncapped | `maxOutputTokens: 4096` |
| verdict | whatever the model sends is accepted | zod schema; every non-"unknown" claim needs a quote that **really occurs** in a fetched page, else it is forced to `unverified` (the original claim is kept in `claimed`) |
| evidence audit | quotes are audited (`validation.audit`) but nothing is changed | enforced |

Both versions: Gemini function calling in `ANY` mode (the model must call a tool every turn and ends with `finish`), retries of HTTP 429/503/500/504 from the model API (max 3, honouring the server's `retryDelay`).

## Sentry integration (what is automatic, what is manual)

Docs followed: [Agent Tracing for Node](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/), [manual instrumentation (span ops and attributes)](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/), [Google Gen AI integration](https://docs.sentry.io/platforms/javascript/guides/node/configuration/integrations/google-genai/). The first link in the original brief (`.../tracing/instrumentation/ai-agents-module/`) now only points to the manual-instrumentation page.

- **SDK**: `@sentry/node` 11.25.0 (v11 is current; auto-instrumentation of AI SDKs starts at 11.0.0). `tracesSampleRate: 1.0`, `environment` = agent version, `tracePropagationTargets: []` (so `sentry-trace`/`baggage` headers are not sent to devpost.com, dev.to or Google). No `sendDefaultPii`: in v11 `recordInputs`/`recordOutputs` default to on and are set explicitly.
- **Automatic**: `googleGenAIIntegration({ recordInputs: true, recordOutputs: true })` creates one span per `models.generateContent` call. It needs the runtime hook, hence `--import ./src/instrument.ts` in every npm script. Observed op/name: `gen_ai.generate_content` / `generate_content <model>` (not `gen_ai.chat`), with `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens` (thinking tokens included), `gen_ai.conversation.id`, input/output messages and tool definitions. Outgoing `fetch` calls are traced by the SDK as `http.client` child spans.
- **Manual**: `gen_ai.invoke_agent` (`invoke_agent Rules Scout v1|v2`) around the run, `gen_ai.execute_tool` (`execute_tool <tool>`) around each tool call, following the documented attribute names (`gen_ai.agent.name`, `gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` (truncated to 2,000 chars), `error.type`, span status set to error with the error type as message on failure).
- **Conversations**: `Sentry.setConversationId()` (one id per run, or `--conversation <id>`) and `Sentry.setUser()` inside `Sentry.withIsolationScope`, so every AI span carries `gen_ai.conversation.id` and `user.id`.
- **Custom attributes** (`scout.*`): on the agent span `version`, `url`, `outcome`, `steps`, `tool_calls`, `tool_errors`, `tokens_in`, `tokens_out`, `tokens_total`, `thinking_tokens`, `cost_usd_estimate`, `page_bytes_raw`, `tool_output_chars`, `model_retries`, `repeated_url_fetches`, `forced_unverified`; on tool spans `tool.output_chars`, `tool.raw_bytes`, `tool.ok`, `http_status`, `step`, `fault_injected`. Aggregates deliberately do not reuse `gen_ai.usage.*` on the agent span, to avoid double counting in Sentry's token charts.
- The CLI/eval call `Sentry.flush()` before exit. Gen AI spans are sent as standalone span envelope items in this SDK version (`sentry.trace_lifecycle: stream`).

### Cost estimate

`src/pricing.ts` holds one price table per model (USD per 1M tokens, source URL in a comment next to each entry, with a `verified` flag). Output price is applied to candidate **and** thinking tokens. Cached-input discounts are not modelled. On the free tier the real bill is $0, so this is the paid-tier equivalent. The default model's price (`gemini-3.5-flash`: $1.50 in / $9.00 out) is **not** on Google's pricing page any more as of 2026-12-10; it comes from a third-party article citing the launch announcement and is flagged unverified. Unknown models give `n/a`, never a made-up number.

### Fault injection (demo only)

On 2026-12-10 the Devpost sub-pages (`/rules`) returned HTTP 200 to plain GET requests from the author's machine, so a real 403 was not observed. To exercise the blocked-page path deterministically, `--inject-block devpost.com` (or `SCOUT_INJECT_BLOCK`, or the checkbox in the web UI) makes the HTTP layer answer sub-pages of that host with a synthetic 403 **without contacting the server**. Such runs are labelled everywhere: `fault_injection` in the run JSON, `scout.fault_injected=true` on spans, a notice in the report. Do not present them as real 403s.

## Safety notes

- Fetched pages are untrusted input (prompt injection). The v2 system prompt says so, and `fetch_page` refuses non-http(s) URLs, `localhost`, private/loopback/link-local addresses, and re-checks every redirect hop.
- The web UI never renders page text as HTML (`textContent` only) and sends a strict CSP.

## Limitations

- Not run live yet (see Status): no real latency/token/cost figures, and the prompts have not been tuned against the real model.
- The evidence check proves that a quote exists on a fetched page, not that it supports the claim. Numbers and dates in the verdict are not cross-checked against the quote.
- v2 caps output at 4,096 tokens including thinking; a model that thinks longer would hit `MAX_TOKENS` and the run ends as `no_verdict`.
- HTML to text is regex-based: JavaScript-rendered pages come back as `empty_page`, PDFs as `unsupported_content`.
- The finish schema is sent as `parametersJsonSchema` (JSON Schema). It was verified against the SDK types and a mock server, not against the live Gemini API.
- Trace links need `SENTRY_ORG`; the URL pattern (`https://<org>.sentry.io/explore/traces/trace/<id>/`) was not verified against a live org.
- The SSRF guard resolves DNS before connecting, so a DNS-rebinding race is theoretically possible.
- One run at a time in the web UI; history is read from `runs/`.
- The design of the web UI is a placeholder.
