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
import {
  authorComments,
  taskSources,
  assertAllowedUrl,
} from "./browser/policy.ts";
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
  attempts: number;
  retryAt: number;
  remoteName: string | null;
}

export type TaskState = "tracking" | "awaiting" | "completed" | "inactive";

/** 上次已处理的正文与作者评论，用于判断用户这次改了什么。 */
export interface LastInput {
  input: TaskInput;
  revision: number;
  state: TaskState;
}

export interface Task {
  name: string;
  memo: Memo;
  bodyHash: string;
  revision: number;
  cycle: number;
  state: TaskState;
  needsAnalysis: boolean;
  urls: string[];
  hostnames: string[];
  /** 只保存原作者评论；机器人评论每次从 Memos 重读，不参与任务状态。 */
  comments: Memo[];
  commentBodyHashes: Record<string, string>;
  lastInput: LastInput | null;
  history: HistoryEntry[];
  knownSources: string[];
  failures: number;
  retryAt: number | null;
  nextCheckAt: number | null;
  scheduleReason: string;
}

type StoredComment = { memo: Memo; bodyHash: string };

type TaskRow = {
  name: string;
  memo: string;
  body_hash: string;
  revision: number;
  cycle: number;
  state: TaskState;
  needs_analysis: number;
  urls: string;
  hostnames: string;
  comments: string;
  last_input: string | null;
  history: string;
  known_sources: string;
  failures: number;
  retry_at: number | null;
  next_check_at: number | null;
  schedule_reason: string;
};

const readTask = (row: TaskRow): Task => {
  const comments = JSON.parse(row.comments) as StoredComment[];
  return {
    name: row.name,
    memo: JSON.parse(row.memo) as Memo,
    bodyHash: row.body_hash,
    revision: row.revision,
    cycle: row.cycle,
    state: row.state,
    needsAnalysis: Boolean(row.needs_analysis),
    urls: JSON.parse(row.urls) as string[],
    hostnames: JSON.parse(row.hostnames) as string[],
    comments: comments.map((comment) => comment.memo),
    commentBodyHashes: Object.fromEntries(
      comments.map((comment) => [comment.memo.name, comment.bodyHash]),
    ),
    lastInput: row.last_input
      ? (JSON.parse(row.last_input) as LastInput)
      : null,
    history: JSON.parse(row.history) as HistoryEntry[],
    knownSources: JSON.parse(row.known_sources) as string[],
    failures: row.failures,
    retryAt: row.retry_at,
    nextCheckAt: row.next_check_at,
    scheduleReason: row.schedule_reason,
  };
};

const shortLocalTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatEvidence(
  evidence: TrackingResult["evidence"],
  snapshots: PageSnapshot[],
): string {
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
        robot TEXT NOT NULL,
        spaces TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        name TEXT PRIMARY KEY,
        memo TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        cycle INTEGER NOT NULL DEFAULT 1 CHECK (cycle > 0),
        state TEXT NOT NULL CHECK (state IN ('tracking', 'awaiting', 'completed', 'inactive')),
        needs_analysis INTEGER NOT NULL CHECK (needs_analysis IN (0, 1)),
        urls TEXT NOT NULL,
        hostnames TEXT NOT NULL,
        comments TEXT NOT NULL,
        last_input TEXT,
        history TEXT NOT NULL,
        known_sources TEXT NOT NULL,
        failures INTEGER NOT NULL,
        retry_at INTEGER,
        next_check_at INTEGER,
        schedule_reason TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL REFERENCES tasks(name),
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, dedup_key TEXT NOT NULL UNIQUE, task TEXT NOT NULL REFERENCES tasks(name),
        revision INTEGER NOT NULL, channel TEXT NOT NULL CHECK(channel IN ('comment', 'gotify')),
        content TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending', 'sent', 'cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL, remote_name TEXT
      );
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(state, retry_at);
    `);
    // 旧版单 Space 范围（space + author 列）原地升级为一行多 Space，无需手工迁移。
    const scopeColumns = new Set(
      (
        this.#db.prepare("PRAGMA table_info(scope)").all() as { name: string }[]
      ).map((column) => column.name),
    );
    if (scopeColumns.has("author")) {
      const legacy = this.#get<{ space: string; robot: string }>(
        "SELECT space, robot FROM scope WHERE singleton = 1",
      );
      this.#db.exec(`
        DROP TABLE scope;
        CREATE TABLE scope (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          robot TEXT NOT NULL,
          spaces TEXT NOT NULL
        );
      `);
      if (legacy)
        this.#run(
          "INSERT INTO scope VALUES (1, ?, ?)",
          legacy.robot,
          JSON.stringify([legacy.space]),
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
    const current = this.#get<{ robot: string }>(
      "SELECT robot FROM scope WHERE singleton = 1",
    );
    if (current && current.robot !== scope.robot)
      throw new Error(
        "数据库已绑定其他 Memos 机器人，必须先询问用户，不能自动改选",
      );
    this.#run(
      `INSERT INTO scope VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET robot = excluded.robot, spaces = excluded.spaces`,
      scope.robot,
      JSON.stringify(scope.spaces),
    );
  }

  #scope(): TrackingScope {
    const scope = this.#get<{ robot: string; spaces: string }>(
      "SELECT robot, spaces FROM scope WHERE singleton = 1",
    );
    if (!scope) throw new Error("尚未绑定 Memos 范围");
    return { robot: scope.robot, spaces: JSON.parse(scope.spaces) as string[] };
  }

  getTask(name: string): Task | undefined {
    const row = this.#get<TaskRow>("SELECT * FROM tasks WHERE name = ?", name);
    return row && readTask(row);
  }

  listTasks(): Task[] {
    return this.#all<TaskRow>("SELECT * FROM tasks ORDER BY name").map(
      readTask,
    );
  }

  observe(memo: Memo, now: number): boolean {
    if (!isTrackingMemo(memo, this.#scope()))
      throw new Error("拒绝保存不属于绑定范围的任务");
    const current = this.getTask(memo.name);
    const comments = current?.comments ?? [];
    const sources = taskSources(memo, comments);
    const bodyHash = createHash("sha256").update(memo.content).digest("hex");
    const minimumChanged =
      !!current &&
      minimumInterval(current.memo, comments) !==
        minimumInterval(memo, comments);
    // 正文、来源、检查下限或重新激活推进修订；控制字段变化只更新记录。
    const changed = Boolean(
      current?.bodyHash !== bodyHash ||
      minimumChanged ||
      (current &&
        JSON.stringify(current.urls) !== JSON.stringify(sources.urls)) ||
      current?.state === "inactive",
    );
    const keepSchedule =
      !!current &&
      current.state !== "inactive" &&
      !(current.state === "tracking" && minimumChanged) &&
      (!changed || !!current.lastInput);
    const hasSources = sources.urls.length > 0;
    const state: TaskState = !hasSources
      ? "awaiting"
      : current?.state === "completed"
        ? "completed"
        : !changed && current
          ? current.state
          : "tracking";
    this.#run(
      `INSERT INTO tasks (name, memo, body_hash, revision, cycle, state, needs_analysis,
        urls, hostnames, comments, last_input, history, known_sources, failures, retry_at,
        next_check_at, schedule_reason)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, '[]', '[]', 0, NULL, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        memo = excluded.memo, body_hash = excluded.body_hash, revision = excluded.revision,
        state = excluded.state, needs_analysis = excluded.needs_analysis,
        urls = excluded.urls, hostnames = excluded.hostnames,
        failures = CASE WHEN excluded.revision > tasks.revision THEN 0 ELSE tasks.failures END,
        retry_at = CASE WHEN excluded.revision > tasks.revision THEN NULL ELSE tasks.retry_at END,
        next_check_at = excluded.next_check_at, schedule_reason = excluded.schedule_reason`,
      memo.name,
      JSON.stringify(memo),
      bodyHash,
      (current?.revision ?? 0) + Number(changed),
      state,
      Number(changed || current?.needsAnalysis),
      JSON.stringify(sources.urls),
      JSON.stringify(sources.hostnames),
      JSON.stringify(
        comments.map((comment) => ({
          memo: comment,
          bodyHash: current!.commentBodyHashes[comment.name] ?? bodyHash,
        })),
      ),
      keepSchedule
        ? current.nextCheckAt
        : hasSources && state !== "completed"
          ? now
          : null,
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
    this.#run(
      "UPDATE outbox SET state = 'cancelled' WHERE task = ? AND state = 'pending'",
      name,
    );
  }

  deactivate(name: string): boolean {
    const task = this.getTask(name);
    if (!task || task.state === "inactive") return false;
    this.#run(
      `UPDATE tasks SET state = 'inactive', revision = revision + 1, next_check_at = NULL,
      last_input = NULL, schedule_reason = '任务已撤销或不可读' WHERE name = ?`,
      name,
    );
    this.#cancelDeliveries(name);
    return true;
  }

  // 只提交完整成功的列表；同一事务内更新这些 Space 的任务并停用其中缺失的任务。
  // 未列入 spaces 的 Space 不读取也不停用，一个 Space 的故障不会拖下其他 Space。
  applySnapshot(spaces: string[], memos: Memo[], now: number): string[] {
    const covered = new Set(spaces);
    return this.#tx(() => {
      const names = new Set<string>();
      const changed: string[] = [];
      for (const memo of memos) {
        if (!covered.has(memo.space))
          throw new Error("Memos 同步集合包含本次范围外的任务");
        if (names.has(memo.name)) throw new Error("Memos 同步集合包含重复任务");
        names.add(memo.name);
        if (this.observe(memo, now)) changed.push(memo.name);
      }
      for (const task of this.listTasks())
        if (
          !names.has(task.name) &&
          covered.has(task.memo.space) &&
          this.deactivate(task.name)
        )
          changed.push(task.name);
      return changed;
    });
  }

  /** 领取下一个到期任务：退避中的任务不领取，已完成任务只在用户改动后被领取。 */
  claimDue(now: number): Task | undefined {
    const row = this.#get<TaskRow>(
      `SELECT * FROM tasks
      WHERE state != 'inactive' AND (retry_at IS NULL OR retry_at <= ?)
      AND (next_check_at <= ? OR (needs_analysis = 1 AND (next_check_at IS NULL OR last_input IS NOT NULL)))
      ORDER BY next_check_at, name LIMIT 1`,
      now,
      now,
    );
    return row && readTask(row);
  }

  /** 只持久化检查计划；调查结果由 settle/skip 统一落库。 */
  schedule(task: Task, plan: CheckPlan, now: number): void {
    this.assertCurrent(task.name, task.revision);
    const current = this.getTask(task.name)!;
    if (current.state !== "tracking")
      throw new Error("只有追踪中的任务可以安排定期检查");
    const due = nextCheckAt(
      plan,
      now,
      minimumInterval(current.memo, current.comments),
    );
    this.#run(
      "UPDATE tasks SET next_check_at = ?, schedule_reason = ?, needs_analysis = 0 WHERE name = ?",
      due,
      plan.reason.trim(),
      task.name,
    );
  }

  recordComments(task: Task, comments: Memo[], now: number): boolean {
    this.assertCurrent(task.name, task.revision);
    if (comments.some((comment) => comment.parent !== task.name))
      throw new Error("拒绝保存其他任务评论");
    const stored: StoredComment[] = authorComments(task.memo, comments).map(
      (comment) => {
        const known = task.comments.find((item) => item.name === comment.name);
        const unchanged = known && known.content === comment.content;
        return {
          memo: comment,
          bodyHash: unchanged
            ? (task.commentBodyHashes[comment.name] ?? task.bodyHash)
            : task.bodyHash,
        };
      },
    );
    const changed =
      stored.length !== task.comments.length ||
      stored.some(
        ({ memo }) =>
          !task.comments.some(
            (item) => item.name === memo.name && item.content === memo.content,
          ),
      );
    const minimumChanged =
      minimumInterval(task.memo, task.comments) !==
      minimumInterval(
        task.memo,
        stored.map((item) => item.memo),
      );
    if (!changed && !minimumChanged) return false;
    return this.#tx(() => {
      const sources = taskSources(
        task.memo,
        stored.map((item) => item.memo),
      );
      this.#run(
        `UPDATE tasks SET comments = ?, revision = revision + 1, needs_analysis = 1,
        urls = ?, hostnames = ?, failures = 0, retry_at = NULL, next_check_at = CASE
          WHEN state = 'tracking' AND ? THEN ?
          WHEN last_input IS NOT NULL THEN next_check_at
          ELSE ? END
        WHERE name = ?`,
        JSON.stringify(stored),
        JSON.stringify(sources.urls),
        JSON.stringify(sources.hostnames),
        Number(minimumChanged),
        now,
        now,
        task.name,
      );
      this.#cancelDeliveries(task.name);
      return true;
    });
  }

  context(task: Task): InvestigationContext {
    const allowed = new Set(task.hostnames);
    return {
      memo: task.memo,
      revision: task.revision,
      taskState: task.state,
      bodyHash: task.bodyHash,
      needsAnalysis: task.needsAnalysis,
      scheduledAt: task.nextCheckAt,
      ...(task.lastInput && { previousInput: task.lastInput.input }),
      history: task.history,
      knownSources: task.knownSources.filter((url) => {
        try {
          assertAllowedUrl(url, allowed);
          return true;
        } catch {
          return false;
        }
      }),
      comments: task.comments,
      commentBodyHashes: task.commentBodyHashes,
    };
  }

  /** 应用用户的改动而不抓取：恢复原状态与计划，可选发送一条回复。 */
  skip(task: Task, now: number, reply?: string): void {
    this.assertCurrent(task.name, task.revision);
    if (!task.needsAnalysis || !task.lastInput)
      throw new Error("只有已处理任务的用户修订可以跳过抓取");
    if (reply !== undefined && !reply.trim())
      throw new Error("回复内容不能为空");
    const { revision, state } = task.lastInput;
    this.#tx(() => {
      this.#run(
        `UPDATE tasks SET state = ?, needs_analysis = 0, failures = 0, retry_at = NULL,
        last_input = ? WHERE name = ?`,
        state,
        JSON.stringify({
          input: taskInput({ memo: task.memo, comments: task.comments }),
          revision: task.revision,
          state,
        }),
        task.name,
      );
      this.#run(
        `UPDATE outbox SET state = 'pending', revision = ?
        WHERE task = ? AND revision = ? AND state = 'cancelled'`,
        task.revision,
        task.name,
        revision,
      );
      if (reply !== undefined)
        this.#enqueue(
          task,
          "comment",
          `${task.name}:reply:${task.revision}`,
          reply.trim(),
          now,
        );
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

  saveSnapshots(task: Task, snapshots: PageSnapshot[]): void {
    const insert = this.#db.prepare(
      "INSERT OR IGNORE INTO snapshots VALUES (?, ?, ?)",
    );
    for (const snapshot of snapshots)
      insert.run(snapshot.id, task.name, JSON.stringify(snapshot));
  }

  settle(
    task: Task,
    result: TrackingResult,
    snapshots: PageSnapshot[],
    now: number,
    options: { reviewed?: boolean; reopened?: boolean } = {},
  ): void {
    this.assertCurrent(task.name, task.revision);
    validateResult(result, snapshots);
    const due = result.nextCheck
      ? nextCheckAt(
          result.nextCheck,
          now,
          minimumInterval(task.memo, task.comments),
        )
      : null;
    const state: TaskState =
      result.observation === "needs_input"
        ? "awaiting"
        : result.observation === "satisfied"
          ? "completed"
          : "tracking";
    const cycle =
      task.state === "completed" && options.reopened
        ? task.cycle + 1
        : task.cycle;
    const isInitial = !task.lastInput;
    const history = [
      ...task.history,
      {
        checkedAt: new Date(now).toISOString(),
        observation: result.observation,
        notes: result.notes.trim() || result.summary,
      },
    ].slice(-5);
    const knownSources = [
      ...new Set([...task.knownSources, ...snapshots.map((s) => s.url)]),
    ];
    const lastInput: LastInput = {
      input: taskInput({ memo: task.memo, comments: task.comments }),
      revision: task.revision,
      state,
    };
    const processed = new Set(
      (task.lastInput?.input.authorComments ?? []).map(
        (item) => `${item.uid}\u0000${item.content}`,
      ),
    );
    const userComments = task.comments.filter(
      (comment) => !processed.has(`${comment.name}\u0000${comment.content}`),
    );
    this.#tx(() => {
      this.saveSnapshots(task, snapshots);
      this.#run(
        `UPDATE tasks SET state = ?, cycle = ?, needs_analysis = 0, next_check_at = ?,
        schedule_reason = ?, history = ?, known_sources = ?, failures = 0, retry_at = NULL,
        last_input = ? WHERE name = ?`,
        state,
        cycle,
        state === "tracking" ? due : null,
        result.nextCheck?.reason ?? result.question ?? "目标已完成",
        JSON.stringify(history),
        JSON.stringify(knownSources),
        JSON.stringify(lastInput),
        task.name,
      );
      const references = formatEvidence(result.evidence, snapshots);
      const description = `${result.summary}${references ? `\n\n${references}` : ""}`;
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
          `${task.name}:progress:${
            userComments.length
              ? JSON.stringify(userComments.map((comment) => comment.name))
              : `${cycle}:${task.revision}`
          }`,
          `${result.summary}${plan}`,
          now,
        );
      }
      if (task.failures >= 3)
        this.#enqueue(
          task,
          "comment",
          `${task.name}:recovered:${task.revision}`,
          "检查已恢复，当前结论和计划已保存。",
          now,
        );
    });
  }

  /** 记录一次失败并安排退避重试，连续失败达到三次时留一条评论。 */
  markFailure(name: string, now: number): void {
    const task = this.getTask(name);
    if (!task || task.state === "inactive") return;
    const failures = task.failures + 1;
    this.#run(
      "UPDATE tasks SET failures = ?, retry_at = ? WHERE name = ?",
      failures,
      now + retryDelay(failures - 1),
      name,
    );
    if (failures >= 3)
      this.#enqueue(
        task,
        "comment",
        `${name}:failure:${task.revision}`,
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
    const row = this.#get<{ attempts: number }>(
      "SELECT attempts FROM outbox WHERE id = ?",
      id,
    )!;
    this.#run(
      "UPDATE outbox SET attempts = attempts + 1, retry_at = ? WHERE id = ? AND state = 'pending'",
      now + retryDelay(row.attempts),
      id,
    );
  }

  assertCurrent(name: string, revision: number): Task {
    const task = this.getTask(name);
    if (!task || task.state === "inactive" || task.revision !== revision)
      throw new Error("任务已撤销或修订已失效");
    return task;
  }
}
