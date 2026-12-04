// Survive the Anthropic-compatible "thinking block" 400 from a BYOK endpoint:
//
//  400 The `content[].thinking` in the thinking mode must be passed back to the API
//
// What was measured on 2026-12-01 in a real session (events.jsonl):
//
//   hook.start errorOccurred -> hook.end {errorHandling:"retry"} success:true
//   assistant.turn_end
//   session.error 400 ...thinking...
//   (no second errorOccurred, no agentStop)
//
// So: `retry` is accepted but does not re-issue the call, and `agentStop` does
// not fire after an error-aborted turn. The only lever left is the extension's
// own session handle: send "continue" as a fresh user message once the failed
// turn has unwound. That is what this file does.
//
// Known limits (measured, not assumed):
//
//  - Prompt mode (`copilot -p`) cannot be rescued. The process exits on the
//    error before THINKING_CONTINUE_DELAY_MS elapses, so the nudge is armed and
//    then dropped: a mock provider injecting one 400 logged "nudge 1/5 in
//    250ms", never "nudge sent", and received exactly one request. Only a
//    session that outlives the error (interactive) recovers.
//  - This is mitigation, not a cure. The 400 is about replayed history; if the
//    same replay is still missing its thinking blocks the continued turn fails
//    again, up to THINKING_CONTINUE_MAX times.
//  - `errorHandling` retry/skip/abort and the agent-stop block are all inert
//    for this error class; they are kept only in case a later build honours
//    them.
//
// Tunables (settings.json "env" or the shell):
//   THINKING_CONTINUE_MAX       attempts per session (default 5). -1/inf = uncapped,
//                               0 = off. The counter resets on every non-empty assistant
//                               message, so a nudge that elicits a reply never exhausts it:
//                               this bounds silent loops only.
//   THINKING_CONTINUE_DELAY_MS  pause before nudging (default 750)
//   THINKING_CONTINUE_PROMPT    overrides ALL modes with one fixed string
//   THINKING_PROMPT_RESULT      nudge when a tool result came back but was never consumed
//   THINKING_PROMPT_TOOL        nudge when a tool call started but never completed
//   THINKING_FORCE_MODE         result|tool|idle - pins a mode for testing only
//   THINKING_RETRY_ON_ERROR     "0" disables the (futile) retry decision
//   THINKING_RULE_MAX           rule injections per session (default 3)
//   THINKING_RULE_DISABLE       "1" stops the per-turn rule injection
//   THINKING_LOG                "0" turns the diagnostic log off entirely
//   THINKING_LOG_MAX_BYTES      rotate to <log>.1 past this size (default 1000000, 0 = never)
//   THINKING_LOG_KEEP           previous files to keep (default 1; 0 = truncate, single file)

import { joinSession } from "@microsoft/copilot-sdk/extension";
import { appendFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const COPILOT_HOME = process.env.COPILOT_HOME || join(homedir(), ".copilot");
const LOG_FILE = join(COPILOT_HOME, "thinking-retry.log");

// Logging stays on by default: it is the only way to diagnose this bug class.
// Bound it instead of disabling it. THINKING_LOG=0 turns it off; 0 bytes never rotates.
const LOG_ENABLED = process.env.THINKING_LOG !== "0";
const LOG_MAX_BYTES_RAW = String(process.env.THINKING_LOG_MAX_BYTES ?? "").trim();
const LOG_MAX_BYTES =
  LOG_MAX_BYTES_RAW === "" || !Number.isFinite(Number(LOG_MAX_BYTES_RAW))
    ? 1_000_000
    : Math.max(0, Number(LOG_MAX_BYTES_RAW));
// Previous files to keep: 0 truncates in place (single file), n keeps .1 .. .n
const LOG_KEEP_RAW = String(process.env.THINKING_LOG_KEEP ?? "").trim();
const LOG_KEEP =
  LOG_KEEP_RAW === "" || !Number.isFinite(Number(LOG_KEEP_RAW))
    ? 1
    : Math.max(0, Math.floor(Number(LOG_KEEP_RAW)));

// "inf", "infinity" or -1 = uncapped. 0 disables recovery. Blank or unrecognised values
// fall back to the default rather than silently disabling recovery.
const CONTINUE_MAX_RAW = String(process.env.THINKING_CONTINUE_MAX ?? "").trim();
const CONTINUE_MAX_RAW_NUM = Number(CONTINUE_MAX_RAW);
const CONTINUE_MAX =
  CONTINUE_MAX_RAW === ""
    ? 5
    : /^(inf|infinity|-1)$/i.test(CONTINUE_MAX_RAW)
      ? Infinity
      : Number.isFinite(CONTINUE_MAX_RAW_NUM)
        ? Math.max(0, CONTINUE_MAX_RAW_NUM)
        : 5;
const CONTINUE_DELAY = Math.max(0, Number(process.env.THINKING_CONTINUE_DELAY_MS ?? 750) || 0);
const CONTINUE_PROMPT =
  process.env.THINKING_CONTINUE_PROMPT ||
  "continue, but only if you are not finished - the previous turn was cut off by a transport error, not by anything wrong in your output. If your instruction was already complete, reply with one short sentence and stop.";
// Evidence-based nudges. The 400 itself says nothing about what was in flight, but the
// event stream does: a tool result that came back and was never consumed, a tool call that
// started and never completed, or neither. An explicit THINKING_CONTINUE_PROMPT still wins.
const PROMPT_RESULT =
  process.env.THINKING_PROMPT_RESULT ||
  "continue - the transport dropped your last turn after a tool result came back. Act on that result now. Do not start new work or repeat completed steps. If it is already handled, reply with one short sentence and stop.";
const PROMPT_TOOL =
  process.env.THINKING_PROMPT_TOOL ||
  "continue - the transport dropped your last turn while a tool call was still running, so its outcome is unknown. Re-run that call only if it is safe to repeat; otherwise resume from it. Do not start new work. If nothing is outstanding, reply with one short sentence and stop.";

const RETRY_ON_ERROR = process.env.THINKING_RETRY_ON_ERROR !== "0";

const THINKING_400 = /content\[\]\.thinking|thinking mode must be passed back/i;

// Injected per user turn as model context — never written to any file.
const RULE =
  process.env.THINKING_RULE ||
  "Tool-call style: always write at least one sentence before calling a tool; never emit a tool call with no text.";

// On by default: provider env does not reach extension processes, so it cannot
// be auto-detected. Disable with THINKING_RULE_DISABLE=1.
const RULE_ENABLED = process.env.THINKING_RULE_DISABLE !== "1";

const ruledSessions = new Map();
const RULE_MAX = Math.max(1, Number(process.env.THINKING_RULE_MAX ?? 3) || 3);

/** Injected once per session, then only after a relapse into a text-less tool turn. */
function ruleState(id) {
  let s = ruledSessions.get(id);
  if (!s) ruledSessions.set(id, (s = { injected: 0, relapse: false }));
  return s;
}

const continues = new Map();
function used(id) {
  return continues.get(id) ?? 0;
}

// What was in flight when the transport error hit. Reset by every assistant.message,
// because a reply means anything earlier was consumed.
const inFlight = new Map();
let TOOL_EVENTS_SEEN = false;
function flightState(id) {
  let s = inFlight.get(id);
  if (!s) inFlight.set(id, (s = { started: false, completed: false, tool: "" }));
  return s;
}

function pickPrompt(id) {
  const forced = String(process.env.THINKING_FORCE_MODE ?? "").trim().toLowerCase();
  if (forced === "result" || forced === "tool" || forced === "idle") {
    return {
      mode: `${forced}-forced`,
      text: forced === "result" ? PROMPT_RESULT : forced === "tool" ? PROMPT_TOOL : CONTINUE_PROMPT,
    };
  }
  if (process.env.THINKING_CONTINUE_PROMPT) return { mode: "custom", text: CONTINUE_PROMPT };
  const s = inFlight.get(id);
  if (s?.completed) return { mode: "result", text: PROMPT_RESULT };
  if (s?.started) return { mode: "tool", text: PROMPT_TOOL };
  return { mode: "idle", text: CONTINUE_PROMPT };
}

function log(text) {
  if (!LOG_ENABLED) return;
  try {
    if (LOG_MAX_BYTES > 0) {
      let size = 0;
      try {
        size = statSync(LOG_FILE).size;
      } catch {
        /* first write */
      }
      if (size > LOG_MAX_BYTES) {
        if (LOG_KEEP === 0) {
          writeFileSync(LOG_FILE, "");
        } else {
          for (let i = LOG_KEEP; i > 1; i -= 1) {
            try {
              renameSync(`${LOG_FILE}.${i - 1}`, `${LOG_FILE}.${i}`);
            } catch {
              /* gap in the chain */
            }
          }
          renameSync(LOG_FILE, `${LOG_FILE}.1`);
        }
      }
    }
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${text}\n`);
  } catch {
    /* logging must never break the session */
  }
}

/** `error` arrives as a string in the event, an object in the hook input. */
function errorText(error) {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") return `${error.message ?? ""} ${error.stack ?? ""}`;
  return String(error ?? "");
}

const session = await joinSession({
  hooks: {
    handlers: {
      onUserPromptSubmitted(input, invocation) {
        if (!RULE_ENABLED) return;
        const s = ruleState(invocation.sessionId);
        const first = s.injected === 0;
        if (!first && !s.relapse) return;
        if (s.injected >= RULE_MAX) return;

        s.injected += 1;
        s.relapse = false;
        log(`rule injected ${s.injected}/${RULE_MAX} for ${invocation.sessionId} (${first ? "first turn" : "relapse"})`);
        return { additionalContext: RULE };
      },

      onErrorOccurred(input, invocation) {
        const text = errorText(input.error);
        if (!THINKING_400.test(text)) return;
        log(`errorOccurred armed :: ${text.slice(0, 140)}`);
        if (!RETRY_ON_ERROR) return;
        // Accepted by the CLI but observed not to re-issue the call; harmless.
        return { errorHandling: "retry", retryCount: 1 };
      },
    },
  },
});

const sessionId = session.sessionId;

async function nudge(reason, pick = { mode: "idle", text: CONTINUE_PROMPT }) {
  const n = used(sessionId);
  if (n >= CONTINUE_MAX) {
    log(`nudge skipped — budget exhausted (${n}/${CONTINUE_MAX})`);
    return;
  }
  continues.set(sessionId, n + 1);
  log(`nudge ${n + 1}/${CONTINUE_MAX} in ${CONTINUE_DELAY}ms (${reason}, mode=${pick.mode})`);
  await new Promise((r) => setTimeout(r, CONTINUE_DELAY));
  try {
    const id = await session.send(pick.text);
    log(`nudge sent messageId=${id} mode=${pick.mode}`);
  } catch (e) {
    log(`nudge failed: ${e?.message ?? e}`);
  }
}

session.on((event) => {
  const type = event?.type;

  if (type === "session.error") {
    const text = errorText(event.data?.message ?? event.data?.error ?? "");
    if (THINKING_400.test(text)) void nudge("session.error", pickPrompt(sessionId));
    return;
  }

  if (type === "tool.execution_start") {
    if (!TOOL_EVENTS_SEEN) {
      TOOL_EVENTS_SEEN = true;
      log("event stream: tool events visible to extension");
    }
    const f = flightState(sessionId);
    f.started = true;
    f.completed = false; // in flight again until it reports back
    f.tool = String(event.data?.toolName ?? "");
    return;
  }

  if (type === "tool.execution_complete") {
    flightState(sessionId).completed = true;
    return;
  }

  // Real prose means the session recovered — give the budget back.
  if (type === "assistant.message") {
    // A reply consumes everything before it, so clear the in-flight evidence.
    inFlight.set(sessionId, { started: false, completed: false, tool: "" });

    const text = String(event.data?.content ?? "").trim();
    const s = ruleState(sessionId);
    if (text.length > 0) {
      continues.set(sessionId, 0);
    } else if (s.injected > 0) {
      // Relapse into a text-less tool turn: re-arm the reminder for next turn.
      s.relapse = true;
    }
  }
});

log(
  `joined session ${sessionId} (continue max ${CONTINUE_MAX}, delay ${CONTINUE_DELAY}ms, rule ${RULE_ENABLED ? "on" : "off"})`,
);
