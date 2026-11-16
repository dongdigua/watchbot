export interface ModelConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  reasoningLevel: string;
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
  let base: URL;
  try {
    base = new URL(required("OPENAI_BASE_URL"));
  } catch {
    throw new Error("OPENAI_BASE_URL 配置无效");
  }
  if (
    !["https:", "http:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error("OPENAI_BASE_URL 配置无效");
  }
  return {
    baseUrl: base.href.replace(/\/$/, ""),
    model: required("OPENAI_MODEL"),
    apiKey: required("OPENAI_API_KEY"),
    reasoningLevel: required("OPENAI_REASONING_LEVEL"),
  };
}
