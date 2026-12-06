defmodule Watchbot.Agent.Runner do
  use GenServer
  require Logger

  def start_link(id) do
    GenServer.start_link(__MODULE__, id, name: {:via, Registry, {Watchbot.Agent.Registry, id}})
  end

  @impl true
  def init(id) do
    Process.send_after(self(), :wakeup, delay(id))
    {:ok, id}
  end

  @impl true
  def handle_info(:wakeup, id) do
    Logger.info("runner wakeup #{id}")
    state = Watchbot.Agent.State.get(id)
    {:ok, state} = Watchbot.Agent.run(id, state)
    Watchbot.Agent.State.save(id, state)
    Process.send_after(self(), :wakeup, delay(id))
    {:noreply, id}
  end

  defp delay(id), do: max(0, DateTime.diff(Watchbot.Agent.State.get(id).wakeup, DateTime.utc_now(), :millisecond))
end
