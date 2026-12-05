// Cursor Markdown Preview refresh: works around a Cursor bug (seen on 3.33.23) where the built-in
// Markdown editor (workbench.editor.markdown) in Preview mode never shows changes made on disk.
//
// Why it happens (read from workbench.desktop.main.js): the editor pane listens to
// fileService.onDidFilesChange and then reloads its content from the *text model*
// (modelService.getModel(uri).getValue()). The text model reloads from disk on the same event, but
// asynchronously, so the Preview reads the old text, sees nothing new and stops. Nothing re-reads
// once the model has caught up. (The renderer has a subscribeMonacoModelChanges option that would
// fix this, but the Markdown editor does not turn it on.)
//
// The workaround: once the text document has the new text (onDidChangeTextDocument, which fires
// after the model reload), fire one more file-change event for that file by re-setting its
// timestamps to now (content untouched). The Preview's watcher runs its reload again, this time
// reads the new text from the model, and updates in place: no tab close, no mode switch, scroll
// position kept, no flicker.
//
// Remove this extension once Cursor fixes the bug (README.md).
'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const SECTION = 'cursorMarkdownPreviewRefresh';
const REASON_DISK_DIRTY = 'disk change, dirty';

let log;
let statusItem;
let statusTimer;
const pending = new Map(); // uri string -> debounce timer
const watchers = new Map(); // uri string -> FileSystemWatcher (dirty-file hint only)

function config() {
  const c = vscode.workspace.getConfiguration(SECTION);
  return {
    enabled: c.get('enabled', true),
    debounceMs: c.get('debounceMs', 300),
  };
}

function isMarkdownFile(uri) {
  return uri.scheme === 'file' && uri.path.toLowerCase().endsWith('.md');
}

// Cursor's Markdown editor tabs reach the extension API as tabs with no input (TabInputUnknown), so
// the only link to the file is the tab label, which is the file name. Raw text tabs are
// TabInputText, other custom editors (Mark Sharp: msharp.customEditor) TabInputCustom and VS Code's
// side preview TabInputWebview, so all of those are skipped here. Same-named files open in two
// Preview tabs both match; the extra refresh is harmless.
function previewTabs(uri, { visibleOnly }) {
  const name = path.basename(uri.fsPath);
  const tabs = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input !== undefined || tab.label !== name) continue;
      // Only the active tab of a group has a live editor pane; a background tab renders afresh from
      // the text model when it is shown, so it never shows stale text.
      if (visibleOnly && !tab.isActive) continue;
      tabs.push(tab);
    }
  }
  return tabs;
}

function showHint(text) {
  if (!statusItem) {
    statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
    statusItem.tooltip = 'Markdown Live Preview Refresh';
  }
  statusItem.text = text;
  statusItem.show();
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => statusItem.hide(), 8000);
}

function schedule(uri, reason) {
  const key = uri.toString();
  clearTimeout(pending.get(key));
  // Agents often write a file several times in a row, or write a temp file and rename it over the
  // original; one refresh after the burst settles is enough.
  pending.set(key, setTimeout(() => {
    pending.delete(key);
    refresh(uri, reason).catch((err) => log.error(`refresh failed for ${uri.fsPath}: ${err}`));
  }, config().debounceMs));
}

async function poke(file) {
  // Set the timestamps to now: the content is untouched, but Cursor's file watcher sees a change.
  // Never write back the old mtime from a stat: a write landing between the stat and the utimes
  // would get an older mtime, Cursor (which tells versions apart by mtime and size) could miss a
  // same-size write, and a later save from Cursor could overwrite it without a conflict prompt.
  // Moving mtime forward can at worst cause a needless "file is newer" prompt.
  const now = new Date();
  await fs.promises.utimes(file, now, now);
}

async function refresh(uri, reason) {
  if (!config().enabled) return;
  if (previewTabs(uri, { visibleOnly: true }).length === 0) return;
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (doc && doc.isDirty) {
    log.info(`skip ${uri.fsPath}: unsaved edits (${reason})`);
    // Only a disk change gets the hint. The first keystroke in a clean document also lands here:
    // its change event reaches the extension before the dirty flag does.
    if (reason === REASON_DISK_DIRTY) {
      showHint('$(warning) Markdown changed on disk; Preview not refreshed (unsaved edits)');
    }
    return;
  }
  log.info(`refresh ${uri.fsPath} (${reason})`);
  await poke(uri.fsPath);
  // A second nudge in case the first was swallowed: after a save from inside Preview, the editor
  // ignores the next reload once (it waits for its own save to come back from disk). Harmless when
  // the first one worked, since a reload with unchanged text does nothing.
  await new Promise((r) => setTimeout(r, 400));
  await poke(uri.fsPath);
}

// Watch each file shown in a Preview tab only to say why a change was not shown: for a clean file
// the text-document change below is the trigger, but a dirty file is not reloaded from disk, so no
// document change fires for it.
function syncWatchers() {
  const want = new Map();
  if (config().enabled) {
    for (const doc of vscode.workspace.textDocuments) {
      if (isMarkdownFile(doc.uri) && previewTabs(doc.uri, { visibleOnly: false }).length) {
        want.set(doc.uri.toString(), doc.uri);
      }
    }
  }
  for (const [key, w] of watchers) {
    if (!want.has(key)) { w.dispose(); watchers.delete(key); }
  }
  for (const [key, uri] of want) {
    if (watchers.has(key)) continue;
    const pattern = new vscode.RelativePattern(vscode.Uri.file(path.dirname(uri.fsPath)), path.basename(uri.fsPath));
    // Create too, so a rename over the file (atomic write) counts.
    const w = vscode.workspace.createFileSystemWatcher(pattern, false, false, true);
    const onDisk = () => {
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
      if (doc && doc.isDirty) schedule(uri, REASON_DISK_DIRTY);
    };
    w.onDidChange(onDisk);
    w.onDidCreate(onDisk);
    watchers.set(key, w);
  }
}

function activate(context) {
  log = vscode.window.createOutputChannel('Markdown Live Preview Refresh', { log: true });
  context.subscriptions.push(log);

  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument((e) => {
    // A content change on a clean document is a reload from disk (or a revert); typing makes the
    // document dirty first.
    if (!config().enabled || !e.contentChanges.length || e.document.isDirty) return;
    if (!isMarkdownFile(e.document.uri)) return;
    schedule(e.document.uri, 'text model reloaded');
  }));
  context.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(syncWatchers));
  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(syncWatchers));
  context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(syncWatchers));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration(SECTION)) syncWatchers();
  }));
  context.subscriptions.push({
    dispose() {
      for (const t of pending.values()) clearTimeout(t);
      for (const w of watchers.values()) w.dispose();
      clearTimeout(statusTimer);
      if (statusItem) statusItem.dispose();
    },
  });
  syncWatchers();
  log.info('active');
}

module.exports = { activate, deactivate() {} };
