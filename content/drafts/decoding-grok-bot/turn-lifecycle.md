---
title: "The Turn Lifecycle"
description: "What opens a turn, what suspends it, and what ends it"
---

This article answers:

- What opens a turn — and is it always the user?
- Can a turn absorb user input without ending?
- What actually ends a turn, and can it end without the user seeing anything?

---

## The short version

In a chatbot, a turn is one exchange: the user speaks, the assistant replies. Once the assistant can call tools, that second half expands into a loop, and the turn stops being a unit of dialogue. It becomes **a unit of requested work** — everything from a request arriving to the agent stopping work on it.

That shift has two consequences this article is about:

- **The boundaries move.** A turn can absorb user input without ending, and it can end without the user seeing anything.
- **The turn becomes the transaction.** It is the unit of storage, checkpointing, cancellation, compaction, and UI grouping — so where you draw its edges determines what you can roll back, resume, and explain.

The second point is why this article has a sibling. Because the turn is the transaction, it is also the unit of persistence — [Conversation Storage](/articles/decoding-grok-bot/conversation-storage) covers how one gets written to disk.

---

## Two kinds of turn

```
ConversationTurnStructure {
  oneof turn {
    1: agent_conversation_turn
    2: shell_conversation_turn
  }
}
```

The agent turn is the main event. The shell turn records a command the user ran directly in the terminal, and carries only two fields (`shell_command`, `shell_output`) — no message, no steps.

They sit side by side in the same `turns[]` array, which is a deliberate choice: **what the user did by hand and what they said to the agent share one timeline.** The agent can see the commands you ran without those commands pretending to be conversation.

Everything below is about agent turns; the shell turn is the one case with no message at either end.

---

## What opens a turn

Every agent turn is opened by a `user`-role message. This is not a convention — there is exactly one construction path in the codebase, and it has no branch that skips it:

```js
openTurn(userContent):
    message = { role: "user", content: userContent }   // role is hard-coded
    id      = store.put(serialize(message))
    return newTurn({ userMessage: id, steps: [] })     // required, always written
```

What varies is who put the message there. The `UserMessage` proto has a field for exactly this:

```
agent.v1.UserMessage {
  5: is_simulated_msg   bool
  ...
}
```

with a companion enum of **32 reasons** — project kickoff, goal continuation, background task completion, plan execution, commit reminder, agent-store conflict, CI failure investigation, and so on. The inline comment is blunt about it: *"Mark as simulated to indicate this is an auto-generated message (not typed by user)."*

So the user role is best understood as **a socket rather than a person** — the universal entry point for "something is asking the agent to work." A human typing is one thing that plugs into it; a schedule firing, a background task completing, and a plan step executing are others.

Why not invent a dedicated role for machine triggers? Because the model's training and the API shape both assume `user`/`assistant` alternation. A novel role would be a shape the model has never been taught to answer. Keeping one socket and tagging provenance separately gets uniformity at the protocol layer and distinguishability at the semantic layer.

The tagging earns its keep immediately:

```js
if (reason != BACKGROUND_TASK_COMPLETION)
    promptBuilder.append(message)      // otherwise: transcript only, never the prompt
```

A background-completion trigger is written to the transcript but **not** into the prompt, because the completion reaches the model in a different, formatted shape and would otherwise appear twice. Same turn, present in the record, absent from the model's view — which is the [transcript/prompt split](/articles/decoding-grok-bot/context-injection) showing up at the turn boundary.

---

## What a turn holds

```
AgentConversationTurnStructure {
  1: user_message              bytes      ← blob ID
  2: steps                     bytes[]    ← array of blob IDs
  3: request_id                string
  4: encrypted_model           string     ← encrypted model identifier
  5: dynamic_tool_count        uint32
  6: send_message_step_indices uint32[]   ← which steps are SendMessage calls
}
```

`encrypted_model` is worth noting: the model used for a turn is recorded, but encrypted, so history can be replayed and audited without the client learning which model answered.

Each step is one of three things:

```
ConversationStep {
  oneof message {
    1: assistant_message   ← model text (internal thinking)
    2: tool_call           ← a tool call, carrying args + result
    3: thinking_message    ← reasoning, with text + duration_ms
  }
}
```

Every tool proto follows the same `{ args, result }` shape, `SendMessageToolCall` included — so for every tool, both the call arguments and the receipt are persisted. That pair is what the model's cross-turn memory is actually made of.

---

## Suspension: a turn can outlive a user interaction

Sending certain message types stops the run without ending the turn:

```js
on send-message:
    countDelivery()
    if type in { widget, secret-request, auto-review-approval }
        pauseTurnForUserSelection()
```

All three require the user to act. The field comment describes the effect precisely: *"flags that the agent sent a question widget this turn, so the turn stops after the current step (its answer arrives as the next message)."*

What stops is the **run**, not the turn. The trace outcome enum keeps them apart:

```js
outcomeOf(result):
    quiesced for upgrade → "quiesced_for_upgrade"
    aborted              → "aborted"
    awaiting selection   → "awaiting_user"      // ← distinct from success
    otherwise            → "success"
```

So a turn has three states, not two: **running, awaiting the user, ended.**

When the answer arrives, whether it joins the existing turn is decided by one check:

```js
turnIsFinished = lastTurn.steps.isEmpty
              or lastTurn.steps.last is not a tool call
```

Sending a widget is itself a tool call, so a suspended turn's last step *is* a tool call — and the answer is appended to **the same turn**, materialized as a synthetic pair:

```js
{ role: "assistant", content: [{ type: "tool-call",   toolName: "ask_question", args: {...} }] }
{ role: "tool",      content: [{ type: "tool-result", toolCallId: syntheticToolCallId, ... }] }
```

The rewrite is the interesting part. The user clicked a button in a UI; the model's history says it called a tool and received a result. The model has no representation for "a person clicked something," but it understands tool call and tool result perfectly. An `async_original_tool_call_id` field links the synthetic pair back to the original asynchronous widget.

The other branch — `isTurnFinished === true`, which fires when the agent had already wrapped up or the answer arrived much later — opens a new turn with a synthetic message reading `"Continue with the questionnaire results."`

**So user input does not imply a new turn.** A clarifying exchange inside a piece of work belongs to that work. Queued messages behave the same way: their presence keeps the loop alive rather than starting something new.

---

## How a turn ends

The step loop states both of its exit conditions up front:

```js
for step in 0 .. maxSteps      while not aborted:
```

`maxSteps` defaults to `MAX_AGENT_STEPS = 512` (`SAND_AGENT_MAX_STEPS = 5000` for the sand agent). `ctx.signal.aborted` is external.

Inside, the normal exit is:

```js
if no tool call this step and nothing queued:
    break
```

**There is no `end_turn` tool.** The agent does not end a turn by acting; it ends one by not acting. The loop simply stops when a step produces no tool call.

That has a consequence worth internalizing: since termination is the default rather than a declared intent, **the model cannot distinguish "I am deliberately finished" from "I forgot to continue."** Everything in the next section exists because the system has to infer the difference after the fact.

One tool does terminate directly:

```js
if lastStep is a successful create-plan call:
    log("Plan created, breaking out of turn loop")
    break
```

`create_plan` plays the role the missing `end_turn` tool would, in exactly one scenario.

### Six ways a turn ends, one of them the agent's

| Ending | Decided by |
|---|---|
| Model stops calling tools | the agent |
| User interrupts → `ctx.signal.aborted` | the user |
| A new message supersedes the run → `superseded` | the user |
| `maxSteps` exhausted | the system |
| App upgrade quiesces the run | the system |
| Model or backend error | external |

There is also a dedicated interrupted-before-dispatch error: a turn can be cut short before its first request ever leaves, leaving its step list empty.

The practical lesson: **a turn's end state has to be an enum, not a boolean.** Recording only "finished" collapses `aborted` and `success`, which need entirely different handling for resume, retry, UI, and attribution.

### The last step is usually invisible

Because `SendMessage` is itself a tool call, a normal turn tails off like this:

```
step N-1:  assistant → SendMessage("here's the result")   ← the last thing the user sees
step N  :  tool      → "Message sent to user."
step N+1:  assistant → (no tool call)                     ← the loop exits here
```

That final step is plain assistant text, which in SendMessage mode is never displayed. Supporting evidence: the codebase has an `isBlankAssistantMessage()` helper, and the silent-ending detector skips past such messages when scanning backwards — a trailing blank assistant message is common enough to need handling.

So the semantically last event and the structurally last step are different things.

### Ending without delivering

In [SendMessage mode](/articles/decoding-grok-bot/message-mechanism) a turn can terminate cleanly while the user has seen nothing. The check for that debt:

```js
deliveryOwed(result) = result.sentMessageCount == 0 and not result.reacted

// the two tools that count as delivery
deliveryTools = { SendMessage, ReactToMessage }   // a tapback settles the debt too
```

Two recoveries run in sequence. First, a reply-nudge loop re-drives the model with a hidden prompt, up to a bounded number of attempts. Then a second detector catches a subtler shape — the agent opened with an acknowledgement, ran tools, and finished with no closing message — and sends a closing nudge:

> Your previous turn acknowledged the user and then ran tool calls, but ended without a follow-up SendMessage — **the last thing the user saw is that opening acknowledgement, so whatever the tool calls produced after it never reached them.** [...] deliver it now by actually invoking the SendMessage tool — make a real tool/function call, not text you write.

If the model still won't call the tool, the turn ends silent. The comment explaining that decision is the most instructive line in the file:

> *"If the model still refuses, the turn ends silent: plain assistant text is the model's private scratchpad and is NEVER promoted into a visible chat message (**SAND-304** — the old fallback here surfaced leftover 'should I send?' deliberation as a real chat bubble)."*

They shipped the obvious fallback, it fired, and the model's private deliberation went out as a reply. So the fallback was removed. **Nudging hard and never covering for the model** beats a fallback that breaks the contract that assistant text is private.

---

## Design lessons

1. **Treat the user role as a socket, not a person.** Schedules, webhooks, subagent callbacks, and plan steps all need to open work; route them through one entry point and tag provenance in a field. Uniform protocol, distinguishable semantics.

2. **Give a turn three states, not two.** Running, awaiting the user, ended. A system that only knows "running or not" is forced to open a new turn every time the user answers a question mid-task, which splits one unit of work across two transactions and takes rollback, grouping, and compaction boundaries with it.

3. **Materialize out-of-band input into a shape the model knows.** A button click becomes a synthetic tool call and tool result. Don't invent history shapes the model has never been trained on.

4. **Make the end state an enum.** Six things can end a turn and only one is the agent's decision. Collapsing them to a boolean loses the distinction between success and abort exactly when you need it.

5. **Termination is the absence of an action, so infer intent afterward.** With no `end_turn` tool, "deliberately done" and "forgot to continue" look identical. If that distinction matters, either add a terminal tool or build the detectors — but know which you chose.

6. **Nudge hard, never cover.** Re-drive the model when it owes the user a reply, but do not promote its private text into a visible message. The incident quoted above is what happens when you do.
