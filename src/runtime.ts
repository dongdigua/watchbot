// 临时联调例外；正常启动不传此参数即恢复生产限制。
export const TEST_MODE = process.argv.includes("--test-mode");
