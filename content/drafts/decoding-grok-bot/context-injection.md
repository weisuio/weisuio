---
title: "Context Injection and Visibility"
description: "Where prompts get injected, and the four tiers of visibility"
---

This article answers:

- The prompts that constrain the model's behavior — which role do they actually live in?
- If they're in the `user` role, why don't they show up in the chat UI?

---

## The core finding

**In this architecture, "what the model sees" and "what the user sees" are fully orthogonal, carried by two independent data models.**

| | Transcript | Prompt messages |
|---|---|---|
| What it is | The persisted truth of the conversation, and the UI's only render source | A message array built fresh per request, discarded after |
| Consumed by | The renderer process (React) | The model (proxied through Cursor's backend) |
| Structure | A list of turns; each turn is one user message plus its steps | A standard `role`/`content` message list |
| Produced by | User input plus the model's steps landing on disk | **Built from** the transcript, then layered with injections |

Every `<system_reminder>` injection happens only on the **second** model. None of them are written to the transcript, so the UI isn't "filtering them out at render time" — they **never enter the UI's data source at all**.

A second direct finding: **this guidance is in neither the `system` nor the `developer` role.** The message model has only `user` / `assistant` / `system`; there is no concept of a `developer` role anywhere. The SendMessage behavioral constraints ride the `user` role.

---

## Three layers of prompt injection

The `SendMessage` constraints aren't "write it into the system prompt once and done." They escalate through three layers, each addressing a different failure mode.

### Layer 1: the tool definition (shipped with the tools array)

A standard Zod tool schema, where the `.describe()` text on the `type` enum tells the model what each bubble is for:

```js
types: text | attachment | widget | cursor-agent | secret-request
```

> *"text for chat messages, attachment for actual files or standalone media, widget for an interactive question with selectable options, cursor-agent to reference a Cursor cloud agent by its bcId, secret-request to ask the user for a credential through a secure masked input (never a chat paste)."*

The tool name constant: `SAND_SEND_MESSAGE_TOOL_NAME = "SendMessage"`.

### Layer 2: a `<system_reminder>` appended to every user turn

This is where the guidance block lands. The path it takes:

```
SEND_MESSAGE_GUIDANCE
  → formatProjectRootBody()        // only concatenated when sendMessageEnabled === true
  → formatProjectPrompt(kind)      // kind: "initial" | "reminder"
  → wrapped in <system_reminder> tags
  → joinUserTurnSystemReminders()  // joined with other reminders by \n\n
  → userContent.push({ type: "text", text: ... })   // ← appended to the user message body
```

The details that matter:

- **Two variants, initial and reminder.** The Project kickoff turn gets the full version; **every subsequent turn re-injects the reminder version**. The constraint isn't stated once — it's refreshed each turn.
- **Re-injected after compaction.** `formatProjectCompactionPrompt()` ensures the constraint survives when the context gets summarized away.
- **Conditional.** When the mode flag is off none of it is injected — the same switch that governs whether the tool is exposed at all (see the dual-mode section below).
- Other reminders flow through the same pipeline: a mode-change reminder, and an anti-AskQuestion reminder gated behind its own feature flag.

### Layer 3: runtime middleware injection (the important one)

This layer isn't a static prompt. A middleware sits in front of the inference call and **inspects the model's behavior before each request, injecting a reminder on the spot when the behavior falls short**.

```js
silenceThreshold    = 6
earlyResultThreshold = 0

// runs immediately before each inference call
reminderMiddleware(messages):
    if messages.last is already a reminder:
        return                                  // don't stack another

    silent = toolCallsSinceLastDelivery(messages)

    if silent > silenceThreshold:
        append(silenceReminder)                 // quiet too long → ask for a progress update

    else if silent > earlyResultThreshold
         and alreadyDeliveredThisTurn(messages)
         and no reminder fired in this streak:
        append(earlyResultReminder)             // reported once, back at work → send results early
```

Note that the append targets the **executor** (the inference message list), not the transcript store. That is the technical reason none of this is visible.

#### The two reminder texts

**Silence reminder** (fires after six consecutive non-SendMessage tool calls):

> `<system_reminder>`
> You have made several tool calls without a SendMessage, so the user is currently watching silence. **Actually invoke the SendMessage tool now — make a real tool/function call, not text you write.** Plain assistant text is NEVER shown to the user; only a real SendMessage tool invocation reaches them, so if you don't call the tool they just keep seeing silence. Send a brief, specific update on what you are doing or what you just found before continuing.
> `</system_reminder>`

**Early-result reminder** (once per silent streak, after the turn has already produced at least one message):

> `<system_reminder>`
> Remember: the user cannot see tool output or your thinking — only SendMessage reaches them. If you have produced a result or finished what they asked, send it now with a SendMessage tool call before continuing or ending the turn. If you are still mid-task, keep working and send the result once you have it.
> `</system_reminder>`

The same middleware family also carries a disk-pressure reminder, warning the agent off heavy I/O when the cloud sandbox is running out of space, which shows this is a general "runtime state → prompt reminder" mechanism, not something specific to messaging.

#### What the wording reveals

`"make a real tool/function call, not text you write"` reads unmistakably as a patch. The model writes **text that looks like it's addressing the user**, that text is never displayed, and the user just sits there watching a spinner. Which means:

> **Declaring "your text is invisible" in a prompt does not stop the model from violating it.** Runtime detection is what actually catches it.

That is the single most valuable engineering lesson in this architecture.

---

## Why it has to borrow the `user` role

If the content is a system instruction, why not use the `system` role?

**Because most model APIs don't allow inserting a `system` message mid-conversation** — system only goes at the front. And the entire value of these reminders is being inserted *at the most recent position*: during a long-running task the context fills with dozens of tool calls, and the attention weight on that opening constraint decays continuously. A reminder only works if it sits right next to the moment the model is about to make a decision.

So it borrows the `user` role as a shell, and uses a `<system_reminder>` XML tag to signal "this isn't the user talking, it's a system note." This is the common approach across agent products including Claude Code and Cursor.

### Self-marking and deduplication

Injected messages carry a provider-level marker so they can be identified in history later:

```js
silenceReminder = {
    role: "user",                                  // borrowed shell
    content: <the reminder text above>,
    providerOptions: { cursor: { …reminderMarker } }   // so it can be recognised later
}
```

`isInjectedReminderMessage()` checks both the `providerOptions.cursor.*` markers and the content string — belt and braces, in case a serialization round-trip drops the marker. That identification is mandatory, because several checks are only correct if they skip injected messages:

- `hasSendMessageSinceRealTurnStart()` — determines whether anything has been reported since the turn genuinely began. It must `continue` past injected messages, or it mistakes a system reminder for a user utterance and miscomputes the turn boundary.
- `hasReminderFiredThisSilentStreak()` — keeps reminders from carpet-bombing the same silent stretch.
- `countToolCallsSinceLastSendMessage()` — walks backward and stops counting at a real user/system message or a SendMessage call.

Incidentally, the `providerOptions` field name gives away that the underlying layer is the **Vercel AI SDK**, with a custom `cursor` provider.

---

## Four tiers of visibility

Put the mechanisms together and the architecture offers four independent visibility tiers:

| Mechanism | In transcript | User sees | Model sees | Purpose |
|---|---|---|---|---|
| Middleware-injected reminder | ❌ | ❌ | ✅ (this request only) | One-shot behavioral correction, discarded after |
| `[SAND_HIDDEN_PROMPT]` prefix | ✅ | ❌ | ✅ (persistent) | Instructions the system issues on the user's behalf |
| Assistant plain text | ✅ | ❌ (expandable in the activity stream) | ✅ | The model's internal thinking |
| `SendMessage` tool call | ✅ | ✅ | ✅ | **The only user-visible channel** |

### The hidden prefix

```js
hidden-prompt marker: "[SAND_HIDDEN_PROMPT]"
```

The inverse of middleware injection: this content **is** written to the transcript (so the model can see it, it persists, and it stays in effect across turns), but the renderer flags it so the UI doesn't display it:

```js
hidden = rawText starts with the marker
text   = rawText without the marker
if text is non-empty:
    emit { kind: "user", text, hidden }      // hidden ones are stored but not drawn
```

It exists for instructions the system issues on the user's behalf — scheduled triggers, background tasks waking the agent, external event drivers. They need to stay in history for the model to understand context, but shouldn't appear in the chat as something the user said.

### The render path

The UI derives display items from the transcript, entirely independent of prompt messages:

```js
renderStep(step):
    assistant text → { kind: "assistant-text" }   // thinking, not a bubble
    thinking       → { kind: "thinking", durationMs }
    tool call:
        if SendMessage → { kind: "send-message" }  // ← the only branch that becomes a chat bubble
        otherwise      → { kind: "tool-call", name, status, summary }
```

---

## Dual mode: the constraint itself is switchable

An easy thing to miss: **all of the above is off by default.**

```js
sendMessageEnabled(state) = state.isRootProjectConversation
```

`SendMessage` is only enabled in the **root conversation of a Project**. Two communication paradigms coexist in the app:

| | Ordinary chat | Project conversation |
|---|---|---|
| Mode flag | off | on |
| Model text | **is** the reply, streamed directly | demoted to thinking, not displayed |
| SendMessage tool | not exposed | the only visible channel |
| Guidance injection | none | every turn, plus dynamic middleware reminders |
| Interaction shape | question and answer | multi-bubble, silent work, proactive reporting |

**Why split it this way:**

- **Synchronous conversation:** the user is waiting for a reply, so streaming text directly is the best experience. Adding a tool would only add a round trip per message.
- **Asynchronous long tasks:** the agent runs autonomously for tens of minutes and produces a lot of intermediate reasoning; showing all of it would flood the user. Inverting visibility — invisible by default, visible only through an explicit tool call — makes **silence the default** and turns reporting into a deliberate act.

One more hierarchical detail: the condition is that the conversation is a Project's *root*, so **only the root conversation has the tool**. Subagents and side chats within a Project don't; their output flows back to the parent agent instead. It's the organizational equivalent of "only the account lead may contact the client directly."

---

## The full data flow

```
                    ┌──────────────────────────────┐
                    │  Transcript (persisted truth)│
                    │  turns[] = userMessage+steps │
                    └────────┬───────────┬─────────┘
                             │           │
        build prompt         │           │  UI render
                             ▼           ▼
    ┌────────────────────────────┐   ┌───────────────────────────┐
    │  rootPromptExecutor        │   │ deriveOutlineTurns…()     │
    │  ├ system prompt           │   │ stepToOutlineItem()       │
    │  │ (systemPromptAssembly)  │   │                           │
    │  ├ history turns           │   │ sendMessageToolCall       │
    │  └ userContent             │   │      → chat bubble ✅     │
    │     + <system_reminder>    │   │ assistantMessage          │
    │       (guidance, each turn)│   │      → folded in activity │
    └────────┬───────────────────┘   │ toolCall                  │
             │                       │      → activity entry     │
             │                       │ [SAND_HIDDEN_PROMPT]      │
             ▼                       │      → hidden: true       │
    ┌────────────────────────────┐   └───────────────────────────┘
    │ SendMessageReminder-       │
    │ Middleware.stream()        │    ⚠ middleware-injected reminders
    │  counts toolCalls since    │      never appear on this side
    │  last send; over threshold │
    │  → appendMessages()        │
    │    (role: "user")          │
    └────────┬───────────────────┘
             ▼
      sent to Cursor's backend for inference
      (ConnectRPC / StreamUnifiedChatWithTools)
```

---

## Design lessons

1. **Split the transcript and the prompt messages into two models.** This is the foundation of every visibility control here. Once the UI renders the same array you send to the model, every "hidden injection" has to be patched over with fragile filter rules — and the more you inject, the more you miss.

2. **Mid-conversation injection can only borrow the `user` role, so self-label with an XML tag.** Also give injected messages a provider-level marker, because turn-boundary detection and deduplication all depend on being able to tell which messages are injected.

3. **Static prompts don't constrain behavior; runtime detection does.** That line — "make a real tool/function call, not text you write" — is a scar. Even after declaring the text invisible, the model kept writing text for the user. Counting, thresholds, and on-the-spot reminders are the part that actually works.

4. **Re-inject constraints after compaction.** Long-task context will be summarized. A key constraint stated only once at the start disappears with it.

5. **Inverted visibility is the key design for long-running agents.** "Visible by default" suits conversational products; "silent by default, report explicitly" suits autonomous agents. One product can switch per conversation type rather than picking one.

6. **Deduplicate and throttle the reminders themselves.** Guards like "has a reminder already fired in this silent streak" and "skip if the last message was already a reminder" keep the reminder traffic from polluting the context and stealing attention.
