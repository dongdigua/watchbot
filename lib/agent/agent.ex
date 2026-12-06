defmodule Watchbot.Agent do
  alias Watchbot.Agent.Prompt
  alias Watchbot.Agent.State
  alias Watchbot.Agent.Tool

  @spec run(String.t(), State.t()) :: {:ok, State.t()}
  def run(id, state) do
    case Prompt.messages(id) do
      {:ok, messages} ->
        # 新 memo 没有上次 goal，review 无从比较，直接调查。
        if state.goal in [nil, ""] do
          investigate(messages)
        else
          {:ok, review} = review(messages)

          if review.metadata.final_tool.structured_data[:ignore] do
            :ok
          else
            investigate(review.messages)
          end
        end

        {:ok, state}

      # 任务已不可读：停用后让 scheduler 回收 Runner。
      :gone ->
        state = %{state | active: false}
        State.save(id, state)
        Watchbot.Agent.Scheduler.rescan()
        {:ok, state}
    end
  end

  defp review(messages) do
    Alloy.run(nil,
      provider: Application.fetch_env!(:watchbot, :provider),
      system_prompt: Prompt.review_system(),
      tools: [Tool.ReviewChange],
      stop_after_tool: "review_change",
      tool_validation: :schema,
      messages: messages
    )
  end

  defp investigate(messages) do
    Alloy.run(nil,
      provider: Application.fetch_env!(:watchbot, :provider),
      system_prompt: Prompt.investigate_system()
      tools: [Tool.Submit, Tool.Browser],
      stop_after_tool: "submit",
      tool_validation: :schema,
      messages: messages,
      context: %{
        min_interval: "12h"
      }
    )
  end
end
