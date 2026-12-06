defmodule Watchbot.Agent.Runner do
  use GenServer
  alias Watchbot.Agent.State

  def start_link(id) do
    GenServer.start_link(__MODULE__, id, name: {:via, Registry, {Watchbot.Agent.Registry, id}})
  end

  @impl true
  def init(id) do
    {:ok, {id, schedule(id)}}
  end

  @impl true
  def handle_info(:wakeup, {id, timer}) do
    # 外部唤醒（memos 检测到更新）会与已排的定时器撞车，先取消。
    if timer, do: Process.cancel_timer(timer)

    case State.get(id) do
      # 等 memos 把 active 改回来再唤醒。
      %{active: false} ->
        {:noreply, {id, nil}}

      state ->
        Watchbot.Agent.run(id, state)
        {:noreply, {id, schedule(id)}}
    end
  end

  defp schedule(id), do: Process.send_after(self(), :wakeup, delay(id))

  defp delay(id) do
    max(0, DateTime.diff(State.get(id).wakeup, DateTime.utc_now(), :millisecond))
  end
end
