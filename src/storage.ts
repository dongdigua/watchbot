import { validateResult, type TrackingResult } from "./tracking/result.ts";
import type { PageSnapshot } from "./browser/tools.ts";
import {
  taskInput,
  type InvestigationContext,
  type TaskInput,
} from "./tracking/prompts.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { taskSources } from "./browser/policy.ts";
import { minimumInterval, nextCheckAt, type CheckPlan } from "./scheduler.ts";
import {
  isTrackingMemo,
  type Memo,
  type TrackingScope,
} from "./memos/client.ts";

export interface Delivery {
  id: string;
  task: string;
  revision: number;
  channel: "comment" | "gotify";
  content: string;
  state: "pending" | "sent" | "cancelled";
  attempts: number;
  retryAt: number;
  remoteName: string | null;
}

export type TaskState = "tracking" | "awaiting" | "completed" | "inactive";
export interface Task {
  name: string;
  memo: Memo;
  bodyHash: string;
  revision: number;
  state: TaskState;
  verified: boolean;
  needsAnalysis: boolean;
  urls: string[];
  hostnames: string[];
  nextCheckAt: number | null;
  scheduleReason: string;
}

export type RunState =
  "running" | "finished" | "failed" | "cancelled" | "interrupted";
export type RunError = "network" | "rate_limit" | "model";
export interface Run {
  id: string;
  task: string;
  revision: number;
  state: RunState;
  startedAt: number;
  finishedAt: number | null;
  retryAt: number | null;
  errorCode: RunError | null;
}

type TaskRow = {
  name: string;
  memo: string;
  body_hash: string;
  revision: number;
  state: TaskState;
  verified: number;
  needs_analysis: number;
  urls: string;
  hostnames: string;
  next_check_at: number | null;
  schedule_reason: string;
};

function readTask(row: TaskRow): Task {
  return {
    name: row.name,
    memo: JSON.parse(row.memo) as Memo,
    bodyHash: row.body_hash,
    revision: row.revision,
    state: row.state,
    verified: Boolean(row.verified),
    needsAnalysis: Boolean(row.needs_analysis),
    urls: JSON.parse(row.urls) as string[],
    hostnames: JSON.parse(row.hostnames) as string[],
    nextCheckAt: row.next_check_at,
    scheduleReason: row.schedule_reason,
  };
}

export function retryDelay(failures: number): number {
  return Math.min(60 * 60_000, 60_000 * 2 ** Math.min(failures, 6));
}

export class Storage {
  #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS scope (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        space TEXT NOT NULL,
        author TEXT NOT NULL,
        robot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        name TEXT PRIMARY KEY,
        memo TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        state TEXT NOT NULL CHECK (state IN ('tracking', 'awaiting', 'completed', 'inactive')),
        verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
        needs_analysis INTEGER NOT NULL CHECK (needs_analysis IN (0, 1)),
        urls TEXT NOT NULL,
        hostnames TEXT NOT NULL,
        next_check_at INTEGER,
        schedule_reason TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL REFERENCES tasks(name),
        revision INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'finished', 'failed', 'cancelled', 'interrupted')),
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        retry_at INTEGER,
        error_code TEXT CHECK (error_code IN ('network', 'rate_limit', 'model'))
      );
      CREATE TABLE IF NOT EXISTS goals (
        task TEXT PRIMARY KEY REFERENCES tasks(name), id TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL, completed INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observations (
        run TEXT PRIMARY KEY REFERENCES runs(id), result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_inputs (
        task TEXT PRIMARY KEY REFERENCES tasks(name), input TEXT NOT NULL,
        revision INTEGER NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, dedup_key TEXT NOT NULL UNIQUE, task TEXT NOT NULL REFERENCES tasks(name),
        revision INTEGER NOT NULL, channel TEXT NOT NULL CHECK(channel IN ('comment', 'gotify')),
        content TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending', 'sent', 'cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL, remote_name TEXT
      );
      CREATE TABLE IF NOT EXISTS comments (
        name TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(name), memo TEXT NOT NULL,
        hash TEXT NOT NULL, body_hash TEXT NOT NULL, processed_revision INTEGER
      );
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(state, retry_at);
      CREATE INDEX IF NOT EXISTS tasks_due ON tasks(verified, state, next_check_at);
      CREATE INDEX IF NOT EXISTS runs_task ON runs(task, revision, state);
      UPDATE runs SET state = 'interrupted' WHERE state = 'running';
      UPDATE tasks SET verified = 0;
    `);
    const plans = this.#db
      .prepare(
        `SELECT tasks.*, COALESCE(
        (SELECT MAX(runs.finished_at) FROM runs JOIN observations ON observations.run = runs.id
          WHERE runs.task = tasks.name),
        (SELECT MAX(finished_at) FROM runs WHERE runs.task = tasks.name AND runs.state = 'finished')
      ) AS last_check_at FROM tasks
      WHERE state = 'tracking' AND needs_analysis = 0 AND next_check_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM runs WHERE runs.task = tasks.name AND runs.state = 'finished')`,
      )
      .all() as (TaskRow & { last_check_at: number })[];
    for (const row of plans) {
      const task = readTask(row);
      const interval = minimumInterval(task.memo, this.#comments(task.name));
      const earliest = nextCheckAt(
        { interval, reason: "恢复检查计划" },
        row.last_check_at,
        interval,
      );
      this.#db
        .prepare(
          "UPDATE tasks SET next_check_at = MAX(next_check_at, ?) WHERE name = ?",
        )
        .run(earliest, task.name);
    }
  }

  close(): void {
    this.#db.close();
  }

  bindScope(scope: TrackingScope): void {
    const current = this.#db
      .prepare("SELECT space, author, robot FROM scope WHERE singleton = 1")
      .get() as TrackingScope | undefined;
    if (
      current &&
      (current.space !== scope.space ||
        current.author !== scope.author ||
        current.robot !== scope.robot)
    ) {
      throw new Error(
        "数据库已绑定其他 Memos 范围，必须先询问用户，不能自动改选",
      );
    }
    this.#db
      .prepare("INSERT OR IGNORE INTO scope VALUES (1, ?, ?, ?)")
      .run(scope.space, scope.author, scope.robot);
  }

  #scope(): TrackingScope {
    const scope = this.#db
      .prepare("SELECT space, author, robot FROM scope WHERE singleton = 1")
      .get() as TrackingScope | undefined;
    if (!scope) throw new Error("尚未绑定 Memos 范围");
    return scope;
  }

  getTask(name: string): Task | undefined {
    const row = this.#db
      .prepare("SELECT * FROM tasks WHERE name = ?")
      .get(name) as TaskRow | undefined;
    return row && readTask(row);
  }

  listTasks(): Task[] {
    return (
      this.#db.prepare("SELECT * FROM tasks ORDER BY name").all() as TaskRow[]
    ).map(readTask);
  }

  #upsert(memo: Memo, now: number): boolean {
    if (!isTrackingMemo(memo, this.#scope()))
      throw new Error("拒绝保存不属于绑定范围的任务");
    const current = this.getTask(memo.name);
    const bodyHash = createHash("sha256").update(memo.content).digest("hex");
    const contentChanged = current?.bodyHash !== bodyHash;
    const comments = this.#comments(memo.name);
    const minimumChanged =
      !!current &&
      minimumInterval(current.memo, comments) !==
        minimumInterval(memo, comments);
    const sources = taskSources(memo, comments);
    const sourcesChanged =
      !!current &&
      JSON.stringify(current.urls) !== JSON.stringify(sources.urls);
    const needsAnalysis =
      contentChanged ||
      sourcesChanged ||
      minimumChanged ||
      current?.state === "inactive";
    // 正文/来源/下限/重新激活推进修订；Space/可见性/标签变化只更新控制字段。
    const changed = needsAnalysis;
    const keepSchedule =
      !!current &&
      current.state !== "inactive" &&
      !(minimumChanged && current.state === "tracking") &&
      (!needsAnalysis ||
        !!this.#db
          .prepare("SELECT 1 FROM task_inputs WHERE task = ?")
          .get(memo.name));
    const state =
      sources.urls.length === 0
        ? "awaiting"
        : current?.state === "completed"
          ? "completed"
          : !needsAnalysis && current
            ? current.state
            : "tracking";
    this.#db
      .prepare(
        `
      INSERT INTO tasks (name, memo, body_hash, revision, state, verified, needs_analysis, urls, hostnames, next_check_at, schedule_reason)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        memo = excluded.memo, body_hash = excluded.body_hash, revision = excluded.revision,
        state = excluded.state, verified = 1, needs_analysis = excluded.needs_analysis,
        urls = excluded.urls, hostnames = excluded.hostnames,
        next_check_at = excluded.next_check_at, schedule_reason = excluded.schedule_reason
    `,
      )
      .run(
        memo.name,
        JSON.stringify(memo),
        bodyHash,
        (current?.revision ?? 0) + Number(changed),
        state,
        Number(needsAnalysis || current?.needsAnalysis),
        JSON.stringify(sources.urls),
        JSON.stringify(sources.hostnames),
        keepSchedule
          ? current!.nextCheckAt
          : sources.urls.length && state !== "completed"
            ? now
            : null,
        keepSchedule
          ? current!.scheduleReason
          : sources.urls.length
            ? "任务新增或修订，等我理解目标"
            : "缺少有效 HTTPS 来源，等你补充",
      );
    if (changed) this.#cancelDeliveries(memo.name);
    return changed;
  }

  #cancelDeliveries(name: string): void {
    this.#db
      .prepare(
        "UPDATE outbox SET state = 'cancelled' WHERE task = ? AND state = 'pending'",
      )
      .run(name);
  }

  #deactivate(name: string): boolean {
    const task = this.getTask(name);
    if (!task || task.state === "inactive") return false;
    this.#db
      .prepare(
        `UPDATE tasks SET state = 'inactive', verified = 0,
      revision = revision + 1, next_check_at = NULL, schedule_reason = '任务已撤销或不可读'
      WHERE name = ?`,
      )
      .run(name);
    this.#cancelDeliveries(name);
    this.#db.prepare("DELETE FROM task_inputs WHERE task = ?").run(name);
    return true;
  }

  // 只能提交完整成功的列表；同一事务内更新现有任务及停用缺失任务。
  applySnapshot(memos: Memo[], now: number): string[] {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const names = new Set<string>();
      const changed: string[] = [];
      for (const memo of memos) {
        if (names.has(memo.name)) throw new Error("Memos 同步集合包含重复任务");
        names.add(memo.name);
        if (this.#upsert(memo, now)) changed.push(memo.name);
      }
      for (const task of this.listTasks()) {
        if (!names.has(task.name) && this.#deactivate(task.name))
          changed.push(task.name);
      }
      this.#db.exec("COMMIT");
      return changed;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  observe(memo: Memo, now: number): boolean {
    return this.#upsert(memo, now);
  }

  deactivate(name: string): boolean {
    return this.#deactivate(name);
  }

  suspend(name?: string): void {
    if (name === undefined) this.#db.exec("UPDATE tasks SET verified = 0");
    else
      this.#db
        .prepare("UPDATE tasks SET verified = 0 WHERE name = ?")
        .run(name);
  }

  getRun(id: string): Run | undefined {
    return this.#db
      .prepare(
        `SELECT id, task, revision, state, started_at AS startedAt,
      finished_at AS finishedAt, retry_at AS retryAt, error_code AS errorCode
      FROM runs WHERE id = ?`,
      )
      .get(id) as Run | undefined;
  }

  claimDue(now: number): Run | undefined {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db
        .prepare(
          `SELECT tasks.name, tasks.revision FROM tasks
        WHERE verified = 1 AND state != 'inactive'
        AND (next_check_at <= ? OR (needs_analysis = 1 AND
          (next_check_at IS NULL OR EXISTS (SELECT 1 FROM task_inputs WHERE task = tasks.name))))
        AND NOT EXISTS (SELECT 1 FROM runs WHERE state = 'running')
        AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.task = tasks.name
          AND runs.revision = tasks.revision AND runs.state = 'failed' AND retry_at > ?)
        ORDER BY next_check_at, name LIMIT 1`,
        )
        .get(now, now) as { name: string; revision: number } | undefined;
      if (!row) {
        this.#db.exec("COMMIT");
        return;
      }
      const id = randomUUID();
      this.#db
        .prepare(
          `INSERT INTO runs (id, task, revision, state, started_at)
        VALUES (?, ?, ?, 'running', ?)`,
        )
        .run(id, row.name, row.revision, now);
      this.#db.exec("COMMIT");
      return this.getRun(id);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #running(id: string): Run {
    const run = this.getRun(id);
    if (!run || run.state !== "running") throw new Error("运行不存在或已结束");
    return run;
  }

  scheduleRun(id: string, plan: CheckPlan, now: number): void {
    const run = this.#running(id);
    const task = this.assertCurrent(run.task, run.revision);
    const due = nextCheckAt(
      plan,
      now,
      minimumInterval(task.memo, this.#comments(task.name)),
    );
    if (task.state !== "tracking")
      throw new Error("只有追踪中的任务可以安排定期检查");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db
        .prepare(
          "UPDATE tasks SET next_check_at = ?, schedule_reason = ?, needs_analysis = 0 WHERE name = ?",
        )
        .run(due, plan.reason.trim(), task.name);
      this.#db
        .prepare(
          "UPDATE runs SET state = 'finished', finished_at = ? WHERE id = ?",
        )
        .run(now, id);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  failRun(id: string, errorCode: RunError, now: number, retryAt: number): void {
    this.#running(id);
    this.#db
      .prepare(
        `UPDATE runs SET state = 'failed', error_code = ?,
      finished_at = ?, retry_at = ? WHERE id = ?`,
      )
      .run(errorCode, now, retryAt, id);
  }

  cancelRun(id: string, now: number): void {
    this.#running(id);
    this.#db
      .prepare(
        "UPDATE runs SET state = 'cancelled', finished_at = ? WHERE id = ?",
      )
      .run(now, id);
  }

  recordComments(task: Task, comments: Memo[], now: number): boolean {
    this.assertCurrent(task.name, task.revision);
    const scope = this.#scope();
    const previousMinimum = minimumInterval(
      task.memo,
      this.#comments(task.name),
    );
    if (comments.some((comment) => comment.parent !== task.name))
      throw new Error("拒绝保存其他任务评论");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      let changed = false;
      for (const row of this.#db
        .prepare("SELECT name, memo FROM comments WHERE task = ?")
        .all(task.name) as { name: string; memo: string }[]) {
        if (
          (JSON.parse(row.memo) as Memo).creator === scope.author &&
          !comments.some((comment) => comment.name === row.name)
        ) {
          this.#db.prepare("DELETE FROM comments WHERE name = ?").run(row.name);
          changed = true;
        }
      }
      for (const comment of comments) {
        if (comment.creator !== scope.author && comment.creator !== scope.robot)
          continue;
        const hash = createHash("sha256").update(comment.content).digest("hex");
        const old = this.#db
          .prepare("SELECT hash FROM comments WHERE name = ?")
          .get(comment.name) as { hash: string } | undefined;
        if (old?.hash === hash) {
          this.#db
            .prepare("UPDATE comments SET memo = ? WHERE name = ?")
            .run(JSON.stringify(comment), comment.name);
          continue;
        }
        this.#db
          .prepare(
            `INSERT INTO comments VALUES (?, ?, ?, ?, ?, NULL)
          ON CONFLICT(name) DO UPDATE SET memo = excluded.memo, hash = excluded.hash,
          body_hash = excluded.body_hash, processed_revision = NULL`,
          )
          .run(
            comment.name,
            task.name,
            JSON.stringify(comment),
            hash,
            task.bodyHash,
          );
        if (comment.creator === scope.author) changed = true;
      }
      const currentComments = this.#comments(task.name);
      const minimumChanged =
        previousMinimum !== minimumInterval(task.memo, currentComments);
      changed ||= minimumChanged;
      if (changed) {
        const sources = taskSources(task.memo, currentComments);
        this.#db
          .prepare(
            `UPDATE tasks SET revision = revision + 1, needs_analysis = 1,
          urls = ?, hostnames = ?, next_check_at = CASE
            WHEN state = 'tracking' AND ? THEN ?
            WHEN EXISTS (SELECT 1 FROM task_inputs WHERE task = ?) THEN next_check_at
            ELSE ? END WHERE name = ?`,
          )
          .run(
            JSON.stringify(sources.urls),
            JSON.stringify(sources.hostnames),
            Number(minimumChanged),
            now,
            task.name,
            now,
            task.name,
          );
        this.#cancelDeliveries(task.name);
      }
      this.#db.exec("COMMIT");
      return changed;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #comments(name: string): Memo[] {
    return (
      this.#db
        .prepare("SELECT memo FROM comments WHERE task = ?")
        .all(name) as { memo: string }[]
    ).map((row) => JSON.parse(row.memo) as Memo);
  }

  ownComments(name: string): Memo[] {
    return this.#comments(name).filter(
      (memo) => memo.creator === this.#scope().robot,
    );
  }

  forgetOwnComment(task: string, name: string): void {
    this.#db
      .prepare(
        `DELETE FROM comments WHERE task = ? AND name = ?
      AND json_extract(memo, '$.creator') = ?`,
      )
      .run(task, name, this.#scope().robot);
  }

  rememberOwnComment(task: string, memo: Memo): void {
    if (
      !this.getTask(task) ||
      memo.parent !== task ||
      memo.creator !== this.#scope().robot
    )
      throw new Error("拒绝保存范围外机器人评论");
    this.#db
      .prepare(
        `INSERT INTO comments VALUES (?, ?, ?, ?, ?, NULL)
      ON CONFLICT(name) DO UPDATE SET memo = excluded.memo`,
      )
      .run(
        memo.name,
        task,
        JSON.stringify(memo),
        createHash("sha256").update(memo.content).digest("hex"),
        this.getTask(task)!.bodyHash,
      );
  }

  context(task: Task): InvestigationContext {
    const goal = this.#db
      .prepare("SELECT description, completed FROM goals WHERE task = ?")
      .get(task.name) as { description: string; completed: number } | undefined;
    const previousInput = this.#db
      .prepare("SELECT input FROM task_inputs WHERE task = ?")
      .get(task.name) as { input: string } | undefined;
    const observations = (
      this.#db
        .prepare(
          `SELECT observations.result FROM observations JOIN runs ON runs.id = observations.run
      WHERE runs.task = ? ORDER BY runs.started_at, runs.id`,
        )
        .all(task.name) as { result: string }[]
    ).map((row) => JSON.parse(row.result) as TrackingResult);
    const comments = this.#db
      .prepare(
        "SELECT memo, body_hash, processed_revision FROM comments WHERE task = ? ORDER BY name",
      )
      .all(task.name) as {
      memo: string;
      body_hash: string;
      processed_revision: number | null;
    }[];
    const snapshots = this.#db
      .prepare(
        `SELECT data FROM snapshots JOIN runs ON runs.id = snapshots.run WHERE runs.task = ?`,
      )
      .all(task.name) as { data: string }[];
    return {
      memo: task.memo,
      revision: task.revision,
      bodyHash: task.bodyHash,
      canChangeGoal: task.needsAnalysis,
      scheduledAt: task.nextCheckAt,
      ...(previousInput
        ? { previousInput: JSON.parse(previousInput.input) as TaskInput }
        : {}),
      ...(goal
        ? {
            previousGoal: {
              description: goal.description,
              completed: !!goal.completed,
            },
          }
        : {}),
      history: observations.map((result) => JSON.stringify(result)),
      knownSources: [
        ...new Set(
          snapshots.map((row) => (JSON.parse(row.data) as PageSnapshot).url),
        ),
      ],
      comments: comments.map((row) => JSON.parse(row.memo) as Memo),
      processedComments: Object.fromEntries(
        comments.map((row) => [
          (JSON.parse(row.memo) as Memo).name,
          row.processed_revision,
        ]),
      ),
      commentBodyHashes: Object.fromEntries(
        comments.map((row) => [
          (JSON.parse(row.memo) as Memo).name,
          row.body_hash,
        ]),
      ),
    };
  }

  #saveInput(task: Task): void {
    this.#db
      .prepare(
        `INSERT INTO task_inputs VALUES (?, ?, ?, ?)
        ON CONFLICT(task) DO UPDATE SET input = excluded.input,
          revision = excluded.revision, state = excluded.state`,
      )
      .run(
        task.name,
        JSON.stringify(
          taskInput({ memo: task.memo, comments: this.#comments(task.name) }),
        ),
        task.revision,
        task.state,
      );
  }

  skipRun(id: string, now: number): void {
    const run = this.#running(id);
    const task = this.assertCurrent(run.task, run.revision);
    const previous = this.#db
      .prepare("SELECT revision, state FROM task_inputs WHERE task = ?")
      .get(task.name) as { revision: number; state: TaskState } | undefined;
    if (!task.needsAnalysis || !previous)
      throw new Error("只有已处理任务的用户修订可以跳过抓取");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db
        .prepare(
          "UPDATE tasks SET needs_analysis = 0, state = ? WHERE name = ?",
        )
        .run(previous.state, task.name);
      this.#db
        .prepare("UPDATE comments SET processed_revision = ? WHERE task = ?")
        .run(task.revision, task.name);
      this.#db
        .prepare(
          `UPDATE outbox SET state = 'pending', revision = ?
          WHERE task = ? AND revision = ? AND state = 'cancelled'`,
        )
        .run(task.revision, task.name, previous.revision);
      this.#saveInput(this.getTask(task.name)!);
      this.#db
        .prepare(
          "UPDATE runs SET state = 'finished', finished_at = ? WHERE id = ?",
        )
        .run(now, id);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #queue(
    task: Task,
    channel: Delivery["channel"],
    key: string,
    content: string,
    now: number,
  ): void {
    this.#db
      .prepare(
        `INSERT INTO outbox (id, dedup_key, task, revision, channel, content, state, retry_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      ON CONFLICT(dedup_key) DO UPDATE SET id = excluded.id, revision = excluded.revision, content = excluded.content,
        state = 'pending', retry_at = excluded.retry_at WHERE outbox.state = 'cancelled'`,
      )
      .run(
        `rml-${randomUUID().replaceAll("-", "")}`,
        key,
        task.name,
        task.revision,
        channel,
        content,
        now,
      );
  }

  saveSnapshots(id: string, snapshots: PageSnapshot[]): void {
    this.#running(id);
    const insert = this.#db.prepare(
      "INSERT OR IGNORE INTO snapshots VALUES (?, ?, ?)",
    );
    for (const snapshot of snapshots)
      insert.run(snapshot.id, id, JSON.stringify(snapshot));
  }

  completeRun(
    id: string,
    result: TrackingResult,
    snapshots: PageSnapshot[],
    now: number,
  ): void {
    const run = this.#running(id);
    const task = this.assertCurrent(run.task, run.revision);
    const context = this.context(task);
    validateResult(result, snapshots, context.previousGoal, task.needsAnalysis);
    const due = result.nextCheck
      ? nextCheckAt(
          result.nextCheck,
          now,
          minimumInterval(task.memo, context.comments),
        )
      : null;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.saveSnapshots(id, snapshots);
      this.#db
        .prepare("INSERT INTO observations VALUES (?, ?)")
        .run(id, JSON.stringify(result));
      let goal = this.#db
        .prepare("SELECT id, completed FROM goals WHERE task = ?")
        .get(task.name) as { id: string; completed: number } | undefined;
      const newGoal = result.goalChange === "new" || !goal;
      if (result.goalChange !== "unclear") {
        if (newGoal) goal = { id: randomUUID(), completed: 0 };
        this.#db
          .prepare(
            `INSERT INTO goals VALUES (?, ?, ?, ?)
          ON CONFLICT(task) DO UPDATE SET id = excluded.id, description = excluded.description, completed = excluded.completed`,
          )
          .run(
            task.name,
            goal!.id,
            result.goal,
            goal!.completed || Number(result.observation === "satisfied"),
          );
      }
      const state =
        result.observation === "needs_input"
          ? "awaiting"
          : goal?.completed || result.observation === "satisfied"
            ? "completed"
            : "tracking";
      this.#db
        .prepare(
          `UPDATE tasks SET state = ?, needs_analysis = 0, next_check_at = ?, schedule_reason = ? WHERE name = ?`,
        )
        .run(
          state,
          state === "tracking" ? due : null,
          result.nextCheck?.reason ?? result.question ?? "目标已完成",
          task.name,
        );
      this.#saveInput(this.getTask(task.name)!);
      const references = result.evidence
        .map((evidence) => {
          const page = snapshots.find(
            (snapshot) => snapshot.id === evidence.snapshotId,
          )!;
          return `${page.url}\n> ${evidence.quote}\nfetched: ${new Date(page.fetchedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`;
        })
        .join("\n\n");
      const description = `${result.summary}${references ? `\n\n${references}` : ""}`;
      const plan =
        state === "tracking" && due
          ? `\n\n下次一定：${new Date(due).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}。${result.nextCheck!.reason}`
          : "";
      const ownNames = new Set(
        this.ownComments(task.name).map((memo) => memo.name),
      );
      const userComments = (
        this.#db
          .prepare(
            `SELECT name, hash FROM comments WHERE task = ? AND processed_revision IS NULL ORDER BY name`,
          )
          .all(task.name) as { name: string; hash: string }[]
      ).filter((row) => !ownNames.has(row.name));
      if (result.observation === "satisfied" && goal) {
        const eventId = `${task.name}:${goal.id}:satisfied`;
        this.#queue(
          task,
          "comment",
          `${eventId}:comment`,
          `目标已确认：${result.goal}\n\n${description}`,
          now,
        );
        this.#queue(
          task,
          "gotify",
          `${eventId}:gotify`,
          JSON.stringify({
            title: result.notification!.title,
            body: description,
          }),
          now,
        );
      } else if (result.observation === "needs_input") {
        this.#queue(
          task,
          "comment",
          `${task.name}:question:${task.bodyHash}:${result.question}`,
          `需要补充：${result.question}`,
          now,
        );
      } else if (state !== "completed") {
        const previous = context.history?.at(-1);
        const lastSummary = previous
          ? (JSON.parse(previous) as TrackingResult).summary
          : undefined;
        if (newGoal || result.summary !== lastSummary || userComments.length) {
          const key = userComments.length
            ? JSON.stringify(userComments)
            : `${goal!.id}:${result.summary}`;
          this.#queue(
            task,
            "comment",
            `${task.name}:progress:${key}`,
            `${newGoal ? `收到！${result.goal}\n\n` : ""}${description}${plan}`,
            now,
          );
        }
      }
      if (
        state === "completed" &&
        context.previousGoal?.completed &&
        userComments.length
      )
        this.#queue(
          task,
          "comment",
          `${task.name}:reply:${JSON.stringify(userComments)}`,
          description,
          now,
        );
      const failed = this.#db
        .prepare(
          `SELECT state FROM runs WHERE task = ? AND id != ? ORDER BY started_at DESC, rowid DESC LIMIT 1`,
        )
        .get(task.name, id) as { state: string } | undefined;
      if (failed?.state === "failed" && this.failureCount(task.name) >= 3)
        this.#queue(
          task,
          "comment",
          `${task.name}:recovered:${id}`,
          "检查已恢复，当前结论和计划已保存。",
          now,
        );
      this.#db
        .prepare("UPDATE comments SET processed_revision = ? WHERE task = ?")
        .run(task.revision, task.name);
      this.#db
        .prepare(
          "UPDATE runs SET state = 'finished', finished_at = ? WHERE id = ?",
        )
        .run(now, id);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  failureCount(name: string): number {
    const rows = this.#db
      .prepare(
        "SELECT state FROM runs WHERE task = ? AND revision = (SELECT revision FROM tasks WHERE name = ?) ORDER BY started_at DESC, rowid DESC",
      )
      .all(name, name) as { state: RunState }[];
    let count = 0;
    for (const row of rows) {
      if (row.state === "finished") break;
      if (row.state === "failed") count++;
    }
    return count;
  }

  noteFailure(task: Task, now: number): void {
    this.assertCurrent(task.name, task.revision);
    if (this.failureCount(task.name) >= 3)
      this.#queue(
        task,
        "comment",
        `${task.name}:failure:${task.revision}`,
        "连续检查失败，暂时无法确认目标状态；会按退避计划重试，不代表目标尚未发生。",
        now,
      );
  }

  dueDeliveries(now: number): Delivery[] {
    this.#db
      .prepare(
        `UPDATE outbox SET state = 'cancelled' WHERE state = 'pending'
      AND EXISTS (SELECT 1 FROM tasks WHERE tasks.name = outbox.task
        AND (tasks.revision != outbox.revision OR tasks.state = 'inactive'))`,
      )
      .run();
    return this.#db
      .prepare(
        `SELECT id, task, revision, channel, content, state, attempts,
      retry_at AS retryAt, remote_name AS remoteName FROM outbox
      WHERE state = 'pending' AND retry_at <= ? ORDER BY retry_at, rowid`,
      )
      .all(now) as unknown as Delivery[];
  }

  finishDelivery(id: string, remoteName: string): void {
    this.#db
      .prepare(
        "UPDATE outbox SET state = 'sent', remote_name = ? WHERE id = ? AND state = 'pending'",
      )
      .run(remoteName, id);
  }

  retryDelivery(id: string, now: number): void {
    const row = this.#db
      .prepare("SELECT attempts FROM outbox WHERE id = ?")
      .get(id) as { attempts: number };
    this.#db
      .prepare(
        "UPDATE outbox SET attempts = attempts + 1, retry_at = ? WHERE id = ? AND state = 'pending'",
      )
      .run(now + retryDelay(row.attempts), id);
  }

  assertCurrent(name: string, revision: number): Task {
    const task = this.getTask(name);
    if (
      !task ||
      !task.verified ||
      task.state === "inactive" ||
      task.revision !== revision
    ) {
      throw new Error("任务授权未确认、已撤销或修订已失效");
    }
    return task;
  }
}
