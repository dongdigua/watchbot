import { stripVTControlCharacters } from "node:util";

const privateLogValues = [
  "MEMOS_URL",
  "MEMOS_API_KEY",
  "GOTIFY_URL",
  "GOTIFY_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_KEY",
  "LIGHTPANDA_MCP_URL",
]
  .flatMap((name) => {
    const value = process.env[name];
    if (!value) return [];
    try {
      if (name.endsWith("URL")) {
        const url = new URL(value);
        if (["http:", "https:"].includes(url.protocol))
          return [value, url.origin];
      }
    } catch {
      // 配置错误由启动校验报告。
    }
    return [value];
  })
  .sort((a, b) => b.length - a.length);

function redact(text: string): string {
  return privateLogValues.reduce(
    (value, secret) => value.replaceAll(secret, "[REDACTED]"),
    text,
  );
}

function formatValue(value: unknown): string {
  const text =
    typeof value === "string"
      ? redact(value)
      : JSON.stringify(value, (_key, item: unknown) =>
          typeof item === "string" ? redact(item) : item,
        );
  return stripVTControlCharacters(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replaceAll("\n", "\n    ");
}

export function log(
  event: string,
  details: Record<string, unknown> = {},
): void {
  const fields = Object.entries(details).filter(
    ([, value]) => value !== undefined,
  );
  const summary = fields
    .filter(([, value]) => value === null || typeof value !== "object")
    .map(
      ([key, value]) =>
        `${key}=${JSON.stringify(typeof value === "string" ? redact(value) : value)}`,
    )
    .join(" ");
  const expanded = fields.flatMap(([key, value]) => {
    if (value === null || typeof value !== "object") return [];
    if (key === "content" && Array.isArray(value))
      return value.map((block) =>
        block.type === "text"
          ? `  text: ${formatValue(block.text)}`
          : `  tool ${block.name} ${formatValue(block.arguments)}`,
      );
    return Object.entries(value).map(
      ([name, item]) => `  ${key}.${name}: ${formatValue(item)}`,
    );
  });
  const message = [
    `${new Date().toISOString()} ${event}${summary ? ` ${summary}` : ""}`,
    ...expanded,
  ]
    .join("\n")
    .split("\n")
    .filter((line) => line.trim())
    .join("\n");
  console.log(redact(message));
}
