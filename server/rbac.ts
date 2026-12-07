import { createHash } from 'crypto';

export type AdminRole = 'super_admin' | 'ops_admin' | 'safety_moderator' | 'billing_quota_ops' | 'auditor';

const ops = 'ops_admin', safety = 'safety_moderator', billing = 'billing_quota_ops', auditor = 'auditor';
const grants = {
  'user:read': [ops, safety, billing, auditor],
  'user:update': [ops],
  'user:ban_temp': [ops, safety],
  'user:ban_permanent': [],
  'user:quota_override': [ops, billing],
  'user:plan_change': [ops, billing],
  'user:kyc_read': [ops, billing, auditor],
  'project:read': [ops, safety, billing, auditor],
  'project:suspend': [ops, safety],
  'project:delete': [ops],
  'project:purge': [],
  'project:restore': [ops],
  'project:force_public': [ops, safety],
  'version:read': [ops, safety, billing, auditor],
  'version:purge': [ops],
  'report:read': [ops, safety, auditor],
  'report:resolve': [ops, safety],
  'content:takedown_451': [safety],
  'appeal:decide': [ops, safety],
  'pin:moderate': [ops, safety],
  'pin:delete': [ops, safety],
  'config:read': [ops, auditor],
  'config:edit_draft': [ops],
  'config:publish': [ops],
  'config:publish_secret': [],
  'config:rollback': [ops],
  'secret:rotate': [],
  'plan:read': [ops, billing, auditor],
  'plan:edit': [ops, billing],
  'plan:price_change': [],
  'ai:usage_read': [ops, billing, auditor],
  'ai:budget_set': [ops, billing],
  'ai:key_rotate': [],
  'sms:template_edit': [ops],
  'sms:key_rotate': [],
  'risk:blacklist_edit': [ops, safety],
  'ratelimit:override': [ops],
  'audit:read': [ops, auditor],
  'audit:export': [auditor],
  'op:backup_run': [ops],
  'op:restore': [],
  'op:cache_flush': [ops],
  'op:job_rerun': [ops],
  'admin:user_manage': [],
  'role:grant': []
} satisfies Record<string, AdminRole[]>;

export type Permission = keyof typeof grants;
const permissions = Object.keys(grants) as Permission[];
function grantsFor(role: AdminRole): ReadonlySet<Permission> {
  return new Set(permissions.filter(perm => role === 'super_admin' || (grants[perm] as AdminRole[]).includes(role)));
}
export const ROLE_PERMISSIONS: Record<AdminRole, ReadonlySet<Permission>> = {
  super_admin: grantsFor('super_admin'), ops_admin: grantsFor(ops), safety_moderator: grantsFor(safety),
  billing_quota_ops: grantsFor(billing), auditor: grantsFor(auditor)
};
export const DUAL_APPROVAL_PERMISSIONS: ReadonlySet<Permission> = new Set([
  'project:purge', 'config:publish_secret', 'secret:rotate', 'plan:price_change', 'ai:key_rotate',
  'sms:key_rotate', 'op:restore', 'role:grant'
]);
export const STEPUP_PERMISSIONS: ReadonlySet<Permission> = new Set([
  ...DUAL_APPROVAL_PERMISSIONS, 'user:ban_permanent', 'user:quota_override', 'project:delete', 'version:purge',
  'content:takedown_451', 'appeal:decide', 'config:publish', 'config:rollback', 'ai:budget_set',
  'audit:export', 'admin:user_manage'
]);
export function hasPermission(role: AdminRole, perm: Permission): boolean {
  return Object.hasOwn(ROLE_PERMISSIONS, role) && ROLE_PERMISSIONS[role].has(perm);
}
export function requiresStepUp(perm: Permission): boolean { return STEPUP_PERMISSIONS.has(perm); }
export function requiresDualApproval(perm: Permission): boolean { return DUAL_APPROVAL_PERMISSIONS.has(perm); }
export function getPermissionsForRole(role: AdminRole): Permission[] { return [...ROLE_PERMISSIONS[role]].sort(); }
export function computePermHash(role: AdminRole): string {
  return createHash('sha256').update(JSON.stringify(getPermissionsForRole(role))).digest('hex').slice(0, 16);
}
