import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { Icon, LingoGem } from '../Icons';
import {
  adminApi,
  AdminApiError,
  AdminProfile,
  MfaSetupResponse
} from './adminApi';

export interface AdminLoginProps {
  onAuthenticated: (admin: AdminProfile, notice?: string) => void;
}

type LoginStep = 'credentials' | 'mfa_setup' | 'mfa_recovery' | 'mfa_verify';

function TotpQrSvg({ value, size = 164 }: { value: string; size?: number }) {
  const matrix = useMemo(() => {
    if (!value) return null;
    try {
      const created = QRCode.create(value, { errorCorrectionLevel: 'M' });
      return { size: created.modules.size, data: created.modules.data };
    } catch {
      return null;
    }
  }, [value]);

  if (!matrix) {
    return (
      <div className="adm-hint" style={{ padding: '24px 12px' }}>
        二维码生成失败，请使用下方手动密钥配置
      </div>
    );
  }

  const quiet = 2;
  const total = matrix.size + quiet * 2;
  const rects: React.ReactNode[] = [];
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (matrix.data[y * matrix.size + x]) {
        rects.push(
          <rect
            key={`${x}-${y}`}
            x={x + quiet}
            y={y + quiet}
            width={1}
            height={1}
            fill="#0F172A"
          />
        );
      }
    }
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${total} ${total}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="TOTP 二维码"
    >
      <rect width={total} height={total} fill="#FFFFFF" />
      {rects}
    </svg>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const el = document.createElement('textarea');
      el.value = text;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
}

export function AdminLogin({ onAuthenticated }: AdminLoginProps) {
  const [step, setStep] = useState<LoginStep>('credentials');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [challengeToken, setChallengeToken] = useState('');
  const [setupData, setSetupData] = useState<MfaSetupResponse | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [useRecoveryMode, setUseRecoveryMode] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [savedChecked, setSavedChecked] = useState(false);
  const [pendingAdmin, setPendingAdmin] = useState<AdminProfile | null>(null);

  const [copiedSecret, setCopiedSecret] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const usernameRef = useRef<HTMLInputElement | null>(null);
  const codeInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (step === 'credentials') {
      usernameRef.current?.focus();
    } else if (step === 'mfa_setup' || step === 'mfa_verify') {
      codeInputRef.current?.focus();
    }
  }, [step, useRecoveryMode]);

  function resetToCredentials() {
    setStep('credentials');
    setPassword('');
    setChallengeToken('');
    setSetupData(null);
    setTotpCode('');
    setUseRecoveryMode(false);
    setRecoveryCodes([]);
    setSavedChecked(false);
    setPendingAdmin(null);
    setError('');
  }

  async function handleCredentialsSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleanUser = username.trim();
    if (!cleanUser || !password) {
      setError('请输入管理员账号与密码');
      return;
    }

    setLoading(true);
    setError('');
    try {
      const res = await adminApi.login(cleanUser, password);
      const token = res.challengeToken || '';
      const needsSetup =
        Boolean(res.mfaSetupRequired) ||
        Boolean(res.requiresMfaSetup) ||
        res.status === 'mfa_setup_required' ||
        res.nextStep === 'mfa_setup';
      const needsVerify =
        Boolean(res.mfaRequired) ||
        Boolean(res.requiresMfa) ||
        res.status === 'mfa_required' ||
        res.nextStep === 'mfa_verify';

      if (needsSetup) {
        setChallengeToken(token);
        setPassword('');
        const mfaPayload = res.totpSetup?.otpauthUrl
          ? res.totpSetup
          : await adminApi.setupMfa(token || undefined);
        setSetupData(mfaPayload);
        if (mfaPayload.challengeToken) {
          setChallengeToken(mfaPayload.challengeToken);
        }
        setTotpCode('');
        setStep('mfa_setup');
        return;
      }

      if (needsVerify || (token && !res.admin)) {
        setChallengeToken(token);
        setPassword('');
        setTotpCode('');
        setUseRecoveryMode(false);
        setStep('mfa_verify');
        return;
      }

      if (res.admin) {
        setPassword('');
        onAuthenticated(res.admin);
        return;
      }

      const me = await adminApi.getMe();
      setPassword('');
      onAuthenticated(me.admin);
    } catch (err) {
      setError(err instanceof AdminApiError || err instanceof Error ? err.message : '登录失败，请检查账号或密码');
    } finally {
      setLoading(false);
    }
  }

  async function handleConfirmMfaSetup(e: React.FormEvent) {
    e.preventDefault();
    const cleanCode = totpCode.replace(/\s+/g, '');
    if (cleanCode.length < 6) {
      setError('请输入身份验证器生成的 6 位动态验证码');
      return;
    }

    setLoading(true);
    setError('');
    try {
      const res = await adminApi.confirmMfaSetup(cleanCode, challengeToken || undefined);
      const codes = Array.isArray(res.recoveryCodes) ? res.recoveryCodes : [];
      if (codes.length > 0) {
        setRecoveryCodes(codes);
        setPendingAdmin(res.admin || null);
        setSavedChecked(false);
        setStep('mfa_recovery');
      } else if (res.admin) {
        onAuthenticated(res.admin, 'TOTP 双因子认证已完成绑定');
      } else {
        const me = await adminApi.getMe();
        onAuthenticated(me.admin, 'TOTP 双因子认证已完成绑定');
      }
    } catch (err) {
      setError(err instanceof AdminApiError || err instanceof Error ? err.message : '验证码校验失败，请确认设备时间准确后重试');
    } finally {
      setLoading(false);
    }
  }

  async function handleFinishRecoveryStep() {
    if (!savedChecked) return;
    setLoading(true);
    setError('');
    try {
      if (pendingAdmin) {
        onAuthenticated(pendingAdmin, 'TOTP 双因子认证与恢复码已启用');
        return;
      }
      const me = await adminApi.getMe();
      onAuthenticated(me.admin, 'TOTP 双因子认证与恢复码已启用');
    } catch (err) {
      setError(err instanceof AdminApiError || err instanceof Error ? err.message : '无法加载管理员会话，请重新登录');
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyMfa(e: React.FormEvent) {
    e.preventDefault();
    const cleanCode = totpCode.trim();
    if (!cleanCode || (!useRecoveryMode && cleanCode.replace(/\s+/g, '').length < 6)) {
      setError(useRecoveryMode ? '请输入一次性恢复码' : '请输入 6 位 TOTP 动态验证码');
      return;
    }

    setLoading(true);
    setError('');
    try {
      const res = await adminApi.verifyMfa(
        challengeToken,
        useRecoveryMode ? cleanCode : cleanCode.replace(/\s+/g, '')
      );
      const notice = res.recoveryCodeUsed
        ? `已使用一次性恢复码登录，剩余 ${res.remainingRecoveryCodes ?? 0} 个可用恢复码`
        : undefined;
      if (res.admin) {
        onAuthenticated(res.admin, notice);
      } else {
        const me = await adminApi.getMe();
        onAuthenticated(me.admin, notice);
      }
    } catch (err) {
      setError(err instanceof AdminApiError || err instanceof Error ? err.message : '验证码无效或已过期，请重试');
    } finally {
      setLoading(false);
    }
  }

  async function handleCopySecret() {
    if (!setupData?.secret) return;
    const ok = await copyText(setupData.secret);
    if (ok) {
      setCopiedSecret(true);
      window.setTimeout(() => setCopiedSecret(false), 1800);
    }
  }

  async function handleCopyAllRecoveryCodes() {
    if (recoveryCodes.length === 0) return;
    const text = [
      '灵果管理后台（Lingo AI Admin）一次性恢复码',
      `账号: ${username.trim() || 'admin'}`,
      `生成时间: ${new Date().toISOString()}`,
      '',
      ...recoveryCodes
    ].join('\n');
    const ok = await copyText(text);
    if (ok) {
      setCopiedRecovery(true);
      window.setTimeout(() => setCopiedRecovery(false), 1800);
    }
  }

  function handleDownloadRecoveryCodes() {
    if (recoveryCodes.length === 0) return;
    const content = [
      '灵果管理后台（Lingo AI Admin）一次性恢复码',
      `账号: ${username.trim() || 'admin'}`,
      `生成时间: ${new Date().toISOString()}`,
      '每个恢复码仅可使用一次，请离线妥善保管。',
      '',
      ...recoveryCodes
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `lingo-admin-recovery-codes-${username.trim() || 'admin'}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  const otpauthUri = setupData?.otpauthUrl || setupData?.qrUri || '';

  return (
    <div className="adm-login-page">
      <div className="adm-aurora" />

      <div className="adm-login-card">
        <div className="adm-login-brand">
          <div className="adm-login-brand-row">
            <LingoGem size={26} />
            <h1 className="adm-login-title">灵果管理后台</h1>
          </div>
          <p className="adm-login-sub">独立管理员会话 · 强制 TOTP 双因子认证</p>
        </div>

        <div className="adm-step-indicator" aria-label="登录步骤">
          <span
            className={`adm-step-pill ${
              step === 'credentials' ? 'is-active' : 'is-done'
            }`}
          >
            {step !== 'credentials' && <Icon name="check" size={12} />}
            <span>1. 身份凭据</span>
          </span>
          <Icon name="chevronRight" size={12} />
          <span
            className={`adm-step-pill ${
              step !== 'credentials' ? 'is-active' : ''
            }`}
          >
            <span>
              {step === 'mfa_setup'
                ? '2. 绑定 TOTP'
                : step === 'mfa_recovery'
                  ? '2. 保存恢复码'
                  : '2. 双因子验证'}
            </span>
          </span>
        </div>

        {/* Step 1: Username + Password */}
        {step === 'credentials' && (
          <form className="adm-login-form" onSubmit={handleCredentialsSubmit}>
            <div className="adm-field">
              <label className="adm-label" htmlFor="adm-login-username">
                管理员账号
              </label>
              <div className="adm-input-with-icon">
                <span className="adm-input-prefix-icon">
                  <Icon name="key" size={14} />
                </span>
                <input
                  id="adm-login-username"
                  ref={usernameRef}
                  type="text"
                  className="adm-input"
                  autoComplete="username"
                  placeholder="输入管理员用户名"
                  value={username}
                  disabled={loading}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    if (error) setError('');
                  }}
                />
              </div>
            </div>

            <div className="adm-field">
              <label className="adm-label" htmlFor="adm-login-password">
                登录密码
              </label>
              <div className="adm-input-with-icon">
                <span className="adm-input-prefix-icon">
                  <Icon name="lock" size={14} />
                </span>
                <input
                  id="adm-login-password"
                  type="password"
                  className="adm-input"
                  autoComplete="current-password"
                  placeholder="输入管理员密码"
                  value={password}
                  disabled={loading}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError('');
                  }}
                />
              </div>
            </div>

            {error && (
              <div className="adm-err-text" role="alert">
                {error}
              </div>
            )}

            <button
              type="submit"
              className="adm-btn adm-btn-primary"
              style={{ height: 42, width: '100%', marginTop: 4 }}
              disabled={loading || !username.trim() || !password}
            >
              <Icon name="shield" size={15} />
              <span>{loading ? '正在验证凭据...' : '下一步：双因子认证'}</span>
            </button>
          </form>
        )}

        {/* Step 2A: First-time TOTP Binding */}
        {step === 'mfa_setup' && (
          <form className="adm-login-form" onSubmit={handleConfirmMfaSetup}>
            <div className="adm-hint" style={{ textAlign: 'center' }}>
              首次登录需绑定 TOTP 验证器（如 Google Authenticator、1Password 或 Authy）。
              请扫描下方二维码后输入 6 位动态码完成激活。
            </div>

            <div className="adm-qr-section">
              <div className="adm-qr-frame">
                <TotpQrSvg value={otpauthUri} size={160} />
              </div>

              {setupData?.secret && (
                <div className="adm-secret-box">
                  <span className="adm-secret-code" title="手动输入密钥">
                    {setupData.secret}
                  </span>
                  <button
                    type="button"
                    className="adm-btn adm-btn-xs"
                    onClick={handleCopySecret}
                  >
                    <Icon name={copiedSecret ? 'check' : 'copy'} size={12} />
                    <span>{copiedSecret ? '已复制' : '复制密钥'}</span>
                  </button>
                </div>
              )}
            </div>

            <div className="adm-field">
              <label className="adm-label" htmlFor="adm-setup-totp">
                输入验证器上的 6 位动态码
              </label>
              <input
                id="adm-setup-totp"
                ref={codeInputRef}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={8}
                className="adm-input adm-otp-input"
                placeholder="000000"
                value={totpCode}
                disabled={loading}
                onChange={(e) => {
                  setTotpCode(e.target.value.replace(/[^0-9]/g, ''));
                  if (error) setError('');
                }}
              />
            </div>

            {error && (
              <div className="adm-err-text" role="alert">
                {error}
              </div>
            )}

            <button
              type="submit"
              className="adm-btn adm-btn-emerald"
              style={{ height: 42, width: '100%' }}
              disabled={loading || totpCode.trim().length < 6}
            >
              <Icon name="check" size={15} />
              <span>{loading ? '正在验证并激活...' : '确认绑定并生成恢复码'}</span>
            </button>

            <button
              type="button"
              className="adm-btn adm-btn-ghost adm-btn-sm"
              style={{ width: '100%' }}
              disabled={loading}
              onClick={resetToCredentials}
            >
              返回重新登录
            </button>
          </form>
        )}

        {/* Step 2A-2: 10 One-Time Recovery Codes Display & Acknowledgment */}
        {step === 'mfa_recovery' && (
          <div className="adm-login-form">
            <div className="adm-stepup-impact" style={{ background: 'rgba(255, 251, 235, 0.72)', borderColor: 'rgba(217, 119, 6, 0.28)', color: '#92400E' }}>
              <div>
                TOTP 验证器已成功绑定。以下是您的 {recoveryCodes.length} 个一次性应急恢复码，仅展示这一次，请立即离线保存。
              </div>
            </div>

            <div className="adm-recovery-grid" aria-label="一次性恢复码列表">
              {recoveryCodes.map((code, idx) => (
                <div key={`${code}-${idx}`} className="adm-recovery-code">
                  {code}
                </div>
              ))}
            </div>

            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="adm-btn adm-btn-sm"
                style={{ flex: 1 }}
                onClick={handleCopyAllRecoveryCodes}
              >
                <Icon name={copiedRecovery ? 'check' : 'copy'} size={13} />
                <span>{copiedRecovery ? '已复制全部' : '复制全部恢复码'}</span>
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-sm"
                style={{ flex: 1 }}
                onClick={handleDownloadRecoveryCodes}
              >
                <Icon name="download" size={13} />
                <span>下载文本备份</span>
              </button>
            </div>

            <label className="adm-checkbox-row">
              <input
                type="checkbox"
                checked={savedChecked}
                onChange={(e) => setSavedChecked(e.target.checked)}
              />
              <span>我已妥善保存以上一次性恢复码，了解关闭此页面后无法再次查看明文</span>
            </label>

            {error && (
              <div className="adm-err-text" role="alert">
                {error}
              </div>
            )}

            <button
              type="button"
              className="adm-btn adm-btn-primary"
              style={{ height: 42, width: '100%' }}
              disabled={!savedChecked || loading}
              onClick={handleFinishRecoveryStep}
            >
              <Icon name="shield" size={15} />
              <span>{loading ? '正在进入后台...' : '完成配置并进入管理后台'}</span>
            </button>
          </div>
        )}

        {/* Step 2B: Existing Bound TOTP / Recovery Code Verification */}
        {step === 'mfa_verify' && (
          <form className="adm-login-form" onSubmit={handleVerifyMfa}>
            <div className="adm-hint" style={{ textAlign: 'center' }}>
              {useRecoveryMode
                ? '请输入一个未使用过的一次性恢复码完成紧急登录（使用后立即作废）。'
                : `账号 ${username.trim()} 已开启双因子保护，请输入身份验证器中的 6 位动态验证码。`}
            </div>

            <div className="adm-field">
              <label className="adm-label" htmlFor="adm-verify-totp">
                <span>{useRecoveryMode ? '一次性恢复码' : '6 位动态验证码'}</span>
                <button
                  type="button"
                  className="adm-link"
                  onClick={() => {
                    setUseRecoveryMode((prev) => !prev);
                    setTotpCode('');
                    setError('');
                  }}
                >
                  {useRecoveryMode ? '切回 6 位动态码' : '使用一次性恢复码'}
                </button>
              </label>

              <input
                id="adm-verify-totp"
                ref={codeInputRef}
                type="text"
                inputMode={useRecoveryMode ? 'text' : 'numeric'}
                autoComplete="one-time-code"
                maxLength={useRecoveryMode ? 32 : 8}
                className={
                  useRecoveryMode
                    ? 'adm-input adm-mono'
                    : 'adm-input adm-otp-input'
                }
                placeholder={useRecoveryMode ? '例如 ABCD-EFGH' : '000000'}
                value={totpCode}
                disabled={loading}
                onChange={(e) => {
                  const val = useRecoveryMode
                    ? e.target.value.toUpperCase()
                    : e.target.value.replace(/[^0-9]/g, '');
                  setTotpCode(val);
                  if (error) setError('');
                }}
              />
            </div>

            {error && (
              <div className="adm-err-text" role="alert">
                {error}
              </div>
            )}

            <button
              type="submit"
              className="adm-btn adm-btn-primary"
              style={{ height: 42, width: '100%', marginTop: 2 }}
              disabled={
                loading ||
                (useRecoveryMode ? !totpCode.trim() : totpCode.trim().length < 6)
              }
            >
              <Icon name="lock" size={15} />
              <span>{loading ? '正在验证...' : '验证并登录管理后台'}</span>
            </button>

            <button
              type="button"
              className="adm-btn adm-btn-ghost adm-btn-sm"
              style={{ width: '100%' }}
              disabled={loading}
              onClick={resetToCredentials}
            >
              返回切换账号
            </button>
          </form>
        )}

        <div className="adm-login-foot">
          <span>IP 准入与防爆破已启用</span>
          <a className="adm-link" href="/">
            返回灵果工作台
          </a>
        </div>
      </div>
    </div>
  );
}
