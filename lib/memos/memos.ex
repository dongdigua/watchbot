defmodule Watchbot.Memos do
  @moduledoc """
  Memos 笔记。`name` / `creator` / `space` / `parent` 都是完整资源名（如 `memos/x`）。

  正文只在内存中使用；每次同步的整体快照落盘到 `Watchbot.Memos.Store`。
  """

  use GenServer

  alias Watchbot.Agent.Scheduler
  alias Watchbot.Agent.State
  alias Watchbot.Memos.Client
  alias Watchbot.Memos.Store
  alias Watchbot.Memos.Sync
  alias Watchbot.Log

  @type visibility() :: :PRIVATE | :PROTECTED | :PUBLIC | :SPACE
  @type state() :: :NORMAL | :ARCHIVED

  defstruct name: nil,
            creator: nil,
            space: "",
            content: nil,
            visibility: :SPACE,
            state: :NORMAL,
            tags: [],
            parent: "",
            children: [],
            create_time: nil,
            update_time: nil

  @type t() :: %__MODULE__{
          name: String.t(),
          creator: String.t(),
          space: String.t(),
          content: String.t(),
          visibility: visibility(),
          state: state(),
          tags: [String.t()],
          parent: String.t(),
          children: [String.t()],
          create_time: DateTime.t(),
          update_time: DateTime.t()
        }

  @doc "解析 Memos 返回的笔记。"
  @spec from_api(map()) :: t()
  def from_api(map) do
    %__MODULE__{
      name: map["name"],
      creator: map["creator"],
      space: map["space"] || "",
      # Memos 非 Markdown 模式会把纯文本链接存成 https\://，读入时还原以便解析。
      content: String.replace(map["content"], ~r/(https?)\\+:\/\//i, "\\1://"),
      visibility: map["visibility"] |> String.to_existing_atom(),
      state: map["state"] |> String.to_existing_atom(),
      tags: map["tags"] || [],
      parent: map["parent"] || "",
      children: [],
      create_time: datetime(map["createTime"]),
      update_time: datetime(map["updateTime"])
    }
  end

  defp datetime(value) do
    {:ok, datetime, _offset} = DateTime.from_iso8601(value)
    datetime
  end

  def start_link(s), do: GenServer.start_link(__MODULE__, s, name: __MODULE__)

  def get(id), do: GenServer.call(__MODULE__, {:get, id})

  def robot(), do: GenServer.call(__MODULE__, :robot)

  def comment(id, message_id, content),
    do: GenServer.call(__MODULE__, {:comment, id, message_id, content})

  @impl true
  def init(_s), do: {:ok, nil, {:continue, :open}}

  @impl true
  def handle_continue(:open, _s) do
    Store.open()
    client = Client.new(Application.fetch_env!(:watchbot, :memos_url), Application.fetch_env!(:watchbot, :memos_token))
    {:ok, scope} = Client.discover_scope(client)

    Log.log("memos_started", %{robot: scope.robot, spaces: scope.spaces})

    state = %{client: client, scope: scope, failures: 0}
    {:noreply, state, {:continue, :sync}}
  end

  @impl true
  def handle_continue(:sync, state), do: sync(state)

  @impl true
  def handle_info(:sync, state), do: sync(state)

  @impl true
  def handle_call(:robot, _from, state) do
    {:reply, state.scope.robot, state}
  end

  @impl true
  def handle_call({:get, id}, _from, state) do
    reply =
      case read_memo(state, id) do
        {:ok, nil} -> {:ok, :gone}
        {:ok, memo} -> context(state, memo)
        error -> error
      end

    {:reply, reply, state}
  end

  @impl true
  def handle_call({:comment, id, message_id, content}, _from, state) do
    reply =
      case read_memo(state, id) do
        {:ok, nil} -> {:ok, :gone}
        {:ok, memo} -> Client.create_comment(state.client, memo, message_id, content)
        error -> error
      end

    {:reply, reply, state}
  end

  # 403/404 表示任务已不可读，等同 gone；其余错误留给调用方重试。
  defp read_memo(state, id) do
    case Client.get_memo(state.client, state.scope, id) do
      {:ok, memo} -> {:ok, memo}
      {:error, %Client.Error{status: status}} when status in [403, 404] -> {:ok, nil}
      error -> error
    end
  end

  defp context(state, memo) do
    with {:ok, comments} <- Client.list_comments(state.client, memo) do
      {:ok, %{memo: memo, comments: Enum.sort_by(comments, & &1.update_time, DateTime)}}
    end
  end

  defp sync(state) do
    case Sync.sync(state.client, state.scope) do
      {:ok, %{memos: memos, comments: comments, failed_spaces: failed}} ->
        Log.log("synced", %{memos: length(memos), comments: length(comments), failed_spaces: failed})
        dispatch(memos, comments)
        Process.send_after(self(), :sync, Application.fetch_env!(:watchbot, :sync_interval) * 1000)
        {:noreply, %{state | failures: 0}}

      {:error, error} ->
        Log.log("sync_retry", %{failures: state.failures + 1, error: error})
        Process.send_after(self(), :sync, retry_delay(state.failures))
        {:noreply, %{state | failures: state.failures + 1}}
    end
  end

  # 全新 memo 建 agent；已有 memo 比 updated_at 最大值，变新才唤醒。
  # 存盘由 Prompt 构造完提示词后调用 save/2，保证提示词先与旧快照对比。
  defp dispatch(memos, comments) do
    Enum.each(memos, fn memo ->
      children = Enum.filter(comments, &(&1.parent == memo.name))
      fresh = latest(memo, children)

      case Store.get(memo.name) do
        nil ->
          start_agent(memo.name, fresh)

        previous ->
          if DateTime.compare(fresh, latest(previous.memo, previous.comments)) == :gt,
            do: wake(memo.name)
      end
    end)
  end

  # 只比较当前 memo 与用户（原作者）评论；机器人自己的评论不触发更新。
  defp latest(memo, comments) do
    comments = Enum.filter(comments, &(&1.creator == memo.creator))
    Enum.max_by([memo | comments], & &1.update_time, DateTime).update_time
  end

  defp start_agent(id, update_time) do
    Log.log("memos_agent", %{memo: id})
    if Registry.lookup(Watchbot.Agent.Registry, id) == [] do
      State.save(id, %State{wakeup: DateTime.utc_now(), goal: "", memo_update_time: update_time})
      Scheduler.rescan()
    else
      wake(id)
    end
  end

  # 用户改动 memo/评论：标记待 review，激活后唤醒。
  defp wake(id) do
    state = State.get(id)
    State.save(id, %{state | active: true, needs_review: true})

    case Registry.lookup(Watchbot.Agent.Registry, id) do
      [{pid, _}] -> send(pid, :wakeup)
      [] -> Scheduler.rescan()
    end
  end

  def save(memos, comments) do
    children = Enum.group_by(comments, & &1.parent, & &1.name)

    Enum.each(comments, &Store.save(&1.name, &1))

    Enum.each(memos, fn memo ->
      Store.save(memo.name, %{memo | children: Map.get(children, memo.name, [])})
    end)
  end

  # 整轮失败按指数退避重试。
  defp retry_delay(failures),
    do: min(Application.fetch_env!(:watchbot, :sync_interval), 60_000 * Integer.pow(2, min(failures, 6)))
end
