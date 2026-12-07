import type { Request } from 'express';
import { CONFIG } from './config';

export function resolveBaseUrl(req: Request): string {
  const configured = CONFIG.PUBLIC_BASE_URL || CONFIG.APP_ORIGIN;
  if (configured) return configured.replace(/\/$/, '');
  const proto = req.protocol === 'https' ? 'https' : 'http';
  return `${proto}://${req.get('host') || `localhost:${CONFIG.PORT}`}`;
}
