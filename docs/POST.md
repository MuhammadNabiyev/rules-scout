---
title: My hackathon-rules agent read 160K tokens to answer six questions. Sentry's traces showed me why, then showed me what it was making up.
published: false
tags: devchallenge, sentrychallenge, ai, observability
cover_image: https://raw.githubusercontent.com/MuhammadNabiyev/rules-scout/main/docs/img/v1-waterfall.png
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

## What I Built

**Rules Scout** is a small agent that reads a hackathon or challenge page and answers the six questions I ask before entering any contest:

- Is my country eligible?
- Can I enter solo?
- Is it students-only?
- Is the prize real cash, and how much per place?
- What is the deadline, with timezone?
- What do I have to submit?

Every answer must carry a verbatim quote and the URL it came from. If it can't find one, it has to say **unverified** instead of guessing.

I built it because I enter a lot of online hackathons, and reading rules pages is slow and easy to get wrong. A "$28k prize" can turn out to be platform credits. "Open worldwide" can turn out to mean students only.

- **Model:** Google Gemini (`gemini-3.5-flash`, and `gemini-3.5-flash-lite` for the batch eval) through `@google/genai`.
- **Harness:** a hand-written tool loop in TypeScript on Node 22, with no agent framework. The tools are `fetch_page` / `fetch_pages`, `devpost_listing` (Devpost's public JSON), `extract_sections` and `finish`.
- **Three versions, kept side by side in the repo:** each one is the fix for what the previous one's traces showed. `--version v1|v2|v3` picks one.

## Demo

{% youtube xqQ-h5aw33o %}

There is also a local web UI (`npm run web`). Paste a URL, pick v1/v2/v3, get a verdict card with each field "stamped" verified or unverified and the quote underneath. A compare table shows the work behind each version, and every run links to its Sentry trace.

![Rules Scout web UI: v3 verdict with verbatim evidence](https://raw.githubusercontent.com/MuhammadNabiyev/rules-scout/main/docs/img/ui-verdict-v3.png)

## Code

{% github MuhammadNabiyev/rules-scout %}

The repo includes every run discussed below as JSON in `runs/`, so each number in this post can be checked.

## How I Traced My Agent with Sentry

`@sentry/node` v11, loaded before anything else with `node --import ./src/instrument.ts`:

```ts
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: version,            // "v1" | "v2" | "v3": one filter apart in Sentry
  tracesSampleRate: 1.0,
  integrations: [
    Sentry.googleGenAIIntegration({ recordInputs: true, recordOutputs: true }),
  ],
  tracePropagationTargets: [],     // don't leak trace headers to dev.to, Devpost or Google
});
```

- **Model calls are automatic.** The Google Gen AI integration hooks `@google/genai`, so every Gemini call becomes a `gen_ai.generate_content` span with model, input/output tokens, messages and tool definitions. I wrote zero code for that part.
- **The agent and its tools are manual spans.** `gen_ai.invoke_agent` ("Rules Scout v3") wraps the whole run. Each tool call is a `gen_ai.execute_tool` span with arguments, result size, bytes downloaded, batch size, and error status plus `error.type` when it fails.
- **Retries are spans too.** Each wait between model-call attempts is a `retry.backoff` span carrying the HTTP status, API error code, quota metric and the delay the server asked for. When the agent gives up, there is a `retry.give_up` span with error status.
- **Conversations.** Every run calls `Sentry.setConversationId(...)`, so each run shows up as a conversation in the Agents view.
- **Custom attributes.** `scout.*` attributes hold the numbers I wanted on the agent span: estimated cost, raw page bytes, largest context, retries and time spent waiting.

The result in Sentry's Agents view: cost, runs per version, tool calls per tool, and the conversations list.

![Sentry Agents view: estimated cost, runs per agent version, tool calls, conversations](https://raw.githubusercontent.com/MuhammadNabiyev/rules-scout/main/docs/img/agents-overview.png)

## What the Traces Showed

All three versions were run on the same page (this challenge's own page) with `gemini-3.5-flash`. These are single runs (n=1), straight from `runs/*.json`:

| | v1 naive | v2 digests | v3 batched |
|---|---|---|---|
| model calls | 4 | 10 (hit the step cap) | **5** |
| input tokens | 163,436 | 77,975 | **26,321** |
| latency | **17.8 s** | 83.5 s | 22.6 s |
| est. cost* | $0.278 | $0.148 | **$0.075** |
| fields verified with a quote | 0 of 6 (never checked) | 6 of 6 | **6 of 6** |

\*My estimate from a per-token price constant. On the free tier the real cost was $0.

### 1. v1: the price of raw HTML

v1 hands the raw HTML of each page straight to the model. Sentry's waterfall looks harmless: four model calls and three fetches, 17.8 s. Then I opened the `gen_ai.generate_content` spans one by one and read `gen_ai.usage.input_tokens`:

**1,559 → 36,507 → 53,441 → 71,929**

Every call re-sends the whole conversation, including every page fetched so far. To answer six questions it read 163,436 tokens. It answered them all, but nothing was checked against the pages (`unchecked` on every field).

![v1 trace in Sentry: four model calls, input tokens per call climbing to 71,929](https://raw.githubusercontent.com/MuhammadNabiyev/rules-scout/main/docs/img/v1-waterfall.png)

### 2. v2: cheaper, then a staircase

The v2 fix: `fetch_page` returns only an id, a title and an outline, and `extract_sections` returns the paragraphs around keywords. v2 also validates the verdict with zod, so any claim whose quote isn't found on a fetched page is forced to "unverified".

Input tokens dropped 52%. The trace, though, turned into a staircase: **ten** model calls, six separate `extract_sections` calls one after another, and a forced finish because it hit the step cap. Total 83.5 s, 4.7× slower than v1. One model call took **59 s**, and my retry loop had swallowed the error, so the trace couldn't tell me why.

![v2 trace in Sentry: ten sequential model calls, one 59 s call](https://raw.githubusercontent.com/MuhammadNabiyev/rules-scout/main/docs/img/v2-waterfall.png)

### 3. The 59 seconds: the free tier, made visible

The fix: parse the API error properly and record every retry wait as its own span. The next batch of runs hit the cause straight away:

`retry_backoff #1 after 429 RESOURCE_EXHAUSTED`, then #2, then #3: **37 s, 45 s, 45 s**. The quota metric was `generate_content_free_tier_requests`. The server's `retryDelay` was 37 s at first, then about an hour.

My old loop retried blindly three times, and every one of those waits was pointless. Now a 429 whose server delay is longer than the remaining retry budget stops the run right away as `quota_exhausted`, with a `retry.give_up` span. The eval runner waits out per-minute quotas between cases and stops on longer ones.

![Sentry trace with three retry_backoff spans after 429 RESOURCE_EXHAUSTED](https://raw.githubusercontent.com/MuhammadNabiyev/rules-scout/main/docs/img/v1-429-retries.png)

### 4. v3: fewer calls, flat context

The v2 trace showed one sequential call per small question, plus a context that kept growing. v3 makes these changes:

- `fetch_pages(urls[])` fetches up to six pages in parallel, and `extract_sections` takes several pages and many keywords in one call. Several function calls in one model turn run concurrently.
- Once the model has seen a tool result, older results are folded into **digests** that keep the quotable lines. Evidence is still checked against the stored pages, not the prompt.
- The model sees its remaining call budget on every turn.

Result on the same page: **5 calls, 26,321 input tokens (−84% vs v1, −66% vs v2), 22.6 s, all six fields verified with quotes.**

![v3 trace in Sentry: parallel fetch, five model calls](https://raw.githubusercontent.com/MuhammadNabiyev/rules-scout/main/docs/img/v3-waterfall.png)

### 5. Devpost returned 403, and v1 made up quotes

During a batch eval, Devpost started answering `fetch_page` with **HTTP 403**. In Sentry those are `gen_ai.execute_tool` spans with error status and `error.type: http_403`, which made them easy to find.

What each version did next was the most useful thing the traces showed me:

- **v1** (Cloud9 hackathon, both fetches 403) still returned a full verdict with five "quotes". The audit found **0 of 5** on any page it fetched. Three were invented outright, and the other two were copied from Devpost's raw listing JSON. One of the invented ones:
  > "Devpost hackathons standardly allow solo participants unless specified otherwise in rules."
- **v2/v3** got the same block and answered **unverified**. v3 even overruled the model's own guess of a $15,000 prize because no fetched page contained the quote.

### 6. What I'm still fixing (honest part)

On a 6-page batch with the smaller `gemini-3.5-flash-lite`, v3 used the fewest tokens (80,754 against v2's 125,207 and v1's 234,202), but it also said "unknown" more often. The run JSONs showed two causes:

1. **Invented URLs.** The model guessed rules URLs such as `dev.to/sentry-agent-tracing-challenge-contest-rules`, got 404s, and never fetched the real rules pages linked from the challenge page. v3 now surfaces the discovered `rules_links` first and refuses any URL it hasn't actually seen, returning `url_not_discovered` with the allowed links.
2. **Formatting-sensitive quote matching.** A quote that differed only in curly quotes or line breaks failed the check. The matcher now tolerates formatting only (case, whitespace, quote marks, dashes, `…` fragments in order). Paraphrases and changed numbers are still rejected. Replaying the stored runs, 5 of the 11 rejected claims now pass. The other 6 were statements about the 403, not text on any page, and they stay rejected.

Same 6-page batch, `gemini-3.5-flash-lite`, graded only where I checked the answer by hand (10 fields):

| | input tokens | correct | unknown | wrong | evidence checked |
|---|---|---|---|---|---|
| v1 | 234,202 | 10 | 0 | 0 | no (and it invents quotes on 403) |
| v2 | 125,207 | 6 | 4 | 0 | yes |
| v3 before the fixes | 80,754 | 4 | 6 | 0 | yes |
| **v3 after the fixes** | **89,907** | **9** | **1** | **0** | **yes** |

v1's 10 correct answers sound good until you remember it answers just as confidently when a page is blocked. v3 now gets 9 of 10 right with a quote it actually found, for 38% of v1's tokens. The remaining "unknown" is Codegeist's solo rule: v3 couldn't quote it from the pages it reached, so it reports unknown instead of guessing.

## Traces and Screenshots

All screenshots above are from my Sentry project (`rules-scout`):

1. **Agents view** (cost, runs per version, tool calls, conversations): `agents-overview.png`
2. **v1 trace:** four model calls, token growth per call, 17.8 s
3. **v2 trace:** ten sequential calls, a 59 s call, step cap
4. **Quota trace:** three `retry.backoff` spans after `429 RESOURCE_EXHAUSTED` (37 s, 45 s, 45 s)
5. **v3 trace:** parallel `fetch_pages`, five model calls, 22.6 s

The demo video walks through the same traces, with each span highlighted.

## Bonus

- **Broken tool calls:** real HTTP 403s from Devpost show up as `gen_ai.execute_tool` spans with error status. They led straight to v1's invented quotes, and to the "never construct URLs" fix after v3's 404s.
- **Wasted tokens:** v1's input tokens per call (1,559 → 71,929) were the reason for v2, and v2's ten-call staircase was the reason for v3. 163,436 → 26,321 tokens for the same six answers.
- **Wasted time:** the `retry.backoff` spans turned an unexplained 59 s call into a measured free-tier quota problem. The agent now stops on it instead of waiting.
- **Conversations:** each run sets a conversation id, so v1/v2/v3 runs sit side by side in the Agents → Conversations view with their tools, errors and cost.
- **A surprise:** I requested `gemini-3.5-flash`, but Sentry recorded the response model as `gemini-3.6-flash` and priced the runs by that. The alias had moved, and I only noticed because Sentry showed it.

*Solo entry. The agent under test uses Gemini. I wrote the code with AI coding assistants (Claude Code, Codex). The demo narration is Microsoft Edge text-to-speech.*
