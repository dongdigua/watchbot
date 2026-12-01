import { DatabaseSync } from "node:sqlite";
import { taskInput } from "./tracking/prompts.ts";
import type { Memo } from "./memos/client.ts";

/**
 * 一次性 SQLite 迁移脚本：将旧版数据库（含 goals / events 表、缺少 tasks.cycle 与 task_inputs）
 * 迁移到无 goal 表、按 tasks.cycle 去重的新结构，并把旧 observations 补齐 changed/notes 字段。
 * 幂等，可重复执行；建议在停止服务后先备份 data/tracker.sqlite 再运行。
 */
export function migrateDatabase(path: string): {
  addedCycle: boolean;
  migratedObservations: number;
  rewroteOutbox: number;
  backfilledInputs: number;
  droppedTables: string[];
} {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;");
    db.exec("BEGIN IMMEDIATE");
    try {
      const tables = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
            name: string;
          }[]
        ).map((row) => row.name),
      );
      if (!tables.has("tasks")) throw new Error("数据库缺少 tasks 表，请确认路径正确");

      const columns = new Set(
        (db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]).map((row) => row.name),
      );
      let addedCycle = false;
      if (!columns.has("cycle")) {
        db.exec("ALTER TABLE tasks ADD COLUMN cycle INTEGER NOT NULL DEFAULT 1");
        addedCycle = true;
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS task_inputs (
          task TEXT PRIMARY KEY REFERENCES tasks(name),
          input TEXT NOT NULL,
          revision INTEGER NOT NULL,
          state TEXT NOT NULL
        );
      `);

      // 将旧 outbox 中形如 `${task}:${goalId}:satisfied:(comment|gotify)` 的去重键改写为 cycle=1，避免升级后重发。
      let rewroteOutbox = 0;
      if (tables.has("goals")) {
        const goals = db.prepare("SELECT task, id FROM goals").all() as {
          task: string;
          id: string;
        }[];
        const updateOutbox = db.prepare(
          "UPDATE OR IGNORE outbox SET dedup_key = ? WHERE dedup_key = ?",
        );
        for (const goal of goals) {
          for (const channel of ["comment", "gotify"]) {
            const oldKey = `${goal.task}:${goal.id}:satisfied:${channel}`;
            const newKey = `${goal.task}:1:satisfied:${channel}`;
            if (oldKey === newKey) continue;
            rewroteOutbox += Number(updateOutbox.run(newKey, oldKey).changes);
          }
        }
      }

      // 清理旧 observations 中的 goal/goalChange，补齐 changed/notes。
      let migratedObservations = 0;
      const updateObs = db.prepare("UPDATE observations SET result = ? WHERE run = ?");
      for (const row of db.prepare("SELECT run, result FROM observations").all() as {
        run: string;
        result: string;
      }[]) {
        const parsed = JSON.parse(row.result) as Record<string, unknown>;
        const needsUpdate =
          "goal" in parsed ||
          "goalChange" in parsed ||
          typeof parsed.changed !== "boolean" ||
          typeof parsed.notes !== "string";
        if (!needsUpdate) continue;
        const summary = typeof parsed.summary === "string" ? parsed.summary : "";
        const next: Record<string, unknown> = {
          observation: parsed.observation,
          changed: typeof parsed.changed === "boolean" ? parsed.changed : true,
          summary,
          notes: typeof parsed.notes === "string" ? parsed.notes : summary,
          notification: parsed.notification ?? null,
          question: parsed.question ?? null,
          nextCheck: parsed.nextCheck ?? null,
          evidence: Array.isArray(parsed.evidence) ? parsed.evidence : [],
        };
        updateObs.run(JSON.stringify(next), row.run);
        migratedObservations++;
      }

      // 为已有观察记录但尚无 task_inputs 的任务回填比较基线，避免下次改动无法走 review_change。
      let backfilledInputs = 0;
      const insertInput = db.prepare(
        "INSERT OR IGNORE INTO task_inputs (task, input, revision, state) VALUES (?, ?, ?, ?)",
      );
      const taskComments = db.prepare("SELECT memo FROM comments WHERE task = ?");
      for (const task of db
        .prepare(
          `SELECT name, memo, revision, state FROM tasks
           WHERE state != 'inactive'
           AND NOT EXISTS (SELECT 1 FROM task_inputs WHERE task_inputs.task = tasks.name)
           AND EXISTS (SELECT 1 FROM runs JOIN observations ON observations.run = runs.id WHERE runs.task = tasks.name)`,
        )
        .all() as { name: string; memo: string; revision: number; state: string }[]) {
        const memo = JSON.parse(task.memo) as Memo;
        const comments = (taskComments.all(task.name) as { memo: string }[]).map(
          (row) => JSON.parse(row.memo) as Memo,
        );
        backfilledInputs += Number(
          insertInput.run(
            task.name,
            JSON.stringify(taskInput({ memo, comments })),
            task.revision,
            task.state,
          ).changes,
        );
      }

      const droppedTables: string[] = [];
      for (const legacy of ["events", "goals"]) {
        if (tables.has(legacy)) {
          db.exec(`DROP TABLE ${legacy}`);
          droppedTables.push(legacy);
        }
      }

      db.exec("COMMIT");
      return {
        addedCycle,
        migratedObservations,
        rewroteOutbox,
        backfilledInputs,
        droppedTables,
      };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const path = process.argv[2] ?? "data/tracker.sqlite";
  console.log(JSON.stringify({ path, ...migrateDatabase(path) }, null, 2));
}
