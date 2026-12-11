defmodule Watchbot.Agent do
  alias Watchbot.Agent.Prompt
  alias Watchbot.Agent.State
  alias Watchbot.Agent.Tool
  alias Watchbot.Agent.Middleware
  alias Watchbot.Log

  @spec run(String.t(), State.t()) :: :ok
  def run(id, state) do
    case Prompt.messages(id) do
      {:ok, messages} ->

        # Log.log("\n" <> Enum.join(Enum.map(messages, fn x -> inspect(x.content) end), "\n---\n"))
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

        usage =
          Map.take(result.usage, [:input_tokens, :cache_read_input_tokens, :output_tokens])
          |> Map.put(:turns, result.turns)

        details =
          case result.metadata[:final_tool] do
            # note 较长，排到最后；map ≤ 32 键时打印保持插入顺序。
            %{structured_data: data} ->
              data
              |> Map.drop([:note])
              |> Map.merge(usage)
              |> Map.merge(Map.take(data, [:note]))

            _ ->
              Map.merge(%{result: result}, usage)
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
