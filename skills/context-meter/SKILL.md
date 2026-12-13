---
name: context-meter
description: >-
  Inspect and visualize the current Antigravity conversation's context window
  consumption, prompt cache hit rate, cumulative token usage, and largest
  per-turn context spikes. Use whenever the user asks about context usage,
  token count, cache hit rate, or whether they should run /compact.
---

# Context Meter

Use the `context-meter` MCP server tools to give the user real-time,
per-conversation visibility into their context window consumption.

## Always bind to the current conversation

Always pass the current conversation's ID in `conversation_id` (available in
your system context as `Conversation ID`). Passing `conversation_id` locks the
opened Context Meter pane to **this specific conversation** so multiple open
conversations each track their own context independently.

## When to use which tool

- **Persistent compact bar in the side pane (recommended):** Call
  `open_context_meter` with `conversation_id` (and optional
  `view_mode: "compact"` or `"expanded"`). Defaults to `compact` mode with 3s
  live auto-refresh so the user can keep it open in the side pane without
  clutter.
- **Quick inline check in chat:** Call `get_context_usage` with
  `conversation_id` to render a compact inline status card inside the
  conversation.

## Interpreting results

- **Healthy (< 50%)**: Plenty of headroom; no action needed.
- **Moderate (50%–75%)**: Normal for multi-step coding tasks.
- **High (75%–90%)**: Suggest running `/compact` if the user plans to continue
  with complex edits.
- **Critical (>= 90%)**: Strongly recommend running `/compact` or starting a
  fresh conversation to avoid context truncation.

When replying, keep your summary brief — the interactive MCP App UI already
displays the live gauge, session lock pill, and expandable per-turn details.
