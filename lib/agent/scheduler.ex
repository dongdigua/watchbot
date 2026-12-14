defmodule Watchbot.Agent.Scheduler do
  # 启动时，对于每个已保存的 agent，都启动一个 Runner（sleep）
  # agent 会在调用完最后一个工具后再次保存状态，此时进程不退出，继续 sleep 等待
  # 新 agent 由 memos 那边发来信号量触发重新扫描 ets，以尽量保证 single point of truth
  # agent 被删（or inactive？）就杀杀杀

  use GenServer

  alias Watchbot.Log

  def start_link(s), do: GenServer.start_link(__MODULE__, s, name: __MODULE__)

  @impl true
  def init(s) do
    {:ok, s, {:continue, :open}}
  end

  @impl true
  def handle_continue(:open, s) do
    Watchbot.Agent.State.open()
    {:noreply, scan(s)}
  end

  @impl true
  def handle_cast(:rescan, s), do: {:noreply, scan(s)}

  # 新 memos 先跑一遍 agent，生成需要的东西后，再存盘触发 rescan
  def rescan(), do: GenServer.cast(__MODULE__, :rescan)

  defp scan(s) do
    ids = Watchbot.Agent.State.list()
    Log.log("scheduler_scan", %{agents: ids})
    Enum.each(ids, &start_agent/1)
    running = Registry.select(Watchbot.Agent.Registry, [{{:"$1", :_, :_}, [], [:"$1"]}])
    for id <- running, id not in ids do
      [{pid, _}] = Registry.lookup(Watchbot.Agent.Registry, id)
      DynamicSupervisor.terminate_child(Watchbot.Agent.Supervisor, pid)
    end
    s
  end

  defp start_agent(id) do
    case DynamicSupervisor.start_child(Watchbot.Agent.Supervisor, {Watchbot.Agent.Runner, id}) do
      {:ok, _} ->
        Log.log("runner_start", %{memo: id, wakeup: Watchbot.Agent.State.get(id).wakeup})
        :ok
      {:error, {:already_started, _}} -> :ok
    end
  end
end
