import { isIP } from "node:net";
import { TEST_MODE } from "../config.ts";
import type { Memo } from "../memos/client.ts";

export function parseSourceUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    const protocol = TEST_MODE ? ["http:", "https:"] : ["https:"];
    if (
      protocol.includes(url.protocol) &&
      !url.username &&
      !url.password &&
      (TEST_MODE ||
        (!url.port &&
          !isIP(url.hostname.replace(/^\[|\]$/g, "")) &&
          /^[a-z0-9.-]+$/.test(url.hostname)))
    )
      return url;
  } catch {
    return;
  }
}

const trailingPunctuation = /[.,;:!?，。；：！？、）】》〉」』]+$/u;

export function extractSources(body: string): {
  urls: string[];
  hostnames: string[];
} {
  const urls = new Set<string>();
  for (const match of body.matchAll(/https?:\/\/[^\s<>"'`“”‘’]+/giu)) {
    let candidate = match[0];
    let previous: string;
    do {
      previous = candidate;
      candidate = candidate.replace(trailingPunctuation, "");
      for (const [open, close] of [
        ["(", ")"],
        ["[", "]"],
        ["{", "}"],
      ])
        if (
          candidate.endsWith(close) &&
          candidate.split(close).length > candidate.split(open).length
        )
          candidate = candidate.slice(0, -1);
    } while (candidate !== previous);
    const url = parseSourceUrl(candidate);
    if (url) urls.add(url.href);
  }
  return {
    urls: [...urls],
    hostnames: [...new Set([...urls].map((value) => new URL(value).hostname))],
  };
}

/** 只有原作者对当前笔记的评论能补充目标与授权；其他账户和机器人评论不参与。 */
export function authorComments(memo: Memo, comments: Memo[] = []): Memo[] {
  return comments.filter(
    (comment) =>
      comment.creator === memo.creator && comment.parent === memo.name,
  );
}

export function taskSources(memo: Memo, comments: Memo[] = []) {
  return extractSources(
    [
      memo.content,
      ...authorComments(memo, comments).map((comment) => comment.content),
    ].join("\n"),
  );
}

export function assertAllowedUrl(
  value: string,
  hostnames: ReadonlySet<string>,
): URL {
  const url = parseSourceUrl(value);
  if (!url || !hostnames.has(url.hostname))
    throw new Error("浏览 URL 不符合当前任务的 HTTPS 主机名授权");
  return url;
}
