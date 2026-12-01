import { DatabaseSync } from "node:sqlite";
import type { Memo } from "./memos/client.ts";
import type { LastInput, TaskState } from "./storage.ts";
import type { HistoryEntry } from "./tracking/prompts.ts";

/**
 * 一次性 SQLite 迁移脚本：把 8 表的旧库（runs / observations / comments / task_inputs /
 * goals / events）合并为 tasks 上的内联状态，并把 snapshots 从按 run 归属改为按任务归属。
 * 幂等，可重复执行；停止服务后先备份 data/tracker.sqlite 再运行 `pnpm migrate`。
 */
export function migrateDatabase(path: string): {
  rebuilt: boolean;
  migratedInputs: number;
  migratedComments: number;
  migratedHistory: number;
  migratedSnapshots: number;
  droppedTables: string[];
} {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 5000;");
    db.exec("BEGIN IMMEDIATE");
    try {
      const tables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as {
            name: string;
          }[]
        ).map((row) => row.name),
      );
      if (!tables.has("tasks"))
        throw new Error("数据库缺少 tasks 表，请确认路径正确");
      const columns = new Set(
        (
          db.prepare("PRAGMA table_info(tasks)").all() as { name: string }[]
        ).map((row) => row.name),
      );
      // 新结构与旧结构的区别：内联状态列，且不再有 verified。
      const rebuilt = !columns.has("comments") || columns.has("verified");
      if (!rebuilt)
        return {
          rebuilt: false,
          migratedInputs: 0,
          migratedComments: 0,
          migratedHistory: 0,
          migratedSnapshots: 0,
          droppedTables: [],
        };

      const inputs = new Map<string, LastInput>();
      if (tables.has("task_inputs"))
        for (const row of db
          .prepare("SELECT task, input, revision, state FROM task_inputs")
          .all() as {
          task: string;
          input: string;
          revision: number;
          state: TaskState;
        }[])
          inputs.set(row.task, {
            input: JSON.parse(row.input),
            revision: row.revision,
            state: row.state,
          });

      const histories = new Map<string, HistoryEntry[]>();
      if (tables.has("runs") && tables.has("observations"))
        for (const row of db
          .prepare(
            `SELECT runs.task AS task, observations.result AS result, runs.started_at AS started_at
            FROM observations JOIN runs ON runs.id = observations.run
            ORDER BY runs.started_at, runs.id`,
          )
          .all() as { task: string; result: string; started_at: number }[]) {
          const parsed = JSON.parse(row.result) as Record<string, unknown>;
          const summary =
            typeof parsed.summary === "string" ? parsed.summary : "";
          const notes =
            typeof parsed.notes === "string" ? parsed.notes.trim() : "";
          const list = histories.get(row.task) ?? [];
          list.push({
            checkedAt: new Date(row.started_at).toISOString(),
            observation:
              typeof parsed.observation === "string"
                ? parsed.observation
                : "uncertain",
            notes: notes || summary,
          });
          histories.set(row.task, list.slice(-5));
        }

      const snapshots: { id: string; task: string; data: string }[] = [];
      const knownSources = new Map<string, string[]>();
      if (tables.has("snapshots")) {
        const snapshotColumns = new Set(
          (
            db.prepare("PRAGMA table_info(snapshots)").all() as {
              name: string;
            }[]
          ).map((row) => row.name),
        );
        const rows = snapshotColumns.has("run")
          ? (db
              .prepare(
                `SELECT snapshots.id AS id, runs.task AS task, snapshots.data AS data
                FROM snapshots JOIN runs ON runs.id = snapshots.run`,
              )
              .all() as { id: string; task: string; data: string }[])
          : (db.prepare("SELECT id, task, data FROM snapshots").all() as {
              id: string;
              task: string;
              data: string;
            }[]);
        for (const row of rows) {
          snapshots.push(row);
          const url = (JSON.parse(row.data) as { url?: string }).url;
          if (!url) continue;
          const list = knownSources.get(row.task) ?? [];
          if (!list.includes(url)) list.push(url);
          knownSources.set(row.task, list);
        }
      }

      const tasks = db.prepare("SELECT * FROM tasks").all() as Record<
        string,
        unknown
      >[];
      const commentsByTask = new Map<
        string,
        { memo: Memo; bodyHash: string }[]
      >();
      if (tables.has("comments")) {
        for (const row of db
          .prepare("SELECT task, memo, body_hash FROM comments")
          .all() as {
          task: string;
          memo: string;
          body_hash: string;
        }[]) {
          const memo = JSON.parse(row.memo) as Memo;
          const owner = tasks.find((task) => task.name === row.task);
          if (!owner) continue;
          const author = (JSON.parse(String(owner.memo)) as Memo).creator;
          if (memo.creator !== author || memo.parent !== row.task) continue;
          const list = commentsByTask.get(row.task) ?? [];
          list.push({ memo, bodyHash: row.body_hash });
          commentsByTask.set(row.task, list);
        }
      }

      db.exec(`
        CREATE TABLE tasks_next (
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
      `);
      const insertTask = db.prepare(
        `INSERT INTO tasks_next VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const task of tasks)
        insertTask.run(
          String(task.name),
          String(task.memo),
          String(task.body_hash),
          Number(task.revision),
          1,
          String(task.state),
          Number(task.needs_analysis),
          String(task.urls),
          String(task.hostnames),
          JSON.stringify(commentsByTask.get(String(task.name)) ?? []),
          inputs.has(String(task.name))
            ? JSON.stringify(inputs.get(String(task.name)))
            : null,
          JSON.stringify(histories.get(String(task.name)) ?? []),
          JSON.stringify(knownSources.get(String(task.name)) ?? []),
          0,
          null,
          task.next_check_at === null ? null : Number(task.next_check_at),
          String(task.schedule_reason),
        );
      db.exec("DROP TABLE tasks; ALTER TABLE tasks_next RENAME TO tasks;");

      db.exec(`
        CREATE TABLE snapshots_next (
          id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(name), data TEXT NOT NULL
        );
      `);
      const insertSnapshot = db.prepare(
        "INSERT OR IGNORE INTO snapshots_next VALUES (?, ?, ?)",
      );
      for (const snapshot of snapshots)
        insertSnapshot.run(snapshot.id, snapshot.task, snapshot.data);
      if (tables.has("snapshots")) db.exec("DROP TABLE snapshots");
      db.exec("ALTER TABLE snapshots_next RENAME TO snapshots;");

      // 旧完成通知的去重键带 goal 身份，统一改写为 cycle=1，避免升级后重发。
      if (tables.has("goals"))
        for (const goal of db.prepare("SELECT task, id FROM goals").all() as {
          task: string;
          id: string;
        }[])
          for (const channel of ["comment", "gotify"])
            db.prepare(
              "UPDATE OR IGNORE outbox SET dedup_key = ? WHERE dedup_key = ?",
            ).run(
              `${goal.task}:1:satisfied:${channel}`,
              `${goal.task}:${goal.id}:satisfied:${channel}`,
            );

      const droppedTables: string[] = [];
      for (const legacy of [
        "events",
        "goals",
        "observations",
        "task_inputs",
        "comments",
        "runs",
      ]) {
        if (!tables.has(legacy)) continue;
        db.exec(`DROP TABLE ${legacy}`);
        droppedTables.push(legacy);
      }

      db.exec("COMMIT");
      return {
        rebuilt: true,
        migratedInputs: inputs.size,
        migratedComments: [...commentsByTask.values()].reduce(
          (sum, list) => sum + list.length,
          0,
        ),
        migratedHistory: [...histories.values()].reduce(
          (sum, list) => sum + list.length,
          0,
        ),
        migratedSnapshots: snapshots.length,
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
