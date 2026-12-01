import { validateResult, type TrackingResult } from "./tracking/result.ts";
import type { PageSnapshot } from "./browser/tools.ts";
import {
  taskInput,
  type HistoryEntry,
  type InvestigationContext,
  type TaskInput,
} from "./tracking/prompts.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { taskSources } from "./browser/policy.ts";
import { minimumInterval, nextCheckAt, type CheckPlan } from "./scheduler.ts";
import { isTrackingMemo, type Memo, type TrackingScope } from "./memos/client.ts";

export interface Delivery {
  id: string;
  task: string;
  revision: number;
  channel: "comment" | "gotify";
  content: string;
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
  cycle: number;
  state: TaskState;
  verified: boolean;
  needsAnalysis: boolean;
  urls: string[];
  hostnames: string[];
  nextCheckAt: number | null;
  scheduleReason: string;
}

export type RunState = "running" | "finished" | "failed" | "cancelled" | "interrupted";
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
  cycle: number;
  state: TaskState;
  verified: number;
  needs_analysis: number;
  urls: string;
  hostnames: string;
  next_check_at: number | null;
  schedule_reason: string;
};

const readTask = (row: TaskRow): Task => ({
  name: row.name,
  memo: JSON.parse(row.memo) as Memo,
  bodyHash: row.body_hash,
  revision: row.revision,
  cycle: row.cycle,
  state: row.state,
  verified: Boolean(row.verified),
  needsAnalysis: Boolean(row.needs_analysis),
  urls: JSON.parse(row.urls) as string[],
  hostnames: JSON.parse(row.hostnames) as string[],
  nextCheckAt: row.next_check_at,
  scheduleReason: row.schedule_reason,
});

const shortLocalTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatEvidence(evidence: TrackingResult["evidence"], snapshots: PageSnapshot[]): string {
  const byUrl = new Map<string, string[]>();
  for (const item of evidence) {
    const page = snapshots.find((snapshot) => snapshot.id === item.snapshotId)!;
    const quote = item.quote.replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, "$1");
    const list = byUrl.get(page.url);
    if (list) {
      if (!list.includes(quote)) list.push(quote);
    } else {
      byUrl.set(page.url, [quote]);
    }
  }
  return Array.from(byUrl.entries())
    .map(
      ([url, quotes]) =>
        `${url}\n${quotes
          .map((quote) =>
            quote
              .split("\n")
              .map((line) => `> ${line}`)
              .join("\n"),
          )
          .join("\n>\n")}`,
    )
    .join("\n\n");
}

function historyEntry(row: { result: string; started_at: number }): HistoryEntry {
  const parsed = JSON.parse(row.result) as Partial<TrackingResult>;
  // 旧版本 observations 无 notes 字段，回退读取旧 summary 以兼容升级。
  const notes = parsed.notes?.trim() || parsed.summary?.trim() || "";
  return {
    checkedAt: new Date(row.started_at).toISOString(),
    observation: parsed.observation ?? "uncertain",
    notes,
  };
}

export function retryDelay(failures: number): number {
  return Math.min(60 * 60_000, 60_000 * 2 ** Math.min(failures, 6));
}

export class Storage {
  #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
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
        cycle INTEGER NOT NULL DEFAULT 1 CHECK (cycle > 0),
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
    // 重启后按最后完成时间重算，不重放错过的周期，保留用户设置的短下限。
    for (const row of this.#all<TaskRow & { last_check_at: number }>(`
      SELECT tasks.*, COALESCE(
        (SELECT MAX(runs.finished_at) FROM runs JOIN observations ON observations.run = runs.id
          WHERE runs.task = tasks.name),
        (SELECT MAX(finished_at) FROM runs WHERE runs.task = tasks.name AND runs.state = 'finished')
      ) AS last_check_at FROM tasks
      WHERE state = 'tracking' AND needs_analysis = 0 AND next_check_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM runs WHERE runs.task = tasks.name AND runs.state = 'finished')`)) {
      const { memo, name } = readTask(row);
      const interval = minimumInterval(memo, this.#comments(name));
      this.#run(
        "UPDATE tasks SET next_check_at = MAX(next_check_at, ?) WHERE name = ?",
        nextCheckAt({ interval, reason: "恢复检查计划" }, row.last_check_at, interval),
        name,
      );
    }
  }

  close(): void {
    this.#db.close();
  }

  #run(sql: string, ...params: SQLInputValue[]): void {
    this.#db.prepare(sql).run(...params);
  }

  #get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.#db.prepare(sql).get(...params) as T | undefined;
  }

  #all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.#db.prepare(sql).all(...params) as T[];
  }

  #tx<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  bindScope(scope: TrackingScope): void {
    const current = this.#get<TrackingScope>(
      "SELECT space, author, robot FROM scope WHERE singleton = 1",
    );
    if (
      current &&
      (current.space !== scope.space ||
        current.author !== scope.author ||
        current.robot !== scope.robot)
    )
      throw new Error("数据库已绑定其他 Memos 范围，必须先询问用户，不能自动改选");
    this.#run(
      "INSERT OR IGNORE INTO scope VALUES (1, ?, ?, ?)",
      scope.space,
      scope.author,
      scope.robot,
    );
  }

  #scope(): TrackingScope {
    const scope = this.#get<TrackingScope>(
      "SELECT space, author, robot FROM scope WHERE singleton = 1",
    );
    if (!scope) throw new Error("尚未绑定 Memos 范围");
    return scope;
  }

  getTask(name: string): Task | undefined {
    const row = this.#get<TaskRow>("SELECT * FROM tasks WHERE name = ?", name);
    return row && readTask(row);
  }

  listTasks(): Task[] {
    return this.#all<TaskRow>("SELECT * FROM tasks ORDER BY name").map(readTask);
  }

  observe(memo: Memo, now: number): boolean {
    if (!isTrackingMemo(memo, this.#scope())) throw new Error("拒绝保存不属于绑定范围的任务");
    const current = this.getTask(memo.name);
    const comments = this.#comments(memo.name);
    const sources = taskSources(memo, comments);
    const bodyHash = createHash("sha256").update(memo.content).digest("hex");
    const minimumChanged =
      !!current && minimumInterval(current.memo, comments) !== minimumInterval(memo, comments);
    // 正文、来源、检查下限或重新激活推进修订；控制字段变化只更新记录。
    const changed = Boolean(
      current?.bodyHash !== bodyHash ||
      minimumChanged ||
      (current && JSON.stringify(current.urls) !== JSON.stringify(sources.urls)) ||
      current?.state === "inactive",
    );
    const keepSchedule =
      !!current &&
      current.state !== "inactive" &&
      !(current.state === "tracking" && minimumChanged) &&
      (!changed || !!this.#get("SELECT 1 FROM task_inputs WHERE task = ?", memo.name));
    const hasSources = sources.urls.length > 0;
    const state: TaskState = !hasSources
      ? "awaiting"
      : current?.state === "completed"
        ? "completed"
        : !changed && current
          ? current.state
          : "tracking";
    this.#run(
      `INSERT INTO tasks (name, memo, body_hash, revision, cycle, state, verified, needs_analysis, urls, hostnames, next_check_at, schedule_reason)
      VALUES (?, ?, ?, ?, 1, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        memo = excluded.memo, body_hash = excluded.body_hash, revision = excluded.revision,
        state = excluded.state, verified = 1, needs_analysis = excluded.needs_analysis,
        urls = excluded.urls, hostnames = excluded.hostnames,
        next_check_at = excluded.next_check_at, schedule_reason = excluded.schedule_reason`,
      memo.name,
      JSON.stringify(memo),
      bodyHash,
      (current?.revision ?? 0) + Number(changed),
      state,
      Number(changed || current?.needsAnalysis),
      JSON.stringify(sources.urls),
      JSON.stringify(sources.hostnames),
      keepSchedule ? current.nextCheckAt : hasSources && state !== "completed" ? now : null,
      keepSchedule
        ? current.scheduleReason
        : hasSources
          ? "任务新增或修订，等我理解目标"
          : "缺少有效 HTTPS 来源，等你补充",
    );
    if (changed) this.#cancelDeliveries(memo.name);
    return changed;
  }

  #cancelDeliveries(name: string): void {
    this.#run("UPDATE outbox SET state = 'cancelled' WHERE task = ? AND state = 'pending'", name);
  }

  deactivate(name: string): boolean {
    const task = this.getTask(name);
    if (!task || task.state === "inactive") return false;
    this.#run(
      `UPDATE tasks SET state = 'inactive', verified = 0, revision = revision + 1,
      next_check_at = NULL, schedule_reason = '任务已撤销或不可读' WHERE name = ?`,
      name,
    );
    this.#cancelDeliveries(name);
    this.#run("DELETE FROM task_inputs WHERE task = ?", name);
    return true;
  }

  // 只提交完整成功的列表；同一事务内更新现有任务并停用缺失任务。
  applySnapshot(memos: Memo[], now: number): string[] {
    return this.#tx(() => {
      const names = new Set<string>();
      const changed: string[] = [];
      for (const memo of memos) {
        if (names.has(memo.name)) throw new Error("Memos 同步集合包含重复任务");
        names.add(memo.name);
        if (this.observe(memo, now)) changed.push(memo.name);
      }
      for (const task of this.listTasks())
        if (!names.has(task.name) && this.deactivate(task.name)) changed.push(task.name);
      return changed;
    });
  }

  suspend(name?: string): void {
    if (name === undefined) this.#db.exec("UPDATE tasks SET verified = 0");
    else this.#run("UPDATE tasks SET verified = 0 WHERE name = ?", name);
  }

  getRun(id: string): Run | undefined {
    return this.#get<Run>(
      `SELECT id, task, revision, state, started_at AS startedAt,
      finished_at AS finishedAt, retry_at AS retryAt, error_code AS errorCode
      FROM runs WHERE id = ?`,
      id,
    );
  }

  claimDue(now: number): Run | undefined {
    return this.#tx(() => {
      const row = this.#get<{ name: string; revision: number }>(
        `SELECT tasks.name, tasks.revision FROM tasks
        WHERE verified = 1 AND state != 'inactive'
        AND (next_check_at <= ? OR (needs_analysis = 1 AND
          (next_check_at IS NULL OR EXISTS (SELECT 1 FROM task_inputs WHERE task = tasks.name))))
        AND NOT EXISTS (SELECT 1 FROM runs WHERE state = 'running')
        AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.task = tasks.name
          AND runs.revision = tasks.revision AND runs.state = 'failed' AND retry_at > ?)
        ORDER BY next_check_at, name LIMIT 1`,
        now,
        now,
      );
      if (!row) return;
      const id = randomUUID();
      this.#run(
        `INSERT INTO runs (id, task, revision, state, started_at)
        VALUES (?, ?, ?, 'running', ?)`,
        id,
        row.name,
        row.revision,
        now,
      );
      return this.getRun(id);
    });
  }

  #running(id: string): Run {
    const run = this.getRun(id);
    if (!run || run.state !== "running") throw new Error("运行不存在或已结束");
    return run;
  }

  #currentRun(id: string): { run: Run; task: Task } {
    const run = this.#running(id);
    const task = this.getTask(run.task);
    if (!task || !task.verified || task.state === "inactive" || task.revision !== run.revision)
      throw new Error("任务授权未确认、已撤销或修订已失效");
    return { run, task };
  }

  #finish(id: string, state: RunState, now: number): void {
    this.#run("UPDATE runs SET state = ?, finished_at = ? WHERE id = ?", state, now, id);
  }

  scheduleRun(id: string, plan: CheckPlan, now: number): void {
    const { task } = this.#currentRun(id);
    if (task.state !== "tracking") throw new Error("只有追踪中的任务可以安排定期检查");
    const due = nextCheckAt(plan, now, minimumInterval(task.memo, this.#comments(task.name)));
    this.#tx(() => {
      this.#run(
        "UPDATE tasks SET next_check_at = ?, schedule_reason = ?, needs_analysis = 0 WHERE name = ?",
        due,
        plan.reason.trim(),
        task.name,
      );
      this.#finish(id, "finished", now);
    });
  }

  failRun(id: string, errorCode: RunError, now: number, retryAt: number): void {
    this.#running(id);
    this.#run(
      "UPDATE runs SET state = 'failed', error_code = ?, finished_at = ?, retry_at = ? WHERE id = ?",
      errorCode,
      now,
      retryAt,
      id,
    );
  }

  cancelRun(id: string, now: number): void {
    this.#running(id);
    this.#finish(id, "cancelled", now);
  }

  recordComments(task: Task, comments: Memo[], now: number): boolean {
    this.assertCurrent(task.name, task.revision);
    const { author, robot } = this.#scope();
    const previousMinimum = minimumInterval(task.memo, this.#comments(task.name));
    if (comments.some((comment) => comment.parent !== task.name))
      throw new Error("拒绝保存其他任务评论");
    return this.#tx(() => {
      let changed = false;
      for (const row of this.#all<{ name: string; memo: string }>(
        "SELECT name, memo FROM comments WHERE task = ?",
        task.name,
      ))
        if (
          (JSON.parse(row.memo) as Memo).creator === author &&
          !comments.some((comment) => comment.name === row.name)
        ) {
          this.#run("DELETE FROM comments WHERE name = ?", row.name);
          changed = true;
        }
      for (const comment of comments) {
        if (comment.creator !== author && comment.creator !== robot) continue;
        const hash = createHash("sha256").update(comment.content).digest("hex");
        if (
          this.#get<{ hash: string }>("SELECT hash FROM comments WHERE name = ?", comment.name)
            ?.hash === hash
        ) {
          this.#run(
            "UPDATE comments SET memo = ? WHERE name = ?",
            JSON.stringify(comment),
            comment.name,
          );
          continue;
        }
        this.#run(
          `INSERT INTO comments VALUES (?, ?, ?, ?, ?, NULL)
          ON CONFLICT(name) DO UPDATE SET memo = excluded.memo, hash = excluded.hash,
          body_hash = excluded.body_hash, processed_revision = NULL`,
          comment.name,
          task.name,
          JSON.stringify(comment),
          hash,
          task.bodyHash,
        );
        if (comment.creator === author) changed = true;
      }
      const currentComments = this.#comments(task.name);
      const minimumChanged = previousMinimum !== minimumInterval(task.memo, currentComments);
      if (!changed && !minimumChanged) return false;
      const sources = taskSources(task.memo, currentComments);
      this.#run(
        `UPDATE tasks SET revision = revision + 1, needs_analysis = 1,
        urls = ?, hostnames = ?, next_check_at = CASE
          WHEN state = 'tracking' AND ? THEN ?
          WHEN EXISTS (SELECT 1 FROM task_inputs WHERE task = ?) THEN next_check_at
          ELSE ? END WHERE name = ?`,
        JSON.stringify(sources.urls),
        JSON.stringify(sources.hostnames),
        Number(minimumChanged),
        now,
        task.name,
        now,
        task.name,
      );
      this.#cancelDeliveries(task.name);
      return true;
    });
  }

  #comments(name: string): Memo[] {
    return this.#all<{ memo: string }>("SELECT memo FROM comments WHERE task = ?", name).map(
      (row) => JSON.parse(row.memo) as Memo,
    );
  }

  ownComments(name: string): Memo[] {
    return this.#comments(name).filter((memo) => memo.creator === this.#scope().robot);
  }

  forgetOwnComment(task: string, name: string): void {
    this.#run(
      `DELETE FROM comments WHERE task = ? AND name = ?
      AND json_extract(memo, '$.creator') = ?`,
      task,
      name,
      this.#scope().robot,
    );
  }

  rememberOwnComment(task: string, memo: Memo): void {
    const current = this.getTask(task);
    if (!current || memo.parent !== task || memo.creator !== this.#scope().robot)
      throw new Error("拒绝保存范围外机器人评论");
    this.#run(
      `INSERT INTO comments VALUES (?, ?, ?, ?, ?, NULL)
      ON CONFLICT(name) DO UPDATE SET memo = excluded.memo`,
      memo.name,
      task,
      JSON.stringify(memo),
      createHash("sha256").update(memo.content).digest("hex"),
      current.bodyHash,
    );
  }

  context(task: Task): InvestigationContext {
    const previousInput = this.#get<{ input: string }>(
      "SELECT input FROM task_inputs WHERE task = ?",
      task.name,
    );
    const comments = this.#all<{
      memo: string;
      body_hash: string;
      processed_revision: number | null;
    }>(
      "SELECT memo, body_hash, processed_revision FROM comments WHERE task = ? ORDER BY name",
      task.name,
    ).map((row) => ({
      memo: JSON.parse(row.memo) as Memo,
      processedRevision: row.processed_revision,
      bodyHash: row.body_hash,
    }));
    return {
      memo: task.memo,
      revision: task.revision,
      taskState: task.state,
      bodyHash: task.bodyHash,
      needsAnalysis: task.needsAnalysis,
      scheduledAt: task.nextCheckAt,
      ...(previousInput && {
        previousInput: JSON.parse(previousInput.input) as TaskInput,
      }),
      history: this.#all<{ result: string; started_at: number }>(
        `SELECT observations.result, runs.started_at FROM observations JOIN runs ON runs.id = observations.run
        WHERE runs.task = ? ORDER BY runs.started_at DESC, runs.id DESC LIMIT 5`,
        task.name,
      )
        .reverse()
        .map(historyEntry),
      knownSources: [
        ...new Set(
          this.#all<{ data: string }>(
            "SELECT data FROM snapshots JOIN runs ON runs.id = snapshots.run WHERE runs.task = ?",
            task.name,
          ).map((row) => (JSON.parse(row.data) as PageSnapshot).url),
        ),
      ],
      comments: comments.map((row) => row.memo),
      processedComments: Object.fromEntries(
        comments.map((row) => [row.memo.name, row.processedRevision]),
      ),
      commentBodyHashes: Object.fromEntries(comments.map((row) => [row.memo.name, row.bodyHash])),
    };
  }

  #saveInput(task: Task): void {
    this.#run(
      `INSERT INTO task_inputs VALUES (?, ?, ?, ?)
      ON CONFLICT(task) DO UPDATE SET input = excluded.input,
        revision = excluded.revision, state = excluded.state`,
      task.name,
      JSON.stringify(taskInput({ memo: task.memo, comments: this.#comments(task.name) })),
      task.revision,
      task.state,
    );
  }

  skipRun(id: string, now: number, reply?: string): void {
    const { task } = this.#currentRun(id);
    const previous = this.#get<{ revision: number; state: TaskState }>(
      "SELECT revision, state FROM task_inputs WHERE task = ?",
      task.name,
    );
    if (!task.needsAnalysis || !previous) throw new Error("只有已处理任务的用户修订可以跳过抓取");
    if (reply !== undefined && !reply.trim()) throw new Error("回复内容不能为空");
    this.#tx(() => {
      this.#run(
        "UPDATE tasks SET needs_analysis = 0, state = ? WHERE name = ?",
        previous.state,
        task.name,
      );
      this.#run(
        `UPDATE outbox SET state = 'pending', revision = ?
        WHERE task = ? AND revision = ? AND state = 'cancelled'`,
        task.revision,
        task.name,
        previous.revision,
      );
      if (reply !== undefined) {
        this.#enqueue(task, "comment", `${task.name}:reply:${task.revision}`, reply.trim(), now);
      }
      this.#run(
        "UPDATE comments SET processed_revision = ? WHERE task = ?",
        task.revision,
        task.name,
      );
      this.#saveInput(this.getTask(task.name)!);
      this.#finish(id, "finished", now);
    });
  }

  #enqueue(
    task: Task,
    channel: Delivery["channel"],
    key: string,
    content: string,
    now: number,
  ): void {
    this.#run(
      `INSERT INTO outbox (id, dedup_key, task, revision, channel, content, state, retry_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      ON CONFLICT(dedup_key) DO UPDATE SET id = excluded.id, revision = excluded.revision, content = excluded.content,
        state = 'pending', retry_at = excluded.retry_at WHERE outbox.state = 'cancelled'`,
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
    const insert = this.#db.prepare("INSERT OR IGNORE INTO snapshots VALUES (?, ?, ?)");
    for (const snapshot of snapshots) insert.run(snapshot.id, id, JSON.stringify(snapshot));
  }

  completeRun(
    id: string,
    result: TrackingResult,
    snapshots: PageSnapshot[],
    now: number,
    options: { reviewed?: boolean; reopened?: boolean } = {},
  ): void {
    const { task } = this.#currentRun(id);
    const context = this.context(task);
    validateResult(result, snapshots);
    const due = result.nextCheck
      ? nextCheckAt(result.nextCheck, now, minimumInterval(task.memo, context.comments))
      : null;
    const isInitial = !context.previousInput;
    const cycle = task.state === "completed" && options.reopened ? task.cycle + 1 : task.cycle;
    this.#tx(() => {
      this.saveSnapshots(id, snapshots);
      this.#run("INSERT INTO observations VALUES (?, ?)", id, JSON.stringify(result));
      const state: TaskState =
        result.observation === "needs_input"
          ? "awaiting"
          : result.observation === "satisfied"
            ? "completed"
            : "tracking";
      this.#run(
        "UPDATE tasks SET state = ?, cycle = ?, needs_analysis = 0, next_check_at = ?, schedule_reason = ? WHERE name = ?",
        state,
        cycle,
        state === "tracking" ? due : null,
        result.nextCheck?.reason ?? result.question ?? "目标已完成",
        task.name,
      );
      this.#saveInput(this.getTask(task.name)!);
      const references = formatEvidence(result.evidence, snapshots);
      const description = `${result.summary}${references ? `\n\n${references}` : ""}`;
      const ownNames = new Set(this.ownComments(task.name).map((memo) => memo.name));
      const userComments = this.#all<{ name: string; hash: string }>(
        "SELECT name, hash FROM comments WHERE task = ? AND processed_revision IS NULL ORDER BY name",
        task.name,
      ).filter((row) => !ownNames.has(row.name));
      if (result.observation === "satisfied") {
        const eventId = `${task.name}:${cycle}:satisfied`;
        this.#enqueue(
          task,
          "comment",
          `${eventId}:comment`,
          `${result.notification!.title}\n\n${description}`,
          now,
        );
        this.#enqueue(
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
        this.#enqueue(
          task,
          "comment",
          `${task.name}:question:${task.bodyHash}:${result.question}`,
          `需要补充：${result.question}`,
          now,
        );
      } else if (
        isInitial ||
        options.reviewed ||
        options.reopened ||
        result.changed ||
        userComments.length
      ) {
        const plan = due ? `\n\n下次检查：${shortLocalTime.format(due)}` : "";
        this.#enqueue(
          task,
          "comment",
          `${task.name}:progress:${userComments.length ? JSON.stringify(userComments) : `${cycle}:${id}`}`,
          `${result.summary}${plan}`,
          now,
        );
      }
      const failed = this.#get<{ state: string }>(
        `SELECT state FROM runs WHERE task = ? AND id != ? ORDER BY started_at DESC, rowid DESC LIMIT 1`,
        task.name,
        id,
      );
      if (failed?.state === "failed" && this.failureCount(task.name) >= 3)
        this.#enqueue(
          task,
          "comment",
          `${task.name}:recovered:${id}`,
          "检查已恢复，当前结论和计划已保存。",
          now,
        );
      this.#run(
        "UPDATE comments SET processed_revision = ? WHERE task = ?",
        task.revision,
        task.name,
      );
      this.#finish(id, "finished", now);
    });
  }

  failureCount(name: string): number {
    const rows = this.#all<{ state: RunState }>(
      `SELECT state FROM runs WHERE task = ? AND revision = (SELECT revision FROM tasks WHERE name = ?) ORDER BY started_at DESC, rowid DESC`,
      name,
      name,
    );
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
      this.#enqueue(
        task,
        "comment",
        `${task.name}:failure:${task.revision}`,
        "连续检查失败，暂时无法确认目标状态；会按退避计划重试，不代表目标尚未发生。",
        now,
      );
  }

  dueDeliveries(now: number): Delivery[] {
    this.#run(
      `UPDATE outbox SET state = 'cancelled' WHERE state = 'pending'
      AND EXISTS (SELECT 1 FROM tasks WHERE tasks.name = outbox.task
        AND (tasks.revision != outbox.revision OR tasks.state = 'inactive'))`,
    );
    return this.#all<Delivery>(
      `SELECT id, task, revision, channel, content, attempts,
      retry_at AS retryAt, remote_name AS remoteName FROM outbox
      WHERE state = 'pending' AND retry_at <= ? ORDER BY retry_at, rowid`,
      now,
    );
  }

  finishDelivery(id: string, remoteName: string): void {
    this.#run(
      "UPDATE outbox SET state = 'sent', remote_name = ? WHERE id = ? AND state = 'pending'",
      remoteName,
      id,
    );
  }

  retryDelivery(id: string, now: number): void {
    const row = this.#get<{ attempts: number }>("SELECT attempts FROM outbox WHERE id = ?", id)!;
    this.#run(
      "UPDATE outbox SET attempts = attempts + 1, retry_at = ? WHERE id = ? AND state = 'pending'",
      now + retryDelay(row.attempts),
      id,
    );
  }

  assertCurrent(name: string, revision: number): Task {
    const task = this.getTask(name);
    if (!task || !task.verified || task.state === "inactive" || task.revision !== revision)
      throw new Error("任务授权未确认、已撤销或修订已失效");
    return task;
  }
}
