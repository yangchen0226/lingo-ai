import fs from 'fs';
import path from 'path';
import { Client, Pool } from 'pg';
import { EventEmitter } from 'events';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { CONFIG } from './config';
import { createVersionFilesTable, markVersionFilesReady, resetVersionFilesReady } from './storage/cas';

export interface DbSession {
  query<T = Record<string, any>>(sql: string, params?: any[]): Promise<T[]>;
  get<T = Record<string, any>>(sql: string, params?: any[]): Promise<T | null>;
  run(sql: string, params?: any[]): Promise<void>;
}

export interface DbAdapter extends DbSession {
  engine: 'postgres' | 'sqlite';
  transaction<T>(fn: (session: DbSession) => Promise<T>): Promise<T>;
  flush(): void;
  snapshotSqliteFile?(): Promise<Buffer>;
  close(): Promise<void>;
}

const USER_COLUMNS = `
    id VARCHAR(36) PRIMARY KEY,
    phone VARCHAR(24) UNIQUE,
    email VARCHAR(120) UNIQUE,
    password_hash TEXT,
    nickname VARCHAR(64) NOT NULL,
    plan VARCHAR(16) NOT NULL DEFAULT 'free',
    is_verified BOOLEAN NOT NULL DEFAULT TRUE,
    preferred_lang VARCHAR(8) NOT NULL DEFAULT 'zh',
    created_at BIGINT NOT NULL,
    last_login_at BIGINT NOT NULL`;

const NORMALIZE_USER_EMAILS = `UPDATE users SET email = LOWER(TRIM(email))
  WHERE email IS NOT NULL AND email <> LOWER(TRIM(email)) AND NOT EXISTS (
    SELECT 1 FROM users AS other WHERE other.id <> users.id AND LOWER(TRIM(other.email)) = LOWER(TRIM(users.email))
  )`;
const USER_EMAIL_LOWER_CONFLICT = `SELECT 1 FROM users WHERE email IS NOT NULL
  GROUP BY LOWER(email) HAVING COUNT(*) > 1 LIMIT 1`;
const USER_EMAIL_LOWER_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email)) WHERE email IS NOT NULL`;

export function isUserEmailConflict(error: unknown): boolean {
  const conflict = error as { code?: string; constraint?: string; message?: string } | null;
  return (conflict?.code === '23505' && ['users_email_key', 'idx_users_email_lower'].includes(conflict.constraint ?? ''))
    || /UNIQUE constraint failed: (?:users\.email\b|index 'idx_users_email_lower')/.test(conflict?.message ?? '');
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (${USER_COLUMNS})`,
  `CREATE TABLE IF NOT EXISTS sms_codes (
    id VARCHAR(36) PRIMARY KEY,
    phone VARCHAR(24) NOT NULL,
    code_hash VARCHAR(128) NOT NULL,
    ip_address VARCHAR(64),
    expires_at BIGINT NOT NULL,
    used BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sms_phone ON sms_codes(phone, created_at)`,
  `CREATE TABLE IF NOT EXISTS upload_stagings (
    id VARCHAR(36) PRIMARY KEY,
    original_filename VARCHAR(255) NOT NULL,
    storage_dir TEXT NOT NULL,
    entry_file VARCHAR(255) NOT NULL,
    file_count INTEGER NOT NULL,
    size_bytes BIGINT NOT NULL,
    panorama_json TEXT NOT NULL,
    dom_digest_json TEXT NOT NULL,
    claimed_by VARCHAR(36),
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS projects (
    id VARCHAR(36) PRIMARY KEY,
    owner_id VARCHAR(36) NOT NULL,
    slug VARCHAR(64) UNIQUE NOT NULL,
    name VARCHAR(128) NOT NULL,
    current_version INTEGER NOT NULL DEFAULT 1,
    passcode_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    passcode VARCHAR(16) NOT NULL DEFAULT '8821',
    watermark_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    watermark_text VARCHAR(120) NOT NULL DEFAULT 'Lingo AI · Confidential',
    expiry_days INTEGER NOT NULL DEFAULT 7,
    expires_at BIGINT,
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    total_views INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id)`,
  `CREATE TABLE IF NOT EXISTS project_versions (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL,
    version_num INTEGER NOT NULL,
    original_filename VARCHAR(255) NOT NULL,
    storage_dir TEXT NOT NULL,
    entry_file VARCHAR(255) NOT NULL,
    file_count INTEGER NOT NULL,
    size_bytes BIGINT NOT NULL,
    panorama_json TEXT NOT NULL,
    dom_digest_json TEXT NOT NULL,
    changelog TEXT,
    source_channel TEXT DEFAULT 'web',
    parent_version_num INTEGER,
    commit_title TEXT,
    file_manifest_json TEXT,
    diff_json TEXT,
    manifest_sha256 TEXT,
    rollback_target_version INTEGER,
    skipped_json TEXT,
    created_at BIGINT NOT NULL,
    UNIQUE(project_id, version_num)
  )`,
  `CREATE TABLE IF NOT EXISTS review_pins (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL,
    version_num INTEGER NOT NULL,
    pin_index INTEGER NOT NULL,
    page_path VARCHAR(255) NOT NULL,
    x_percent REAL NOT NULL,
    y_percent REAL NOT NULL,
    anchor_selector TEXT,
    anchor_offset_x REAL,
    anchor_offset_y REAL,
    anchor_text VARCHAR(160),
    route_key TEXT,
    author_name VARCHAR(64) NOT NULL,
    content TEXT NOT NULL CHECK(length(content) <= 1000),
    status VARCHAR(16) NOT NULL DEFAULT 'open',
    ai_verdict VARCHAR(16),
    ai_reason_zh TEXT,
    ai_reason_en TEXT,
    ai_prompt_zh TEXT,
    ai_prompt_en TEXT,
    ai_analyzed_at BIGINT,
    owner_seen_at BIGINT,
    created_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_pins_project ON review_pins(project_id)`,
  `CREATE TABLE IF NOT EXISTS prd_documents (
    project_id VARCHAR(36) PRIMARY KEY,
    based_on_version INTEGER NOT NULL,
    title VARCHAR(200) NOT NULL,
    rules_json TEXT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS project_wiki_pages (
    project_id VARCHAR(36) NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    version_num INTEGER NOT NULL, slug VARCHAR(160) NOT NULL, kind VARCHAR(24) NOT NULL,
    title VARCHAR(240) NOT NULL, summary TEXT NOT NULL, content_md TEXT NOT NULL,
    links_json TEXT NOT NULL DEFAULT '[]', source_refs_json TEXT NOT NULL DEFAULT '[]', updated_at BIGINT NOT NULL,
    PRIMARY KEY(project_id,version_num,slug))`,
  `CREATE INDEX IF NOT EXISTS idx_project_wiki_kind ON project_wiki_pages(project_id,version_num,kind)`,
  `CREATE TABLE IF NOT EXISTS visit_logs (
    id VARCHAR(36) PRIMARY KEY,
    project_id VARCHAR(36) NOT NULL,
    version_num INTEGER NOT NULL,
    device_type VARCHAR(16) NOT NULL,
    duration_sec INTEGER NOT NULL DEFAULT 0,
    ip_masked VARCHAR(32),
    visited_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_visits_project ON visit_logs(project_id, visited_at)`,
  `CREATE TABLE IF NOT EXISTS admin_users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, totp_secret_enc TEXT,
    totp_enabled BOOLEAN NOT NULL DEFAULT FALSE, role TEXT NOT NULL, token_version INTEGER NOT NULL DEFAULT 0,
    ip_allowlist TEXT, status TEXT NOT NULL DEFAULT 'active', last_login_at BIGINT, last_totp_step BIGINT, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id TEXT PRIMARY KEY, actor_admin_id TEXT, actor_role TEXT, action TEXT NOT NULL, resource_type TEXT,
    resource_id TEXT, before_json TEXT, after_json TEXT, operation_reason TEXT, ip_masked TEXT, ua_hash TEXT,
    request_id TEXT, stepup_verified BOOLEAN NOT NULL DEFAULT FALSE, result TEXT NOT NULL, prev_hash TEXT,
    entry_hash TEXT NOT NULL UNIQUE, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS system_configs (
    config_key TEXT PRIMARY KEY, value_text TEXT, value_enc TEXT, value_type TEXT NOT NULL,
    is_secret BOOLEAN NOT NULL DEFAULT FALSE, source TEXT NOT NULL DEFAULT 'db', version INTEGER NOT NULL DEFAULT 0,
    pending_apply BOOLEAN NOT NULL DEFAULT FALSE, updated_by TEXT, updated_at BIGINT NOT NULL,
    CHECK ((is_secret AND value_text IS NULL) OR (NOT is_secret AND value_enc IS NULL)))`,
  `CREATE TABLE IF NOT EXISTS system_config_revisions (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('draft','published','superseded')),
    snapshot_json TEXT NOT NULL, diff_json TEXT NOT NULL, actor_admin_id TEXT NOT NULL, reason TEXT NOT NULL,
    approvals_json TEXT, published_by TEXT, created_at BIGINT NOT NULL, published_at BIGINT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_revisions_single ON system_config_revisions(status) WHERE status IN ('draft','published')`,
  `CREATE TABLE IF NOT EXISTS plan_tiers (
    code TEXT PRIMARY KEY, name TEXT NOT NULL, max_projects INTEGER NOT NULL, max_upload_mb INTEGER NOT NULL,
    max_storage_bytes BIGINT NOT NULL, max_versions_per_project INTEGER NOT NULL, version_retention_days INTEGER NOT NULL,
    pins_per_version INTEGER NOT NULL, ai_tokens_per_day BIGINT NOT NULL, custom_slug_allowed BOOLEAN NOT NULL,
    custom_domain_allowed BOOLEAN NOT NULL, brand_badge_forced BOOLEAN NOT NULL, hide_badge_allowed BOOLEAN NOT NULL,
    price_cny_month REAL NOT NULL, price_cny_year REAL NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE, sort_order INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS content_reports (
    id TEXT PRIMARY KEY, target_type TEXT NOT NULL, target_id TEXT NOT NULL, project_id TEXT, reporter_user_id TEXT,
    reporter_ip_masked TEXT, reason_code TEXT NOT NULL, detail TEXT, risk_score INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', assignee_admin_id TEXT, resolution TEXT, resolved_at BIGINT, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS risk_blacklists (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, value TEXT NOT NULL, scope TEXT, severity TEXT, note TEXT,
    created_by TEXT, expires_at BIGINT, created_at BIGINT NOT NULL, UNIQUE(kind,value))`,
  `CREATE TABLE IF NOT EXISTS ai_usage_logs (
    id TEXT PRIMARY KEY, user_id TEXT, project_id TEXT, task_type TEXT NOT NULL, provider TEXT, model TEXT,
    prompt_tokens INTEGER DEFAULT 0, completion_tokens INTEGER DEFAULT 0, cost_micro_cny BIGINT DEFAULT 0,
    latency_ms INTEGER, status TEXT NOT NULL, error_code TEXT, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ai_models (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, base_url TEXT NOT NULL, model_id TEXT NOT NULL,
    api_key_enc TEXT, is_local BOOLEAN NOT NULL DEFAULT FALSE, is_default BOOLEAN NOT NULL DEFAULT FALSE, enabled BOOLEAN NOT NULL DEFAULT TRUE,
    temperature REAL, max_tokens INTEGER, timeout_ms INTEGER, note TEXT, last_test_status TEXT, last_test_latency_ms INTEGER,
    last_test_error TEXT, last_test_at BIGINT, created_by TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ai_models_one_default ON ai_models(is_default) WHERE is_default=TRUE`,
  `CREATE TABLE IF NOT EXISTS ai_scene_bindings (
    scene_key TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','model','local_rules')), primary_model_id TEXT, fallback_model_id TEXT,
    temperature REAL, max_tokens INTEGER, updated_by TEXT, updated_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS system_notices (
    id TEXT PRIMARY KEY, level TEXT, title TEXT NOT NULL, body TEXT NOT NULL, audience TEXT NOT NULL,
    target_user_id TEXT, starts_at BIGINT, ends_at BIGINT, published_by TEXT, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_stepup_tokens (
    id TEXT PRIMARY KEY, admin_id TEXT NOT NULL, action TEXT NOT NULL, resource_id TEXT, expires_at BIGINT NOT NULL, used_at BIGINT)`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, key_hash TEXT NOT NULL, ip_masked TEXT, success BOOLEAN NOT NULL, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS admin_approval_requests (
    id TEXT PRIMARY KEY, action TEXT NOT NULL, resource_type TEXT, resource_id TEXT, payload_json TEXT, reason TEXT,
    requester_admin_id TEXT NOT NULL, approver_admin_id TEXT, status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','approved','rejected','expired','executed')), expires_at BIGINT NOT NULL, decided_at BIGINT, created_at BIGINT NOT NULL,
    CHECK(approver_admin_id IS NULL OR approver_admin_id <> requester_admin_id))`,
  `CREATE TABLE IF NOT EXISTS content_appeals (
    id TEXT PRIMARY KEY, report_id TEXT, project_id TEXT NOT NULL, appellant_user_id TEXT, appellant_contact TEXT,
    reason TEXT NOT NULL, evidence_json TEXT, status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','approved','rejected')),
    decided_by TEXT, decision_note TEXT, decided_at BIGINT, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ops_jobs (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', payload_json TEXT, result_json TEXT,
    error_message TEXT, created_by TEXT, started_at BIGINT, finished_at BIGINT, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ops_backups (
    id TEXT PRIMARY KEY, job_id TEXT, status TEXT NOT NULL DEFAULT 'pending', target TEXT, file_path TEXT,
    size_bytes BIGINT, sha256 TEXT, created_by TEXT, created_at BIGINT NOT NULL, finished_at BIGINT)`,
  `CREATE TABLE IF NOT EXISTS mcp_upload_tickets (
    id VARCHAR(36) PRIMARY KEY, token_hash VARCHAR(64) UNIQUE NOT NULL, owner_id VARCHAR(36) NOT NULL,
    pat_id VARCHAR(36), user_token_version INTEGER NOT NULL DEFAULT 0, target_project_id VARCHAR(36),
    meta_json TEXT NOT NULL, original_filename VARCHAR(255) NOT NULL, expected_bytes BIGINT, max_bytes BIGINT NOT NULL,
    ip_masked TEXT, status VARCHAR(16) NOT NULL DEFAULT 'pending', bytes_received BIGINT NOT NULL DEFAULT 0,
    error_code VARCHAR(64), result_json TEXT, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, consumed_at BIGINT)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_upload_owner ON mcp_upload_tickets(owner_id,created_at)`,
  `CREATE TABLE IF NOT EXISTS user_api_tokens (
    id VARCHAR(36) PRIMARY KEY, user_id VARCHAR(36) NOT NULL, name VARCHAR(64) NOT NULL,
    token_prefix VARCHAR(16) NOT NULL, token_hash VARCHAR(64) NOT NULL UNIQUE,
    scopes TEXT NOT NULL DEFAULT 'mcp:read,mcp:write', last_used_at BIGINT, expires_at BIGINT,
    revoked_at BIGINT, created_at BIGINT NOT NULL)`
];

const INDEXES = [
  ['admin_audit_logs','created_at'], ['admin_audit_logs','actor_admin_id,created_at'], ['admin_audit_logs','resource_type,resource_id'],
  ['system_config_revisions','status'], ['plan_tiers','is_active,sort_order'], ['content_reports','status,created_at'],
  ['content_reports','target_type,target_id'], ['content_reports','project_id'], ['risk_blacklists','expires_at'],
  ['ai_usage_logs','created_at'], ['ai_usage_logs','user_id,created_at'], ['ai_usage_logs','task_type,created_at'],
  ['system_notices','audience,starts_at'], ['admin_stepup_tokens','admin_id,expires_at'], ['login_attempts','key_hash,created_at'],
  ['admin_approval_requests','status,expires_at'], ['admin_approval_requests','requester_admin_id,created_at'],
  ['content_appeals','status,created_at'], ['content_appeals','project_id'], ['ops_jobs','status,created_at'], ['ops_backups','created_at'],
  ['sms_codes','created_at'], ['upload_stagings','expires_at'], ['visit_logs','visited_at'], ['user_api_tokens','user_id,revoked_at'],
].map(([table, columns]) => `CREATE INDEX IF NOT EXISTS idx_${table}_${columns.replace(/,/g, '_')} ON ${table}(${columns})`);
const shareKeyIndex = 'idx_projects_source_pull_key_hash';
INDEXES.push(`CREATE UNIQUE INDEX IF NOT EXISTS ${shareKeyIndex} ON projects(source_pull_key_hash) WHERE source_pull_key_hash IS NOT NULL`);
INDEXES.push('CREATE INDEX IF NOT EXISTS idx_project_versions_purged ON project_versions(project_id,is_purged)',
  'CREATE INDEX IF NOT EXISTS idx_projects_owner_status ON projects(owner_id,status,updated_at)');

const gib = 1024 ** 3;
export const AI_SCENE_KEYS = ['pin_analyze','prd_generate','qa','owner_review'] as const;
const SCENE_SEED_SQL = `INSERT INTO ai_scene_bindings(scene_key,updated_at) VALUES(?,?) ON CONFLICT(scene_key) DO NOTHING`;
const PLAN_SEEDS = [
  ['free','Free',5,50,2*gib,5,7,50,20000,false,false,true,false,0,0,true,0],
  ['pro','Pro',200,200,50*gib,50,90,1000,300000,true,false,true,true,49,588,true,1],
  ['team','Team',500,500,500*gib,200,365,5000,500000,true,true,false,true,199,2388,true,2],
  ['enterprise','Enterprise',9999,2000,5000*gib,9999,3650,99999,2000000,true,true,false,true,0,0,true,3]
];
const SEED_SQL = `INSERT INTO plan_tiers(code,name,max_projects,max_upload_mb,max_storage_bytes,max_versions_per_project,
  version_retention_days,pins_per_version,ai_tokens_per_day,custom_slug_allowed,custom_domain_allowed,brand_badge_forced,
  hide_badge_allowed,price_cny_month,price_cny_year,is_active,sort_order) VALUES (${PLAN_SEEDS[0].map(() => '?').join(',')}) ON CONFLICT(code) DO NOTHING`;

/**
 * Columns added after the first production schema.
 * PostgreSQL uses `ADD COLUMN IF NOT EXISTS`; SQLite inspects `PRAGMA table_info`
 * first so unexpected permission or schema errors fail loudly instead of being swallowed.
 */
const COLUMN_MIGRATIONS: Array<{ table: string; column: string; sqlType: string }> = [
  { table:'project_versions', column:'skipped_json', sqlType:'TEXT' },
  { table: 'review_pins', column: 'ai_verdict', sqlType: 'VARCHAR(16)' },
  { table: 'review_pins', column: 'ai_reason_zh', sqlType: 'TEXT' },
  { table: 'review_pins', column: 'ai_reason_en', sqlType: 'TEXT' },
  { table: 'review_pins', column: 'ai_prompt_zh', sqlType: 'TEXT' },
  { table: 'review_pins', column: 'ai_prompt_en', sqlType: 'TEXT' },
  { table: 'review_pins', column: 'ai_analyzed_at', sqlType: 'BIGINT' },
  { table: 'review_pins', column: 'owner_seen_at', sqlType: 'BIGINT' },
  { table: 'review_pins', column: 'anchor_selector', sqlType: 'TEXT' },
  { table: 'review_pins', column: 'anchor_offset_x', sqlType: 'REAL' },
  { table: 'review_pins', column: 'anchor_offset_y', sqlType: 'REAL' },
  { table: 'review_pins', column: 'anchor_text', sqlType: 'VARCHAR(160)' },
  { table: 'review_pins', column: 'route_key', sqlType: 'TEXT' },
  ...Object.entries({
    admin_users: ['recovery_codes_json TEXT','last_login_ip TEXT','last_totp_step BIGINT'],
    system_notices: ['target_plan TEXT'],
    users: ["role TEXT DEFAULT 'user'", "status TEXT DEFAULT 'active'", 'ban_reason TEXT', 'banned_until BIGINT', 'token_version INTEGER DEFAULT 0',
      "plan_code TEXT DEFAULT 'free'", 'plan_expires_at BIGINT', 'quota_overrides_json TEXT', "kyc_status TEXT DEFAULT 'none'", 'admin_note TEXT', 'last_login_ip_masked TEXT', 'deleted_at BIGINT'],
    sms_codes: ['provider TEXT','delivery_status TEXT','purpose TEXT','provider_msg_id TEXT','cost_micro_cny BIGINT','consumed_at BIGINT'],
    upload_stagings: ['uploader_ip_masked TEXT','expires_at BIGINT','bytes_received BIGINT','scan_status TEXT','content_sha256 TEXT'],
    projects: ['suspend_reason TEXT','risk_level INTEGER DEFAULT 0','hide_brand_badge BOOLEAN NOT NULL DEFAULT FALSE','custom_domain TEXT','total_storage_bytes BIGINT DEFAULT 0','last_visit_at BIGINT','deleted_at BIGINT',
      'share_toolbar_enabled BOOLEAN NOT NULL DEFAULT TRUE','share_ai_chat_enabled BOOLEAN NOT NULL DEFAULT TRUE',
      'source_pull_enabled BOOLEAN NOT NULL DEFAULT TRUE','source_pull_key_hash VARCHAR(64)','source_pull_key_prefix VARCHAR(16)',
      'source_pull_key_created_at BIGINT','source_pull_key_last_used_at BIGINT'],
    project_versions: ['page_count INTEGER','requirement_count INTEGER','requirements_brief_json TEXT','diff_summary_json TEXT',
      'archive_sha256 TEXT','is_purged BOOLEAN NOT NULL DEFAULT FALSE','scan_status TEXT','scan_detail TEXT','size_bytes BIGINT',
      "source_channel TEXT DEFAULT 'web'",'parent_version_num INTEGER','commit_title TEXT','file_manifest_json TEXT','diff_json TEXT','manifest_sha256 TEXT','rollback_target_version INTEGER'],
    review_pins: ['author_ip_masked TEXT',"moderation_status TEXT DEFAULT 'visible'",'is_hidden BOOLEAN NOT NULL DEFAULT FALSE','deleted_at BIGINT','risk_score INTEGER DEFAULT 0','author_user_id TEXT'],
    visit_logs: ['visited_at BIGINT','referer_domain TEXT','is_bot BOOLEAN NOT NULL DEFAULT FALSE','ip_masked TEXT'],
    prd_documents: ['prompt_version TEXT','token_cost BIGINT','generated_by TEXT','markdown_zh TEXT','markdown_en TEXT','skill_name TEXT','skill_version TEXT']
  }).flatMap(([table, fields]) => fields.map(field => {
    const [column, ...type] = field.split(' ');
    return { table, column, sqlType: type.join(' ') };
  }))
];

const BOOL_COLS = new Set(['is_verified', 'used', 'passcode_enabled', 'watermark_enabled', 'totp_enabled', 'is_secret',
  'share_toolbar_enabled','share_ai_chat_enabled',
  'custom_slug_allowed','custom_domain_allowed','brand_badge_forced','hide_badge_allowed','is_active','hide_brand_badge',
  'is_purged','is_hidden','is_bot','stepup_verified','success','pending_apply','is_local','is_default','enabled','source_pull_enabled']);
const NUM_COLS = new Set([
  'bytes','page_count','requirement_count','expected_bytes','max_bytes','user_token_version',
  'last_used_at','revoked_at','source_pull_key_created_at','source_pull_key_last_used_at','owner_banned_until','owner_deleted_at',
  'temperature','max_tokens','timeout_ms','last_test_latency_ms','last_test_at',
  'created_at', 'last_login_at', 'last_totp_step', 'expires_at', 'updated_at', 'visited_at',
  'file_count', 'size_bytes', 'current_version', 'expiry_days', 'total_views',
  'version_num', 'parent_version_num', 'rollback_target_version', 'pin_index', 'x_percent', 'y_percent', 'anchor_offset_x', 'anchor_offset_y',
  'based_on_version', 'duration_sec', 'ai_analyzed_at', 'owner_seen_at','token_version','banned_until','plan_expires_at','deleted_at',
  'cost_micro_cny','consumed_at','bytes_received','risk_level','total_storage_bytes','last_visit_at','risk_score','prompt_tokens',
  'completion_tokens','latency_ms','token_cost','starts_at','ends_at','published_at','resolved_at','decided_at','used_at','max_projects',
  'max_upload_mb','max_storage_bytes','max_versions_per_project','version_retention_days','pins_per_version','ai_tokens_per_day',
  'price_cny_month','price_cny_year','sort_order','version','started_at','finished_at','token_count'
]);

function normalizeRow<T>(row: Record<string, any>): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) {
      out[k] = null;
    } else if (BOOL_COLS.has(k)) {
      out[k] = v === true || v === 1 || v === '1' || v === 't';
    } else if (NUM_COLS.has(k)) {
      out[k] = Number(v);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

function toPgSql(sql: string): string {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

function mutatesProject(sql: string): boolean {
  if (/^\s*(SELECT|PRAGMA|EXPLAIN|CREATE|ALTER)\b/i.test(sql)) return false;
  return /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:[\w"`]+\.)?["`\[]?(?:projects|project_versions)\b/i.test(sql)
    && !/^\s*UPDATE\s+projects\s+SET\s+(?:total_views|source_pull_key_last_used_at)\s*=\s*[^,;]+?(?:\s+WHERE\s+[^;]+)?;?\s*$/i.test(sql);
}

class PostgresAdapter implements DbAdapter {
  engine: 'postgres' = 'postgres';
  private pool: Pool;
  private listener?: Client;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: CONFIG.PG_POOL_MAX, idleTimeoutMillis: CONFIG.PG_POOL_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: CONFIG.PG_POOL_CONNECT_TIMEOUT_MS });
  }

  async init() {
    await this.transaction(async session => {
      await session.run('SELECT pg_advisory_xact_lock(60311491)');
      for (const stmt of SCHEMA_STATEMENTS) await session.run(stmt);
      await createVersionFilesTable(session);
      await session.run('UPDATE ai_models SET is_local=COALESCE(is_local,FALSE),is_default=COALESCE(is_default,FALSE),enabled=COALESCE(enabled,FALSE) WHERE is_local IS NULL OR is_default IS NULL OR enabled IS NULL');
      await session.run('ALTER TABLE ai_models ALTER COLUMN is_local SET NOT NULL, ALTER COLUMN is_default SET NOT NULL, ALTER COLUMN enabled SET NOT NULL');
      await session.run(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='ai_scene_bindings'::regclass AND conname='ai_scene_bindings_mode_check') THEN
        ALTER TABLE ai_scene_bindings ADD CONSTRAINT ai_scene_bindings_mode_check CHECK(mode IN ('default','model','local_rules')); END IF; END $$`);
      const hadPlanCode = await session.get(`SELECT 1 FROM pg_attribute WHERE attrelid='users'::regclass
        AND attname='plan_code' AND NOT attisdropped`);
      for (const migration of COLUMN_MIGRATIONS) await session.run(
        `ALTER TABLE ${migration.table} ADD COLUMN IF NOT EXISTS ${migration.column} ${migration.sqlType}`);
      if (await session.get(`SELECT 1 FROM pg_attribute WHERE attrelid = 'users'::regclass
        AND attname = 'phone' AND attnotnull AND NOT attisdropped`)) {
        await session.run('ALTER TABLE users ALTER COLUMN phone DROP NOT NULL');
      }
      await session.run(NORMALIZE_USER_EMAILS);
      if (await session.get(USER_EMAIL_LOWER_CONFLICT)) throw new Error('Resolve case-insensitive user email duplicates before creating idx_users_email_lower');
      await session.run(USER_EMAIL_LOWER_INDEX);
      if (!hadPlanCode) await session.run('UPDATE users SET plan_code=plan WHERE plan IS NOT NULL');
      await session.run(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'review_pins'::regclass
        AND conname = 'review_pins_content_check') THEN ALTER TABLE review_pins ADD CONSTRAINT review_pins_content_check
        CHECK(length(content) <= 1000) NOT VALID; END IF; END $$`);
      if (await session.get('SELECT 1 FROM pg_index WHERE indexrelid=to_regclass(?) AND NOT indisunique',[shareKeyIndex])) {
        await session.run(`DROP INDEX ${shareKeyIndex}`);
      }
      for (const stmt of INDEXES) await session.run(stmt);
      await session.run(`CREATE OR REPLACE FUNCTION lingo_clear_diff_summary() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.diff_summary_json := NULL; RETURN NEW; END; $$`);
      await session.run('DROP TRIGGER IF EXISTS lingo_clear_diff_summary ON project_versions');
      await session.run(`CREATE TRIGGER lingo_clear_diff_summary BEFORE UPDATE OF diff_json ON project_versions
        FOR EACH ROW WHEN (OLD.diff_json IS NOT NULL AND NEW.diff_json IS NULL AND NEW.version_num > 1) EXECUTE FUNCTION lingo_clear_diff_summary()`);
      if (!await session.get("SELECT 1 FROM pg_trigger WHERE tgrelid='admin_audit_logs'::regclass AND tgname='lingo_audit_append_only'")) {
        await session.run(`CREATE OR REPLACE FUNCTION lingo_reject_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'admin audit logs are append only'; END; $$`);
        await session.run(`CREATE TRIGGER lingo_audit_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON admin_audit_logs
          FOR EACH STATEMENT EXECUTE FUNCTION lingo_reject_audit_mutation()`);
      }
      for (const seed of PLAN_SEEDS) await session.run(SEED_SQL, seed);
      for (const key of AI_SCENE_KEYS) await session.run(SCENE_SEED_SQL,[key,Date.now()]);
    });
    markVersionFilesReady();
    this.listener = new Client({ connectionString: CONFIG.DATABASE_URL, connectionTimeoutMillis: CONFIG.PG_POOL_CONNECT_TIMEOUT_MS });
    this.listener.on('notification', message => {
      if (message.channel === 'lingo_projects') dbEvents.emit('project_mutated', message.payload || undefined);
      if (message.channel === 'lingo_configs') dbEvents.emit('config', Number(message.payload));
    });
    this.listener.on('error', () => console.warn('配置通知连接中断，缓存使用 5 秒 TTL'));
    await this.listener.connect();
    await this.listener.query('LISTEN lingo_configs');
    await this.listener.query('LISTEN lingo_projects');
  }

  flush() {}

  async transaction<T>(fn: (session: DbSession) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let mutated = false;
    const execute = async (sql: string, params?: any[]) => {
      const result = await client.query(toPgSql(sql), params);
      mutated ||= mutatesProject(sql);
      return result;
    };
    const query = async <Row>(sql: string, params?: any[]) => (await execute(sql, params)).rows.map(row => normalizeRow<Row>(row));
    let result: T;
    try {
      await client.query('BEGIN');
      result = await fn({query, get: async <Row>(sql: string, params?: any[]) => (await query<Row>(sql, params))[0] ?? null,
        run: async (sql, params) => { await execute(sql, params); }});
      if (mutated) await client.query("SELECT pg_notify('lingo_projects', '')");
      await client.query('COMMIT');
    } catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; }
    finally { client.release(); }
    if (mutated) dbEvents.emit('project_mutated');
    return result;
  }

  async query<T = Record<string, any>>(sql: string, params: any[] = []): Promise<T[]> {
    if (mutatesProject(sql)) return this.transaction(session => session.query<T>(sql, params));
    const res = await this.pool.query(toPgSql(sql), params);
    return res.rows.map(r => normalizeRow<T>(r));
  }

  async get<T = Record<string, any>>(sql: string, params: any[] = []): Promise<T | null> {
    const rows = await this.query<T>(sql, params);
    return rows[0] || null;
  }

  async run(sql: string, params: any[] = []): Promise<void> {
    if (mutatesProject(sql)) return this.transaction(session => session.run(sql, params));
    await this.pool.query(toPgSql(sql), params);
  }

  async close(): Promise<void> {
    await this.listener?.end();
    await this.pool.end();
    resetInstance(this);
  }
}

abstract class SqliteBase implements DbAdapter {
  engine: 'sqlite' = 'sqlite';
  protected abstract db: { run(sql: string, params?: any[]): unknown; close(): unknown };
  protected abstract open(): Promise<void>;
  protected abstract read<T>(sql: string, params?: any[]): T[];
  abstract flush(): void;
  protected scheduleFlush() {}
  protected async drainWrites() {}
  protected transactionOpen = false;
  private queue = Promise.resolve();

  private exclusive<T>(work: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  constructor(protected dbFile: string) {}

  snapshotSqliteFile(): Promise<Buffer> {
    return this.exclusive(() => {
      this.flush();
      return fs.readFileSync(this.dbFile);
    });
  }

  async init() {
    fs.mkdirSync(path.dirname(this.dbFile), { recursive: true });
    await this.open();
    for (const stmt of SCHEMA_STATEMENTS) {
      this.db.run(stmt.replace(/\bBOOLEAN\b/g, 'INTEGER'));
    }
    const existingColsByTable = new Map<string, Set<string>>();
    await createVersionFilesTable(this);
    markVersionFilesReady();
    for (const m of COLUMN_MIGRATIONS) {
      let existingCols = existingColsByTable.get(m.table);
      if (!existingCols) {
        existingCols = new Set(this.read<{name:string}>(`PRAGMA table_info(${m.table})`).map(row => row.name.toLowerCase()));
        existingColsByTable.set(m.table, existingCols);
      }
      if (!existingCols.has(m.column.toLowerCase())) {
        this.db.run(`ALTER TABLE ${m.table} ADD COLUMN ${m.column} ${m.sqlType.replace('BOOLEAN','INTEGER')}`);
        if (m.table === 'users' && m.column === 'plan_code') this.db.run('UPDATE users SET plan_code=plan WHERE plan IS NOT NULL');
        existingCols.add(m.column.toLowerCase());
      }
    }
    this.migrateNullableUserPhone();
    this.db.run(NORMALIZE_USER_EMAILS);
    if (this.read(USER_EMAIL_LOWER_CONFLICT).length) {
      console.warn('Resolve case-insensitive user email duplicates to enable idx_users_email_lower');
    } else {
      this.db.run(USER_EMAIL_LOWER_INDEX);
    }
    if (this.read<Record<string,any>>("PRAGMA index_list('projects')").some(index => index.name === shareKeyIndex && !index.unique)) {
      this.db.run(`DROP INDEX ${shareKeyIndex}`);
    }
    for (const stmt of INDEXES) this.db.run(stmt);
    this.db.run('DROP TRIGGER IF EXISTS lingo_clear_diff_summary');
    this.db.run(`CREATE TRIGGER lingo_clear_diff_summary AFTER UPDATE OF diff_json ON project_versions
      WHEN OLD.diff_json IS NOT NULL AND NEW.diff_json IS NULL AND NEW.version_num > 1 AND NEW.diff_summary_json IS NOT NULL BEGIN
      UPDATE project_versions SET diff_summary_json=NULL WHERE id=NEW.id; END`);
    this.db.run('UPDATE ai_models SET is_local=COALESCE(is_local,FALSE),is_default=COALESCE(is_default,FALSE),enabled=COALESCE(enabled,FALSE) WHERE is_local IS NULL OR is_default IS NULL OR enabled IS NULL');
    for (const operation of ['INSERT','UPDATE']) {
      this.db.run(`CREATE TRIGGER IF NOT EXISTS ai_model_flags_${operation} BEFORE ${operation} ON ai_models
        WHEN NEW.is_local IS NULL OR NEW.is_default IS NULL OR NEW.enabled IS NULL BEGIN SELECT RAISE(ABORT,'invalid model flags'); END`);
      this.db.run(`CREATE TRIGGER IF NOT EXISTS ai_scene_mode_${operation} BEFORE ${operation} ON ai_scene_bindings
        WHEN NEW.mode NOT IN ('default','model','local_rules') BEGIN SELECT RAISE(ABORT,'invalid scene mode'); END`);
    }
    for (const operation of ['UPDATE', 'DELETE']) this.db.run(`CREATE TRIGGER IF NOT EXISTS lingo_audit_no_${operation}
      BEFORE ${operation} ON admin_audit_logs BEGIN SELECT RAISE(ABORT, 'admin audit logs are append only'); END`);
    for (const operation of ['INSERT', 'UPDATE OF content']) this.db.run(`CREATE TRIGGER IF NOT EXISTS
      review_pins_length_${operation.split(' ')[0]} BEFORE ${operation} ON review_pins WHEN length(NEW.content) > 1000
      BEGIN SELECT RAISE(ABORT,'review pin content exceeds 1000 characters'); END`);
    for (const seed of PLAN_SEEDS) this.db.run(SEED_SQL, this.sanitizeParams(seed));
    for (const key of AI_SCENE_KEYS) this.db.run(SCENE_SEED_SQL,[key,Date.now()]);
    this.scheduleFlush();
    this.flush();
    process.on('exit', this.onExit);
    process.once('SIGINT', this.onSignal);
    process.once('SIGTERM', this.onSignal);
  }

  private migrateNullableUserPhone() {
    const columns = this.read<{name:string; notnull:number}>('PRAGMA table_info(users)');
    if (!columns.some(column => column.name === 'phone' && column.notnull === 1)) return;

    const userColumns = columns.map(column => `"${column.name.replace(/"/g, '""')}"`).join(', ');
    const extraColumns = COLUMN_MIGRATIONS.filter(migration => migration.table === 'users')
      .map(migration => `${migration.column} ${migration.sqlType}`).join(', ');
    const foreignKeys = this.read<{ foreign_keys: number }>('PRAGMA foreign_keys')[0].foreign_keys === 1;
    this.db.run('PRAGMA foreign_keys = OFF');
    try {
      this.db.run('BEGIN');
      try {
        this.db.run(`CREATE TABLE users_new (${USER_COLUMNS}, ${extraColumns})`.replace(/\bBOOLEAN\b/g, 'INTEGER'));
        this.db.run(`INSERT INTO users_new (${userColumns}) SELECT ${userColumns} FROM users`);
        this.db.run('DROP TABLE users');
        this.db.run('ALTER TABLE users_new RENAME TO users');
        this.db.run('COMMIT');
      } catch (error) {
        try { this.db.run('ROLLBACK'); } catch (rollbackError) { console.error('SQLite users migration rollback failed', rollbackError); }
        throw error;
      }
    } finally {
      this.db.run(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
    }
  }

  private onSignal = (signal: NodeJS.Signals) => {
    this.onExit();
    if (!process.listenerCount(signal)) process.kill(process.pid, signal);
  };

  private onExit = () => {
    try {
      if (this.transactionOpen) { this.db.run('ROLLBACK'); this.transactionOpen = false; }
      this.flush();
    } catch (error) { console.warn('SQLite exit flush skipped:', String(error)); }
  };

  protected sanitizeParams(params: any[]): any[] {
    return params.map(value => typeof value === 'boolean' ? Number(value) : value ?? null);
  }

  query<T = Record<string, any>>(sql: string, params?: any[]) {
    return this.exclusive(() => {
      const rows = this.read<T>(sql, params);
      if (mutatesProject(sql)) dbEvents.emit('project_mutated');
      return rows;
    });
  }

  transaction<T>(fn: (session: DbSession) => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      this.db.run('BEGIN IMMEDIATE');
      this.transactionOpen = true;
      let mutated = false;
      const query = async <Row>(sql: string, params?: any[]) => {
        const rows = this.read<Row>(sql, params);
        mutated ||= mutatesProject(sql);
        return rows;
      };
      let result: T;
      try {
        result = await fn({query, get: async <Row>(sql:string, params?:any[]) => (await query<Row>(sql,params))[0] ?? null,
          run: async (sql, params = []) => { this.db.run(sql, this.sanitizeParams(params)); mutated ||= mutatesProject(sql); }});
        this.db.run('COMMIT');
      } catch (error) { try { this.db.run('ROLLBACK'); } catch {} throw error; }
      finally { this.transactionOpen = false; }
      this.scheduleFlush();
      if (mutated) dbEvents.emit('project_mutated');
      return result;
    });
  }

  async get<T = Record<string, any>>(sql: string, params?: any[]): Promise<T | null> {
    return (await this.query<T>(sql, params))[0] ?? null;
  }

  run(sql: string, params: any[] = []): Promise<void> {
    return this.exclusive(() => {
      this.db.run(sql, this.sanitizeParams(params));
      this.scheduleFlush();
      if (mutatesProject(sql)) dbEvents.emit('project_mutated');
    });
  }

  close(): Promise<void> {
    return this.exclusive(async () => {
      await this.drainWrites();
      try { this.flush(); } finally {
        this.db.close();
        process.off('exit', this.onExit);
        process.off('SIGINT', this.onSignal);
        process.off('SIGTERM', this.onSignal);
        resetInstance(this);
      }
    });
  }
}

export class SqliteAdapter extends SqliteBase {
  protected db!: SqlJsDatabase;
  private timer?: NodeJS.Timeout;
  private dirty = false;
  private generation = 0;
  private pendingWrites = new Set<Promise<void>>();

  protected async open() {
    const SQL = await initSqlJs();
    this.db = new SQL.Database(fs.existsSync(this.dbFile) ? fs.readFileSync(this.dbFile) : undefined);
    this.db.run('PRAGMA foreign_keys = ON');
  }

  private exportImage() {
    try { return this.db.export(); }
    finally { this.db.run('PRAGMA foreign_keys = ON'); }
  }

  protected async drainWrites() { await Promise.all(this.pendingWrites); }

  flush() {
    if (this.transactionOpen) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty && !this.pendingWrites.size) return;
    ++this.generation;
    const data = this.exportImage();
    const tmp = `${this.dbFile}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(data));
    fs.renameSync(tmp, this.dbFile);
    this.dirty = false;
  }

  protected scheduleFlush() {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.transactionOpen) { this.scheduleFlush(); return; }
      const generation = ++this.generation;
      const tmp = `${this.dbFile}.${generation}.tmp`;
      const data = Buffer.from(this.exportImage());
      this.dirty = false;
      const write = fs.promises.writeFile(tmp, data).then(() => {
        if (this.generation === generation) fs.renameSync(tmp, this.dbFile);
        else fs.unlinkSync(tmp);
      }).catch(error => {
        console.error('SQLite 落盘失败', error);
        this.scheduleFlush();
      }).finally(() => this.pendingWrites.delete(write));
      this.pendingWrites.add(write);
    }, 150);
  }

  protected read<T>(sql: string, params: any[] = []): T[] {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(this.sanitizeParams(params));
      const rows: T[] = [];
      while (stmt.step()) rows.push(normalizeRow<T>(stmt.getAsObject()));
      if (!/^\s*(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql)) this.scheduleFlush();
      return rows;
    } finally { stmt.free(); }
  }

}

export class BetterSqliteAdapter extends SqliteBase {
  private handle!: { exec(sql:string):void; prepare(sql:string):{ reader:boolean; all(params:any[]):Record<string,any>[]; run(params:any[]):unknown }; pragma(sql:string, options?:{simple:boolean}):any; close():void };
  protected db = {
    run: (sql:string, params?:any[]) => {
      if (!params?.length) return this.handle.exec(sql);
      const stmt = this.handle.prepare(sql);
      if (stmt.reader) stmt.all(params); else stmt.run(params);
    },
    close: () => this.handle.close()
  };

  protected async open() {
    this.handle = new (require('better-sqlite3'))(this.dbFile);
    try {
      this.handle.pragma('busy_timeout = 5000');
      try {
        if (this.handle.pragma('auto_vacuum',{simple:true}) !== 2) this.handle.exec('PRAGMA auto_vacuum = INCREMENTAL; VACUUM');
      } catch (error) {
        if (!['SQLITE_FULL','SQLITE_BUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        console.warn('[HIGH] SQLite incremental auto-vacuum migration deferred:', String(error));
      }
      this.handle.pragma('journal_mode = WAL');
      this.handle.pragma('synchronous = NORMAL');
      this.handle.pragma('foreign_keys = ON');
      this.handle.pragma('mmap_size = 134217728');
      this.handle.pragma('cache_size = -32000');
      this.handle.pragma('temp_store = MEMORY');
    } catch (error) { this.handle.close(); throw error; }
  }

  protected read<T>(sql: string, params: any[] = []): T[] {
    const stmt = this.handle.prepare(sql), values = this.sanitizeParams(params);
    if (!stmt.reader) { stmt.run(values); return []; }
    return stmt.all(values).map(row => normalizeRow<T>(row));
  }

  flush() {
    if (this.handle.pragma('wal_checkpoint(TRUNCATE)')[0].busy) throw new Error('SQLite WAL checkpoint busy');
  }
}

let dbInstance: DbAdapter | null = null;
let initializing: Promise<DbAdapter> | undefined;
export const dbEvents = new EventEmitter();
function resetInstance(adapter: DbAdapter) { if (!dbInstance || dbInstance === adapter) { resetVersionFilesReady(); dbInstance = null; initializing = undefined; } }
export function flushDb() { dbInstance?.flush(); }
export const flush = flushDb;

export async function getDb(): Promise<DbAdapter> {
  if (dbInstance) return dbInstance;
  return initializing ??= initialize().catch(error => { initializing = undefined; throw error; });
}

async function initialize(): Promise<DbAdapter> {
  if (CONFIG.DATABASE_URL) {
    const pg = new PostgresAdapter(CONFIG.DATABASE_URL);
    try { await pg.init(); } catch (error) { await pg.close(); throw error; }
    dbInstance = pg;
  } else {
    const sqlitePath = path.join(CONFIG.DATA_DIR, 'lingo.sqlite');
    if (CONFIG.SQLITE_ENGINE !== 'sqljs') {
      const native = new BetterSqliteAdapter(sqlitePath);
      try { await native.init(); return dbInstance = native; } catch (error) {
        if (!['MODULE_NOT_FOUND','ERR_DLOPEN_FAILED'].includes((error as NodeJS.ErrnoException).code ?? '') && !/Could not locate the bindings file/i.test(String(error))) throw error;
        console.warn('[HIGH] better-sqlite3 unavailable; falling back to sql.js:', String(error));
      }
    }
    const sq = new SqliteAdapter(sqlitePath);
    await sq.init();
    dbInstance = sq;
  }
  return dbInstance;
}
