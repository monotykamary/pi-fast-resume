import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSessionDir } from "../src/scanner.js";
import { findOlderName, SessionIndex } from "../src/session-index.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "resume-index-"));
  dirs.push(dir);
  const session = join(dir, "one.jsonl");
  const index = join(dir, "index.json");
  const row = (x: unknown) => JSON.stringify(x) + "\n";
  writeFileSync(session, row({ type: "session", id: "one", cwd: "/project", parentSession: "/parent.jsonl",
    timestamp: "2026-01-01T00:00:00Z" }) + row({ type: "message", message: { role: "user", content: "first prompt" } }));
  return { dir, session, index, row, metas: () => scanSessionDir(dir) };
}

describe("session index", () => {
  it("reuses metadata across index instances without reopening an unchanged log", () => {
    const { index, metas, session } = setup();
    const stat = metas();
    const cold = new SessionIndex(index);
    const [header] = cold.load(stat);
    cold.remember(stat[0]!, { ...header!, name: "old name" });
    cold.flush();
    rmSync(session);
    const reopened = new SessionIndex(index);
    const [cached] = reopened.load(stat);
    expect(cached).toMatchObject({ name: "old name", firstMessage: "first prompt",
      parentSessionPath: "/parent.jsonl", _fwdReachedEof: true });
    expect(cached!.modified).toBeInstanceOf(Date);
    expect(reopened.load(metas())).toEqual([]);
  });

  it("rescans new or changed files and ignores damaged index data", () => {
    const { index, metas, session, row } = setup();
    writeFileSync(index, "{");
    const cold = new SessionIndex(index);
    const before = metas();
    const [header] = cold.load(before);
    cold.remember(before[0]!, { ...header!, name: "stale" });
    cold.flush();
    appendFileSync(session, row({ type: "session_info", name: "new" }));
    const [changed] = new SessionIndex(index).load(metas());
    expect(changed).toMatchObject({ firstMessage: "first prompt", _fwdReachedEof: false });
    expect(changed?.name).toBeUndefined();
  });

  it("recovers an older title and respects a later explicit clear", async () => {
    const { index, metas, session, row } = setup();
    const signal = new AbortController().signal;
    const filler = row({ type: "message", message: { role: "assistant", content: "x".repeat(40_000) } });
    appendFileSync(session, row({ type: "session_info", name: "buried" }) + filler);
    const [meta] = metas();
    const [header] = new SessionIndex(index).load([meta!]);
    await expect(findOlderName(meta!, header!._fwdConsumedBytes!, signal)).resolves.toEqual({ found: true, name: "buried" });
    appendFileSync(session, row({ type: "session_info", name: " " }) + filler);
    await expect(findOlderName(metas()[0]!, header!._fwdConsumedBytes!, signal)).resolves.toEqual({ found: true, name: undefined });
  });
});
