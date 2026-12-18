defmodule Watchbot.Agent do
  alias Watchbot.Agent.Prompt
  alias Watchbot.Agent.State
  alias Watchbot.Agent.Tool
  alias Watchbot.Agent.Middleware
  alias Watchbot.Log

  def log_context(id) do
    {:ok, messages, _} = Prompt.messages(id)
    Log.log("\n" <> Enum.join(Enum.map(messages, &(&1.content)), "\n---\n"))
  end

  @spec run(String.t(), State.t()) :: :ok
  def run(id, state) do
    case Prompt.messages(id) do
      {:ok, messages, {memo, comments}} ->
        # 构造完提示词后才存盘，保证提示词先与旧快照对比
        Watchbot.Memos.save([memo], comments)
        Log.log("agent_start", %{memo: id, goal: state.goal})

        # 每轮调查独立的浏览器会话，避免并发 agent 踩同一页面。
        {:ok, browser} = Tool.Browser.open(id)

        result =
          try do
            {:ok, result} =
              Alloy.run(nil,
                provider: Application.fetch_env!(:watchbot, :provider),
                system_prompt: Prompt.system(),
                tools: [Tool.Submit | Tool.Browser.tools(browser)],
                stop_after_tool: "submit",
                until_tool: "submit",
                tool_validation: :schema,
                tool_concurrency: 1,
                middleware: [Middleware.Browser],
                context: %{memo: id},
                messages: messages,
                timeout_ms: 15 * 60_000,
                tool_timeout: 10 * 60_000,
                max_turns: 64
              )

            result
          after
            Tool.Browser.close(browser)
          end

        usage = [
          turns: result.turns,
          input_tokens: result.usage.input_tokens,
          cache_read_input_tokens: result.usage.cache_read_input_tokens,
          output_tokens: result.usage.output_tokens,
        ]

        details =
          case result.metadata[:final_tool] do
            %{structured_data: data} ->
              head =
                data
                |> Enum.reject(fn {key, _} -> key in [:goal, :note] end)
                |> Enum.sort_by(&elem(&1, 0))

              head ++ usage ++ [{:goal, data[:goal]}, {:note, data[:note]}]

            _ ->
              [{:result, result} | usage]
          end

        Log.log("agent_stop", details)

      # 任务已不可读：停用后让 scheduler 回收 Runner。
      :gone ->
        Log.log("memo_gone", %{memo: id})
        State.save(id, %{state | active: false})
        Watchbot.Agent.Scheduler.rescan()
    end
  end
end
