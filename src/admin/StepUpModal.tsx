import React, { useEffect, useRef, useState } from 'react';
import { Icon } from '../Icons';
import { adminApi, AdminApiError } from './adminApi';

export interface StepUpRequest {
  /** Human-readable title of the high-risk action, e.g. "永久封禁用户" */
  title: string;
  /** RBAC action key bound to the one-time token, e.g. "user:ban_permanent" */
  action: string;
  /** Resource identifier bound to the one-time token */
  resourceId?: string;
  /** Summary of operational / security impact */
  impact?: string;
  /** Additional bullet-point warnings to review before proceeding */
  warnings?: string[];
  /** Whether an operation reason is mandatory (defaults to true) */
  requireReason?: boolean;
  /** Minimum character count for the reason (defaults to 10 per [S] policy) */
  minReasonLength?: number;
  /** Prefilled reason value if caller already collected one */
  initialReason?: string;
  /** Placeholder copy for the reason field */
  reasonPlaceholder?: string;
  /** Show [2P] dual-approval hint badge */
  dualApproval?: boolean;
  /** Custom primary button label */
  confirmLabel?: string;
}

export interface StepUpResult {
  token: string;
  reason: string;
  expiresAt?: string | number;
}

export interface StepUpModalProps {
  request: StepUpRequest | null;
  adminUsername?: string;
  onSuccess: (result: StepUpResult) => void;
  onCancel: () => void;
}

export function StepUpModal({
  request,
  adminUsername,
  onSuccess,
  onCancel
}: StepUpModalProps) {
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const reasonRef = useRef<HTMLTextAreaElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);

  const requireReason = request?.requireReason !== false;
  const minLen = request?.minReasonLength ?? 10;

  useEffect(() => {
    if (!request) return;
    setReason(request.initialReason || '');
    setPassword('');
    setTotpCode('');
    setError('');
    setSubmitting(false);

    const timer = window.setTimeout(() => {
      if (request.requireReason !== false && !(request.initialReason || '').trim()) {
        reasonRef.current?.focus();
      } else {
        passwordRef.current?.focus();
      }
    }, 30);
    return () => window.clearTimeout(timer);
  }, [request]);

  useEffect(() => {
    if (!request) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!submitting) {
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [request, submitting, onCancel]);

  if (!request) return null;

  const trimmedReason = reason.trim();
  const reasonCount = [...trimmedReason].length;
  const reasonValid = !requireReason || reasonCount >= minLen;
  const cleanTotp = totpCode.replace(/\s+/g, '');
  const canSubmit =
    !submitting &&
    reasonValid &&
    password.length > 0 &&
    cleanTotp.length >= 6;

  async function handleSubmit(e?: React.FormEvent) {
    if (e) e.preventDefault();
    if (!request || submitting) return;

    if (requireReason && reasonCount < minLen) {
      setError(`操作原因至少需要填写 ${minLen} 个字（当前 ${reasonCount} 字）`);
      reasonRef.current?.focus();
      return;
    }
    if (!password) {
      setError('请输入当前管理员密码');
      passwordRef.current?.focus();
      return;
    }
    if (cleanTotp.length < 6) {
      setError('请输入 6 位 TOTP 动态验证码');
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const res = await adminApi.stepUp(
        password,
        cleanTotp,
        request.action,
        request.resourceId
      );
      if (!res.stepUpToken) {
        throw new Error('服务端未返回有效的高危操作令牌');
      }
      setPassword('');
      setTotpCode('');
      onSuccess({
        token: res.stepUpToken,
        reason: trimmedReason,
        expiresAt: res.expiresAt
      });
    } catch (err) {
      if (err instanceof AdminApiError) {
        setError(err.message);
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('二次验证失败，请核对密码与动态验证码');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="adm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="adm-stepup-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onCancel();
        }
      }}
    >
      <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="adm-modal-head">
          <div className="adm-modal-title-wrap">
            <span className="adm-modal-icon">
              <Icon name="shield" size={16} />
            </span>
            <div>
              <h3 id="adm-stepup-title" className="adm-modal-title">
                {request.title}
              </h3>
              <div className="adm-stepup-meta">
                <span className="adm-badge is-red">高危操作二次验证</span>
                {request.dualApproval && (
                  <span className="adm-badge is-amber">需双人复核</span>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="adm-icon-btn"
            aria-label="关闭窗口"
            disabled={submitting}
            onClick={onCancel}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="adm-modal-body">
            {(request.impact || (request.warnings && request.warnings.length > 0)) && (
              <div className="adm-stepup-impact">
                {request.impact && <div>{request.impact}</div>}
                {request.warnings && request.warnings.length > 0 && (
                  <ul>
                    {request.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="adm-kv-list">
              <div className="adm-kv-row">
                <span className="adm-kv-key">绑定动作</span>
                <span className="adm-kv-val adm-mono">{request.action}</span>
              </div>
              {request.resourceId && (
                <div className="adm-kv-row">
                  <span className="adm-kv-key">目标资源</span>
                  <span className="adm-kv-val adm-mono">{request.resourceId}</span>
                </div>
              )}
              {adminUsername && (
                <div className="adm-kv-row">
                  <span className="adm-kv-key">操作管理员</span>
                  <span className="adm-kv-val">{adminUsername}</span>
                </div>
              )}
            </div>

            {requireReason && (
              <div className="adm-field">
                <label className="adm-label" htmlFor="adm-stepup-reason">
                  <span>操作原因（写入不可篡改审计日志）</span>
                  <span
                    className={`adm-char-meter ${
                      reasonCount >= minLen ? 'is-valid' : reasonCount > 0 ? 'is-short' : ''
                    }`}
                  >
                    {reasonCount} / {minLen} 字
                  </span>
                </label>
                <textarea
                  id="adm-stepup-reason"
                  ref={reasonRef}
                  className="adm-textarea"
                  value={reason}
                  disabled={submitting}
                  placeholder={
                    request.reasonPlaceholder ||
                    `请填写清晰的操作依据或工单号（不少于 ${minLen} 字）`
                  }
                  onChange={(e) => {
                    setReason(e.target.value);
                    if (error) setError('');
                  }}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSubmit) {
                      e.preventDefault();
                      void handleSubmit();
                    }
                  }}
                />
              </div>
            )}

            <div className="adm-field">
              <label className="adm-label" htmlFor="adm-stepup-password">
                <span>管理员当前密码</span>
              </label>
              <input
                id="adm-stepup-password"
                ref={passwordRef}
                type="password"
                className="adm-input"
                autoComplete="current-password"
                placeholder="输入当前登录密码以确认身份"
                value={password}
                disabled={submitting}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (error) setError('');
                }}
              />
            </div>

            <div className="adm-field">
              <label className="adm-label" htmlFor="adm-stepup-totp">
                <span>TOTP 6 位动态验证码</span>
                <span className="adm-hint">一次性令牌仅限当前动作</span>
              </label>
              <input
                id="adm-stepup-totp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={12}
                className="adm-input adm-otp-input"
                placeholder="000000"
                value={totpCode}
                disabled={submitting}
                onChange={(e) => {
                  const next = e.target.value.replace(/[^0-9a-zA-Z-]/g, '');
                  setTotpCode(next);
                  if (error) setError('');
                }}
              />
            </div>

            {error && (
              <div className="adm-err-text" role="alert">
                {error}
              </div>
            )}
          </div>

          <div className="adm-modal-foot">
            <button
              type="button"
              className="adm-btn adm-btn-ghost"
              disabled={submitting}
              onClick={onCancel}
            >
              取消
            </button>
            <button
              type="submit"
              className="adm-btn adm-btn-danger"
              disabled={!canSubmit}
            >
              <Icon name="lock" size={14} />
              <span>
                {submitting
                  ? '正在验证...'
                  : request.confirmLabel || '验证并继续'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
