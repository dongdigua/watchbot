import { MIN_INTERVAL_DAYS, TEST_MODE } from "../runtime.ts";
import {
  Agent,
  type AgentTool,
  type AgentToolResult,
} from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-responses";
import { openBrowser } from "../browser/client.ts";
import { browserTools, type PageSnapshot } from "../browser/tools.ts";
import { taskSources } from "../browser/policy.ts";
import type { ModelConfig } from "../config.ts";
import {
  investigationInput,
  investigationPrompt,
  type InvestigationContext,
} from "./prompts.ts";
import { resultSchema, validateResult, type TrackingResult } from "./result.ts";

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
  onLog?: (event: string, details: Record<string, unknown>) => void,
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
    const sources = taskSources(context.memo, context.comments);
    const finish: AgentTool<typeof resultSchema> = {
      name: "submit_result",
      label: "提交调查结果",
      description:
        "提交本轮目标理解、观察、快照引文和下次检查计划。提交后结束本轮，不发送任何消息。",
      parameters: resultSchema,
      execute: async (_id, submitted) => {
        active();
        if (result) throw new Error("本轮结果已经提交");
        if (!sources.urls.length && submitted.observation !== "needs_input")
          throw new Error("缺少正文或评论授权来源时必须请求补充");
        validateResult(
          submitted,
          snapshots,
          context.previousGoal,
          context.canChangeGoal ?? true,
        );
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
      const adapter = browserTools(browser);
      snapshots = adapter.snapshots;
      tools.unshift(...adapter.tools);
    }
    agent = new Agent({
      initialState: {
        systemPrompt:
          investigationPrompt +
          (TEST_MODE
            ? "\n当前为用户明确授权的临时联调：正文和原作者评论中的 HTTP、IP 和非默认端口来源也有效，允许私网；检查下限临时为10分钟（intervalDays = 10/1440），上限仍30天。按实际证据和时间窗口决定间隔。"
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
    if (onLog)
      agent.subscribe((event) => {
        if (
          event.type === "tool_execution_end" &&
          event.toolName === "submit_result"
        ) {
          const submission = event.result as AgentToolResult<unknown>;
          onLog("result_submission", {
            status: event.isError ? "rejected" : "accepted",
            ...(event.isError
              ? {
                  reason: submission.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text)
                    .join("\n"),
                }
              : {}),
          });
          return;
        }
        if (event.type !== "message_end" || event.message.role !== "assistant")
          return;
        const content: Record<string, unknown>[] = [];
        for (const block of event.message.content) {
          if (block.type === "text")
            content.push({ type: "text", text: block.text });
          else if (block.type === "toolCall" && block.name !== "submit_result")
            content.push({
              type: "toolCall",
              name: block.name,
              arguments: block.arguments,
            });
        }
        if (content.length) onLog("model_output", { content });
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
