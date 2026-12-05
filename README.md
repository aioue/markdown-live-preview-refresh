# Markdown Live Preview Refresh

A workaround for a Cursor bug. In Cursor's built-in Markdown editor, the **Preview** does not show changes made to the file on disk. This extension makes it refresh. **Uninstall it once Cursor fixes the bug.**

## The bug

Open a `.md` file in Cursor's Markdown editor in Preview mode. Change the file from outside the editor: an AI agent, a script, or `echo "text" >> file.md`. The Preview keeps showing the old text. Switching to raw Markdown and back, or reopening the tab, shows the change.

This is not about VS Code's own Markdown preview. It affects Cursor's own Markdown editor (the `workbench.editor.markdown` editor, with Preview and raw modes).

Confirmed on **Cursor 3.33.23, macOS**. I have not tested other versions or other operating systems. If you see it on another version, please [open an issue](https://github.com/aioue/markdown-live-preview-refresh/issues) with the Cursor version.

Cause, from reading Cursor's bundled source: the Preview listens for file changes and then reloads its text from the editor's text model. The text model reloads from disk on the same event, but later. So the Preview reads the old text, sees no change and stops. Nothing makes it read again once the model has the new text.

## What the extension does

When the text of a `.md` file reloads from disk, and the file is shown in the active tab of an editor group in Cursor's Markdown editor, the extension:

1. waits for writes to settle (`debounceMs`, 300 ms by default), so a burst of writes refreshes once;
2. sets the file's timestamps to the current time, like `touch`. The content is never written;
3. repeats this once after 400 ms. After you save from inside the Preview, the editor ignores the next reload once, so a second nudge covers that case.

The timestamp change makes Cursor's file watcher fire again. This time the Preview reads the new text from the model. It updates in place: the tab is not closed, the mode does not change, and the scroll position stays.

**The file's modification time moves forward by under a second, past the other program's write.** It is never set back to an older value. A write that landed between reading and restoring an old time would get an older time. Cursor tells file versions apart by time and size, so it could then overwrite that write on save without a conflict prompt. Moving time forward can at worst cause a needless "file is newer" prompt. This is a deliberate choice for data safety.

Other ways I rejected: switching the editor mode (rich, raw, rich) and closing and reopening the tab both rebuild the editor, so it flickers. Switching mode also writes a per-file mode preference.

## What it leaves alone

- Files with unsaved edits. Cursor does not reload a changed file into an unsaved document, so there is nothing to refresh. The status bar shows a warning for 8 seconds.
- Raw Markdown tabs, other custom Markdown editors, VS Code's own side preview, and Markdown tabs in the background (they show fresh text when you open them).
- Files that are not on the local disk (only the `file:` scheme, so not remote windows).

## Settings

| Setting | Default | What it does |
|---|---|---|
| `cursorMarkdownPreviewRefresh.enabled` | `true` | Turns the refresh on or off. |
| `cursorMarkdownPreviewRefresh.debounceMs` | `300` | Wait this long after the last change before refreshing. |

Log: Output panel, **Markdown Live Preview Refresh**.

## Limits

- It depends on Cursor internals, and a Cursor update can change them. Cursor's Markdown editor tabs reach extensions without a file path, so the extension matches them by file name. Two Preview tabs of same-named files both get refreshed, which is harmless. The fix also relies on the Preview reloading from the text model on a file-change event.
- A Cursor fix will not break it: the extra refresh just reloads unchanged text. But it will no longer be needed. Please uninstall it then.
- It touches the modification time of a Markdown file each time the file changes on disk. Tools that watch that time, such as build systems or backup tools, see one extra change per refresh.
- After an update, accept Cursor's prompt to restart extensions or run **Developer: Reload Window**. Cursor keeps running the old copy until then.

## Testing

Tested by hand on Cursor 3.33.23 with a scratch file:

- edits by rename (`perl -pi`), in-place rewrite, and `>>` append;
- a burst of three writes (one refresh);
- the scroll position kept, with lines inserted above the visible part;
- a file with unsaved edits (warning shown, no refresh);
- a Cursor save conflict, where the external write was kept.

With the extension off, the same edits stayed stale.

## Source and license

[github.com/aioue/markdown-live-preview-refresh](https://github.com/aioue/markdown-live-preview-refresh). MIT license. No runtime dependencies. Bug reports are welcome.
