import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '../../Icons';
import {
  adminApi,
  AdminApiError,
  ConsistencyCheckResult,
  hasAdminPermission,
  HealthLevel,
  OverviewHealth,
  OverviewMetrics,
  OverviewTodoItem,
  OverviewTodos,
  OverviewTrendPoint
} from '../adminApi';
import type { AdminPageProps, AdminTab } from '../AdminApp';

type TrendMetricKey = 'newUsers' | 'uploads' | 'aiCostCny' | 'views';
type ChartViewMode = 'area' | 'bar';

interface TrendMetricMeta {
  key: TrendMetricKey;
  label: string;
  unit: string;
  color: string;
  fillStart: string;
  fillEnd: string;
  format: (v: number) => string;
}

const TREND_METRICS: TrendMetricMeta[] = [
  {
    key: 'newUsers',
    label: '新增用户',
    unit: '人',
    color: '#059669',
    fillStart: 'rgba(16, 185, 129, 0.24)',
    fillEnd: 'rgba(16, 185, 129, 0.01)',
    format: (v) => `${Math.round(v).toLocaleString('zh-CN')} 人`
  },
  {
    key: 'uploads',
    label: '上传量',
    unit: '次',
    color: '#0F172A',
    fillStart: 'rgba(15, 23, 42, 0.16)',
    fillEnd: 'rgba(15, 23, 42, 0.01)',
    format: (v) => `${Math.round(v).toLocaleString('zh-CN')} 次`
  },
  {
    key: 'aiCostCny',
    label: 'AI 成本',
    unit: '元',
    color: '#4F46E5',
    fillStart: 'rgba(79, 70, 229, 0.22)',
    fillEnd: 'rgba(79, 70, 229, 0.01)',
    format: (v) => `¥${v.toFixed(2)}`
  },
  {
    key: 'views',
    label: '访问量',
    unit: '次',
    color: '#D97706',
    fillStart: 'rgba(217, 119, 6, 0.22)',
    fillEnd: 'rgba(217, 119, 6, 0.01)',
    format: (v) => `${Math.round(v).toLocaleString('zh-CN')} 次`
  }
];

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof AdminApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function formatBytes(bytes?: number | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function formatNumber(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '0';
  return Math.round(n).toLocaleString('zh-CN');
}

function formatCurrency(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '¥0.00';
  if (n > 0 && n < 0.01) return `¥${n.toFixed(4)}`;
  return `¥${n.toFixed(2)}`;
}

function formatPercent(ratio?: number | null, digits = 2): string {
  if (ratio === undefined || ratio === null || !Number.isFinite(ratio)) {
    return `${(0).toFixed(digits)}%`;
  }
  return `${(ratio * 100).toFixed(digits)}%`;
}

function formatUptime(sec?: number | null): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '--';
  const days = Math.floor(sec / 86400);
  const hours = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `${days}天 ${hours}小时`;
  if (hours > 0) return `${hours}小时 ${mins}分`;
  return `${Math.max(1, mins)}分钟`;
}

function formatTime(val?: string | number | null): string {
  if (!val) return '--';
  const d = typeof val === 'number' ? new Date(val < 1e12 ? val * 1000 : val) : new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function formatShortDate(raw: string): string {
  if (!raw) return '--';
  const m = raw.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    return `${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  return raw.slice(-5);
}

function mapHealthTone(level?: HealthLevel | string): 'ok' | 'warn' | 'error' {
  if (level === 'ok' || level === 'healthy') return 'ok';
  if (level === 'warn' || level === 'degraded') return 'warn';
  if (level === 'error' || level === 'critical') return 'error';
  return 'warn';
}

function mapHealthLabel(level?: HealthLevel | string): string {
  switch (level) {
    case 'ok':
    case 'healthy':
      return '运行正常';
    case 'warn':
    case 'degraded':
      return '降级预警';
    case 'error':
    case 'critical':
      return '异常告警';
    default:
      return '未知状态';
  }
}

function resolveTargetTab(item: OverviewTodoItem): AdminTab {
  const validTabs: AdminTab[] = [
    'overview',
    'users',
    'projects',
    'review',
    'config',
    'cost',
    'risk',
    'audit'
  ];
  if (item.targetTab && validTabs.includes(item.targetTab as AdminTab)) {
    return item.targetTab as AdminTab;
  }
  switch (item.kind) {
    case 'report':
    case 'appeal':
      return 'review';
    case 'approval':
    case 'backup':
      return 'audit';
    case 'pending_apply':
      return 'config';
    case 'alert':
      return 'risk';
    default:
      return 'overview';
  }
}

function formatDeltaDisplay(delta?: number | null): { text: string; tone: 'up' | 'down' | 'neutral' } {
  if (delta === undefined || delta === null || !Number.isFinite(delta)) {
    return { text: '持平 0%', tone: 'neutral' };
  }
  if (delta > 0) {
    return { text: `+${Number(delta.toFixed(1))}%`, tone: 'up' };
  }
  if (delta < 0) {
    return { text: `${Number(delta.toFixed(1))}%`, tone: 'down' };
  }
  return { text: '0%', tone: 'neutral' };
}

// ==================== Minimal 1.75px Inline SVG Icons ====================

function SvgIcon({
  children,
  size = 15
}: {
  children: React.ReactNode;
  size?: number;
}) {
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
      style={{ flexShrink: 0 }}
    >
      {children}
    </svg>
  );
}

function UsersIcon({ size = 15 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3 19.5c0-3.1 2.7-5.5 6-5.5s6 2.4 6 5.5" />
      <path d="M16.5 6.5a3 3 0 0 1 0 5.5" />
      <path d="M21 19.5c0-2.3-1.4-4.2-3.5-5" />
    </SvgIcon>
  );
}

function PulseIcon({ size = 15 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M3 12h4l2.5-6 4 12 2.5-6H21" />
    </SvgIcon>
  );
}

function AlertTriangleIcon({ size = 15 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M10.3 4.2 2.6 18a1.8 1.8 0 0 0 1.6 2.7h15.6a1.8 1.8 0 0 0 1.6-2.7L13.7 4.2a1.8 1.8 0 0 0-3.4 0Z" />
      <path d="M12 9.5v4.5" />
      <path d="M12 17.2h.01" />
    </SvgIcon>
  );
}

function BarChartIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M5 19V11" />
      <path d="M12 19V5" />
      <path d="M19 19V8" />
    </SvgIcon>
  );
}

function LineChartIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M4 17 9 11l4 3 7-8" />
      <path d="M4 20h16" />
    </SvgIcon>
  );
}

function ChecklistIcon({ size = 15 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M9 6h11" />
      <path d="M9 12h11" />
      <path d="M9 18h11" />
      <path d="M4 6.5 5.2 7.7 7.2 5.3" />
      <path d="M4 12.5 5.2 13.7 7.2 11.3" />
      <path d="M4 18.5 5.2 19.7 7.2 17.3" />
    </SvgIcon>
  );
}

// ==================== Pure SVG 7-Day Trend Chart ====================

function TrendChartSvg({
  points,
  metric,
  viewMode
}: {
  points: OverviewTrendPoint[];
  metric: TrendMetricMeta;
  viewMode: ChartViewMode;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const values = useMemo(
    () => points.map((p) => Number(p[metric.key] ?? 0)),
    [points, metric.key]
  );

  const maxVal = useMemo(() => {
    const m = Math.max(...values, 0);
    if (m <= 0) return 10;
    const mag = Math.pow(10, Math.floor(Math.log10(m)));
    return Math.ceil((m * 1.15) / mag) * mag;
  }, [values]);

  const width = 640;
  const height = 228;
  const padL = 52;
  const padR = 18;
  const padT = 18;
  const padB = 34;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const count = points.length;
  const getX = (idx: number) => {
    if (count <= 1) return padL + innerW / 2;
    return padL + (idx / (count - 1)) * innerW;
  };
  const getBarCenterX = (idx: number) => {
    const slot = innerW / Math.max(1, count);
    return padL + slot * idx + slot / 2;
  };
  const getY = (val: number) => {
    const ratio = Math.min(1, Math.max(0, val / maxVal));
    return padT + innerH * (1 - ratio);
  };

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((r) => ({
    y: padT + innerH * (1 - r),
    value: maxVal * r
  }));

  const lineCoords = points.map((p, idx) => ({
    x: viewMode === 'area' ? getX(idx) : getBarCenterX(idx),
    y: getY(values[idx]),
    val: values[idx],
    point: p
  }));

  const linePath = lineCoords
    .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(' ');

  const areaPath =
    lineCoords.length > 0
      ? `${linePath} L ${lineCoords[lineCoords.length - 1].x.toFixed(1)} ${(padT + innerH).toFixed(1)} L ${lineCoords[0].x.toFixed(1)} ${(padT + innerH).toFixed(1)} Z`
      : '';

  const barWidth = Math.min(44, Math.max(16, (innerW / Math.max(1, count)) * 0.52));
  const gradientId = `admTrendGrad-${metric.key}`;

  const hovered = hoverIdx !== null && lineCoords[hoverIdx] ? lineCoords[hoverIdx] : null;

  const summary = useMemo(() => {
    if (values.length === 0) return { total: 0, avg: 0, peakVal: 0, peakDate: '--' };
    const total = values.reduce((a, b) => a + b, 0);
    const avg = total / values.length;
    let peakIdx = 0;
    for (let i = 1; i < values.length; i += 1) {
      if (values[i] > values[peakIdx]) peakIdx = i;
    }
    return {
      total,
      avg,
      peakVal: values[peakIdx],
      peakDate: points[peakIdx]?.date || '--'
    };
  }, [values, points]);

  if (points.length === 0) {
    return (
      <div className="adm-table-empty" style={{ padding: '48px 16px' }}>
        暂无近 7 日趋势采样数据
      </div>
    );
  }

  return (
    <div className="adm-chart-box">
      <div style={{ position: 'relative', width: '100%' }}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}
          role="img"
          aria-label={`近 7 日${metric.label}趋势图`}
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={metric.fillStart} />
              <stop offset="100%" stopColor={metric.fillEnd} />
            </linearGradient>
          </defs>

          {/* Horizontal Grid Lines & Y-Axis Ticks */}
          {yTicks.map((tick, idx) => (
            <g key={idx}>
              <line
                x1={padL}
                y1={tick.y}
                x2={width - padR}
                y2={tick.y}
                stroke={idx === 0 ? 'rgba(15, 23, 42, 0.12)' : 'rgba(15, 23, 42, 0.06)'}
                strokeDasharray={idx === 0 ? undefined : '3 3'}
                strokeWidth={1}
              />
              <text
                x={padL - 8}
                y={tick.y + 3.5}
                textAnchor="end"
                fontSize={10.5}
                fill="#64748B"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {metric.key === 'aiCostCny'
                  ? `¥${tick.value.toFixed(tick.value < 10 ? 1 : 0)}`
                  : Math.round(tick.value).toLocaleString('zh-CN')}
              </text>
            </g>
          ))}

          {/* Area + Line View */}
          {viewMode === 'area' && (
            <>
              <path d={areaPath} fill={`url(#${gradientId})`} />
              <path
                d={linePath}
                fill="none"
                stroke={metric.color}
                strokeWidth={2.2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {hovered && (
                <line
                  x1={hovered.x}
                  y1={padT}
                  x2={hovered.x}
                  y2={padT + innerH}
                  stroke="rgba(15, 23, 42, 0.16)"
                  strokeDasharray="3 3"
                  strokeWidth={1}
                />
              )}
              {lineCoords.map((c, idx) => {
                const isHover = hoverIdx === idx;
                return (
                  <g key={idx}>
                    <circle
                      cx={c.x}
                      cy={c.y}
                      r={isHover ? 5.5 : 3.4}
                      fill="#FFFFFF"
                      stroke={metric.color}
                      strokeWidth={isHover ? 2.6 : 2}
                    />
                  </g>
                );
              })}
            </>
          )}

          {/* Bar View */}
          {viewMode === 'bar' &&
            lineCoords.map((c, idx) => {
              const isHover = hoverIdx === idx;
              const barH = Math.max(2, padT + innerH - c.y);
              return (
                <rect
                  key={idx}
                  x={c.x - barWidth / 2}
                  y={c.y}
                  width={barWidth}
                  height={barH}
                  rx={5}
                  fill={metric.color}
                  fillOpacity={isHover ? 0.92 : 0.72}
                />
              );
            })}

          {/* X-Axis Labels */}
          {lineCoords.map((c, idx) => (
            <text
              key={idx}
              x={c.x}
              y={height - 10}
              textAnchor="middle"
              fontSize={11}
              fontWeight={hoverIdx === idx ? 700 : 500}
              fill={hoverIdx === idx ? '#0F172A' : '#64748B'}
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {formatShortDate(c.point.date)}
            </text>
          ))}

          {/* Interactive Hover Columns */}
          {lineCoords.map((c, idx) => {
            const colW = innerW / Math.max(1, count);
            const colX =
              viewMode === 'area'
                ? Math.max(padL, c.x - colW / 2)
                : padL + colW * idx;
            return (
              <rect
                key={`hit-${idx}`}
                x={colX}
                y={padT}
                width={colW}
                height={innerH + padB}
                fill="transparent"
                style={{ cursor: 'crosshair' }}
                onMouseEnter={() => setHoverIdx(idx)}
                onClick={() => setHoverIdx(idx)}
              />
            );
          })}
        </svg>

        {/* Floating Hover Tooltip */}
        {hovered && (
          <div
            style={{
              position: 'absolute',
              top: 6,
              left: `${Math.min(72, Math.max(8, (hovered.x / width) * 100 - 12))}%`,
              pointerEvents: 'none',
              background: 'rgba(15, 23, 42, 0.92)',
              color: '#FFFFFF',
              borderRadius: 10,
              padding: '8px 11px',
              fontSize: 11.5,
              lineHeight: 1.55,
              minWidth: 148,
              border: '1px solid rgba(255, 255, 255, 0.12)',
              zIndex: 4
            }}
          >
            <div style={{ fontWeight: 700, marginBottom: 3, color: '#E2E8F0' }}>
              {hovered.point.date}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ color: '#94A3B8' }}>{metric.label}</span>
              <span className="adm-mono" style={{ fontWeight: 700 }}>
                {metric.format(hovered.val)}
              </span>
            </div>
            <div
              style={{
                marginTop: 4,
                paddingTop: 4,
                borderTop: '1px solid rgba(255,255,255,0.1)',
                display: 'grid',
                gridTemplateColumns: '1fr auto',
                gap: '2px 10px',
                fontSize: 10.5,
                color: '#CBD5E1'
              }}
            >
              <span>新增用户</span>
              <span className="adm-mono">{formatNumber(hovered.point.newUsers)}</span>
              <span>上传量</span>
              <span className="adm-mono">{formatNumber(hovered.point.uploads)}</span>
              <span>AI 成本</span>
              <span className="adm-mono">{formatCurrency(hovered.point.aiCostCny)}</span>
              <span>访问量</span>
              <span className="adm-mono">{formatNumber(hovered.point.views)}</span>
            </div>
          </div>
        )}
      </div>

      {/* 7-Day Trend Summary Footer */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
          gap: 10,
          paddingTop: 10,
          borderTop: '1px solid var(--adm-line)'
        }}
      >
        <div>
          <div className="adm-hint">近 7 日累计</div>
          <div className="adm-num" style={{ fontSize: 14, fontWeight: 700, marginTop: 2 }}>
            {metric.format(summary.total)}
          </div>
        </div>
        <div>
          <div className="adm-hint">日均均值</div>
          <div className="adm-num" style={{ fontSize: 14, fontWeight: 700, marginTop: 2 }}>
            {metric.key === 'aiCostCny'
              ? formatCurrency(summary.avg)
              : `${summary.avg.toFixed(1)} ${metric.unit}`}
          </div>
        </div>
        <div>
          <div className="adm-hint">峰值 ({formatShortDate(summary.peakDate)})</div>
          <div className="adm-num" style={{ fontSize: 14, fontWeight: 700, marginTop: 2 }}>
            {metric.format(summary.peakVal)}
          </div>
        </div>
      </div>
    </div>
  );
}

// ==================== Main Overview Page ====================

export function OverviewPage({ admin, onToast, onNavigate }: AdminPageProps) {
  const [metrics, setMetrics] = useState<OverviewMetrics | null>(null);
  const [health, setHealth] = useState<OverviewHealth | null>(null);
  const [todos, setTodos] = useState<OverviewTodos | null>(null);
  const [consistency, setConsistency] = useState<ConsistencyCheckResult | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [partialErrors, setPartialErrors] = useState<string[]>([]);
  const [lastUpdated, setLastUpdated] = useState<string>('');

  const [activeMetricKey, setActiveMetricKey] = useState<TrendMetricKey>('newUsers');
  const [chartViewMode, setChartViewMode] = useState<ChartViewMode>('area');
  const [consistencyExpanded, setConsistencyExpanded] = useState(false);

  const canReadConfig = hasAdminPermission(admin, 'config:read');
  const canReview = hasAdminPermission(admin, [
    'report:read',
    'pin:moderate',
    'content:takedown_451',
    'appeal:decide'
  ]);
  const canAudit = hasAdminPermission(admin, [
    'audit:read',
    'op:backup_run',
    'op:cache_flush',
    'op:job_rerun'
  ]);

  const loadAll = useCallback(
    async (silent = false) => {
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      setPartialErrors([]);

      const tasks: [
        Promise<OverviewMetrics>,
        Promise<OverviewHealth>,
        Promise<OverviewTodos>,
        Promise<ConsistencyCheckResult | null>
      ] = [
        adminApi.getOverviewMetrics(),
        adminApi.getOverviewHealth(),
        adminApi.getOverviewTodos(),
        canReadConfig ? adminApi.getConsistencyCheck() : Promise.resolve(null)
      ];

      const [mRes, hRes, tRes, cRes] = await Promise.allSettled(tasks);
      const errs: string[] = [];

      if (mRes.status === 'fulfilled') {
        setMetrics(mRes.value);
      } else {
        errs.push(`核心指标：${extractErrorMessage(mRes.reason, '加载失败')}`);
      }

      if (hRes.status === 'fulfilled') {
        setHealth(hRes.value);
      } else {
        errs.push(`健康状态：${extractErrorMessage(hRes.reason, '加载失败')}`);
      }

      if (tRes.status === 'fulfilled') {
        setTodos(tRes.value);
      } else {
        errs.push(`待办队列：${extractErrorMessage(tRes.reason, '加载失败')}`);
      }

      if (cRes.status === 'fulfilled') {
        setConsistency(cRes.value);
      }

      if (mRes.status === 'rejected' && hRes.status === 'rejected' && tRes.status === 'rejected') {
        setError(errs.join('；'));
      } else if (errs.length > 0) {
        setPartialErrors(errs);
      }

      setLastUpdated(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
      setLoading(false);
      setRefreshing(false);
    },
    [canReadConfig]
  );

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  const handleManualRefresh = async () => {
    await loadAll(true);
    onToast('运营总览数据已刷新', 'success');
  };

  const activeMetric =
    TREND_METRICS.find((m) => m.key === activeMetricKey) || TREND_METRICS[0];

  const trends7d = useMemo(() => {
    if (!metrics?.trends7d || !Array.isArray(metrics.trends7d)) return [];
    return metrics.trends7d;
  }, [metrics]);

  // Budget Progress Calculations
  const aiTodayCost = metrics?.todayAiCostCny ?? 0;
  const aiDailyBudget = metrics?.aiDailyBudgetCny ?? 0;
  const budgetPct =
    aiDailyBudget > 0 ? Math.min(100, (aiTodayCost / aiDailyBudget) * 100) : 0;
  const budgetTone =
    budgetPct >= 90 ? 'is-danger' : budgetPct >= 75 ? 'is-warn' : '';

  // Health Strip Computed Tones
  const diskPct = health?.diskUsagePercent ?? 0;
  const diskWarn = health?.diskWarnPercent ?? 80;
  const diskFreeze = health?.diskFreezePercent ?? 92;
  const diskTone: 'ok' | 'warn' | 'error' =
    diskPct >= diskFreeze ? 'error' : diskPct >= diskWarn ? 'warn' : 'ok';

  const api5xx = health?.api5xxRate ?? 0;
  const api5xxTone: 'ok' | 'warn' | 'error' =
    api5xx >= 0.02 ? 'error' : api5xx >= 0.005 ? 'warn' : 'ok';

  const p95Ms = health?.p95LatencyMs ?? 0;
  const p95Tone: 'ok' | 'warn' | 'error' =
    p95Ms >= 1500 ? 'error' : p95Ms >= 500 ? 'warn' : 'ok';

  const llmState = health?.llmCircuitState || 'closed';
  const llmTone: 'ok' | 'warn' | 'error' =
    llmState === 'open' ? 'error' : llmState === 'half_open' ? 'warn' : 'ok';
  const llmLabel =
    llmState === 'closed'
      ? '正常闭合'
      : llmState === 'half_open'
        ? '半开探测'
        : '已熔断';

  const smsFailureRate = health?.smsFailureRate;
  const smsBaseTone = mapHealthTone(health?.smsChannelStatus);
  const smsRateTone: 'ok' | 'warn' | 'error' =
    typeof smsFailureRate === 'number' && Number.isFinite(smsFailureRate)
      ? smsFailureRate >= 0.3
        ? 'error'
        : smsFailureRate >= 0.15
          ? 'warn'
          : 'ok'
      : 'ok';
  const smsTone: 'ok' | 'warn' | 'error' =
    smsBaseTone === 'error' || smsRateTone === 'error'
      ? 'error'
      : smsBaseTone === 'warn' || smsRateTone === 'warn'
        ? 'warn'
        : 'ok';

  const consistencyIssues = useMemo(() => {
    if (!consistency?.items || !Array.isArray(consistency.items)) return [];
    return consistency.items.filter((i) => i.severity === 'error' || i.severity === 'warn');
  }, [consistency]);

  const hasConsistencyDrift =
    Boolean(consistency) &&
    (!consistency!.passed ||
      (consistency!.errorCount ?? 0) > 0 ||
      (consistency!.warnCount ?? 0) > 0 ||
      consistencyIssues.length > 0);

  const userDelta = formatDeltaDisplay(metrics?.todayNewUsersDelta);
  const projDelta = formatDeltaDisplay(metrics?.activeProjectsDelta);
  const uploadDelta = formatDeltaDisplay(metrics?.uploads24hDelta);

  const todoSummaryCards = [
    {
      key: 'reports',
      label: '待处理举报工单',
      count: todos?.openReportsCount ?? 0,
      tab: 'review' as AdminTab,
      allowed: canReview,
      hint: '前往审核工单队列'
    },
    {
      key: 'approvals',
      label: '待双人复核审批',
      count: todos?.pendingApprovalsCount ?? 0,
      tab: 'audit' as AdminTab,
      allowed: canAudit,
      hint: '前往双人复核中心'
    },
    {
      key: 'configs',
      label: '待生效联动配置',
      count: todos?.pendingApplyConfigsCount ?? 0,
      tab: 'config' as AdminTab,
      allowed: canReadConfig,
      hint: '核对重启或 Nginx 联动项'
    },
    {
      key: 'appeals',
      label: '待处理用户申诉',
      count: todos?.openAppealsCount ?? 0,
      tab: 'review' as AdminTab,
      allowed: canReview,
      hint: '前往申诉裁决面板'
    }
  ];

  const todoItems = useMemo(() => {
    if (!todos?.items || !Array.isArray(todos.items)) return [];
    return todos.items;
  }, [todos]);

  if (loading && !metrics && !health && !todos) {
    return (
      <div className="adm-page">
        <div className="adm-page-head">
          <div>
            <h1 className="adm-page-title">运营与健康总览</h1>
            <p className="adm-page-sub">正在汇聚平台核心运营指标、系统健康水位与待办队列...</p>
          </div>
        </div>
        <div className="adm-loading-state">
          <div className="adm-spinner" />
          <span>加载总览数据中...</span>
        </div>
      </div>
    );
  }

  if (error && !metrics && !health && !todos) {
    return (
      <div className="adm-page">
        <div className="adm-page-head">
          <div>
            <h1 className="adm-page-title">运营与健康总览</h1>
            <p className="adm-page-sub">实时掌握平台用户增长、内容上传、AI 成本与运行水位</p>
          </div>
        </div>
        <div className="adm-empty-state" role="alert">
          <AlertTriangleIcon size={24} />
          <div style={{ fontWeight: 650, color: 'var(--adm-ink)' }}>总览数据加载失败</div>
          <div className="adm-hint" style={{ maxWidth: 480 }}>
            {error}
          </div>
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            onClick={() => void loadAll(false)}
          >
            <Icon name="refresh" size={13} />
            <span>重新加载</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="adm-page">
      {/* Page Header */}
      <div className="adm-page-head">
        <div>
          <h1 className="adm-page-title">运营与健康总览</h1>
          <p className="adm-page-sub">
            平台核心指标、服务健康状态与高优先级治理待办
            {lastUpdated ? ` · 最近同步 ${lastUpdated}` : ''}
          </p>
        </div>
        <div className="adm-page-actions">
          {canReadConfig && (
            <button
              type="button"
              className="adm-btn adm-btn-sm"
              onClick={() => onNavigate('config')}
            >
              <Icon name="sliders" size={13} />
              <span>系统配置</span>
            </button>
          )}
          <button
            type="button"
            className="adm-btn adm-btn-sm adm-btn-primary"
            disabled={refreshing}
            onClick={() => void handleManualRefresh()}
          >
            <Icon name="refresh" size={13} className={refreshing ? 'adm-spin' : undefined} />
            <span>{refreshing ? '刷新中...' : '刷新全部数据'}</span>
          </button>
        </div>
      </div>

      {/* Partial Errors Alert */}
      {partialErrors.length > 0 && (
        <div
          className="adm-card"
          role="alert"
          style={{
            borderColor: 'var(--adm-amber-line)',
            background: 'rgba(255, 251, 235, 0.85)',
            padding: '10px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: '#92400E' }}>
            <AlertTriangleIcon size={15} />
            <span>部分数据源加载异常：{partialErrors.join('；')}</span>
          </div>
          <button
            type="button"
            className="adm-btn adm-btn-xs"
            onClick={() => void loadAll(true)}
          >
            重试
          </button>
        </div>
      )}

      {/* Top 4 KPI Cards */}
      <section className="adm-kpi-grid" aria-label="核心运营指标">
        {/* KPI 1: Today New Users */}
        <div className="adm-kpi-card">
          <div className="adm-kpi-top">
            <span className="adm-kpi-label">今日新增用户</span>
            <span style={{ color: 'var(--adm-emerald-dark)' }}>
              <UsersIcon size={15} />
            </span>
          </div>
          <div className="adm-kpi-value">{formatNumber(metrics?.todayNewUsers)}</div>
          <div className="adm-kpi-foot">
            <span className={`adm-kpi-delta is-${userDelta.tone}`} title="较昨日涨跌幅">
              较昨日 {userDelta.text}
            </span>
            <span className="adm-num">总用户 {formatNumber(metrics?.totalUsers)}</span>
          </div>
        </div>

        {/* KPI 2: Active Projects */}
        <div className="adm-kpi-card">
          <div className="adm-kpi-top">
            <span className="adm-kpi-label">活跃项目数</span>
            <span style={{ color: 'var(--adm-ink-2)' }}>
              <Icon name="globe" size={15} />
            </span>
          </div>
          <div className="adm-kpi-value">{formatNumber(metrics?.activeProjects)}</div>
          <div className="adm-kpi-foot">
            <span className={`adm-kpi-delta is-${projDelta.tone}`} title="较昨日变化">
              变动 {projDelta.text}
            </span>
            <span className="adm-num">总项目 {formatNumber(metrics?.totalProjects)}</span>
          </div>
        </div>

        {/* KPI 3: 24h Uploads */}
        <div className="adm-kpi-card">
          <div className="adm-kpi-top">
            <span className="adm-kpi-label">24h 上传量</span>
            <span style={{ color: 'var(--adm-indigo)' }}>
              <Icon name="upload" size={15} />
            </span>
          </div>
          <div className="adm-kpi-value">{formatNumber(metrics?.uploads24h)}</div>
          <div className="adm-kpi-foot">
            <span className={`adm-kpi-delta is-${uploadDelta.tone}`}>
              趋势 {uploadDelta.text}
            </span>
            <span className="adm-mono">{formatBytes(metrics?.uploads24hBytes)}</span>
          </div>
        </div>

        {/* KPI 4: Today AI Cost & SMS Cost */}
        <div className="adm-kpi-card">
          <div className="adm-kpi-top">
            <span className="adm-kpi-label">今日 AI 成本</span>
            <span style={{ color: 'var(--adm-indigo)' }}>
              <Icon name="sparkles" size={15} />
            </span>
          </div>
          <div className="adm-kpi-value">{formatCurrency(aiTodayCost)}</div>
          <div className="adm-progress-track" title={`日预算消耗 ${budgetPct.toFixed(1)}%`}>
            <div
              className={`adm-progress-fill${budgetTone ? ` ${budgetTone}` : ''}`}
              style={{ width: `${Math.max(aiTodayCost > 0 ? 3 : 0, budgetPct)}%` }}
            />
          </div>
          <div className="adm-kpi-foot">
            <span className="adm-num">
              {aiDailyBudget > 0
                ? `日预算 ${formatCurrency(aiDailyBudget)} (${budgetPct.toFixed(0)}%)`
                : `Token ${formatNumber(metrics?.todayAiTokens)}`}
            </span>
            <span className="adm-num">
              短信 {formatCurrency(metrics?.todaySmsCostCny)}
              {typeof metrics?.todaySmsCount === 'number' ? ` · ${metrics.todaySmsCount}条` : ''}
            </span>
          </div>
        </div>
      </section>

      {/* System Health Status Strip */}
      <section aria-label="系统健康状态">
        <div className="adm-health-strip">
          <div className="adm-health-item">
            <div className="adm-health-meta">
              <span className="adm-health-name">整体健康</span>
              <span className="adm-health-val">{mapHealthLabel(health?.overall)}</span>
            </div>
            <span className={`adm-dot is-${mapHealthTone(health?.overall)}`} />
          </div>

          <div className="adm-health-item">
            <div className="adm-health-meta">
              <span className="adm-health-name">API 5xx 率</span>
              <span className="adm-health-val">{formatPercent(api5xx)}</span>
            </div>
            <span className={`adm-dot is-${api5xxTone}`} />
          </div>

          <div className="adm-health-item">
            <div className="adm-health-meta">
              <span className="adm-health-name">P95 延迟</span>
              <span className="adm-health-val">{Math.round(p95Ms)} ms</span>
            </div>
            <span className={`adm-dot is-${p95Tone}`} />
          </div>

          <div className="adm-health-item">
            <div className="adm-health-meta">
              <span className="adm-health-name">
                磁盘水位（警 {diskWarn}% / 冻 {diskFreeze}%）
              </span>
              <span
                className="adm-health-val"
                style={{
                  color:
                    diskTone === 'error'
                      ? 'var(--adm-red)'
                      : diskTone === 'warn'
                        ? 'var(--adm-amber)'
                        : undefined
                }}
              >
                {diskPct.toFixed(1)}%
                {health?.diskUsedBytes && health?.diskTotalBytes
                  ? ` (${formatBytes(health.diskUsedBytes)} / ${formatBytes(health.diskTotalBytes)})`
                  : ''}
              </span>
            </div>
            <span className={`adm-dot is-${diskTone}`} />
          </div>

          <div className="adm-health-item">
            <div className="adm-health-meta">
              <span className="adm-health-name">LLM 熔断器</span>
              <span className="adm-health-val">
                {llmLabel}
                {typeof health?.llmFailureRate === 'number'
                  ? ` · 错 ${formatPercent(health.llmFailureRate, 1)}`
                  : ''}
              </span>
            </div>
            <span className={`adm-dot is-${llmTone}`} />
          </div>

          <div className="adm-health-item">
            <div className="adm-health-meta">
              <span className="adm-health-name">
                短信通道 ({health?.smsProvider || '默认'})
              </span>
              <span className="adm-health-val">
                {mapHealthLabel(health?.smsChannelStatus)}
                {typeof health?.smsFailureRate === 'number'
                  ? ` · 错 ${formatPercent(health.smsFailureRate, 1)}`
                  : ''}
              </span>
            </div>
            <span className={`adm-dot is-${smsTone}`} />
          </div>

          <div className="adm-health-item">
            <div className="adm-health-meta">
              <span className="adm-health-name">
                数据库 ({health?.dbDriver || 'SQLite'})
              </span>
              <span className="adm-health-val">
                运行 {formatUptime(health?.uptimeSec)}
              </span>
            </div>
            <span className={`adm-dot is-${mapHealthTone(health?.dbStatus || 'ok')}`} />
          </div>
        </div>
      </section>

      {/* Config Consistency Drift Strip (expandable) */}
      {canReadConfig && consistency && (
        <section className="adm-card" aria-label="配置一致性巡检">
          <div
            className="adm-card-head"
            style={{
              background: hasConsistencyDrift
                ? 'rgba(255, 251, 235, 0.72)'
                : 'rgba(248, 250, 252, 0.5)',
              borderBottom: consistencyExpanded ? '1px solid var(--adm-line)' : 'none'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span
                className={`adm-dot is-${
                  (consistency.errorCount ?? 0) > 0
                    ? 'error'
                    : hasConsistencyDrift
                      ? 'warn'
                      : 'ok'
                }`}
              />
              <span style={{ fontSize: 13, fontWeight: 650, color: 'var(--adm-ink)' }}>
                配置与运行环境一致性巡检
              </span>
              {hasConsistencyDrift ? (
                <>
                  {(consistency.errorCount ?? 0) > 0 && (
                    <span className="adm-badge is-red">
                      错误 {consistency.errorCount} 项
                    </span>
                  )}
                  {(consistency.warnCount ?? 0) > 0 && (
                    <span className="adm-badge is-amber">
                      漂移/警告 {consistency.warnCount} 项
                    </span>
                  )}
                </>
              ) : (
                <span className="adm-badge is-emerald">全部一致 · 无漂移</span>
              )}
              {consistency.checkedAt && (
                <span className="adm-hint">巡检于 {formatTime(consistency.checkedAt)}</span>
              )}
            </div>

            <div className="adm-page-actions">
              {(hasConsistencyDrift || (consistency.items && consistency.items.length > 0)) && (
                <button
                  type="button"
                  className="adm-btn adm-btn-xs"
                  onClick={() => setConsistencyExpanded((v) => !v)}
                >
                  <span>{consistencyExpanded ? '收起明细' : '展开核对明细'}</span>
                </button>
              )}
              <button
                type="button"
                className="adm-btn adm-btn-xs"
                onClick={() => onNavigate('config')}
              >
                <span>前往配置中心</span>
                <Icon name="chevronRight" size={12} />
              </button>
            </div>
          </div>

          {consistencyExpanded && (
            <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {(consistency.items || []).length === 0 ? (
                <div className="adm-hint">暂无异常或漂移检查项。</div>
              ) : (
                (consistency.items || []).map((item) => (
                  <div
                    key={item.id || item.key}
                    style={{
                      padding: '10px 13px',
                      borderRadius: 12,
                      border: '1px solid var(--adm-line)',
                      background: 'rgba(255, 255, 255, 0.78)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 5
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        flexWrap: 'wrap'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className={`adm-badge ${
                            item.severity === 'error'
                              ? 'is-red'
                              : item.severity === 'warn'
                                ? 'is-amber'
                                : 'is-emerald'
                          }`}
                        >
                          {item.severity === 'error'
                            ? '严重'
                            : item.severity === 'warn'
                              ? '警告'
                              : '通过'}
                        </span>
                        <span style={{ fontWeight: 650, fontSize: 13 }}>{item.title}</span>
                        <span className="adm-mono adm-hint">{item.key}</span>
                      </div>
                      <span className="adm-source-tag">{item.category}</span>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--adm-ink-2)' }}>{item.detail}</div>
                    {(item.codeValue || item.envValue || item.dbValue) && (
                      <div
                        style={{
                          display: 'flex',
                          gap: 12,
                          flexWrap: 'wrap',
                          fontSize: 11.5,
                          color: 'var(--adm-muted)'
                        }}
                      >
                        {item.dbValue !== undefined && (
                          <span>
                            DB: <span className="adm-mono">{item.dbValue}</span>
                          </span>
                        )}
                        {item.envValue !== undefined && (
                          <span>
                            ENV: <span className="adm-mono">{item.envValue}</span>
                          </span>
                        )}
                        {item.codeValue !== undefined && (
                          <span>
                            CODE: <span className="adm-mono">{item.codeValue}</span>
                          </span>
                        )}
                      </div>
                    )}
                    {item.recommendation && (
                      <div className="adm-hint" style={{ color: 'var(--adm-emerald-dark)' }}>
                        建议：{item.recommendation}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </section>
      )}

      {/* Main 2-Column Area: 7-Day Trend Chart + Todo Queue */}
      <section className="adm-grid-2">
        {/* 7-Day Trend Chart Card */}
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <h2 className="adm-card-title">
                <PulseIcon size={15} />
                <span>近 7 日运营趋势</span>
              </h2>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div className="adm-tabs" role="tablist" aria-label="趋势指标切换">
                {TREND_METRICS.map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    role="tab"
                    aria-selected={activeMetricKey === m.key}
                    className={`adm-tab${activeMetricKey === m.key ? ' is-active' : ''}`}
                    onClick={() => setActiveMetricKey(m.key)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <div className="adm-tabs" role="tablist" aria-label="图表视图切换">
                <button
                  type="button"
                  role="tab"
                  aria-selected={chartViewMode === 'area'}
                  className={`adm-tab${chartViewMode === 'area' ? ' is-active' : ''}`}
                  title="折线面积视图"
                  onClick={() => setChartViewMode('area')}
                >
                  <LineChartIcon size={13} />
                  <span>折线</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={chartViewMode === 'bar'}
                  className={`adm-tab${chartViewMode === 'bar' ? ' is-active' : ''}`}
                  title="柱状对比视图"
                  onClick={() => setChartViewMode('bar')}
                >
                  <BarChartIcon size={13} />
                  <span>柱状</span>
                </button>
              </div>
            </div>
          </div>

          <div className="adm-card-body">
            <TrendChartSvg
              points={trends7d}
              metric={activeMetric}
              viewMode={chartViewMode}
            />
          </div>
        </div>

        {/* Todo Queue Card */}
        <div className="adm-card">
          <div className="adm-card-head">
            <h2 className="adm-card-title">
              <ChecklistIcon size={15} />
              <span>待办处理队列</span>
            </h2>
            <span className="adm-card-sub">
              合计{' '}
              {(todos?.openReportsCount ?? 0) +
                (todos?.pendingApprovalsCount ?? 0) +
                (todos?.pendingApplyConfigsCount ?? 0) +
                (todos?.openAppealsCount ?? 0)}{' '}
              项待跟进
            </span>
          </div>

          <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* 4 Quick Counters */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                gap: 10
              }}
            >
              {todoSummaryCards.map((card) => (
                <button
                  key={card.key}
                  type="button"
                  disabled={!card.allowed}
                  onClick={() => onNavigate(card.tab)}
                  style={{
                    padding: '12px 14px',
                    borderRadius: 12,
                    border: `1px solid ${
                      card.count > 0 ? 'var(--adm-amber-line)' : 'var(--adm-line)'
                    }`,
                    background:
                      card.count > 0
                        ? 'rgba(255, 251, 235, 0.56)'
                        : 'rgba(255, 255, 255, 0.72)',
                    textAlign: 'left',
                    cursor: card.allowed ? 'pointer' : 'not-allowed',
                    opacity: card.allowed ? 1 : 0.55,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    transition: 'border-color 0.16s ease, background 0.16s ease'
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6
                    }}
                  >
                    <span style={{ fontSize: 12, color: 'var(--adm-muted)', fontWeight: 550 }}>
                      {card.label}
                    </span>
                    <Icon name="chevronRight" size={12} />
                  </div>
                  <div
                    className="adm-num"
                    style={{
                      fontSize: 22,
                      fontWeight: 700,
                      letterSpacing: '-0.02em',
                      color: card.count > 0 ? '#B45309' : 'var(--adm-ink)'
                    }}
                  >
                    {card.count}
                  </div>
                  <div className="adm-hint">{card.allowed ? card.hint : '当前角色无访问权限'}</div>
                </button>
              ))}
            </div>

            {/* Pending Apply Keys Preview */}
            {todos?.pendingApplyKeys && todos.pendingApplyKeys.length > 0 && (
              <div
                style={{
                  padding: '9px 12px',
                  borderRadius: 10,
                  background: 'rgba(248, 250, 252, 0.85)',
                  border: '1px solid var(--adm-line)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap'
                }}
              >
                <div style={{ fontSize: 12, color: 'var(--adm-ink-2)' }}>
                  待生效配置键：
                  <span className="adm-mono" style={{ marginLeft: 4 }}>
                    {todos.pendingApplyKeys.slice(0, 4).join(', ')}
                    {todos.pendingApplyKeys.length > 4
                      ? ` 等 ${todos.pendingApplyKeys.length} 项`
                      : ''}
                  </span>
                </div>
                {canReadConfig && (
                  <button
                    type="button"
                    className="adm-link"
                    style={{ fontSize: 12 }}
                    onClick={() => onNavigate('config')}
                  >
                    去同步
                  </button>
                )}
              </div>
            )}

            {/* Specific Todo Items List */}
            {todoItems.length > 0 ? (
              <div className="adm-timeline">
                {todoItems.slice(0, 6).map((item) => {
                  const target = resolveTargetTab(item);
                  const sevClass =
                    item.severity === 'critical'
                      ? 'is-red'
                      : item.severity === 'high'
                        ? 'is-amber'
                        : item.severity === 'medium'
                          ? 'is-indigo'
                          : 'is-slate';
                  const sevLabel =
                    item.severity === 'critical'
                      ? '紧急'
                      : item.severity === 'high'
                        ? '高'
                        : item.severity === 'medium'
                          ? '中'
                          : '低';
                  return (
                    <div
                      key={item.id}
                      className="adm-timeline-item"
                      style={{ cursor: 'pointer' }}
                      onClick={() => onNavigate(target)}
                    >
                      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                          <span className={`adm-badge ${sevClass}`}>{sevLabel}</span>
                          <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--adm-ink)' }}>
                            {item.title}
                          </span>
                        </div>
                        {item.description && (
                          <div className="adm-hint adm-truncate">{item.description}</div>
                        )}
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          flexShrink: 0
                        }}
                      >
                        {item.createdAt && (
                          <span className="adm-hint">{formatTime(item.createdAt)}</span>
                        )}
                        <Icon name="chevronRight" size={14} />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div
                style={{
                  padding: '18px 14px',
                  borderRadius: 12,
                  border: '1px dashed var(--adm-line-strong)',
                  textAlign: 'center',
                  color: 'var(--adm-muted)',
                  fontSize: 12.5
                }}
              >
                当前无新增明细告警事项，系统运行平稳。
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

export default OverviewPage;
