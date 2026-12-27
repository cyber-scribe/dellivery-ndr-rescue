import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import healthRoutes from './routes/healthRoutes.js';
import evalRoutes from './routes/evalRoutes.js';
import opsRoutes from './routes/opsRoutes.js';

const PORT = Number(process.env.PORT || 4000);
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/dellivery_ndr_rescue';

// Restrict browser CORS to explicit configured origins
const ALLOWED_ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost:5173,http://localhost:3000')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const app = express();

app.disable('x-powered-by');
app.use(
  cors({
    origin(origin, callback) {
      // Allow non-browser callers (curl, automated eval hooks, health checks)
      if (!origin || ALLOWED_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin not allowed by CORS: ${origin}`));
    },
  })
);
app.use(express.json({ limit: '1mb' }));

// Core routes
app.use('/health', healthRoutes);
app.use('/api/eval', evalRoutes);
app.use('/api/ops', opsRoutes);

// 404 fallback
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// Centralized error handler (never leaks stack traces in production)
app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  console.error('[server error]', err.message);
  res.status(status).json({
    error: status >= 500 && process.env.NODE_ENV === 'production'
      ? 'Internal server error'
      : err.message,
  });
});

let server;

async function start() {
  try {
    await mongoose.connect(MONGODB_URI, {
      serverSelectionTimeoutMS: 5_000,
    });
    console.log('[mongo] Connected successfully');

    server = app.listen(PORT, () => {
      console.log(`[server] Listening on http://localhost:${PORT}`);
      console.log(`[server] Health check: http://localhost:${PORT}/health`);
      console.log(
        `[server] Eval hooks: ${process.env.ENABLE_EVAL_HOOKS === 'true' ? 'ENABLED' : 'disabled'}`
      );
    });
  } catch (err) {
    console.error('[startup] Failed to start server:', err.message);
    process.exit(1);
  }
}

async function shutdown(signal) {
  console.log(`\n[server] Received ${signal}, shutting down gracefully...`);
  try {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    process.exit(0);
  } catch (err) {
    console.error('[shutdown] Error during shutdown:', err.message);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start();
