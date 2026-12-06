defmodule Watchbot.Memos.Client do
  @moduledoc """
  Memos API 客户端：发现 Space、拉取任务与评论、发布评论。
  """

  alias Watchbot.Memos

  defmodule Scope do
    @moduledoc "机器人所在的全部 Space，启动时发现一次。"

    @enforce_keys [:robot, :spaces]
    defstruct [:robot, :spaces]

    @type t() :: %__MODULE__{robot: String.t(), spaces: [String.t()]}
  end

  defmodule Error do
    @moduledoc """
    Memos 请求失败。`status` 为空表示没拿到 HTTP 响应（网络层失败）。
    `request` 只记录方法和路径，不带地址与凭据。
    """

    defexception [:status, :request, :message]

    @type t() :: %__MODULE__{
            status: pos_integer() | nil,
            request: String.t() | nil,
            message: String.t()
          }

    @impl true
    def exception(opts) do
      status = Keyword.get(opts, :status)
      request = Keyword.get(opts, :request)
      detail = Keyword.get(opts, :detail, "")

      message =
        if status,
          do: "Memos 请求失败（HTTP #{status}）",
          else: "Memos 请求失败#{if detail != "", do: "：" <> detail, else: ""}"

      %__MODULE__{status: status, request: request, message: message}
    end
  end

  @enforce_keys [:base, :token]
  defstruct [:base, :token]

  @type t() :: %__MODULE__{base: String.t(), token: String.t()}

  @doc "校验连接配置：只接受 http(s)、无凭据/查询/碎片的 base 与无换行的 token。"
  @spec new(String.t(), String.t()) :: t()
  def new(base, token) when is_binary(base) and is_binary(token) do
    uri = URI.parse(base)

    valid? =
      uri.scheme in ["http", "https"] and uri.host not in [nil, ""] and
        is_nil(uri.userinfo) and is_nil(uri.query) and is_nil(uri.fragment) and
        token != "" and not String.contains?(token, ["\r", "\n"])

    unless valid?, do: raise(ArgumentError, "Memos 连接配置无效")
    %__MODULE__{base: URI.to_string(uri), token: token}
  end

  @doc "启动时发现一次：机器人以 Space User 身份加入的全部 Space。"
  @spec discover_scope(t()) :: {:ok, Scope.t()} | {:error, Error.t()}
  def discover_scope(%__MODULE__{} = client) do
    run(fn ->
      user = client |> get("auth/me") |> Map.get("user")
      robot = user["name"]

      if user["role"] != "USER" or user["state"] != "NORMAL",
        do: raise(Error, detail: "Memos 机器人必须是正常的普通账户")

      # currentUserRole 就是机器人自己在该 Space 的角色，无需再拉成员表核对身份。
      spaces =
        client
        |> list("spaces", "spaces")
        |> Enum.filter(&(&1["currentUserRole"] == "USER"))
        |> Enum.map(& &1["name"])
        |> Enum.sort()

      if spaces == [],
        do: raise(Error, detail: "机器人没有以 Space User 身份加入任何 Space，无法追踪")

      %Scope{robot: robot, spaces: spaces}
    end)
  end

  @doc """
  列出一个 Space 内的有效顶层 memo，分页不完整或接口失败都返回错误。
  调用方逐 Space 处理，故障只影响该 Space。
  """
  @spec list_memos(t(), Scope.t(), String.t()) :: {:ok, [Memos.t()]} | {:error, Error.t()}
  def list_memos(%__MODULE__{} = client, %Scope{} = scope, space) do
    run(fn ->
      client
      |> list("memos", "memos", filter(~s(space == "#{space}" && parent == null)))
      |> Enum.map(&Memos.from_api/1)
      |> Enum.filter(&tracked?(&1, %Scope{robot: scope.robot, spaces: [space]}))
    end)
  end

  @doc "重读单个顶层 memo；不在追踪范围内返回 nil。"
  @spec get_memo(t(), Scope.t(), String.t()) :: {:ok, Memos.t() | nil} | {:error, Error.t()}
  def get_memo(%__MODULE__{} = client, %Scope{} = scope, name) do
    run(fn ->
      memo = client |> get(name) |> Memos.from_api()
      if tracked?(memo, scope), do: memo
    end)
  end

  @doc "列出一个顶层 memo 的全部评论。"
  @spec list_comments(t(), Memos.t()) :: {:ok, [Memos.t()]} | {:error, Error.t()}
  def list_comments(%__MODULE__{} = client, %Memos{} = memo) do
    run(fn ->
      client
      |> list("memos", "memos", filter(~s(parent == "#{memo.name}")))
      |> Enum.map(&Memos.from_api/1)
    end)
  end

  @doc """
  发布评论，`message_id` 由调用方生成以保证重试幂等：同一 id 再次提交（HTTP 409）视为已发布。
  格式为 `bot-<32 位 hex>`：共 36 字符，刚好是 Memos 的 `memoId` 上限。
  """
  @spec create_comment(t(), Memos.t(), String.t(), String.t()) ::
          {:ok, Memos.t()} | {:error, Error.t()}
  def create_comment(%__MODULE__{} = client, %Memos{} = memo, message_id, content) do
    run(fn ->
      body = %{
        content: content,
        space: memo.space,
        visibility: to_string(memo.visibility),
        parent: memo.name
      }

      try do
        request(client, :post, "memos", [memoId: message_id], body)
      rescue
        error in Error -> if error.status != 409, do: reraise(error, __STACKTRACE__)
      end

      client |> get("memos/#{message_id}") |> Memos.from_api()
    end)
  end

  defp tracked?(%Memos{} = memo, scope) do
    memo.space in scope.spaces and memo.creator != scope.robot and memo.state == :NORMAL and
      memo.visibility in [:SPACE, :PROTECTED, :PUBLIC] and memo.parent == ""
  end

  defp filter(condition), do: [filter: condition, state: "NORMAL", orderBy: "name asc"]

  defp get(client, path, params \\ []), do: request(client, :get, path, params)

  defp request(client, method, path, params, json \\ nil) do
    label = "#{method |> to_string() |> String.upcase()} api/#{path}"

    req =
      Req.new(
        base_url: client.base,
        auth: {:bearer, client.token},
        redirect: false,
        url: "api/#{path}",
        params: params,
        method: method
      )

    req = if json, do: Req.merge(req, json: json), else: req

    case Req.request(req) do
      {:ok, %{status: status} = response} when status in 200..299 ->
        object(response.body)

      {:ok, %{status: status}} ->
        raise Error, status: status, request: label

      # 只取传输失败的原因文本，不附带地址和凭据。
      {:error, exception} ->
        raise Error, detail: Exception.message(exception), request: label
    end
  end

  defp list(client, path, field, params \\ []) do
    collect(client, path, field, params, "", MapSet.new(), [])
  end

  defp collect(client, path, field, params, page_token, seen, pages) do
    page = get(client, path, [pageSize: 100, pageToken: page_token] ++ params)

    values =
      case page[field] || [] do
        values when is_list(values) -> values
        _ -> raise(Error, detail: "Memos 分页内容无效")
      end

    next_token = text!(page["nextPageToken"] || "")

    cond do
      next_token == "" ->
        [values | pages] |> Enum.reverse() |> List.flatten()

      MapSet.member?(seen, next_token) ->
        raise(Error, detail: "Memos 分页游标重复，未完成同步")

      true ->
        collect(client, path, field, params, next_token, MapSet.put(seen, next_token), [values | pages])
    end
  end

  defp object(value) when is_map(value), do: value
  defp object(_value), do: raise(Error, detail: "Memos 响应格式无效")

  defp text!(value) when is_binary(value), do: value
  defp text!(_value), do: raise(Error, detail: "Memos 响应字段无效")

  defp run(fun) do
    {:ok, fun.()}
  rescue
    error in Error -> {:error, error}
  end
end
