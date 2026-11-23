import { stripVTControlCharacters } from "node:util";
import { loadModelConfig } from "./config.ts";
import { MemosClient, MemosError } from "./memos/client.ts";
import { MemosSync } from "./memos/sync.ts";
import { Storage, retryDelay, type Run, type Task } from "./storage.ts";
import { investigate } from "./tracking/run.ts";
import { GotifyClient } from "./delivery/gotify.ts";
import { deliverPending } from "./delivery/worker.ts";
import { TEST_MODE } from "./runtime.ts";

const privateLogValues = [
  "MEMOS_URL",
  "MEMOS_API_KEY",
  "GOTIFY_URL",
  "GOTIFY_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "LIGHTPANDA_MCP_URL",
]
  .flatMap((name) => {
    const value = process.env[name];
    if (!value) return [];
    if (name.endsWith("URL")) {
      try {
        const url = new URL(value);
        if (["http:", "https:"].includes(url.protocol))
          return [value, url.origin];
      } catch {
        // 配置错误由启动校验报告。
      }
    }
    return [value];
  })
  .sort((a, b) => b.length - a.length);

function redact(text: string): string {
  return privateLogValues.reduce(
    (value, secret) => value.replaceAll(secret, "[REDACTED]"),
    text,
  );
}

function formatValue(value: unknown): string {
  const text =
    typeof value === "string"
      ? redact(value)
      : JSON.stringify(value, (_key, item: unknown) =>
          typeof item === "string" ? redact(item) : item,
        );
  return stripVTControlCharacters(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replaceAll("\n", "\n    ");
}

function log(event: string, details: Record<string, unknown> = {}): void {
  const fields = Object.entries(details).filter(
    ([, value]) => value !== undefined,
  );
  const summary = fields
    .filter(([, value]) => value === null || typeof value !== "object")
    .map(
      ([key, value]) =>
        `${key}=${JSON.stringify(typeof value === "string" ? redact(value) : value)}`,
    )
    .join(" ");
  const expanded = fields.flatMap(([key, value]) => {
    if (value === null || typeof value !== "object") return [];
    if (key === "content" && Array.isArray(value))
      return value.map((block) =>
        block.type === "text"
          ? `  text: ${formatValue(block.text)}`
          : `  tool ${block.name} ${formatValue(block.arguments)}`,
      );
    return Object.entries(value).map(
      ([name, item]) => `  ${key}.${name}: ${formatValue(item)}`,
    );
  });
  const message = [
    `${new Date().toISOString()} ${event}${summary ? ` ${summary}` : ""}`,
    ...expanded,
  ]
    .join("\n")
    .split("\n")
    .filter((line) => line.trim())
    .join("\n");
  console.log(redact(message));
}

let startupStage = "model_config";

async function main(): Promise<void> {
  const model = loadModelConfig();
  startupStage = "memos_config";
  const memos = new MemosClient(
    process.env.MEMOS_URL ?? "",
    process.env.MEMOS_API_KEY ?? "",
  );
  startupStage = "gotify_config";
  const gotify = new GotifyClient(
    process.env.GOTIFY_URL ?? "",
    process.env.GOTIFY_API_KEY ?? "",
  );
  startupStage = "browser_config";
  const endpoint = new URL(
    process.env.LIGHTPANDA_MCP_URL ?? "http://127.0.0.1:8000/mcp",
  );
  startupStage = "storage";
  const storage = new Storage("data/tracker.sqlite");
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let timer: NodeJS.Timeout | undefined;
  const pending = new Set<Promise<void>>();
  try {
    startupStage = "memos_scope";
    const scope = await memos.discoverScope(signal);
    startupStage = "running";
    const sync = new MemosSync(storage, memos, scope);
    signal.addEventListener("abort", () => sync.cancelAll(), { once: true });

    let syncFailures = 0;
    async function permissions(task: Task): Promise<void> {
      for (const comment of storage.ownComments(task.name)) {
        const visibility = task.memo.visibility;
        const space = task.memo.space;
        if (comment.visibility === visibility && comment.space === space)
          continue;
        try {
          const updated = await memos.setCommentPermissions(
            scope,
            comment,
            space,
            visibility,
            signal,
          );
          storage.rememberOwnComment(task.name, updated);
        } catch (error) {
          if (error instanceof MemosError && error.status === 404) {
            storage.forgetOwnComment(task.name, comment.name);
            continue;
          }
          throw error;
        }
      }
    }

    let prepareQueue: Promise<unknown> = Promise.resolve();
    function serial<T>(operation: () => Promise<T>): Promise<T> {
      const result = prepareQueue.then(operation);
      prepareQueue = result.catch(() => {});
      return result;
    }
    function prepare(name: string): Promise<Task | undefined> {
      return serial(() => prepareCurrent(name));
    }
    async function prepareCurrent(name: string): Promise<Task | undefined> {
      try {
        let task = await sync.revalidate(name, Date.now(), signal);
        if (!task) return;
        const comments = await memos.listComments(scope, task.memo, signal);
        sync.comments(task, comments, Date.now());
        task = storage.getTask(name)!;
        await permissions(task);
        return task;
      } catch (error) {
        const task = storage.getTask(name);
        if (task) {
          sync.suspend(name);
          if (syncFailures === 0)
            nextSync = Math.min(nextSync, Date.now() + 60_000);
        }
        throw error;
      }
    }

    let nextSync = 0;
    async function synchronize(): Promise<void> {
      try {
        await serial(() => sync.poll(Date.now(), signal));
        for (const task of storage.listTasks()) {
          if (task.state !== "inactive") await prepare(task.name);
        }
        syncFailures = 0;
        nextSync = Date.now() + 60 * 60_000;
        log("synced", {
          tasks: storage.listTasks().filter((task) => task.state !== "inactive")
            .length,
        });
      } catch (error) {
        const retryInMs = retryDelay(syncFailures++);
        nextSync = Date.now() + retryInMs;
        log("sync_retry", {
          failures: syncFailures,
          retryInMs,
          httpStatus: error instanceof MemosError ? error.status : undefined,
          error: error instanceof Error ? error.message : "未知同步错误",
          request: error instanceof MemosError ? error.request : undefined,
        });
      }
    }

    async function runDue(run: Run): Promise<void> {
      let execution: ReturnType<MemosSync["execution"]> | undefined;
      try {
        const task = await prepare(run.task);
        if (!task || task.revision !== run.revision) {
          storage.cancelRun(run.id, Date.now());
          return;
        }
        const context = storage.context(task);
        if (task.urls.length === 0) {
          storage.completeRun(
            run.id,
            {
              goal: context.previousGoal?.description ?? "待明确的追踪目标",
              goalChange: context.previousGoal ? "same" : "new",
              observation: "needs_input",
              summary: "正文与评论均缺少有效授权来源",
              notification: null,
              question: TEST_MODE
                ? "请在笔记正文或评论中补充来源链接（当前联调允许私网 HTTP/HTTPS），并说明何时算达成目标。"
                : "请在笔记正文或评论中补充有效 HTTPS 来源链接，并说明何时算达成目标。",
              nextCheck: null,
              evidence: [],
            },
            [],
            Date.now(),
          );
          log("needs_source", { task: task.name, run: run.id });
          return;
        }
        execution = sync.execution(task);
        log("investigation_started", {
          task: task.name,
          revision: task.revision,
          run: run.id,
          scheduledAt: task.nextCheckAt,
        });
        const started = Date.now();
        const outcome = await investigate(
          model,
          context,
          endpoint,
          execution.assertCurrent,
          AbortSignal.any([signal, execution.signal]),
          (event, details) =>
            log(event, {
              task: task.name,
              revision: task.revision,
              run: run.id,
              ...details,
            }),
        );
        storage.saveSnapshots(run.id, outcome.snapshots);
        await prepare(task.name);
        execution.assertCurrent();
        if (outcome.status === "skipped") {
          storage.skipRun(run.id, Date.now());
          log("investigation_skipped", {
            task: task.name,
            run: run.id,
            reason: outcome.reason,
            nextCheckAt: storage.getTask(task.name)!.nextCheckAt,
            durationMs: Date.now() - started,
          });
          return;
        }
        if (outcome.status !== "submitted") {
          log("investigation_failed", {
            task: task.name,
            run: run.id,
            reason: outcome.reason,
            httpStatus: outcome.httpStatus,
            durationMs: Date.now() - started,
          });
          throw new Error("调查未提交有效结果");
        }
        storage.completeRun(
          run.id,
          outcome.result,
          outcome.snapshots,
          Date.now(),
        );
        const updated = storage.getTask(task.name)!;
        log("investigation_finished", {
          task: task.name,
          revision: task.revision,
          run: run.id,
          observation: outcome.result.observation,
          result: outcome.result,
          state: updated.state,
          nextCheckAt: updated.nextCheckAt,
          snapshots: outcome.snapshots.length,
          durationMs: Date.now() - started,
        });
      } catch (error) {
        if (storage.getRun(run.id)?.state === "running") {
          const task = storage.getTask(run.task);
          if (
            signal.aborted ||
            execution?.signal.aborted ||
            !task?.verified ||
            task.revision !== run.revision
          ) {
            storage.cancelRun(run.id, Date.now());
            log("investigation_cancelled", {
              task: run.task,
              run: run.id,
              httpStatus:
                error instanceof MemosError ? error.status : undefined,
              request: error instanceof MemosError ? error.request : undefined,
              error: error instanceof MemosError ? error.message : undefined,
            });
          } else {
            const failures = storage.failureCount(run.task);
            storage.failRun(
              run.id,
              "model",
              Date.now(),
              Date.now() + retryDelay(failures),
            );
            storage.noteFailure(task, Date.now());
            log("investigation_retry", { task: run.task, run: run.id });
          }
        }
      } finally {
        execution?.close();
      }
    }

    let syncing = false;
    let running = false;
    let delivering = false;
    function launch(operation: () => Promise<void>, done: () => void): void {
      const promise = operation()
        .catch(() => {
          log("operation_retry");
        })
        .finally(() => {
          pending.delete(promise);
          done();
        });
      pending.add(promise);
    }
    function tick(): void {
      if (signal.aborted) return;
      if (!syncing && Date.now() >= nextSync) {
        syncing = true;
        launch(synchronize, () => {
          syncing = false;
        });
        return;
      }
      if (syncing) return;
      if (!running) {
        const run = storage.claimDue(Date.now());
        if (run) {
          running = true;
          launch(
            () => runDue(run),
            () => {
              running = false;
            },
          );
        }
      }
      if (!delivering) {
        delivering = true;
        launch(
          () =>
            deliverPending(storage, memos, gotify, scope, prepare, signal, log),
          () => {
            delivering = false;
          },
        );
      }
    }
    await synchronize();
    log("started", { testMode: TEST_MODE });
    tick();
    timer = setInterval(tick, 1000);
    if (!signal.aborted)
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    log("stopped");
  } finally {
    if (timer) clearInterval(timer);
    controller.abort();
    await Promise.allSettled(pending);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    storage.close();
  }
}

try {
  await main();
} catch (error) {
  // 启动边界的错误消息不含配置值或响应正文；不记录原始 cause、URL input 或堆栈。
  log("startup_failed", {
    stage: startupStage,
    reason: error instanceof Error ? error.message : "未知启动错误",
  });
  process.exitCode = 1;
}
