/**
 * 测试环境预加载：强制使用本地媒体存储。
 *
 * 项目 .env 默认 `MEDIA_STORAGE=s3`（需本地 MinIO），
 * 单元测试不应依赖外部服务，故在此覆盖为 local。
 * dotenv 默认不覆盖已存在的环境变量，因此本文件需在 dotenv/config 之后加载。
 */
process.env.MEDIA_STORAGE = 'local';
