/**
 * pi-fast-resume — Fast session picker for pi
 *
 * Reads only enough of each session file to render the title row — streaming
 * forward line by line until the first user message, plus a bounded tail near
 * EOF for the latest rename name — instead of parsing the entire JSONL. Shows
 * results instantly with incremental background loading.
 *
 * Mirrors the exact TUI layout and keybindings of pi's built-in /resume.
 *
 * Usage:
 *   /fast-resume [query]   Open fast session picker (current project scope)
 *
 * Config (~/.pi/agent/extensions/pi-fast-resume.json):
 *   { "hijackResume": false }
 *
 * Hijack mode (on by default, opt-out via config):
 *   { "hijackResume": false }
 *
 *   When enabled, /resume and Ctrl+Shift+R open the fast picker instead.
 *   /fast-resume is not registered (no duplicate). pi -r is not affected.
 *
 * Keys in picker (built-in controls plus parent-thread filtering):
 *   ↑/↓                   Navigate
 *   Tab                   Toggle scope (Current Folder / All)
 *   Ctrl+S                Toggle sort (Threaded / Recent / Fuzzy)
 *   Ctrl+N                Toggle name filter (All / Named)
 *   Ctrl+O                Toggle parent threads only
 *   Ctrl+P                Toggle session path display
 *   Ctrl+D                Delete session (with confirmation)
 *   Ctrl+R                Rename session
 *   Enter                 Select session
 *   Esc                   Cancel
 *   typing                Filter sessions by text search
 *
 * Search modes (identical to /resume):
 *   fuzzy words            foo bar          fuzzy-match each token
 *   exact phrase           "node cve"       case-insensitive substring
 *   regex                  re:<pattern>      RegExp search (case-insensitive)
 *
 * Note on search depth: pi-fast-resume stops reading each file at the first
 * user message, so search matches against id + name + firstMessage + cwd.
 * Upstream /resume matches against all messages (allMessagesText). This
 * tradeoff is by design — the fast load time depends on partial reads.
 */

import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import {
  DynamicBorder,
  InteractiveMode,
  keyHint,
  keyText,
  SessionManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  type Component,
  getKeybindings,
  Input,
  matchesKey,
  Spacer,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  scanAllSessionDirs,
  scanSessionDir,
  resolveSessionNamesDeferred,
  sortByModified,
  sortByModifiedDesc,
  filterByCwd,
  canonicalizePath,
  type SessionHeader,
  type SessionFileMeta,
} from "./src/scanner.js";
import { ScopedSessionIndex, findOlderName } from "./src/session-index.js";
import {
  parseSearchQuery,
  matchSession,
  invalidateSessionSearchText,
  hasSessionName,
  filterAndSortSessions,
  buildSessionTree,
  flattenSessionTree,
  buildTreePrefix,
  type FlatSessionNode,
  type SortMode,
  type NameFilter,
  type PickerScope,
} from "./src/search.js";

const HOME = homedir();

// #2 — Top-N immediate current-scope load. Forward-load this many most-recent
// sessions before first paint; the rest stream in from the background in
// batches of 50. 30 covers the visible page (maxVisible=10) with a scroll
// buffer. Projects with fewer sessions load fully in the immediate pass and
// never start the background current load.
const IMMEDIATE_CURRENT_COUNT = 30;

// Config — read from ~/.pi/agent/extensions/pi-fast-resume.json
// Example: { "hijackResume": false, "shortcut": "alt+u" }
// By default hijackResume is true — /resume opens the fast picker
// Set shortcut to register a standalone shortcut (e.g. "ctrl+shift+f")
interface FastResumeConfig {
  hijackResume?: boolean;
  shortcut?: string;
}

const CONFIG_PATH = join(getAgentDir(), "extensions", "pi-fast-resume.json");

function readConfig(): FastResumeConfig {
  try {
    if (!existsSync(CONFIG_PATH)) return {};
    const raw = readFileSync(CONFIG_PATH, "utf-8");
    return JSON.parse(raw) as FastResumeConfig;
  } catch {
    return {};
  }
}

function readParentsOnly(path: string): boolean {
  try {
    return JSON.parse(readFileSync(path, "utf-8"))?.parentsOnly === true;
  } catch {
    return false;
  }
}

export interface FastResumeResult {
  sessionPath?: string;
  cancelled: boolean;
}

type StatusMessage = { type: "info" | "error"; message: string };

// #2 — Load the current-scope sessions in two phases: forward-load the top-N
// most-recent headers immediately (the first paint), and return the remaining
// metas for the picker's background current-scope load. For custom session
// dirs, headers are filtered to the current cwd
// (matching SessionManager.list); the cwd filter is re-applied to the
// background batches so the streamed rows stay cwd-correct.
function loadCurrentSessionsTopN(
  cwd: string,
  sessionDir: string | undefined,
  usesDefaultSessionDir: boolean,
  immediateCount: number,
  index: ScopedSessionIndex,
): { headers: SessionHeader[]; remaining: SessionFileMeta[] } {
  if (!sessionDir) return { headers: [], remaining: [] };
  const allMetas = sortByModifiedDesc(scanSessionDir(sessionDir));
  const immediateMetas = allMetas.slice(0, immediateCount);
  const remaining = allMetas.slice(immediateCount);
  let headers = index.load(immediateMetas);
  if (!usesDefaultSessionDir) {
    // Custom session dirs may contain sessions from multiple cwds; filter to
    // the current one, matching SessionManager.list behavior.
    headers = filterByCwd(headers, cwd);
  }
  return { headers: sortByModified(headers), remaining };
}

function loadAllSessionMetas(
  sessionDir: string | undefined,
  usesDefaultSessionDir: boolean,
): SessionFileMeta[] {
  if (usesDefaultSessionDir) {
    return scanAllSessionDirs();
  }
  if (!sessionDir) return [];
  return sortByModifiedDesc(scanSessionDir(sessionDir));
}

// ReadonlySessionManager doesn't declare usesDefaultSessionDir, but the
// runtime SessionManager has it. Default to true so old pi versions behave
// like the original default-dir-only fast-resume.
function getUsesDefaultSessionDir(sessionManager: ExtensionCommandContext["sessionManager"]): boolean {
  return (sessionManager as any).usesDefaultSessionDir?.() ?? true;
}

// Helpers

function shortenPath(path: string): string {
  if (!path) return path;
  if (path.startsWith(HOME)) {
    return `~${path.slice(HOME.length)}`;
  }
  return path;
}

function formatSessionDate(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);
  if (diffMins < 1) return "now";
  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
  if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo`;
  return `${Math.floor(diffDays / 365)}y`;
}

async function deleteSessionFile(sessionPath: string): Promise<{ ok: boolean; method?: string; error?: string }> {
  // Try `trash` first (if installed)
  const trashArgs = sessionPath.startsWith("-") ? ["--", sessionPath] : [sessionPath];
  const trashResult = spawnSync("trash", trashArgs, { encoding: "utf-8" });

  const getTrashErrorHint = () => {
    const parts: string[] = [];
    if (trashResult.error) {
      parts.push(trashResult.error.message);
    }
    const stderr = trashResult.stderr?.trim();
    if (stderr) {
      parts.push(stderr.split("\n")[0] ?? stderr);
    }
    if (parts.length === 0) return null;
    return `trash: ${parts.join(" · ").slice(0, 200)}`;
  };

  if (trashResult.status === 0 || !existsSync(sessionPath)) {
    return { ok: true, method: "trash" };
  }

  // Fallback to permanent deletion
  try {
    await unlink(sessionPath);
    return { ok: true, method: "unlink" };
  } catch (err) {
    const unlinkError = err instanceof Error ? err.message : String(err);
    const trashErrorHint = getTrashErrorHint();
    const error = trashErrorHint ? `${unlinkError} (${trashErrorHint})` : unlinkError;
    return { ok: false, method: "unlink", error };
  }
}

// Header — mirrors SessionSelectorHeader exactly:
// Line 1: Title (left) │ Scope + Name + Sort indicators (right)
// Line 2: Hint line 1 (scope toggle + search hints)
// Line 3: Hint line 2 (sort/named/delete/path/rename)

class FastResumeHeader implements Component {
  private theme: Theme;
  scope: PickerScope = "current";
  sortMode: SortMode = "threaded";
  nameFilter: NameFilter = "all";
  parentsOnly = false;
  loading = false;
  loadProgress: { loaded: number; total: number } | null = null;
  showPath = false;
  confirmingDeletePath: string | null = null;
  statusMessage: StatusMessage | null = null;
  private statusTimeout: ReturnType<typeof setTimeout> | null = null;
  showRenameHint = true;
  private requestRender: () => void;

  constructor(theme: Theme, requestRender: () => void) {
    this.theme = theme;
    this.requestRender = requestRender;
  }

  clearStatusTimeout(): void {
    if (!this.statusTimeout) return;
    clearTimeout(this.statusTimeout);
    this.statusTimeout = null;
  }

  setStatusMessage(msg: StatusMessage | null, autoHideMs?: number): void {
    this.clearStatusTimeout();
    this.statusMessage = msg;
    if (!msg || !autoHideMs) return;
    this.statusTimeout = setTimeout(() => {
      this.statusMessage = null;
      this.statusTimeout = null;
      this.requestRender();
    }, autoHideMs);
  }

  invalidate(): void {}

  render(width: number): string[] {
    const t = this.theme;

    // Title (left side)
    const title = this.scope === "current"
      ? t.bold("Resume Session (Current Folder)")
      : t.bold("Resume Session (All)");

    // Right side: scope indicators + name filter + sort mode
    let scopeText: string;
    if (this.loading) {
      const progressText = this.loadProgress
        ? `${this.loadProgress.loaded}/${this.loadProgress.total}`
        : "...";
      scopeText = `${t.fg("muted", "○ Current Folder | ")}${t.fg("accent", `Loading ${progressText}`)}`;
    } else if (this.scope === "current") {
      scopeText = `${t.fg("accent", "◉ Current Folder")}${t.fg("muted", " | ○ All")}`;
    } else {
      scopeText = `${t.fg("muted", "○ Current Folder | ")}${t.fg("accent", "◉ All")}`;
    }

    const sortLabel = this.sortMode === "threaded" ? "Threaded" : this.sortMode === "recent" ? "Recent" : "Fuzzy";
    const sortText = t.fg("muted", "Sort: ") + t.fg("accent", sortLabel);

    const nameLabel = this.nameFilter === "all" ? "All" : "Named";
    const nameText = t.fg("muted", "Name: ") + t.fg("accent", nameLabel);

    const rightText = truncateToWidth(`${scopeText}  ${nameText}  ${sortText}`, width, "");
    const availableLeft = Math.max(0, width - visibleWidth(rightText) - 1);
    const left = truncateToWidth(title, availableLeft, "");
    const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(rightText));

    // Hint lines — same logic as built-in SessionSelectorHeader
    let hintLine1: string;
    let hintLine2: string;

    if (this.confirmingDeletePath !== null) {
      const confirmHint = `Delete session? ${keyHint("tui.select.confirm", "confirm")} · ${keyHint("tui.select.cancel", "cancel")}`;
      hintLine1 = t.fg("error", truncateToWidth(confirmHint, width, "…"));
      hintLine2 = "";
    } else if (this.statusMessage) {
      const color = this.statusMessage.type === "error" ? "error" : "accent";
      hintLine1 = t.fg(color, truncateToWidth(this.statusMessage.message, width, "…"));
      hintLine2 = "";
    } else {
      const pathState = this.showPath ? "(on)" : "(off)";
      const sep = t.fg("muted", " · ");
      const parentHint = `Ctrl+O parents only (${this.parentsOnly ? "on" : "off"})`;
      const hint1 = t.fg("muted", parentHint) + sep + keyHint("tui.input.tab", "scope") + sep + t.fg("muted", 're:<pattern> regex · "phrase" exact');
      const hint2Parts = [
        keyHint("app.session.toggleSort", "sort"),
        keyHint("app.session.toggleNamedFilter", "named"),
        keyHint("app.session.delete", "delete"),
        keyHint("app.session.togglePath", `path ${pathState}`),
      ];
      if (this.showRenameHint) {
        hint2Parts.push(keyHint("app.session.rename", "rename"));
      }
      hintLine1 = truncateToWidth(hint1, width, "…");
      hintLine2 = truncateToWidth(hint2Parts.join(sep), width, "…");
    }

    return [
      `${left}${" ".repeat(spacing)}${rightText}`,
      hintLine1,
      hintLine2,
    ];
  }
}

// Session list — mirrors upstream SessionList rendering exactly:
// search input + blank line + session rows (one line each, right-aligned metadata)
// Supports tree structure in threaded mode (├─ └─ │ prefixes)

class FastResumeSessionList implements Component {
  private theme: Theme;
  allSessions: SessionHeader[] = [];
  filteredNodes: FlatSessionNode[] = [];
  selectedIndex = 0;
  searchInput: Input;
  showCwd = false;
  showPath = false;
  sortMode: SortMode = "threaded";
  nameFilter: NameFilter = "all";
  parentsOnly = false;
  confirmingDeletePath: string | null = null;
  maxVisible = 10;

  // #4 — Cache for the threaded-mode tree (no-query path). The tree's shape and
  // order depend only on parentSessionPath (immutable), modified (stable after
  // load), and the session set — NOT on `name`. So a tree built for a given
  // session-array reference stays valid across in-place name mutations (rename
  // resolution) and across query typing/clearing, as long as the array ref is
  // stable. Keyed on the all-sessions array plus the parent-only filter;
  // the "named" subset depends on names and is never cached. setSessions passes
  // a new ref on load/scope/mutation (cache misses → rebuild) and the same ref
  // on name-resolution batches (cache hits → skip rebuild).
  private _treeCache: { sessionsRef: SessionHeader[]; parentsOnly: boolean; flat: FlatSessionNode[] } | null = null;
  currentSessionCanonicalPath: string | undefined;

  onSelect?: (sessionPath: string) => void;
  onCancel?: () => void;
  onExit?: () => void;
  onToggleScope?: () => void;
  onToggleSort?: () => void;
  onToggleNameFilter?: () => void;
  onToggleParentsOnly?: () => void;
  onTogglePath?: (showPath: boolean) => void;
  onDeleteConfirmationChange?: (path: string | null) => void;
  onDeleteSession?: (sessionPath: string) => void;
  onRenameSession?: (sessionPath: string) => void;
  onError?: (msg: string) => void;

  private _focused = false;
  get focused() { return this._focused; }
  set focused(v: boolean) {
    this._focused = v;
    this.searchInput.focused = v;
  }

  constructor(theme: Theme, currentSessionFilePath: string | undefined) {
    this.theme = theme;
    this.currentSessionCanonicalPath = canonicalizePath(currentSessionFilePath ?? "");
    this.searchInput = new Input();

    this.searchInput.onSubmit = () => {
      const selected = this.filteredNodes[this.selectedIndex];
      if (selected) {
        this.onSelect?.(selected.session.path);
      }
    };
  }

  private isCurrentSessionPath(path: string): boolean {
    if (!this.currentSessionCanonicalPath) return false;
    return (canonicalizePath(path) ?? path) === this.currentSessionCanonicalPath;
  }

  setSortMode(sortMode: SortMode): void {
    this.sortMode = sortMode;
    this.filterSessions(this.searchInput.getValue());
  }

  setNameFilter(nameFilter: NameFilter): void {
    this.nameFilter = nameFilter;
    this.filterSessions(this.searchInput.getValue());
  }

  setParentsOnly(parentsOnly: boolean): void {
    const selectedPath = this.getSelectedSessionPath();
    this.parentsOnly = parentsOnly;
    this.filterSessions(this.searchInput.getValue());
    const retainedIndex = this.filteredNodes.findIndex((node) => node.session.path === selectedPath);
    this.selectedIndex = retainedIndex >= 0 ? retainedIndex : 0;
  }

  setSessions(sessions: SessionHeader[], showCwd: boolean, preserveSelection = false): void {
    const selectedPath = preserveSelection ? this.getSelectedSessionPath() : undefined;
    this.allSessions = sessions;
    this.showCwd = showCwd;
    this.filterSessions(this.searchInput.getValue());
    if (selectedPath) {
      const retained = this.filteredNodes.findIndex((node) => node.session.path === selectedPath);
      if (retained >= 0) this.selectedIndex = retained;
    }
  }

  // #5 — Drop the threaded-tree cache so the next filterSessions rebuilds it.
  // The background loads reuse one growing session array (same ref) and append
  // batches in place; without invalidation the ref-keyed cache would hit and
  // serve a stale tree missing the new rows. Call before setSessions whenever
  // the array's CONTENT changed but its REFERENCE did not.
  invalidateTreeCache(): void {
    this._treeCache = null;
  }

  setConfirmingDeletePath(path: string | null): void {
    this.confirmingDeletePath = path;
    this.onDeleteConfirmationChange?.(path);
  }

  startDeleteConfirmationForSelectedSession(): void {
    const selected = this.filteredNodes[this.selectedIndex];
    if (!selected) return;
    if (this.isCurrentSessionPath(selected.session.path)) {
      this.onError?.("Cannot delete the currently active session");
      return;
    }
    this.setConfirmingDeletePath(selected.session.path);
  }

  getSelectedSessionPath(): string | undefined {
    const selected = this.filteredNodes[this.selectedIndex];
    return selected?.session.path;
  }

  filterSessions(query: string): void {
    // Use header ancestry, not visible tree depth: an orphan or out-of-scope
    // child is still a child. No additional session-file reads are needed.
    const parentFiltered = this.parentsOnly
      ? this.allSessions.filter((session) => !session.parentSessionPath)
      : this.allSessions;
    const nameFiltered = this.nameFilter === "all"
      ? parentFiltered
      : parentFiltered.filter(hasSessionName);

    const trimmed = query.trim();

    if (this.sortMode === "threaded" && !trimmed) {
      // Threaded mode without search: show tree structure. Cache by the
      // stable source array and parent-only mode when nameFilter==="all".
      // The tree does not depend on names, so it survives in-place name
      // mutations and query typing/clearing until the session set changes.
      const canCache = this.nameFilter === "all";
      if (canCache && this._treeCache !== null && this._treeCache.sessionsRef === this.allSessions && this._treeCache.parentsOnly === this.parentsOnly) {
        this.filteredNodes = this._treeCache.flat;
      } else {
        const roots = buildSessionTree(nameFiltered);
        const flat = flattenSessionTree(roots);
        this.filteredNodes = flat;
        if (canCache) this._treeCache = { sessionsRef: this.allSessions, parentsOnly: this.parentsOnly, flat };
      }
    } else {
      // Other modes or with search: flat list via filterAndSortSessions. Leave
      // the tree cache in place — a later "threaded + no query" reuses it as
      // long as the session array ref is stable.
      const filtered = filterAndSortSessions(nameFiltered, query, this.sortMode);
      this.filteredNodes = filtered.map((session) => ({
        session,
        depth: 0,
        isLast: true,
        ancestorContinues: [],
      }));
    }

    this.selectedIndex = Math.min(
      this.selectedIndex,
      Math.max(0, this.filteredNodes.length - 1),
    );
  }

  invalidate(): void {
    this.searchInput.invalidate();
  }

  render(width: number): string[] {
    const t = this.theme;
    const lines: string[] = [];

    // Search input
    lines.push(...this.searchInput.render(width));
    lines.push(""); // Blank line after search

    if (this.filteredNodes.length === 0) {
      let emptyMessage: string;
      if (this.parentsOnly) {
        emptyMessage = "  No matching parent threads. Ctrl+O shows child threads too.";
      } else if (this.nameFilter === "named") {
        const toggleKey = keyText("app.session.toggleNamedFilter");
        if (this.showCwd) {
          emptyMessage = `  No named sessions found. Press ${toggleKey} to show all.`;
        } else {
          emptyMessage = `  No named sessions in current folder. Press ${toggleKey} to show all, or Tab to view all.`;
        }
      } else if (this.showCwd) {
        emptyMessage = "  No sessions found";
      } else {
        emptyMessage = "  No sessions in current folder. Press Tab to view all.";
      }
      lines.push(t.fg("muted", truncateToWidth(emptyMessage, width, "…")));
      return lines;
    }

    // Calculate visible range with scrolling
    const startIndex = Math.max(
      0,
      Math.min(
        this.selectedIndex - Math.floor(this.maxVisible / 2),
        this.filteredNodes.length - this.maxVisible,
      ),
    );
    const endIndex = Math.min(startIndex + this.maxVisible, this.filteredNodes.length);

    for (let i = startIndex; i < endIndex; i++) {
      const node = this.filteredNodes[i]!;
      const session = node.session;
      const isSelected = i === this.selectedIndex;
      const isConfirmingDelete = session.path === this.confirmingDeletePath;
      const isCurrent = this.isCurrentSessionPath(session.path);
      const hasName = !!session.name;

      // Build tree prefix
      const prefix = buildTreePrefix(node);

      // Session display text
      const displayText = (session.name ?? session.firstMessage)
        .replace(/[\x00-\x1f\x7f]/g, " ")
        .trim();

      // Right side: path (if toggled) + cwd (if all scope) + message count + age
      const age = formatSessionDate(session.modified);
      const msgCount = String(session.messageCount);
      let rightPart = `${msgCount} ${age}`;
      if (this.showCwd && session.cwd) {
        rightPart = `${shortenPath(session.cwd)} ${rightPart}`;
      }
      if (this.showPath) {
        rightPart = `${shortenPath(session.path)} ${rightPart}`;
      }

      // Cursor
      const cursor = isSelected ? t.fg("accent", "› ") : "  ";

      // Calculate available width for message
      const prefixWidth = visibleWidth(prefix);
      const rightWidth = visibleWidth(rightPart) + 2;
      const availableForMsg = width - 2 - prefixWidth - rightWidth; // -2 for cursor
      const truncatedMsg = truncateToWidth(displayText, Math.max(10, availableForMsg), "…");

      // Style message — same color logic as built-in
      let messageColor: Parameters<Theme["fg"]>[0] | null = null;
      if (isConfirmingDelete) {
        messageColor = "error";
      } else if (isCurrent) {
        messageColor = "accent";
      } else if (hasName) {
        messageColor = "warning";
      }
      let styledMsg = messageColor ? t.fg(messageColor, truncatedMsg) : truncatedMsg;
      if (isSelected) {
        styledMsg = t.bold(styledMsg);
      }

      // Build line — same layout as built-in
      const leftPart = cursor + t.fg("dim", prefix) + styledMsg;
      const leftWidth = visibleWidth(leftPart);
      const spacing = Math.max(1, width - leftWidth - visibleWidth(rightPart));
      const styledRight = t.fg(isConfirmingDelete ? "error" : "dim", rightPart);
      let line = leftPart + " ".repeat(spacing) + styledRight;
      if (isSelected) {
        line = t.bg("selectedBg", line);
      }
      lines.push(truncateToWidth(line, width));
    }

    // Scroll indicator
    if (startIndex > 0 || endIndex < this.filteredNodes.length) {
      const scrollText = `  (${this.selectedIndex + 1}/${this.filteredNodes.length})`;
      lines.push(t.fg("muted", truncateToWidth(scrollText, width, "")));
    }

    return lines;
  }

  handleInput(data: string): void {
    const kb = getKeybindings();

    // Handle delete confirmation state first — intercept all keys
    if (this.confirmingDeletePath !== null) {
      if (kb.matches(data, "tui.select.confirm")) {
        const pathToDelete = this.confirmingDeletePath;
        this.setConfirmingDeletePath(null);
        this.onDeleteSession?.(pathToDelete);
        return;
      }
      if (kb.matches(data, "tui.select.cancel")) {
        this.setConfirmingDeletePath(null);
        return;
      }
      // Ignore all other keys while confirming
      return;
    }

    if (kb.matches(data, "tui.input.tab")) {
      this.onToggleScope?.();
      return;
    }

    if (kb.matches(data, "app.session.toggleSort")) {
      this.onToggleSort?.();
      return;
    }

    if (kb.matches(data, "app.session.toggleNamedFilter")) {
      this.onToggleNameFilter?.();
      return;
    }

    // Ctrl+P: toggle path display
    if (kb.matches(data, "app.session.togglePath")) {
      this.showPath = !this.showPath;
      this.onTogglePath?.(this.showPath);
      return;
    }

    // Ctrl+D: initiate delete confirmation
    if (kb.matches(data, "app.session.delete")) {
      this.startDeleteConfirmationForSelectedSession();
      return;
    }

    // Ctrl+R: rename selected session
    if (kb.matches(data, "app.session.rename")) {
      const selected = this.filteredNodes[this.selectedIndex];
      if (selected) {
        this.onRenameSession?.(selected.session.path);
      }
      return;
    }

    // Ctrl+Backspace: convenience alias for delete when search is empty
    if (kb.matches(data, "app.session.deleteNoninvasive")) {
      if (this.searchInput.getValue().length > 0) {
        this.searchInput.handleInput(data);
        this.filterSessions(this.searchInput.getValue());
        return;
      }
      this.startDeleteConfirmationForSelectedSession();
      return;
    }

    if (kb.matches(data, "tui.select.up")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
    } else if (kb.matches(data, "tui.select.down")) {
      this.selectedIndex = Math.min(this.filteredNodes.length - 1, this.selectedIndex + 1);
    } else if (kb.matches(data, "tui.select.pageUp")) {
      this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisible);
    } else if (kb.matches(data, "tui.select.pageDown")) {
      this.selectedIndex = Math.min(this.filteredNodes.length - 1, this.selectedIndex + this.maxVisible);
    } else if (kb.matches(data, "tui.select.confirm")) {
      const selected = this.filteredNodes[this.selectedIndex];
      if (selected && this.onSelect) {
        this.onSelect(selected.session.path);
      }
    } else if (kb.matches(data, "tui.select.cancel")) {
      this.onCancel?.();
    } else if (matchesKey(data, "ctrl+o")) {
      // Picker-local shortcut; existing configurable session actions take priority.
      this.onToggleParentsOnly?.();
    } else {
      // Pass everything else to search input
      this.searchInput.handleInput(data);
      this.filterSessions(this.searchInput.getValue());
    }
  }
}

// Top-level component — mirrors SessionSelectorComponent layout exactly:
// Spacer(1) → DynamicBorder → Spacer(1) → Header → Spacer(1) → SessionList → Spacer(1) → DynamicBorder
// Or, when in rename mode: same layout wrapping a rename panel

class FastResumePicker extends Container {
  private header: FastResumeHeader;
  private sessionList: FastResumeSessionList;
  private renameInput: Input;
  private theme: Theme;
  private tuiRequestRender: () => void;
  private done: (result: FastResumeResult) => void;

  private scope: PickerScope = "current";
  private sortMode: SortMode = "threaded";
  private nameFilter: NameFilter = "all";
  private currentSessions: SessionHeader[] | null = null;
  private allSessions: SessionHeader[] | null = null;
  private currentLoading = false;
  private allLoading = false;

  private allMetas: SessionFileMeta[] = [];
  private loadingAbort = new AbortController();
  private allLoadSeq = 0;
  private currentLoadSeq = 0;
  // #2 — Current-scope metas not yet forward-loaded (beyond the top-N immediate
  // pass). The background current load drains these in batches of 50.
  private remainingCurrentMetas: SessionFileMeta[] = [];

  // Deferred rename-name resolution. The picker displays rows immediately
  // with forward-only headers (fast: ~80ms for 2.5k sessions); the latest rename
  // name (which pi appends at EOF, past the forward stop) is resolved per file
  // in the background and applied in-place, so a row's name pops in without
  // blocking the initial render. See resolveSessionNamesDeferred in scanner.ts.
  private nameResolveQueue: SessionHeader[] = [];
  private nameResolveScheduled = false;
  private nameResolveSeq = 0;
  private olderNameQueue: SessionHeader[] = [];
  private olderNameScanRunning = false;

  private stopLoading(): void {
    this.loadingAbort.abort();
    this.index.flush();
  }
  private nameResolvedPaths = new Set<string>();

  private mode: "list" | "rename" = "list";
  private renameTargetPath: string | null = null;

  private cwd: string;
  private sessionDir: string | undefined;
  private usesDefaultSessionDir: boolean;

  // Focusable — propagate to sessionList or renameInput
  private _focused = false;
  get focused() { return this._focused; }
  set focused(v: boolean) {
    this._focused = v;
    this.sessionList.focused = v;
    this.renameInput.focused = v;
    if (v && this.mode === "rename") {
      this.renameInput.focused = true;
    }
  }

  private buildBaseLayout(content: Component, options?: { showHeader?: boolean }): void {
    this.clear();
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder((s) => this.theme.fg("accent", s)));
    this.addChild(new Spacer(1));
    if (options?.showHeader ?? true) {
      this.addChild(this.header);
      this.addChild(new Spacer(1));
    }
    this.addChild(content);
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder((s) => this.theme.fg("accent", s)));
  }

  constructor(
    theme: Theme,
    currentCwd: string,
    sessionDir: string | undefined,
    usesDefaultSessionDir: boolean,
    currentSessionPath: string | undefined,
    initialCurrentSessions: SessionHeader[],
    remainingCurrentMetas: SessionFileMeta[],
    done: (result: FastResumeResult) => void,
    tuiRequestRender: () => void,
    parentsOnlyStatePath: string,
    private index: ScopedSessionIndex,
    initialQuery?: string,
  ) {
    super();
    this.theme = theme;
    this.done = done;
    this.tuiRequestRender = tuiRequestRender;
    // The All-scope metadata is populated only when All is requested.
    this.allMetas = [];
    this.cwd = currentCwd;
    this.sessionDir = sessionDir;
    this.usesDefaultSessionDir = usesDefaultSessionDir;

    // Create header
    this.header = new FastResumeHeader(theme, tuiRequestRender);

    // Create rename input
    this.renameInput = new Input();
    this.renameInput.onSubmit = (value) => {
      void this.confirmRename(value);
    };

    // Create session list
    this.sessionList = new FastResumeSessionList(theme, currentSessionPath);
    this.currentSessions = initialCurrentSessions;
    this.allSessions = null; // loaded in the background by startAllLoadBackground

    // Set initial data into the list
    this.header.parentsOnly = this.sessionList.parentsOnly = readParentsOnly(parentsOnlyStatePath);
    this.sessionList.setSessions(initialCurrentSessions, false);

    // Seed an optional initial query from /fast-resume <query>
    if (initialQuery !== undefined && initialQuery !== "") {
      this.sessionList.searchInput.setValue(initialQuery);
      this.sessionList.filterSessions(initialQuery);
    }

    // Wire session list events
    this.sessionList.onSelect = (sessionPath) => {
      this.header.clearStatusTimeout();
      this.stopLoading();
      this.nameResolveSeq++; // cancel any pending name-resolution ticks
      this.done({ sessionPath, cancelled: false });
    };
    this.sessionList.onCancel = () => {
      this.header.clearStatusTimeout();
      this.stopLoading();
      this.nameResolveSeq++;
      this.done({ cancelled: true });
    };
    this.sessionList.onExit = () => {
      this.header.clearStatusTimeout();
      this.stopLoading();
      this.nameResolveSeq++;
      this.done({ cancelled: true });
    };
    this.sessionList.onToggleScope = () => this.toggleScope();
    this.sessionList.onToggleSort = () => this.toggleSortMode();
    this.sessionList.onToggleNameFilter = () => this.toggleNameFilter();
    this.sessionList.onToggleParentsOnly = () => {
      const parentsOnly = !this.sessionList.parentsOnly;
      this.sessionList.setParentsOnly(parentsOnly);
      this.header.parentsOnly = parentsOnly;
      try {
        writeFileSync(parentsOnlyStatePath, JSON.stringify({ parentsOnly }) + "\n");
      } catch {
        this.header.setStatusMessage({ type: "error", message: "Could not save the parents-only preference." }, 3000);
      }
      this.tuiRequestRender();
    };
    this.sessionList.onTogglePath = (showPath) => {
      this.header.showPath = showPath;
      this.tuiRequestRender();
    };
    this.sessionList.onDeleteConfirmationChange = (path) => {
      this.header.confirmingDeletePath = path;
      this.tuiRequestRender();
    };
    this.sessionList.onError = (msg) => {
      this.header.setStatusMessage({ type: "error", message: msg }, 3000);
      this.tuiRequestRender();
    };
    this.sessionList.onDeleteSession = async (sessionPath) => {
      const result = await deleteSessionFile(sessionPath);
      if (result.ok) {
        this.index.forget(sessionPath);
        // Remove from both caches
        if (this.currentSessions) {
          this.currentSessions = this.currentSessions.filter((s) => s.path !== sessionPath);
        }
        if (this.allSessions) {
          this.allSessions = this.allSessions.filter((s) => s.path !== sessionPath);
        }
        const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
        const showCwd = this.scope === "all";
        this.sessionList.setSessions(sessions, showCwd);
        const msg = result.method === "trash" ? "Session moved to trash" : "Session deleted";
        this.header.setStatusMessage({ type: "info", message: msg }, 2000);
        // Refresh sessions in background since the file is gone
        await this.refreshSessionsAfterMutation();
      } else {
        const errorMessage = result.error ?? "Unknown error";
        this.header.setStatusMessage({ type: "error", message: `Failed to delete: ${errorMessage}` }, 3000);
      }
      this.tuiRequestRender();
    };
    this.sessionList.onRenameSession = (sessionPath) => {
      if (this.scope === "current" && this.currentLoading) return;
      if (this.scope === "all" && this.allLoading) return;
      const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
      const session = sessions.find((s) => s.path === sessionPath);
      this.enterRenameMode(sessionPath, session?.name);
    };

    // Build layout
    this.buildBaseLayout(this.sessionList);

    this.enqueueNameResolution(initialCurrentSessions);

    // #2 — Current scope shows the top-N headers immediately; the rest stream
    // in from the background (silent: header stays on "◉ Current Folder",
    // rows appear as batches complete). currentLoading tracks this for the
    // rename guard and refresh cancellation; header.loading is NOT flipped so
    // the initial view doesn't flash a loading state over visible rows.
    this.remainingCurrentMetas = remainingCurrentMetas;
    this.currentLoading = remainingCurrentMetas.length > 0;
    if (this.currentLoading) this.startCurrentLoadBackground();
    this.header.loading = false;

    // Leave other projects untouched until the user switches to All.
  }

  private enterRenameMode(sessionPath: string, currentName?: string): void {
    this.mode = "rename";
    this.renameTargetPath = sessionPath;
    this.renameInput.setValue(currentName ?? "");
    this.renameInput.focused = true;

    const panel = new Container();
    panel.addChild(new Text(this.theme.bold("Rename Session"), 1, 0));
    panel.addChild(new Spacer(1));
    panel.addChild(this.renameInput);
    panel.addChild(new Spacer(1));
    panel.addChild(new Text(
      this.theme.fg("muted", `${keyText("tui.select.confirm")} to save · ${keyText("tui.select.cancel")} to cancel`),
      1,
      0,
    ));

    this.buildBaseLayout(panel, { showHeader: false });
    this.tuiRequestRender();
  }

  private exitRenameMode(): void {
    this.mode = "list";
    this.renameTargetPath = null;
    this.buildBaseLayout(this.sessionList);
    this.tuiRequestRender();
  }

  private async confirmRename(value: string): Promise<void> {
    const next = value.trim();
    if (!next) return;
    const target = this.renameTargetPath;
    if (!target) {
      this.exitRenameMode();
      return;
    }

    try {
      const mgr = SessionManager.open(target);
      mgr.appendSessionInfo(next);
      await this.refreshSessionsAfterMutation();
    } finally {
      this.exitRenameMode();
    }
  }

  private rescanScope(scope: PickerScope): SessionHeader[] {
    const metas = scope === "all"
      ? loadAllSessionMetas(this.sessionDir, this.usesDefaultSessionDir)
      : this.sessionDir ? scanSessionDir(this.sessionDir) : [];
    const headers = this.index.load(metas);
    const visible = scope === "current" && !this.usesDefaultSessionDir ? filterByCwd(headers, this.cwd) : headers;
    this.enqueueNameResolution(visible);
    return sortByModified(visible);
  }

  private async refreshSessionsAfterMutation(): Promise<void> {
    // Rescan from disk so renames, deletes, and newly created sessions are
    // reflected in the list. This mirrors upstream's loadScope(scope, "refresh").
    // Bump the sequence numbers first so any in-progress background loads
    // stop before they can overwrite the refreshed data.
    this.allLoadSeq++;
    this.currentLoadSeq++;
    this.nameResolveSeq++;
    this.nameResolveQueue = [];
    this.olderNameQueue = [];
    this.nameResolvedPaths.clear();
    this.allLoading = false;
    this.allSessions = null;
    this.currentLoading = false;
    this.remainingCurrentMetas = [];
    try {
      if (this.scope === "current") {
        this.currentSessions = this.rescanScope("current");
        this.sessionList.setSessions(this.currentSessions, false);
      } else {
        this.allLoading = true;
        this.allSessions = this.rescanScope("all");
        this.allLoading = false;
        this.sessionList.setSessions(this.allSessions, true);
      }
      this.header.loading = false;
      this.header.loadProgress = null;
    } catch (err) {
      this.currentLoading = false;
      this.allLoading = false;
      this.header.loading = false;
      this.header.loadProgress = null;
      const message = err instanceof Error ? err.message : String(err);
      this.header.setStatusMessage({ type: "error", message: `Failed to refresh: ${message}` }, 4000);
    }
  }

  // #2 — Background current-scope load: forward-load the remaining current
  // metas (those beyond the top-N immediate pass) in cooperative batches of
  // 50, merging into currentSessions (re-sorted by modified) and streaming
  // rows into the visible list when the user is on current scope. Silent — no
  // header loading indicator (rows are already visible). Idempotent; cancelled
  // by currentLoadSeq bumps (refresh) or loadingAbort (select/cancel/exit).
  private startCurrentLoadBackground(): void {
    if (this.remainingCurrentMetas.length === 0) {
      this.currentLoading = false;
      return;
    }
    this.currentLoading = true;
    const seq = ++this.currentLoadSeq;
    const sorted = this.remainingCurrentMetas;
    setImmediate(() => this.runCurrentLoadHeaders(seq, sorted));
  }

  // #5 — Background current-scope load. Seeds the accumulator with a snapshot
  // of the top-N immediate headers (one copy, ~30 elements), appends each
  // batch's cwd-filtered headers in place (no per-batch array copy or re-sort),
  // and sorts once at completion. Reuses one growing array ref for display, so
  // the threaded-tree cache is invalidated before each setSessions to rebuild
  // with the new rows. Intermediate order is insertion order ≈ mtime desc
  // (batches arrive pre-sorted by mtime). Fixes the prior per-batch
  // merge that duplicated earlier batches' headers.
  private runCurrentLoadHeaders(seq: number, sorted: SessionFileMeta[]): void {
    const BATCH_SIZE = 50;
    let offset = 0;
    // Seed with a copy of the immediate top-N headers so appending batches
    // can't mutate the list's current array out from under a prior render, and
    // so the accumulator owns its storage independently.
    const acc: SessionHeader[] = (this.currentSessions ?? []).slice();

    const show = () => {
      this.currentSessions = acc;
      if (this.scope === "current") {
        this.sessionList.invalidateTreeCache();
        this.sessionList.setSessions(acc, false);
        this.tuiRequestRender();
      }
    };

    const loadBatch = () => {
      if (seq !== this.currentLoadSeq) return;
      if (this.loadingAbort?.signal.aborted) { this.currentLoading = false; return; }

      const batch = sorted.slice(offset, offset + BATCH_SIZE);
      if (batch.length === 0) {
        this.currentLoading = false;
        sortByModified(acc); // final sort in place (sortByModified returns acc)
        show();
        return;
      }

      let headers: SessionHeader[];
      try {
        headers = this.index.load(batch);
      } catch (err) {
        this.currentLoading = false;
        this.handleCurrentLoadError(seq, err);
        return;
      }

      if (!this.usesDefaultSessionDir) headers = filterByCwd(headers, this.cwd);
      acc.push(...headers);
      this.enqueueNameResolution(headers);
      show();

      offset += BATCH_SIZE;
      setImmediate(loadBatch);
    };

    setImmediate(loadBatch);
  }

  private handleCurrentLoadError(seq: number, err: unknown): void {
    if (seq !== this.currentLoadSeq) return;
    const message = err instanceof Error ? err.message : String(err);
    if (this.scope === "current") {
      this.header.setStatusMessage({ type: "error", message: `Failed to load sessions: ${message}` }, 4000);
      this.tuiRequestRender();
    }
  }

  // Kick off the background all-scope load: first stat all session dirs (the
  // ~100ms-at-scale cost deferred off the first-paint critical path), then
  // forward-load headers in cooperative batches. Idempotent — a no-op if a
  // load is already running or already complete. Called only for All.
  private startAllLoadBackground(): void {
    if (this.allLoading) return;        // already running
    if (this.allSessions !== null) return; // already complete
    this.allLoading = true;
    const seq = ++this.allLoadSeq;
    setImmediate(() => this.runAllLoadMetas(seq));
  }

  // Phase 1: stat all session dirs in the background,
  // then dispatch phase 2 (header batches). Releases allLoading and aborts if
  // superseded by a newer load (e.g. a refresh).
  private runAllLoadMetas(seq: number): void {
    if (seq !== this.allLoadSeq) return;
    if (this.loadingAbort?.signal.aborted) { this.allLoading = false; return; }

    let allMetas: SessionFileMeta[];
    try {
      allMetas = loadAllSessionMetas(this.sessionDir, this.usesDefaultSessionDir);
    } catch (err) {
      this.allLoading = false;
      this.handleAllLoadError(seq, err);
      return;
    }
    if (seq !== this.allLoadSeq) return;
    this.allMetas = allMetas;
    this.runAllLoadHeaders(seq, sortByModifiedDesc(allMetas));
  }

  // Phase 2: forward-load all-scope headers in cooperative batches of 50,
  // enqueuing each batch for background rename-name resolution. Updates the
  // active list + progress only while the user is viewing "all" scope.
  // #5 — Background all-scope header load. Appends each batch into a single
  // growing array (no per-batch array copy or re-sort) and sorts once at
  // completion. Reuses one array ref for display, so the threaded-tree cache
  // is invalidated before each setSessions to rebuild with the new rows.
  // Intermediate order is insertion order ≈ mtime desc (batches arrive
  // pre-sorted by mtime; the threaded tree re-sorts internally regardless).
  private runAllLoadHeaders(seq: number, sorted: SessionFileMeta[]): void {
    const BATCH_SIZE = 50;
    let offset = 0;
    const allParsed: SessionHeader[] = [];

    if (this.scope === "all") {
      this.header.loadProgress = { loaded: 0, total: sorted.length };
      this.tuiRequestRender();
    }

    const loadBatch = () => {
      if (seq !== this.allLoadSeq) return; // stale — release
      if (this.loadingAbort?.signal.aborted) { this.allLoading = false; return; }

      const batch = sorted.slice(offset, offset + BATCH_SIZE);
      if (batch.length === 0) {
        this.allLoading = false;
        this.allSessions = sortByModified(allParsed); // final sort in place

        // If we're currently showing "all" scope, update the list
        if (this.scope === "all") {
          this.header.loading = false;
          this.sessionList.invalidateTreeCache();
          this.sessionList.setSessions(this.allSessions, true);
          this.tuiRequestRender();

          // Auto-dismiss if no sessions exist anywhere
          if (this.allSessions.length === 0 && (this.currentSessions?.length ?? 0) === 0) {
            this.done({ cancelled: true });
          }
        }
        return;
      }

      let headers: SessionHeader[];
      try {
        // Forward-only: the rename name resolves in the background via
        // resolveSessionNamesDeferred (enqueued below), so rows appear with the
        // correct firstMessage immediately and names populate in-place.
        headers = this.index.load(batch);
      } catch (err) {
        this.allLoading = false;
        this.handleAllLoadError(seq, err);
        return;
      }

      allParsed.push(...headers);
      // Enqueue this batch's headers (carrying forward-pass bookkeeping) for
      // background rename-name resolution. Names populate in-place as they
      // resolve; if the user is viewing "all" scope, newly-named rows reflect
      // in the active list.
      this.enqueueNameResolution(headers);

      // If we're currently showing "all" scope, update progress. Reuse the
      // growing allParsed ref (insertion order ≈ mtime desc); invalidate the
      // tree cache so it rebuilds with the appended rows.
      if (this.scope === "all") {
        this.header.loadProgress = { loaded: allParsed.length, total: sorted.length };
        this.allSessions = allParsed;
        this.sessionList.invalidateTreeCache();
        this.sessionList.setSessions(this.allSessions, true);
        this.tuiRequestRender();
      }

      offset += BATCH_SIZE;
      setImmediate(loadBatch);
    };

    setImmediate(loadBatch);
  }

  private handleAllLoadError(seq: number, err: unknown): void {
    if (seq !== this.allLoadSeq) return;
    const message = err instanceof Error ? err.message : String(err);
    if (this.scope === "all") {
      this.header.loading = false;
      this.header.setStatusMessage({ type: "error", message: `Failed to load sessions: ${message}` }, 4000);
      this.tuiRequestRender();
    }
  }

  // Enqueue forward-loaded headers for background rename-name resolution.
  // Each path is resolved at most once (deduped via nameResolvedPaths). A
  // header whose forward pass reached EOF already has its final name — it's
  // marked resolved and skipped (no tail read). The rest carry the forward
  // pass's consumed bytes as a lower bound so the tail read never re-reads
  // already-covered bytes. Safe to call for the current-scope sessions at
  // construction and for each batch of the all-scope background load.
  private enqueueNameResolution(headers: SessionHeader[]): void {
    for (const h of headers) {
      if (this.nameResolvedPaths.has(h.path)) continue;
      this.nameResolvedPaths.add(h.path);
      if (h._fwdReachedEof) {
        const meta = this.index.metaFor(h);
        if (meta) this.index.remember(meta, h);
        continue;
      }
      this.nameResolveQueue.push(h);
    }
    this.scheduleNameResolution();
  }

  private scheduleNameResolution(): void {
    if (this.nameResolveScheduled) return;
    this.nameResolveScheduled = true;
    setImmediate(() => this.drainNameResolution());
  }

  // Resolve one cooperative batch of rename names (up to 50 per tick), apply
  // any found names in-place, and re-render once for the whole batch. Yields
  // between batches so input stays responsive even while thousands of tail
  // reads resolve. Aborts cleanly on select/cancel/exit via nameResolveSeq.
  private drainNameResolution(): void {
    this.nameResolveScheduled = false;
    if (this.loadingAbort?.signal.aborted) return;
    const seq = this.nameResolveSeq;
    const BATCH = 50;
    const batch = this.nameResolveQueue.splice(0, BATCH);
    if (batch.length === 0) return;

    // Pure core: skip reached-EOF headers, bound each tail by the forward
    // pass's consumed bytes. Returns only paths whose tail found a session_info.
    const metas = new Map<string, SessionFileMeta>();
    for (const h of batch) {
      const meta = this.index.metaFor(h);
      if (meta) metas.set(h.path, meta);
    }
    const updates = resolveSessionNamesDeferred(batch, metas);

    let updatedAny = false;
    for (const h of batch) {
      const meta = this.index.metaFor(h);
      if (!meta) continue;
      if (updates.has(h.path)) {
        const name = updates.get(h.path);
        this.index.remember(meta, { ...h, name });
        if (this.applyNameUpdate(h.path, name)) updatedAny = true;
      } else {
        this.olderNameQueue.push(h);
      }
    }

    if (updatedAny) this.renderResolvedNames();
    if (this.nameResolveQueue.length > 0) this.scheduleNameResolution();
    if (!this.olderNameScanRunning && this.olderNameQueue.length > 0) {
      this.olderNameScanRunning = true;
      void this.scanOlderNames(seq);
    }
  }

  private async scanOlderNames(seq: number): Promise<void> {
    const signal = this.loadingAbort.signal;
    try {
      while (!signal.aborted && seq === this.nameResolveSeq) {
        const h = this.olderNameQueue.shift();
        if (!h) break;
        const meta = this.index.metaFor(h);
        if (!meta) continue;
        const result = await findOlderName(meta, h._fwdConsumedBytes ?? 0, signal);
        if (signal.aborted || seq !== this.nameResolveSeq) return;
        if (!result) continue;
        const name = result.found ? result.name : h.name;
        this.index.remember(meta, { ...h, name });
        if (name !== h.name && this.applyNameUpdate(h.path, name)) this.renderResolvedNames();
      }
    } finally {
      this.olderNameScanRunning = false;
      if (!signal.aborted && this.olderNameQueue.length > 0) {
        this.olderNameScanRunning = true;
        void this.scanOlderNames(this.nameResolveSeq);
      }
    }
  }

  private renderResolvedNames(): void {
    const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
    this.sessionList.setSessions(sessions, this.scope === "all", true);
    this.tuiRequestRender();
  }

  // Apply a resolved name to the session with the given path in both the
  // current- and all-scope caches. The same logical session may appear as
  // distinct objects in the two caches, so both are updated. Returns whether a
  // session was found and updated (so the caller can batch re-renders).
  private applyNameUpdate(path: string, name: string | undefined): boolean {
    let updated = false;
    const updateArr = (arr: SessionHeader[] | null) => {
      if (!arr) return;
      for (const s of arr) {
        if (s.path === path) {
          s.name = name;
          // #4 — name is part of the cached search blob; drop it so the next
          // matchSession rebuilds with the new name.
          invalidateSessionSearchText(s);
          updated = true;
        }
      }
    };
    updateArr(this.currentSessions);
    updateArr(this.allSessions);
    return updated;
  }

  private toggleScope(): void {
    if (this.scope === "current") {
      this.scope = "all";
      this.header.scope = "all";

      if (this.allSessions !== null) {
        // All-scope headers are already loaded — show them.
        this.header.loading = false;
        this.sessionList.setSessions(this.allSessions, true);
      } else {
        // Load other projects on demand, streaming results as they arrive.
        this.header.loading = true;
        this.startAllLoadBackground();
      }
    } else {
      this.scope = "current";
      this.header.scope = "current";
      this.header.loading = false;
      this.sessionList.setSessions(this.currentSessions ?? [], false);
    }

    this.tuiRequestRender();
  }

  private toggleSortMode(): void {
    // Cycle: threaded → recent → relevance → threaded
    this.sortMode = this.sortMode === "threaded" ? "recent" : this.sortMode === "recent" ? "relevance" : "threaded";
    this.header.sortMode = this.sortMode;
    this.sessionList.setSortMode(this.sortMode);
    this.tuiRequestRender();
  }

  private toggleNameFilter(): void {
    this.nameFilter = this.nameFilter === "all" ? "named" : "all";
    this.header.nameFilter = this.nameFilter;
    this.sessionList.setNameFilter(this.nameFilter);
    this.tuiRequestRender();
  }

  handleInput(data: string): void {
    if (this.mode === "rename") {
      const kb = getKeybindings();
      if (kb.matches(data, "tui.select.cancel")) {
        this.exitRenameMode();
        return;
      }
      this.renameInput.handleInput(data);
      return;
    }
    this.sessionList.handleInput(data);
  }
}

async function showFastResumePicker(
  ctx: ExtensionCommandContext,
  initialQuery?: string,
): Promise<void> {
  const cwd = ctx.cwd;
  const sessionDir = ctx.sessionManager.getSessionDir();
  const usesDefaultSessionDir = getUsesDefaultSessionDir(ctx.sessionManager);

  const t0 = Date.now();
  const index = new ScopedSessionIndex(join(getAgentDir(), "pi-fast-resume-index"));

  // #2 — Forward-load only the top-N most-recent current-scope sessions before
  // first paint; the rest stream in from the background. The current-scope
  // stat is scoped to one dir. Other dirs are scanned only on demand.
  const {
    headers: currentSessions,
    remaining: remainingCurrentMetas,
  } = loadCurrentSessionsTopN(cwd, sessionDir, usesDefaultSessionDir, IMMEDIATE_CURRENT_COUNT, index);

  const loadTime = Date.now() - t0;

  ctx.ui.notify(
    `Fast resume: ${currentSessions.length} current${remainingCurrentMetas.length > 0 ? " (streaming)" : ""}, loaded in ${loadTime}ms`,
    "info",
  );

  if (ctx.mode !== "tui") {
    if (!ctx.hasUI) return;
    if (currentSessions.length === 0) {
      ctx.ui.notify("No sessions found to resume.", "info");
      return;
    }
    const items = currentSessions.map((h) => `${h.name ?? h.firstMessage} (${formatSessionDate(h.modified)})`);
    const pick = await ctx.ui.select("Fast resume \u2014 pick a session", items);
    if (pick === undefined) return;
    const idx = items.indexOf(pick);
    if (idx < 0) return;
    const session = currentSessions[idx];
    if (session) await ctx.switchSession(session.path);
    return;
  }

  const result = await ctx.ui.custom<FastResumeResult>(
    (_tui, theme, _kb, done) => {
      const picker = new FastResumePicker(
        theme,
        cwd,
        sessionDir,
        usesDefaultSessionDir,
        ctx.sessionManager.getSessionFile(),
        currentSessions,
        remainingCurrentMetas,
        (result) => done(result),
        () => _tui.requestRender(),
        join(getAgentDir(), "pi-fast-resume-state.json"),
        index,
        initialQuery,
      );

      return picker;
    },
  );

  if (result && result.sessionPath && !result.cancelled) {
    await ctx.switchSession(result.sessionPath);
  }
}

import { installInteractivePatch } from "./src/interactive-patch.js";

export default function (pi: ExtensionAPI) {
  const config = readConfig();
  const hijack = config.hijackResume !== false;
  let runner: { createCommandContext(): ExtensionCommandContext } | undefined;
  let restores: Array<() => void> = [];

  // Pi 0.99 binds session_start before setupExtensionShortcuts, including
  // session replacement. Factories loaded for discovery must not patch the UI.
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || restores.length) return;
    try {
      if (hijack) restores.push(installInteractivePatch(InteractiveMode.prototype, "showSessionSelector", function (original, ...args) {
        const currentRunner = this.session?.extensionRunner;
        if (!currentRunner?.createCommandContext) return original.apply(this, args);
        return showFastResumePicker(currentRunner.createCommandContext()).catch((error: unknown) => {
          ctx.ui.notify(`Fast resume: ${String(error)}`, "error");
        });
      }));
      if (config.shortcut) restores.push(installInteractivePatch(InteractiveMode.prototype, "setupExtensionShortcuts", function (original, extensionRunner) {
        runner = extensionRunner;
        return original.call(this, extensionRunner);
      }));
    } catch (error) {
      for (const restore of restores.reverse()) restore();
      restores = [];
      ctx.ui.notify(String(error), "warning");
    }
  });

  if (!hijack) pi.registerCommand("fast-resume", {
    description: "Fast session resume",
    getArgumentCompletions: (prefix: string) => prefix ? [{ value: prefix, label: `Search: ${prefix}` }] : null,
    handler: async (args, ctx) => { await showFastResumePicker(ctx, args?.trim() || undefined); },
  });
  if (config.shortcut) pi.registerShortcut(config.shortcut as KeyId, {
    description: "Fast session resume",
    handler: async (ctx) => {
      if (ctx.mode !== "tui") return;
      if (!runner) { ctx.ui.notify("Fast resume: session shortcuts are not bound", "error"); return; }
      await showFastResumePicker(runner.createCommandContext());
    },
  });
  pi.on("session_shutdown", () => {
    for (const restore of restores.reverse()) restore();
    restores = [];
    runner = undefined;
  });
}
