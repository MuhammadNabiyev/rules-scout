<!--
SKELETON. Nothing in here is a result yet. Every TODO must be replaced with a number or screenshot that comes
from a real run (runs/*.json for exact figures, Sentry for screenshots). Delete this comment block before publishing.

Template source: https://dev.to/challenges/sentry-2026-12-02 (headings below follow it; "Traces and Screenshots" is REQUIRED there).
Deadline per that page: Dec 27, 2026, 11:59 PM PST. Prizes need an English post. One post per team.

Where each number comes from
  latency            runs/<ts>-<version>.json -> latency_ms, steps[].latency_ms        | Sentry: span duration of gen_ai.invoke_agent
  tokens in/out      runs/*.json -> totals.tokens_in / tokens_out, steps[]              | Sentry: gen_ai.usage.input_tokens / output_tokens on gen_ai.generate_content spans
  cost               runs/*.json -> totals.cost_usd_estimate (ESTIMATE, see README)     | Sentry: scout.cost_usd_estimate on the agent span
  page bytes         runs/*.json -> totals.page_bytes_raw, tool_calls[].raw_bytes       | Sentry: scout.tool.raw_bytes on execute_tool spans
  tool failures      runs/*.json -> totals.tool_errors, tool_calls[].error_type         | Sentry: execute_tool spans with status error, error.type
  eval table         npm run eval -- --version v1 / v2  (saved as runs/eval-*.json)
  hallucinated cites v1 verdict.validation.audit  (claims_with_quote vs quotes_found)   | v2 verdict.validation.forced_unverified

Facts measured on 2026-12-10 BEFORE any live agent run (curl, plain GET). Re-measure from runs/*.json before quoting:
  raw HTML size: dev.to/challenges/sentry-2026-12-02 = 93,464 bytes; cloud9.devpost.com/rules = 174,636; codegeist2026.devpost.com/rules = 171,156
  Devpost sub-pages (/rules) answered HTTP 200, NOT 403, for curl, Node fetch and the RulesScout user agent from this machine.
  => The "Devpost returns 403" story is NOT reproduced. Either find a real 403 in a live run, or label the 403 section as
     a fault-injection experiment (--inject-block devpost.com; spans carry scout.fault_injected=true). Never present injected 403s as real.
-->

---
title: TODO (e.g. "My hackathon-rules agent read 90 KB of HTML per page. Sentry showed me where the tokens went")
published: false
tags: devchallenge, sentrychallenge
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

## What I Built

TODO: one paragraph. Rules Scout reads a hackathon or challenge page and answers: is my country eligible, can I enter solo, is it students-only, is the prize real cash (how much per place), what is the deadline (with timezone), what do I have to submit, any red flags. Every claim carries a verbatim quote and the URL it came from, otherwise it says "unverified".

- Audience: TODO
- Model and harness: Google Gemini `TODO model name` through `@google/genai`, a hand-written tool loop (no agent framework), tools: `fetch_page`, `devpost_listing`, `extract_sections`, `finish`.
- Two versions on purpose: **v1** the naive first attempt, **v2** the version fixed from what the traces showed.

## Demo

TODO: video or GIF of `npm run web` (paste URL, v1/v2 toggle, verdict card with quotes, trace link). Optional: short screen capture of the Sentry trace view.

## Code

TODO: public repo link (optional on this challenge).

## How I Traced My Agent with Sentry

TODO: write this once the screenshots exist. Points to cover, all true of the code today:

- `@sentry/node` v11, preloaded with `--import ./src/instrument.ts` so the **Google Gen AI integration** (`googleGenAIIntegration`, `recordInputs`/`recordOutputs`) hooks `@google/genai` and creates the model-call spans automatically (op `gen_ai.generate_content`, model, token usage, inputs/outputs, tool definitions).
- Manual spans for the parts no integration can know about: `gen_ai.invoke_agent` ("Rules Scout v1/v2") around the whole run and `gen_ai.execute_tool` around each tool call (tool name, arguments, result, bytes downloaded, error status and `error.type`).
- Span tree: TODO screenshot of one v2 trace.
- Conversations: every run sets `Sentry.setConversationId(...)` and `Sentry.setUser(...)`; TODO screenshot of the Conversations view.
- Environment = agent version, so v1 and v2 are one filter apart.
- Custom attributes (`scout.*`): version, url, tokens, estimated cost, raw page bytes, tool output chars, retries.

## What the Traces Showed

### Performance (latency, tokens, cost)

| | v1 (naive) | v2 (fixed) |
|---|---|---|
| model calls per run (median) | TODO | TODO |
| input tokens per run (median) | TODO | TODO |
| output tokens per run (median) | TODO | TODO |
| latency per run (median) | TODO | TODO |
| estimated cost per run | TODO | TODO |
| tool errors | TODO | TODO |

TODO: say which model and that cost is an estimate (price per 1M tokens in `src/pricing.ts`; free tier is $0 in reality).
TODO: screenshot of the slowest span and of token growth across steps in a v1 trace.

### What went wrong

TODO: only list what was actually observed in traces. Candidates to confirm or delete (do not keep one that did not happen):

1. Raw HTML in the context. TODO: bytes/tokens of a `fetch_page` result, and how the prompt token count grows at each later step because the history is re-sent.
2. Rate limits / retries (`scout.model_retries`, failed `gen_ai.generate_content` spans) TODO: did it happen?
3. Blocked pages / 403 and retry loops. TODO: real or injected? (see notes at the top)
4. Confident answers without evidence. TODO: v1 `validation.audit` (quotes given vs quotes found on the page).
5. Anything else the traces surprised me with. TODO

### How I fixed it

TODO: one subsection per observed problem, each with "trace before / trace after". The fixes that exist in v2:

- `fetch_page` returns an id, title, size, outline; `extract_sections` returns only the paragraphs around keywords.
- Typed errors for blocked / not found / rate limited, a suggested fallback tool, and the rule that a URL is never requested again after a refusal and at most once more after a transient failure.
- Step cap with `finish` forced on the last step, output token cap.
- Verdict validated with zod; every claim must have a quote that really occurs in a fetched page, otherwise it is forced to "unverified".

Eval table (`npm run eval`): TODO paste the v1 and v2 tables. Say which cases are verified and which are not graded.

## Traces and Screenshots

REQUIRED by the template. TODO:

- Sentry trace of a v1 run (screenshot + link if public)
- Sentry trace of a v2 run
- Agents / AI view overview
- Conversations view
- A failed tool call (`execute_tool` span with error status)

## Bonus

TODO (optional, delete if unused): Conversations, broken tool calls, wasted tokens, with the trace evidence for each.

## Team and AI disclosure

TODO: solo entry. State how AI was used (the agent under test uses Gemini; the code was written with AI assistance if true). This section is not in the DEV template; keep it short or drop it.
