import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrateDatabase } from "../src/migrate.ts";
import { Storage } from "../src/storage.ts";
import type { Memo, TrackingScope } from "../src/memos/client.ts";

const scope: TrackingScope = {
  space: "spaces/track",
  author: "users/owner",
  robot: "users/bot",
};

const memo: Memo = {
  name: "memos/legacy",
  creator: scope.author,
  space: scope.space,
  content: "等正式开售 https://example.com/product",
  visibility: "SPACE",
  state: "NORMAL",
  tags: [],
  parent: "",
  updateTime: "",
};

test("独立迁移脚本把旧库（含 goals/events、旧 observations）迁移到新结构并保持幂等", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-migrate-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");

  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE scope (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      space TEXT NOT NULL, author TEXT NOT NULL, robot TEXT NOT NULL
    );
    CREATE TABLE tasks (
      name TEXT PRIMARY KEY, memo TEXT NOT NULL, body_hash TEXT NOT NULL,
      revision INTEGER NOT NULL, state TEXT NOT NULL, verified INTEGER NOT NULL,
      needs_analysis INTEGER NOT NULL, urls TEXT NOT NULL, hostnames TEXT NOT NULL,
      next_check_at INTEGER, schedule_reason TEXT NOT NULL
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, task TEXT NOT NULL, revision INTEGER NOT NULL,
      state TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
      retry_at INTEGER, error_code TEXT
    );
    CREATE TABLE goals (
      task TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL, completed INTEGER NOT NULL
    );
    CREATE TABLE events (
      id TEXT PRIMARY KEY, task TEXT NOT NULL, goal TEXT NOT NULL UNIQUE,
      run TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE observations (run TEXT PRIMARY KEY, result TEXT NOT NULL);
    CREATE TABLE snapshots (id TEXT PRIMARY KEY, run TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE outbox (
      id TEXT PRIMARY KEY, dedup_key TEXT NOT NULL UNIQUE, task TEXT NOT NULL,
      revision INTEGER NOT NULL, channel TEXT NOT NULL, content TEXT NOT NULL,
      state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL, remote_name TEXT
    );
    CREATE TABLE comments (
      name TEXT PRIMARY KEY, task TEXT NOT NULL, memo TEXT NOT NULL,
      hash TEXT NOT NULL, body_hash TEXT NOT NULL, processed_revision INTEGER
    );
  `);
  db.prepare("INSERT INTO scope VALUES (1, ?, ?, ?)").run(scope.space, scope.author, scope.robot);
  db.prepare("INSERT INTO tasks VALUES (?, ?, ?, 1, 'completed', 1, 0, ?, ?, NULL, '完成')").run(
    memo.name,
    JSON.stringify(memo),
    "hash-1",
    JSON.stringify(["https://example.com/product"]),
    JSON.stringify(["example.com"]),
  );
  db.prepare("INSERT INTO goals VALUES (?, 'goal-uuid-1', '等正式开售', 1)").run(memo.name);
  db.prepare("INSERT INTO runs VALUES ('run-1', ?, 1, 'finished', 1000, 2000, NULL, NULL)").run(
    memo.name,
  );
  db.prepare("INSERT INTO observations VALUES ('run-1', ?)").run(
    JSON.stringify({
      goal: "等正式开售",
      goalChange: "new",
      observation: "satisfied",
      summary: "已开售",
      notification: { title: "开售" },
      question: null,
      nextCheck: null,
      evidence: [],
    }),
  );
  db.prepare(
    "INSERT INTO outbox VALUES ('rml-1', ?, ?, 1, 'gotify', '{}', 'sent', 0, 1000, '42')",
  ).run(`${memo.name}:goal-uuid-1:satisfied:gotify`, memo.name);
  db.close();

  const first = migrateDatabase(path);
  assert.deepEqual(first, {
    addedCycle: true,
    migratedObservations: 1,
    rewroteOutbox: 1,
    backfilledInputs: 1,
    droppedTables: ["events", "goals"],
  });

  const second = migrateDatabase(path);
  assert.deepEqual(second, {
    addedCycle: false,
    migratedObservations: 0,
    rewroteOutbox: 0,
    backfilledInputs: 0,
    droppedTables: [],
  });

  const storage = new Storage(path);
  t.after(() => storage.close());
  storage.bindScope(scope);
  const task = storage.getTask(memo.name)!;
  assert.equal(task.cycle, 1);
  assert.equal(task.state, "completed");
  const ctx = storage.context(task);
  assert.equal(ctx.previousInput?.body, memo.content);
  assert.deepEqual(ctx.history, [
    {
      checkedAt: new Date(1000).toISOString(),
      observation: "satisfied",
      notes: "已开售",
    },
  ]);

  // 确认去重键已迁移为 cycle=1，避免升级后重复发 Gotify。
  storage.applySnapshot([{ ...memo, content: `${memo.content} 谢谢` }], 3000);
  storage.completeRun(
    storage.claimDue(3000)!.id,
    {
      observation: "satisfied",
      changed: false,
      summary: "已开售",
      notes: "已开售",
      notification: { title: "开售" },
      question: null,
      nextCheck: null,
      evidence: [{ snapshotId: "s1", quote: "open" }],
    },
    [
      {
        id: "s1",
        url: "https://example.com/product",
        httpStatus: 200,
        fetchedAt: 3000,
        text: "open",
      },
    ],
    3000,
  );
  assert.equal(
    storage.dueDeliveries(3000).filter((delivery) => delivery.channel === "gotify").length,
    0,
  );
});
