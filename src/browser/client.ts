import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolResultSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { assertAllowedUrl } from "./policy.ts";

const readTools = new Set([
  "goto",
  "markdown",
  "links",
  "structuredData",
  "waitForState",
  "getUrl",
]);

export async function openBrowser(
  endpoint: URL,
  hostnames: ReadonlySet<string>,
  assertCurrent: () => void,
  signal?: AbortSignal,
) {
  assertCurrent();
  signal?.throwIfAborted();
  const allowed = new Set(hostnames);
  const client = new Client({ name: "remind-me-later", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (input, init) => {
      const response = await fetch(input, {
        ...init,
        // 取消调查后仍需独立释放会话，不能让清理无限等待。
        ...(init?.method === "DELETE"
          ? { signal: AbortSignal.timeout(5000) }
          : {}),
      });
      if (response.ok && init?.method === "POST" && !transport.sessionId) {
        const id = response.headers.get("mcp-session-id");
        if (!id || id === "default") {
          await response.body?.cancel();
          throw new Error("浏览器未分配独立 MCP 会话，拒绝使用共享会话");
        }
      }
      // SDK 默认把 DELETE 405 当成功；任务必须确认远端支持释放。
      if (init?.method === "DELETE" && response.status === 405) {
        await response.body?.cancel();
        throw new Error("浏览器不支持释放 HTTP MCP 会话");
      }
      return response;
    },
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      await transport.terminateSession();
    } finally {
      await client.close();
    }
  }
  try {
    await client.connect(transport, { signal });
    const tools = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor }, { signal });
      tools.push(...page.tools.filter((tool) => readTools.has(tool.name)));
      cursor = page.nextCursor;
    } while (cursor);
    assertCurrent();
    signal?.throwIfAborted();
    const available = new Set(tools.map((tool) => tool.name));
    return {
      tools,
      async callTool(name: string, args: Record<string, unknown> = {}) {
        if (closed) throw new Error("浏览器会话已关闭");
        assertCurrent();
        signal?.throwIfAborted();
        if (!available.has(name)) throw new Error("浏览工具未获授权");
        const parameters = { ...args };
        if ("url" in parameters) {
          parameters.url = assertAllowedUrl(
            parameters.url as string,
            allowed,
          ).href;
        }
        // SDK 已按 CallToolResultSchema 解析；此处仅收窄其宽泛的返回联合类型。
        const result = (await client.callTool(
          { name, arguments: parameters },
          CallToolResultSchema,
          { signal },
        )) as CallToolResult;
        assertCurrent();
        signal?.throwIfAborted();
        return result;
      },
      close,
    };
  } catch (error) {
    // 清理失败不掩盖原始连接错误。
    await close().catch(() => {});
    throw error;
  }
}
