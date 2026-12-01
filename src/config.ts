// 临时联调例外；正常启动不传此参数即恢复生产限制。
export const TEST_MODE = process.argv.includes("--test-mode");

export interface ModelConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  reasoningLevel: string;
}

// 服务连接配置的统一信任边界校验：只接受 http(s)、无凭据/查询/碎片的 URL 与无换行的 token。
export function serviceEndpoint(
  base: string,
  token: string,
  label: string,
): URL {
  let url: URL;
  try {
    url = new URL(base.endsWith("/") ? base : `${base}/`);
  } catch {
    throw new Error(`${label} 连接配置无效`);
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !token ||
    /[\r\n]/.test(token)
  ) {
    throw new Error(`${label} 连接配置无效`);
  }
  return url;
}

export function loadModelConfig(
  env: NodeJS.ProcessEnv = process.env,
): ModelConfig {
  function required(name: string): string {
    const value = env[name];
    if (!value?.trim() || /[\r\n]/.test(value))
      throw new Error(`缺少或无效的环境变量 ${name}`);
    return value;
  }
  const apiKey = required("OPENAI_API_KEY");
  const base = serviceEndpoint(
    required("OPENAI_BASE_URL"),
    apiKey,
    "OPENAI_BASE_URL",
  );
  return {
    baseUrl: base.href.replace(/\/$/, ""),
    model: required("OPENAI_MODEL"),
    apiKey,
    reasoningLevel: required("OPENAI_REASONING_LEVEL"),
  };
}
