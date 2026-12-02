import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrateDatabase } from "../src/migrate.ts";
import { Storage } from "../src/storage.ts";
import type { Memo, TrackingScope } from "../src/memos/client.ts";

const space = "spaces/track";
const author = "users/owner";
const scope: TrackingScope = { robot: "users/bot", spaces: [space] };

const memo: Memo = {
  name: "memos/legacy",
  creator: author,
  space: space,
  content: "等正式开售 https://example.com/product",
  visibility: "SPACE",
  state: "NORMAL",
  tags: [],
  parent: "",
  updateTime: "",
};

test("独立迁移脚本把旧 8 表库合并到 tasks 内联状态并保持幂等", (t) => {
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
    CREATE TABLE task_inputs (
      task TEXT PRIMARY KEY, input TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL
    );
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
  db.prepare("INSERT INTO scope VALUES (1, ?, ?, ?)").run(
    space,
    author,
    scope.robot,
  );
  db.prepare(
    "INSERT INTO tasks VALUES (?, ?, ?, 1, 'completed', 1, 0, ?, ?, NULL, '完成')",
  ).run(
    memo.name,
    JSON.stringify(memo),
    "hash-1",
    JSON.stringify(["https://example.com/product"]),
    JSON.stringify(["example.com"]),
  );
  db.prepare(
    "INSERT INTO goals VALUES (?, 'goal-uuid-1', '等正式开售', 1)",
  ).run(memo.name);
  db.prepare(
    "INSERT INTO runs VALUES ('run-1', ?, 1, 'finished', 1000, 2000, NULL, NULL)",
  ).run(memo.name);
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
  db.prepare("INSERT INTO task_inputs VALUES (?, ?, 1, 'completed')").run(
    memo.name,
    JSON.stringify({ body: memo.content, authorComments: [] }),
  );
  for (const [name, creator] of [
    ["memos/bot", scope.robot],
    ["memos/author", author],
  ]) {
    db.prepare(
      "INSERT INTO comments VALUES (?, ?, ?, 'h', 'hash-1', NULL)",
    ).run(
      name,
      memo.name,
      JSON.stringify({
        ...memo,
        name,
        parent: memo.name,
        creator,
        content: `${creator} 评论`,
      }),
    );
  }
  db.prepare("INSERT INTO snapshots VALUES ('s1', 'run-1', ?)").run(
    JSON.stringify({
      id: "s1",
      url: "https://example.com/product",
      httpStatus: 200,
      fetchedAt: 2000,
      text: "open",
    }),
  );
  db.prepare(
    "INSERT INTO outbox VALUES ('rml-1', ?, ?, 1, 'gotify', '{}', 'sent', 0, 1000, '42')",
  ).run(`${memo.name}:goal-uuid-1:satisfied:gotify`, memo.name);
  db.close();

  const first = migrateDatabase(path);
  assert.equal(first.rebuilt, true);
  assert.equal(first.migratedInputs, 1);
  assert.equal(first.migratedComments, 1);
  assert.equal(first.migratedHistory, 1);
  assert.equal(first.migratedSnapshots, 1);
  assert.deepEqual(first.droppedTables, [
    "events",
    "goals",
    "observations",
    "task_inputs",
    "comments",
    "runs",
  ]);

  const second = migrateDatabase(path);
  assert.deepEqual(second, {
    rebuilt: false,
    migratedInputs: 0,
    migratedComments: 0,
    migratedHistory: 0,
    migratedSnapshots: 0,
    droppedTables: [],
  });

  const storage = new Storage(path);
  t.after(() => storage.close());
  // 旧版单 Space 范围（space + author 列）已原地升级，旧任务仍属绑定范围
  storage.observe(memo, 1);
  storage.bindScope(scope);
  const task = storage.getTask(memo.name)!;
  assert.equal(task.cycle, 1);
  assert.equal(task.state, "completed");
  const ctx = storage.context(task);
  assert.equal(ctx.previousInput?.body, memo.content);
  assert.equal(ctx.comments?.length, 1, "机器人评论不进入任务状态");
  assert.equal(ctx.comments?.[0].creator, author);
  assert.deepEqual(ctx.knownSources, ["https://example.com/product"]);
  assert.deepEqual(ctx.history, [
    {
      checkedAt: new Date(1000).toISOString(),
      observation: "satisfied",
      notes: "已开售",
    },
  ]);

  // 确认去重键已迁移为 cycle=1：旧目标身份的完成通知不会因升级重发。
  storage.observe({ ...memo, content: `${memo.content} 谢谢` }, 3000);
  const current = storage.claimDue(3000)!;
  storage.settle(
    current,
    {
      observation: "satisfied",
      changed: false,
      summary: "已开售",
      notes: "已开售",
      notification: { title: "开售" },
      question: null,
      nextCheck: null,
      evidence: [{ snapshotId: "s2", quote: "open" }],
    },
    [
      {
        id: "s2",
        url: "https://example.com/product",
        httpStatus: 200,
        fetchedAt: 3000,
        text: "open",
      },
    ],
    3000,
  );
  assert.equal(
    storage
      .dueDeliveries(3000)
      .filter((delivery) => delivery.channel === "gotify").length,
    0,
  );
});
