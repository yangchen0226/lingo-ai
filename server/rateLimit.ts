import { CONFIG } from './config';
import { getConfigValue, onConfigChange } from './configService';
import { DEFAULT_RATELIMIT_RULES, RateLimitRule } from './configRegistry';
import type { RequestHandler } from 'express';
import type { AuthedRequest } from './auth';

let enabled = true;
let failureCap = 50000;
let rules = DEFAULT_RATELIMIT_RULES;
let generation = 0;
export async function refreshRateLimits() {
  const current = ++generation;
  const values = await Promise.all([getConfigValue<boolean>('ratelimit.enabled'), getConfigValue<number>('ratelimit.failure_key_max'), getConfigValue<RateLimitRule[]>('ratelimit.rules')]);
  if (current !== generation) return;
  [enabled, failureCap, rules] = values;
  while (failureByKey.size > failureCap) failureByKey.delete(failureByKey.keys().next().value!);
}
onConfigChange(() => { void refreshRateLimits().catch(() => console.warn('限流配置刷新失败')); });
const refreshTimer = setInterval(() => { void refreshRateLimits().catch(() => console.warn('限流配置刷新失败')); },5000);
refreshTimer.unref();

type RuntimeRateLimitRule = RateLimitRule & { enabled?: boolean; overrideUntil?: number | string | null };

function resolveRuntimeRule(id: string | undefined): { rule: RuntimeRateLimitRule | undefined; disabled: boolean } {
  if (!id) return { rule: undefined, disabled: false };
  const base = DEFAULT_RATELIMIT_RULES.find(item => item.id === id);
  const current = (rules as RuntimeRateLimitRule[]).find(item => item.id === id);
  if (!current) return { rule: base, disabled: false };
  const expiry =
    current.overrideUntil == null
      ? null
      : typeof current.overrideUntil === 'number'
        ? current.overrideUntil
        : Date.parse(String(current.overrideUntil));
  if (expiry !== null && Number.isFinite(expiry) && expiry <= Date.now()) {
    return { rule: base || current, disabled: false };
  }
  if (current.enabled === false) {
    return { rule: current, disabled: true };
  }
  return { rule: current, disabled: false };
}

export function createRateLimiter(id: string, secondaryOnly = false): RequestHandler {
  return (req: AuthedRequest, res, next) => {
    const { rule, disabled } = resolveRuntimeRule(id);
    if (!rule || disabled) return next();
    const limits = secondaryOnly ? [rule.secondary] : [rule, ...(rule.secondary && !rule.secondary.endpoint ? [rule.secondary] : [])];
    for (const limit of limits) {
      if (!limit || (limit.dimension.includes('user') && !req.user)) continue;
      const identity = limit.dimension.includes('user') ? req.user!.id : req.ip;
      const key = `${id}:${secondaryOnly ? 'poll' : limit.dimension}:${identity}:${limit.dimension.includes('project') ? req.params.id || req.params.slug : ''}`;
      const result = consume(key, limit.windowSec * 1000, limit.max);
      if (!result.allowed) return res.set('Retry-After', String(result.retryAfterSec)).status(429).json({ error: 'RATE_LIMITED', retryAfterSec: result.retryAfterSec });
    }
    next();
  };
}

export const limitRegistration: RequestHandler = (req, res, next) => {
  const result = consume(`register:ip:${req.ip || 'unknown'}`, 15 * 60 * 1000, 20);
  if (!result.allowed) return res.set('Retry-After', String(result.retryAfterSec)).status(429).json({ error: 'RATE_LIMITED', retryAfterSec: result.retryAfterSec });
  next();
};

/**
 * Lightweight in-process sliding-window rate limiter.
 *
 * Two primitives are exposed because the public service has two distinct
 * abuse shapes:
 *   1. `consume()`  — plain request throttling (SMS send, gate unlock bursts)
 *      records every accepted attempt inside a sliding window.
 *   2. `registerFailure()` — credential brute-force protection (password login,
 *      SMS verification, visitor passcode) only counts failed attempts and
 *      escalates into a hard cooldown lock once a threshold is crossed.
 *
 * The maps are swept lazily; no timer is registered so the process can exit
 * cleanly during tests and rolling restarts.
 */

const hitsByKey = new Map<string, number[]>();
const failureByKey = new Map<string, { count: number; firstAt: number; lockedUntil: number }>();

const MAX_TRACKED_KEYS = 20_000;
let lastSweepAt = 0;

function sweep(now: number) {
  if (now - lastSweepAt < 60_000) return;
  lastSweepAt = now;
  for (const [key, hits] of hitsByKey) {
    const kept = hits.filter(t => now - t < 24 * 3600 * 1000);
    if (kept.length === 0) hitsByKey.delete(key);
    else hitsByKey.set(key, kept);
  }
  for (const [key, entry] of failureByKey) {
    const stale =
      (!entry.lockedUntil && now - entry.firstAt > 24 * 3600 * 1000) ||
      (entry.lockedUntil > 0 && now - entry.lockedUntil > 24 * 3600 * 1000);
    if (stale) failureByKey.delete(key);
  }
  // Hard ceiling so a spoofed-IP flood cannot grow memory unbounded.
  if (hitsByKey.size > MAX_TRACKED_KEYS) {
    const overflow = hitsByKey.size - MAX_TRACKED_KEYS;
    let dropped = 0;
    for (const key of hitsByKey.keys()) {
      hitsByKey.delete(key);
      if (++dropped >= overflow) break;
    }
  }
}

export interface ConsumeResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

export function consume(key: string, windowMs: number, max: number): ConsumeResult {
  if (!CONFIG.RATE_LIMIT_ENABLED || !enabled) {
    return { allowed: true, retryAfterSec: 0, remaining: max };
  }
  const now = Date.now();
  sweep(now);
  const oldRules = { 'sms:ip:': 'sms_ip', 'sms:phone:': 'sms_phone', 'pins:ip:': 'pin', 'aiask:ip:': 'ai_ask', 'aireview:user:': 'ai_review' };
  const match = Object.entries(oldRules).find(([prefix]) => key.startsWith(prefix));
  const resolved = resolveRuntimeRule(match?.[1]);
  if (resolved.disabled) return { allowed: true, retryAfterSec: 0, remaining: max };
  if (resolved.rule) { windowMs = resolved.rule.windowSec * 1000; max = resolved.rule.max; }
  if (!hitsByKey.has(key) && hitsByKey.size >= MAX_TRACKED_KEYS) hitsByKey.delete(hitsByKey.keys().next().value!);
  const fresh = (hitsByKey.get(key) || []).filter(t => now - t < windowMs);
  if (fresh.length >= max) {
    hitsByKey.set(key, fresh);
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((fresh[0] + windowMs - now) / 1000)),
      remaining: 0
    };
  }
  fresh.push(now);
  hitsByKey.set(key, fresh);
  return { allowed: true, retryAfterSec: 0, remaining: max - fresh.length };
}

export interface FailureResult {
  locked: boolean;
  retryAfterSec: number;
  remaining: number;
}

/** Returns the cooldown remaining (seconds) when the key is currently locked. */
export function failureLockRemaining(key: string): number {
  if (!CONFIG.RATE_LIMIT_ENABLED || !enabled || failureRule(key).disabled) return 0;
  const entry = failureByKey.get(key);
  if (!entry || !entry.lockedUntil) return 0;
  const remainingMs = entry.lockedUntil - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

function failureRule(key: string) {
  const ids: Record<string,string> = { 'login-pwd': 'password_login', 'login-sms': 'sms_verify', unlock: 'unlock' };
  return resolveRuntimeRule(ids[key.split(':',1)[0]]);
}

/** Registers a failed attempt and returns whether the key is now locked. */
export function registerFailure(
  key: string,
  windowMs: number,
  maxFailures: number,
  lockMs: number
): FailureResult {
  if (!CONFIG.RATE_LIMIT_ENABLED || !enabled) {
    return { locked: false, retryAfterSec: 0, remaining: maxFailures };
  }
  const now = Date.now();
  sweep(now);

  let entry = failureByKey.get(key);
  const resolved = failureRule(key);
  if (resolved.disabled) return { locked: false, retryAfterSec: 0, remaining: maxFailures };
  if (resolved.rule) { windowMs = resolved.rule.windowSec * 1000; maxFailures = resolved.rule.max; lockMs = (resolved.rule.lockSec ?? resolved.rule.windowSec) * 1000; }
  if (!entry && failureByKey.size >= failureCap) failureByKey.delete(failureByKey.keys().next().value!);
  if (
    !entry ||
    (!entry.lockedUntil && now - entry.firstAt > windowMs) ||
    (entry.lockedUntil > 0 && now > entry.lockedUntil && now - entry.firstAt > windowMs)
  ) {
    entry = { count: 0, firstAt: now, lockedUntil: 0 };
  }

  if (entry.lockedUntil && now < entry.lockedUntil) {
    failureByKey.set(key, entry);
    return { locked: true, retryAfterSec: Math.ceil((entry.lockedUntil - now) / 1000), remaining: 0 };
  }

  entry.lockedUntil = 0;
  entry.count += 1;
  if (entry.count >= maxFailures) {
    entry.lockedUntil = now + lockMs;
    failureByKey.set(key, entry);
    return { locked: true, retryAfterSec: Math.ceil(lockMs / 1000), remaining: 0 };
  }
  failureByKey.set(key, entry);
  return { locked: false, retryAfterSec: 0, remaining: maxFailures - entry.count };
}

/** Clears failure counters after a successful credential check. */
export function clearFailures(key: string) {
  failureByKey.delete(key);
}

/** Test helper: reset every bucket. */
export function resetRateLimits() {
  hitsByKey.clear();
  failureByKey.clear();
  lastSweepAt = 0;
}
