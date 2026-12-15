import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { loadSessionHeaderForward, type SessionFileMeta, type SessionHeader, type TailSessionInfo } from "./scanner.js";

type CachedHeader = Pick<SessionHeader, "id" | "cwd" | "parentSessionPath" | "messageCount" | "firstMessage" | "name"> & {
  created: number;
  modified: number;
};
type Row = [size: number, mtime: number, header: CachedHeader];

// A disposable cache, not the source of truth. The caller enumerates live
// files first, so deleted sessions cannot reappear from an old index.
export class SessionIndex {
  private rows = new Map<string, Row>();
  private dirty = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private path: string) {
    try {
      const data = JSON.parse(readFileSync(path, "utf-8"));
      if (data?.version !== 1 || !Array.isArray(data.rows)) return;
      for (const entry of data.rows) {
        const row: Row | undefined = Array.isArray(entry) ? entry[1] : undefined;
        if (!Array.isArray(row) || typeof entry[0] !== "string") continue;
        const h = row[2];
        if (typeof row[0] !== "number" || typeof row[1] !== "number" ||
            !h || typeof h.id !== "string" || typeof h.cwd !== "string" || typeof h.firstMessage !== "string" ||
            typeof h.messageCount !== "number" || !Number.isFinite(h.created) || !Number.isFinite(h.modified) ||
            (h.name !== undefined && typeof h.name !== "string") ||
            (h.parentSessionPath !== undefined && typeof h.parentSessionPath !== "string")) continue;
        this.rows.set(entry[0], row);
      }
    } catch {
      // Unavailable or malformed cache: use the normal scanner.
    }
  }

  load(metas: SessionFileMeta[]): SessionHeader[] {
    const results: SessionHeader[] = [];
    for (const meta of metas) {
      const header = this.loadOne(meta);
      if (header) results.push(header);
    }
    return results;
  }

  loadOne(meta: SessionFileMeta): SessionHeader | null {
    const cached = this.rows.get(meta.path);
    if (cached && cached[0] === meta.size && cached[1] === meta.mtimeMs) {
      const h = cached[2];
      return {
        path: meta.path, id: h.id, cwd: h.cwd, parentSessionPath: h.parentSessionPath,
        messageCount: h.messageCount, firstMessage: h.firstMessage, name: h.name,
        created: new Date(h.created), modified: new Date(h.modified), _fwdReachedEof: true,
      };
    }
    return loadSessionHeaderForward(meta);
  }

  remember(meta: SessionFileMeta, header: SessionHeader, name = header.name): void {
    if (header.firstMessage.length > 4096) {
      // Do not duplicate huge prompts on disk or truncate searchable text.
      this.forget(meta.path);
      return;
    }
    const { id, cwd, parentSessionPath, created, modified, messageCount, firstMessage } = header;
    const existing = this.rows.get(meta.path);
    if (existing && existing[0] === meta.size && existing[1] === meta.mtimeMs) return;
    this.rows.set(meta.path, [meta.size, meta.mtimeMs, {
      id, cwd, parentSessionPath, created: created.getTime(), modified: modified.getTime(),
      messageCount, firstMessage, name,
    }]);
    this.scheduleSave();
  }

  forget(path: string): void {
    if (this.rows.delete(path)) this.scheduleSave();
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (!this.timer) this.timer = setTimeout(() => this.flush(), 1000).unref();
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty) return;
    const temp = this.path + "." + randomUUID() + ".tmp";
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify({ version: 1, rows: [...this.rows] }), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.path);
      this.dirty = false;
    } catch {
      try { rmSync(temp, { force: true }); } catch { /* cache is optional */ }
    }
  }
}

// A project never opens another project's cache until All enumerates it.
export class ScopedSessionIndex {
  private shards = new Map<string, SessionIndex>();
  private loadedMeta = new WeakMap<SessionHeader, SessionFileMeta>();

  constructor(private directory: string) {}

  private forSession(path: string): SessionIndex {
    const dir = dirname(path);
    let shard = this.shards.get(dir);
    if (!shard) {
      const key = createHash("sha256").update(dir).digest("hex");
      shard = new SessionIndex(join(this.directory, key + ".json"));
      this.shards.set(dir, shard);
    }
    return shard;
  }

  load(metas: SessionFileMeta[]): SessionHeader[] {
    // Load each directory shard only when a candidate from it is needed.
    const results: SessionHeader[] = [];
    for (const meta of metas) {
      const header = this.forSession(meta.path).loadOne(meta);
      if (header) {
        this.loadedMeta.set(header, meta);
        results.push(header);
      }
    }
    return results;
  }

  metaFor(header: SessionHeader): SessionFileMeta | undefined {
    return this.loadedMeta.get(header);
  }

  remember(meta: SessionFileMeta, header: SessionHeader): void {
    this.forSession(meta.path).remember(meta, header);
  }

  forget(path: string): void {
    this.forSession(path).forget(path);
  }

  flush(): void {
    for (const shard of this.shards.values()) shard.flush();
  }
}

// The fast head/tail scan already ran. When it missed a name, stream the
// unexamined part in the background, parsing only possible metadata lines.
export async function findOlderName(
  meta: SessionFileMeta, start: number, signal: AbortSignal,
): Promise<TailSessionInfo | undefined> {
  if (signal.aborted) return undefined;
  if (start >= meta.size) return { found: false };
  const stream = createReadStream(meta.path, { encoding: "utf8", start, end: meta.size - 1 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const stop = () => lines.close();
  signal.addEventListener("abort", stop, { once: true });
  let result: TailSessionInfo = { found: false };
  try {
    for await (const line of lines) {
      if (!line.includes('"session_info"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type === "session_info") {
          result = { found: true, name: typeof entry.name === "string" ? entry.name.trim() || undefined : undefined };
        }
      } catch { /* skip malformed entries, like the fast scanner */ }
    }
    return signal.aborted ? undefined : result;
  } catch {
    return undefined; // never cache a failed read as an unnamed session
  } finally {
    signal.removeEventListener("abort", stop);
    lines.close();
    stream.destroy();
  }
}
