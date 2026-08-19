---
title: "Conversation Storage"
description: "Content-addressed blobs, lazy references, and why long sessions stay fast"
---

This article answers:

- An agent session runs for hours and accumulates thousands of tool calls — what is the unit of storage?
- How does opening a session that long stay fast?
- What survives compaction, and what is only ever a projection?

---

## Starting from the turn

A turn — one request and every step the agent took on it — is the transaction of this system. It is the unit of cancellation, of UI grouping, of compaction boundaries, and, the subject here, of persistence. [The Turn Lifecycle](/articles/decoding-grok-bot/turn-lifecycle) covers what bounds one; this article covers what happens when it hits disk.

The headline: a turn is persisted not as a document but as **a list of blob IDs** — a thin manifest over a SHA-256 content-addressed store. Loading a thousand-turn conversation deserializes almost nothing, and saving it rewrites only the blobs that actually changed.

## The central design: structure vs. hydrated

The same turn has two proto definitions, and the difference between them is the whole trick:

| | `AgentConversationTurn` | `AgentConversationTurnStructure` |
|---|---|---|
| `user_message` | a `UserMessage` message | `bytes` (a blob ID) |
| `steps` | `ConversationStep[]` messages | `bytes[]` (blob IDs) |
| Role | Hydrated runtime form | **Persisted form** |

On disk a turn is a **very thin manifest of blob IDs**. Whether it contains two tool calls or two hundred, the serialized turn structure is a few hundred bytes. The content lives in the blob store.

---

## The blob store

Content addressing by SHA-256:

```js
// a blob's id is the SHA-256 of its own bytes
blobId(bytes) → sha256(bytes)
```

Backed by SQLite:

```sql
CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  data BLOB NOT NULL
) STRICT
```

Content addressing buys deduplication for free. The same file read twice, the same reminder injected on twenty consecutive turns, an identical tool result — each is stored once.

---

## Lazy and eager references

```js
// hydrating a turn creates references, not values
turn.userMessage = lazyRef(store, manifest.userMessage)
turn.steps       = manifest.steps.map(id => lazyRef(store, id))
```

**Lazy references** back anything loaded from disk. It holds a blob ID and only fetches and deserializes on `get(ctx)`, caching the result. Opening a long conversation therefore deserializes nothing until something actually needs reading.

**Eager references** back steps produced in the current turn — the value is already in hand.

The write path is where it pays off:

```js
lazyRef.write():
    if never loaded          → return the existing id      // zero work
    if loaded but unchanged  → return the existing id      // still no rewrite
    otherwise                → serialize, hash, store, return the new id
```

Combined with a turn-level `dirty` flag, **each checkpoint writes only the blobs that genuinely changed this turn.** Load cost and save cost both scale with the size of the change, not the length of the conversation.

The path is instrumented for the cases where it doesn't hold: blobs over 512 KB or deserializations over 100 ms emit a metric and a "Large lazy reference deserialize" warning. Transcript blobs have their own oversize threshold of 5 MB.

A durability hook covers a subtlety of content addressing: if the store reports a previously written blob is no longer durable, the reference rewrites it rather than trusting the cached ID. Same hash does not by itself mean the data is still there.

---

## Why the message index exists

Because steps are lazy, finding "which steps in this turn were user-visible messages" would otherwise require deserializing every blob in the turn. So the index is maintained on write:

```js
turn.recordToolCall(call):
    if call is a SendMessage
        messageIndexes.push(steps.length)   // remember where, before appending
    steps.push(eagerRef(call))
    turn.dirty = true
```

Reading it back is defensive:

```js
messageIndexes = manifest.messageIndexes.filter(i => i < steps.length)
```

The filter guards against an index array that has drifted out of sync with the steps it points into — a denormalized index is a cache, and this treats it like one.

The general lesson: **once storage is lazy, any question you need to answer without loading the content has to become an explicit index.**

---

## Turns and compaction

The conversation state persists the transcript and the prompt messages as sibling fields:

```
1:  root_prompt_messages_json   bytes[]   ← what gets sent to the model
8:  turns                       bytes[]   ← the transcript
13: summary_archives            bytes[]   ← compaction archives
```

(`root_prompt_messages_json` holds AI SDK `CoreMessage`-shaped JSON — the app depends on `ai@4.3.17` for its message model and schema utilities, though it implements its own agent loop rather than using the SDK's.)

When [compaction](/articles/decoding-grok-bot/context-compaction) runs:

- `root_prompt_messages_json` is rewritten, old messages replaced by a summary;
- the messages that were compacted away are archived into `summary_archives`, as `SummaryArchive { summarized_messages, summary, window_tail, summary_message }`;
- **`turns` is not touched at all.**

So compaction is purely a prompt-side operation. The turn timeline is always complete, and even the pre-compaction message array survives in the archive — a dedicated hydration path reads it back, instrumented with blob counts, byte totals, and deserialization timings.

Note also that compaction splits on user messages, which are exactly turn boundaries. Drawing turn edges wrong would put the split in the middle of an assistant/tool pair, which most model APIs reject outright.

The state structure carries a lot more alongside these — `todos`, `plans`, `pending_tool_calls`, `file_states_v2`, `subagent_states`, `subagent_threads`, `turn_timings`, `read_paths`, `tracked_git_repo_branches`. The field numbers skip 2, 17, 26 and 27, the usual fossil record of a schema that has been through several migrations.

---

## A second index for search

Separately from the blob store, there is a flat table built for full-text search:

```sql
CREATE TABLE messages (
  id INTEGER PRIMARY KEY, agent_id TEXT, entry_id TEXT,
  role TEXT CHECK (role IN ('user', 'assistant')),
  timestamp_ms INTEGER, body TEXT,
  UNIQUE(agent_id, entry_id)
) STRICT;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  body, content='messages', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2', prefix='2 3'
);
```

Triggers keep the FTS index in sync with the base table. Note the `role` constraint: **only `user` and `assistant` — this table holds human-readable conversation, not step detail.** It is a projection for "search my history," deliberately narrower than the transcript.

Two indexes over the same events, each shaped for its own access pattern: the blob store for exact replay, the FTS table for search.

---

## Design lessons

1. **Separate the reference from the content.** Store turns as manifests of content-addressed IDs, so load and save cost track the size of the change rather than the size of the history.

2. **Content-address by hash and get dedup for free.** Repeated tool results, repeated injected reminders, re-read files all collapse to one copy with no dedup logic.

3. **Lazy storage forces explicit indexes.** Anything you need to know without loading content has to be denormalized at write time — and validated on read, because it's a cache.

4. **Compaction should never touch the record.** Rewrite the prompt, archive what you dropped, leave the transcript alone. Debugging "why did the agent do that" depends on the original call arguments still being there.
