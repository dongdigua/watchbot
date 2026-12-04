import parseDuration from "parse-duration";
import type { Memo } from "./memos/client.ts";
import { authorComments } from "./browser/policy.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MIN_INTERVAL = "12h";

export function minimumInterval(memo: Memo, comments: Memo[] = []): string {
  const inputs = [memo, ...authorComments(memo, comments)].sort(
    (a, b) =>
      (Date.parse(a.updateTime) || 0) - (Date.parse(b.updateTime) || 0) ||
      a.name.localeCompare(b.name),
  );
  let minimum = DEFAULT_MIN_INTERVAL;
  for (const input of inputs)
    for (const match of input.content.matchAll(
      /\bmin_interval\(([^()"'`\r\n]+)\)/g,
    )) {
      const value = match[1];
      const milliseconds = value.length > 100 ? null : parseDuration(value);
      if (
        milliseconds !== null &&
        milliseconds >= 1 &&
        milliseconds <= 30 * DAY_MS
      )
        minimum = value;
    }
  return minimum;
}

export interface CheckPlan {
  at: string;
  reason: string;
}

// 无时区时 Date.parse 按服务器本地时区解释，容器多为 UTC，会静默偏 8 小时。
const ZONE_SUFFIX = /(?:Z|[+-]\d{2}:\d{2})$/;

export function normalizeCheckPlan(
  plan: CheckPlan,
  now: number,
  minInterval = DEFAULT_MIN_INTERVAL,
): CheckPlan {
  const at =
    typeof plan.at === "string" &&
    plan.at.length <= 100 &&
    ZONE_SUFFIX.test(plan.at)
      ? Date.parse(plan.at)
      : NaN;
  if (!Number.isFinite(at) || !plan.reason.trim())
    throw new Error("模型检查计划必须包含有效时间及原因");
  const minimum = now + Math.round(parseDuration(minInterval)!);
  const maximum = now + 30 * DAY_MS;
  const due = Math.min(maximum, Math.max(minimum, at));
  return due === at ? plan : { ...plan, at: new Date(due).toISOString() };
}

export function nextCheckAt(
  plan: CheckPlan,
  now: number,
  minInterval = DEFAULT_MIN_INTERVAL,
): number {
  return Date.parse(normalizeCheckPlan(plan, now, minInterval).at);
}
