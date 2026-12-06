import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { apiRouter, configureTrustProxy, secureUploadsHandler, validateAndGetMediaTokenSecret } from './src/server/routes/api';
import { isProductionEnvironment } from './src/server/config/environment';
import { jobOrchestrator } from './src/server/pipeline/jobOrchestrator';
import { retentionService } from './src/server/services/retentionService';
import { storage } from './src/server/storage';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface ServerAppOptions {
  env?: NodeJS.ProcessEnv;
  createViteServerFn?: (config: {
    server: { middlewareMode: boolean };
    appType: 'spa';
  }) => Promise<{ middlewares: express.RequestHandler; close?: () => Promise<void> }>;
}

function isAiStudioPreviewHost(hostOrUrl?: string): boolean {
  if (!hostOrUrl) return false;
  let hostname = hostOrUrl.trim().toLowerCase();
  if (hostname.includes('://')) {
    try {
      hostname = new URL(hostname).hostname.toLowerCase();
    } catch {
      return false;
    }
  } else {
    hostname = hostname.split(':')[0];
  }
  return /^ais-(dev|pre)-[a-z0-9-]+(?:\.[a-z0-9-]+)*\.run\.app$/i.test(hostname);
}

export async function createServerApp(options?: ServerAppOptions) {
  const env = options?.env ?? process.env;
  const app = express();
  const isProd = isProductionEnvironment(env);

  // Validate critical security environment variables before accepting any traffic
  validateAndGetMediaTokenSecret(env);

  // Configure and validate reverse proxy trust settings at startup
  configureTrustProxy(app, env.TRUST_PROXY);

  // HTTP Security Headers (CSP, X-Content-Type-Options, Frame Protection, Referrer Policy)
  // In development or AI Studio preview hosts, allow embedding from Google AI Studio without X-Frame-Options: SAMEORIGIN
  // so the interactive preview iframe connects cleanly while restricting framing strictly to self + AI Studio.
  // Standalone production deployments enforce X-Frame-Options: SAMEORIGIN and frame-ancestors 'self'.
  const buildHelmetMiddleware = (allowAiStudioFrame: boolean) =>
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: isProd ? ["'self'"] : ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:'],
          mediaSrc: ["'self'", 'blob:'],
          connectSrc: isProd ? ["'self'"] : ["'self'", 'ws:', 'wss:'],
          fontSrc: ["'self'", 'data:'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'", 'https://checkout.stripe.com', 'https://billing.stripe.com'],
          frameAncestors: allowAiStudioFrame
            ? ["'self'", 'https://aistudio.google.com', 'https://*.aistudio.google.com']
            : ["'self'"],
          upgradeInsecureRequests: null,
        },
      },
      frameguard: allowAiStudioFrame ? false : { action: 'sameorigin' },
      hsts: false, // Enabled conditionally below strictly for HTTPS requests
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginEmbedderPolicy: false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    });

  const strictHelmet = buildHelmetMiddleware(false);
  const aiStudioPreviewHelmet = buildHelmetMiddleware(true);
  const envIsAiStudioPreview = isAiStudioPreviewHost(env.APP_URL) && !env.APP_BASE_URL;

  app.use((req, res, next) => {
    const allowAiStudioFrame =
      !isProd ||
      envIsAiStudioPreview ||
      isAiStudioPreviewHost(req.get('host')) ||
      isAiStudioPreviewHost(req.get('x-forwarded-host'));
    return (allowAiStudioFrame ? aiStudioPreviewHelmet : strictHelmet)(req, res, next);
  });

  // Enforce Strict-Transport-Security only on HTTPS deployments/requests
  const httpsHstsMiddleware = helmet.hsts({
    maxAge: 31536000,
    includeSubDomains: true,
  });
  app.use((req, res, next) => {
    if (req.secure || req.protocol === 'https') {
      return httpsHstsMiddleware(req, res, next);
    }
    next();
  });

  app.use(express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    }
  }));
  app.use(express.urlencoded({ extended: true }));

  // Request logger for API calls
  app.use((req, res, next) => {
    if (req.path.startsWith('/api')) {
      console.log(`[API] ${req.method} ${req.path}`);
    }
    next();
  });

  // Mount API router
  app.use('/api', apiRouter);

  // Secure authorized delivery of uploaded media, proxies, and thumbnails
  app.use('/uploads', secureUploadsHandler);

  let viteMiddlewareAttached = false;
  let closeViteServer: (() => Promise<void>) | undefined;

  // In production or staging, serve built client from dist/
  if (isProd) {
    const distPath = path.basename(__dirname) === 'dist-server'
      ? path.resolve(__dirname, '..', 'dist')
      : path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));

    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) {
        return next();
      }
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  } else {
    // Vite middleware for development
    try {
      const createViteServer =
        options?.createViteServerFn ??
        (await import('vite')).createServer;
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
      viteMiddlewareAttached = true;
      closeViteServer = typeof vite.close === 'function' ? () => vite.close!() : undefined;
      console.log('[VideoRisk] Dev mode: Vite middleware attached');
    } catch (e) {
      console.warn('[VideoRisk] Vite middleware load failed, falling back to static/API only:', e);
    }
  }

  // Global error handler
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    console.error('[VideoRisk Error]', err?.message || err);

    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: 'Invalid JSON request body.',
        code: 'INVALID_JSON'
      });
    }
    if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
      return res.status(413).json({
        error: 'Request payload exceeds the allowed size limit.',
        code: 'PAYLOAD_TOO_LARGE'
      });
    }

    const rawStatus = Number(err?.status ?? err?.statusCode);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 500 ? rawStatus : 500;
    return res.status(status).json({
      error: status < 500 && typeof err?.message === 'string' && err.message.trim()
        ? err.message
        : 'We couldn’t complete this request. Please try again.',
      code: err?.code || (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR')
    });
  });

  return { app, isProd, viteMiddlewareAttached, closeViteServer };
}

export interface GracefulShutdownOptions {
  server: {
    close: (cb?: (err?: Error) => void) => unknown;
    closeIdleConnections?: () => void;
  };
  closeViteServer?: () => Promise<void>;
  stopRetentionScheduler?: () => void;
  orchestrator?: {
    beginShutdown?: () => void;
    stopWorker: () => void;
    drainActiveJobs: (timeoutMs?: number) => Promise<{ drained: boolean; remainingJobs: number }>;
  };
  storageRepo?: {
    close?: () => Promise<void>;
  };
  shutdownTimeoutMs?: number;
  jobDrainTimeoutMs?: number;
  onExit?: (code: number) => void;
}

export function createGracefulShutdownHandler(options: GracefulShutdownOptions) {
  const {
    server,
    closeViteServer,
    stopRetentionScheduler = () => retentionService.stopScheduler(),
    orchestrator = jobOrchestrator,
    storageRepo = storage,
    shutdownTimeoutMs = 10000,
    jobDrainTimeoutMs = 8000,
    onExit = (code: number) => process.exit(code),
  } = options;

  let shutdownPromise: Promise<void> | null = null;
  let exited = false;
  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    onExit(code);
  };

  return (signal: string): Promise<void> => {
    if (shutdownPromise) {
      console.log(`[VideoRisk Server] Duplicate ${signal} received; graceful shutdown already in progress.`);
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      console.log(`[VideoRisk Server] Received ${signal}. Initiating graceful shutdown...`);
      let hasError = false;

      const forceExitTimer = setTimeout(() => {
        console.error(`[VideoRisk Server] Graceful shutdown timed out after ${shutdownTimeoutMs}ms. Forcing exit.`);
        exitOnce(1);
      }, shutdownTimeoutMs);
      if (forceExitTimer.unref) forceExitTimer.unref();

      try {
        try {
          stopRetentionScheduler();
        } catch (err: any) {
          hasError = true;
          console.error('[VideoRisk Server] Error stopping retention scheduler during shutdown:', err?.message || err);
        }

        try {
          if (typeof orchestrator.beginShutdown === 'function') {
            orchestrator.beginShutdown();
          } else {
            orchestrator.stopWorker();
          }
        } catch (err: any) {
          hasError = true;
          console.error('[VideoRisk Server] Error stopping JobOrchestrator worker during shutdown:', err?.message || err);
        }

        const httpClosePromise = new Promise<void>((resolve, reject) => {
          try {
            server.close((err?: any) => {
              if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') {
                reject(err);
                return;
              }
              resolve();
            });
            server.closeIdleConnections?.();
          } catch (err) {
            reject(err);
          }
        });

        const drainPromise = orchestrator.drainActiveJobs(jobDrainTimeoutMs);

        const [httpResult, drainResult] = await Promise.allSettled([httpClosePromise, drainPromise]);

        if (httpResult.status === 'rejected') {
          hasError = true;
          console.error('[VideoRisk Server] Error closing HTTP server during shutdown:', httpResult.reason);
        }

        if (drainResult.status === 'rejected') {
          hasError = true;
          console.error('[VideoRisk Server] Error draining JobOrchestrator active jobs during shutdown:', drainResult.reason);
        } else if (!drainResult.value.drained) {
          hasError = true;
          console.warn(
            `[VideoRisk Server] JobOrchestrator drain timed out with ${drainResult.value.remainingJobs} active job(s) remaining.`
          );
        }

        if (closeViteServer) {
          try {
            await closeViteServer();
          } catch (err: any) {
            hasError = true;
            console.error('[VideoRisk Server] Error closing Vite dev server during shutdown:', err?.message || err);
          }
        }

        if (typeof storageRepo?.close === 'function') {
          try {
            await storageRepo.close();
          } catch (err: any) {
            hasError = true;
            console.error('[VideoRisk Server] Error closing SQLite storage during shutdown:', err?.message || err);
          }
        }

        if (hasError) {
          console.error('[VideoRisk Server] Graceful shutdown finished with errors.');
          exitOnce(1);
        } else {
          console.log('[VideoRisk Server] HTTP server, worker, and SQLite storage closed cleanly.');
          exitOnce(0);
        }
      } finally {
        clearTimeout(forceExitTimer);
      }
    })();

    return shutdownPromise;
  };
}

async function startServer() {
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  const { app, isProd, viteMiddlewareAttached, closeViteServer } = await createServerApp({ env: process.env });

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[VideoRisk Server] Running at http://0.0.0.0:${PORT}`);
    retentionService.startScheduler();
  });

  const gracefulShutdown = createGracefulShutdownHandler({
    server,
    closeViteServer,
  });

  process.on('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void gracefulShutdown('SIGINT');
  });

  return { server, app, isProd, viteMiddlewareAttached, closeViteServer, gracefulShutdown };
}

// Start server when executed directly as entrypoint
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startServer().catch(err => {
    console.error('[VideoRisk] Fatal server startup error:', err);
    process.exit(1);
  });
}

export { startServer };
