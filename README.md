# copilot-thinking-retry

A [Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli) **extension** that survives this error when you use a BYOK / BYOM endpoint that speaks the Anthropic Messages API:

```
400 The `content[].thinking` in the thinking mode must be passed back to the API.
```

It is a **workaround, not a fix.** It does not stop the provider or the CLI from producing the error. It stops the error leaving your session dead.

---

## Who this is for

You are hitting this 400 and you are using an **Anthropic-compatible endpoint with extended thinking enabled** — a proxy, a gateway, or a provider exposing `/v1/messages` with a thinking-capable model.

That is the whole audience. If your provider does not use the Anthropic Messages protocol, or does not use thinking blocks, this error does not apply to you and this extension does nothing.

> **This is not "all BYOK is broken".** It is a specific protocol-compatibility failure, and it is reproducible.

## Why the error happens

With thinking enabled, the assistant's reply contains a `thinking` block. When Copilot CLI replays conversation history on the next request, that history must carry those blocks back to the API or the API rejects the request outright.

The failure correlates almost perfectly with one shape: an assistant turn whose `content` is **empty** but which issued a **tool call** — a pure `tool_use` turn with no prose. In measurements taken while developing this (880 occurrences in real session logs), **100%** of the 400s followed exactly that shape, and **zero** followed a turn that contained any text.

So the practical trigger is:

- thinking mode on
- the model emits a tool call with no accompanying sentence
- history replay reconstitutes that turn without its thinking block
- next request → `400`

## What the extension does

Two independent behaviours. Both are on by default.

| | Trigger | Action |
|---|---|---|
| **Recovery** | The CLI raises `session.error` with the thinking-400 signature | Waits briefly, then sends `continue` as a fresh user message so the session resumes instead of sitting dead |
| **Prevention** | First user turn of a session, and again after any relapse into a text-less tool turn | Injects one line of context telling the model to write a sentence before calling a tool |

The reminder is **not** per-call. It is injected once per session, then only re-armed if the bad shape reappears (max 3 injections per session by default).

Nothing is ever written to your `copilot-instructions.md` or any repo file. The reminder exists only in request context.

## Install

Requirements: Copilot CLI with extensions enabled (`--experimental`, or `/settings experimental on` — if you already have `"experimental": true` in `settings.json`, you're set).

### Windows (PowerShell)

```powershell
git clone https://github.com/aarondglover/copilot-thinking-retry "$env:USERPROFILE\.copilot\extensions\thinking-retry"
```

### macOS / Linux

```bash
git clone https://github.com/aarondglover/copilot-thinking-retry ~/.copilot/extensions/thinking-retry
```

The folder name matters — it must be `thinking-retry`, and `extension.mjs` must sit directly inside it:

```
~/.copilot/extensions/
└── thinking-retry/
    └── extension.mjs
```

**Manual install instead of clone:** create that folder, drop `extension.mjs` in it. That's the entire install.

### First run

Extensions load at session start. Start a **new** interactive session, or restart / `--resume` an existing one. You'll be asked once to trust the folder and approve the launch; the approval is remembered.

Verify it's live:

```powershell
Get-Content "$env:USERPROFILE\.copilot\thinking-retry.log" -Tail 5
```

```bash
tail -5 ~/.copilot/thinking-retry.log
```

A healthy start looks like:

```
2026-01-01T00:00:00.000Z joined session <id> (continue max 5, delay 750ms, rule on)
2026-01-01T00:00:00.100Z rule injected 1/3 for <id> (first turn)
```

And when a 400 is caught and recovered:

```
2026-01-01T00:00:10.000Z errorOccurred armed :: ... content[].thinking ...
2026-01-01T00:00:10.010Z nudge 1/5 in 750ms (session.error)
2026-01-01T00:00:10.900Z nudge sent messageId=<id>
```

## Tuning

Set these as environment variables — in your shell, or in `settings.json` under `env`.
A ready-to-paste block lives in [`settings.sample.json`](settings.sample.json):

```json
{
  "experimental": true,
  "env": {
    "THINKING_RULE_DISABLE": "1"
  }
}
```

Note what is *not* there: `THINKING_CONTINUE_PROMPT`. Setting it forces one fixed string for
every nudge and therefore **disables** the three-mode selection below. Rely on the built-in
default instead unless you specifically want a single unconditional message.

The prompt matters more than it looks. Plain `continue` invites the model to invent the next
step even when the previous instruction had already finished. The wording above instead does
three things: it says the 400 was transport-level (so the model does not try to "fix" output
that was fine), it resumes an unfinished instruction from where it stopped, and it refuses new
work or re-runs. That distinction — *unfinished instruction* versus *nothing outstanding* — is
what keeps a long autonomous run alive without turning one 400 into a runaway.

### How the nudge is chosen

The 400 says nothing about what was in flight, so the extension reads that from the event
stream and sends one of three fixed strings. All three end in "stop if nothing is outstanding",
so a wrong guess costs a sentence rather than a tool run.

| Evidence at error time | Mode | Nudge |
|---|---|---|
| `tool.execution_complete` after the last `assistant.message` | `result` | act on that result |
| `tool.execution_start` with no matching completion | `tool` | re-run only if safe, else resume |
| neither | `idle` | qualified `continue` |

Override individually with `THINKING_PROMPT_RESULT` / `THINKING_PROMPT_TOOL`; setting
`THINKING_CONTINUE_PROMPT` forces one string for every mode.

The log records `mode=result|tool|idle` on each nudge, plus a one-off
`event stream: tool events visible to extension` per session. If that line never appears, the
extension is not receiving tool events — every nudge will fall back to `idle`, and the mode
selection is effectively off.

| Variable | Default | Meaning |
|---|---|---|
| `THINKING_CONTINUE_MAX` | `5` | Attempts per session. `-1`, `inf` or `infinity` = uncapped; `0` disables recovery entirely. The counter **resets on any non-empty `assistant.message`**, so a nudge that elicits a reply never exhausts the budget anyway — this bounds silent loops, not chatty ones. |
| `THINKING_CONTINUE_DELAY_MS` | `750` | Pause before nudging, letting the failed turn unwind. |
| `THINKING_CONTINUE_PROMPT` | qualified `continue` | Text sent as the nudge. Default resumes only when the instruction is unfinished; see below. |
| `THINKING_RETRY_ON_ERROR` | on | `0` disables the (futile, see below) `retry` decision. |
| `THINKING_RULE_MAX` | `3` | Max reminder injections per session. |
| `THINKING_RULE_DISABLE` | off | `1` stops the per-turn reminder. Recommended: 21 of 36 injections were followed by a relapse, so the reminder does not prevent what it targets. |
| `THINKING_RULE` | one sentence | Your own reminder text. |
| `THINKING_LOG` | on | `0` turns the diagnostic log off entirely. |
| `THINKING_LOG_MAX_BYTES` | `1000000` | Rotate once the log exceeds this size. `0` = never rotate. |
| `THINKING_LOG_KEEP` | `1` | Previous files to keep (`thinking-retry.log.1` … `.n`). `0` truncates in place, so exactly **one** file ever exists. |
| `THINKING_FORCE_MODE` | unset | `result`, `tool` or `idle` pins every nudge to that mode. Testing only — it bypasses the evidence-based selection. |

Kill switch without uninstalling:

```powershell
$env:THINKING_CONTINUE_MAX = "0"
```

## Root cause

Not an upstream fault. The CLI drops `reasoningBlocks` / `reasoningOpaque` when it
synthesizes an assistant turn, then replays that turn while thinking mode is still enabled.
The Anthropic-shaped contract requires thinking blocks to be replayed verbatim — they carry
an opaque signature — so the request is rejected with
`400 The content[].thinking in the thinking mode must be passed back to the API`.

The trigger is any assistant turn that carries `toolRequests` but no reasoning blocks. That
includes an empty-output tool call and a shell-completion notification landing at the start
of a new turn. See [github/copilot-cli#4946](https://github.com/github/copilot-cli/issues/4946).

Two consequences worth stating plainly:

- **This extension cannot prevent it.** Prevention needs the outgoing request body, and
  extension hooks never see that (`userPromptSubmitted`, `userPromptTransformed` and
  `errorOccurred` are context- and event-level). Only a wire-level proxy or a CLI-side fix
  can rewrite the transcript.
- **Rewriting `thinking` to `""` is not a real fix.** It satisfies validation, but the
  signature is still gone, so earlier reasoning is not restored. It unblocks the request
  rather than preserving state.

## Limitations — measured, not assumed

- **Prompt mode cannot be rescued.** With `copilot -p`, the process exits on the error before the delayed nudge can fire. The nudge is armed and then dropped. Only a session that outlives the error — i.e. interactive — recovers.
- **It's mitigation, not a cure.** The 400 is about replayed history. If the same replay is still missing its thinking blocks, the continued turn fails again — and because the counter resets on every prose reply, `THINKING_CONTINUE_MAX` will not stop a chatty loop. Expect roughly one nudge per 400, which measured at 208 nudges to 209 errors in one corpus.
- **`retry`, `skip` and agent-stop hooks are inert** for this error class. The CLI accepts `{ errorHandling: "retry" }` and still kills the turn; `agentStop` does not fire after an error abort. Those code paths are retained only in case a future build honours them.
- **It costs tokens.** A nudge is a real message. Prevention adds a small amount of context once per session.

## Uninstall

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.copilot\extensions\thinking-retry"
```

```bash
rm -rf ~/.copilot/extensions/thinking-retry
```

## Reported upstream — and still open

This is not an obscure edge case. It is not a mystery. The exact error text, and in several cases the exact mechanism, has been written up repeatedly since **April 2026**. These are all **open**:

| Report | Opened | What it establishes |
|---|---|---|
| [github/copilot-cli#4946](https://github.com/github/copilot-cli/issues/4946) | 2026-09-23 | The exact 400 **in Copilot CLI**, after a background shell completion notification |
| [cline/cline#14965](https://github.com/cline/cline/issues/14965) | 2026-10-09 | Names the mechanism outright: *replays `tool_use`-only assistant turns with no reasoning block* |
| [microsoft/vscode#341934](https://github.com/microsoft/vscode/issues/341934) | 2026-10-16 | An auto-inserted `read_powershell` history entry with no reasoning breaks every later BYOK request |
| [yetone/magpie#4024](https://github.com/yetone/magpie/issues/4024) | 2026-10-28 | Same error through a gateway |
| [openai/openai-agents-js#2110](https://github.com/openai/openai-agents-js/issues/2110) | 2026-11-02 | DeepSeek thinking-mode tool calls fail with 400 after reasoning is dropped |
| [laurent22/joplin#16780](https://github.com/laurent22/joplin/issues/16780) | 2026-10-07 | Same failure in a completely unrelated application |
| [Wei-Shaw/sub2api#5603](https://github.com/Wei-Shaw/sub2api/issues/5603) | 2026-08-13 | Same failure after multi-turn conversations |
| [deepseek-ai/awesome-deepseek-agent#63](https://github.com/deepseek-ai/awesome-deepseek-agent/issues/63) | 2026-05-06 | Same failure tracked in DeepSeek's own ecosystem repo |
| [leechen298/cc-use#1](https://github.com/leechen298/cc-use/issues/1) | 2026-04-29 | The *identical* error text, eight months ago |

And it is demonstrably fixable — because other projects closed it:

- [router-for-me/CLIProxyAPI#7382](https://github.com/router-for-me/CLIProxyAPI/issues/7382) — closed
- [BaaRai/ARTEX#181](https://github.com/BaaRai/ARTEX/issues/181) — closed

### Related BYOK failures on the same client

Not the same error text, but the same client mishandling BYOK history and state, reported alongside it:

| Report | Opened | What it establishes |
|---|---|---|
| [github/copilot-cli#4950](https://github.com/github/copilot-cli/issues/4950) | 2026-09-23 | Forced greedy sampling degenerates reasoning models; oversized reasoning overflows the context and the session either hangs with no error, or ends with a **contentless reasoning-only** response and goes idle |
| [github/copilot-cli#4680](https://github.com/github/copilot-cli/issues/4680) | 2026-09-01 | The CLI substitutes an internal model id (`gpt-5.4-nano`) for the configured BYOK model — 401, session dies |
| [github/copilot-cli#4413](https://github.com/github/copilot-cli/issues/4413) | 2026-08-09 → **closed** 2026-09-01 | The **inverse** failure: reasoning metadata that should have been scrubbed *survives* a warm `session.resume` and is emitted as an over-long `input[N].id` on the Responses wire |

### The part that is hard to excuse

`#4413` is the pair that matters, because both bugs live in the same replay/sanitisation path — in opposite directions:

- **`#4413` (fixed, Sept 2026):** stale reasoning metadata that should have been removed was **kept**.
- **`#4946` (open, still):** required thinking blocks that should be kept are **missing**.

So the sanitisation path was repaired in one direction and left broken in the other. Metadata leaking in was worth fixing in September; required metadata going missing has been open since then. Same machinery, opposite bug, one half done.

So the situation, stated plainly: the cause is known, the trigger shape is documented down to the individual tool call, some maintainers fixed it inside their gateways months ago, and the clients that *generate* the poisoned history still mostly haven't. Instead of a fix, the workaround is: an extension that notices the session has died and tells the model to carry on.

That is a bad place to be. A 400 that kills an interactive session is not a cosmetic bug, and "delete your conversation and start again" is not a recovery strategy. If you are hitting this, open or upvote an issue against the thing that produced it — and if you maintain a client or a proxy, preserve the thinking block on replay. The reports above contain everything needed to reproduce it.

## Status

This exists because the correct fix belongs upstream, and upstream has been slow. It is a workaround with a measured, narrow capability — see Limitations. It will stop being useful the day the replay path is fixed, and that is the outcome worth pushing for.
