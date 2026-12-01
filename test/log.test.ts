import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

const script = (moduleUrl: string) => `import assert from 'node:assert/strict';
const output = [];
console.log = (line) => output.push(line);
const { log } = await import(${JSON.stringify(moduleUrl)});
log("model_output", { content: [{ type: "text", text: "见 https://private.example/path" }] });
assert.ok(!output.join("\\n").includes("private.example"), output.join("\\n"));`;

for (const configured of [
  "https://private.example/v1",
  "HTTPS://private.example/v1",
  " https://private.example/v1",
])
  test(`日志脱敏覆盖规范化后的服务地址：${JSON.stringify(configured)}`, async () => {
    await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        script(new URL("../src/log.js", import.meta.url).href),
      ],
      { env: { PATH: process.env.PATH, OPENAI_BASE_URL: configured } },
    );
  });
