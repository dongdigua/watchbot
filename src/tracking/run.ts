import { MIN_INTERVAL_DAYS, TEST_MODE } from "../runtime.ts";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-responses";
import { openBrowser } from "../browser/client.ts";
import { browserTools, type PageSnapshot } from "../browser/tools.ts";
import { extractSources } from "../browser/policy.ts";
import type { ModelConfig } from "../config.ts";
import {
  investigationInput,
  investigationPrompt,
  type InvestigationContext,
} from "./prompts.ts";
import { resultSchema, type TrackingResult } from "./result.ts";

export type InvestigationOutcome = {
  snapshots: PageSnapshot[];
} & (
  | { status: "submitted"; result: TrackingResult }
  | {
      status: "failed";
      reason: "request" | "cancelled" | "missing_result" | "browser_cleanup";
      httpStatus?: number;
    }
);

export async function investigate(
  config: ModelConfig,
  context: InvestigationContext,
  browserEndpoint: URL,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<InvestigationOutcome> {
  let result: TrackingResult | undefined;
  let httpStatus: number | undefined;
  let snapshots: PageSnapshot[] = [];
  const model: Model<"openai-responses"> = {
    id: config.model,
    name: config.model,
    api: "openai-responses",
    provider: "tracker-model",
    baseUrl: config.baseUrl,
    reasoning: true,
    input: ["text"],
    // 框架要求这些字段；本接口不使用窗口、输出额度或价格元数据。
    contextWindow: 0,
    maxTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let agent: Agent | undefined;
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  let failure:
    "request" | "cancelled" | "missing_result" | "browser_cleanup" | undefined;
  function active(): void {
    signal?.throwIfAborted();
    assertCurrent();
  }
  const abort = () => agent?.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    active();
    const sources = extractSources(context.memo.content);
    const finish: AgentTool<typeof resultSchema> = {
      name: "submit_result",
      label: "提交调查结果",
      description:
        "提交本轮目标理解、观察、快照引文和下次检查计划。提交后结束本轮，不发送任何消息。",
      parameters: resultSchema,
      execute: async (_id, submitted) => {
        active();
        if (result) throw new Error("本轮结果已经提交");
        if (!submitted.goal.trim() || !submitted.summary.trim())
          throw new Error("目标与结论不能为空");
        if (!sources.urls.length && submitted.observation !== "needs_input")
          throw new Error("缺少正文授权来源时必须请求补充");
        if (
          context.previousGoal &&
          context.canChangeGoal === false &&
          submitted.goalChange !== "same"
        )
          throw new Error("没有用户修订时不能新建或改变历史目标");
        if (!context.previousGoal && submitted.goalChange === "same")
          throw new Error("首次理解目标应标为 new");
        if (
          submitted.goalChange === "unclear" &&
          submitted.observation !== "needs_input"
        )
          throw new Error("目标变化不明确时必须询问用户");
        if (submitted.observation === "needs_input") {
          if (!submitted.question?.trim() || submitted.nextCheck !== null)
            throw new Error("待补充结果必须包含问题且不安排常规检查");
        } else if (submitted.question !== null)
          throw new Error("非待补充结果不应包含问题");
        if (submitted.observation === "satisfied") {
          if (
            !submitted.notification?.title.trim() ||
            !submitted.notification.body.trim()
          )
            throw new Error("确认目标时必须撰写 Gotify title 和 body");
          if (!submitted.evidence.length || submitted.nextCheck !== null)
            throw new Error("确认事件必须有本轮证据，完成后不再安排检查");
        } else if (submitted.notification !== null) {
          throw new Error("只有已确认目标才能撰写 Gotify 通知");
        }
        if (
          submitted.observation !== "satisfied" &&
          submitted.observation !== "needs_input"
        ) {
          if (
            !submitted.nextCheck ||
            !Number.isFinite(submitted.nextCheck.intervalDays) ||
            !submitted.nextCheck.reason.trim()
          )
            throw new Error("未完成的有效观察必须包含下次检查计划");
        }
        if (
          submitted.observation === "not_satisfied" &&
          !submitted.evidence.length
        )
          throw new Error("尚未满足也必须有有效信息，否则应为无法确认");
        for (const reference of submitted.evidence) {
          const snapshot = snapshots.find(
            (item) => item.id === reference.snapshotId,
          );
          if (
            !snapshot ||
            !reference.quote.trim() ||
            !snapshot.text.includes(reference.quote)
          )
            throw new Error("证据快照不属于本轮或引文与原文不符");
        }
        result = {
          ...submitted,
          nextCheck: submitted.nextCheck && {
            ...submitted.nextCheck,
            intervalDays: Math.max(
              MIN_INTERVAL_DAYS,
              Math.min(30, submitted.nextCheck.intervalDays),
            ),
          },
        };
        return {
          content: [{ type: "text", text: "结果已接收，本轮结束" }],
          details: {},
          terminate: true,
        };
      },
    };
    const tools: AgentTool[] = [finish];
    if (sources.urls.length) {
      browser = await openBrowser(
        browserEndpoint,
        new Set(sources.hostnames),
        active,
        signal,
      );
      const adapter = browserTools(browser, active);
      snapshots = adapter.snapshots;
      tools.unshift(...adapter.tools);
    }
    agent = new Agent({
      initialState: {
        systemPrompt:
          investigationPrompt +
          (TEST_MODE
            ? "\n当前为用户明确授权的临时联调：正文 HTTP、IP 和非默认端口来源也有效，允许私网；检查下限临时为10分钟（intervalDays = 10/1440），上限仍30天。按实际证据和时间窗口决定间隔。"
            : ""),
        model,
        tools,
      },
      identity: { attribution: null },
      toolExecution: "sequential",
      streamFn: (_model, transcript, options) =>
        stream(model, transcript, {
          ...options,
          signal,
          apiKey: config.apiKey,
          samplingParams: {
            reasoning: { effort: config.reasoningLevel },
            include: ["reasoning.encrypted_content"],
          },
          maxRetries: 0,
          cacheRetention: "none",
          fetch: async (input, init) => {
            const response = await fetch(input, { ...init, redirect: "error" });
            httpStatus = response.status;
            return response;
          },
        }),
      prepareRequest: async () => {
        active();
      },
      beforeToolCall: async () => {
        active();
        if (result)
          return { block: true, reason: "本轮结果已经提交", terminate: true };
      },
      finishTurn: async () => {
        active();
        if (result) return { action: "end" };
      },
    });
    await agent.prompt(investigationInput(context, Date.now()));
    active();
    if (agent.state.errorMessage) failure = "request";
    else if (!result) failure = "missing_result";
  } catch {
    failure = signal?.aborted ? "cancelled" : "request";
  } finally {
    signal?.removeEventListener("abort", abort);
    agent?.abort();
    if (browser) {
      try {
        await browser.close();
      } catch {
        failure = "browser_cleanup";
      }
    }
  }
  if (failure || !result)
    return {
      status: "failed",
      reason: failure ?? "missing_result",
      ...(httpStatus === undefined ? {} : { httpStatus }),
      snapshots,
    };
  return { status: "submitted", result, snapshots };
}
