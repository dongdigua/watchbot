// 临时联调例外；正常启动不传此参数即恢复生产限制。
export const TEST_MODE = process.argv.includes("--test-mode");
export const MIN_INTERVAL_DAYS = TEST_MODE ? 10 / (24 * 60) : 0.5;
