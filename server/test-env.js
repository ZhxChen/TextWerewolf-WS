// 单元测试只跑纯逻辑，但被测模块会经过 src/config/index.js 的环境变量校验。
// 在测试进程启动前补上无害的默认值，使 `npm test` 不依赖本地 .env，也不连数据库。
// 已有的环境变量不会被覆盖（CI 或本地显式设置仍然生效）。
process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:27017/werewolf-test'
process.env.JWT_SECRET ||= 'test-only-jwt-secret'
process.env.CRYPTO_SECRET ||= 'test-only-crypto-secret'
