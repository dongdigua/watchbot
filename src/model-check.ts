import { loadModelConfig } from "./config.ts";
import { MemosClient } from "./memos/client.ts";
import { MemosSync } from "./memos/sync.ts";
import { Storage } from "./storage.ts";
import { investigate } from "./tracking/run.ts";

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((value) => value !== "--" && value !== "--test-mode");
  if (args.length !== 1 || !/^memos\/[a-zA-Z0-9_.@-]+$/.test(args[0])) {
    fail("用法：pnpm model:check -- memos/笔记UID");
    return;
  }
  let config;
  try {
    config = loadModelConfig();
  } catch (error) {
    // 此处只接收本地配置校验器生成的无值错误，不输出任何网络错误。
    fail(error instanceof Error ? error.message : "模型配置无效");
    return;
  }
  if (!process.env.MEMOS_URL || !process.env.MEMOS_API_KEY) {
    fail("模型预览需要 MEMOS_URL 和 MEMOS_API_KEY 环境变量");
    return;
  }
  const storage = new Storage(":memory:");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const { signal } = controller;
    const client = new MemosClient(process.env.MEMOS_URL, process.env.MEMOS_API_KEY);
    const sync = new MemosSync(storage, client, await client.discoverScope(signal));
    await sync.poll(Date.now(), signal);
    const task = await sync.prepare(args[0], Date.now(), signal, false);
    if (!task) throw new Error("任务已失效");
    const execution = sync.execution(task);
    try {
      const outcome = await investigate(
        config,
        storage.context(task),
        new URL(process.env.LIGHTPANDA_MCP_URL ?? "http://127.0.0.1:8000/mcp"),
        execution.assertCurrent,
        AbortSignal.any([signal, execution.signal]),
      );
      await sync.prepare(task.name, Date.now(), signal, false);
      execution.assertCurrent();
      console.log(
        JSON.stringify(
          {
            mode: "preview",
            task: task.name,
            revision: task.revision,
            ...outcome,
            snapshots: outcome.snapshots.map(({ id, url, fetchedAt, httpStatus }) => ({
              id,
              url,
              fetchedAt,
              httpStatus,
            })),
          },
          null,
          2,
        ),
      );
      if (outcome.status !== "submitted") process.exitCode = 1;
    } finally {
      execution.close();
    }
  } catch {
    fail("模型预览未完成：任务授权变化、服务请求失败或执行已取消；地址和凭据已省略");
  } finally {
    controller.abort();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    storage.close();
  }
}

await main();
