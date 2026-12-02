import { createHash } from "node:crypto";
import { loadModelConfig } from "./config.ts";
import { MemosClient } from "./memos/client.ts";
import { investigate } from "./tracking/run.ts";
import type { InvestigationContext } from "./tracking/prompts.ts";

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const args = process.argv
    .slice(2)
    .filter((value) => value !== "--" && value !== "--test-mode");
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
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const { signal } = controller;
    const client = new MemosClient(
      process.env.MEMOS_URL,
      process.env.MEMOS_API_KEY,
    );
    const scope = await client.discoverScope(signal);
    let memo;
    for (const space of scope.spaces) {
      memo = (await client.listTasks(scope, space, signal)).find(
        (item) => item.name === args[0],
      );
      if (memo) break;
    }
    if (!memo) throw new Error("任务已失效");
    // 预览不写入任何服务：没有历史与比较基线，只带当前正文与作者评论。
    const comments = await client.listComments(scope, memo, signal);
    const bodyHash = createHash("sha256").update(memo.content).digest("hex");
    const context: InvestigationContext = {
      memo,
      revision: 1,
      taskState: "tracking",
      bodyHash,
      comments,
      commentBodyHashes: Object.fromEntries(
        comments.map((item) => [item.name, bodyHash]),
      ),
    };
    const outcome = await investigate(
      config,
      context,
      new URL(process.env.LIGHTPANDA_MCP_URL ?? "http://127.0.0.1:8000/mcp"),
      () => {},
      signal,
    );
    console.log(
      JSON.stringify(
        {
          mode: "preview",
          task: memo.name,
          ...outcome,
          snapshots: outcome.snapshots.map(
            ({ id, url, fetchedAt, httpStatus }) => ({
              id,
              url,
              fetchedAt,
              httpStatus,
            }),
          ),
        },
        null,
        2,
      ),
    );
    if (outcome.status !== "submitted") process.exitCode = 1;
  } catch {
    fail(
      "模型预览未完成：任务授权变化、服务请求失败或执行已取消；地址和凭据已省略",
    );
  } finally {
    controller.abort();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

await main();
