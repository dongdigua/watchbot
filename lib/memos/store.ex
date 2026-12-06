defmodule Watchbot.Memos.Store do
  @moduledoc """
  Memos 存盘：每行以 memo name 为键、`%Watchbot.Memos{}` 为值；
  有评论的 memo 在 `children` 里放评论的 name。
  """

  alias Watchbot.Memos

  @spec open() :: :ok
  def open() do
    {:ok, _} = :dets.open_file(__MODULE__, type: :set, file: ~c"#{Application.fetch_env!(:watchbot, :storage_dir)}/#{__MODULE__}")
    :ok
  end

  @spec get_one(String.t()) :: Memos.t() | nil
  def get_one(name) do
    case :dets.lookup(__MODULE__, name) do
      [{^name, memo}] -> memo
      [] -> nil
    end
  end

  @spec get(String.t()) ::
          %{memo: Memos.t(), comments: [Memos.t()]} | nil
  def get(name) do
    case get_one(name) do
      nil -> nil
      memo -> %{memo: memo, comments: Enum.map(memo.children, &get_one/1)}
    end
  end

  @doc "save a memo or comment"
  @spec save(String.t(), Memos.t()) :: :ok
  def save(name, memo) do
    :dets.insert(__MODULE__, {name, memo})
  end
end
