import { setTimeout as sleep } from "node:timers/promises";
import { loadModelConfig, TEST_MODE } from "./config.ts";
import { MemosClient, MemosError, type TrackingScope } from "./memos/client.ts";
import { prepareTask } from "./memos/sync.ts";
import { retryDelay, Storage, type Task } from "./storage.ts";
import { investigate } from "./tracking/run.ts";
import { GotifyClient, deliverPending } from "./delivery.ts";
import { log } from "./log.ts";

let startupStage = "model_config";
const SYNC_INTERVAL = 60 * 60_000;
const TICK = 60_000;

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
  try {
    startupStage = "memos_scope";
    const scope: TrackingScope = await memos.discoverScope(signal);
    storage.bindScope(scope);
    startupStage = "running";
    const prepare = (name: string) =>
      prepareTask(storage, memos, scope, name, Date.now(), signal);

    let syncFailures = 0;
    let nextSync = 0;
    async function synchronize(): Promise<void> {
      try {
        const failed = new Map<string, unknown>();
        // 逐 Space 提交：只有该 Space 列表完整成功才停用其缺失任务。
        for (const space of scope.spaces) {
          signal.throwIfAborted();
          try {
            storage.applySnapshot(
              [space],
              await memos.listTasks(scope, space, signal),
              Date.now(),
            );
          } catch (error) {
            signal.throwIfAborted();
            failed.set(space, error);
          }
        }
        // 全部 Space 都读不到才算整轮同步失败，沿用共用退避；
        // 部分失败不阻塞其他 Space，失败 Space 留待下轮重试。
        if (failed.size === scope.spaces.length)
          throw failed.values().next().value ?? new Error("同步失败");
        for (const task of storage.listTasks()) {
          // 不读失败 Space 的评论与权限，避免用旧授权继续动作。
          if (task.state !== "inactive" && !failed.has(task.memo.space))
            await prepare(task.name);
        }
        syncFailures = 0;
        nextSync = Date.now() + SYNC_INTERVAL;
        log("synced", {
          tasks: storage.listTasks().filter((task) => task.state !== "inactive")
            .length,
          spaces: scope.spaces.length - failed.size,
        });
        for (const [space, error] of failed)
          log("sync_retry", {
            space,
            httpStatus: error instanceof MemosError ? error.status : undefined,
            error: error instanceof Error ? error.message : "未知同步错误",
            request: error instanceof MemosError ? error.request : undefined,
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

    // 单任务一次检查：重读授权 → 调查 → 重读核对 → 落库。结果属于旧修订时直接丢弃。
    async function runTask(name: string): Promise<void> {
      const started = Date.now();
      let task: Task | undefined;
      try {
        task = await prepare(name);
      } catch (error) {
        storage.markFailure(name, Date.now());
        log("investigation_retry", {
          task: name,
          httpStatus: error instanceof MemosError ? error.status : undefined,
          request: error instanceof MemosError ? error.request : undefined,
          error: error instanceof Error ? error.message : "未知同步错误",
        });
        return;
      }
      if (!task) return;
      log("investigation_started", {
        task: task.name,
        revision: task.revision,
        scheduledAt: task.nextCheckAt,
      });
      if (task.urls.length === 0) {
        storage.settle(
          task,
          {
            observation: "needs_input",
            changed: true,
            summary: "正文与评论均缺少有效授权来源",
            notes: "",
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
        log("needs_source", { task: task.name });
        return;
      }
      const outcome = await investigate(
        model,
        storage.context(task),
        endpoint,
        () => storage.assertCurrent(task.name, task.revision),
        signal,
        (event, details) =>
          log(event, { task: task.name, revision: task.revision, ...details }),
      );
      if (outcome.status === "failed") {
        log("investigation_failed", {
          task: task.name,
          revision: task.revision,
          reason: outcome.reason,
          httpStatus: outcome.httpStatus,
          durationMs: Date.now() - started,
        });
        storage.markFailure(task.name, Date.now());
        return;
      }
      let current: Task | undefined;
      try {
        current = await prepare(task.name);
      } catch (error) {
        storage.markFailure(task.name, Date.now());
        log("investigation_retry", {
          task: task.name,
          httpStatus: error instanceof MemosError ? error.status : undefined,
          request: error instanceof MemosError ? error.request : undefined,
          error: error instanceof Error ? error.message : "未知同步错误",
        });
        return;
      }
      if (!current || current.revision !== task.revision) {
        log("investigation_discarded", {
          task: task.name,
          revision: task.revision,
          durationMs: Date.now() - started,
        });
        return;
      }
      if (outcome.status === "skipped") {
        storage.skip(current, Date.now());
        log("investigation_skipped", {
          task: task.name,
          reason: outcome.reason,
          nextCheckAt: storage.getTask(task.name)!.nextCheckAt,
          durationMs: Date.now() - started,
        });
        return;
      }
      if (outcome.status === "replied") {
        storage.skip(current, Date.now(), outcome.reply);
        log("investigation_replied", {
          task: task.name,
          revision: task.revision,
          durationMs: Date.now() - started,
        });
        return;
      }
      storage.settle(current, outcome.result, outcome.snapshots, Date.now(), {
        reviewed: outcome.reviewed,
        reopened: outcome.reopened,
      });
      const updated = storage.getTask(task.name)!;
      log("investigation_finished", {
        task: task.name,
        revision: task.revision,
        observation: outcome.result.observation,
        result: outcome.result,
        state: updated.state,
        nextCheckAt: updated.nextCheckAt,
        snapshots: outcome.snapshots.length,
        durationMs: Date.now() - started,
      });
    }

    log("started", { testMode: TEST_MODE, spaces: scope.spaces.length });
    while (!signal.aborted) {
      let worked = false;
      try {
        const now = Date.now();
        const task = storage.claimDue(now);
        // 同步退避到期不能抢先重同步，把已到期任务再推迟一个同步周期。
        if (task && (syncFailures > 0 || now < nextSync)) {
          await runTask(task.name);
          worked = true;
        } else if (now >= nextSync) {
          await synchronize();
          worked = true;
        }
      } catch (error) {
        log("operation_retry", {
          httpStatus: error instanceof MemosError ? error.status : undefined,
          request: error instanceof MemosError ? error.request : undefined,
          error: error instanceof Error ? error.message : "未知错误",
        });
      }
      await deliverPending(
        storage,
        memos,
        gotify,
        scope,
        prepare,
        signal,
        log,
      ).catch(() => log("operation_retry"));
      if (!worked)
        try {
          await sleep(TICK, undefined, { signal });
        } catch {
          break;
        }
    }
    log("stopped");
  } finally {
    controller.abort();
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
