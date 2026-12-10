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
  eval table         npm run eval -- --version v1 / v2 / v3  (saved as runs/eval-*.json)
  hallucinated cites v1 verdict.validation.audit  (claims_with_quote vs quotes_found)   | v2/v3 verdict.validation.forced_unverified
  retries            runs/*.json -> steps[].retries[] (status, code, quota_metric, server_delay_ms, wait_ms, waited_ms), totals.retry_wait_ms
                                                                                         | Sentry: retry.backoff spans (scout.retry.*), failed gen_ai.generate_content siblings
  context size       runs/*.json -> steps[].context_chars, digested_turns, totals.context_chars_max   (v3 pruning)
  batching           runs/*.json -> totals.max_calls_per_turn, partial_tool_failures, tool_calls[].batch_size / batch_failed

Live runs so far (gemini-3.5-flash, real Sentry, 2026-12-10, one run each, so n=1, not medians). Source: runs/20261210-063548-318-v1.json and runs/20261210-063349-437-v2.json
  v1: 4 model calls, input tokens per call 1,559 -> 36,507 -> 53,441 -> 71,929 (raw HTML re-sent every turn), 163,436 in / 3,648 out, est. $0.278, 17.8 s, 192,466 raw page bytes. Cash prize came back "MIXED", nothing verified.
  v2: 10 model calls, 77,975 in (-52% vs v1) / 3,444 out, est. $0.148, 83.5 s (4.7x slower than v1). Six extract_sections calls one after another, forced finish at the step cap (step 10).
      Steps 7 and 8 each had model_retries=2; step 8 took 59,197 ms. The old retry loop threw the error away, so the CAUSE IS UNKNOWN for that run
      (a 429 with a server retryDelay honoured up to 45 s is the likely candidate, unconfirmed). v3 records status/code/quota/delay per retry; take the cause from a v3 or v2 re-run, not from this guess.
  v3: 5 model calls, 26,321 in (-84% vs v1, -66% vs v2) / 3,988 out, est. $0.075, 22.6 s, 6 of 6 fields verified, 0 retries. Source: runs/20261210-065547-365-v3.json (n=1).
      Call 2 was fetch_pages + extract_sections in one turn (max_calls_per_turn 2); context_chars per call 358 -> 6,307 -> 11,349 -> 16,334 -> 19,589 with digested_turns 0,0,1,2,3.
  Quota: later v1 runs (runs/20261210-065621-751-v1.json, 065838-404, 070105-227) died with 429 RESOURCE_EXHAUSTED on
      generativelanguage.googleapis.com/generate_content_free_tier_requests; the server's retryDelay was 37 s, then 3,780 s down to 3,445 s (about an hour). The old loop capped every wait at 45 s and retried
      three times blind (model_error after 128 to 136 s spent in that one model call). The earlier 59 s v2 call is attributed to the same free-tier quota (the project owner's reading); that run itself did not record the error.
      Since then every version stops on such a 429 as outcome quota_exhausted instead of retrying (see "How I fixed it").

Second live batch, gemini-3.5-flash-lite, 2026-12-10 07:14 to 07:17 (runs/20261210-0714*..0716*, runs/eval-2026-12-10T07-1*). One run per case and version (n=1 each):
  REAL Devpost 403: v1 fetch_page http_403 (cloud9, steps 1 and 3 of runs/20261210-071633-985-v1.json), v2/v3 typed error "blocked" (zyrelyx: runs/20261210-071431-400-v3.json). fault_injected=false on all of them.
  v1 cloud9: both page fetches 403, still a full verdict; validation.audit claims_with_quote=5 quotes_found=0. 3 quotes generic/invented (eligible_country, solo_allowed, students_only; empty source_url), 2 from raw devpost_listing JSON (cash, deadline) that v1's audit does not search.
  v3 zyrelyx: called devpost_listing at step 2 right after the blocked fetch_pages (followed the fallback); 4 claims forced unverified (cash_prize, deadline, what_to_submit, red_flags[0]);
      defects: double slash in a model-built URL ("...devpost.com//rules"), and listing output not in the evidence store -> fixed (v3 only).
  v3 presage (runs/20261210-071415-056-v3.json): cash_prize and deadline "unknown", reason reported_unknown, 6 steps, 26,030 in; v2 on the same page (runs/20261210-071517-952-v2.json) verified both. Defect confirmed: digest dropped the value lines + page-order budget -> coverage-first extraction and value-aware digest (v3 only). NOT re-run live with the model.
  Quota: all three eval batches stopped on 429 GenerateRequestsPerMinutePerProjectPerModel-FreeTier, server delay 59,000 ms (v3 stopped at case 4, cloud9, after 3 finished cases: quota_exhausted, remaining_budget_ms 30,000; v2 stopped at zyrelyx, budget 45,000; v1 at codegeist, budget 45,000).
      Eval runner now waits that delay once (<= 120 s, not per-day) and re-runs the case.

Third live batch, gemini-3.5-flash-lite, 07:35 to 07:41 (runs/eval-2026-12-10T07-37-15-799Z-v3.json, ...07-39-15-320Z-v2.json, ...07-41-09-306Z-v1.json, runs/20261210-0735*..0741*). Eval runner waited out the one-minute quota once per batch and re-ran the case (quota_waits 53,339 / 54,690 / 54,586 ms): all three batches completed, 6 cases each.
  Tokens in over 6 cases: v3 80,754 (out 4,091), v2 125,207 (out 3,648), v1 234,202 (out 2,601). Graded cases (dev-sentry 4 fields, dev-presage 2, devpost-codegeist 4 = 10): v3 4 correct / 6 unknown, v2 6 correct, v1 10 correct (v1 unchecked).
  v3 causes: (1) invented URLs: runs/20261210-073525-137-v3.json fetched dev.to/sentry-agent-tracing-challenge-contest-rules and dev.to/general-contest-official-rules (not_found) and never the linked /page/... rules pages; 20261210-073536-671-v3.json fetched a github.com path (not_found).
  (2) forced unverified although correct: dev-sentry cash_prize quote "Top Prize / Three winners: $1000 USD each" and deadline "- Submissions due: / December 27, 2026" (digest two-line form), dev-presage cash_prize "Top Prize / Four winners: $300 USD each", cloud9 listing quotes prize_amount: "$25,000" / submission_period: "Nov 17, 2026 - Jan 12, 2027".
  Offline re-check (scripts/recheck-rejected.ts, live pages, no model): 11 forced claims in the 0735-0737 v3 runs; 5 pass the formatting-tolerant matcher; 6 do not (all are statements about the 403, not page text). Not re-run live with the model.

Facts measured on 2026-12-10 BEFORE any live agent run (curl, plain GET). Re-measure from runs/*.json before quoting:
  raw HTML size: dev.to/challenges/sentry-2026-12-02 = 93,464 bytes; cloud9.devpost.com/rules = 174,636; codegeist2026.devpost.com/rules = 171,156
  Devpost sub-pages (/rules) answered HTTP 200, NOT 403, for curl, Node fetch and the RulesScout user agent from this machine.
  => At that time the "Devpost returns 403" story was NOT reproduced. It WAS observed for real in the flash-lite batch above (later the same day), so the 403 section can use real runs (fault_injected=false).
     Keep --inject-block devpost.com (spans carry scout.fault_injected=true) only as a repeatable demo switch, labelled as injected. Never present injected 403s as real.
-->

---
title: TODO (e.g. "My hackathon-rules agent read 90 KB of HTML per page. Sentry showed me where the tokens went, then where the time went")
published: false
tags: devchallenge, sentrychallenge
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

## What I Built

TODO: one paragraph. Rules Scout reads a hackathon or challenge page and answers: is my country eligible, can I enter solo, is it students-only, is the prize real cash (how much per place), what is the deadline (with timezone), what do I have to submit, any red flags. Every claim carries a verbatim quote and the URL it came from, otherwise it says "unverified".

- Audience: TODO
- Model and harness: Google Gemini `gemini-3.5-flash` (default; TODO confirm the model used for the final numbers) through `@google/genai`, a hand-written tool loop (no agent framework), tools: `fetch_page`/`fetch_pages`, `devpost_listing`, `extract_sections`, `finish`.
- Three versions on purpose, each fixed from what the previous one's traces showed: **v1** the naive first attempt (raw HTML in the context), **v2** reduced tool output + typed errors + evidence enforcement (fewer tokens, but 10 sequential model calls and a latency spike), **v3** batched tools, pruned history, visible and bounded retries, a step budget the model can see.

## Demo

TODO: video or GIF of `npm run web` (paste URL, v1/v2/v3 toggle, verdict card with quotes, trace link). Optional: short screen capture of the Sentry trace view.

## Code

TODO: public repo link (optional on this challenge).

## How I Traced My Agent with Sentry

TODO: write this once the screenshots exist. Points to cover, all true of the code today:

- `@sentry/node` v11, preloaded with `--import ./src/instrument.ts` so the **Google Gen AI integration** (`googleGenAIIntegration`, `recordInputs`/`recordOutputs`) hooks `@google/genai` and creates the model-call spans automatically (op `gen_ai.generate_content`, model, token usage, inputs/outputs, tool definitions).
- Manual spans for the parts no integration can know about: `gen_ai.invoke_agent` ("Rules Scout v1/v2/v3") around the whole run and `gen_ai.execute_tool` around each tool call (tool name, arguments, result, bytes downloaded, batch size, error status and `error.type`). v3 adds a `retry.backoff` span around every wait between model-call attempts, with the HTTP status, API error code, quota metric and the delay the server asked for.
- Span tree: TODO screenshot of one v3 trace (and one v2 trace for the contrast).
- Conversations: every run sets `Sentry.setConversationId(...)` and `Sentry.setUser(...)`; TODO screenshot of the Conversations view.
- Environment = agent version, so v1, v2 and v3 are one filter apart.
- Custom attributes (`scout.*`): version, url, tokens, estimated cost, raw page bytes, tool output chars, retries and time spent waiting for them, partial batch failures, calls per turn, largest context.

## What the Traces Showed

### Performance (latency, tokens, cost)

| | v1 (naive) | v2 (fixed) | v3 (batched) |
|---|---|---|---|
| model calls per run | 4 (n=1) | 10 (n=1) | TODO |
| input tokens per run | 163,436 (n=1) | 77,975 (n=1) | TODO |
| output tokens per run | 3,648 (n=1) | 3,444 (n=1) | TODO |
| latency per run | 17.8 s (n=1) | 83.5 s (n=1) | TODO |
| estimated cost per run | $0.278 (n=1) | $0.148 (n=1) | TODO |
| model retries / time waiting | 0 / TODO | 4 / TODO (step 8 alone took 59.2 s) | TODO |
| tool errors | 0 (n=1) | 0 (n=1) | TODO |

TODO: replace the n=1 cells with medians over several runs (`npm run eval`, `runs/*.json`).
TODO: say which model and that cost is an estimate (price per 1M tokens in `src/pricing.ts`; free tier is $0 in reality).
TODO: screenshot of the slowest span (v2 step 8) and of token growth across steps in a v1 trace (1,559 -> 36,507 -> 53,441 -> 71,929 input tokens per call).

### What went wrong

Observed so far (live runs, see the note at the top; add a trace screenshot for each, drop any item a trace does not support):

0. **Free-tier quota, not the agent.** Several v1 runs ended as `model_error` after 128 to 136 s in the failing model call: 429 RESOURCE_EXHAUSTED, quota metric `generate_content_free_tier_requests`, the server asking for 37 s and then about an hour, and three blind 45 s retries in between. TODO: screenshot of the failed run with its `retry.backoff` spans (runs/20261210-0656*, 0658*, 0701*).
1. **v1: raw HTML in the context.** One `fetch_page` result is raw HTML; the history is re-sent every turn, so input tokens per call went 1,559 -> 36,507 -> 53,441 -> 71,929. Cash prize came back "MIXED" and nothing was verified. TODO: bytes/tokens of the `fetch_page` span.
2. **v2: cheaper per call, slower overall.** Input tokens -52%, but 10 model calls, six `extract_sections` calls one after another, and the run ended on the step cap (forced finish at step 10). Total 83.5 s against 17.8 s for v1. TODO: trace screenshot showing the staircase of sequential tool spans.
3. **v2: a 59 s model call.** Steps 7 and 8 each retried twice; step 8 took 59,197 ms. The retry loop discarded the error, so that trace could not say why. The later quota failures (item 0) are the likely cause, but the v2 run itself has no record of it: say "attributed", not "recorded". TODO: if a v2 re-run hits a retry, use its `steps[].retries[]` as the proof.
4. **Blocked pages: a real 403, and three agents that handled it differently.** The same kind of Devpost pages that answered 200 earlier that day answered 403 in the flash-lite batch (`fault_injected: false`). v1 read the 403 body like a page (`error_type: http_403`, 5.5 kB of error page in its context); v2 and v3 got the typed error `blocked` with a suggested fallback and both v3 runs called `devpost_listing` on the next step. TODO: screenshot of the v3 trace (failed `fetch_pages` span, then `devpost_listing`) next to the v1 trace (runs/20261210-071633-985-v1.json vs runs/20261210-071431-400-v3.json).
5. **Confident answers without evidence (v1, cloud9).** Both fetches were 403 and v1 still returned a full verdict with 5 quotes; its own audit found 0 of 5 on any fetched page (`validation.audit`: `claims_with_quote: 5`, `quotes_found: 0`). Three quotes are generic and invented (for example "Devpost hackathons standardly allow solo participants unless specified otherwise in rules.", empty `source_url`); two (cash prize, deadline) came from the raw listing JSON, which v1's audit does not search. Nothing is marked unverified, so the reader sees a confident answer. v2/v3 force a claim without a matching quote to `unverified`.
5b. **v3 had its own bugs, found in the same batch.** (a) zyrelyx: the model built `...devpost.com//rules` and the listing facts it then claimed (15,000 USD, 2026-12-31) were forced `unverified` because the listing output was never in the evidence store. (b) presage: v3 returned prize and deadline as `unknown` while v2 verified both; the digest of old extractions kept only keyword-hit lines, so the amount and the date (on the line after `- Submissions due:`) vanished from the history. A tool-output cap had traded accuracy for tokens. TODO: screenshot of the two v3 presage extraction spans before and after (the "before" is runs/20261210-071415-056-v3.json; the "after" needs a live re-run).
6. Anything else the traces surprised me with. TODO

### How I fixed it

**v1 to v2** (fixed what the first traces showed):

- `fetch_page` returns an id, title, size, outline; `extract_sections` returns only the paragraphs around keywords.
- Typed errors for blocked / not found / rate limited, a suggested fallback tool, and the rule that a URL is never requested again after a refusal and at most once more after a transient failure.
- Step cap with `finish` forced on the last step, output token cap.
- Verdict validated with zod; every claim must have a quote that really occurs in a fetched page, otherwise it is forced to "unverified".

**v2 to v3** (fixed what the v2 traces showed; v1 and v2 stay in the repo unchanged for the comparison):

- *Fewer model calls.* `fetch_pages(urls[])` downloads up to six pages in parallel; `extract_sections` takes several page ids and many keywords in one call; several function calls in one model turn run concurrently (fetches first, then `extract_sections`, then `finish`), so "fetch the linked rules pages and extract from everything" is one turn.
- *Flat context.* After the model has seen a tool result, older results are replaced in the history by a digest (page ids, titles, the keyword-bearing lines, quotable verbatim). Only the latest tool turn stays in full. Evidence is still checked against the page store, not against the prompt. TODO: chart of `steps[].context_chars` for v2 vs v3.
- *Retries you can see and that cannot run away.* Exponential backoff with full jitter, the server's `retryDelay` honoured, a 30 s cap on total waiting per model call (give up early instead of a 59 s stall), transport errors retried. Every retry is a record in the run JSON and its own `retry.backoff` span with `scout.retry.status`, `scout.retry.error_code`, `scout.retry.quota_metric`, `scout.retry.server_delay_ms`. TODO: screenshot of a trace with a retry span next to the failed `gen_ai.generate_content`; only if one actually happened (it can be provoked on a free-tier key with several quick runs).
- *A budget the model can see.* The first prompt and every tool result carry the number of model calls left and an instruction to finish; the last call only allows `finish`. Target: 5 calls or fewer. TODO: did it get there? (`totals.steps`)
- Same evidence enforcement as v2.

**v3 fixes after the flash-lite batch** (v1 and v2 untouched):

- *URL hygiene.* `fetch_pages` collapses repeated slashes and drops fragments before fetching and reports `normalised_urls`.
- *Follow the fallback.* A typed `blocked` error on a `*.devpost.com` page now comes with a `next_action` (`devpost_listing`, with the query) in the tool result, and the v3 prompt says the next turn must call it. Both blocked v3 runs already did; this makes it explicit instead of luck.
- *Listing facts can verify.* The `devpost_listing` JSON is stored with the page store as evidence (source URL = the API URL), so a quote such as `"prize_amount":"$15,000"` is found; the report labels it "devpost listing API". v2's evidence corpus is unchanged. The listing has no eligibility data, so those fields stay unknown.
- *Coverage-first extraction and a value-aware digest.* One 8,000-char budget across all pages, every keyword and page gets its best paragraph before any gets a second; the digest keeps a hit line with the line after it and ranks lines with an amount or a date first (up to 10 lines of 260 chars). Checked against the live dev.to presage page: "Top Prize" with "Four winners: $300 USD each", and "- Submissions due:" with "December 27, 2026 11:59 PM PT" are in the extraction and in the digest. Cost: the first extraction is larger than before, so the saving from pruning is a flatter slope (a later call grows by roughly half as much as in v2 in the synthetic test), not a smaller first call.
- *No invented URLs.* `fetch_pages` starts its result with `rules_links` (the rules, terms and eligibility pages linked from what was fetched, best first) and refuses every URL that is not the input URL, a fetched page or a link seen on a fetched page (`url_not_discovered`, no request made, with `allowed_rules_links`). Cause: the second flash-lite batch, where v3 guessed contest-rules URLs, got two not_found and never fetched the real ones. The prompt says never to construct a URL.
- *A quote check that ignores formatting, and nothing else.* Case, whitespace and line breaks, curly vs straight quotes and dashes, bullets, markdown, table pipes, HTML tags, a " / " that joins two lines, and `...` between fragments (in order). Paraphrases, changed numbers or dates and out-of-order fragments are still rejected. A claim that passes only this way carries `match: formatting_tolerant`. Every forced claim is logged with the claimed quote and the closest page text (`validation.rejected`). TODO: a screenshot of a rejected claim with its closest page text in the web UI.
- *Eval batches survive a one-minute quota.* In `npm run eval` only: a case that ends `quota_exhausted` with a server delay of 120 s or less on a per-minute quota is retried once after that delay (plus up to 10 % jitter); long or per-day quotas still stop the batch.

**Quota-aware stop (all versions, shared classifier in `src/agent/retry.ts`):** a 429 whose server `retryDelay` is longer than the remaining retry budget (v3: what is left of 30 s; v1/v2, which have no total budget: one 45 s wait) is not retried. The run ends as `quota_exhausted`, the step records `failure.reason`, quota metric and server delay, `run.quota` holds the same, and a `retry.give_up` span (status error) sits next to the failed `gen_ai.generate_content`. A per-day quota id also stops at once. `npm run eval` stops the whole batch on it, prints what finished and what did not, and exits 3. The web compare table takes medians over verdict runs only and shows a "Failed" column (for example "3 × 429 quota"). TODO: before/after trace of the same quota failure (v1 old: 3 blind waits; now: one wait of 37 s, then stop).

Eval table (`npm run eval`): TODO paste the v1, v2 and v3 tables. Say which cases are verified and which are not graded.

## Traces and Screenshots

REQUIRED by the template. TODO:

- Sentry trace of a v1 run (screenshot + link if public)
- Sentry trace of a v2 run
- Sentry trace of a v3 run (batched fetch, one extraction turn, pruned context)
- A failed run with a `retry.give_up` span (quota_exhausted) next to the failed model call
- A `retry.backoff` span with its `scout.retry.*` attributes, next to the failed model call (only if it happened)
- Agents / AI view overview
- Conversations view
- A failed tool call (`execute_tool` span with error status)

## Bonus

TODO (optional, delete if unused): Conversations, broken tool calls, wasted tokens, with the trace evidence for each.

## Team and AI disclosure

TODO: solo entry. State how AI was used (the agent under test uses Gemini; the code was written with AI assistance if true). This section is not in the DEV template; keep it short or drop it.
