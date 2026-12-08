import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdminPageProps } from '../AdminApp';
import {
  adminApi,
  AdminApiError,
  AiConnectionTestPayload,
  AiConnectionTestResult,
  AiModelItem,
  AiSceneItem,
  AiSceneKey,
  AiSceneMode,
  ConfigDraft,
  ConfigSource,
  CreateAiModelPayload,
  hasAdminPermission,
  SystemConfigItem,
  UpdateAiModelPayload,
  UpdateAiScenePayload
} from '../adminApi';

// ==================== Constants, Presets & Catalogs ====================

type PresetId = 'deepseek' | 'qwen' | 'openai' | 'zhipu' | 'moonshot' | 'ollama' | 'custom';

interface ProviderPreset {
  id: PresetId;
  label: string;
  subtitle: string;
  recommendedName: string;
  isLocal: boolean;
  provider: string;
  baseUrl: string;
  defaultModel: string;
  recommendedModels: string[];
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    subtitle: '高性价比推理',
    recommendedName: 'DeepSeek V4.1 Flash（主力推荐）',
    isLocal: false,
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-v4.1-flash',
    recommendedModels: ['deepseek-v4.1-flash', 'deepseek-chat', 'deepseek-reasoner']
  },
  {
    id: 'qwen',
    label: '通义千问',
    subtitle: '阿里云百炼',
    recommendedName: '通义千问 Plus',
    isLocal: false,
    provider: 'qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    recommendedModels: ['qwen-plus', 'qwen-max', 'qwen-turbo']
  },
  {
    id: 'openai',
    label: 'OpenAI',
    subtitle: 'GPT 系列',
    recommendedName: 'OpenAI GPT-4o Mini',
    isLocal: false,
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    recommendedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini']
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    subtitle: '开放平台 v4',
    recommendedName: '智谱 GLM-4 Plus',
    isLocal: false,
    provider: 'zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    recommendedModels: ['glm-4-plus', 'glm-4-flash']
  },
  {
    id: 'moonshot',
    label: 'Moonshot Kimi',
    subtitle: '长上下文对话',
    recommendedName: 'Moonshot Kimi',
    isLocal: false,
    provider: 'moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-32k',
    recommendedModels: ['moonshot-v1-32k', 'moonshot-v1-8k']
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    subtitle: '私有化免密钥',
    recommendedName: '本地 Ollama',
    isLocal: true,
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:7b',
    recommendedModels: ['qwen2.5:7b', 'deepseek-r1:8b', 'llama3.1:8b', 'qwen2.5-coder:7b']
  },
  {
    id: 'custom',
    label: '自定义兼容',
    subtitle: 'OpenAI 协议',
    recommendedName: '自定义模型',
    isLocal: false,
    provider: 'custom',
    baseUrl: '',
    defaultModel: '',
    recommendedModels: []
  }
];

const AUTO_PRESET_NAMES = new Set(PROVIDER_PRESETS.map((p) => p.recommendedName));

const PROVIDER_LABEL_MAP: Record<string, string> = {
  deepseek: 'DeepSeek',
  qwen: '通义千问',
  openai: 'OpenAI',
  zhipu: '智谱 GLM',
  moonshot: 'Moonshot',
  ollama: '本地 Ollama',
  custom: '自定义兼容'
};

const SCENE_ORDER: AiSceneKey[] = ['pin_analyze', 'prd_generate', 'qa', 'owner_review'];

const SCENE_FALLBACK_META: Record<
  AiSceneKey,
  { name: string; shortName: string; description: string }
> = {
  pin_analyze: {
    name: '批注智能诊断',
    shortName: '批注诊断',
    description: '分析访客批注合理性、去重与可执行性'
  },
  prd_generate: {
    name: 'PRD 规范自动生成',
    shortName: 'PRD 生成',
    description: '从原型 DOM 与批注自动生成结构化需求文档'
  },
  qa: {
    name: '访客「问原型」实时问答',
    shortName: '原型问答',
    description: '分享外链内访客「问原型」实时对话'
  },
  owner_review: {
    name: '负责人评审智能总结',
    shortName: '负责人评审',
    description: '产品经理工作台全局评审归纳与总结'
  }
};

const EFFECTIVE_SOURCE_META: Record<
  AiSceneItem['effectiveModel']['source'],
  { label: string; badgeClass: string }
> = {
  scene_model: { label: '场景指定', badgeClass: 'is-emerald' },
  default_model: { label: '跟随默认', badgeClass: 'is-indigo' },
  local_rules: { label: '本地规则', badgeClass: 'is-slate' },
  legacy_config: { label: '旧全局配置', badgeClass: 'is-amber' },
  unconfigured: { label: '无可用模型', badgeClass: 'is-amber' }
};

// Section 3: Global Policy Keys (managed via quickApplyConfig)
const QUOTA_TOKEN_KEYS = [
  'ai.daily_tokens_free',
  'ai.daily_tokens_pro',
  'ai.daily_tokens_team'
] as const;

const BUDGET_COST_KEYS = [
  'ai.daily_cost_cny_global',
  'ai.monthly_cost_cny_global'
] as const;

const CIRCUIT_KEYS = [
  'ai.circuit.failure_threshold',
  'ai.circuit.open_sec'
] as const;

const GLOBAL_GEN_KEYS = [
  'ai.temperature',
  'ai.max_tokens',
  'ai.timeout_ms',
  'ai.context_token_budget',
  'ai.pin_context_max_items',
  'ai.pin_content_max_chars'
] as const;

const LOCAL_RULE_KEYS = [
  'ai.local_rules.vague_min_chars',
  'ai.local_rules.dup_dice_threshold',
  'ai.local_rules.max_findings',
  'ai.local_rules.prd_base_rule_count',
  'ai.local_rules.prompt_max_chars'
] as const;

const PRIVACY_LOG_KEYS = ['ai.usage_log_days', 'ai.log_content_max_chars'] as const;

const GLOBAL_POLICY_KEY_SET = new Set<string>([
  ...QUOTA_TOKEN_KEYS,
  ...BUDGET_COST_KEYS,
  ...CIRCUIT_KEYS,
  'ai.fallback_behavior',
  ...GLOBAL_GEN_KEYS,
  ...LOCAL_RULE_KEYS,
  'ai.log_prompt_enabled',
  ...PRIVACY_LOG_KEYS
]);

// Matches server/configRegistry.ts numeric step constraints (0 = any float)
const NUMERIC_STEP_MAP: Record<string, number> = {
  'ai.temperature': 0.05,
  'ai.max_tokens': 1,
  'ai.timeout_ms': 1,
  'ai.context_token_budget': 1,
  'ai.pin_context_max_items': 1,
  'ai.pin_content_max_chars': 1,
  'ai.daily_tokens_free': 1,
  'ai.daily_tokens_pro': 1,
  'ai.daily_tokens_team': 1,
  'ai.daily_cost_cny_global': 0,
  'ai.monthly_cost_cny_global': 0,
  'ai.circuit.failure_threshold': 1,
  'ai.circuit.open_sec': 1,
  'ai.log_content_max_chars': 1,
  'ai.usage_log_days': 1,
  'ai.local_rules.vague_min_chars': 1,
  'ai.local_rules.dup_dice_threshold': 0,
  'ai.local_rules.max_findings': 1,
  'ai.local_rules.prd_base_rule_count': 1,
  'ai.local_rules.prompt_max_chars': 1
};

const FALLBACK_STRATEGY_META: Record<
  string,
  { label: string; shortLabel: string; description: string }
> = {
  local_engine: {
    label: '本地引擎 / 规则兜底',
    shortLabel: '降级本地规则',
    description: '主模型超预算、超时或熔断时，自动回退至本地推理引擎或规则引擎，保证可用性。'
  },
  error: {
    label: '直接报错阻断',
    shortLabel: '直接报错',
    description: '主模型调用异常或触及预算上限时直接返回错误，不做降级替代，适合严格质控。'
  },
  best_effort: {
    label: '尽力降级返回',
    shortLabel: '尽力降级',
    description: '外部模型异常时尽量利用已采集上下文与轻量策略返回可用结果，减少前端中断。'
  }
};

// ==================== Inline 1.75px Stroke SVG Icons ====================

type AiIconName =
  | 'sparkles'
  | 'plus'
  | 'key'
  | 'eye'
  | 'eyeOff'
  | 'plug'
  | 'route'
  | 'sliders'
  | 'shield'
  | 'lock'
  | 'cpu'
  | 'undo'
  | 'close'
  | 'refresh'
  | 'alert'
  | 'check'
  | 'ledger'
  | 'chevronDown'
  | 'chevronRight'
  | 'edit'
  | 'trash'
  | 'star';

function AiIcon({
  name,
  size = 14,
  className
}: {
  name: AiIconName;
  size?: number;
  className?: string;
}) {
  const paths: Record<AiIconName, React.ReactNode> = {
    sparkles: <path d="M12 3.5 14 9l5.5 2-5.5 2-2 5.5-2-5.5-5.5-2L10 9l2-5.5z" />,
    plus: (
      <>
        <path d="M12 5v14" />
        <path d="M5 12h14" />
      </>
    ),
    key: (
      <>
        <circle cx="8.5" cy="14.5" r="4" />
        <path d="M11.5 11.5 20 3" />
        <path d="M16 7l3 3" />
        <path d="M18 5l2 2" />
      </>
    ),
    eye: (
      <>
        <path d="M2 12s3.8-6 10-6 10 6 10 6-3.8 6-10 6-10-6-10-6z" />
        <circle cx="12" cy="12" r="2.6" />
      </>
    ),
    eyeOff: (
      <>
        <path d="M3 3l18 18" />
        <path d="M10.6 10.6a2.5 2.5 0 0 0 3.5 3.5" />
        <path d="M6.4 6.7C4 8.3 2 12 2 12s3.8 6 10 6c1.9 0 3.6-.5 5-1.3" />
        <path d="M9.9 6.2A10.7 10.7 0 0 1 12 6c6.2 0 10 6 10 6a16.8 16.8 0 0 1-2.6 3.2" />
      </>
    ),
    plug: (
      <>
        <path d="M12 22v-5" />
        <path d="M9 8V3" />
        <path d="M15 8V3" />
        <path d="M18 8v4a6 6 0 0 1-12 0V8z" />
      </>
    ),
    route: (
      <>
        <circle cx="6" cy="6" r="2.5" />
        <circle cx="18" cy="18" r="2.5" />
        <path d="M8.5 6H15a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h6.5" />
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
    shield: (
      <>
        <path d="M12 3l7 3v5.5c0 4.4-2.9 7.4-7 9.5-4.1-2.1-7-5.1-7-9.5V6l7-3z" />
        <path d="m9 12 2 2 4-4" />
      </>
    ),
    lock: (
      <>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </>
    ),
    cpu: (
      <>
        <rect x="6" y="6" width="12" height="12" rx="2" />
        <rect x="9.5" y="9.5" width="5" height="5" rx="0.8" />
        <path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" />
      </>
    ),
    undo: (
      <>
        <path d="M9 14 4 9l5-5" />
        <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
      </>
    ),
    close: (
      <>
        <path d="M6 6l12 12" />
        <path d="M18 6 6 18" />
      </>
    ),
    refresh: (
      <>
        <path d="M20 12a8 8 0 1 1-2.6-5.9" />
        <path d="M20 4v5h-5" />
      </>
    ),
    alert: (
      <>
        <path d="M12 3 2.5 19.5h19L12 3z" />
        <path d="M12 9.5v4.5" />
        <circle cx="12" cy="16.8" r="0.6" fill="currentColor" />
      </>
    ),
    check: <path d="M5 12.5 9.8 17.2 19 8" />,
    ledger: (
      <>
        <path d="M4 13h4l1.8 2.8h4.4L16 13h4" />
        <path d="M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7" />
        <path d="M4 13v5a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" />
      </>
    ),
    chevronDown: <path d="m6 9 6 6 6-6" />,
    chevronRight: <path d="M9 5l7 7-7 7" />,
    edit: (
      <>
        <path d="M12 20h9" />
        <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
      </>
    ),
    trash: (
      <>
        <path d="M3 6h18" />
        <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
        <path d="M10 11v6M14 11v6" />
      </>
    ),
    star: (
      <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3z" />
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

// ==================== Helpers ====================

function toList<T>(input: { items?: T[] } | T[] | null | undefined): T[] {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  return Array.isArray(input.items) ? input.items : [];
}

function getErrMsg(err: unknown, fallback: string): string {
  if (err instanceof AdminApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function getProviderLabel(provider: string): string {
  const key = (provider || '').trim().toLowerCase();
  return PROVIDER_LABEL_MAP[key] || provider || '自定义兼容';
}

function getSceneShortName(sceneKey: string): string {
  if (sceneKey in SCENE_FALLBACK_META) {
    return SCENE_FALLBACK_META[sceneKey as AiSceneKey].shortName;
  }
  return sceneKey;
}

function getSceneFullName(sceneKey: string, scenes?: AiSceneItem[]): string {
  const found = scenes?.find((s) => s.sceneKey === sceneKey);
  if (found?.name) return found.name;
  if (sceneKey in SCENE_FALLBACK_META) {
    return SCENE_FALLBACK_META[sceneKey as AiSceneKey].name;
  }
  return sceneKey;
}

function sortScenes(items: AiSceneItem[]): AiSceneItem[] {
  const orderMap = new Map<string, number>(SCENE_ORDER.map((k, idx) => [k, idx]));
  return [...items].sort((a, b) => {
    const ia = orderMap.get(a.sceneKey) ?? 99;
    const ib = orderMap.get(b.sceneKey) ?? 99;
    return ia - ib;
  });
}

function truncateText(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}...`;
}

function formatTestTime(ts: number | null): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

function extractOrigin(urlStr: string): string | null {
  const trimmed = urlStr.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function detectPresetId(provider: string, baseUrl: string, isLocal: boolean): PresetId {
  const p = (provider || '').trim().toLowerCase();
  const exact = PROVIDER_PRESETS.find((item) => item.id === p);
  if (exact) return exact.id;
  if (isLocal) return 'ollama';
  const origin = extractOrigin(baseUrl);
  if (origin) {
    for (const preset of PROVIDER_PRESETS) {
      if (preset.baseUrl && extractOrigin(preset.baseUrl) === origin) {
        return preset.id;
      }
    }
  }
  return 'custom';
}

function normalizeBaseUrl(urlStr: string): string {
  return urlStr.trim().replace(/\/+$/, '');
}

function validateUrlString(urlStr: string, isLocal: boolean): string | null {
  const trimmed = urlStr.trim();
  if (!trimmed) return '请输入接口地址（Base URL）';
  try {
    const parsed = new URL(trimmed);
    if (isLocal) {
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '本地模型接口地址须使用 http:// 或 https:// 协议';
      }
    } else if (parsed.protocol !== 'https:') {
      return '云端模型接口地址必须使用 https:// 协议';
    }
    if (parsed.username || parsed.password) {
      return '接口地址不得包含用户名或密码凭据';
    }
    if (parsed.search || parsed.hash || /[?#]/.test(trimmed)) {
      return '接口地址不得包含查询参数（?）或锚点（#）';
    }
    return null;
  } catch {
    return '接口地址 URL 格式无效';
  }
}

function validateModelApiKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (/^\*{4}/.test(trimmed)) {
    return '请勿填写脱敏占位符，需输入完整明文 API Key';
  }
  if (/[\x00-\x1f\x7f]/.test(rawKey)) {
    return 'API Key 不能包含换行或控制字符';
  }
  if (trimmed.length < 8) {
    return '云端模型 API Key 至少需要 8 个字符';
  }
  if (trimmed.length > 512) {
    return 'API Key 长度不能超过 512 个字符';
  }
  return null;
}

function extractPendingApprovalId(res: unknown): string | null {
  if (!res || typeof res !== 'object') return null;
  const rec = res as Record<string, unknown>;
  if (
    rec.status === 'pending_approval' ||
    (typeof rec.approvalId === 'string' && rec.approvalId.trim().length > 0)
  ) {
    return typeof rec.approvalId === 'string' && rec.approvalId.trim().length > 0
      ? rec.approvalId.trim()
      : '-';
  }
  return null;
}

function requiresDisableImpactConfirm(model: AiModelItem | null, nextEnabled: boolean): boolean {
  if (!model) return false;
  return Boolean(
    model.enabled &&
      !nextEnabled &&
      ((model.boundScenes && model.boundScenes.length > 0) || model.isDefault)
  );
}

function parseOptionalNumber(
  raw: string,
  opts: { label: string; min?: number; max?: number; integer?: boolean }
): { value: number | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: null };
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { value: null, error: `${opts.label}格式不正确` };
  }
  if (opts.integer && !Number.isInteger(num)) {
    return { value: null, error: `${opts.label}须为整数` };
  }
  if (opts.min !== undefined && num < opts.min) {
    return { value: null, error: `${opts.label}不能小于 ${opts.min}` };
  }
  if (opts.max !== undefined && num > opts.max) {
    return { value: null, error: `${opts.label}不能大于 ${opts.max}` };
  }
  return { value: num, error: null };
}

function normalizeSource(source: string | undefined): ConfigSource {
  if (source === 'floor' || source === 'safety_floor') return 'safety_floor';
  if (source === 'db' || source === 'env' || source === 'default') return source;
  return 'default';
}

function normalizeValueType(raw: string | undefined): SystemConfigItem['valueType'] {
  if (raw === 'string_array') return 'array';
  if (raw === 'cidr_list') return 'cidr';
  if (
    raw === 'string' ||
    raw === 'number' ||
    raw === 'boolean' ||
    raw === 'json' ||
    raw === 'enum' ||
    raw === 'array' ||
    raw === 'url' ||
    raw === 'cidr'
  ) {
    return raw;
  }
  return 'string';
}

function isSafetyLocked(item: SystemConfigItem | undefined): boolean {
  if (!item) return false;
  return Boolean(item.locked || normalizeSource(item.source) === 'safety_floor');
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
    return true;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function validateGlobalItemValue(
  item: SystemConfigItem,
  rawText: string | undefined,
  currentVal: unknown
): string | null {
  if (item.isSecret) return null;
  const vt = normalizeValueType(item.valueType);
  if (vt === 'number') {
    const str = rawText !== undefined ? rawText.trim() : String(currentVal ?? '');
    if (str === '') return '请输入有效数值';
    const num = Number(str);
    if (!Number.isFinite(num)) return '数值格式不正确';
    if (item.validation?.min !== undefined && num < item.validation.min) {
      return `不能小于 ${item.validation.min}`;
    }
    if (item.validation?.max !== undefined && num > item.validation.max) {
      return `不能大于 ${item.validation.max}`;
    }
    const step = NUMERIC_STEP_MAP[item.configKey];
    if (step && step > 0) {
      if (Math.abs(num / step - Math.round(num / step)) > 1e-7) {
        return step === 1 ? '请输入整数' : `步长须为 ${step} 的倍数`;
      }
    }
    return null;
  }
  return null;
}

function extractBoundScenesFromError(err: AdminApiError): string[] {
  const details = err.details;
  if (!details || typeof details !== 'object') return [];
  const rec = details as Record<string, unknown>;
  const raw = rec.boundScenes ?? rec.scenes ?? rec.affectedScenes;
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x)).filter(Boolean);
  }
  return [];
}

// ==================== Modal Form State Types ====================

interface ModelFormState {
  open: boolean;
  editingModel: AiModelItem | null;
  presetId: PresetId;
  name: string;
  provider: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  apiKeyVisible: boolean;
  clearApiKey: boolean;
  isLocal: boolean;
  isDefault: boolean;
  enabled: boolean;
  temperatureText: string;
  maxTokensText: string;
  timeoutMsText: string;
  note: string;
  overridesOpen: boolean;
  originGuideActive: boolean;
}

const INITIAL_MODEL_FORM: ModelFormState = {
  open: false,
  editingModel: null,
  presetId: 'deepseek',
  name: '',
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  modelId: 'deepseek-v4.1-flash',
  apiKey: '',
  apiKeyVisible: false,
  clearApiKey: false,
  isLocal: false,
  isDefault: false,
  enabled: true,
  temperatureText: '',
  maxTokensText: '',
  timeoutMsText: '',
  note: '',
  overridesOpen: false,
  originGuideActive: false
};

interface SceneParamDraft {
  temperatureText: string;
  maxTokensText: string;
}

interface DeleteModalState {
  model: AiModelItem;
  affectedScenes: string[];
  forceRequired: boolean;
  confirmedForce: boolean;
}

interface PendingEditModelUpdate {
  id: string;
  name: string;
  payload: UpdateAiModelPayload;
  connectionChanged: boolean;
}

interface DisableConfirmState {
  model: AiModelItem;
  source: 'row_toggle' | 'edit_modal';
  pendingUpdate?: PendingEditModelUpdate;
}

// ==================== Main Component ====================

export function AiModelsPage({ admin, onToast, onNavigate }: AdminPageProps) {
  const canRead = hasAdminPermission(admin, 'config:read');
  const canEditDraft = hasAdminPermission(admin, 'config:edit_draft');
  const canPublish = hasAdminPermission(admin, 'config:publish');
  const canPublishSecret = hasAdminPermission(admin, 'config:publish_secret');
  const canViewCost = hasAdminPermission(admin, ['ai:usage_read', 'plan:read']);

  // Core data state: models, scenes, global configs & draft
  const [models, setModels] = useState<AiModelItem[]>([]);
  const [scenes, setScenes] = useState<AiSceneItem[]>([]);
  const [items, setItems] = useState<SystemConfigItem[]>([]);
  const [currentVersion, setCurrentVersion] = useState<number>(0);
  const [activeDraft, setActiveDraft] = useState<ConfigDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Section 1: Scene interactive states
  const [savingSceneMap, setSavingSceneMap] = useState<Record<string, boolean>>({});
  const [openSceneParams, setOpenSceneParams] = useState<Record<string, boolean>>({});
  const [sceneParamDrafts, setSceneParamDrafts] = useState<Record<string, SceneParamDraft>>({});
  const [dirtySceneParamKeys, setDirtySceneParamKeys] = useState<Set<string>>(() => new Set());
  const [sceneParamErrors, setSceneParamErrors] = useState<Record<string, string>>({});

  // Section 2: Model row interactive states
  const [busyModelMap, setBusyModelMap] = useState<Record<string, string>>({});
  const [rowTestResults, setRowTestResults] = useState<Record<string, AiConnectionTestResult>>({});
  const [deleteModal, setDeleteModal] = useState<DeleteModalState | null>(null);
  const [deletingModel, setDeletingModel] = useState(false);
  const [disableConfirm, setDisableConfirm] = useState<DisableConfirmState | null>(null);

  // Add / Edit Model Modal states
  const [modelForm, setModelForm] = useState<ModelFormState>(INITIAL_MODEL_FORM);
  const [savingModel, setSavingModel] = useState(false);
  const [testingModal, setTestingModal] = useState(false);
  const [modalTestResult, setModalTestResult] = useState<AiConnectionTestResult | null>(null);
  const [modalSubmitError, setModalSubmitError] = useState('');

  // Section 3: Collapsible Global Policy states
  const [globalPolicyOpen, setGlobalPolicyOpen] = useState(false);
  const [localChanges, setLocalChanges] = useState<Record<string, unknown>>({});
  const [rawTexts, setRawTexts] = useState<Record<string, string>>({});
  const [resetKeys, setResetKeys] = useState<Set<string>>(() => new Set());
  const [applyingGlobal, setApplyingGlobal] = useState(false);
  const [revertingDraft, setRevertingDraft] = useState(false);
  const [confirmRefreshOpen, setConfirmRefreshOpen] = useState(false);

  // Refs for concurrency guards, dirty param tracking, modal focus & stale test-response guard
  const dataLoadSeqRef = useRef(0);
  const fullLoadSeqRef = useRef(0);
  const dirtySceneParamKeysRef = useRef<Set<string>>(new Set());
  const modalApiKeyInputRef = useRef<HTMLInputElement>(null);
  const modalBaseUrlInputRef = useRef<HTMLInputElement>(null);
  const modalPrevOriginRef = useRef<string | null>(null);
  const modalKeyVersionRef = useRef(0);
  const modalTestSeqRef = useRef(0);
  const latestModalSnapshotRef = useRef({
    baseUrl: '',
    modelId: '',
    isLocal: false,
    keyVersion: 0
  });

  // ==================== Data Loading ====================

  const resetGlobalEdits = useCallback(() => {
    setLocalChanges({});
    setRawTexts({});
    setResetKeys(new Set());
  }, []);

  const markSceneParamDirty = useCallback((sceneKey: string) => {
    if (!dirtySceneParamKeysRef.current.has(sceneKey)) {
      const next = new Set(dirtySceneParamKeysRef.current);
      next.add(sceneKey);
      dirtySceneParamKeysRef.current = next;
      setDirtySceneParamKeys(next);
    }
  }, []);

  const clearSceneParamDirty = useCallback((sceneKey: string) => {
    if (dirtySceneParamKeysRef.current.has(sceneKey)) {
      const next = new Set(dirtySceneParamKeysRef.current);
      next.delete(sceneKey);
      dirtySceneParamKeysRef.current = next;
      setDirtySceneParamKeys(next);
    }
  }, []);

  const syncSceneParamDrafts = useCallback((loadedScenes: AiSceneItem[]) => {
    const dirtyKeys = dirtySceneParamKeysRef.current;
    setSceneParamDrafts((prev) => {
      const next: Record<string, SceneParamDraft> = { ...prev };
      for (const sc of loadedScenes) {
        if (dirtyKeys.has(sc.sceneKey)) continue;
        next[sc.sceneKey] = {
          temperatureText:
            sc.temperature === null || sc.temperature === undefined ? '' : String(sc.temperature),
          maxTokensText:
            sc.maxTokens === null || sc.maxTokens === undefined ? '' : String(sc.maxTokens)
        };
      }
      return next;
    });
  }, []);

  const loadAll = useCallback(
    async (opts?: { throwOnError?: boolean; preserveGlobalEdits?: boolean }) => {
      const throwOnError = Boolean(opts?.throwOnError);
      const fullSeq = ++fullLoadSeqRef.current;
      const dataSeq = ++dataLoadSeqRef.current;
      setLoading(true);
      if (!throwOnError) {
        setLoadError('');
      }
      try {
        const [modelsRes, scenesRes, cfgRes, draftRes] = await Promise.all([
          adminApi.listAiModels(),
          adminApi.listAiScenes(),
          adminApi.listConfigs('ai'),
          adminApi.getDraft().catch(() => ({ draft: null }))
        ]);

        const loadedModels = toList<AiModelItem>(modelsRes);
        const loadedScenes = sortScenes(toList<AiSceneItem>(scenesRes));
        const loadedItems = toList<SystemConfigItem>(cfgRes);
        const draft = cfgRes.activeDraft ?? draftRes?.draft ?? null;

        if (dataSeq === dataLoadSeqRef.current) {
          setModels(loadedModels);
          setScenes(loadedScenes);
          syncSceneParamDrafts(loadedScenes);
        }
        if (fullSeq === fullLoadSeqRef.current) {
          setItems(loadedItems);
          setCurrentVersion(typeof cfgRes.currentVersion === 'number' ? cfgRes.currentVersion : 0);
          setActiveDraft(draft);
          setLoadError('');
          if (!opts?.preserveGlobalEdits) {
            resetGlobalEdits();
          }
        }
      } catch (err) {
        if (throwOnError) throw err;
        if (fullSeq === fullLoadSeqRef.current) {
          setLoadError(getErrMsg(err, '加载 AI 模型与服务场景配置失败'));
        }
      } finally {
        if (fullSeq === fullLoadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [resetGlobalEdits, syncSceneParamDrafts]
  );

  const reloadModelsAndScenes = useCallback(async () => {
    const seq = ++dataLoadSeqRef.current;
    const [modelsRes, scenesRes] = await Promise.all([
      adminApi.listAiModels(),
      adminApi.listAiScenes()
    ]);
    if (seq !== dataLoadSeqRef.current) return;
    const loadedModels = toList<AiModelItem>(modelsRes);
    const loadedScenes = sortScenes(toList<AiSceneItem>(scenesRes));
    setModels(loadedModels);
    setScenes(loadedScenes);
    syncSceneParamDrafts(loadedScenes);
  }, [syncSceneParamDrafts]);

  useEffect(() => {
    if (canRead) {
      void loadAll();
    } else {
      setLoading(false);
    }
  }, [canRead, loadAll]);

  // ==================== Derived Data ====================

  const enabledModels = useMemo(() => models.filter((m) => m.enabled), [models]);
  const defaultModel = useMemo(() => models.find((m) => m.isDefault) ?? null, [models]);
  const modelById = useMemo(() => {
    const map = new Map<string, AiModelItem>();
    for (const m of models) map.set(m.id, m);
    return map;
  }, [models]);

  const anySceneFollowsDefault = useMemo(
    () => scenes.some((s) => s.mode === 'default'),
    [scenes]
  );

  const itemByKey = useMemo(() => {
    const map = new Map<string, SystemConfigItem>();
    for (const it of items) map.set(it.configKey, it);
    return map;
  }, [items]);

  // Active draft analysis (applies to Section 3 quickApplyConfig only)
  const serverDraftKeys = useMemo(() => {
    const keys: string[] = [];
    if (activeDraft?.changes && typeof activeDraft.changes === 'object') {
      for (const k of Object.keys(activeDraft.changes)) keys.push(k);
    }
    return keys;
  }, [activeDraft]);

  const savedAiDraftKeys = useMemo(
    () => serverDraftKeys.filter((k) => k.startsWith('ai.') || itemByKey.has(k)),
    [serverDraftKeys, itemByKey]
  );

  const hasActiveDraft = Boolean(activeDraft);
  const isOwnDraft =
    !activeDraft || !activeDraft.actorAdminId || activeDraft.actorAdminId === admin.id;
  const canRevertAiDraft = savedAiDraftKeys.length > 0 && isOwnDraft && canEditDraft;

  const getEffectiveGlobalValue = useCallback(
    (key: string): unknown => {
      if (resetKeys.has(key)) {
        return itemByKey.get(key)?.defaultValue;
      }
      if (Object.prototype.hasOwnProperty.call(localChanges, key)) {
        return localChanges[key];
      }
      return itemByKey.get(key)?.value;
    },
    [localChanges, resetKeys, itemByKey]
  );

  const pendingKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const [k, val] of Object.entries(localChanges)) {
      if (!GLOBAL_POLICY_KEY_SET.has(k)) continue;
      const meta = itemByKey.get(k);
      if (!meta || meta.isSecret) continue;
      if (!valuesEqual(val, meta.value)) set.add(k);
    }
    for (const k of resetKeys) {
      if (GLOBAL_POLICY_KEY_SET.has(k)) set.add(k);
    }
    return set;
  }, [localChanges, resetKeys, itemByKey]);

  const pendingChangeCount = pendingKeySet.size;

  const globalValidationErrors = useMemo(() => {
    const errs: Record<string, string> = {};
    for (const k of pendingKeySet) {
      if (resetKeys.has(k)) continue;
      const meta = itemByKey.get(k);
      if (!meta) continue;
      const cur = Object.prototype.hasOwnProperty.call(localChanges, k)
        ? localChanges[k]
        : meta.value;
      const err = validateGlobalItemValue(meta, rawTexts[k], cur);
      if (err) errs[k] = err;
    }

    const dailyCost = Number(getEffectiveGlobalValue('ai.daily_cost_cny_global'));
    const monthlyCost = Number(getEffectiveGlobalValue('ai.monthly_cost_cny_global'));
    if (
      Number.isFinite(dailyCost) &&
      Number.isFinite(monthlyCost) &&
      dailyCost > monthlyCost &&
      (pendingKeySet.has('ai.daily_cost_cny_global') ||
        pendingKeySet.has('ai.monthly_cost_cny_global'))
    ) {
      if (!errs['ai.daily_cost_cny_global']) {
        errs['ai.daily_cost_cny_global'] = '全站每日成本上限不能大于每月成本上限';
      }
    }
    return errs;
  }, [pendingKeySet, resetKeys, itemByKey, localChanges, rawTexts, getEffectiveGlobalValue]);

  const globalValidationErrorCount = Object.keys(globalValidationErrors).length;

  // Keep latest modal test snapshot up to date for stale-response protection
  latestModalSnapshotRef.current = {
    baseUrl: modelForm.baseUrl.trim(),
    modelId: modelForm.modelId.trim(),
    isLocal: modelForm.isLocal,
    keyVersion: modalKeyVersionRef.current
  };

  // ==================== Section 1: Scene Handlers ====================

  function isUsableModelId(modelId: string | null | undefined): boolean {
    if (!modelId) return false;
    const target = modelById.get(modelId);
    return Boolean(target && target.enabled);
  }

  function updateSceneParamDraft(
    scene: AiSceneItem,
    patch: Partial<SceneParamDraft>
  ) {
    const key = scene.sceneKey;
    markSceneParamDirty(key);
    setSceneParamDrafts((prev) => {
      const current = prev[key] ?? {
        temperatureText:
          scene.temperature === null || scene.temperature === undefined
            ? ''
            : String(scene.temperature),
        maxTokensText:
          scene.maxTokens === null || scene.maxTokens === undefined
            ? ''
            : String(scene.maxTokens)
      };
      return {
        ...prev,
        [key]: {
          ...current,
          ...patch
        }
      };
    });
  }

  async function saveSceneUpdate(
    scene: AiSceneItem,
    rawPayload: UpdateAiScenePayload,
    successMsg: string,
    opts?: { clearParamDirty?: boolean }
  ) {
    if (!canPublish) {
      onToast('当前管理员角色无权修改服务场景关联（缺少 config:publish 权限）', 'error');
      return;
    }

    const mode = rawPayload.mode;
    const primaryModelId = mode === 'model' ? (rawPayload.primaryModelId ?? null) : null;
    let fallbackModelId = mode === 'local_rules' ? null : (rawPayload.fallbackModelId ?? null);

    if (mode === 'model' && !isUsableModelId(primaryModelId)) {
      onToast('当前主模型已停用，请先重新选择主模型或切换为跟随默认', 'error');
      return;
    }

    let autoClearedFallback = false;
    if (mode !== 'local_rules' && fallbackModelId) {
      if (!isUsableModelId(fallbackModelId)) {
        fallbackModelId = null;
        autoClearedFallback = true;
      } else if (mode === 'model' && fallbackModelId === primaryModelId) {
        fallbackModelId = null;
      }
    }

    const finalPayload: UpdateAiScenePayload = {
      mode,
      primaryModelId,
      fallbackModelId,
      temperature: rawPayload.temperature ?? null,
      maxTokens: rawPayload.maxTokens ?? null
    };

    setSavingSceneMap((prev) => ({ ...prev, [scene.sceneKey]: true }));
    try {
      const updated = await adminApi.updateAiScene(scene.sceneKey, finalPayload);
      dataLoadSeqRef.current += 1;
      setScenes((prev) =>
        sortScenes(prev.map((item) => (item.sceneKey === scene.sceneKey ? updated : item)))
      );
      if (opts?.clearParamDirty) {
        clearSceneParamDirty(scene.sceneKey);
      }
      if (opts?.clearParamDirty || !dirtySceneParamKeysRef.current.has(scene.sceneKey)) {
        setSceneParamDrafts((prev) => ({
          ...prev,
          [scene.sceneKey]: {
            temperatureText:
              updated.temperature === null || updated.temperature === undefined
                ? ''
                : String(updated.temperature),
            maxTokensText:
              updated.maxTokens === null || updated.maxTokens === undefined
                ? ''
                : String(updated.maxTokens)
          }
        }));
      }
      onToast(successMsg, 'success');
      if (autoClearedFallback) {
        onToast('原备选模型已停用，已自动清除', 'info');
      }
      // Refresh model boundScenes tags silently so Section 2 reflects new bindings immediately
      try {
        await reloadModelsAndScenes();
      } catch {
        // non-blocking refresh failure
      }
    } catch (err) {
      onToast(getErrMsg(err, `保存「${scene.name}」配置失败`), 'error');
    } finally {
      setSavingSceneMap((prev) => {
        const next = { ...prev };
        delete next[scene.sceneKey];
        return next;
      });
    }
  }

  function handleScenePrimarySelect(scene: AiSceneItem, rawValue: string) {
    if (savingSceneMap[scene.sceneKey]) return;

    let nextMode: AiSceneMode = 'default';
    let nextPrimaryId: string | null = null;
    let nextFallbackId: string | null = scene.fallbackModelId;
    let targetLabel = '跟随默认模型';

    if (rawValue === '__default__') {
      nextMode = 'default';
      nextPrimaryId = null;
      if (defaultModel && nextFallbackId === defaultModel.id) {
        nextFallbackId = null;
      }
      targetLabel = '跟随默认模型';
    } else if (rawValue === '__local_rules__') {
      nextMode = 'local_rules';
      nextPrimaryId = null;
      nextFallbackId = null;
      targetLabel = '本地确定性规则';
    } else if (rawValue.startsWith('model:')) {
      const chosenId = rawValue.slice('model:'.length);
      nextMode = 'model';
      nextPrimaryId = chosenId;
      if (nextFallbackId === chosenId) {
        nextFallbackId = null;
      }
      const chosen = modelById.get(chosenId);
      targetLabel = chosen ? chosen.name : chosenId;
    }

    void saveSceneUpdate(
      scene,
      {
        mode: nextMode,
        primaryModelId: nextPrimaryId,
        fallbackModelId: nextFallbackId,
        temperature: scene.temperature,
        maxTokens: scene.maxTokens
      },
      `「${scene.name}」已生效：${targetLabel}`
    );
  }

  function handleSceneFallbackSelect(scene: AiSceneItem, rawValue: string) {
    if (savingSceneMap[scene.sceneKey]) return;
    const nextFallbackId = rawValue ? rawValue : null;
    const chosen = nextFallbackId ? modelById.get(nextFallbackId) : null;
    const label = chosen ? `备选模型：${chosen.name}` : '已关闭备选模型（走全局降级策略）';

    void saveSceneUpdate(
      scene,
      {
        mode: scene.mode,
        primaryModelId: scene.primaryModelId,
        fallbackModelId: nextFallbackId,
        temperature: scene.temperature,
        maxTokens: scene.maxTokens
      },
      `「${scene.name}」${label}`
    );
  }

  function toggleSceneParams(scene: AiSceneItem) {
    const key = scene.sceneKey;
    setOpenSceneParams((prev) => {
      const willOpen = !prev[key];
      if (willOpen) {
        if (!dirtySceneParamKeysRef.current.has(key)) {
          setSceneParamDrafts((drafts) => ({
            ...drafts,
            [key]: {
              temperatureText:
                scene.temperature === null || scene.temperature === undefined
                  ? ''
                  : String(scene.temperature),
              maxTokensText:
                scene.maxTokens === null || scene.maxTokens === undefined
                  ? ''
                  : String(scene.maxTokens)
            }
          }));
        }
        setSceneParamErrors((errs) => {
          if (!errs[key]) return errs;
          const next = { ...errs };
          delete next[key];
          return next;
        });
      }
      return { ...prev, [key]: willOpen };
    });
  }

  function handleSaveSceneParams(scene: AiSceneItem) {
    if (savingSceneMap[scene.sceneKey]) return;
    const draft = sceneParamDrafts[scene.sceneKey] ?? { temperatureText: '', maxTokensText: '' };

    const parsedTemp = parseOptionalNumber(draft.temperatureText, {
      label: '温度（Temperature）',
      min: 0,
      max: 2
    });
    if (parsedTemp.error) {
      setSceneParamErrors((prev) => ({ ...prev, [scene.sceneKey]: parsedTemp.error! }));
      return;
    }

    const parsedMax = parseOptionalNumber(draft.maxTokensText, {
      label: '输出上限（Max Tokens）',
      min: 128,
      max: 16384,
      integer: true
    });
    if (parsedMax.error) {
      setSceneParamErrors((prev) => ({ ...prev, [scene.sceneKey]: parsedMax.error! }));
      return;
    }

    setSceneParamErrors((prev) => {
      if (!prev[scene.sceneKey]) return prev;
      const next = { ...prev };
      delete next[scene.sceneKey];
      return next;
    });

    void saveSceneUpdate(
      scene,
      {
        mode: scene.mode,
        primaryModelId: scene.primaryModelId,
        fallbackModelId: scene.fallbackModelId,
        temperature: parsedTemp.value,
        maxTokens: parsedMax.value
      },
      `「${scene.name}」场景参数已保存生效`,
      { clearParamDirty: true }
    );
  }

  function handleClearSceneParams(scene: AiSceneItem) {
    if (savingSceneMap[scene.sceneKey]) return;
    setSceneParamErrors((prev) => {
      if (!prev[scene.sceneKey]) return prev;
      const next = { ...prev };
      delete next[scene.sceneKey];
      return next;
    });
    if (scene.temperature !== null || scene.maxTokens !== null) {
      void saveSceneUpdate(
        scene,
        {
          mode: scene.mode,
          primaryModelId: scene.primaryModelId,
          fallbackModelId: scene.fallbackModelId,
          temperature: null,
          maxTokens: null
        },
        `「${scene.name}」已恢复继承默认生成参数`,
        { clearParamDirty: true }
      );
    } else {
      clearSceneParamDirty(scene.sceneKey);
      setSceneParamDrafts((prev) => ({
        ...prev,
        [scene.sceneKey]: { temperatureText: '', maxTokensText: '' }
      }));
    }
  }

  // ==================== Section 2: Model Row Handlers ====================

  function canDeleteModel(model: AiModelItem): boolean {
    return canPublish && (!model.hasApiKey || canPublishSecret);
  }

  async function executeToggleModelEnabled(model: AiModelItem, nextEnabled: boolean) {
    setBusyModelMap((prev) => ({ ...prev, [model.id]: 'toggle' }));
    try {
      const res = await adminApi.updateAiModel(model.id, { enabled: nextEnabled });
      const approvalId = extractPendingApprovalId(res);
      if (approvalId !== null) {
        onToast(`已提交双人复核审批（审批单号：${approvalId}）`, 'info');
      } else {
        onToast(
          nextEnabled ? `已启用模型「${model.name}」` : `已停用模型「${model.name}」`,
          'success'
        );
      }
      await reloadModelsAndScenes();
    } catch (err) {
      onToast(getErrMsg(err, '更新模型启用状态失败'), 'error');
    } finally {
      setBusyModelMap((prev) => {
        const next = { ...prev };
        delete next[model.id];
        return next;
      });
    }
  }

  function handleClickModelToggle(model: AiModelItem) {
    if (!canPublish || busyModelMap[model.id]) return;
    const nextEnabled = !model.enabled;
    if (requiresDisableImpactConfirm(model, nextEnabled)) {
      setDisableConfirm({ model, source: 'row_toggle' });
      return;
    }
    void executeToggleModelEnabled(model, nextEnabled);
  }

  async function handleSetDefaultModel(model: AiModelItem) {
    if (!canPublish || busyModelMap[model.id]) return;
    setBusyModelMap((prev) => ({ ...prev, [model.id]: 'default' }));
    try {
      const res = await adminApi.updateAiModel(model.id, { isDefault: true });
      const approvalId = extractPendingApprovalId(res);
      if (approvalId !== null) {
        onToast(`已提交双人复核审批（审批单号：${approvalId}）`, 'info');
      } else {
        onToast(`已将「${model.name}」设为默认兜底模型`, 'success');
      }
      await reloadModelsAndScenes();
    } catch (err) {
      onToast(getErrMsg(err, '设置默认模型失败'), 'error');
    } finally {
      setBusyModelMap((prev) => {
        const next = { ...prev };
        delete next[model.id];
        return next;
      });
    }
  }

  async function handleTestRowModel(model: AiModelItem) {
    if (busyModelMap[model.id]) return;
    if (!canEditDraft) {
      onToast('当前管理员角色无权发起连通性测试（缺少 config:edit_draft 权限）', 'error');
      return;
    }
    setBusyModelMap((prev) => ({ ...prev, [model.id]: 'test' }));
    try {
      const res = await adminApi.testSavedAiModel(model.id);
      setRowTestResults((prev) => ({ ...prev, [model.id]: res }));
      if (res.ok) {
        onToast(`「${model.name}」连通正常（${res.latencyMs} ms）`, 'success');
      } else {
        onToast(res.error || `「${model.name}」连通失败（HTTP ${res.status}）`, 'error');
      }
      try {
        await reloadModelsAndScenes();
      } catch {
        // non-blocking
      }
    } catch (err) {
      const msg = getErrMsg(err, `测试「${model.name}」失败`);
      setRowTestResults((prev) => ({
        ...prev,
        [model.id]: {
          ok: false,
          status: err instanceof AdminApiError ? err.status : 0,
          latencyMs: 0,
          model: model.modelId,
          baseUrl: model.baseUrl,
          error: msg
        }
      }));
      onToast(msg, 'error');
    } finally {
      setBusyModelMap((prev) => {
        const next = { ...prev };
        delete next[model.id];
        return next;
      });
    }
  }

  function handleOpenDeleteModal(model: AiModelItem) {
    if (!canDeleteModel(model)) {
      onToast(
        model.hasApiKey && !canPublishSecret
          ? '删除已保存密钥的模型需要超级管理员权限（config:publish_secret）'
          : '当前管理员角色无权删除模型（缺少 config:publish 权限）',
        'error'
      );
      return;
    }
    setDeleteModal({
      model,
      affectedScenes: model.boundScenes || [],
      forceRequired: (model.boundScenes || []).length > 0,
      confirmedForce: false
    });
  }

  async function handleConfirmDeleteModel() {
    if (!deleteModal || deletingModel) return;
    const { model, forceRequired } = deleteModal;
    if (!canDeleteModel(model)) {
      onToast('当前管理员角色无权删除该模型', 'error');
      return;
    }
    setDeletingModel(true);
    try {
      const res = await adminApi.deleteAiModel(model.id, forceRequired);
      setDeleteModal(null);
      const approvalId = extractPendingApprovalId(res);
      if (approvalId !== null) {
        onToast(`已提交双人复核审批（审批单号：${approvalId}）`, 'info');
      } else {
        setRowTestResults((prev) => {
          if (!prev[model.id]) return prev;
          const next = { ...prev };
          delete next[model.id];
          return next;
        });
        const clearedCount = res?.clearedScenes?.length ?? 0;
        onToast(
          clearedCount > 0
            ? `已删除模型「${model.name}」，并解除 ${clearedCount} 个场景关联`
            : `已删除模型「${model.name}」`,
          'success'
        );
      }
      await reloadModelsAndScenes();
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 409 && !forceRequired) {
        const errScenes = extractBoundScenesFromError(err);
        let mergedScenes = errScenes;
        if (mergedScenes.length === 0) {
          try {
            const latestScenesRes = await adminApi.listAiScenes();
            const latestScenes = toList<AiSceneItem>(latestScenesRes);
            mergedScenes = latestScenes
              .filter(
                (s) => s.primaryModelId === model.id || s.fallbackModelId === model.id
              )
              .map((s) => s.sceneKey);
          } catch {
            // fallback to generic message
          }
        }
        setDeleteModal({
          model,
          affectedScenes: mergedScenes,
          forceRequired: true,
          confirmedForce: false
        });
        onToast('该模型正被服务场景引用，请确认解除关联后再删除', 'info');
      } else {
        onToast(getErrMsg(err, `删除模型「${model.name}」失败`), 'error');
      }
    } finally {
      setDeletingModel(false);
    }
  }

  // ==================== Add / Edit Model Modal Handlers ====================

  function invalidateModalTest() {
    modalTestSeqRef.current += 1;
    setModalTestResult(null);
    setTestingModal(false);
  }

  function openCreateModelModal(presetId: PresetId = 'deepseek') {
    if (!canPublish) {
      onToast('当前管理员角色无权新增模型（缺少 config:publish 权限）', 'error');
      return;
    }
    const preset = PROVIDER_PRESETS.find((p) => p.id === presetId) ?? PROVIDER_PRESETS[0];
    if (preset.isLocal && !canPublishSecret) {
      onToast('新建本地免密推理节点需要超级管理员权限（config:publish_secret）', 'error');
      return;
    }
    modalPrevOriginRef.current = extractOrigin(preset.baseUrl);
    modalKeyVersionRef.current += 1;
    invalidateModalTest();
    setModalSubmitError('');
    setModelForm({
      open: true,
      editingModel: null,
      presetId: preset.id,
      name: preset.id === 'custom' ? '' : preset.recommendedName,
      provider: preset.provider,
      baseUrl: preset.baseUrl,
      modelId: preset.defaultModel,
      apiKey: '',
      apiKeyVisible: false,
      clearApiKey: false,
      isLocal: preset.isLocal,
      isDefault: models.length === 0,
      enabled: true,
      temperatureText: '',
      maxTokensText: '',
      timeoutMsText: '',
      note: '',
      overridesOpen: false,
      originGuideActive: false
    });
  }

  function openEditModelModal(model: AiModelItem) {
    if (!canPublish) {
      onToast('当前管理员角色无权编辑模型（缺少 config:publish 权限）', 'error');
      return;
    }
    const presetId = detectPresetId(model.provider, model.baseUrl, model.isLocal);
    modalPrevOriginRef.current = extractOrigin(model.baseUrl);
    modalKeyVersionRef.current += 1;
    invalidateModalTest();
    setModalSubmitError('');
    setModelForm({
      open: true,
      editingModel: model,
      presetId,
      name: model.name,
      provider: model.provider || presetId,
      baseUrl: model.baseUrl,
      modelId: model.modelId,
      // Strictly never seed masked '****' into apiKey input
      apiKey: '',
      apiKeyVisible: false,
      clearApiKey: Boolean(model.isLocal && model.hasApiKey && canPublishSecret),
      isLocal: model.isLocal,
      isDefault: model.isDefault,
      enabled: model.enabled,
      temperatureText:
        model.temperature === null || model.temperature === undefined
          ? ''
          : String(model.temperature),
      maxTokensText:
        model.maxTokens === null || model.maxTokens === undefined ? '' : String(model.maxTokens),
      timeoutMsText:
        model.timeoutMs === null || model.timeoutMs === undefined ? '' : String(model.timeoutMs),
      note: model.note ?? '',
      overridesOpen: false,
      originGuideActive: false
    });
  }

  function closeModelModal() {
    if (savingModel) return;
    modalKeyVersionRef.current += 1;
    invalidateModalTest();
    setModalSubmitError('');
    setModelForm({ ...INITIAL_MODEL_FORM, open: false });
  }

  // Permission & security guards inside modal
  const editingModel = modelForm.editingModel;
  const modalBaseUrlLockedForPerm = Boolean(
    !canPublishSecret && (editingModel?.hasApiKey || editingModel?.isLocal)
  );
  const modalLocalLockedForPerm = !canPublishSecret;

  // Computed cross-origin & cloud-to-local saved key protection inside modal
  const editingOriginalOrigin = editingModel ? extractOrigin(editingModel.baseUrl) : null;
  const modalCurrentOrigin = extractOrigin(modelForm.baseUrl);
  const isModalCrossOrigin = Boolean(
    editingModel &&
      editingModel.hasApiKey &&
      editingOriginalOrigin &&
      modalCurrentOrigin &&
      editingOriginalOrigin !== modalCurrentOrigin
  );
  const isModalLocalWithSavedKey = Boolean(
    editingModel && editingModel.hasApiKey && modelForm.isLocal
  );
  const modalRequiresKeyActionForOrigin = Boolean(
    (isModalCrossOrigin || isModalLocalWithSavedKey) &&
      (modelForm.isLocal || !modelForm.apiKey.trim()) &&
      !modelForm.clearApiKey
  );

  function applyModalBaseUrlTransition(nextUrl: string, nextIsLocal: boolean) {
    const nextOrigin = extractOrigin(nextUrl);
    const originChanged = nextOrigin !== modalPrevOriginRef.current;
    modalPrevOriginRef.current = nextOrigin;

    if (originChanged) {
      modalKeyVersionRef.current += 1;
      invalidateModalTest();
    }

    const editing = modelForm.editingModel;
    const origOrigin = editing ? extractOrigin(editing.baseUrl) : null;
    const crossFromSaved = Boolean(
      editing &&
        editing.hasApiKey &&
        !nextIsLocal &&
        origOrigin &&
        nextOrigin &&
        origOrigin !== nextOrigin
    );

    if (originChanged && crossFromSaved && canPublishSecret) {
      window.setTimeout(() => {
        modalApiKeyInputRef.current?.focus();
      }, 40);
    }

    return { originChanged, crossFromSaved };
  }

  function handleSelectModalPreset(preset: ProviderPreset) {
    if (savingModel) return;
    if (!canPublishSecret && preset.isLocal) {
      setModalSubmitError('新建或切换本地免密推理节点需要超级管理员权限（config:publish_secret）');
      return;
    }
    if (modalBaseUrlLockedForPerm && preset.id !== modelForm.presetId) {
      setModalSubmitError(
        editingModel?.hasApiKey
          ? '该模型已保存密钥，修改接口地址或服务商需要超级管理员权限（config:publish_secret）'
          : '修改本地免密推理节点地址需要超级管理员权限（config:publish_secret）'
      );
      return;
    }

    const nextUrl = preset.id === 'custom' ? modelForm.baseUrl : preset.baseUrl;
    const { originChanged, crossFromSaved } = applyModalBaseUrlTransition(nextUrl, preset.isLocal);

    setModalSubmitError('');
    invalidateModalTest();

    setModelForm((prev) => {
      const shouldAutoName =
        !prev.editingModel && (!prev.name.trim() || AUTO_PRESET_NAMES.has(prev.name.trim()));
      const switchingToLocal = !prev.isLocal && preset.isLocal;
      const leavingLocal = prev.isLocal && !preset.isLocal;
      const nextClearApiKey = switchingToLocal
        ? Boolean(prev.editingModel?.hasApiKey)
        : leavingLocal
          ? false
          : prev.clearApiKey;

      return {
        ...prev,
        presetId: preset.id,
        provider: preset.provider,
        name: shouldAutoName
          ? preset.id === 'custom'
            ? ''
            : preset.recommendedName
          : prev.name,
        baseUrl: preset.id === 'custom' ? prev.baseUrl : preset.baseUrl,
        modelId: preset.id === 'custom' ? prev.modelId : preset.defaultModel,
        isLocal: preset.isLocal,
        apiKey: originChanged || preset.isLocal ? '' : prev.apiKey,
        apiKeyVisible: originChanged || preset.isLocal ? false : prev.apiKeyVisible,
        clearApiKey: nextClearApiKey,
        originGuideActive: crossFromSaved
      };
    });

    if (preset.id === 'custom') {
      window.setTimeout(() => {
        modalBaseUrlInputRef.current?.focus();
      }, 30);
    }
  }

  function handleModalBaseUrlChange(nextUrl: string) {
    if (modalBaseUrlLockedForPerm) return;
    const { originChanged, crossFromSaved } = applyModalBaseUrlTransition(
      nextUrl,
      modelForm.isLocal
    );
    setModalSubmitError('');
    invalidateModalTest();

    setModelForm((prev) => ({
      ...prev,
      baseUrl: nextUrl,
      apiKey: originChanged ? '' : prev.apiKey,
      apiKeyVisible: originChanged ? false : prev.apiKeyVisible,
      originGuideActive: crossFromSaved
    }));
  }

  function handleModalApiKeyChange(nextVal: string) {
    if (!canPublishSecret) return;
    modalKeyVersionRef.current += 1;
    invalidateModalTest();
    setModalSubmitError('');
    setModelForm((prev) => ({
      ...prev,
      apiKey: nextVal,
      clearApiKey: nextVal.trim().length > 0 ? false : prev.clearApiKey,
      originGuideActive: nextVal.trim().length > 0 ? false : prev.originGuideActive
    }));
  }

  async function handleTestModalConnection() {
    if (testingModal || savingModel) return;
    if (!canEditDraft) {
      onToast('当前管理员角色无权发起连通性测试（缺少 config:edit_draft 权限）', 'error');
      return;
    }

    const baseUrl = modelForm.baseUrl.trim();
    const modelId = modelForm.modelId.trim();
    const rawKeyInput = modelForm.apiKey;
    const newKey = rawKeyInput.trim();

    const urlErr = validateUrlString(baseUrl, modelForm.isLocal);
    if (urlErr) {
      setModalSubmitError(urlErr);
      return;
    }
    if (!modelId) {
      setModalSubmitError('请先填写模型 ID');
      return;
    }
    if (modelId.length > 128) {
      setModalSubmitError('模型 ID 长度不能超过 128 个字符');
      return;
    }

    const editing = modelForm.editingModel;
    const isUnchangedSavedModel = Boolean(
      editing &&
        normalizeBaseUrl(baseUrl) === normalizeBaseUrl(editing.baseUrl) &&
        modelId === editing.modelId.trim() &&
        modelForm.isLocal === editing.isLocal &&
        !newKey &&
        !modelForm.clearApiKey
    );

    if (!isUnchangedSavedModel && !modelForm.isLocal && !newKey) {
      setModalSubmitError(
        editing
          ? '连接参数已变更，请填写用于测试的 API Key，或先保存模型后再测'
          : '请先填写用于测试的 API Key'
      );
      if (canPublishSecret && !modelForm.clearApiKey) {
        setModelForm((prev) => ({ ...prev, originGuideActive: true }));
        modalApiKeyInputRef.current?.focus();
      }
      return;
    }

    if (!modelForm.isLocal && newKey) {
      const keyErr = validateModelApiKey(rawKeyInput);
      if (keyErr) {
        setModalSubmitError(keyErr);
        return;
      }
    }

    setModalSubmitError('');

    const reqSeq = ++modalTestSeqRef.current;
    const snapshot = {
      baseUrl,
      modelId,
      isLocal: modelForm.isLocal,
      keyVersion: modalKeyVersionRef.current
    };

    setTestingModal(true);
    setModalTestResult(null);
    try {
      let res: AiConnectionTestResult;
      if (isUnchangedSavedModel && editing) {
        res = await adminApi.testSavedAiModel(editing.id);
      } else {
        const payload: AiConnectionTestPayload = {
          baseUrl,
          model: modelId,
          localEngine: modelForm.isLocal,
          ...(!modelForm.isLocal && newKey ? { apiKey: newKey } : {})
        };
        res = await adminApi.testAiConnection(payload);
      }

      const latest = latestModalSnapshotRef.current;
      if (
        reqSeq !== modalTestSeqRef.current ||
        latest.baseUrl !== snapshot.baseUrl ||
        latest.modelId !== snapshot.modelId ||
        latest.isLocal !== snapshot.isLocal ||
        latest.keyVersion !== snapshot.keyVersion
      ) {
        return;
      }

      setModalTestResult(res);
      if (res.ok) {
        onToast(`连通测试成功（${res.latencyMs} ms）`, 'success');
      } else {
        onToast(res.error || `连通测试失败（HTTP ${res.status}）`, 'error');
      }

      if (isUnchangedSavedModel) {
        try {
          await reloadModelsAndScenes();
        } catch {
          // non-blocking
        }
      }
    } catch (err) {
      const latest = latestModalSnapshotRef.current;
      if (
        reqSeq !== modalTestSeqRef.current ||
        latest.baseUrl !== snapshot.baseUrl ||
        latest.modelId !== snapshot.modelId ||
        latest.isLocal !== snapshot.isLocal ||
        latest.keyVersion !== snapshot.keyVersion
      ) {
        return;
      }
      const msg = getErrMsg(err, '模型连通性测试失败');
      setModalTestResult({
        ok: false,
        status: err instanceof AdminApiError ? err.status : 0,
        latencyMs: 0,
        model: modelId,
        baseUrl,
        error: msg
      });
      onToast(msg, 'error');
    } finally {
      if (reqSeq === modalTestSeqRef.current) {
        setTestingModal(false);
      }
    }
  }

  async function submitEditModelUpdate(pending: PendingEditModelUpdate) {
    if (savingModel) return;
    setModalSubmitError('');
    setSavingModel(true);
    try {
      const res = await adminApi.updateAiModel(pending.id, pending.payload);
      const approvalId = extractPendingApprovalId(res);
      if (approvalId !== null) {
        onToast(`已提交双人复核审批（审批单号：${approvalId}）`, 'info');
      } else {
        if (pending.connectionChanged) {
          setRowTestResults((prev) => {
            if (!prev[pending.id]) return prev;
            const next = { ...prev };
            delete next[pending.id];
            return next;
          });
        }
        onToast(`模型「${pending.name}」已更新并生效`, 'success');
      }

      // Immediately clear plaintext apiKey & close modal (including pending_approval)
      modalKeyVersionRef.current += 1;
      invalidateModalTest();
      setModelForm({ ...INITIAL_MODEL_FORM, open: false });

      try {
        await reloadModelsAndScenes();
      } catch {
        onToast('模型已保存，但列表刷新失败，请点击刷新重试', 'error');
      }
    } catch (err) {
      const msg = getErrMsg(err, '保存模型配置失败');
      setModalSubmitError(msg);
      onToast(msg, 'error');
    } finally {
      setSavingModel(false);
    }
  }

  async function handleSaveModelModal(e: React.FormEvent) {
    e.preventDefault();
    if (savingModel) return;
    if (!canPublish) {
      onToast('当前管理员角色无权保存模型（缺少 config:publish 权限）', 'error');
      return;
    }

    const editing = modelForm.editingModel;
    const name = modelForm.name.trim();
    const baseUrl = modelForm.baseUrl.trim();
    const modelId = modelForm.modelId.trim();
    const provider = modelForm.provider.trim() || modelForm.presetId || 'custom';
    const rawKeyInput = modelForm.apiKey;
    const rawKey = rawKeyInput.trim();

    if (!name) {
      setModalSubmitError('请填写模型显示名称');
      return;
    }
    if (name.length > 80) {
      setModalSubmitError('模型显示名称长度不能超过 80 个字符');
      return;
    }
    if (!modelId) {
      setModalSubmitError('请填写模型 ID');
      return;
    }
    if (modelId.length > 128) {
      setModalSubmitError('模型 ID 长度不能超过 128 个字符');
      return;
    }

    const baseUrlChanged = editing
      ? normalizeBaseUrl(baseUrl) !== normalizeBaseUrl(editing.baseUrl)
      : true;
    const isLocalChanged = editing ? modelForm.isLocal !== editing.isLocal : modelForm.isLocal;

    if (!canPublishSecret) {
      if (modelForm.isLocal && (!editing || !editing.isLocal)) {
        setModalSubmitError('新建或切换本地免密推理节点需要超级管理员权限（config:publish_secret）');
        return;
      }
      if (editing?.hasApiKey && (baseUrlChanged || isLocalChanged)) {
        setModalSubmitError(
          '修改已保存密钥模型的接口地址或本地推理模式需要超级管理员权限（config:publish_secret）'
        );
        return;
      }
      if (editing?.isLocal && (baseUrlChanged || isLocalChanged)) {
        setModalSubmitError(
          '修改本地免密推理节点的地址或模式需要超级管理员权限（config:publish_secret）'
        );
        return;
      }
    }

    const urlErr = validateUrlString(baseUrl, modelForm.isLocal);
    if (urlErr) {
      setModalSubmitError(urlErr);
      return;
    }

    if (!modelForm.isLocal && rawKey) {
      if (!canPublishSecret) {
        setModalSubmitError('保存或修改 API Key 需要超级管理员权限（config:publish_secret）');
        return;
      }
      const keyErr = validateModelApiKey(rawKeyInput);
      if (keyErr) {
        setModalSubmitError(keyErr);
        return;
      }
    }

    if (modelForm.clearApiKey && !canPublishSecret) {
      setModalSubmitError('清除已保存 API Key 需要超级管理员权限（config:publish_secret）');
      return;
    }

    if (modalRequiresKeyActionForOrigin) {
      if (isModalLocalWithSavedKey) {
        setModalSubmitError(
          !canPublishSecret
            ? '切换本地免密模式并清除旧密钥需要超级管理员权限（config:publish_secret）'
            : '切换为本地免密模式时必须勾选「清除已保存密钥」，防止原云端密钥残留'
        );
      } else {
        setModalSubmitError(
          !canPublishSecret
            ? '已跨源修改接口地址，该操作需重填或清除旧密钥（需要 config:publish_secret 权限）'
            : '已跨源修改接口地址，出于安全保护不会复用旧密钥，请重新填写新 API Key 或勾选「清除已保存密钥」'
        );
        setModelForm((prev) => ({ ...prev, originGuideActive: true }));
        modalApiKeyInputRef.current?.focus();
      }
      return;
    }

    const parsedTemp = parseOptionalNumber(modelForm.temperatureText, {
      label: '温度（Temperature）',
      min: 0,
      max: 2
    });
    if (parsedTemp.error) {
      setModalSubmitError(parsedTemp.error);
      setModelForm((prev) => ({ ...prev, overridesOpen: true }));
      return;
    }

    const parsedMaxTokens = parseOptionalNumber(modelForm.maxTokensText, {
      label: '最大输出 Token',
      min: 128,
      max: 16384,
      integer: true
    });
    if (parsedMaxTokens.error) {
      setModalSubmitError(parsedMaxTokens.error);
      setModelForm((prev) => ({ ...prev, overridesOpen: true }));
      return;
    }

    const parsedTimeout = parseOptionalNumber(modelForm.timeoutMsText, {
      label: '请求超时（ms）',
      min: 3000,
      max: 180000,
      integer: true
    });
    if (parsedTimeout.error) {
      setModalSubmitError(parsedTimeout.error);
      setModelForm((prev) => ({ ...prev, overridesOpen: true }));
      return;
    }

    const noteVal = modelForm.note.trim() ? modelForm.note.trim() : null;

    if (editing) {
      const modelIdChanged = modelId !== editing.modelId.trim();
      const shouldSendClearKey = Boolean(modelForm.clearApiKey && editing.hasApiKey);
      const shouldSendNewKey = Boolean(!modelForm.isLocal && rawKey);
      const connectionChanged = Boolean(
        baseUrlChanged ||
          modelIdChanged ||
          isLocalChanged ||
          shouldSendNewKey ||
          shouldSendClearKey
      );

      const updatePayload: UpdateAiModelPayload = {
        name,
        provider,
        ...(baseUrlChanged ? { baseUrl } : {}),
        ...(modelIdChanged ? { modelId } : {}),
        ...(isLocalChanged ? { isLocal: modelForm.isLocal } : {}),
        isDefault: modelForm.isDefault,
        enabled: modelForm.enabled,
        temperature: parsedTemp.value,
        maxTokens: parsedMaxTokens.value,
        timeoutMs: parsedTimeout.value,
        note: noteVal
      };
      if (shouldSendNewKey) {
        updatePayload.apiKey = rawKey;
      } else if (shouldSendClearKey) {
        updatePayload.clearApiKey = true;
      }

      const pending: PendingEditModelUpdate = {
        id: editing.id,
        name,
        payload: updatePayload,
        connectionChanged
      };

      if (requiresDisableImpactConfirm(editing, modelForm.enabled)) {
        setModalSubmitError('');
        setDisableConfirm({
          model: editing,
          source: 'edit_modal',
          pendingUpdate: pending
        });
        return;
      }

      await submitEditModelUpdate(pending);
      return;
    }

    setModalSubmitError('');
    setSavingModel(true);
    try {
      const createPayload: CreateAiModelPayload = {
        name,
        provider,
        baseUrl,
        modelId,
        isLocal: modelForm.isLocal,
        isDefault: modelForm.isDefault,
        enabled: modelForm.enabled,
        temperature: parsedTemp.value,
        maxTokens: parsedMaxTokens.value,
        timeoutMs: parsedTimeout.value,
        note: noteVal,
        ...(!modelForm.isLocal && rawKey ? { apiKey: rawKey } : {})
      };

      const res = await adminApi.createAiModel(createPayload);
      const approvalId = extractPendingApprovalId(res);
      if (approvalId !== null) {
        onToast(`已提交双人复核审批（审批单号：${approvalId}）`, 'info');
      } else {
        onToast(`已新增模型「${name}」`, 'success');
      }

      // Immediately clear plaintext apiKey & close modal (including pending_approval)
      modalKeyVersionRef.current += 1;
      invalidateModalTest();
      setModelForm({ ...INITIAL_MODEL_FORM, open: false });

      try {
        await reloadModelsAndScenes();
      } catch {
        onToast('模型已保存，但列表刷新失败，请点击刷新重试', 'error');
      }
    } catch (err) {
      const msg = getErrMsg(err, '保存模型配置失败');
      setModalSubmitError(msg);
      onToast(msg, 'error');
    } finally {
      setSavingModel(false);
    }
  }

  // ==================== Section 3: Global Policy Handlers ====================

  function updateGlobalValue(item: SystemConfigItem, nextVal: unknown, rawText?: string) {
    if (applyingGlobal || !canPublish || isSafetyLocked(item)) return;
    const key = item.configKey;

    setResetKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });

    const matchesEffective =
      valuesEqual(nextVal, item.value) &&
      (rawText === undefined || validateGlobalItemValue(item, rawText, nextVal) === null);

    setLocalChanges((prev) => {
      const next = { ...prev };
      if (matchesEffective) {
        delete next[key];
      } else {
        next[key] = nextVal;
      }
      return next;
    });

    if (rawText !== undefined) {
      setRawTexts((prev) => ({ ...prev, [key]: rawText }));
    } else {
      setRawTexts((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }

  function handleResetGlobalField(key: string) {
    if (applyingGlobal || !canPublish) return;
    const meta = itemByKey.get(key);
    if (!meta || isSafetyLocked(meta)) return;

    setLocalChanges((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setRawTexts((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (normalizeSource(meta.source) === 'db') {
      setResetKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
    }
  }

  function handleUndoGlobalField(key: string) {
    if (applyingGlobal) return;
    setResetKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setLocalChanges((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setRawTexts((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  async function handleQuickApplyGlobal() {
    if (applyingGlobal) return;
    if (!canPublish) {
      onToast('当前管理员角色无权发布全局策略（缺少 config:publish 权限）', 'error');
      return;
    }
    if (activeDraft) {
      onToast('存在未发布的配置草稿，请先去配置中心处理或撤回 AI 草稿项', 'error');
      return;
    }
    if (globalValidationErrorCount > 0) {
      const firstErr = Object.values(globalValidationErrors)[0];
      onToast(firstErr || `存在 ${globalValidationErrorCount} 项参数校验未通过`, 'error');
      return;
    }

    const changes: Record<string, unknown> = {};
    const finalResetKeys = Array.from(resetKeys);

    for (const [k, rawVal] of Object.entries(localChanges)) {
      if (resetKeys.has(k) || !GLOBAL_POLICY_KEY_SET.has(k)) continue;
      const meta = itemByKey.get(k);
      if (!meta || meta.isSecret || isSafetyLocked(meta)) continue;

      const vt = normalizeValueType(meta.valueType);
      const rawText = rawTexts[k];
      let finalVal: unknown = rawVal;
      if (vt === 'number') {
        finalVal = Number(rawText !== undefined ? rawText.trim() : rawVal);
      } else if (vt === 'string') {
        finalVal = String(rawVal ?? '').trim();
      }
      if (!valuesEqual(finalVal, meta.value)) {
        changes[k] = finalVal;
      }
    }

    if (Object.keys(changes).length === 0 && finalResetKeys.length === 0) {
      onToast('全局策略暂无待保存修改', 'info');
      return;
    }

    setApplyingGlobal(true);
    try {
      const res = await adminApi.quickApplyConfig({
        ...(Object.keys(changes).length > 0 ? { changes } : {}),
        ...(finalResetKeys.length > 0 ? { resetKeys: finalResetKeys } : {}),
        reason: 'AI 全局预算与兜底策略更新'
      });

      resetGlobalEdits();

      if (res.status === 'pending_approval' || res.approvalId) {
        onToast(`已提交双人复核审批，审批单号：${res.approvalId || '-'}`, 'info');
      } else if (!res.changed) {
        onToast('全局策略与线上生效值一致，无需更新', 'info');
      } else if (res.pendingApplyKeys && res.pendingApplyKeys.length > 0) {
        onToast(
          `全局策略已保存（v${res.version}），其中 ${res.pendingApplyKeys.length} 项需重启后生效`,
          'success'
        );
      } else {
        onToast(`全局策略已保存并热生效（v${res.version}）`, 'success');
      }

      try {
        const [cfgRes, draftRes] = await Promise.all([
          adminApi.listConfigs('ai'),
          adminApi.getDraft().catch(() => ({ draft: null }))
        ]);
        setItems(toList<SystemConfigItem>(cfgRes));
        setCurrentVersion(typeof cfgRes.currentVersion === 'number' ? cfgRes.currentVersion : 0);
        setActiveDraft(cfgRes.activeDraft ?? draftRes?.draft ?? null);
      } catch {
        onToast('配置已提交生效，但刷新失败，请点击刷新重试', 'error');
      }
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 409) {
        onToast(
          `${getErrMsg(err, '存在未发布的配置草稿或版本冲突')}，已保留您的当前输入`,
          'error'
        );
        try {
          const draftRes = await adminApi.getDraft();
          setActiveDraft(draftRes?.draft ?? null);
        } catch {
          // ignore
        }
      } else {
        onToast(getErrMsg(err, '保存全局策略失败'), 'error');
      }
    } finally {
      setApplyingGlobal(false);
    }
  }

  async function handleRevertAiDraft() {
    if (!canRevertAiDraft || !activeDraft || revertingDraft) return;
    setRevertingDraft(true);
    try {
      const res = await adminApi.saveDraft(
        {},
        '撤回 AI 模型配置域草稿项',
        savedAiDraftKeys,
        activeDraft.fingerprint ?? ''
      );
      const remaining = res?.draft ?? null;
      setActiveDraft(remaining);
      onToast(
        remaining
          ? '已撤回 AI 草稿项，并保留了配置中心其他域草稿'
          : '已撤回全部 AI 草稿项，当前无待发草稿',
        'info'
      );
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 409) {
        onToast(`${getErrMsg(err, '草稿状态已变化')}，已刷新最新草稿`, 'error');
        try {
          const draftRes = await adminApi.getDraft();
          setActiveDraft(draftRes?.draft ?? null);
        } catch {
          // ignore
        }
      } else {
        onToast(getErrMsg(err, '撤回 AI 草稿项失败'), 'error');
      }
    } finally {
      setRevertingDraft(false);
    }
  }

  function handleDiscardGlobalEdits() {
    if (applyingGlobal) return;
    resetGlobalEdits();
    onToast('已放弃全局策略未保存修改', 'info');
  }

  function handleRefreshClick() {
    if (loading || applyingGlobal) return;
    if (pendingChangeCount > 0) {
      setConfirmRefreshOpen(true);
      return;
    }
    void loadAll();
  }

  // ==================== Global Policy Field Renderer ====================

  function renderGlobalField(key: string) {
    const item = itemByKey.get(key);
    if (!item) return null;

    const locked = isSafetyLocked(item);
    const source = normalizeSource(item.source);
    const vt = normalizeValueType(item.valueType);
    const isReset = resetKeys.has(key);
    const isDirty = pendingKeySet.has(key);
    const editable = canPublish && !locked && !applyingGlobal;
    const effectiveVal = getEffectiveGlobalValue(key);
    const rawText = rawTexts[key];
    const rowErr = globalValidationErrors[key];

    if (key === 'ai.temperature') {
      const numericTemp = Number(effectiveVal);
      const safeSliderVal = Number.isFinite(numericTemp)
        ? Math.min(2, Math.max(0, numericTemp))
        : 0.2;
      return (
        <div
          key={key}
          className={`adm-ai-field-box${isDirty ? ' is-dirty' : ''}${locked ? ' is-locked' : ''}`}
        >
          <div className="adm-ai-field-head">
            <div className="adm-ai-field-title-wrap">
              <div className="adm-ai-field-label-row">
                <span className="adm-ai-field-label">{item.label}</span>
                {isReset ? (
                  <span className="adm-badge is-amber" style={{ height: 18, fontSize: 10 }}>
                    将恢复默认
                  </span>
                ) : isDirty ? (
                  <span className="adm-badge is-emerald" style={{ height: 18, fontSize: 10 }}>
                    已修改
                  </span>
                ) : null}
              </div>
              <span className="adm-ai-field-desc">
                数值越低输出越稳定确定，越高越发散（0 ~ 2）
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {source === 'db' && !isReset && editable && (
                <button
                  type="button"
                  className="adm-btn adm-btn-xs adm-btn-ghost"
                  onClick={() => handleResetGlobalField(key)}
                >
                  恢复默认
                </button>
              )}
              {isDirty && (
                <button
                  type="button"
                  className="adm-btn adm-btn-xs adm-btn-ghost"
                  onClick={() => handleUndoGlobalField(key)}
                >
                  <AiIcon name="undo" size={11} />
                  <span>撤销</span>
                </button>
              )}
            </div>
          </div>

          <div className="adm-range-wrap">
            <input
              type="range"
              className="adm-range-slider"
              min={0}
              max={2}
              step={0.05}
              disabled={!editable}
              value={safeSliderVal}
              onChange={(e) => {
                const v = Number(e.target.value);
                updateGlobalValue(item, v, String(v));
              }}
            />
            <input
              type="number"
              className="adm-input adm-mono"
              style={{ width: 84, flexShrink: 0 }}
              min={0}
              max={2}
              step={0.05}
              disabled={!editable}
              value={rawText !== undefined ? rawText : String(effectiveVal ?? '')}
              onChange={(e) => {
                const nextStr = e.target.value;
                const numVal = nextStr.trim() === '' ? NaN : Number(nextStr);
                updateGlobalValue(item, numVal, nextStr);
              }}
            />
          </div>
          {rowErr && <div className="adm-err-text">{rowErr}</div>}
        </div>
      );
    }

    if (vt === 'boolean') {
      const checked = Boolean(effectiveVal);
      return (
        <div
          key={key}
          className={`adm-ai-field-box${isDirty ? ' is-dirty' : ''}${locked ? ' is-locked' : ''}`}
        >
          <div className="adm-ai-switch-row">
            <div className="adm-ai-field-title-wrap">
              <div className="adm-ai-field-label-row">
                <span className="adm-ai-field-label">{item.label}</span>
                {locked && (
                  <span className="adm-badge is-slate" style={{ height: 18, fontSize: 10 }}>
                    <AiIcon name="lock" size={10} />
                    <span>安全底线锁定</span>
                  </span>
                )}
                {isDirty && (
                  <span className="adm-badge is-emerald" style={{ height: 18, fontSize: 10 }}>
                    {isReset ? '将恢复默认' : '已修改'}
                  </span>
                )}
              </div>
              {item.description && <span className="adm-ai-field-desc">{item.description}</span>}
              {locked && (
                <span className="adm-ai-field-desc" style={{ color: '#334155', fontWeight: 550 }}>
                  {item.lockedReason || '生产安全底线：禁止记录提示词明文，保护原型与用户隐私'}
                </span>
              )}
            </div>

            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
              <button
                type="button"
                role="switch"
                aria-checked={checked}
                aria-label={item.label}
                className={`adm-switch${checked ? ' is-on' : ''}`}
                disabled={!editable}
                onClick={() => updateGlobalValue(item, !checked)}
              >
                <span />
              </button>
              <span
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: checked ? '#059669' : '#64748B',
                  minWidth: 42
                }}
              >
                {checked ? '已开启' : '已关闭'}
              </span>
            </div>
          </div>
        </div>
      );
    }

    const rangeHint =
      item.validation?.min !== undefined || item.validation?.max !== undefined
        ? `${item.validation.min ?? '-'} ~ ${item.validation.max ?? '-'}`
        : '';

    return (
      <div
        key={key}
        className={`adm-ai-field-box${isDirty ? ' is-dirty' : ''}${locked ? ' is-locked' : ''}`}
      >
        <div className="adm-ai-field-head">
          <div className="adm-ai-field-title-wrap">
            <div className="adm-ai-field-label-row">
              <span className="adm-ai-field-label">{item.label}</span>
              {isReset ? (
                <span className="adm-badge is-amber" style={{ height: 18, fontSize: 10 }}>
                  将恢复默认
                </span>
              ) : isDirty ? (
                <span className="adm-badge is-emerald" style={{ height: 18, fontSize: 10 }}>
                  已修改
                </span>
              ) : null}
            </div>
            {(item.description || rangeHint) && (
              <span className="adm-ai-field-desc">
                {item.description}
                {rangeHint ? `（${rangeHint}）` : ''}
              </span>
            )}
          </div>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            {source === 'db' && !isReset && editable && (
              <button
                type="button"
                className="adm-btn adm-btn-xs adm-btn-ghost"
                onClick={() => handleResetGlobalField(key)}
              >
                恢复默认
              </button>
            )}
            {isDirty && (
              <button
                type="button"
                className="adm-btn adm-btn-xs adm-btn-ghost"
                onClick={() => handleUndoGlobalField(key)}
              >
                <AiIcon name="undo" size={11} />
                <span>撤销</span>
              </button>
            )}
          </div>
        </div>

        <input
          type={vt === 'number' ? 'number' : 'text'}
          className="adm-input adm-mono"
          min={vt === 'number' ? item.validation?.min : undefined}
          max={vt === 'number' ? item.validation?.max : undefined}
          step={
            vt === 'number'
              ? NUMERIC_STEP_MAP[key] && NUMERIC_STEP_MAP[key] > 0
                ? NUMERIC_STEP_MAP[key]
                : 'any'
              : undefined
          }
          disabled={!editable}
          value={
            vt === 'number'
              ? rawText !== undefined
                ? rawText
                : String(effectiveVal ?? '')
              : String(effectiveVal ?? '')
          }
          onChange={(e) => {
            if (vt === 'number') {
              const nextStr = e.target.value;
              const numVal = nextStr.trim() === '' ? NaN : Number(nextStr);
              updateGlobalValue(item, numVal, nextStr);
            } else {
              updateGlobalValue(item, e.target.value);
            }
          }}
        />
        {rowErr && <div className="adm-err-text">{rowErr}</div>}
      </div>
    );
  }

  // ==================== Permission Guard ====================

  if (!canRead) {
    return (
      <div className="adm-page">
        <div className="adm-empty-state">
          <AiIcon name="lock" size={22} />
          <div>当前管理员角色无权查看 AI 模型配置（缺少 config:read 权限）。</div>
        </div>
      </div>
    );
  }

  // ==================== Header & Summary Calculations ====================

  const emptyModelsHeaderText = scenes.some(
    (s) => s.effectiveModel?.source === 'legacy_config'
  )
    ? '模型列表为空 · 沿用旧全局配置'
    : scenes.length > 0 && scenes.every((s) => s.effectiveModel?.source === 'local_rules')
      ? '模型列表为空 · 当前使用本地规则'
      : '模型列表为空 · 请添加模型';

  const headerStatusTone =
    models.length === 0
      ? 'is-warn'
      : defaultModel
        ? defaultModel.enabled
          ? 'is-ok'
          : 'is-warn'
        : enabledModels.length > 0
          ? 'is-ok'
          : 'is-warn';

  const headerStatusText =
    models.length === 0
      ? emptyModelsHeaderText
      : defaultModel
        ? `已配置 ${models.length} 个模型 · 默认：${defaultModel.name}${
            defaultModel.enabled ? '' : '（已停用）'
          }`
        : `已配置 ${models.length} 个模型（${enabledModels.length} 个已启用）· 未指定默认模型`;

  const defaultModelDisplayName = defaultModel
    ? `${defaultModel.name}${defaultModel.enabled ? '' : ' · 已停用'}`
    : '未设置默认模型';

  // Section 3 collapsed summary
  const dailyCostDisplay = getEffectiveGlobalValue('ai.daily_cost_cny_global') ?? 500;
  const circuitFailDisplay = getEffectiveGlobalValue('ai.circuit.failure_threshold') ?? 10;
  const circuitOpenDisplay = getEffectiveGlobalValue('ai.circuit.open_sec') ?? 120;
  const fallbackVal = String(getEffectiveGlobalValue('ai.fallback_behavior') ?? 'local_engine');
  const fallbackShort = FALLBACK_STRATEGY_META[fallbackVal]?.shortLabel || fallbackVal;
  const fallbackItem = itemByKey.get('ai.fallback_behavior');

  const globalSummaryText = `日预算 ¥${dailyCostDisplay} · 熔断 ${circuitFailDisplay} 次 / ${circuitOpenDisplay}s · 失败${fallbackShort}`;

  // Active preset inside modal
  const activeModalPreset =
    PROVIDER_PRESETS.find((p) => p.id === modelForm.presetId) ??
    PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];

  const modalOverridesCount = [
    modelForm.temperatureText.trim(),
    modelForm.maxTokensText.trim(),
    modelForm.timeoutMsText.trim(),
    modelForm.note.trim()
  ].filter(Boolean).length;

  const modalApiKeyPlaceholder = !canPublishSecret
    ? '需超管权限修改密钥（config:publish_secret）'
    : isModalCrossOrigin
      ? '已跨源切换地址，请重新粘贴新服务商 API Key'
      : modelForm.editingModel?.hasApiKey && !modelForm.clearApiKey
        ? `已保存（${modelForm.editingModel.apiKeyMasked || '****'}），留空保持不变`
        : '粘贴 API Key（如 sk-...）';

  const isModalUnchangedSaved = Boolean(
    modelForm.editingModel &&
      normalizeBaseUrl(modelForm.baseUrl) === normalizeBaseUrl(modelForm.editingModel.baseUrl) &&
      modelForm.modelId.trim() === modelForm.editingModel.modelId.trim() &&
      modelForm.isLocal === modelForm.editingModel.isLocal &&
      !modelForm.apiKey.trim() &&
      !modelForm.clearApiKey
  );

  return (
    <div className="adm-page adm-ai-page-console">
      {/* ==================== Top Clean Header ==================== */}
      <div className="adm-page-head">
        <div className="adm-ai-head-left">
          <div className="adm-ai-title-row">
            <h1 className="adm-page-title">AI 模型与服务场景</h1>
            {!loading && !loadError && (
              <span className={`adm-ai-status-pill ${headerStatusTone}`}>
                <span
                  className={`adm-dot ${headerStatusTone === 'is-ok' ? 'is-ok' : 'is-warn'}`}
                />
                <span className="adm-ai-status-text">{headerStatusText}</span>
              </span>
            )}
          </div>
        </div>

        <div className="adm-page-actions">
          {canPublish && (
            <button
              type="button"
              className="adm-btn adm-btn-sm adm-btn-emerald"
              disabled={loading}
              onClick={() => openCreateModelModal('deepseek')}
            >
              <AiIcon name="plus" size={13} />
              <span>新增模型</span>
            </button>
          )}
          {canViewCost && (
            <button
              type="button"
              className="adm-btn adm-btn-sm"
              onClick={() => onNavigate('cost')}
            >
              <AiIcon name="ledger" size={13} />
              <span>成本账本</span>
            </button>
          )}
          <button
            type="button"
            className="adm-btn adm-btn-sm adm-btn-ghost"
            onClick={() => onNavigate('config')}
          >
            <span>前往全量配置中心</span>
            <AiIcon name="chevronRight" size={12} />
          </button>
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            disabled={loading || applyingGlobal}
            onClick={handleRefreshClick}
          >
            <AiIcon name="refresh" size={13} className={loading ? 'adm-spin' : undefined} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* Conditional Active Draft Notice (only affects Section 3 global policy quick-apply) */}
      {!loading && activeDraft && (
        <div className="adm-ai-draft-notice" role="status">
          <div className="adm-ai-draft-notice-text">
            <AiIcon name="alert" size={15} />
            <span>
              配置中心存在未发布草稿（<span className="adm-mono">#{activeDraft.id.slice(0, 8)}</span>
              ，共 {serverDraftKeys.length} 项变更），底部全局策略保存已暂停；上方服务场景与可用模型管理不受影响。
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {savedAiDraftKeys.length > 0 && canEditDraft && (
              <button
                type="button"
                className="adm-btn adm-btn-xs adm-btn-ghost"
                disabled={!canRevertAiDraft || revertingDraft || applyingGlobal}
                title={
                  !isOwnDraft
                    ? '他人草稿不可直接撤回，请前往配置中心由创建者或超管处理'
                    : undefined
                }
                onClick={() => void handleRevertAiDraft()}
              >
                <AiIcon name="undo" size={12} />
                <span>
                  {revertingDraft ? '撤回中...' : `撤回 AI 草稿项 (${savedAiDraftKeys.length})`}
                </span>
              </button>
            )}
            <button
              type="button"
              className="adm-btn adm-btn-xs"
              onClick={() => onNavigate('config')}
            >
              <span>去配置中心处理</span>
              <AiIcon name="chevronRight" size={12} />
            </button>
          </div>
        </div>
      )}

      {/* ==================== Loading / Error ==================== */}
      {loading ? (
        <div className="adm-loading-state">
          <div className="adm-spinner" />
          <div>正在加载 AI 模型与服务场景...</div>
        </div>
      ) : loadError ? (
        <div className="adm-empty-state" role="alert">
          <AiIcon name="alert" size={22} />
          <div style={{ fontWeight: 650, color: '#0F172A' }}>配置加载失败</div>
          <div className="adm-hint">{loadError}</div>
          <button type="button" className="adm-btn adm-btn-sm" onClick={() => void loadAll()}>
            <AiIcon name="refresh" size={13} />
            <span>重试</span>
          </button>
        </div>
      ) : (
        <>
          {/* ==================== Block 1: AI 服务场景列表 ==================== */}
          <section className="adm-card adm-scene-section" aria-label="AI 服务场景列表">
            <div className="adm-card-head">
              <div>
                <h2 className="adm-card-title">
                  <AiIcon name="route" size={15} />
                  <span>AI 服务场景列表</span>
                </h2>
                <div className="adm-card-sub" style={{ marginTop: 2 }}>
                  按业务能力灵活指定主模型与备选降级模型，下拉选择后即刻热生效
                </div>
              </div>
              <div className="adm-ai-section-head-meta">
                <span className="adm-badge is-slate adm-num">{scenes.length} 个服务场景</span>
                {!canPublish && (
                  <span className="adm-badge is-slate">只读预览（缺少 config:publish）</span>
                )}
              </div>
            </div>

            <div className="adm-card-body">
              <div className="adm-scene-grid">
                {scenes.map((scene) => {
                  const fallbackMeta = SCENE_FALLBACK_META[scene.sceneKey];
                  const displayName = scene.name || fallbackMeta?.name || scene.sceneKey;
                  const displayDesc = scene.description || fallbackMeta?.description || '';
                  const eff = scene.effectiveModel;
                  const effMeta =
                    EFFECTIVE_SOURCE_META[eff?.source] ?? EFFECTIVE_SOURCE_META.local_rules;
                  const isUnconfigured = eff?.source === 'unconfigured';
                  const isSaving = Boolean(savingSceneMap[scene.sceneKey]);
                  const isParamsOpen = Boolean(openSceneParams[scene.sceneKey]);
                  const isParamsDirty = dirtySceneParamKeys.has(scene.sceneKey);
                  const paramDraft = sceneParamDrafts[scene.sceneKey] ?? {
                    temperatureText:
                      scene.temperature === null || scene.temperature === undefined
                        ? ''
                        : String(scene.temperature),
                    maxTokensText:
                      scene.maxTokens === null || scene.maxTokens === undefined
                        ? ''
                        : String(scene.maxTokens)
                  };
                  const hasCustomParams =
                    scene.temperature !== null || scene.maxTokens !== null;

                  // Primary select value
                  const primarySelectValue =
                    scene.mode === 'local_rules'
                      ? '__local_rules__'
                      : scene.mode === 'model' && scene.primaryModelId
                        ? `model:${scene.primaryModelId}`
                        : '__default__';

                  const primaryInEnabled =
                    scene.mode === 'model' && scene.primaryModelId
                      ? enabledModels.some((m) => m.id === scene.primaryModelId)
                      : true;
                  const missingPrimaryModel =
                    scene.mode === 'model' && scene.primaryModelId && !primaryInEnabled
                      ? modelById.get(scene.primaryModelId)
                      : null;

                  // Exclude primary model ID from fallback dropdown
                  const excludePrimaryId =
                    scene.mode === 'model'
                      ? scene.primaryModelId
                      : defaultModel
                        ? defaultModel.id
                        : null;
                  const fallbackCandidates = enabledModels.filter(
                    (m) => m.id !== excludePrimaryId
                  );
                  const fallbackInCandidates =
                    !scene.fallbackModelId ||
                    fallbackCandidates.some((m) => m.id === scene.fallbackModelId);
                  const missingFallbackModel =
                    scene.fallbackModelId && !fallbackInCandidates
                      ? modelById.get(scene.fallbackModelId)
                      : null;

                  return (
                    <article
                      key={scene.sceneKey}
                      className={`adm-scene-card${isSaving ? ' is-saving' : ''}`}
                    >
                      <div className="adm-scene-card-head">
                        <div className="adm-scene-info">
                          <div className="adm-scene-title-row">
                            <h3 className="adm-scene-title">{displayName}</h3>
                            <span className="adm-source-tag adm-mono">{scene.sceneKey}</span>
                          </div>
                          <p className="adm-scene-desc">{displayDesc}</p>
                        </div>

                        <div className="adm-scene-head-right">
                          {isSaving ? (
                            <span className="adm-badge is-emerald">
                              <AiIcon name="refresh" size={11} className="adm-spin" />
                              <span>保存中</span>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className={`adm-btn adm-btn-xs ${
                                isParamsOpen || hasCustomParams || isParamsDirty
                                  ? ''
                                  : 'adm-btn-ghost'
                              }`}
                              aria-expanded={isParamsOpen}
                              onClick={() => toggleSceneParams(scene)}
                            >
                              <AiIcon name="sliders" size={11} />
                              <span>
                                参数
                                {isParamsDirty
                                  ? ' · 未保存'
                                  : hasCustomParams
                                    ? ` (${[
                                        scene.temperature !== null ? `T=${scene.temperature}` : '',
                                        scene.maxTokens !== null ? `${scene.maxTokens}` : ''
                                      ]
                                        .filter(Boolean)
                                        .join(' / ')})`
                                    : ''}
                              </span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Effective Model Status Pill */}
                      <div
                        className={`adm-scene-effective${isUnconfigured ? ' is-unconfigured' : ''}`}
                      >
                        <span className="adm-scene-eff-label">当前生效</span>
                        <span className={`adm-badge ${effMeta.badgeClass}`}>{effMeta.label}</span>
                        {isUnconfigured ? (
                          <span className="adm-scene-eff-warn">
                            当前无可用模型，请启用模型或重新关联
                          </span>
                        ) : (
                          <>
                            <span className="adm-scene-eff-name">{eff?.name || '本地规则'}</span>
                            {eff?.modelId && eff.source !== 'local_rules' && (
                              <span className="adm-scene-eff-model adm-mono">{eff.modelId}</span>
                            )}
                            {eff && !eff.enabled && eff.source !== 'local_rules' && (
                              <span className="adm-badge is-amber">模型已停用</span>
                            )}
                          </>
                        )}
                      </div>

                      {/* Primary + Fallback Controls */}
                      <div className="adm-scene-controls">
                        <div className="adm-field">
                          <label
                            className="adm-label"
                            htmlFor={`adm-scene-primary-${scene.sceneKey}`}
                          >
                            <span>主用模型</span>
                          </label>
                          <select
                            id={`adm-scene-primary-${scene.sceneKey}`}
                            className="adm-select adm-scene-select"
                            disabled={!canPublish || isSaving}
                            value={primarySelectValue}
                            onChange={(e) => handleScenePrimarySelect(scene, e.target.value)}
                          >
                            <option value="__default__">
                              跟随默认模型（当前：{defaultModelDisplayName}）
                            </option>
                            <option value="__local_rules__">
                              仅使用本地确定性规则（不调用大模型）
                            </option>
                            {!primaryInEnabled && scene.primaryModelId && (
                              <option value={`model:${scene.primaryModelId}`}>
                                {missingPrimaryModel
                                  ? `${missingPrimaryModel.name} · ${missingPrimaryModel.modelId}（已停用）`
                                  : `未找到模型 (${scene.primaryModelId})`}
                              </option>
                            )}
                            {enabledModels.length > 0 && (
                              <optgroup label="已启用的可用模型">
                                {enabledModels.map((m) => (
                                  <option key={m.id} value={`model:${m.id}`}>
                                    {m.name} · {m.modelId} ({getProviderLabel(m.provider)})
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>

                          {enabledModels.length === 0 && (
                            <div className="adm-scene-empty-hint">
                              <span>
                                {models.length === 0
                                  ? '尚未配置可用模型，'
                                  : '当前暂无已启用的模型，可在下方开启或'}
                              </span>
                              {canPublish ? (
                                <button
                                  type="button"
                                  className="adm-link"
                                  onClick={() => openCreateModelModal('deepseek')}
                                >
                                  去添加一个模型
                                </button>
                              ) : (
                                <span>请联系管理员配置</span>
                              )}
                            </div>
                          )}
                        </div>

                        {scene.mode !== 'local_rules' && (
                          <div className="adm-field">
                            <label
                              className="adm-label"
                              htmlFor={`adm-scene-fallback-${scene.sceneKey}`}
                            >
                              <span>备选降级模型</span>
                              <span className="adm-hint">主模型异常时自动切换</span>
                            </label>
                            <select
                              id={`adm-scene-fallback-${scene.sceneKey}`}
                              className="adm-select adm-scene-select"
                              disabled={!canPublish || isSaving}
                              value={scene.fallbackModelId ?? ''}
                              onChange={(e) => handleSceneFallbackSelect(scene, e.target.value)}
                            >
                              <option value="">无（直接走全局降级策略）</option>
                              {!fallbackInCandidates && scene.fallbackModelId && (
                                <option value={scene.fallbackModelId}>
                                  {missingFallbackModel
                                    ? `${missingFallbackModel.name} · ${missingFallbackModel.modelId}（已停用）`
                                    : `已失效备选 (${scene.fallbackModelId})`}
                                </option>
                              )}
                              {fallbackCandidates.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.name} · {m.modelId} ({getProviderLabel(m.provider)})
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>

                      {/* Collapsible Scene-level Param Overrides */}
                      {isParamsOpen && (
                        <div className="adm-scene-params">
                          <div className="adm-scene-params-grid">
                            <div className="adm-field">
                              <label
                                className="adm-label"
                                htmlFor={`adm-scene-temp-${scene.sceneKey}`}
                              >
                                <span>温度（Temperature）</span>
                              </label>
                              <input
                                id={`adm-scene-temp-${scene.sceneKey}`}
                                type="number"
                                className="adm-input adm-mono"
                                min={0}
                                max={2}
                                step={0.05}
                                disabled={!canPublish || isSaving}
                                placeholder="留空继承默认"
                                value={paramDraft.temperatureText}
                                onChange={(e) =>
                                  updateSceneParamDraft(scene, { temperatureText: e.target.value })
                                }
                              />
                            </div>
                            <div className="adm-field">
                              <label
                                className="adm-label"
                                htmlFor={`adm-scene-maxtok-${scene.sceneKey}`}
                              >
                                <span>输出上限（Max Tokens）</span>
                              </label>
                              <input
                                id={`adm-scene-maxtok-${scene.sceneKey}`}
                                type="number"
                                className="adm-input adm-mono"
                                min={128}
                                max={16384}
                                step={1}
                                disabled={!canPublish || isSaving}
                                placeholder="留空继承默认"
                                value={paramDraft.maxTokensText}
                                onChange={(e) =>
                                  updateSceneParamDraft(scene, { maxTokensText: e.target.value })
                                }
                              />
                            </div>
                          </div>

                          {sceneParamErrors[scene.sceneKey] && (
                            <div className="adm-err-text">{sceneParamErrors[scene.sceneKey]}</div>
                          )}

                          <div className="adm-scene-params-foot">
                            <span className="adm-hint">留空则继承关联模型或全局默认参数</span>
                            <div className="adm-scene-params-actions">
                              {(paramDraft.temperatureText.trim() !== '' ||
                                paramDraft.maxTokensText.trim() !== '' ||
                                hasCustomParams) &&
                                canPublish && (
                                  <button
                                    type="button"
                                    className="adm-btn adm-btn-xs adm-btn-ghost"
                                    disabled={isSaving}
                                    onClick={() => handleClearSceneParams(scene)}
                                  >
                                    恢复继承
                                  </button>
                                )}
                              {canPublish && (
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-xs adm-btn-emerald"
                                  disabled={isSaving}
                                  onClick={() => handleSaveSceneParams(scene)}
                                >
                                  <AiIcon name="check" size={11} />
                                  <span>{isSaving ? '保存中...' : '保存参数'}</span>
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            </div>
          </section>

          {/* ==================== Block 2: 可用模型列表 ==================== */}
          <section className="adm-card" aria-label="可用模型列表">
            <div className="adm-card-head">
              <div>
                <h2 className="adm-card-title">
                  <AiIcon name="cpu" size={15} />
                  <span>可用模型列表</span>
                </h2>
                <div className="adm-card-sub" style={{ marginTop: 2 }}>
                  集中管理不同服务商的独立模型配置、密钥凭证与连通状态
                </div>
              </div>
              <div className="adm-ai-section-head-meta">
                <span className="adm-badge is-slate adm-num">
                  已启用 {enabledModels.length} / 共 {models.length} 个
                </span>
                {canPublish && (
                  <button
                    type="button"
                    className="adm-btn adm-btn-xs adm-btn-emerald"
                    onClick={() => openCreateModelModal('deepseek')}
                  >
                    <AiIcon name="plus" size={12} />
                    <span>新增模型</span>
                  </button>
                )}
              </div>
            </div>

            <div className="adm-card-body">
              {models.length === 0 ? (
                <div className="adm-model-empty">
                  <div className="adm-model-empty-icon">
                    <AiIcon name="sparkles" size={20} />
                  </div>
                  <h3 className="adm-model-empty-title">还没有配置可用模型</h3>
                  <p className="adm-model-empty-sub">
                    点选任意服务商快速预填接入参数，可同时配置多个模型并在上方按场景分配
                  </p>
                  <div className="adm-model-quick-presets">
                    {PROVIDER_PRESETS.map((preset) => {
                      const blockedLocal = preset.isLocal && !canPublishSecret;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          className="adm-preset-card"
                          disabled={!canPublish || blockedLocal}
                          title={
                            blockedLocal
                              ? '新建本地免密推理节点需要超级管理员权限（config:publish_secret）'
                              : undefined
                          }
                          onClick={() => openCreateModelModal(preset.id)}
                        >
                          <span className="adm-preset-name">{preset.label}</span>
                          <span className="adm-preset-sub">
                            {blockedLocal ? '需超管权限' : preset.subtitle}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="adm-model-list">
                  {models.map((model) => {
                    const busyType = busyModelMap[model.id];
                    const isBusy = Boolean(busyType);
                    const isTestingRow = busyType === 'test';
                    const rowTestRes = rowTestResults[model.id];
                    const boundScenes = model.boundScenes || [];
                    const overrideTags = [
                      model.temperature !== null && model.temperature !== undefined
                        ? `T=${model.temperature}`
                        : '',
                      model.maxTokens !== null && model.maxTokens !== undefined
                        ? `Max ${model.maxTokens}`
                        : '',
                      model.timeoutMs !== null && model.timeoutMs !== undefined
                        ? `${Math.round(model.timeoutMs / 1000)}s`
                        : ''
                    ].filter(Boolean);

                    return (
                      <article
                        key={model.id}
                        className={`adm-model-card${model.isDefault ? ' is-default' : ''}${
                          !model.enabled ? ' is-disabled' : ''
                        }`}
                      >
                        <div className="adm-model-card-top">
                          <div className="adm-model-main">
                            {/* Name + Badges */}
                            <div className="adm-model-title-row">
                              <span className="adm-model-name">{model.name}</span>
                              {model.isDefault && (
                                <span className="adm-badge is-emerald">默认</span>
                              )}
                              <span className="adm-badge is-slate">
                                {getProviderLabel(model.provider)}
                              </span>
                              {model.isLocal && (
                                <span className="adm-badge is-indigo">本地免密</span>
                              )}
                              {!model.enabled && (
                                <span className="adm-badge is-amber">已停用</span>
                              )}
                            </div>

                            {/* Model ID & Base URL */}
                            <div className="adm-model-endpoint">
                              <span className="adm-model-id-tag adm-mono">{model.modelId}</span>
                              <span className="adm-model-url adm-mono">{model.baseUrl}</span>
                            </div>

                            {/* Credential + Connectivity + Bound Scenes */}
                            <div className="adm-model-meta-row">
                              {/* Credential */}
                              {model.keyDecryptError ? (
                                <span
                                  className="adm-model-meta-pill is-err"
                                  title="已保存的 API Key 无法解密，请编辑模型并重新录入或清除旧密钥"
                                >
                                  <AiIcon name="alert" size={11} />
                                  <span>密钥解密异常</span>
                                </span>
                              ) : model.isLocal ? (
                                <span className="adm-model-meta-pill is-indigo">
                                  <AiIcon name="cpu" size={11} />
                                  <span>本地免密推理</span>
                                </span>
                              ) : model.hasApiKey ? (
                                <span className="adm-model-meta-pill is-ok">
                                  <AiIcon name="key" size={11} />
                                  <span className="adm-mono">{model.apiKeyMasked || '****'}</span>
                                </span>
                              ) : (
                                <span className="adm-model-meta-pill is-warn">
                                  <AiIcon name="alert" size={11} />
                                  <span>未配置密钥</span>
                                </span>
                              )}

                              {/* Connectivity */}
                              {isTestingRow ? (
                                <span className="adm-model-meta-pill">
                                  <AiIcon name="refresh" size={11} className="adm-spin" />
                                  <span>测试连通中...</span>
                                </span>
                              ) : model.lastTestStatus === 'ok' ? (
                                <span
                                  className="adm-model-meta-pill is-ok"
                                  title={
                                    model.lastTestAt
                                      ? `上次测试时间：${formatTestTime(model.lastTestAt)}`
                                      : undefined
                                  }
                                >
                                  <span className="adm-dot is-ok" />
                                  <span className="adm-num">
                                    正常 · {model.lastTestLatencyMs ?? 0}ms
                                  </span>
                                </span>
                              ) : model.lastTestStatus === 'error' ? (
                                <span
                                  className="adm-model-meta-pill is-err"
                                  title={model.lastTestError || '最近一次连通测试失败'}
                                >
                                  <span className="adm-dot is-error" />
                                  <span>
                                    失败
                                    {model.lastTestError
                                      ? ` · ${truncateText(model.lastTestError, 36)}`
                                      : ''}
                                  </span>
                                </span>
                              ) : (
                                <span className="adm-model-meta-pill is-muted">未测试</span>
                              )}

                              {/* Optional parameter overrides */}
                              {overrideTags.length > 0 && (
                                <span className="adm-model-meta-pill adm-mono">
                                  {overrideTags.join(' · ')}
                                </span>
                              )}

                              {/* Bound scenes */}
                              {boundScenes.length > 0 ? (
                                <div className="adm-scene-tags">
                                  {boundScenes.map((sk) => (
                                    <span key={sk} className="adm-scene-tag">
                                      {getSceneShortName(sk)}
                                    </span>
                                  ))}
                                </div>
                              ) : model.isDefault && anySceneFollowsDefault ? (
                                <span className="adm-scene-tag is-default-hint">
                                  默认兜底生效中
                                </span>
                              ) : (
                                <span className="adm-hint">未绑定场景</span>
                              )}
                            </div>

                            {model.note && <div className="adm-model-note">{model.note}</div>}
                          </div>

                          {/* Right Controls: Switch + Actions */}
                          <div className="adm-model-right">
                            <div className="adm-model-switch-wrap">
                              <button
                                type="button"
                                role="switch"
                                aria-checked={model.enabled}
                                aria-label={`切换 ${model.name} 启用状态`}
                                className={`adm-switch${model.enabled ? ' is-on' : ''}`}
                                disabled={!canPublish || isBusy}
                                onClick={() => handleClickModelToggle(model)}
                              >
                                <span />
                              </button>
                              <span
                                className={`adm-model-switch-label${
                                  model.enabled ? ' is-on' : ''
                                }`}
                              >
                                {model.enabled ? '已启用' : '已停用'}
                              </span>
                            </div>

                            <div className="adm-model-actions">
                              <button
                                type="button"
                                className="adm-btn adm-btn-xs"
                                disabled={isBusy || !canEditDraft}
                                title={
                                  !canEditDraft
                                    ? '发起连通性测试需要 config:edit_draft 权限'
                                    : undefined
                                }
                                onClick={() => void handleTestRowModel(model)}
                              >
                                <AiIcon
                                  name="plug"
                                  size={12}
                                  className={isTestingRow ? 'adm-spin' : undefined}
                                />
                                <span>{isTestingRow ? '测试中' : '测试'}</span>
                              </button>

                              {!model.isDefault && model.enabled && canPublish && (
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-xs"
                                  disabled={isBusy}
                                  onClick={() => void handleSetDefaultModel(model)}
                                >
                                  <AiIcon name="star" size={12} />
                                  <span>设为默认</span>
                                </button>
                              )}

                              {canPublish && (
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-xs"
                                  disabled={isBusy}
                                  onClick={() => openEditModelModal(model)}
                                >
                                  <AiIcon name="edit" size={12} />
                                  <span>编辑</span>
                                </button>
                              )}

                              {canDeleteModel(model) && (
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-xs adm-btn-danger"
                                  disabled={isBusy}
                                  onClick={() => handleOpenDeleteModal(model)}
                                >
                                  <AiIcon name="trash" size={12} />
                                  <span>删除</span>
                                </button>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Inline Test Result Strip for this model row */}
                        {rowTestRes && (
                          <div
                            className={`adm-ai-test-result ${rowTestRes.ok ? 'is-ok' : 'is-err'}`}
                            role="status"
                          >
                            <div className="adm-ai-test-meta-bar">
                              <div className="adm-ai-test-meta">
                                <span
                                  className={`adm-badge ${
                                    rowTestRes.ok ? 'is-emerald' : 'is-red'
                                  }`}
                                >
                                  {rowTestRes.ok ? '连通正常' : '连通失败'}
                                </span>
                                <span className="adm-badge is-slate adm-mono">
                                  {rowTestRes.latencyMs} ms
                                </span>
                                {rowTestRes.model && (
                                  <span className="adm-source-tag adm-mono adm-ai-test-model">
                                    {rowTestRes.model}
                                  </span>
                                )}
                                {!rowTestRes.ok && rowTestRes.status > 0 && (
                                  <span className="adm-badge is-red adm-mono">
                                    HTTP {rowTestRes.status}
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                className="adm-icon-btn"
                                aria-label="收起测试结果"
                                onClick={() =>
                                  setRowTestResults((prev) => {
                                    const next = { ...prev };
                                    delete next[model.id];
                                    return next;
                                  })
                                }
                              >
                                <AiIcon name="close" size={13} />
                              </button>
                            </div>
                            {rowTestRes.preview && (
                              <div className="adm-ai-test-preview">{rowTestRes.preview}</div>
                            )}
                            {rowTestRes.error && (
                              <div className="adm-err-text">{rowTestRes.error}</div>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* ==================== Block 3 (Collapsed by Default): 全局预算、熔断与兜底规则参数 ==================== */}
          <section
            className={`adm-accordion${globalPolicyOpen ? ' is-open' : ''}`}
            aria-label="全局预算、熔断与兜底规则参数"
          >
            <button
              type="button"
              className="adm-accordion-head"
              aria-expanded={globalPolicyOpen}
              onClick={() => setGlobalPolicyOpen((prev) => !prev)}
            >
              <div className="adm-accordion-head-main">
                <span className="adm-accordion-icon">
                  <AiIcon name="shield" size={15} />
                </span>
                <div className="adm-accordion-titles">
                  <div className="adm-accordion-title-row">
                    <span className="adm-accordion-title">全局预算、熔断与兜底规则参数</span>
                    {currentVersion > 0 && (
                      <span className="adm-badge is-slate adm-mono" style={{ height: 18, fontSize: 10 }}>
                        v{currentVersion}
                      </span>
                    )}
                    {pendingChangeCount > 0 && (
                      <span className="adm-badge is-emerald" style={{ height: 18, fontSize: 10 }}>
                        {pendingChangeCount} 项待保存
                      </span>
                    )}
                  </div>
                  <span className="adm-accordion-summary">{globalSummaryText}</span>
                </div>
              </div>
              <span className="adm-accordion-chevron">
                <AiIcon name="chevronDown" size={16} />
              </span>
            </button>

            {globalPolicyOpen && (
              <div className="adm-accordion-body">
                {/* Sub 1: Token Quotas & Global Cost Caps */}
                <div className="adm-ai-sub-section">
                  <div className="adm-ai-sub-title">各套餐每日 Token 额度与全站预算封顶</div>
                  <div className="adm-ai-quota-grid">
                    {QUOTA_TOKEN_KEYS.map((key) => renderGlobalField(key))}
                  </div>
                  <div className="adm-ai-param-grid">
                    {BUDGET_COST_KEYS.map((key) => renderGlobalField(key))}
                  </div>
                </div>

                {/* Sub 2: Circuit Breaker & Fallback Behavior */}
                <div className="adm-ai-sub-section">
                  <div className="adm-ai-sub-title">熔断保护与失败降级策略</div>
                  <div className="adm-ai-param-grid">
                    {CIRCUIT_KEYS.map((key) => renderGlobalField(key))}
                  </div>

                  {fallbackItem && (
                    <div style={{ marginTop: 4 }}>
                      <div className="adm-ai-sub-title" style={{ marginBottom: 8 }}>
                        <span>全局失败降级策略</span>
                        {pendingKeySet.has('ai.fallback_behavior') && (
                          <span className="adm-badge is-emerald" style={{ height: 18, fontSize: 10 }}>
                            已修改
                          </span>
                        )}
                      </div>
                      <div className="adm-ai-fallback-options">
                        {(fallbackItem.options || ['local_engine', 'error', 'best_effort']).map(
                          (opt) => {
                            const meta = FALLBACK_STRATEGY_META[opt] || {
                              label: opt,
                              shortLabel: opt,
                              description: ''
                            };
                            const isSelected = fallbackVal === opt;
                            return (
                              <button
                                key={opt}
                                type="button"
                                disabled={!canPublish || isSafetyLocked(fallbackItem) || applyingGlobal}
                                className={`adm-ai-fallback-card${isSelected ? ' is-active' : ''}`}
                                onClick={() => updateGlobalValue(fallbackItem, opt)}
                              >
                                <div className="adm-ai-fallback-name">
                                  <span>{meta.label}</span>
                                  {isSelected && <AiIcon name="check" size={14} />}
                                </div>
                                <div className="adm-ai-fallback-desc">{meta.description}</div>
                              </button>
                            );
                          }
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Sub 3: Global Default Generation & Context Params */}
                <div className="adm-ai-sub-section">
                  <div className="adm-ai-sub-title">全局默认生成参数与上下文窗口</div>
                  <div className="adm-ai-param-grid">
                    {GLOBAL_GEN_KEYS.map((key) => renderGlobalField(key))}
                  </div>
                </div>

                {/* Sub 4: Local Deterministic Rules */}
                <div className="adm-ai-sub-section">
                  <div className="adm-ai-sub-title">本地确定性规则兜底参数</div>
                  <div className="adm-ai-param-grid">
                    {LOCAL_RULE_KEYS.map((key) => renderGlobalField(key))}
                  </div>
                </div>

                {/* Sub 5: Privacy Safety Floor & Usage Logs */}
                <div className="adm-ai-sub-section">
                  <div className="adm-ai-sub-title">隐私安全底线与用量日志</div>
                  {renderGlobalField('ai.log_prompt_enabled')}
                  <div className="adm-ai-param-grid">
                    {PRIVACY_LOG_KEYS.map((key) => renderGlobalField(key))}
                  </div>
                </div>

                {/* Global Policy Action Footer */}
                <div className="adm-ai-hero-actions" style={{ marginTop: 18 }}>
                  <span className="adm-hint">
                    {hasActiveDraft
                      ? '存在未发布配置草稿，请先前往配置中心处理或撤回 AI 草稿项'
                      : '全局参数通过快速生效通道直接热发布，模型或场景单独设置将优先生效'}
                  </span>
                  <div className="adm-ai-hero-actions-right">
                    {pendingChangeCount > 0 && (
                      <button
                        type="button"
                        className="adm-btn adm-btn-sm adm-btn-ghost"
                        disabled={applyingGlobal}
                        onClick={handleDiscardGlobalEdits}
                      >
                        放弃修改
                      </button>
                    )}
                    <button
                      type="button"
                      className="adm-btn adm-btn-sm adm-btn-emerald"
                      disabled={
                        !canPublish ||
                        applyingGlobal ||
                        hasActiveDraft ||
                        pendingChangeCount === 0 ||
                        globalValidationErrorCount > 0
                      }
                      onClick={() => void handleQuickApplyGlobal()}
                    >
                      <AiIcon name="check" size={13} />
                      <span>
                        {applyingGlobal
                          ? '保存中...'
                          : pendingChangeCount > 0
                            ? `保存全局策略 (${pendingChangeCount})`
                            : '保存全局策略'}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* Floating Quick-Save Bar (only visible when Section 3 has unsaved edits) */}
          {pendingChangeCount > 0 && (
            <div className="adm-quick-bar" role="region" aria-label="全局策略保存栏">
              <div className="adm-quick-bar-info">
                <span className={`adm-dot ${hasActiveDraft ? 'is-warn' : 'is-ok'}`} />
                <span>
                  全局策略有 <strong>{pendingChangeCount}</strong> 项修改未保存
                </span>
                {hasActiveDraft && (
                  <span className="adm-badge is-amber">存在未发布配置草稿，已暂停保存</span>
                )}
                {globalValidationErrorCount > 0 && (
                  <span className="adm-badge is-red">校验未通过 {globalValidationErrorCount}</span>
                )}
              </div>

              <div className="adm-quick-bar-actions">
                <button
                  type="button"
                  className="adm-btn adm-btn-sm adm-btn-ghost"
                  disabled={applyingGlobal}
                  onClick={handleDiscardGlobalEdits}
                >
                  放弃
                </button>
                <button
                  type="button"
                  className="adm-btn adm-btn-sm adm-btn-emerald"
                  disabled={
                    !canPublish ||
                    applyingGlobal ||
                    hasActiveDraft ||
                    globalValidationErrorCount > 0
                  }
                  onClick={() => void handleQuickApplyGlobal()}
                >
                  <AiIcon name="check" size={13} />
                  <span>
                    {applyingGlobal ? '保存中...' : `保存并生效 (${pendingChangeCount})`}
                  </span>
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* ==================== Modal: 新增 / 编辑模型 ==================== */}
      {modelForm.open && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-model-modal-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeModelModal();
          }}
        >
          <form
            className="adm-modal is-lg adm-model-modal"
            onMouseDown={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSaveModelModal(e)}
          >
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <h3 id="adm-model-modal-title" className="adm-modal-title">
                  {modelForm.editingModel ? '编辑可用模型' : '新增可用模型'}
                </h3>
                {modelForm.editingModel && (
                  <span className="adm-badge is-slate adm-modal-model-badge">
                    {modelForm.editingModel.name}
                  </span>
                )}
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭弹窗"
                disabled={savingModel}
                onClick={closeModelModal}
              >
                <AiIcon name="close" size={16} />
              </button>
            </div>

            <div className="adm-modal-body">
              {/* Top 7 Provider Preset Capsules */}
              <div className="adm-field">
                <span className="adm-label">快捷服务商预设</span>
                <div className="adm-modal-preset-row" role="radiogroup" aria-label="选择服务商预设">
                  {PROVIDER_PRESETS.map((preset) => {
                    const active = modelForm.presetId === preset.id;
                    const blockedByLocalPerm = !canPublishSecret && preset.isLocal;
                    const blockedBySavedUrlPerm = modalBaseUrlLockedForPerm && !active;
                    const presetDisabled =
                      savingModel || blockedByLocalPerm || blockedBySavedUrlPerm;
                    const presetTitle = blockedByLocalPerm
                      ? '新建或切换本地免密推理节点需要超级管理员权限（config:publish_secret）'
                      : blockedBySavedUrlPerm
                        ? editingModel?.hasApiKey
                          ? '该模型已保存密钥，切换服务商预设需要超级管理员权限（config:publish_secret）'
                          : '修改本地免密推理节点需要超级管理员权限（config:publish_secret）'
                        : undefined;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={presetDisabled}
                        title={presetTitle}
                        className={`adm-ai-preset-pill${active ? ' is-active' : ''}`}
                        onClick={() => handleSelectModalPreset(preset)}
                      >
                        <span>{preset.label}</span>
                      </button>
                    );
                  })}
                </div>
                {modalBaseUrlLockedForPerm && (
                  <div className="adm-modal-perm-hint">
                    <AiIcon name="lock" size={12} />
                    <span>
                      {editingModel?.hasApiKey
                        ? '该模型已保存密钥，切换服务商预设需要超级管理员权限（config:publish_secret）'
                        : '修改本地免密推理节点配置需要超级管理员权限（config:publish_secret）'}
                    </span>
                  </div>
                )}
              </div>

              {/* Name + Model ID */}
              <div className="adm-ai-step3-grid">
                <div className="adm-field">
                  <label className="adm-label" htmlFor="adm-modal-model-name">
                    <span>显示名称</span>
                    <span className="adm-hint">1–80 字，用于场景下拉识别</span>
                  </label>
                  <input
                    id="adm-modal-model-name"
                    type="text"
                    className="adm-input"
                    required
                    maxLength={80}
                    disabled={savingModel}
                    placeholder="例如 DeepSeek V4.1 Flash（主力推荐）"
                    value={modelForm.name}
                    onChange={(e) =>
                      setModelForm((prev) => ({ ...prev, name: e.target.value }))
                    }
                  />
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="adm-modal-model-id">
                    <span>模型 ID</span>
                    <span className="adm-hint">1–128 字，支持点选推荐或自由输入</span>
                  </label>
                  <input
                    id="adm-modal-model-id"
                    type="text"
                    className="adm-input adm-mono"
                    required
                    maxLength={128}
                    disabled={savingModel}
                    placeholder="例如 deepseek-v4.1-flash / qwen-plus"
                    value={modelForm.modelId}
                    onChange={(e) => {
                      invalidateModalTest();
                      setModalSubmitError('');
                      setModelForm((prev) => ({ ...prev, modelId: e.target.value }));
                    }}
                  />
                  {activeModalPreset.recommendedModels.length > 0 && (
                    <div className="adm-model-chips">
                      {activeModalPreset.recommendedModels.map((mid) => (
                        <button
                          key={mid}
                          type="button"
                          disabled={savingModel}
                          className={`adm-model-chip${
                            modelForm.modelId.trim() === mid ? ' is-active' : ''
                          }`}
                          onClick={() => {
                            invalidateModalTest();
                            setModalSubmitError('');
                            setModelForm((prev) => ({ ...prev, modelId: mid }));
                          }}
                        >
                          {mid}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Base URL */}
              <div className="adm-field">
                <label className="adm-label" htmlFor="adm-modal-base-url">
                  <span>接口地址（Base URL）</span>
                  <span className="adm-hint">
                    {modelForm.isLocal
                      ? '兼容 OpenAI 协议，支持 http(s)://，不含 ? / # / 凭据'
                      : '云端模型必须使用 https://，不得包含 ? / # 或凭据'}
                  </span>
                </label>
                <input
                  ref={modalBaseUrlInputRef}
                  id="adm-modal-base-url"
                  type="text"
                  className="adm-input adm-mono"
                  required
                  disabled={savingModel || modalBaseUrlLockedForPerm}
                  placeholder={
                    modelForm.isLocal ? 'http://127.0.0.1:11434/v1' : 'https://api.deepseek.com/v1'
                  }
                  value={modelForm.baseUrl}
                  onChange={(e) => handleModalBaseUrlChange(e.target.value)}
                />
                {modalBaseUrlLockedForPerm && (
                  <div className="adm-modal-perm-hint">
                    <AiIcon name="lock" size={12} />
                    <span>
                      {editingModel?.hasApiKey
                        ? '该模型已保存密钥，修改接口地址（含同源路径变更）需要超级管理员权限（config:publish_secret）'
                        : '修改本地免密推理节点接口地址需要超级管理员权限（config:publish_secret）'}
                    </span>
                  </div>
                )}
              </div>

              {/* Key decrypt error warning */}
              {editingModel?.keyDecryptError && (
                <div
                  className="adm-ai-warn-banner"
                  role="alert"
                  style={{
                    borderColor: 'var(--adm-red-line)',
                    background: 'rgba(254, 242, 242, 0.8)',
                    color: '#991B1B'
                  }}
                >
                  <AiIcon name="alert" size={15} />
                  <span>
                    该模型已保存的 API Key 无法解密，请重新录入有效的明文 API Key 或勾选「清除已保存密钥」后保存。
                  </span>
                </div>
              )}

              {/* Cross-origin security warning */}
              {isModalCrossOrigin && !modelForm.isLocal && (
                <div className="adm-ai-warn-banner" role="alert">
                  <AiIcon name="alert" size={15} />
                  <span>
                    检测到跨源修改接口地址，出于凭证安全保护，后端不会将旧 API Key
                    发送至新域名。请重新填写新服务商的 API Key，或勾选下方「清除已保存密钥」。
                  </span>
                </div>
              )}

              {/* API Key / Saved Credential Status (always visible if editingModel hasApiKey, even in local mode) */}
              {!modelForm.isLocal ? (
                <div className="adm-field">
                  <label className="adm-label" htmlFor="adm-modal-api-key">
                    <span>API Key</span>
                    {editingModel?.hasApiKey &&
                      !isModalCrossOrigin &&
                      !modelForm.clearApiKey && (
                        <span className="adm-badge is-emerald" style={{ height: 18, fontSize: 10 }}>
                          已保存 {editingModel.apiKeyMasked || '****'}
                        </span>
                      )}
                  </label>
                  <div className="adm-input-action-wrap">
                    <input
                      ref={modalApiKeyInputRef}
                      id="adm-modal-api-key"
                      type={modelForm.apiKeyVisible ? 'text' : 'password'}
                      className={`adm-input adm-mono${
                        modelForm.originGuideActive || modalRequiresKeyActionForOrigin
                          ? ' adm-input-highlight'
                          : ''
                      }`}
                      autoComplete="new-password"
                      spellCheck={false}
                      maxLength={512}
                      disabled={!canPublishSecret || savingModel || modelForm.clearApiKey}
                      placeholder={modalApiKeyPlaceholder}
                      value={modelForm.apiKey}
                      onChange={(e) => handleModalApiKeyChange(e.target.value)}
                    />
                    {modelForm.apiKey.length > 0 && canPublishSecret && (
                      <button
                        type="button"
                        className="adm-input-clear-btn"
                        aria-label="清空密钥输入"
                        onClick={() => handleModalApiKeyChange('')}
                      >
                        <AiIcon name="close" size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="adm-input-eye-btn"
                      disabled={!canPublishSecret || modelForm.clearApiKey}
                      aria-label={modelForm.apiKeyVisible ? '隐藏密钥' : '显示密钥'}
                      onClick={() =>
                        setModelForm((prev) => ({
                          ...prev,
                          apiKeyVisible: !prev.apiKeyVisible
                        }))
                      }
                    >
                      <AiIcon name={modelForm.apiKeyVisible ? 'eyeOff' : 'eye'} size={15} />
                    </button>
                  </div>

                  {!canPublishSecret ? (
                    <div className="adm-modal-perm-hint">
                      <AiIcon name="lock" size={12} />
                      <span>编辑或录入 API Key 需要超级管理员权限（config:publish_secret）</span>
                    </div>
                  ) : (
                    <div className="adm-modal-key-foot">
                      <span className="adm-hint">
                        8–512 字符且不含控制字符，密钥仅在服务端加密持久化，绝不在前端明文回显。
                      </span>
                      {editingModel?.hasApiKey && (
                        <label className="adm-checkbox-row">
                          <input
                            type="checkbox"
                            disabled={savingModel || modelForm.apiKey.trim().length > 0}
                            checked={modelForm.clearApiKey}
                            onChange={(e) => {
                              modalKeyVersionRef.current += 1;
                              invalidateModalTest();
                              setModalSubmitError('');
                              setModelForm((prev) => ({
                                ...prev,
                                clearApiKey: e.target.checked,
                                originGuideActive: e.target.checked ? false : prev.originGuideActive
                              }));
                            }}
                          />
                          <span>清除已保存密钥</span>
                        </label>
                      )}
                    </div>
                  )}
                </div>
              ) : editingModel?.hasApiKey ? (
                <div className="adm-field">
                  <div className="adm-label">
                    <span>已存凭证状态（API Key）</span>
                    <span
                      className={`adm-badge ${modelForm.clearApiKey ? 'is-amber' : 'is-emerald'}`}
                      style={{ height: 18, fontSize: 10 }}
                    >
                      {modelForm.clearApiKey
                        ? `保存时将清除 (${editingModel.apiKeyMasked || '****'})`
                        : `已保存 ${editingModel.apiKeyMasked || '****'}`}
                    </span>
                  </div>
                  <div className="adm-modal-saved-cred-box" role="alert">
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 8,
                        fontSize: 12,
                        color: '#92400E',
                        lineHeight: 1.5
                      }}
                    >
                      <AiIcon name="alert" size={15} />
                      <span>
                        该模型原已保存云端 API Key。切换为本地免密模式后不会复用旧密钥，已自动勾选「清除已保存密钥」，保存时将同步移除以防凭证残留。
                      </span>
                    </div>
                    {!canPublishSecret ? (
                      <div className="adm-modal-perm-hint">
                        <AiIcon name="lock" size={12} />
                        <span>清除已保存密钥需要超级管理员权限（config:publish_secret）</span>
                      </div>
                    ) : (
                      <label className="adm-checkbox-row">
                        <input
                          type="checkbox"
                          disabled={savingModel}
                          checked={modelForm.clearApiKey}
                          onChange={(e) => {
                            modalKeyVersionRef.current += 1;
                            invalidateModalTest();
                            setModalSubmitError('');
                            setModelForm((prev) => ({
                              ...prev,
                              clearApiKey: e.target.checked,
                              originGuideActive: false
                            }));
                          }}
                        />
                        <span>清除已保存密钥</span>
                      </label>
                    )}
                  </div>
                </div>
              ) : null}

              {/* Option Toggles Row */}
              <div className="adm-modal-toggles">
                <div className="adm-modal-toggle-item">
                  <div className="adm-modal-toggle-copy">
                    <span className="adm-modal-toggle-label">启用此模型</span>
                    <span className="adm-hint">启用后可在场景下拉中选用</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={modelForm.enabled}
                    aria-label="启用此模型"
                    className={`adm-switch${modelForm.enabled ? ' is-on' : ''}`}
                    disabled={savingModel}
                    onClick={() =>
                      setModelForm((prev) => {
                        const nextEnabled = !prev.enabled;
                        return {
                          ...prev,
                          enabled: nextEnabled,
                          isDefault: nextEnabled ? prev.isDefault : false
                        };
                      })
                    }
                  >
                    <span />
                  </button>
                </div>

                <div className="adm-modal-toggle-item">
                  <div className="adm-modal-toggle-copy">
                    <span className="adm-modal-toggle-label">设为默认兜底模型</span>
                    <span className="adm-hint">未单独指定的场景默认使用</span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={modelForm.isDefault}
                    aria-label="设为默认兜底模型"
                    className={`adm-switch${modelForm.isDefault ? ' is-on' : ''}`}
                    disabled={savingModel}
                    onClick={() =>
                      setModelForm((prev) => {
                        const nextDef = !prev.isDefault;
                        return {
                          ...prev,
                          isDefault: nextDef,
                          enabled: nextDef ? true : prev.enabled
                        };
                      })
                    }
                  >
                    <span />
                  </button>
                </div>

                <div className="adm-modal-toggle-item">
                  <div className="adm-modal-toggle-copy">
                    <span className="adm-modal-toggle-label">本地免密推理节点</span>
                    <span className="adm-hint">
                      {modalLocalLockedForPerm
                        ? '需超管权限（config:publish_secret）'
                        : '适用于 Ollama / vLLM 等内网服务'}
                    </span>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={modelForm.isLocal}
                    aria-label="本地免密推理节点"
                    className={`adm-switch${modelForm.isLocal ? ' is-on' : ''}`}
                    disabled={savingModel || modalLocalLockedForPerm}
                    title={
                      modalLocalLockedForPerm
                        ? '新建或切换本地免密推理节点需要超级管理员权限（config:publish_secret）'
                        : undefined
                    }
                    onClick={() => {
                      if (modalLocalLockedForPerm) return;
                      modalKeyVersionRef.current += 1;
                      invalidateModalTest();
                      setModalSubmitError('');
                      setModelForm((prev) => {
                        const nextLocal = !prev.isLocal;
                        const switchingToLocal = !prev.isLocal && nextLocal;
                        const leavingLocal = prev.isLocal && !nextLocal;
                        return {
                          ...prev,
                          isLocal: nextLocal,
                          apiKey: nextLocal ? '' : prev.apiKey,
                          apiKeyVisible: nextLocal ? false : prev.apiKeyVisible,
                          clearApiKey: switchingToLocal
                            ? Boolean(prev.editingModel?.hasApiKey)
                            : leavingLocal
                              ? false
                              : prev.clearApiKey,
                          originGuideActive: false
                        };
                      });
                    }}
                  >
                    <span />
                  </button>
                </div>
              </div>

              {/* Collapsible Model-Level Parameter Overrides */}
              <div className="adm-modal-overrides">
                <button
                  type="button"
                  className="adm-modal-overrides-head"
                  aria-expanded={modelForm.overridesOpen}
                  onClick={() =>
                    setModelForm((prev) => ({ ...prev, overridesOpen: !prev.overridesOpen }))
                  }
                >
                  <span className="adm-modal-overrides-title">
                    <AiIcon name="sliders" size={13} />
                    <span>模型级参数覆盖（可选）</span>
                    {modalOverridesCount > 0 && (
                      <span className="adm-badge is-emerald" style={{ height: 18, fontSize: 10 }}>
                        已填 {modalOverridesCount} 项
                      </span>
                    )}
                  </span>
                  <span
                    className="adm-accordion-chevron"
                    style={{
                      transform: modelForm.overridesOpen ? 'rotate(180deg)' : undefined
                    }}
                  >
                    <AiIcon name="chevronDown" size={15} />
                  </span>
                </button>

                {modelForm.overridesOpen && (
                  <div className="adm-modal-overrides-body">
                    <div className="adm-ai-quota-grid">
                      <div className="adm-field">
                        <label className="adm-label" htmlFor="adm-modal-temp">
                          <span>Temperature</span>
                        </label>
                        <input
                          id="adm-modal-temp"
                          type="number"
                          className="adm-input adm-mono"
                          min={0}
                          max={2}
                          step={0.05}
                          disabled={savingModel}
                          placeholder="继承全局"
                          value={modelForm.temperatureText}
                          onChange={(e) =>
                            setModelForm((prev) => ({
                              ...prev,
                              temperatureText: e.target.value
                            }))
                          }
                        />
                      </div>

                      <div className="adm-field">
                        <label className="adm-label" htmlFor="adm-modal-max-tokens">
                          <span>Max Tokens</span>
                        </label>
                        <input
                          id="adm-modal-max-tokens"
                          type="number"
                          className="adm-input adm-mono"
                          min={128}
                          max={16384}
                          step={1}
                          disabled={savingModel}
                          placeholder="继承全局（128–16384）"
                          value={modelForm.maxTokensText}
                          onChange={(e) =>
                            setModelForm((prev) => ({
                              ...prev,
                              maxTokensText: e.target.value
                            }))
                          }
                        />
                      </div>

                      <div className="adm-field">
                        <label className="adm-label" htmlFor="adm-modal-timeout">
                          <span>超时（ms）</span>
                        </label>
                        <input
                          id="adm-modal-timeout"
                          type="number"
                          className="adm-input adm-mono"
                          min={3000}
                          max={180000}
                          step={1000}
                          disabled={savingModel}
                          placeholder="继承全局（3000–180000）"
                          value={modelForm.timeoutMsText}
                          onChange={(e) =>
                            setModelForm((prev) => ({
                              ...prev,
                              timeoutMsText: e.target.value
                            }))
                          }
                        />
                      </div>
                    </div>

                    <div className="adm-field">
                      <label className="adm-label" htmlFor="adm-modal-note">
                        <span>备注（Note）</span>
                      </label>
                      <input
                        id="adm-modal-note"
                        type="text"
                        className="adm-input"
                        disabled={savingModel}
                        placeholder="例如：主站高并发专用、低延迟问答通道"
                        value={modelForm.note}
                        onChange={(e) =>
                          setModelForm((prev) => ({ ...prev, note: e.target.value }))
                        }
                      />
                    </div>
                  </div>
                )}
              </div>

              {modalSubmitError && (
                <div className="adm-ai-warn-banner" role="alert" style={{ borderColor: 'var(--adm-red-line)', background: 'rgba(254, 242, 242, 0.8)', color: '#991B1B' }}>
                  <AiIcon name="alert" size={15} />
                  <span>{modalSubmitError}</span>
                </div>
              )}

              {/* Modal Connection Test Result */}
              {modalTestResult && (
                <div
                  className={`adm-ai-test-result ${modalTestResult.ok ? 'is-ok' : 'is-err'}`}
                  role="status"
                >
                  <div className="adm-ai-test-meta">
                    <span
                      className={`adm-badge ${modalTestResult.ok ? 'is-emerald' : 'is-red'}`}
                    >
                      {modalTestResult.ok ? '连通正常' : '连通失败'}
                    </span>
                    <span className="adm-badge is-slate adm-mono">
                      {modalTestResult.latencyMs} ms
                    </span>
                    {modalTestResult.model && (
                      <span className="adm-source-tag adm-mono adm-ai-test-model">
                        {modalTestResult.model}
                      </span>
                    )}
                    {!modalTestResult.ok && modalTestResult.status > 0 && (
                      <span className="adm-badge is-red adm-mono">
                        HTTP {modalTestResult.status}
                      </span>
                    )}
                  </div>
                  {modalTestResult.preview && (
                    <div className="adm-ai-test-preview">{modalTestResult.preview}</div>
                  )}
                  {modalTestResult.error && (
                    <div className="adm-err-text">{modalTestResult.error}</div>
                  )}
                </div>
              )}
            </div>

            <div className="adm-modal-foot adm-model-modal-foot">
              <button
                type="button"
                className="adm-btn"
                disabled={testingModal || savingModel || !canEditDraft}
                title={
                  !canEditDraft
                    ? '发起连通性测试需要 config:edit_draft 权限'
                    : isModalUnchangedSaved
                      ? '直接使用已保存凭证测试该模型'
                      : editingModel && !modelForm.isLocal && !modelForm.apiKey.trim()
                        ? '连接参数已变更，请填写用于测试的 API Key，或先保存模型后再测'
                        : !editingModel && !modelForm.isLocal && !modelForm.apiKey.trim()
                          ? '请先填写用于测试的 API Key'
                          : '使用当前表单中的地址、模型 ID 与密钥发起连通测试'
                }
                onClick={() => void handleTestModalConnection()}
              >
                <AiIcon name="plug" size={14} className={testingModal ? 'adm-spin' : undefined} />
                <span>{testingModal ? '正在测试连通...' : '测试连通'}</span>
              </button>

              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={savingModel}
                  onClick={closeModelModal}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-emerald"
                  disabled={savingModel || !canPublish}
                >
                  <AiIcon name="check" size={14} />
                  <span>{savingModel ? '保存中...' : '保存模型'}</span>
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* ==================== Modal: 删除模型确认（含关联场景强制解除保护） ==================== */}
      {deleteModal && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-delete-model-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !deletingModel) setDeleteModal(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <span className="adm-modal-icon">
                  <AiIcon name="trash" size={15} />
                </span>
                <h3 id="adm-delete-model-title" className="adm-modal-title">
                  {deleteModal.forceRequired ? '模型正被场景引用' : '确认删除模型？'}
                </h3>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭弹窗"
                disabled={deletingModel}
                onClick={() => setDeleteModal(null)}
              >
                <AiIcon name="close" size={16} />
              </button>
            </div>

            <div className="adm-modal-body">
              <div className="adm-modal-confirm-text">
                即将删除模型 <strong className="adm-modal-wrap-text">{deleteModal.model.name}</strong>（
                <span className="adm-mono adm-modal-wrap-text">{deleteModal.model.modelId}</span>
                ），删除后已保存的密钥与连通记录将一并移除且不可恢复。
              </div>

              {deleteModal.forceRequired && (
                <div className="adm-stepup-impact">
                  <strong>以下服务场景当前关联了该模型：</strong>
                  {deleteModal.affectedScenes.length > 0 ? (
                    <ul>
                      {deleteModal.affectedScenes.map((sk) => (
                        <li key={sk}>
                          {getSceneFullName(sk, scenes)}（<span className="adm-mono">{sk}</span>）
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div>当前有服务场景正将该模型设为主模型或备选模型。</div>
                  )}
                  <div style={{ marginTop: 4 }}>
                    确认删除后，受影响场景将自动解除关联并回退至默认模型或全局降级策略。
                  </div>
                </div>
              )}

              {deleteModal.model.isDefault && (
                <div className="adm-ai-warn-banner">
                  <AiIcon name="alert" size={15} />
                  <span>
                    该模型当前为「默认兜底模型」，删除后请及时为其他可用模型设为默认。
                  </span>
                </div>
              )}

              {deleteModal.forceRequired && (
                <label className="adm-checkbox-row">
                  <input
                    type="checkbox"
                    disabled={deletingModel}
                    checked={deleteModal.confirmedForce}
                    onChange={(e) =>
                      setDeleteModal((prev) =>
                        prev ? { ...prev, confirmedForce: e.target.checked } : null
                      )
                    }
                  />
                  <span>我确认解除上述场景关联并永久删除此模型</span>
                </label>
              )}
            </div>

            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={deletingModel}
                onClick={() => setDeleteModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-danger"
                disabled={
                  deletingModel || (deleteModal.forceRequired && !deleteModal.confirmedForce)
                }
                onClick={() => void handleConfirmDeleteModel()}
              >
                <AiIcon name="trash" size={13} />
                <span>
                  {deletingModel
                    ? '删除中...'
                    : deleteModal.forceRequired
                      ? '解除关联并删除'
                      : '确认删除'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Modal: 停用已绑定模型确认（列表开关 & 编辑弹窗共用） ==================== */}
      {disableConfirm && (
        <div
          className="adm-modal-backdrop is-confirm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-disable-model-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setDisableConfirm(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <h3
                  id="adm-disable-model-title"
                  className="adm-modal-title adm-modal-confirm-title"
                >
                  确认停用「
                  <span className="adm-modal-wrap-text">{disableConfirm.model.name}</span>
                  」？
                </h3>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭弹窗"
                onClick={() => setDisableConfirm(null)}
              >
                <AiIcon name="close" size={16} />
              </button>
            </div>

            <div className="adm-modal-body">
              <div className="adm-ai-warn-banner">
                <AiIcon name="alert" size={15} />
                <div>
                  {disableConfirm.model.boundScenes.length > 0 && (
                    <div>
                      该模型正被以下场景使用：
                      <strong>
                        {disableConfirm.model.boundScenes
                          .map((sk) => getSceneFullName(sk, scenes))
                          .join('、')}
                      </strong>
                      。
                    </div>
                  )}
                  {disableConfirm.model.isDefault && (
                    <div>该模型当前是默认兜底模型，停用后跟随默认的场景将触发降级策略。</div>
                  )}
                  <div style={{ marginTop: 4 }}>
                    停用后相关请求将自动尝试备选模型或回退至全局降级策略，确定继续吗？
                  </div>
                </div>
              </div>
            </div>

            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                onClick={() => setDisableConfirm(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-danger"
                onClick={() => {
                  const current = disableConfirm;
                  setDisableConfirm(null);
                  if (current.source === 'edit_modal' && current.pendingUpdate) {
                    void submitEditModelUpdate(current.pendingUpdate);
                  } else {
                    void executeToggleModelEnabled(current.model, false);
                  }
                }}
              >
                {disableConfirm.source === 'edit_modal' ? '确认停用并保存' : '确认停用'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Modal: 未保存全局策略刷新确认 ==================== */}
      {confirmRefreshOpen && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-ai-refresh-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setConfirmRefreshOpen(false);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <h3 id="adm-ai-refresh-title" className="adm-modal-title">
                  确认放弃未保存的全局策略修改？
                </h3>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭弹窗"
                onClick={() => setConfirmRefreshOpen(false)}
              >
                <AiIcon name="close" size={16} />
              </button>
            </div>
            <div className="adm-modal-body">
              <div className="adm-ai-warn-banner">
                <AiIcon name="alert" size={15} />
                <span>
                  底部全局预算与兜底规则有 <strong>{pendingChangeCount}</strong> 项修改尚未保存，刷新将重新拉取线上配置并丢弃这些修改。
                </span>
              </div>
            </div>
            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                onClick={() => setConfirmRefreshOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-danger"
                onClick={() => {
                  setConfirmRefreshOpen(false);
                  void loadAll();
                }}
              >
                放弃修改并刷新
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default AiModelsPage;
