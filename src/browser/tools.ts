import { createHash, randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { openBrowser } from "./client.ts";

export interface PageSnapshot {
  id: string;
  url: string;
  fetchedAt: number;
  httpStatus: number;
  text: string;
  hash: string;
}

type Browser = Awaited<ReturnType<typeof openBrowser>>;
function text(result: CallToolResult): string {
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

export function browserTools(browser: Browser) {
  const snapshots: PageSnapshot[] = [];
  let navigation: { url: string; status: number } | undefined;
  // 授权与取消检查由 browser.callTool 入口统一执行；模型可见错误统一脱敏，不回传 MCP/网络原始文本。
  async function call(name: string, args: Record<string, unknown>) {
    try {
      return await browser.callTool(name, args);
    } catch {
      throw new Error("浏览工具调用失败或当前授权已失效");
    }
  }
  async function navigate(args: Record<string, unknown>) {
    navigation = undefined;
    const result = await call("goto", args);
    const status = result.structuredContent?.httpStatus;
    const url = result.structuredContent?.url;
    if (
      !result.isError &&
      typeof status === "number" &&
      Number.isInteger(status) &&
      typeof url === "string"
    ) {
      navigation = { url, status };
    }
    return result;
  }
  const tools: AgentTool[] = browser.tools.map((tool) => ({
    name: tool.name,
    label: tool.name,
    description: tool.description ?? tool.name,
    parameters: tool.inputSchema,
    executionMode: "sequential",
    execute: async (_id, value) => {
      const args = { ...(value as Record<string, unknown>) };
      let result: CallToolResult;
      if (tool.name === "goto") result = await navigate(args);
      else {
        if ("url" in args) {
          const navigated = await navigate({
            url: args.url,
            ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
          });
          if (navigated.isError)
            return {
              content: [{ type: "text", text: text(navigated) }],
              details: {},
              isError: true,
            };
          delete args.url;
        }
        const before =
          tool.name === "markdown"
            ? text(await call("getUrl", {})).trim()
            : undefined;
        result = await call(tool.name, args);
        if (
          tool.name === "markdown" &&
          !result.isError &&
          navigation &&
          !args.alternate
        ) {
          const after = text(await call("getUrl", {})).trim();
          const body = text(result);
          // 失败抓取也留作来源记录（供下轮复查），但只有有效页面才暴露可引用快照 ID。
          const snapshot = {
            id: randomUUID(),
            url: after,
            fetchedAt: Date.now(),
            httpStatus: navigation.status,
            text: body,
            hash: createHash("sha256").update(body).digest("hex"),
          };
          snapshots.push(snapshot);
          if (
            before === navigation.url &&
            after === before &&
            navigation.status >= 200 &&
            navigation.status < 300 &&
            body.trim() &&
            !body.includes("[truncated]")
          ) {
            result = {
              ...result,
              content: [
                ...result.content,
                {
                  type: "text",
                  text: JSON.stringify({
                    snapshotId: snapshot.id,
                    finalUrl: snapshot.url,
                    fetchedAt: new Date(snapshot.fetchedAt).toISOString(),
                  }),
                },
              ],
            };
          }
        }
      }
      return {
        content: [
          ...result.content.filter((item) => item.type === "text"),
          ...(result.structuredContent
            ? [
                {
                  type: "text" as const,
                  text: JSON.stringify(result.structuredContent),
                },
              ]
            : []),
        ],
        details: {},
        isError: Boolean(result.isError),
      };
    },
  }));
  return { tools, snapshots };
}
