/**
 * AI 视频工作台 - 服务端入口
 * 实现 PRD §7 /api/v1 契约。分层：routes -> services -> store。
 * 生产部署时：业务控制面可迁移 Spring Boot，AI/媒体服务迁 Python FastAPI，本服务接口保持不变。
 */
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { MEDIA_DIR, PORT, ensureDirs } from './config.js';
import { initializeMediaStorage, mediaDownloadUrl, mediaStorage } from './services/media/mediaService.js';
import { seedIfEmpty } from './seed/seed.js';
import { registerAllHandlers } from './services/tasks/handlers.js';
import { registerDirectorFlowHandlers } from './services/tasks/directorFlowHandlers.js';
import { backfillShotFrames } from './services/director/shotCompat.js';
import { backfillProjects } from './services/projects/projectCompat.js';
import { ensureVideoAdapters } from './services/providers/videoAdapter.js';
import { backfillMediaMeta } from './services/media/mediaMetaBackfill.js';
import { recoverTasksOnBoot } from './services/tasks/taskEngine.js';
import { ensureBuiltinProviders } from './services/models/registry.js';
import { entityRouter } from './routes/entities.js';
import { directorRouter } from './routes/director.js';
import { directorFlowRouter } from './routes/directorFlow.js';
import { productionRouter } from './routes/production.js';
import { longVideoRouter } from './routes/longvideo.js';

const app = express();
app.use(cors());
app.use(express.json({ limit: '80mb' }));

if (mediaStorage.mode === 's3') {
  const redirectMedia = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    void mediaDownloadUrl(
      `media/${req.params[0] ?? ''}`,
      req.method === 'HEAD' ? 'HEAD' : 'GET',
      req.query['download'] === '1',
    ).then((url) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.redirect(302, url);
    }).catch(next);
  };
  app.get('/media/*', redirectMedia);
  app.head('/media/*', redirectMedia);
} else {
  app.use('/media', express.static(MEDIA_DIR, { maxAge: '1h' }));
}

const api = express.Router();
api.use('/long-video', longVideoRouter);
api.use(entityRouter);
api.use(directorRouter);
api.use(directorFlowRouter);
api.use(productionRouter);
app.use('/api/v1', api);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'ai-video-workbench-server', time: new Date().toISOString() });
});

// 统一错误处理（不泄露密钥/堆栈给前端）
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = (err as { status?: number }).status ?? 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({ success: false, error: { code: status === 500 ? 'INTERNAL' : 'REQUEST_ERROR', message: err.message } });
});

async function start(): Promise<void> {
  ensureDirs();
  await initializeMediaStorage();
  seedIfEmpty();
  ensureBuiltinProviders();
  recoverTasksOnBoot();
  registerAllHandlers();
  registerDirectorFlowHandlers();
  ensureVideoAdapters();
  const patchedShots = backfillShotFrames();
  if (patchedShots > 0) console.log(`[server] 已回填 ${patchedShots} 个存量镜头的帧级时长字段`);
  const patchedProjects = backfillProjects();
  if (patchedProjects > 0) console.log(`[server] 已回填 ${patchedProjects} 个存量项目的类型/模型绑定字段`);
  void backfillMediaMeta().then((n) => {
    if (n > 0) console.log(`[server] 已回填 ${n} 个存量媒体的宽高/时长元数据`);
  });

  app.listen(PORT, () => {
    console.log(`[server] AI 视频工作台服务已启动: http://localhost:${PORT}`);
    console.log(`[server] API: /api/v1  媒体: /media  SSE: /api/v1/tasks/events`);
  });
}

void start().catch((error) => {
  console.error('[server] 启动失败', error);
  process.exitCode = 1;
});
