defmodule Watchbot.Memos.Sync do
  @moduledoc """
  每小时同步：逐 Space 拉取顶层 memo 与其评论，结果只留在内存。

  只有全部 Space 都失败才算整轮失败；部分失败不影响其他 Space，
  失败的 Space 由调用方保留上一轮数据、下轮重试。
  """

  alias Watchbot.Memos
  alias Watchbot.Memos.Client

  @type result() :: %{
          memos: [Memos.t()],
          comments: [Memos.t()],
          failed_spaces: [String.t()]
        }

  @spec sync(Client.t(), Client.Scope.t()) :: {:ok, result()} | {:error, Client.Error.t()}
  def sync(%Client{} = client, %Client.Scope{} = scope) do
    results = Enum.map(scope.spaces, &{&1, sync_space(client, scope, &1)})
    failed = for {space, {:error, error}} <- results, do: {space, error}

    if length(failed) == length(scope.spaces) do
      {:error, failed |> hd() |> elem(1)}
    else
      {:ok,
       %{
         memos: for({_, {:ok, {memos, _}}} <- results, memo <- memos, do: memo),
         comments: for({_, {:ok, {_, comments}}} <- results, comment <- comments, do: comment),
         failed_spaces: Enum.map(failed, &elem(&1, 0))
       }}
    end
  end

  defp sync_space(client, scope, space) do
    with {:ok, memos} <- Client.list_memos(client, scope, space),
         {:ok, comments} <- comments(client, scope, memos) do
      {:ok, {memos, comments}}
    end
  end

  # 任一评论列表不完整就让这个 Space 整体失败，避免用半份评论判断更新。
  defp comments(client, _scope, memos) do
    memos
    |> Enum.reduce_while({:ok, []}, fn memo, {:ok, pages} ->
      case Client.list_comments(client, memo) do
        {:ok, comments} -> {:cont, {:ok, [comments | pages]}}
        {:error, error} -> {:halt, {:error, error}}
      end
    end)
    |> case do
      {:ok, pages} -> {:ok, pages |> Enum.reverse() |> List.flatten()}
      error -> error
    end
  end
end
