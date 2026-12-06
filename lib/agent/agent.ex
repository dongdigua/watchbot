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

        Log.log("\n" <> Enum.join(Enum.map(messages, fn x -> inspect(x.content) end), "\n---\n"))
        Log.log("agent_start", %{memo: id, goal: state.goal})

        # 只有用户改过（needs_review）才先 review；定时到点直接调查。
        {:ok, result} = Alloy.run(nil,
          provider: Application.fetch_env!(:watchbot, :provider),
          system_prompt: Prompt.system(),
          tools: [Tool.Submit | Tool.Browser.tools()],
          stop_after_tool: "submit",
          until_tool: "submit",
          tool_validation: :schema,
          middleware: [Middleware.Browser],
          context: %{memo: id},
          messages: messages
        )

        tool_result =
          case result.metadata[:final_tool] do
            %{structured_data: data} -> data
            _ -> {nil, nil}
          end

        Log.log("agent_stop", tool_result)

      # 任务已不可读：停用后让 scheduler 回收 Runner。
      :gone ->
        Log.log("memo_gone", %{memo: id})
        State.save(id, %{state | active: false})
        Watchbot.Agent.Scheduler.rescan()
    end
  end
end
