defmodule Watchbot.Agent.State do
  # 每个 agent 认领一个 memo, 其 id 与 memo 的 name 相等 (带 memos/ 资源前缀)
  defstruct [:wakeup, :goal, :notes, :memo_update_time, active: true, needs_review: false]

  @type t() :: %__MODULE__{
    wakeup: DateTime.t(),
    memo_update_time: DateTime.t(), # most recent updated memo
    goal: String.t(),
    notes: [{{String.t(), DateTime.t()}, String.t()}], # {{comment_id, time}, text}
    active: bool(),             # archived/deleted/completed，可被重新唤醒
    needs_review: bool(),       # 用户改过 memo/评论，下一轮先走 review
  }

  def open(), do: {:ok, _} = :dets.open_file(__MODULE__, type: :set, file: ~c"#{Application.fetch_env!(:watchbot, :storage_dir)}/#{__MODULE__}")

  @spec list() :: [String.t()]
  def list() do
    :dets.match_object(__MODULE__, {:"$1", :"$2"})
    |> Enum.filter(fn {_k, v} -> v.active end)
    |> Enum.map(fn {k, _v} -> k end)
  end

  @spec get(String.t()) :: t()
  def get(id), do: hd(:dets.lookup(__MODULE__, id)) |> elem(1)

  @spec save(String.t(), t()) :: :ok
  def save(id, state), do: :ok = :dets.insert(__MODULE__, {id, state})
end
