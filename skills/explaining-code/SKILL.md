---
name: explaining-code
description: Explains code in the user's editor instead of as text in the chat, with this server's tools — opens the file, highlights the lines being discussed and reads the explanation aloud, as one bubble or as a guided tour of several steps. Use whenever the user asks to explain code, to understand how something works, or to be shown around a codebase or a change — including requests like "how does this work", "walk me through the auth flow", "what does this function do", "explain what I selected", "show me where that happens" or "give me a tour" — even when a text answer looks quicker. Covers how to write steps, highlights and narration that work when read aloud.
---

# Explaining Code

Show the code in the editor with this server's `walkthrough` tool instead of explaining it as text in the chat. It handles every case: one step with an `explanation` shows a bubble, one step without it only highlights (as `show_code` does), and several steps start a narrated tour.

| User intent | Tool call |
|---|---|
| "Show me line N of X", "open X" | `show_code({file, line, endLine})` |
| "What does this function do?" | `walkthrough({steps: [{file, line, endLine, explanation, highlights}]})` — 1 step |
| "Walk me through X", "how does the system work?" | `walkthrough({steps: [step1, step2, …]})` — multi-step tour |
| "Next", "go back" | `walkthrough({action: "next"})`, `walkthrough({action: "prev"})` |
| "Jump to step 3" | `walkthrough({action: "goto", step: 2})` — `step` counts from 0 |
| A question in the middle of a tour | Answer with a 1-step `walkthrough`, which pauses the tour. Then offer to go on: `walkthrough({action: "resume"})` |
| "Clear the bubbles" | `walkthrough({action: "clear"})` |
| "Where are we?" | `walkthrough()` — no arguments |
| User has already selected code | `get_selection()` first, then `walkthrough` |

## Authoring rules — non-negotiable

**1. Read the target file first.** Never guess line numbers. Confirm the exact lines before writing any step or highlight. Line numbers are 1-based.

**2. Use `highlights[]` for multi-point steps — not long explanations.** Each highlight has its own sub-range and narration. TTS reads each in sequence, selection moves to that sub-range, bubble text builds up like a teleprompter. Stuffing multiple points into one `explanation` kills both the audio flow AND the visual sync.

Pattern:
- `explanation` = short step intro (one or two sentences, sets context, narrated first)
- `highlights[]` = one entry per point, each narrating one thought

In a multi-step tour, every highlight's range must sit inside its step's `line`..`endLine` (a step without `endLine` covers only `line`), or the whole tour is rejected. To narrate lines further away, widen the step or give them their own step.

**3. Write TTS-friendly prose. No numbered lists.** TTS reads `1.` `2.` `3.` as *"one dot… two dot… three dot"* — painful. Use flowing prose. If you must list, use `-` bullets, which read more naturally. Never use numbered lists in narration or explanation.

**4. Markdown rules for explanations and narrations:**
- Real newlines for paragraphs — never literal `\n` strings
- Avoid `##` headers (render too large in the bubble) — use `**bold**` for emphasis instead
- Inline code, code blocks, lists (bullets), and links all work
- Keep paragraphs short — the bubble is narrow

**5. Narration is spoken, not read.** Write for the ear: conversational, complete sentences, avoid parenthetical asides and dense punctuation. What reads fine on screen can sound robotic out loud.

## Explaining tests — the canonical pattern

When presenting a test file (any project), default to: one walkthrough **step per behavior group** (nested `describe`), with `highlights[]` entries mapping the individual tests to the specific behavior they verify. Don't dump tests as a flat sequence. If the file isn't already grouped by behavior, propose regrouping into nested `describe` blocks first — then walkthrough.

## Pre-call checklist

- [ ] File exists and I've read the relevant range
- [ ] Line numbers verified against the actual file content
- [ ] Step has a short `explanation` intro, not a wall of text
- [ ] Multi-point steps have `highlights[]` — each one point, with its own `line`/`endLine` and `narration`
- [ ] Every highlight's range sits inside its step's `line`..`endLine`
- [ ] No numbered lists (`1.` `2.`) anywhere in explanation or narration
- [ ] No `##` headers — `**bold**` instead
- [ ] Paragraphs separated by real newlines, not escaped `\n`
