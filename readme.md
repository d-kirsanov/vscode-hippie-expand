# Hippie Expand for VS Code

A high-performance, proximity-based completion inspired by the legendary `hippie-expand` from Emacs.

While standard IntelliSense focuses on types and language grammar, **Hippie Expand** looks at the text you've actually written. It sorts matches based on proximity to cursor, prioritizing words you wrote "just now" over words further away.

## Features

* **Proximity-First Engine**: Prioritizes suggestions based on their distance from the cursor. It searches backwards (above the cursor) first, then forwards (below).
* **Bigram (Follower) Support**: If you type a word and press space, Hippie Expand looks for what you usually type *after* that word elsewhere in your file.
* **Ultra-Fast Indexing**: Uses a chunked, non-blocking background indexer that handles large files without freezing the UI.
* **Fixed-Window Cache**: Maintains a high-speed cache of the 200,000 characters surrounding your cursor, ensuring performance is consistent regardless of total file size.
* **IntelliSense Integration**: Designed to "play nice" with other providers. If Hippie has no suggestions, it steps aside to let the standard dictionary or Copilot take over.

## How to Use

1. **Triggering**: Start typing any word. Hippie Expand will automatically inject its suggestions into the standard VS Code completion list.
2. **Icons**: Hippie suggestions are marked with a 📄 (File) icon and labeled with `(Hippie)` in the details view to distinguish them from snippets or LSP results.
3. **Space-Trigger (Bigrams)**: Type a completed word and press `Space`. The suggestion list will show the most likely "next words" based on your current file's context.

## Why use this over "Word Based Suggestions"?

VS Code's built-in `editor.wordBasedSuggestions` is a global "bucket" of words. It doesn't care if a word is 5 lines away or 5,000. **Hippie Expand** treats your code like a stream of thought—it assumes the code you are looking at right now is the most relevant source for what you are about to type.

## Limitations & Configuration

* **Single-File Scope**: Currently, this extension only indexes the active document. It does not look at other open tabs or workspace files.
* **Window Size**: By default, it indexes a 200,000-character window around the cursor. Very large files (>50MB) are supported, but only the "local" context is searchable for maximum speed.
* **Memory Usage**: To keep completions instantaneous, the extension maintains a local numeric index of token offsets. While optimized, very large windows will consume more Extension Host memory.

## Legacy

This extension is a tribute to the classic Emacs command `M-/`. It aims to replicate that specific "muscle memory" where you can complete complex variable names or repetitive strings simply because you just typed them a few moments ago.

---

### Recommended Settings

For the best "Emacs-like" experience, add this to your `settings.json`:

```json
{
  "editor.suggestSelection": "first",
  "editor.wordBasedSuggestions": "off" 
}

```

Turning off built-in word-based suggestions prevents duplicate, non-sorted results from cluttering the Hippie Expand list.