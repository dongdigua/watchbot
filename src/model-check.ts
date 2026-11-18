import { loadModelConfig } from "./config.ts";
import { MemosClient } from "./memos/client.ts";
import { MemosSync } from "./memos/sync.ts";
import { Storage } from "./storage.ts";
import { investigate } from "./tracking/run.ts";

async function main(): Promise<void> {
  const args = process.argv
    .slice(2)
    .filter((value) => value !== "--" && value !== "--test-mode");
  if (args.length !== 1 || !/^memos\/[a-zA-Z0-9_.@-]+$/.test(args[0])) {
    console.error("用法：pnpm model:check -- memos/笔记UID");
    process.exitCode = 1;
    return;
  }
  let config;
  try {
    config = loadModelConfig();
  } catch (error) {
    // 此处只接收本地配置校验器生成的无值错误，不输出任何网络错误。
    console.error(error instanceof Error ? error.message : "模型配置无效");
    process.exitCode = 1;
    return;
  }
  if (!process.env.MEMOS_URL || !process.env.MEMOS_API_KEY) {
    console.error("模型预览需要 MEMOS_URL 和 MEMOS_API_KEY 环境变量");
    process.exitCode = 1;
    return;
  }
  const storage = new Storage(":memory:");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const client = new MemosClient(
      process.env.MEMOS_URL,
      process.env.MEMOS_API_KEY,
    );
    const signal = controller.signal;
    const scope = await client.discoverScope(signal);
    const sync = new MemosSync(storage, client, scope);
    await sync.poll(Date.now(), signal);
    if (!storage.getTask(args[0])) throw new Error("任务不属于当前绑定范围");
    let task = await sync.revalidate(args[0], Date.now(), signal);
    if (!task) throw new Error("任务已失效");
    sync.comments(
      task,
      await client.listComments(scope, task.memo, signal),
      Date.now(),
    );
    task = storage.getTask(task.name)!;
    const execution = sync.execution(task);
    try {
      const outcome = await investigate(
        config,
        storage.context(task),
        new URL(process.env.LIGHTPANDA_MCP_URL ?? "http://127.0.0.1:8000/mcp"),
        execution.assertCurrent,
        AbortSignal.any([signal, execution.signal]),
      );
      const current = await sync.revalidate(task.name, Date.now(), signal);
      if (current)
        sync.comments(
          current,
          await client.listComments(scope, current.memo, signal),
          Date.now(),
        );
      execution.assertCurrent();
      console.log(
        JSON.stringify(
          {
            mode: "preview",
            task: task.name,
            revision: task.revision,
            ...outcome,
            snapshots: outcome.snapshots.map((snapshot) => ({
              id: snapshot.id,
              url: snapshot.url,
              fetchedAt: snapshot.fetchedAt,
              httpStatus: snapshot.httpStatus,
              hash: snapshot.hash,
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
    console.error(
      "模型预览未完成：任务授权变化、服务请求失败或执行已取消；地址和凭据已省略",
    );
    process.exitCode = 1;
  } finally {
    controller.abort();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    storage.close();
  }
}

await main();
