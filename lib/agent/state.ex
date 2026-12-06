defmodule Watchbot.Agent.State do
  # 每个 agent 认领一个 memo, 其 id 与 memo 的 name 相等 (带 memos/ 资源前缀)
  defstruct [:wakeup, :goal, :notes, :memo_update_time, active: true]

  @type t() :: %__MODULE__{
    wakeup: DateTime.t(),
    memo_update_time: DateTime.t(), # most recent updated memo
    goal: String.t(),
    notes: [{String.t(), String.t()}],
    active: bool(),             # archived/deleted/completed，可被重新唤醒
  }

  def open(), do: {:ok, _} = :dets.open_file(__MODULE__, [type: :set])

  @spec list() :: [String.t()]
  def list() do
    :dets.match_object(__MODULE__, {:"$1", :"$2"})
    |> Enum.filter(fn {_k, v} -> v.active end)
    |> Enum.map(fn {k, _v} -> k end)
  end

  @spec get(String.t()) :: t()
  def get(id), do: hd(:dets.lookup(__MODULE__, id)) |> elem(2)

  @spec save(String.t(), t()) :: :ok
  def save(id, state), do: :ok = :dets.insert(__MODULE__, {id, state})
end
