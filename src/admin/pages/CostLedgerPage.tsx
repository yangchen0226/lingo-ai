import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdminPageProps } from '../AdminApp';
import {
  adminApi,
  AdminApiError,
  AiCostBreakdown,
  AiCostSummary,
  CostRange,
  hasAdminPermission,
  SmsCostSummary,
  UpdateBudgetsPayload
} from '../adminApi';

// ==================== Labels & Constants ====================

type LedgerTab = 'ai' | 'sms';
type BudgetFieldKey =
  | 'dailyCostCnyGlobal'
  | 'monthlyCostCnyGlobal'
  | 'circuitFailureThreshold'
  | 'circuitOpenSec'
  | 'dailyTokensFree'
  | 'dailyTokensPro'
  | 'dailyTokensTeam';

const RANGE_OPTIONS: Array<{ value: CostRange; label: string }> = [
  { value: '24h', label: '近 24 小时' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: '90d', label: '近 90 天' }
];

const TASK_LABELS: Record<string, string> = {
  pin_analyze: '批注智能分析',
  prd_generate: 'PRD 自动生成',
  qa: '原型智能问答',
  owner_review: '作者方案评审'
};

const SMS_PURPOSE_LABELS: Record<string, string> = {
  login: '登录验证码',
  register: '注册验证码',
  rebind: '换绑手机号',
  reset_password: '重置密码',
  notify: '安全通知'
};

const CIRCUIT_META: Record<string, { label: string; badge: string; dot: string }> = {
  closed: { label: '闭合正常', badge: 'is-emerald', dot: 'is-ok' },
  half_open: { label: '半开试探', badge: 'is-amber', dot: 'is-warn' },
  open: { label: '已熔断保护', badge: 'is-red', dot: 'is-error' }
};

// ==================== Inline 1.75px Stroke SVG Icons ====================

function SvgIcon({
  name,
  size = 14,
  className
}: {
  name: 'refresh' | 'sliders' | 'close' | 'alert' | 'sparkles' | 'message' | 'shield' | 'lock';
  size?: number;
  className?: string;
}) {
  const paths: Record<string, React.ReactNode> = {
    refresh: (
      <>
        <path d="M20 12a8 8 0 1 1-2.6-5.9" />
        <path d="M20 4v5h-5" />
      </>
    ),
    sliders: (
      <>
        <path d="M4 7h6" />
        <path d="M14 7h6" />
        <circle cx="12" cy="7" r="2" />
        <path d="M4 17h10" />
        <path d="M18 17h2" />
        <circle cx="16" cy="17" r="2" />
      </>
    ),
    close: (
      <>
        <path d="M6 6l12 12" />
        <path d="M18 6 6 18" />
      </>
    ),
    alert: (
      <>
        <path d="M12 3 2.5 19.5h19L12 3z" />
        <path d="M12 9.5v4.5" />
        <circle cx="12" cy="16.8" r="0.6" fill="currentColor" />
      </>
    ),
    sparkles: (
      <>
        <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
        <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
      </>
    ),
    message: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="2.5" />
        <path d="m4.5 7 7.5 5.5L19.5 7" />
      </>
    ),
    shield: <path d="M12 3l7 3v5.5c0 4.4-2.9 7.4-7 9.5-4.1-2.1-7-5.1-7-9.5V6l7-3z" />,
    lock: (
      <>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </>
    )
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {paths[name]}
    </svg>
  );
}

// ==================== Formatters ====================

function getErrMsg(err: unknown, fallback: string): string {
  if (err instanceof AdminApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function fmtCny(v: number | undefined | null, digits = 2): string {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function fmtTokens(v: number | undefined | null): string {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString('zh-CN');
}

function fmtInt(v: number | undefined | null): string {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return Math.round(n).toLocaleString('zh-CN');
}

function fmtPct(ratio: number | undefined | null): string {
  const n = typeof ratio === 'number' && Number.isFinite(ratio) ? ratio : 0;
  const pct = n > 1 ? n : n * 100;
  return `${pct.toFixed(2)}%`;
}

function shortDate(dateStr: string): string {
  if (!dateStr) return '';
  if (dateStr.length >= 10 && dateStr.includes('-')) {
    return dateStr.slice(5, 10);
  }
  return dateStr;
}

function progressTone(percent: number): string {
  if (percent >= 95) return 'is-danger';
  if (percent >= 80) return 'is-warn';
  return '';
}

// ==================== Pure SVG Dual-Axis Trend Chart ====================

interface TrendPoint {
  date: string;
  barValue: number;
  barSecondary?: number;
  lineValue: number;
  metaText: string;
}

function DualTrendChart({
  title,
  subtitle,
  points,
  barLabel,
  barSecondaryLabel,
  lineLabel,
  formatBar,
  formatLine
}: {
  title: string;
  subtitle: string;
  points: TrendPoint[];
  barLabel: string;
  barSecondaryLabel?: string;
  lineLabel: string;
  formatBar: (v: number) => string;
  formatLine: (v: number) => string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const width = 760;
  const height = 224;
  const padL = 54;
  const padR = 54;
  const padT = 18;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxBar = useMemo(() => {
    const m = Math.max(
      ...points.map((p) => (p.barValue || 0) + (p.barSecondary || 0)),
      0
    );
    return m > 0 ? m * 1.15 : 1;
  }, [points]);

  const maxLine = useMemo(() => {
    const m = Math.max(...points.map((p) => p.lineValue || 0), 0);
    return m > 0 ? m * 1.15 : 1;
  }, [points]);

  const activePoint = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : null;

  if (points.length === 0) {
    return (
      <div className="adm-card">
        <div className="adm-card-head">
          <div>
            <h2 className="adm-card-title">{title}</h2>
            <div className="adm-card-sub">{subtitle}</div>
          </div>
        </div>
        <div className="adm-table-empty">当前时间范围内暂无趋势数据。</div>
      </div>
    );
  }

  const slotW = plotW / points.length;
  const barW = Math.min(28, Math.max(6, slotW * 0.46));

  const lineCoords = points.map((p, idx) => {
    const cx = padL + slotW * idx + slotW / 2;
    const cy = padT + plotH - (Math.max(0, p.lineValue) / maxLine) * plotH;
    return { cx, cy };
  });

  const polylinePoints = lineCoords.map((c) => `${c.cx.toFixed(1)},${c.cy.toFixed(1)}`).join(' ');
  const labelStep = points.length > 14 ? Math.ceil(points.length / 8) : points.length > 8 ? 2 : 1;

  return (
    <div className="adm-card">
      <div className="adm-card-head">
        <div>
          <h2 className="adm-card-title">{title}</h2>
          <div className="adm-card-sub">
            {activePoint ? `${activePoint.date} · ${activePoint.metaText}` : subtitle}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 14, fontSize: 11.5, color: '#64748B', flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              style={{
                width: 10,
                height: 10,
                borderRadius: 3,
                background: 'rgba(16, 185, 129, 0.72)'
              }}
            />
            <span>{barLabel}</span>
          </span>
          {barSecondaryLabel && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 3,
                  background: 'rgba(220, 38, 38, 0.65)'
                }}
              />
              <span>{barSecondaryLabel}</span>
            </span>
          )}
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              style={{
                width: 14,
                height: 2,
                borderRadius: 2,
                background: '#4F46E5'
              }}
            />
            <span>{lineLabel}</span>
          </span>
        </div>
      </div>

      <div className="adm-card-body" style={{ paddingTop: 12, paddingBottom: 12 }}>
        <div className="adm-chart-box">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            style={{ width: '100%', height: 'auto', display: 'block' }}
            role="img"
            aria-label={title}
            onMouseLeave={() => setHoverIdx(null)}
          >
            {/* Horizontal grid lines + Left/Right Y ticks */}
            {[0, 0.25, 0.5, 0.75, 1].map((t) => {
              const y = padT + plotH * (1 - t);
              return (
                <g key={t}>
                  <line
                    x1={padL}
                    x2={width - padR}
                    y1={y}
                    y2={y}
                    stroke="rgba(15, 23, 42, 0.07)"
                    strokeDasharray={t === 0 ? undefined : '3 3'}
                  />
                  <text
                    x={padL - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    fontSize="10"
                    fill="#64748B"
                    fontFamily="var(--adm-mono)"
                  >
                    {formatBar(maxBar * t)}
                  </text>
                  <text
                    x={width - padR + 8}
                    y={y + 3.5}
                    textAnchor="start"
                    fontSize="10"
                    fill="#64748B"
                    fontFamily="var(--adm-mono)"
                  >
                    {formatLine(maxLine * t)}
                  </text>
                </g>
              );
            })}

            {/* Bars + Hover zones */}
            {points.map((p, idx) => {
              const cx = padL + slotW * idx + slotW / 2;
              const x = cx - barW / 2;
              const primaryH = (Math.max(0, p.barValue) / maxBar) * plotH;
              const secondaryH = (Math.max(0, p.barSecondary || 0) / maxBar) * plotH;
              const primaryY = padT + plotH - primaryH;
              const secondaryY = primaryY - secondaryH;
              const isHover = hoverIdx === idx;

              return (
                <g
                  key={`${p.date}-${idx}`}
                  onMouseEnter={() => setHoverIdx(idx)}
                  style={{ cursor: 'pointer' }}
                >
                  <rect
                    x={padL + slotW * idx}
                    y={padT}
                    width={slotW}
                    height={plotH}
                    fill={isHover ? 'rgba(15, 23, 42, 0.03)' : 'transparent'}
                  />
                  {primaryH > 0 && (
                    <rect
                      x={x}
                      y={primaryY}
                      width={barW}
                      height={primaryH}
                      rx={3}
                      fill={isHover ? 'rgba(5, 150, 105, 0.85)' : 'rgba(16, 185, 129, 0.62)'}
                    />
                  )}
                  {secondaryH > 0 && (
                    <rect
                      x={x}
                      y={secondaryY}
                      width={barW}
                      height={secondaryH}
                      rx={2}
                      fill={isHover ? 'rgba(220, 38, 38, 0.85)' : 'rgba(220, 38, 38, 0.62)'}
                    />
                  )}
                  {(idx % labelStep === 0 || idx === points.length - 1) && (
                    <text
                      x={cx}
                      y={height - 10}
                      textAnchor="middle"
                      fontSize="10"
                      fill={isHover ? '#0F172A' : '#64748B'}
                      fontWeight={isHover ? 650 : 400}
                      fontFamily="var(--adm-mono)"
                    >
                      {shortDate(p.date)}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Polyline & Markers */}
            {points.length > 1 && (
              <polyline
                fill="none"
                stroke="#4F46E5"
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
                points={polylinePoints}
                pointerEvents="none"
              />
            )}
            {lineCoords.map((c, idx) => (
              <circle
                key={idx}
                cx={c.cx}
                cy={c.cy}
                r={hoverIdx === idx ? 4.2 : 2.6}
                fill="#FFFFFF"
                stroke="#4F46E5"
                strokeWidth="2"
                pointerEvents="none"
              />
            ))}
          </svg>
        </div>
      </div>
    </div>
  );
}

// ==================== Main Component ====================

export function CostLedgerPage({ admin, onToast, requestStepUp }: AdminPageProps) {
  const canRead = hasAdminPermission(admin, ['ai:usage_read', 'plan:read']);
  const canEditBudgets = hasAdminPermission(admin, 'ai:budget_set');
  const canReadConfigs = hasAdminPermission(admin, 'config:read');

  const [tab, setTab] = useState<LedgerTab>('ai');
  const [range, setRange] = useState<CostRange>('7d');

  // AI state
  const [aiSummary, setAiSummary] = useState<AiCostSummary | null>(null);
  const [aiBreakdown, setAiBreakdown] = useState<AiCostBreakdown | null>(null);
  const [aiLoading, setAiLoading] = useState(true);
  const [aiError, setAiError] = useState('');

  // SMS state
  const [smsSummary, setSmsSummary] = useState<SmsCostSummary | null>(null);
  const [smsLoading, setSmsLoading] = useState(false);
  const [smsError, setSmsError] = useState('');

  // Budget Modal state
  const [budgetModalOpen, setBudgetModalOpen] = useState(false);
  const [budgetSubmitting, setBudgetSubmitting] = useState(false);
  const [budgetForm, setBudgetForm] = useState<Record<BudgetFieldKey, string>>({
    dailyCostCnyGlobal: '',
    monthlyCostCnyGlobal: '',
    circuitFailureThreshold: '',
    circuitOpenSec: '',
    dailyTokensFree: '',
    dailyTokensPro: '',
    dailyTokensTeam: ''
  });
  const [budgetFormError, setBudgetFormError] = useState('');
  const budgetModalSeqRef = useRef(0);
  const dirtyFieldsRef = useRef<Set<BudgetFieldKey>>(new Set());

  const loadAiData = useCallback(async (r: CostRange) => {
    setAiLoading(true);
    setAiError('');
    try {
      const [summary, breakdown] = await Promise.all([
        adminApi.getAiCostSummary(r),
        adminApi.getAiCostBreakdown(r)
      ]);
      setAiSummary(summary);
      setAiBreakdown(breakdown);
    } catch (err) {
      setAiError(getErrMsg(err, '加载 AI 成本账本失败'));
    } finally {
      setAiLoading(false);
    }
  }, []);

  const loadSmsData = useCallback(async (r: CostRange) => {
    setSmsLoading(true);
    setSmsError('');
    try {
      const summary = await adminApi.getSmsCostSummary(r);
      setSmsSummary(summary);
    } catch (err) {
      setSmsError(getErrMsg(err, '加载短信成本账本失败'));
    } finally {
      setSmsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!canRead) return;
    if (tab === 'ai') {
      void loadAiData(range);
    } else {
      void loadSmsData(range);
    }
  }, [canRead, tab, range, loadAiData, loadSmsData]);

  function handleRefresh() {
    if (tab === 'ai') {
      void loadAiData(range);
    } else {
      void loadSmsData(range);
    }
  }

  function closeBudgetModal() {
    budgetModalSeqRef.current += 1;
    dirtyFieldsRef.current = new Set();
    setBudgetModalOpen(false);
  }

  function updateBudgetField(field: BudgetFieldKey, value: string) {
    dirtyFieldsRef.current.add(field);
    setBudgetForm((prev) => ({ ...prev, [field]: value }));
  }

  async function openBudgetModal() {
    const openSeq = ++budgetModalSeqRef.current;
    dirtyFieldsRef.current = new Set();
    setBudgetFormError('');
    const initial: Record<BudgetFieldKey, string> = {
      dailyCostCnyGlobal:
        aiSummary?.dailyBudgetCny !== undefined ? String(aiSummary.dailyBudgetCny) : '',
      monthlyCostCnyGlobal:
        aiSummary?.monthlyBudgetCny !== undefined ? String(aiSummary.monthlyBudgetCny) : '',
      circuitFailureThreshold:
        aiSummary?.circuitFailureThreshold !== undefined
          ? String(aiSummary.circuitFailureThreshold)
          : '',
      circuitOpenSec:
        aiSummary?.circuitOpenSec !== undefined ? String(aiSummary.circuitOpenSec) : '',
      dailyTokensFree: '',
      dailyTokensPro: '',
      dailyTokensTeam: ''
    };
    setBudgetForm(initial);
    setBudgetModalOpen(true);

    // Opportunistically prefill Free/Pro/Team daily token quotas from ai config domain
    if (canReadConfigs) {
      try {
        const res = await adminApi.listConfigs('ai');
        if (openSeq !== budgetModalSeqRef.current) return;
        const list = Array.isArray(res?.items) ? res.items : [];
        const byKey = new Map(list.map((it) => [it.configKey, it.value]));
        const dirty = dirtyFieldsRef.current;
        const pick = (
          field: BudgetFieldKey,
          prevVal: string,
          configKey: string,
          onlyWhenEmpty = false
        ): string => {
          if (dirty.has(field)) return prevVal;
          if (onlyWhenEmpty && prevVal) return prevVal;
          const val = byKey.get(configKey);
          return val !== undefined && val !== null ? String(val) : prevVal;
        };

        setBudgetForm((prev) => ({
          dailyCostCnyGlobal: pick(
            'dailyCostCnyGlobal',
            prev.dailyCostCnyGlobal,
            'ai.daily_cost_cny_global',
            true
          ),
          monthlyCostCnyGlobal: pick(
            'monthlyCostCnyGlobal',
            prev.monthlyCostCnyGlobal,
            'ai.monthly_cost_cny_global',
            true
          ),
          circuitFailureThreshold: pick(
            'circuitFailureThreshold',
            prev.circuitFailureThreshold,
            'ai.circuit.failure_threshold',
            true
          ),
          circuitOpenSec: pick(
            'circuitOpenSec',
            prev.circuitOpenSec,
            'ai.circuit.open_sec',
            true
          ),
          dailyTokensFree: pick('dailyTokensFree', prev.dailyTokensFree, 'ai.daily_tokens_free'),
          dailyTokensPro: pick('dailyTokensPro', prev.dailyTokensPro, 'ai.daily_tokens_pro'),
          dailyTokensTeam: pick('dailyTokensTeam', prev.dailyTokensTeam, 'ai.daily_tokens_team')
        }));
      } catch {
        // Non-fatal: user can still input values directly
      }
    }
  }

  async function handleSaveBudgets(e: React.FormEvent) {
    e.preventDefault();
    if (!canEditBudgets || budgetSubmitting) return;
    setBudgetFormError('');

    const payload: Omit<UpdateBudgetsPayload, 'reason'> = {};
    const parseOptNum = (raw: string, label: string, min: number): number | undefined | 'ERR' => {
      const s = raw.trim();
      if (!s) return undefined;
      const n = Number(s);
      if (!Number.isFinite(n) || n < min) {
        setBudgetFormError(`${label} 必须是不少于 ${min} 的有效数字`);
        return 'ERR';
      }
      return n;
    };

    const daily = parseOptNum(budgetForm.dailyCostCnyGlobal, '全站日预算上限', 0);
    if (daily === 'ERR') return;
    const monthly = parseOptNum(budgetForm.monthlyCostCnyGlobal, '全站月预算上限', 0);
    if (monthly === 'ERR') return;
    const threshold = parseOptNum(budgetForm.circuitFailureThreshold, '熔断失败阈值', 1);
    if (threshold === 'ERR') return;
    const openSec = parseOptNum(budgetForm.circuitOpenSec, '熔断持续秒数', 10);
    if (openSec === 'ERR') return;
    const tokFree = parseOptNum(budgetForm.dailyTokensFree, 'Free 日 Token 配额', 0);
    if (tokFree === 'ERR') return;
    const tokPro = parseOptNum(budgetForm.dailyTokensPro, 'Pro 日 Token 配额', 0);
    if (tokPro === 'ERR') return;
    const tokTeam = parseOptNum(budgetForm.dailyTokensTeam, 'Team 日 Token 配额', 0);
    if (tokTeam === 'ERR') return;

    if (daily !== undefined && monthly !== undefined && monthly > 0 && daily > monthly) {
      setBudgetFormError('全站日预算上限不能高于月预算上限');
      return;
    }

    if (daily !== undefined) payload.dailyCostCnyGlobal = daily;
    if (monthly !== undefined) payload.monthlyCostCnyGlobal = monthly;
    if (threshold !== undefined) payload.circuitFailureThreshold = Math.round(threshold);
    if (openSec !== undefined) payload.circuitOpenSec = Math.round(openSec);
    if (tokFree !== undefined) payload.dailyTokensFree = Math.round(tokFree);
    if (tokPro !== undefined) payload.dailyTokensPro = Math.round(tokPro);
    if (tokTeam !== undefined) payload.dailyTokensTeam = Math.round(tokTeam);

    if (Object.keys(payload).length === 0) {
      setBudgetFormError('请至少填写一项需要调整的预算或熔断参数');
      return;
    }

    const step = await requestStepUp({
      title: '更新 AI 预算与熔断策略',
      action: 'ai:budget_set',
      resourceId: undefined,
      impact: '修改全站 AI 成本预算、熔断触发参数及各套餐每日 Token 配额，将即时生效。',
      warnings: [
        daily !== undefined ? `全站日预算调整为 ${fmtCny(daily)}` : '',
        monthly !== undefined ? `全站月预算调整为 ${fmtCny(monthly)}` : '',
        threshold !== undefined ? `熔断连续失败阈值调整为 ${threshold} 次` : ''
      ].filter(Boolean),
      confirmLabel: '验证并更新预算'
    });
    if (!step) return;

    setBudgetSubmitting(true);
    try {
      const res = await adminApi.updateBudgets({ ...payload, reason: step.reason }, step.token);
      const count = res.updatedKeys?.length || Object.keys(payload).length;
      onToast(`已成功更新 ${count} 项预算与熔断配置`, 'success');
      closeBudgetModal();
      await loadAiData(range);
    } catch (err) {
      onToast(getErrMsg(err, '更新预算与熔断配置失败'), 'error');
    } finally {
      setBudgetSubmitting(false);
    }
  }

  // Prepare AI trend points
  const aiTrendPoints: TrendPoint[] = useMemo(() => {
    const series = Array.isArray(aiSummary?.series) ? aiSummary.series : [];
    return series.map((pt) => ({
      date: pt.date,
      barValue: pt.costCny || 0,
      lineValue: pt.requests || 0,
      metaText: `成本 ${fmtCny(pt.costCny)} · 请求 ${fmtInt(pt.requests)} 次 · Token ${fmtTokens(pt.tokens)} · 失败 ${fmtInt(pt.failures)} 次`
    }));
  }, [aiSummary]);

  // Prepare SMS trend points
  const smsTrendPoints: TrendPoint[] = useMemo(() => {
    const series = Array.isArray(smsSummary?.series) ? smsSummary.series : [];
    return series.map((pt) => ({
      date: pt.date,
      barValue: pt.success || 0,
      barSecondary: pt.failed || 0,
      lineValue: pt.costCny || 0,
      metaText: `发送 ${fmtInt(pt.sent)} 条（成功 ${fmtInt(pt.success)} / 失败 ${fmtInt(pt.failed)}）· 成本 ${fmtCny(pt.costCny)}`
    }));
  }, [smsSummary]);

  if (!canRead) {
    return (
      <div className="adm-page">
        <div className="adm-empty-state">
          <SvgIcon name="lock" size={22} />
          <div>当前管理员角色无权查看 AI 与短信成本账本。</div>
        </div>
      </div>
    );
  }

  const dailyPct =
    aiSummary && aiSummary.dailyBudgetCny > 0
      ? Math.min(100, (aiSummary.todayCostCny / aiSummary.dailyBudgetCny) * 100)
      : 0;
  const monthlyPct =
    aiSummary && aiSummary.monthlyBudgetCny > 0
      ? Math.min(100, (aiSummary.monthCostCny / aiSummary.monthlyBudgetCny) * 100)
      : 0;
  const circuitInfo = CIRCUIT_META[aiSummary?.circuitState || 'closed'] || CIRCUIT_META.closed;
  const fallbackRate =
    aiSummary && aiSummary.requestCount > 0
      ? aiSummary.fallbackCount / aiSummary.requestCount
      : 0;

  const byTask = Array.isArray(aiBreakdown?.byTask) ? aiBreakdown.byTask : [];
  const byModel = Array.isArray(aiBreakdown?.byModel) ? aiBreakdown.byModel : [];
  const topUsers = Array.isArray(aiBreakdown?.topUsers) ? aiBreakdown.topUsers : [];
  const maxTaskCost = Math.max(...byTask.map((t) => t.costCny || 0), 0.0001);
  const maxUserCost = Math.max(...topUsers.map((u) => u.costCny || 0), 0.0001);

  const smsFailures = Array.isArray(smsSummary?.byFailureReason) ? smsSummary.byFailureReason : [];
  const smsPurposes = Array.isArray(smsSummary?.byPurpose) ? smsSummary.byPurpose : [];
  const smsProviders = Array.isArray(smsSummary?.byProvider) ? smsSummary.byProvider : [];
  const totalFailureCount = Math.max(
    smsSummary?.failureCount || 0,
    smsFailures.reduce((acc, f) => acc + (f.count || 0), 0),
    1
  );

  const isBusy = tab === 'ai' ? aiLoading : smsLoading;

  return (
    <div className="adm-page">
      {/* Page Header */}
      <div className="adm-page-head">
        <div>
          <h1 className="adm-page-title">AI 与短信成本账本</h1>
          <p className="adm-page-sub">
            监控模型 Token 消耗、成本预算水位、熔断保护状态与短信渠道发送开销
          </p>
        </div>

        <div className="adm-page-actions">
          <div className="adm-tabs" role="group" aria-label="统计时间范围">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`adm-tab${range === opt.value ? ' is-active' : ''}`}
                onClick={() => setRange(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {canEditBudgets && (
            <button
              type="button"
              className="adm-btn adm-btn-sm adm-btn-primary"
              onClick={() => void openBudgetModal()}
            >
              <SvgIcon name="sliders" size={13} />
              <span>预算与熔断配置</span>
            </button>
          )}

          <button
            type="button"
            className="adm-btn adm-btn-sm"
            disabled={isBusy}
            onClick={handleRefresh}
          >
            <SvgIcon name="refresh" size={13} className={isBusy ? 'adm-spin' : undefined} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* Dual Sub-Tabs */}
      <div className="adm-toolbar" style={{ padding: '10px 14px' }}>
        <div className="adm-tabs" role="tablist" aria-label="成本账本切换">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'ai'}
            className={`adm-tab${tab === 'ai' ? ' is-active' : ''}`}
            onClick={() => setTab('ai')}
          >
            <SvgIcon name="sparkles" size={13} />
            <span>AI Token 与成本</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'sms'}
            className={`adm-tab${tab === 'sms' ? ' is-active' : ''}`}
            onClick={() => setTab('sms')}
          >
            <SvgIcon name="message" size={13} />
            <span>短信发送成本</span>
          </button>
        </div>
        <span className="adm-hint">
          {tab === 'ai'
            ? '计费口径：按上游模型单价折算人民币（CNY），预算超限自动触发降级或拦截'
            : '计费口径：按当前短信通道配置单价实时统计发送与失败原因'}
        </span>
      </div>

      {/* ==================== TAB 1: AI LEDGER ==================== */}
      {tab === 'ai' && (
        <>
          {aiLoading ? (
            <div className="adm-loading-state">
              <div className="adm-spinner" />
              <div>正在汇总 AI Token 与成本明细...</div>
            </div>
          ) : aiError ? (
            <div className="adm-empty-state" role="alert">
              <SvgIcon name="alert" size={22} />
              <div style={{ fontWeight: 650, color: '#0F172A' }}>加载 AI 成本数据失败</div>
              <div className="adm-hint">{aiError}</div>
              <button type="button" className="adm-btn adm-btn-sm" onClick={() => void loadAiData(range)}>
                <SvgIcon name="refresh" size={13} />
                <span>重试</span>
              </button>
            </div>
          ) : aiSummary ? (
            <>
              {/* 4 KPI Cards */}
              <div className="adm-kpi-grid">
                <div className="adm-kpi-card">
                  <div className="adm-kpi-top">
                    <span className="adm-kpi-label">区间总成本</span>
                    <span className="adm-badge is-slate">{range}</span>
                  </div>
                  <div className="adm-kpi-value">{fmtCny(aiSummary.totalCostCny)}</div>
                  <div className="adm-kpi-foot">
                    <span>今日 {fmtCny(aiSummary.todayCostCny)}</span>
                    {aiSummary.avg7dDailyCostCny !== undefined && (
                      <span>7 日均 {fmtCny(aiSummary.avg7dDailyCostCny)}/天</span>
                    )}
                  </div>
                </div>

                <div className="adm-kpi-card">
                  <div className="adm-kpi-top">
                    <span className="adm-kpi-label">区间总 Token</span>
                    <span className="adm-badge is-indigo">Prompt + Completion</span>
                  </div>
                  <div className="adm-kpi-value">{fmtTokens(aiSummary.totalTokens)}</div>
                  <div className="adm-kpi-foot">
                    <span>输入 {fmtTokens(aiSummary.promptTokens)}</span>
                    <span>输出 {fmtTokens(aiSummary.completionTokens)}</span>
                  </div>
                </div>

                <div className="adm-kpi-card">
                  <div className="adm-kpi-top">
                    <span className="adm-kpi-label">调用请求与异常率</span>
                    <span
                      className={`adm-badge ${
                        aiSummary.failureRate > 0.1
                          ? 'is-red'
                          : aiSummary.failureRate > 0.03
                            ? 'is-amber'
                            : 'is-emerald'
                      }`}
                    >
                      失败率 {fmtPct(aiSummary.failureRate)}
                    </span>
                  </div>
                  <div className="adm-kpi-value">{fmtInt(aiSummary.requestCount)}</div>
                  <div className="adm-kpi-foot">
                    <span>失败 {fmtInt(aiSummary.failureCount)} 次</span>
                    <span>
                      降级 {fmtInt(aiSummary.fallbackCount)} 次（{fmtPct(fallbackRate)}）
                    </span>
                  </div>
                </div>

                <div className="adm-kpi-card">
                  <div className="adm-kpi-top">
                    <span className="adm-kpi-label">熔断状态与预算水位</span>
                    <span className={`adm-badge ${circuitInfo.badge}`}>
                      <span className={`adm-dot ${circuitInfo.dot}`} style={{ width: 6, height: 6, boxShadow: 'none' }} />
                      <span>{circuitInfo.label}</span>
                    </span>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 2 }}>
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, marginBottom: 4 }}>
                        <span style={{ color: '#64748B' }}>今日预算</span>
                        <span className="adm-mono" style={{ fontWeight: 600 }}>
                          {fmtCny(aiSummary.todayCostCny)} / {fmtCny(aiSummary.dailyBudgetCny, 0)}
                        </span>
                      </div>
                      <div className="adm-progress-track">
                        <div
                          className={`adm-progress-fill ${progressTone(dailyPct)}`}
                          style={{ width: `${dailyPct.toFixed(1)}%` }}
                        />
                      </div>
                    </div>

                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, marginBottom: 4 }}>
                        <span style={{ color: '#64748B' }}>本月预算</span>
                        <span className="adm-mono" style={{ fontWeight: 600 }}>
                          {fmtCny(aiSummary.monthCostCny)} / {fmtCny(aiSummary.monthlyBudgetCny, 0)}
                        </span>
                      </div>
                      <div className="adm-progress-track">
                        <div
                          className={`adm-progress-fill ${progressTone(monthlyPct)}`}
                          style={{ width: `${monthlyPct.toFixed(1)}%` }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Daily Cost & Request SVG Chart */}
              <DualTrendChart
                title="每日 AI 成本与请求量趋势"
                subtitle="悬停任意日期柱条查看当日 Token 与失败明细"
                points={aiTrendPoints}
                barLabel="每日成本（元）"
                lineLabel="每日请求量（次）"
                formatBar={(v) => `¥${v >= 100 ? Math.round(v) : v.toFixed(1)}`}
                formatLine={(v) => `${Math.round(v)}`}
              />

              {/* Breakdown Tables: byTask & byModel */}
              <div className="adm-grid-2">
                {/* 1. By Task Type */}
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <h2 className="adm-card-title">按任务类型分布</h2>
                      <div className="adm-card-sub">
                        批注分析 / PRD 生成 / 原型问答 / 作者评审
                      </div>
                    </div>
                  </div>
                  <div className="adm-table-wrap">
                    <table className="adm-table">
                      <thead>
                        <tr>
                          <th>任务类型</th>
                          <th>请求数</th>
                          <th>Token</th>
                          <th>失败率</th>
                          <th>成本（元）</th>
                        </tr>
                      </thead>
                      <tbody>
                        {byTask.length === 0 ? (
                          <tr>
                            <td colSpan={5} className="adm-table-empty">
                              暂无任务类型消耗数据
                            </td>
                          </tr>
                        ) : (
                          byTask.map((row) => {
                            const ratio = Math.min(100, ((row.costCny || 0) / maxTaskCost) * 100);
                            return (
                              <tr key={row.taskType}>
                                <td>
                                  <div style={{ fontWeight: 600 }}>
                                    {TASK_LABELS[row.taskType] || row.taskType}
                                  </div>
                                  <div className="adm-hint adm-mono">{row.taskType}</div>
                                </td>
                                <td className="adm-mono">{fmtInt(row.requests)}</td>
                                <td className="adm-mono">{fmtTokens(row.tokens)}</td>
                                <td className="adm-mono">
                                  {row.failureRate !== undefined ? (
                                    <span
                                      className={`adm-badge ${
                                        row.failureRate > 0.1
                                          ? 'is-red'
                                          : row.failureRate > 0.03
                                            ? 'is-amber'
                                            : 'is-emerald'
                                      }`}
                                    >
                                      {fmtPct(row.failureRate)}
                                    </span>
                                  ) : (
                                    '-'
                                  )}
                                </td>
                                <td>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 96 }}>
                                    <span className="adm-mono" style={{ fontWeight: 650 }}>
                                      {fmtCny(row.costCny)}
                                    </span>
                                    <div className="adm-bar-track" style={{ height: 5 }}>
                                      <div className="adm-bar-fill" style={{ width: `${ratio}%` }} />
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* 2. By Model & Provider */}
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <h2 className="adm-card-title">按模型与服务商分布</h2>
                      <div className="adm-card-sub">各模型调用量、平均响应耗时与开销</div>
                    </div>
                  </div>
                  <div className="adm-table-wrap">
                    <table className="adm-table">
                      <thead>
                        <tr>
                          <th>服务商 / 模型</th>
                          <th>请求数</th>
                          <th>Token</th>
                          <th>平均耗时</th>
                          <th>成本（元）</th>
                        </tr>
                      </thead>
                      <tbody>
                        {byModel.length === 0 ? (
                          <tr>
                            <td colSpan={5} className="adm-table-empty">
                              暂无模型消耗数据
                            </td>
                          </tr>
                        ) : (
                          byModel.map((row, idx) => (
                            <tr key={`${row.provider}-${row.model}-${idx}`}>
                              <td>
                                <div className="adm-mono" style={{ fontWeight: 650, fontSize: 12.5 }}>
                                  {row.model}
                                </div>
                                <div className="adm-hint">{row.provider}</div>
                              </td>
                              <td className="adm-mono">{fmtInt(row.requests)}</td>
                              <td className="adm-mono">{fmtTokens(row.tokens)}</td>
                              <td className="adm-mono">
                                {row.avgLatencyMs !== undefined
                                  ? `${Math.round(row.avgLatencyMs)} ms`
                                  : '-'}
                              </td>
                              <td className="adm-mono" style={{ fontWeight: 650 }}>
                                {fmtCny(row.costCny)}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {/* 3. Top Users Table */}
              <div className="adm-card">
                <div className="adm-card-head">
                  <div>
                    <h2 className="adm-card-title">消耗 Top 用户榜</h2>
                    <div className="adm-card-sub">识别高频 AI 消耗账号与套餐配额匹配度</div>
                  </div>
                  <span className="adm-badge is-slate">Top {topUsers.length}</span>
                </div>
                <div className="adm-table-wrap">
                  <table className="adm-table">
                    <thead>
                      <tr>
                        <th style={{ width: 64 }}>排名</th>
                        <th>用户</th>
                        <th>套餐</th>
                        <th>请求数</th>
                        <th>总 Token</th>
                        <th>区间成本</th>
                      </tr>
                    </thead>
                    <tbody>
                      {topUsers.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="adm-table-empty">
                            当前时间范围内暂无用户 AI 调用记录
                          </td>
                        </tr>
                      ) : (
                        topUsers.map((u, idx) => {
                          const share = Math.min(100, ((u.costCny || 0) / maxUserCost) * 100);
                          return (
                            <tr key={u.userId}>
                              <td className="adm-mono" style={{ fontWeight: 700, color: idx < 3 ? '#059669' : '#64748B' }}>
                                #{idx + 1}
                              </td>
                              <td>
                                <div style={{ fontWeight: 600 }}>
                                  {u.nickname || u.userId}
                                </div>
                                <div className="adm-hint adm-mono">
                                  {u.email || u.emailMasked || u.phoneMasked || u.userId}
                                </div>
                              </td>
                              <td>
                                <span className="adm-badge is-slate adm-mono">
                                  {u.planCode || '-'}
                                </span>
                              </td>
                              <td className="adm-mono">{fmtInt(u.requests)}</td>
                              <td className="adm-mono">{fmtTokens(u.tokens)}</td>
                              <td>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 160 }}>
                                  <div className="adm-bar-track" style={{ flex: 1, height: 6 }}>
                                    <div className="adm-bar-fill" style={{ width: `${share}%` }} />
                                  </div>
                                  <span className="adm-mono" style={{ fontWeight: 650, minWidth: 68, textAlign: 'right' }}>
                                    {fmtCny(u.costCny)}
                                  </span>
                                </div>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          ) : null}
        </>
      )}

      {/* ==================== TAB 2: SMS LEDGER ==================== */}
      {tab === 'sms' && (
        <>
          {smsLoading ? (
            <div className="adm-loading-state">
              <div className="adm-spinner" />
              <div>正在加载短信渠道成本与送达明细...</div>
            </div>
          ) : smsError ? (
            <div className="adm-empty-state" role="alert">
              <SvgIcon name="alert" size={22} />
              <div style={{ fontWeight: 650, color: '#0F172A' }}>加载短信成本数据失败</div>
              <div className="adm-hint">{smsError}</div>
              <button type="button" className="adm-btn adm-btn-sm" onClick={() => void loadSmsData(range)}>
                <SvgIcon name="refresh" size={13} />
                <span>重试</span>
              </button>
            </div>
          ) : smsSummary ? (
            <>
              {/* 4 KPI Cards */}
              <div className="adm-kpi-grid">
                <div className="adm-kpi-card">
                  <div className="adm-kpi-top">
                    <span className="adm-kpi-label">区间总发送量</span>
                    <span className="adm-badge is-slate">{range}</span>
                  </div>
                  <div className="adm-kpi-value">{fmtInt(smsSummary.totalSent)}</div>
                  <div className="adm-kpi-foot">
                    <span>成功 {fmtInt(smsSummary.successCount)}</span>
                    <span>失败 {fmtInt(smsSummary.failureCount)}</span>
                  </div>
                </div>

                <div className="adm-kpi-card">
                  <div className="adm-kpi-top">
                    <span className="adm-kpi-label">发送成功率</span>
                    <span
                      className={`adm-badge ${
                        smsSummary.successRate >= 0.95
                          ? 'is-emerald'
                          : smsSummary.successRate >= 0.85
                            ? 'is-amber'
                            : 'is-red'
                      }`}
                    >
                      {smsSummary.provider || '主通道'}
                    </span>
                  </div>
                  <div className="adm-kpi-value">{fmtPct(smsSummary.successRate)}</div>
                  <div className="adm-kpi-foot">
                    <span>主通道：{smsSummary.provider || '-'}</span>
                    <span>失败 {fmtInt(smsSummary.failureCount)} 条</span>
                  </div>
                </div>

                <div className="adm-kpi-card">
                  <div className="adm-kpi-top">
                    <span className="adm-kpi-label">区间短信总成本</span>
                    <span className="adm-badge is-indigo">CNY</span>
                  </div>
                  <div className="adm-kpi-value">{fmtCny(smsSummary.totalCostCny)}</div>
                  <div className="adm-kpi-foot">
                    <span>单价 {fmtCny(smsSummary.unitPriceCny, 4)} / 条</span>
                  </div>
                </div>

                <div className="adm-kpi-card">
                  <div className="adm-kpi-top">
                    <span className="adm-kpi-label">失败归因分类</span>
                    <span className={`adm-badge ${smsSummary.failureCount > 0 ? 'is-amber' : 'is-emerald'}`}>
                      {smsFailures.length} 类原因
                    </span>
                  </div>
                  <div className="adm-kpi-value">{fmtInt(smsSummary.failureCount)}</div>
                  <div className="adm-kpi-foot">
                    <span>
                      {smsFailures[0]
                        ? `首要原因：${smsFailures[0].reason}`
                        : '当前区间无发送失败记录'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Daily SMS SVG Chart */}
              <DualTrendChart
                title="每日短信发送量与成本趋势"
                subtitle="绿色柱为发送成功条数，红色叠柱为失败条数，折线为当日成本"
                points={smsTrendPoints}
                barLabel="成功条数"
                barSecondaryLabel="失败条数"
                lineLabel="每日成本（元）"
                formatBar={(v) => `${Math.round(v)}`}
                formatLine={(v) => `¥${v >= 100 ? Math.round(v) : v.toFixed(2)}`}
              />

              {/* Failure Reason & Purpose / Provider Distributions */}
              <div className="adm-grid-2">
                {/* Failure Reasons */}
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <h2 className="adm-card-title">失败原因分布</h2>
                      <div className="adm-card-sub">用于定位通道频控、空号或模板签名异常</div>
                    </div>
                  </div>
                  <div className="adm-card-body">
                    {smsFailures.length === 0 ? (
                      <div className="adm-table-empty" style={{ padding: '24px 0' }}>
                        当前区间内无短信发送失败记录。
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
                        {smsFailures.map((f, idx) => {
                          const pct = Math.min(100, ((f.count || 0) / totalFailureCount) * 100);
                          return (
                            <div key={`${f.reason}-${idx}`} className="adm-bar-row">
                              <span className="adm-truncate" title={f.reason} style={{ fontWeight: 550 }}>
                                {f.reason || '未知错误'}
                              </span>
                              <div className="adm-bar-track">
                                <div
                                  className="adm-bar-fill"
                                  style={{ width: `${pct}%`, background: '#DC2626' }}
                                />
                              </div>
                              <span className="adm-mono" style={{ fontSize: 12, fontWeight: 600 }}>
                                {fmtInt(f.count)} ({pct.toFixed(1)}%)
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {/* Purpose & Provider */}
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <h2 className="adm-card-title">用途与渠道分布</h2>
                      <div className="adm-card-sub">按业务场景与上游通道拆分发送量及开销</div>
                    </div>
                  </div>
                  <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 650, color: '#334155', marginBottom: 8 }}>
                        按发送用途
                      </div>
                      {smsPurposes.length === 0 ? (
                        <div className="adm-hint">暂无用途维度明细。</div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          {smsPurposes.map((p) => {
                            const ratio =
                              smsSummary.totalSent > 0
                                ? Math.min(100, (p.count / smsSummary.totalSent) * 100)
                                : 0;
                            return (
                              <div key={p.purpose} className="adm-bar-row">
                                <span className="adm-truncate">
                                  {SMS_PURPOSE_LABELS[p.purpose] || p.purpose}
                                </span>
                                <div className="adm-bar-track">
                                  <div className="adm-bar-fill" style={{ width: `${ratio}%` }} />
                                </div>
                                <span className="adm-mono" style={{ fontSize: 12 }}>
                                  {fmtInt(p.count)}
                                  {p.costCny !== undefined ? ` · ${fmtCny(p.costCny)}` : ''}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {smsProviders.length > 0 && (
                      <div>
                        <div style={{ fontSize: 12, fontWeight: 650, color: '#334155', marginBottom: 8 }}>
                          按上游通道
                        </div>
                        <div className="adm-table-wrap">
                          <table className="adm-table">
                            <thead>
                              <tr>
                                <th>通道</th>
                                <th>发送量</th>
                                <th>成功率</th>
                                <th>成本</th>
                              </tr>
                            </thead>
                            <tbody>
                              {smsProviders.map((prov) => (
                                <tr key={prov.provider}>
                                  <td className="adm-mono" style={{ fontWeight: 600 }}>
                                    {prov.provider}
                                  </td>
                                  <td className="adm-mono">{fmtInt(prov.count)}</td>
                                  <td className="adm-mono">{fmtPct(prov.successRate)}</td>
                                  <td className="adm-mono">{fmtCny(prov.costCny)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </>
          ) : null}
        </>
      )}

      {/* ==================== Budget & Circuit Breaker Modal ==================== */}
      {budgetModalOpen && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-budget-modal-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !budgetSubmitting) {
              closeBudgetModal();
            }
          }}
        >
          <div className="adm-modal is-lg" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <h3 id="adm-budget-modal-title" className="adm-modal-title">
                  AI 成本预算与熔断策略配置
                </h3>
                <span className="adm-badge is-red">需二次验证</span>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={budgetSubmitting}
                onClick={closeBudgetModal}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={handleSaveBudgets}>
              <div className="adm-modal-body">
                <div className="adm-hint">
                  留空的字段将保持现有配置不变；提交后将触发高危操作二次验证（Step-Up）并写入配置变更与审计日志。
                </div>

                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="b-daily-cny">
                      <span>全站每日成本上限（元）</span>
                    </label>
                    <input
                      id="b-daily-cny"
                      type="number"
                      step="any"
                      min={0}
                      className="adm-input adm-mono"
                      placeholder="例如 500"
                      value={budgetForm.dailyCostCnyGlobal}
                      disabled={budgetSubmitting}
                      onChange={(e) => updateBudgetField('dailyCostCnyGlobal', e.target.value)}
                    />
                  </div>

                  <div className="adm-field">
                    <label className="adm-label" htmlFor="b-monthly-cny">
                      <span>全站每月成本上限（元）</span>
                    </label>
                    <input
                      id="b-monthly-cny"
                      type="number"
                      step="any"
                      min={0}
                      className="adm-input adm-mono"
                      placeholder="例如 10000"
                      value={budgetForm.monthlyCostCnyGlobal}
                      disabled={budgetSubmitting}
                      onChange={(e) => updateBudgetField('monthlyCostCnyGlobal', e.target.value)}
                    />
                  </div>

                  <div className="adm-field">
                    <label className="adm-label" htmlFor="b-circuit-fail">
                      <span>熔断连续失败阈值（次）</span>
                    </label>
                    <input
                      id="b-circuit-fail"
                      type="number"
                      step={1}
                      min={1}
                      className="adm-input adm-mono"
                      placeholder="例如 10"
                      value={budgetForm.circuitFailureThreshold}
                      disabled={budgetSubmitting}
                      onChange={(e) => updateBudgetField('circuitFailureThreshold', e.target.value)}
                    />
                  </div>

                  <div className="adm-field">
                    <label className="adm-label" htmlFor="b-circuit-sec">
                      <span>熔断打开持续时长（秒）</span>
                    </label>
                    <input
                      id="b-circuit-sec"
                      type="number"
                      step={1}
                      min={10}
                      className="adm-input adm-mono"
                      placeholder="例如 120"
                      value={budgetForm.circuitOpenSec}
                      disabled={budgetSubmitting}
                      onChange={(e) => updateBudgetField('circuitOpenSec', e.target.value)}
                    />
                  </div>
                </div>

                <div style={{ borderTop: '1px solid rgba(15, 23, 42, 0.07)', paddingTop: 12 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 650, color: '#0F172A', marginBottom: 10 }}>
                    各套餐每日 Token 配额上限
                  </div>
                  <div className="adm-grid-3">
                    <div className="adm-field">
                      <label className="adm-label" htmlFor="b-tok-free">
                        <span>Free 免费版</span>
                      </label>
                      <input
                        id="b-tok-free"
                        type="number"
                        step={1000}
                        min={0}
                        className="adm-input adm-mono"
                        placeholder="例如 20000"
                        value={budgetForm.dailyTokensFree}
                        disabled={budgetSubmitting}
                        onChange={(e) => updateBudgetField('dailyTokensFree', e.target.value)}
                      />
                    </div>
                    <div className="adm-field">
                      <label className="adm-label" htmlFor="b-tok-pro">
                        <span>Pro 专业版</span>
                      </label>
                      <input
                        id="b-tok-pro"
                        type="number"
                        step={1000}
                        min={0}
                        className="adm-input adm-mono"
                        placeholder="例如 300000"
                        value={budgetForm.dailyTokensPro}
                        disabled={budgetSubmitting}
                        onChange={(e) => updateBudgetField('dailyTokensPro', e.target.value)}
                      />
                    </div>
                    <div className="adm-field">
                      <label className="adm-label" htmlFor="b-tok-team">
                        <span>Team 团队版</span>
                      </label>
                      <input
                        id="b-tok-team"
                        type="number"
                        step={1000}
                        min={0}
                        className="adm-input adm-mono"
                        placeholder="例如 500000"
                        value={budgetForm.dailyTokensTeam}
                        disabled={budgetSubmitting}
                        onChange={(e) => updateBudgetField('dailyTokensTeam', e.target.value)}
                      />
                    </div>
                  </div>
                </div>

                {budgetFormError && (
                  <div className="adm-err-text" role="alert">
                    {budgetFormError}
                  </div>
                )}
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={budgetSubmitting}
                  onClick={closeBudgetModal}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-danger"
                  disabled={budgetSubmitting}
                >
                  <SvgIcon name="shield" size={14} />
                  <span>{budgetSubmitting ? '保存中...' : '验证并保存预算配置'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default CostLedgerPage;
