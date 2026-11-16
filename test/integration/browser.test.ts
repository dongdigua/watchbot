import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openBrowser } from "../../src/browser/client.ts";
import { browserTools } from "../../src/browser/tools.ts";

const endpoint = new URL(
  process.env.LIGHTPANDA_MCP_URL ?? "http://127.0.0.1:8000/mcp",
);

test(
  "实际 HTTP MCP 可读取 HTTPS 页面状态、正文和链接",
  { timeout: 45000 },
  async () => {
    const browser = await openBrowser(
      endpoint,
      new Set(["example.com"]),
      () => {},
    );
    try {
      const result = await browser.callTool("goto", {
        url: "https://example.com/",
        timeout: 10000,
      });
      assert.notEqual(result.isError, true);
      assert.equal(result.structuredContent?.httpStatus, 200);
      assert.equal(result.structuredContent?.url, "https://example.com/");
      const text = await browser.callTool("markdown");
      assert.match(JSON.stringify(text.content), /documentation examples/i);
      const links = await browser.callTool("links");
      assert.match(JSON.stringify(links.content), /iana.org/);
      await assert.rejects(
        browser.callTool("goto", { url: "https://www.iana.org/" }),
        /主机名授权/,
      );
    } finally {
      await browser.close();
    }
  },
);

test(
  "实际 MCP 的最终 URL 与正文可绑定调查快照",
  { timeout: 30000 },
  async () => {
    const browser = await openBrowser(
      endpoint,
      new Set(["www.iana.org"]),
      () => {},
    );
    try {
      const adapter = browserTools(browser, () => {});
      const navigate = adapter.tools.find((tool) => tool.name === "goto")!;
      const markdown = adapter.tools.find((tool) => tool.name === "markdown")!;
      await navigate.execute("integration-goto", {
        url: "https://www.iana.org/",
        timeout: 10000,
      });
      await markdown.execute("integration-markdown", {});
      assert.equal(
        adapter.snapshots.length,
        1,
        "实际 getUrl 与 markdown 能绑定本轮快照",
      );
      assert.equal(adapter.snapshots[0].url, "https://www.iana.org/");
      assert.match(adapter.snapshots[0].text, /IANA/i);
    } finally {
      await browser.close();
    }
  },
);

test(
  "真实 HTTP MCP 分配独立会话并支持 DELETE 释放",
  { timeout: 20000 },
  async () => {
    const first = new Client({ name: "rml-session-test", version: "0.1.0" });
    const second = new Client({ name: "rml-session-test", version: "0.1.0" });
    const firstTransport = new StreamableHTTPClientTransport(endpoint);
    const secondTransport = new StreamableHTTPClientTransport(endpoint);
    try {
      await first.connect(firstTransport, { timeout: 5000 });
      await second.connect(secondTransport, { timeout: 5000 });
      const id = firstTransport.sessionId;
      assert.ok(id);
      assert.notEqual(id, "default");
      assert.ok(secondTransport.sessionId);
      assert.notEqual(id, secondTransport.sessionId);
      const response = await fetch(endpoint, {
        method: "DELETE",
        headers: { "mcp-session-id": id },
      });
      await response.body?.cancel();
      assert.ok(response.ok, "真实浏览器必须支持 DELETE 释放会话");
      const stale = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "mcp-session-id": id },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      await stale.body?.cancel();
      assert.equal(stale.status, 404, "已释放会话不能静默重建");
    } finally {
      try {
        await firstTransport.terminateSession();
        await secondTransport.terminateSession();
      } finally {
        await first.close();
        await second.close();
      }
    }
  },
);
