import { serviceEndpoint } from "../config.ts";

export interface TrackingScope {
  space: string;
  author: string;
  robot: string;
}

export interface Memo {
  name: string;
  creator: string;
  space: string;
  content: string;
  visibility: string;
  state: string;
  tags: string[];
  parent: string;
  updateTime: string;
}

export class MemosError extends Error {
  readonly status: number | undefined;
  readonly request: string | undefined;

  constructor(status?: number, detail?: string, request?: string) {
    super(
      status
        ? `Memos 请求失败（HTTP ${status}）`
        : `Memos 请求失败${detail ? `：${detail}` : ""}`,
    );
    this.status = status;
    this.request = request;
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Memos 响应格式无效");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Memos 响应字段无效");
  return value;
}

function resource(value: unknown, kind: "spaces" | "users" | "memos"): string {
  const name = text(value);
  if (!new RegExp(`^${kind}/[a-zA-Z0-9_.@-]+$`).test(name)) {
    throw new Error("Memos 资源标识无效");
  }
  return name;
}

function readMemo(value: unknown): Memo {
  const memo = object(value);
  const tags = memo.tags ?? [];
  if (!Array.isArray(tags)) throw new Error("Memos 标签格式无效");
  return {
    name: resource(memo.name, "memos"),
    creator: resource(memo.creator, "users"),
    space:
      memo.space === undefined || memo.space === ""
        ? ""
        : resource(memo.space, "spaces"),
    // Memos 非 Markdown 模式会把纯文本链接存成 https\://，读入时还原以便解析。
    content: text(memo.content).replace(/(https?)\\+:\/\//gi, "$1://"),
    visibility: text(memo.visibility),
    state: text(memo.state),
    tags: tags.map(text),
    parent:
      memo.parent === undefined || memo.parent === ""
        ? ""
        : resource(memo.parent, "memos"),
    updateTime: text(memo.updateTime ?? ""),
  };
}

export function isTrackingMemo(memo: Memo, scope: TrackingScope): boolean {
  return (
    memo.space === scope.space &&
    memo.creator === scope.author &&
    memo.state === "NORMAL" &&
    ["SPACE", "PROTECTED", "PUBLIC"].includes(memo.visibility) &&
    !memo.parent
  );
}

export class MemosClient {
  #base: URL;
  #token: string;

  constructor(base: string, token: string) {
    this.#base = serviceEndpoint(base, token, "Memos");
    this.#token = token;
  }

  async #get(
    path: string,
    query: Record<string, string> = {},
    signal?: AbortSignal,
    write?: { method: "POST" | "PATCH"; body: Record<string, unknown> },
  ): Promise<Record<string, unknown>> {
    const request = `${write?.method ?? "GET"} api/${path}`;
    const url = new URL(`api/${path}`, this.#base);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.#token}`,
          ...(write ? { "Content-Type": "application/json" } : {}),
        },
        ...(write
          ? { method: write.method, body: JSON.stringify(write.body) }
          : {}),
        redirect: "error",
        signal,
      });
    } catch (error) {
      signal?.throwIfAborted();
      // fetch 只报 "fetch failed"，真实原因在 cause；只取原因文本，不附带地址和凭据。
      const cause = error instanceof Error ? error.cause : undefined;
      throw new MemosError(
        undefined,
        cause instanceof Error ? cause.message : "",
        request,
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new MemosError(response.status, undefined, request);
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      signal?.throwIfAborted();
      throw new Error("Memos 响应不是有效 JSON");
    }
    return object(value);
  }

  async #list(
    path: string,
    field: string,
    query: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    const seen = new Set<string>();
    let pageToken = "";
    do {
      const page = await this.#get(
        path,
        { ...query, pageSize: "100", pageToken },
        signal,
      );
      const values = page[field] ?? [];
      if (!Array.isArray(values)) throw new Error("Memos 分页内容无效");
      items.push(...values);
      pageToken = text(page.nextPageToken ?? "");
      if (pageToken && seen.has(pageToken)) {
        throw new Error("Memos 分页游标重复，未完成同步");
      }
      seen.add(pageToken);
    } while (pageToken);
    return items;
  }

  async discoverScope(signal?: AbortSignal): Promise<TrackingScope> {
    const me = object((await this.#get("auth/me", {}, signal)).user);
    const robot = resource(me.name, "users");
    if (me.role !== "USER" || me.state !== "NORMAL") {
      throw new Error("Memos 机器人必须是正常的普通账户");
    }
    const spaces = await this.#list("spaces", "spaces", {}, signal);
    if (spaces.length !== 1) {
      throw new Error("无法唯一确定 Track Space，需要用户指定");
    }
    const space = object(spaces[0]);
    const name = resource(space.name, "spaces");
    if (space.currentUserRole !== "USER") {
      throw new Error("Memos 机器人必须是 Space User");
    }
    const members = (
      await this.#list(`${name}/members`, "spaceMembers", {}, signal)
    ).map(object);
    if (
      !members.some((member) => member.user === robot && member.role === "USER")
    ) {
      throw new Error("未确认机器人 Space 成员身份");
    }
    const authors = members.filter((member) => member.user !== robot);
    if (authors.length !== 1) {
      throw new Error("无法唯一确定追踪笔记作者，需要用户指定");
    }
    return { space: name, author: resource(authors[0].user, "users"), robot };
  }

  async listTasks(scope: TrackingScope, signal?: AbortSignal): Promise<Memo[]> {
    const space = resource(scope.space, "spaces");
    const author = resource(scope.author, "users");
    const items = await this.#list(
      "memos",
      "memos",
      {
        filter: `space == ${JSON.stringify(space)} && creator == ${JSON.stringify(author)} && parent == null`,
        state: "NORMAL",
        orderBy: "name asc",
      },
      signal,
    );
    return items.map(readMemo).filter((memo) => isTrackingMemo(memo, scope));
  }

  async getTask(
    scope: TrackingScope,
    name: string,
    signal?: AbortSignal,
  ): Promise<Memo | undefined> {
    const memo = readMemo(await this.#get(resource(name, "memos"), {}, signal));
    if (memo.name !== name) throw new Error("Memos 返回了其他笔记");
    return isTrackingMemo(memo, scope) ? memo : undefined;
  }

  taskLink(name: string): string {
    return new URL(resource(name, "memos"), this.#base).href;
  }

  async listComments(
    scope: TrackingScope,
    task: Memo,
    signal?: AbortSignal,
  ): Promise<Memo[]> {
    if (!isTrackingMemo(task, scope)) throw new Error("拒绝读取范围外评论");
    const comments = (
      await this.#list(
        "memos",
        "memos",
        {
          filter: `parent == ${JSON.stringify(resource(task.name, "memos"))}`,
          state: "NORMAL",
          orderBy: "name asc",
        },
        signal,
      )
    ).map(readMemo);
    if (comments.some((comment) => comment.parent !== task.name))
      throw new Error("Memos 返回了其他任务的评论");
    return comments;
  }

  async createComment(
    scope: TrackingScope,
    task: Memo,
    id: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<Memo> {
    if (
      !isTrackingMemo(task, scope) ||
      !/^rml-[a-f0-9]{32}$/.test(id) ||
      !content.trim()
    )
      throw new Error("拒绝创建范围外或无效评论");
    try {
      await this.#get("memos", { memoId: id }, signal, {
        method: "POST",
        body: {
          content,
          space: task.space,
          visibility: task.visibility,
          parent: resource(task.name, "memos"),
        },
      });
    } catch (error) {
      if (!(error instanceof MemosError) || error.status !== 409) throw error;
    }
    const comment = readMemo(await this.#get(`memos/${id}`, {}, signal));
    if (
      comment.name !== `memos/${id}` ||
      comment.creator !== scope.robot ||
      comment.parent !== task.name ||
      comment.content !== content ||
      comment.space !== task.space ||
      comment.visibility !== task.visibility
    )
      throw new Error("Memos 评论写入核对失败");
    return comment;
  }

  async setCommentPermissions(
    scope: TrackingScope,
    comment: Memo,
    space: string,
    visibility: string,
    signal?: AbortSignal,
  ): Promise<Memo> {
    if (
      comment.creator !== scope.robot ||
      !comment.parent ||
      !["SPACE", "PROTECTED", "PUBLIC"].includes(visibility)
    )
      throw new Error("仅允许维护机器人自有评论权限");
    // 入参来自存储已核对的机器人自有评论，直接 PATCH；只核对远端返回结果。
    const result = readMemo(
      await this.#get(
        resource(comment.name, "memos"),
        { updateMask: "space,visibility" },
        signal,
        {
          method: "PATCH",
          body: {
            name: comment.name,
            space: resource(space, "spaces"),
            visibility,
          },
        },
      ),
    );
    if (
      result.name !== comment.name ||
      result.creator !== scope.robot ||
      result.space !== space ||
      result.visibility !== visibility
    )
      throw new Error("评论权限更新核对失败");
    return { ...result, parent: comment.parent };
  }
}
