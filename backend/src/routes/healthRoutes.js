import { Router } from 'express';
import mongoose from 'mongoose';

const router = Router();

const READY_STATE_LABELS = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

/**
 * GET /health
 * Lightweight liveness & MongoDB readiness check.
 */
router.get('/', (_req, res) => {
  const dbState = mongoose.connection.readyState;
  const dbConnected = dbState === 1;

  res.status(dbConnected ? 200 : 503).json({
    ok: dbConnected,
    service: 'dellivery-ndr-rescue-backend',
    uptime_sec: Math.round(process.uptime()),
    database: READY_STATE_LABELS[dbState] || 'unknown',
    eval_hooks_enabled: process.env.ENABLE_EVAL_HOOKS === 'true',
    timestamp: new Date().toISOString(),
  });
});

export default router;
