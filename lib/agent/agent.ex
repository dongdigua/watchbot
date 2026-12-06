defmodule Watchbot.Agent do
  alias Watchbot.Agent.State

  @spec run(String.t(), State.t()) :: {:ok, State.t()} | {:error, term()}
  def run(id, state) do
    case Watchbot.Agent.Prompt.messages(id) do
      {:ok, messages} ->
        {:ok, _} =
          Alloy.run(nil,
            # provider: provider,
            system_prompt: Watchbot.Agent.Prompt.system(),
            tools: [
              Watchbot.Agent.Tool.Submit,
              Watchbot.Agent.Tool.ReviewChange,
            ],
            stop_after_tool: "submit",
            messages: messages,
            context: %{
              min_interval: "12h"
            }
          )

        {:ok, state}

      :gone ->
        state = %{state | active: false}
        Watchbot.Agent.State.save(id, state)
        Watchbot.Agent.Scheduler.rescan()
        {:ok, state}
    end
  end
end
