export class GotifyError extends Error {
  readonly status: number | undefined;

  constructor(status?: number) {
    super(status ? `Gotify 未接受通知（HTTP ${status}）` : "Gotify 请求失败");
    this.status = status;
  }
}

export class GotifyClient {
  #base: URL;
  #token: string;

  constructor(base: string, token: string) {
    try {
      this.#base = new URL(base.endsWith("/") ? base : `${base}/`);
    } catch {
      throw new Error("Gotify 连接配置无效");
    }
    if (
      !["http:", "https:"].includes(this.#base.protocol) ||
      this.#base.username ||
      this.#base.password ||
      this.#base.search ||
      this.#base.hash ||
      !token ||
      /[\r\n]/.test(token)
    )
      throw new Error("Gotify 连接配置无效");
    this.#token = token;
  }

  async send(
    title: string,
    body: string,
    signal?: AbortSignal,
  ): Promise<string> {
    let response: Response;
    try {
      response = await fetch(new URL("message", this.#base), {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "X-Gotify-Key": this.#token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title, message: body, priority: 5 }),
      });
    } catch {
      signal?.throwIfAborted();
      throw new GotifyError();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GotifyError(response.status);
    }
    try {
      const body = (await response.json()) as { id?: unknown };
      if (!Number.isSafeInteger(body.id) || Number(body.id) <= 0)
        throw new Error();
      return String(body.id);
    } catch {
      signal?.throwIfAborted();
      throw new Error("Gotify 响应无效");
    }
  }
}
