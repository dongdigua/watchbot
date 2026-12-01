import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertAllowedUrl,
  extractSources,
  parseSourceUrl,
  taskSources,
} from "../src/browser/policy.ts";

test("从 Markdown、自动链接和裸链接提取来源，清理尾部标点并保留平衡括号", () => {
  assert.deepEqual(
    extractSources(`
    [产品](https://EXAMPLE.com/product)。
    <https://example.com/news>，https://example.com/news。
    来源：https://example.com/product_(rev2)。
    (https://www.example.com/path).
    https://store.example.com/！
  `),
    {
      urls: [
        "https://example.com/product",
        "https://example.com/news",
        "https://example.com/product_(rev2)",
        "https://www.example.com/path",
        "https://store.example.com/",
      ],
      hostnames: ["example.com", "www.example.com", "store.example.com"],
    },
  );
});

test("国际化域名和默认 HTTPS 端口采用标准 URL 规范化", () => {
  assert.deepEqual(
    extractSources("https://例子.测试:443/ https://EXAMPLE.com:443/"),
    {
      urls: ["https://xn--fsqu00a.xn--0zwm56d/", "https://example.com/"],
      hostnames: ["xn--fsqu00a.xn--0zwm56d", "example.com"],
    },
  );
});

test("拒绝凭据、IP 字面量、非 HTTPS 协议、其他端口及无效主机名", () => {
  for (const url of [
    "http://example.com/",
    "file:///etc/passwd",
    "data:text/html,hello",
    "https://user:password@example.com/",
    "https://example.com:8443/",
    "https://127.0.0.1/",
    "https://2130706433/",
    "https://0x7f000001/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://example.com$all/",
    "https://*.example.com/",
    "invalid",
  ]) {
    assert.equal(parseSourceUrl(url), undefined, url);
  }
  assert.deepEqual(
    extractSources("没有链接 http://example.com/ https://127.0.0.1/"),
    {
      urls: [],
      hostnames: [],
    },
  );
});

test("正文与原作者评论共同授权，其他作者、机器人和其他任务的评论不扩权", () => {
  const memo = {
    name: "memos/task",
    creator: "users/owner",
    space: "spaces/track",
    content: "https://example.com/",
    visibility: "SPACE",
    state: "NORMAL",
    tags: [],
    parent: "",
    updateTime: "",
  };
  const comment = {
    ...memo,
    name: "memos/comment",
    parent: memo.name,
    content:
      "https://new.example/path https://example.com/ http://invalid.example/",
  };
  assert.deepEqual(
    taskSources(memo, [
      comment,
      { ...comment, creator: "users/bot", content: "https://bot.example/" },
      { ...comment, creator: "users/other", content: "https://other.example/" },
      {
        ...comment,
        parent: "memos/other",
        content: "https://unrelated.example/",
      },
    ]),
    {
      urls: ["https://example.com/", "https://new.example/path"],
      hostnames: ["example.com", "new.example"],
    },
  );
});

test("根域、www 和子域精确区分；URL 参数中的域名不授权", () => {
  const allowed = new Set(["example.com"]);
  assert.equal(
    assertAllowedUrl("https://EXAMPLE.com:443/other", allowed).hostname,
    "example.com",
  );
  for (const url of [
    "https://www.example.com/",
    "https://api.example.com/",
    "https://example.com.attacker.test/",
    "https://attacker.test/?next=https://example.com/",
    "https://example.com./",
    "http://example.com/",
    "https://example.com:444/",
  ]) {
    assert.throws(() => assertAllowedUrl(url, allowed), /主机名授权/);
  }
});
