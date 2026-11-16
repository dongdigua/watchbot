import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { openBrowser } from "../src/browser/client.ts";

async function fixture(
  options: {
    shared?: boolean;
    missingSession?: boolean;
    deleteStatus?: number;
  } = {},
) {
  const calls: { session: string; name: string; args: unknown }[] = [];
  const deleted: string[] = [];
  const initialized: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    const session = String(req.headers["mcp-session-id"] ?? "");
    if (req.method === "DELETE") {
      deleted.push(session);
      res.writeHead(options.deleteStatus ?? 202).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result: unknown;
    if (message.method === "initialize") {
      const id = options.shared ? "default" : randomUUID();
      initialized.push(id);
      if (!options.missingSession) res.setHeader("mcp-session-id", id);
      result = {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "test-browser", version: "1" },
      };
    } else if (message.method === "tools/list") {
      result = {
        tools: [
          "goto",
          "markdown",
          "links",
          "structuredData",
          "waitForState",
          "evaluate",
          "session_close",
          "search",
          "callPageTool",
        ].map((name) => ({
          name,
          inputSchema: {
            type: "object",
            properties: { url: { type: "string" } },
          },
        })),
      };
    } else {
      calls.push({
        session,
        name: message.params.name,
        args: message.params.arguments,
      });
      result = {
        content: [{ type: "text", text: "Readable evidence" }],
        structuredContent: {
          url: "https://redirect.example/evidence",
          httpStatus: 200,
        },
      };
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: new URL(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    ),
    calls,
    deleted,
    initialized,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

const hostnames = new Set(["example.com"]);

test("HTTP MCP 复用原生 Schema；主动 URL 越权不发出调用，自动跳转不扩权", async () => {
  const server = await fixture();
  try {
    const browser = await openBrowser(server.endpoint, hostnames, () => {});
    try {
      assert.deepEqual(
        browser.tools.map((tool) => tool.name),
        ["goto", "markdown", "links", "structuredData", "waitForState"],
      );
      assert.deepEqual(browser.tools[0].inputSchema.properties, {
        url: { type: "string" },
      });
      const result = await browser.callTool("goto", {
        url: "https://EXAMPLE.com:443/start",
      });
      assert.equal(
        result.structuredContent?.url,
        "https://redirect.example/evidence",
      );
      await browser.callTool("markdown");
      for (const name of [
        "goto",
        "markdown",
        "links",
        "structuredData",
        "waitForState",
      ]) {
        await assert.rejects(
          browser.callTool(name, { url: "https://redirect.example/" }),
          /主机名授权/,
        );
      }
      await assert.rejects(
        browser.callTool("markdown", { url: null }),
        /必须为字符串/,
      );
      await assert.rejects(browser.callTool("evaluate"), /未获授权/);
      await assert.rejects(browser.callTool("session_close"), /未获授权/);
      assert.equal(server.calls.length, 2);
      assert.deepEqual(server.calls[0].args, {
        url: "https://example.com/start",
      });
      assert.ok(
        server.calls.every((call) => call.session === server.initialized[0]),
      );
    } finally {
      await browser.close();
    }
    await browser.close();
    assert.deepEqual(server.deleted, server.initialized);
    await assert.rejects(browser.callTool("markdown"), /已关闭/);
  } finally {
    await server.close();
  }
});

test("每个任务新建独立 HTTP 会话；修订撤销和取消后不再发出工具调用", async () => {
  const server = await fixture();
  let current = true;
  const controller = new AbortController();
  try {
    const first = await openBrowser(server.endpoint, hostnames, () => {
      if (!current) throw new Error("修订已撤销");
    });
    const second = await openBrowser(
      server.endpoint,
      hostnames,
      () => {},
      controller.signal,
    );
    try {
      assert.notEqual(server.initialized[0], server.initialized[1]);
      current = false;
      await assert.rejects(first.callTool("markdown"), /修订已撤销/);
      controller.abort();
      await assert.rejects(second.callTool("markdown"), { name: "AbortError" });
      assert.equal(server.calls.length, 0);
    } finally {
      await first.close();
      await second.close();
    }
    assert.deepEqual(server.deleted, server.initialized);
  } finally {
    await server.close();
  }
});

for (const options of [{ shared: true }, { missingSession: true }]) {
  test(`拒绝共享或缺失会话标识：${JSON.stringify(options)}`, async () => {
    const server = await fixture(options);
    try {
      await assert.rejects(
        openBrowser(server.endpoint, hostnames, () => {}),
        /独立 MCP 会话/,
      );
      assert.deepEqual(server.calls, []);
      assert.deepEqual(server.deleted, []);
    } finally {
      await server.close();
    }
  });
}

test("远端不支持会话释放时明确失败", async () => {
  const server = await fixture({ deleteStatus: 405 });
  try {
    const browser = await openBrowser(server.endpoint, hostnames, () => {});
    await assert.rejects(browser.close(), /不支持释放/);
    assert.deepEqual(server.deleted, server.initialized);
  } finally {
    await server.close();
  }
});
