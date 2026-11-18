import { isIP } from "node:net";
import { TEST_MODE } from "../runtime.ts";
import type { Memo } from "../memos/client.ts";

export function parseSourceUrl(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (
    !(TEST_MODE
      ? ["http:", "https:"].includes(url.protocol)
      : url.protocol === "https:") ||
    url.username ||
    url.password ||
    (!TEST_MODE &&
      (url.port ||
        isIP(url.hostname.replace(/^\[|\]$/g, "")) ||
        !/^[a-z0-9.-]+$/.test(url.hostname)))
  ) {
    return;
  }
  return url;
}

export function extractSources(body: string): {
  urls: string[];
  hostnames: string[];
} {
  const urls = new Set<string>();
  for (const match of body.matchAll(/https?:\/\/[^\s<>"'`“”‘’]+/giu)) {
    let candidate = match[0].replace(
      /[.,;:!?，。；：！？、）】》〉」』]+$/gu,
      "",
    );
    let previous: string;
    do {
      previous = candidate;
      for (const [open, close] of [
        ["(", ")"],
        ["[", "]"],
        ["{", "}"],
      ]) {
        if (
          candidate.endsWith(close) &&
          candidate.split(close).length > candidate.split(open).length
        ) {
          candidate = candidate.slice(0, -1);
        }
      }
      candidate = candidate.replace(
        /[.,;:!?，。；：！？、）】》〉」』]+$/gu,
        "",
      );
    } while (candidate !== previous);
    const url = parseSourceUrl(candidate);
    if (url) urls.add(url.href);
  }
  return {
    urls: [...urls],
    hostnames: [...new Set([...urls].map((value) => new URL(value).hostname))],
  };
}

export function taskSources(memo: Memo, comments: Memo[] = []) {
  return extractSources(
    [
      memo.content,
      ...comments
        .filter(
          (comment) =>
            comment.creator === memo.creator && comment.parent === memo.name,
        )
        .map((comment) => comment.content),
    ].join("\n"),
  );
}

export function assertAllowedUrl(
  value: string,
  hostnames: ReadonlySet<string>,
): URL {
  const url = parseSourceUrl(value);
  if (!url || !hostnames.has(url.hostname)) {
    throw new Error("浏览 URL 不符合当前任务的 HTTPS 主机名授权");
  }
  return url;
}
