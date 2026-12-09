import { isIP } from 'net';
import path from 'path';
import { createHmac } from 'crypto';
import { CONFIG, isStrongSigningSecret } from './config';

export type ConfigValueType = 'string' | 'number' | 'boolean' | 'enum' | 'json' | 'string_array' | 'cidr_list' | 'url' | 'email' | 'cron';
export type ConfigApplyMode = 'hot' | 'restart' | 'sync_infra';
export interface ConfigDefinition {
  key: string; domain: string; label: string; description: string; type: ConfigValueType; defaultValue: unknown;
  min?: number; max?: number; step?: number; options?: string[]; pattern?: string; envKey?: string;
  isSecret: boolean; applyMode: ConfigApplyMode;
  safetyFloor?: {prodValue?: unknown; prodMax?: number; prodMin?: number; forbidSubstring?: string; reason: string};
}

export const CONFIG_DOMAINS = [
  ['site','站点、品牌、域名与维护'], ['auth','认证、会话与后台准入'], ['sms','短信通道与通知'], ['ai','AI 路由、预算与熔断'],
  ['plan','商业套餐与配额'], ['upload','上传与原型解析'], ['preview','预览、水印与分享网关'], ['ratelimit','限流与防爆破'],
  ['storage','存储与数据生命周期'], ['safety','内容安全与申诉'], ['feature','批注、PRD 与轮询'], ['obs','监控、告警与运维']
].map(([id,label], index) => ({id,label,number:index+1}));

export const SLUG_RESERVED_WORDS_DEFAULT = 'admin api app auth sso oauth login logout register signup dashboard settings account billing pay payment order invoice webhook callback notify notice status health healthz metrics internal system root www mail ftp test dev staging preview cdn static assets img file files download upload help support docs blog about terms privacy legal security report abuse dmca sitemap robots favicon manifest well-known p s v1 v2'.split(' ');

export interface RateLimitRule {
  id: string; endpoint: string; dimension: string; windowSec: number; max: number; lockSec?: number;
  secondary?: {endpoint?: string; dimension: string; windowSec: number; max: number};
}
export const DEFAULT_RATELIMIT_RULES: RateLimitRule[] = [
  {id:'mcp_upload',endpoint:'POST /api/mcp/upload',dimension:'ip',windowSec:60,max:10},
  {id:'sms_ip',endpoint:'POST /api/auth/sms/send',dimension:'ip',windowSec:600,max:10},
  {id:'sms_phone',endpoint:'POST /api/auth/sms/send',dimension:'phone',windowSec:3600,max:6},
  {id:'sms_verify',endpoint:'POST /api/auth/sms/verify',dimension:'ip+phone',windowSec:900,max:8,lockSec:900},
  {id:'password_login',endpoint:'POST /api/auth/password-login',dimension:'ip+account',windowSec:900,max:8,lockSec:900},
  {id:'unlock',endpoint:'POST /p/:slug/unlock',dimension:'ip+project',windowSec:600,max:5,lockSec:600},
  {id:'pin',endpoint:'POST /api/projects/:id/pins',dimension:'ip+project',windowSec:3600,max:30},
  {id:'ai_ask',endpoint:'POST /api/projects/:id/ai/ask',dimension:'ip+project',windowSec:600,max:20},
  {id:'ai_review',endpoint:'POST /api/projects/:id/ai/review',dimension:'user',windowSec:3600,max:60},
  {id:'upload',endpoint:'POST /api/upload',dimension:'ip',windowSec:60,max:5,secondary:{dimension:'user',windowSec:3600,max:30}},
  {id:'upload_sample',endpoint:'POST /api/upload/sample',dimension:'ip',windowSec:60,max:3,secondary:{dimension:'user',windowSec:60,max:3}},
  {id:'pin_analyze',endpoint:'POST /api/projects/:id/pins/:pinId/analyze',dimension:'user+project',windowSec:60,max:6},
  {id:'prd_regenerate',endpoint:'POST /api/projects/:id/prd/regenerate',dimension:'user+project',windowSec:300,max:3},
  {id:'qr',endpoint:'POST /api/auth/qr/create',dimension:'ip',windowSec:60,max:10,secondary:{endpoint:'POST /api/auth/qr/poll',dimension:'ip',windowSec:60,max:60}},
  {id:'heartbeat',endpoint:'POST /p/:slug/heartbeat',dimension:'ip+project',windowSec:10,max:1}
];
export const DEFAULT_ALERT_RULES = [
  ['disk_percent','>',80,0,'warn'], ['disk_percent','>',90,0,'critical'], ['http_5xx_rate','>',0.01,300,'warn'],
  ['http_p95_ms','>',2000,300,'warn'], ['llm_failure_rate','>',0.2,300,'warn'], ['llm_daily_budget_ratio','>',0.8,86400,'warn'],
  ['sms_failure_rate','>',0.15,600,'warn'], ['upload_queue','>',50,0,'warn'], ['certificate_days','<',14,0,'warn'],
  ['backup_age_hours','>',26,0,'critical']
].map(([metric,operator,threshold,windowSec,level]) => ({metric,operator,threshold,windowSec,level}));

type Spec = Pick<ConfigDefinition,'type'|'defaultValue'> & Partial<ConfigDefinition>;
const num = (defaultValue:number,min:number,max:number,step=1):Spec => ({type:'number',defaultValue,min,max,step});
const str = (defaultValue='',min=0,max=2048,pattern?:string):Spec => ({type:'string',defaultValue,min,max,pattern});
const bool = (defaultValue:boolean):Spec => ({type:'boolean',defaultValue});
const choice = (defaultValue:string, choices:string):Spec => ({type:'enum',defaultValue,options:choices.split(' ')});
const array = (defaultValue:string[]=[],max=2000,options?:string[]):Spec => ({type:'string_array',defaultValue,max,options});
const url = (defaultValue=''):Spec => ({type:'url',defaultValue});
const json = (defaultValue:unknown):Spec => ({type:'json',defaultValue});
const cidr = (max:number):Spec => ({type:'cidr_list',defaultValue:[],max});
const email = (defaultValue=''):Spec => ({type:'email',defaultValue});
const cron = (defaultValue:string):Spec => ({type:'cron',defaultValue});
const floor = (prodValue:boolean, reason:string):Spec => ({...bool(prodValue),safetyFloor:{prodValue,reason}});
const secret = (spec:Spec):Spec => ({...spec,isSecret:true});
const restart = (spec:Spec):Spec => ({...spec,applyMode:'restart'});
const infra = (spec:Spec):Spec => ({...spec,applyMode:'sync_infra'});
const token = (purpose:string) => CONFIG.CONFIG_MASTER_KEY ? createHmac('sha256',Buffer.from(CONFIG.CONFIG_MASTER_KEY,'base64'))
  .update(`lingo.config.default.v1:${purpose}`).digest('base64url') : '';
const signature = (purpose:string) => restart(secret(str(token(purpose),32,128)));
const channels = ['feishu','dingtalk','wecom','slack','email'];
const plans = 'free pro team enterprise';
const versionTag = str('v1.0',4,32,'^v\\d+\\.\\d+$');
const routes = Object.fromEntries(['pin_analyze','prd_generate','qa','owner_review']
  .map(task => [task,{provider:'deepseek',model:'deepseek-v4.1-flash'}]));
const extensions = 'html htm css js mjs cjs json svg png jpg jpeg gif webp avif ico woff woff2 ttf otf eot txt md xml pdf mp4 webm mp3 wav map'.split(' ').map(ext => '.'+ext);

export const CONFIG_REGISTRY: ConfigDefinition[] = [];
type Entry = [string,string,Spec,string?];
function register(domain:string,prefix:string, entries:Entry[]) {
  for (const [name,description,spec,envKey] of entries) {
    CONFIG_REGISTRY.push({key:`${prefix}.${name}`,domain,label:description.split(/[（，；]/)[0],description,
      isSecret:false,applyMode:'hot',envKey,...spec});
  }
}
register('site','site',[
  ['app_origin','主站 Origin，用于分享链接及 CORS 白名单',infra(url('https://app.lingo.app')),'APP_ORIGIN'],
  ['preview_origin','原型托管域，独立于主站及后台',infra(url('https://preview.lingo.app')),'PREVIEW_ORIGIN'],
  ['admin_origin','后台管理域，独立于主站及原型域',infra(url('https://admin.lingo.app')),'ADMIN_ORIGIN'],
  ['public_base_url','对外分享短链基址',url(),'PUBLIC_BASE_URL'],['brand_name','站点品牌名',str('灵果',1,24)],
  ['brand_logo_url','后台与邮件 Logo',url('/brand/logo.svg')],['brand_favicon_url','站点图标',url('/brand/favicon.svg')],
  ['brand_primary_color','品牌主色',str('#1F1F1F',7,7,'^#[0-9a-fA-F]{6}$')],['support_email','支持及申诉邮箱',email('support@lingo.app')],
  ['icp_record','ICP 备案号',str('',0,40)],['police_record','公安备案号',str('',0,60)],['copyright_text','页脚版权',str('© 灵果',0,80)],
  ['default_locale','默认语言',choice('zh-CN','zh-CN en-US')],['timezone','配额重置时区',str('Asia/Shanghai')],
  ['force_https','强制 HTTPS',infra(floor(true,'防止流量降级'))],['trust_proxy_hops','受信任代理层数',restart(num(1,0,5))],
  ['registration_enabled','开放注册',bool(true)],['invite_only','仅邀请码注册',bool(false)],['maintenance_enabled','维护模式',bool(false)],
  ['maintenance_message','维护提示',str('系统升级中，请稍后访问',0,200)],['maintenance_allow_ips','维护期放行 IP 网段',cidr(50)],
  ['maintenance_until','预计恢复时间',str()],['cookie_domain','用户会话 Cookie 域',infra(str('app.lingo.app'))],
  ['api_json_limit_mb','JSON 请求体体积上限（MB）',restart(num(2,1,20))]
]);
register('site','infra',[
  ['pg_pool_max','PostgreSQL 连接池上限',restart(num(20,5,200)),'PG_POOL_MAX'],
  ['pg_pool_idle_timeout_ms','空闲连接超时（毫秒）',restart(num(30000,5000,300000)),'PG_POOL_IDLE_TIMEOUT_MS'],
  ['pg_pool_connect_timeout_ms','建连超时（毫秒）',restart(num(5000,1000,30000)),'PG_POOL_CONNECT_TIMEOUT_MS']
]);
register('auth','auth',[
  ['jwt_secret','用户会话签名密钥',signature('auth.jwt_secret'),'JWT_SECRET'],['passcode_sign_secret','访问口令签名密钥',signature('auth.passcode_sign_secret'),'PASSCODE_SIGN_SECRET'],
  ['session_ttl_days','用户会话有效天数',num(30,1,90)],['session_idle_minutes','用户空闲超时分钟数',num(0,0,1440)],
  ['cookie_secure','Cookie 安全传输',restart(floor(true,'会话仅通过 HTTPS 传输'))],['cookie_same_site','用户 Cookie SameSite',restart(choice('Lax','Lax Strict'))],
  ['password_min_length','密码最短长度',num(10,8,64)],['password_require_classes','密码字符类别数',num(3,2,4)],
  ['password_history_count','禁止复用的历史密码数',num(3,0,10)],['password_max_age_days','强制改密周期',num(0,0,365)],
  ['scrypt_async_enabled','异步密码哈希',restart(floor(true,'避免阻塞事件循环'))],['scrypt_cost_n','scrypt 计算成本',restart(num(16384,16384,131072))],
  ['login_max_failures','登录失败阈值',num(5,3,10)],['login_lock_minutes','账户锁定分钟数',num(15,5,1440)],
  ['token_version_bump_on','使会话失效的事件',array(['password_change','ban','logout_all','role_change'],4,['password_change','ban','logout_all','role_change'])],
  ['sms_code_ttl_sec','短信验证码有效期（秒）',num(300,60,900)],['sms_cooldown_sec','短信发送冷却（秒）',num(60,30,300)],
  ['sms_daily_cap_per_phone','每个手机号每日短信上限',num(10,1,50)],['sms_daily_cap_per_ip','每个 IP 每日短信上限',num(30,1,200)],
  ['qr_login_enabled','开放扫码登录',bool(true)],['qr_ticket_ttl_sec','扫码票据有效期（秒）',num(300,60,300)],
  ['demo_sms_echo_enabled','演示短信回显',restart(floor(false,'保护验证码')),'ALLOW_DEMO_SMS_ECHO'],
  ['demo_scan_confirm_enabled','扫码模拟确认',restart(floor(false,'保护登录流程'))]
]);
register('auth','admin',[
  ['session_secret','后台独立会话密钥',signature('admin.session_secret'),'ADMIN_SESSION_SECRET'],['session_ttl_minutes','后台空闲超时分钟数',num(120,15,480)],
  ['session_absolute_hours','后台会话最长小时数',num(8,1,24)],['mfa_required','强制双因素认证',floor(true,'保护后台账号')],
  ['mfa_window','TOTP 允许漂移窗口',num(1,0,2)],['ip_allowlist','后台准入 IP 网段',cidr(100)],
  ['password_min_length','管理员密码最短长度',num(16,12,64)],['login_max_failures','后台登录失败阈值',num(5,3,10)],
  ['login_lock_minutes','后台锁定分钟数',num(30,5,1440)],['stepup_ttl_minutes','二次认证有效分钟数',num(5,1,30)],
  ['csrf_enforce','强制校验 Origin 和双提交令牌',restart(floor(true,'防范跨站请求伪造'))]
]);
register('sms','sms',[
  ['provider','短信主通道',choice('webhook','mock webhook aliyun tencent')],['fallback_provider','短信降级通道',choice('none','none mock webhook aliyun tencent')],
  ['webhook_url','短信 Webhook 地址',secret(url()),'SMS_WEBHOOK_URL'],['webhook_hmac_secret','Webhook 签名密钥',secret(str(token('sms.webhook_hmac_secret'),16,128))],
  ['webhook_timeout_ms','短信请求超时（毫秒）',num(5000,1000,15000)],['webhook_retry','短信重试次数',num(1,0,3)],
  ['aliyun_access_key_id','阿里云访问标识',secret(str('',16,64))],['aliyun_access_key_secret','阿里云访问密钥',secret(str('',16,128))],
  ['aliyun_sign_name','阿里云短信签名',str('',2,20)],['aliyun_template_code','阿里云验证码模板',str('',1,64,'^SMS_\\d+$')],
  ['aliyun_region','阿里云接入地域',choice('cn-hangzhou','cn-hangzhou cn-beijing cn-shanghai cn-shenzhen ap-southeast-1')],
  ['tencent_secret_id','腾讯云访问标识',secret(str('',16,64))],['tencent_secret_key','腾讯云访问密钥',secret(str('',16,128))],
  ['tencent_sdk_app_id','腾讯云短信应用 ID',str('',10,10,'^1400\\d{6}$')],['tencent_sign_name','腾讯云短信签名',str('',2,20)],
  ['tencent_template_id','腾讯云模板 ID',str('',1,32,'^\\d+$')],['tencent_region','腾讯云接入地域',choice('ap-guangzhou','ap-guangzhou ap-beijing ap-nanjing')],
  ['unit_price_cny','单条短信成本（元）',num(0.045,0,1,0.0001)],['delivery_log_days','短信明细保留天数',num(90,7,365)],
  ['purpose_allowlist','允许发送短信用途',array(['login','register','rebind'],3,['login','register','rebind'])]
]);
register('ai','ai',[
  ['routes','任务模型路由表',json(routes)],...Object.entries(routes).map(([task,route]) => [`route.${task}`,`${({pin_analyze:'批注分析',prd_generate:'PRD 生成',qa:'原型问答',owner_review:'作者评审'} as Record<string,string>)[task]}模型路由`,json(route)] as Entry),
  ['response_format_json','请求 JSON 格式响应',bool(true)],['llm_api_key','模型服务密钥',secret(str('',8,256)),'LLM_API_KEY'],
  ['llm_base_url','模型服务基址',url('https://api.deepseek.com/v1'),'LLM_BASE_URL'],['llm_model_default','默认模型名',str('deepseek-v4.1-flash',1,64),'LLM_MODEL'],
  ['temperature','采样温度',num(0.2,0,2,0.05)],['top_p','核采样概率',num(1,0.1,1,0)],['max_tokens','单次生成 token 上限',num(4096,256,16384)],
  ['timeout_ms','模型请求超时（毫秒）',num(60000,3000,180000)],['retry_count','模型请求重试次数',num(1,0,3)],['retry_backoff_ms','重试退避基数',num(800,200,5000)],
  ['context_token_budget','请求上下文 token 预算',num(12000,1000,120000)],['pin_context_max_items','上下文最多批注数',num(40,1,200)],
  ['pin_content_max_chars','上下文中单条批注字符上限',num(400,50,2000)],['daily_tokens_free','免费用户每日额度',num(20000,1000,2000000)],
  ['daily_tokens_pro','专业用户每日额度',num(300000,1000,2000000)],['daily_tokens_team','团队席位每日额度',num(500000,1000,2000000)],
  ['daily_cost_cny_global','全站每日成本上限（元）',num(500,0,100000,0)],['monthly_cost_cny_global','全站每月成本上限（元）',num(10000,0,3000000,0)],
  ['circuit.failure_threshold','模型熔断失败阈值',num(10,3,50)],['circuit.open_sec','熔断时长（秒）',num(120,10,900)],
  ['fallback_behavior','模型调用失败行为',choice('local_engine','local_engine error best_effort')],['local_engine.enabled','启用本地引擎',bool(false)],
  ['local_engine.base_url','本地推理服务地址',url('http://127.0.0.1:11434/v1')],['local_engine.model','本地模型名',str('qwen2.5:7b',1,64)],
  ['local_engine.timeout_ms','本地推理超时（毫秒）',num(60000,3000,180000)],['prompt_version','提示词版本',versionTag],
  ['log_prompt_enabled','记录提示词明文',floor(false,'保护原型与用户隐私')],['log_content_max_chars','日志内容截断长度',num(200,0,2000)],
  ['usage_log_days','模型用量明细保留天数',num(180,30,730)],['local_rules.vague_min_chars','批注描述最短字数',num(8,3,30)],
  ['local_rules.dup_dice_threshold','批注去重相似度阈值',num(0.75,0.5,0.98,0)],['local_rules.max_findings','评审发现最大条数',num(6,1,20)],
  ['local_rules.prd_base_rule_count','基础 PRD 规范条数',num(4,2,20)],['local_rules.prompt_max_chars','实现提示词最大长度',num(2600,500,6000)]
]);
register('plan','plan',[
  ['default_tier','新用户默认套餐',choice('free',plans)],['quota_override_enabled','启用用户级配额覆盖',bool(true)],['expiry_grace_days','到期宽限天数',num(7,0,30)],
  ['over_quota_behavior','超额处置',choice('block_new','block_new soft_warn readonly')],['downgrade_retention_days','降级后数据保留天数',num(30,0,90)],
  ['billing_provider','计费渠道',choice('manual','manual alipay wechat stripe')],['price_currency','计价币种',choice('CNY','CNY USD')],['proration_enabled','按比例折算费用',bool(false)]
]);
register('upload','upload',[
  ['max_upload_mb_free','免费套餐上传上限（MB）',num(50,1,500),'MAX_UPLOAD_MB_FREE'],['max_upload_mb_pro','专业套餐上传上限（MB）',infra(num(200,1,2000)),'MAX_UPLOAD_MB_PRO'],
  ['mcp_ticket_ttl_sec','MCP 直传票据有效期（秒）',num(600,120,3600)],['mcp_ticket_per_hour','每用户每小时票据上限',num(20,1,200)],
  ['skipped_report_limit','跳过文件回执条数上限',num(50,0,200)],['parse_timeout_ms','原型包解析超时（毫秒）',num(60000,5000,300000)],
  ['max_single_file_bytes','解压后单文件字节上限',num(52428800,2**20,500*2**20)],['max_unzipped_bytes','解压总字节上限',num(524288000,10*2**20,5*2**30)],
  ['max_zip_files','压缩包保留文件数上限',num(2000,10,20000)],['max_compression_ratio','解压压缩比上限',{...num(100,10,200),safetyFloor:{prodMax:200,reason:'防止解压炸弹'}}],
  ['max_path_depth','解压路径层级上限',num(12,3,32)],['max_path_length','路径长度上限',num(240,64,1024)],['allowed_extensions','允许的文件扩展名',array(extensions)],
  ['blocked_filenames','禁止的文件名模式',array(['.env','.git*','Thumbs.db','*.pem','*.key'])],['stream_decompress','流式解压计数',restart(floor(true,'限制解压内存使用'))],
  ['entropy_check_enabled','启用高熵脚本检测',bool(true)],['scan_mode','内容扫描模式',choice('heuristic','none heuristic clamav api')],
  ['scan_api_url','扫描服务地址',secret(url())],['scan_api_key','扫描服务密钥',secret(str('',16,256))],['scan_timeout_ms','扫描超时（毫秒）',num(30000,5000,120000)],
  ['block_on_scan_hit','拒绝命中风险的文件',bool(true)],['sha256_dedup_enabled','按 SHA256 去重',bool(true)],['hash_blocklist_sync_url','哈希黑名单同步地址',url()],
  ['staging_ttl_ms','暂存文件有效期（毫秒）',num(1800000,300000,7200000)],['staging_sweep_ms','暂存清扫周期（毫秒）',num(300000,60000,3600000)],
  ['parse_max_files','解析文件数上限',num(1500,10,5000)],
  ['blocked_segments','跳过的目录段',array(['__MACOSX','.git','.svn','node_modules'])],['allow_symlinks','允许符号链接',floor(false,'防止目录穿越')],
  ['staging_gc_interval_ms','暂存清理间隔（毫秒）',num(600000,60000,3600000)],['staging_gc_grace_ms','暂存清理宽限期（毫秒）',num(300000,60000,1800000)],
  ['entry_file_priority','入口文件识别优先序',array(['index.html','index.htm','start.html','home.html','main.html'])],['parse_max_html_pages','最多解析页面数',num(24,5,200)],
  ['parse_max_elements_per_page','页面元素提取上限',json({headings:8,buttons:10,inputs:10,headers:12})]
]);
register('preview','preview',[
  ['sandbox_policy','预览 CSP 沙箱指令',infra({...str('sandbox allow-scripts allow-forms allow-popups allow-modals',7,256),safetyFloor:{forbidSubstring:'allow-same-origin',reason:'保持原型 Origin 隔离'}})],
  ['public_sandbox_policy','独立公开预览 CSP 沙箱指令',infra(str('sandbox allow-scripts allow-forms allow-popups allow-modals allow-same-origin',7,256))],
  ['clean_param_policy','隐藏角标参数处置',choice('authors_only','disabled authors_only any')],['embed_param_policy','嵌入访问统计策略',choice('count_as_visit','count_as_visit ignore disabled')],
  ['watermark_enabled','启用水印',bool(true)],['watermark_text_tpl','水印文本模板',str('{{brand}} · {{viewer}} · {{time}}',0,64)],
  ['watermark_opacity','水印不透明度',num(0.06,0.02,0.3,0)],['watermark_position','水印排布',choice('tile','tile corner')],
  ['watermark_guard_enabled','水印防篡改守卫',floor(true,'保护保密标识')],['watermark_guard_interval_ms','守卫校验周期（毫秒）',num(1000,200,5000)],
  ['watermark_guard_scope','守卫观察范围',choice('document','document body element')],['brand_badge_forced_plans','强制角标套餐',array(['free'],4,plans.split(' '))],
  ['slug_reserved_words','短链保留字',array(SLUG_RESERVED_WORDS_DEFAULT,500)],['slug_pattern','短链正则',str('^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$',1,256)],
  ['slug_min_length','短链最短长度',num(2,2,8)],['slug_max_length','短链最长长度',num(32,8,64)],['slug_allow_numeric_only','允许纯数字短链',bool(false)],
  ['cache.html_header','HTML 缓存响应头',str('no-cache, max-age=0, must-revalidate',1,256)],['cache.hashed_asset_ttl_sec','指纹资源缓存秒数',num(31536000,0,31536000)],
  ['cache.versioned_html_ttl_sec','版本化 HTML 缓存秒数',num(30,0,300)],
  ['cache.script_css_ttl_sec','脚本与样式缓存秒数',num(3600,0,86400)],['cache.media_font_ttl_sec','媒体和字体缓存秒数',num(86400,0,604800)],
  ['etag_enabled','启用 ETag',infra(bool(true))],['heartbeat_interval_ms','心跳间隔（毫秒）',num(20000,10000,120000)],['heartbeat_min_interval_ms','最小心跳间隔（毫秒）',num(10000,1000,60000)],
  ['visit_log_days','访问日志保留天数',num(90,7,365)],['bot_ua_blocklist','过滤的爬虫 UA',array(['Googlebot','bingbot','Baiduspider','YandexBot','DuckDuckBot'])],
  ['referer_tracking','记录来源域名',bool(true)],['anonymous_pin_enabled','开放匿名批注',bool(true)],['pin_content_max_chars','批注正文字数上限',num(1000,20,5000)],
  ['pin_rate_limit_per_hour','访客每小时批注上限',num(20,1,200)],['default_access_mode','默认访问方式',choice('public','public passcode')],
  ['default_expiry_days','默认分享有效天数',num(7,0,3650)],['allowed_expiry_days','可选分享有效天数',json([0,7,30,90])],
  ['passcode_min_length','访问口令最短长度',num(4,4,12)],['passcode_max_length','访问口令最长长度',num(12,4,32)],
  ['visitor_unlock_cookie_hours','解锁 Cookie 有效小时数',num(24,1,720)],['owner_preview_cookie_days','作者预览 Cookie 有效天数',num(30,1,90)],
  ['heartbeat_max_duration_sec','单次心跳最长停留秒数',num(3600,300,86400)],['analytics_sample_limit','项目访问统计采样条数',num(200,50,5000)]
]);
register('ratelimit','ratelimit',[
  ['enabled','启用全站限流',bool(true),'RATE_LIMIT_ENABLED'],['store','计数器后端',restart(choice('memory','memory redis'))],
  ['redis_url','Redis 连接地址',restart(secret(url()))],['key_prefix','计数键前缀',restart(str('rl:',1,32))],['fail_open','存储不可用时放行',bool(true)],
  ['failure_key_max','内存计数键上限',num(50000,1000,1000000)],['ban_escalation','连续超限封禁梯度',array(['5m','30m','6h','24h'])],
  ['response_mode','限流响应方式',choice('429','429 block')],['rules','端点限流细则',json(DEFAULT_RATELIMIT_RULES)]
]);
register('storage','storage',[
  ['driver','存储驱动',restart(choice('local','local s3 oss cos'))],['local_dir','本地存储根目录',restart(str(CONFIG.STORAGE_DIR,1,4096)),'STORAGE_DIR'],
  ['s3.endpoint','S3 端点',restart(url())],['s3.region','S3 区域',restart(str('',1,32))],['s3.bucket','S3 桶名',restart(str('',3,63))],
  ['s3.access_key_id','S3 访问标识',restart(secret(str('',16,128)))],['s3.secret_access_key','S3 访问密钥',restart(secret(str('',16,256)))],
  ['s3.force_path_style','S3 路径式寻址',restart(bool(true))],['oss.endpoint','OSS 端点',restart(url())],['oss.bucket','OSS 桶名',restart(str('',3,63))],
  ['oss.access_key_id','OSS 访问标识',restart(secret(str('',16,128)))],['oss.access_key_secret','OSS 访问密钥',restart(secret(str('',16,256)))],
  ['cos.region','COS 区域',restart(str('',1,32))],['cos.bucket','COS 桶名',restart(str('',3,63))],['cos.secret_id','COS 访问标识',restart(secret(str('',16,128)))],
  ['cos.secret_key','COS 访问密钥',restart(secret(str('',16,256)))],['public_base','下载 CDN 基址',url()],['disk_warn_percent','磁盘告警水位百分比',num(80,50,95)],
  ['disk_freeze_percent','停止上传水位百分比',num(95,60,99)],['disk_check_interval_sec','磁盘检测间隔秒数',num(300,30,3600)],
  ['orphan_gc_hours','孤儿文件回收小时数',num(24,1,720)],['trash_retention_days','回收站保留天数',num(30,1,90)],['version_archive_days','旧版本归档天数',num(0,0,365)],
  ['log_retention_days','通用日志保留天数',num(90,7,365)],['audit_retention_days','审计日志保留天数',{...num(365,180,3650),safetyFloor:{prodMin:180,reason:'保留审计证据'}}],
  ['account_delete_grace_days','账号注销冷静期',num(7,1,30)],['export_ttl_hours','导出包有效小时数',num(24,1,72)],
  ['backup_enabled','启用自动备份',bool(true)],['backup_cron','备份周期',cron('0 3 * * *')],['backup_retention','备份保留份数',num(14,1,90)],
  ['backup_target','备份存储目标',choice('s3','local s3 oss cos')]
]);
register('safety','safety',[
  ['blacklist_domains','外链域名黑名单',array([],2000)],['blacklist_keywords','批注与项目名黑名单',array([],5000)],
  ['risk_score_threshold','人工审核风险阈值',num(60,0,100)],['auto_suspend_report_count','自动暂停举报数阈值',num(5,1,100)],
  ['report_rate_per_ip','每 IP 每小时举报上限',num(5,1,20)],['report_require_contact','举报需留联系方式',bool(true)],
  ['pin_moderation_mode','批注审核模式',choice('post','post pre none')],['pin_auto_hide_keywords','触发隐藏的关键词',array()],
  ['takedown_451_enabled','下架页返回 451',bool(true)],['takedown_page_message','下架页说明',str('该内容已下架，如有异议请提交申诉。',0,300)],
  ['appeal_window_days','申诉窗口天数',num(7,1,30)],['appeal_auto_review','到期复审提醒',bool(true)],
  ['notify_on_high_risk','风险通知渠道',array(['feishu'],5,channels)],['terms_version','服务条款版本',versionTag],
  ['upload_blacklist_hash_sync_cron','哈希黑名单同步周期',cron('0 */6 * * *')]
]);
register('feature','feature',[
  ['pins_enabled','启用批注',bool(true)],['pins_per_version_limit','每版本批注兜底上限',num(1000,10,20000)],['pin_dedup_window_sec','重复批注识别秒数',num(30,0,600)],
  ['anchor_strategy','锚点定位策略',choice('selector','selector xpath offsets')],['anchor_fallback_fuzzy','锚点失效时模糊匹配',bool(true)],
  ['anchor_selector_max_len','锚点选择器长度上限',num(1024,256,4096)],['anchor_route_key_max_len','路由标识长度上限',num(1024,256,4096)],
  ['anchor_text_max_len','锚点指纹文本上限',num(160,32,512)],['pin_author_max_len','批注作者称呼上限',num(32,8,64)],
  ['prd_max_rules_per_doc','每份 PRD 规范条数上限',num(80,10,300)],['prd_rule_title_max_len','规范标题长度上限',num(160,40,300)],
  ['prd_rule_desc_max_len','规范描述长度上限',num(8000,200,10000)],['ai_ask_max_chars','访客提问字数上限',num(500,100,2000)],
  ['ai_review_focus_max_chars','评审聚焦输入上限',num(300,100,2000)],['prd_enabled','启用 PRD 生成',bool(true)],
  ['prd_max_pins_per_doc','每份 PRD 引用批注上限',num(100,1,500)],['prd_regenerate_cooldown_sec','PRD 重新生成冷却秒数',num(300,30,3600)],
  ['prd_max_docs_per_version','每版本 PRD 份数上限',num(10,1,50)],['poll_interval_ms','前端轮询间隔（毫秒）',num(20000,5000,120000)],
  ['poll_backoff_max_ms','轮询最长退避（毫秒）',num(180000,30000,600000)],['poll_pause_on_hidden','页面隐藏时暂停轮询',bool(true)],
  ['qa_max_pins_context','问答批注上下文上限',num(40,1,200)]
]);
register('obs','obs',[
  ['log_level','日志级别',choice('info','debug info warn error')],['log_pii_masking','日志个人信息脱敏',floor(true,'保护用户隐私')],
  ['slow_request_ms','慢请求阈值（毫秒）',num(1500,100,30000)],['slow_query_ms','慢 SQL 阈值（毫秒）',num(500,50,10000)],['trace_sample_rate','调用链采样率',num(0.1,0,1,0)],
  ['health_public','公开简要健康状态',bool(true)],['alerts_channels','告警渠道',array(['feishu'],5,channels)],['feishu_webhook','飞书机器人地址',secret(url())],
  ['dingtalk_webhook','钉钉机器人地址',secret(url())],['wecom_webhook','企微机器人地址',secret(url())],['slack_webhook','Slack 通知地址',secret(url())],
  ['email_smtp_host','邮件服务器主机',str()],['email_smtp_port','邮件服务器端口',num(465,1,65535)],['email_smtp_user','邮件发送账号',email()],
  ['email_smtp_pass','邮件发送密码',secret(str('',8,128))],['email_to','告警收件人',array()],['alert_rules','监控告警规则',json(DEFAULT_ALERT_RULES)],
  ['alert_silence_min','同类告警静默分钟数',num(30,1,1440)],['sentry_dsn','前端错误采集 DSN',restart(secret(url()))],
  ['uptime_probe_token','外部探活令牌',secret(str(token('obs.uptime_probe_token'),32,128))]
]);

export const CONFIG_MAP = new Map(CONFIG_REGISTRY.map(def => [def.key,def]));
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const hostPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const isRecord = (value:unknown):value is Record<string,unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = (value:unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function validCidr(value:string) {
  const [host,bits,...extra] = value.split('/');
  const family = isIP(host);
  return !extra.length && family !== 0 && (bits === undefined || /^\d{1,3}$/.test(bits) && +bits <= (family === 4 ? 32 : 128));
}
function validCron(value:string) {
  const fields = value.trim().split(/\s+/);
  return fields.length === 5 && fields.every((field,index) => field.split(',').every(part => {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match) return false;
    const [min,max] = [[0,59],[0,23],[1,31],[1,12],[0,7]][index];
    const [,start,end,step] = match;
    return (start === '*' || +start >= min && +start <= max) && (!end || start !== '*' && +end >= +start && +end <= max) && (!step || +step >= 1 && +step <= max+1-min);
  }));
}
function validJson(key:string,value:unknown): boolean {
  const route = (item:unknown) => isRecord(item) && ['model','provider'].every(prop => typeof item[prop] === 'string' && String(item[prop]).trim().length > 0);
  if (key.startsWith('ai.route.')) return route(value);
  if (key === 'ai.routes') return isRecord(value) && Object.keys(value).length > 0 && Object.entries(value).every(([task,item]) => Object.hasOwn(routes,task) && route(item));
  if (key === 'preview.allowed_expiry_days') return Array.isArray(value) && !!value.length && value.every(days => Number.isInteger(days) && days >= 0 && days <= 3650);
  if (key === 'upload.parse_max_elements_per_page') return isRecord(value) && ['headings','buttons','inputs','headers'].every(field => positive(value[field]));
  if (key === 'obs.alert_rules') return Array.isArray(value) && value.every(rule => isRecord(rule) && typeof rule.metric === 'string' && ['<','>','<=','>='].includes(String(rule.operator)) && Number.isFinite(rule.threshold) && Number.isInteger(rule.windowSec) && Number(rule.windowSec) >= 0 && typeof rule.level === 'string');
  if (key === 'ratelimit.rules') {
    if (!Array.isArray(value) || value.length !== DEFAULT_RATELIMIT_RULES.length) return false;
    return DEFAULT_RATELIMIT_RULES.every(base => {
      const rule = value.find(item => isRecord(item) && item.id === base.id);
      if (!rule || rule.endpoint !== base.endpoint || rule.dimension !== base.dimension || !positive(rule.windowSec) || !positive(rule.max)) return false;
      if (base.lockSec && !positive(rule.lockSec)) return false;
      return !base.secondary || isRecord(rule.secondary) && rule.secondary.dimension === base.secondary.dimension && rule.secondary.endpoint === base.secondary.endpoint && positive(rule.secondary.max) && positive(rule.secondary.windowSec);
    });
  }
  return false;
}

export function isValidPublicSandboxPolicy(value: string): boolean {
  return typeof value === 'string' && !/[\r\n]/.test(value) && /^sandbox(?: +allow-(?:scripts|forms|popups|modals|same-origin|downloads))*$/.test(value);
}

export function validateConfigValue(def:ConfigDefinition,value:unknown,isProd:boolean): void {
  const fail = (reason:string):never => { throw new Error(`${def.key}: ${reason}`); };
  const bounds = (amount:number) => (def.min === undefined || amount >= def.min) && (def.max === undefined || amount <= def.max);
  const floor = def.safetyFloor;
  if (isProd && floor && (('prodValue' in floor && value !== floor.prodValue) ||
    (typeof value === 'number' && (value < (floor.prodMin ?? -Infinity) || value > (floor.prodMax ?? Infinity))) ||
    (floor.forbidSubstring && String(value).toLowerCase().includes(floor.forbidSubstring)))) fail(floor.reason);
  switch (def.type) {
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value) || !bounds(value)) fail('数值不在允许范围内');
      if (def.step && Math.abs(Number(value)/def.step - Math.round(Number(value)/def.step)) > 1e-7) fail('数值步长不符');
      if (def.key === 'auth.scrypt_cost_n' && !Number.isInteger(Math.log2(Number(value)))) fail('必须为 2 的幂');
      return;
    }
    case 'boolean': if (typeof value !== 'boolean') fail('需要布尔值'); return;
    case 'enum': if (typeof value !== 'string' || !def.options?.includes(value)) fail('无效枚举值'); return;
    case 'json': if (!validJson(def.key,value)) fail('JSON 结构不符合配置定义'); return;
    case 'cidr_list': case 'string_array': {
      if (!Array.isArray(value) || !bounds(value.length) || !value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 2048)) return fail('无效字符串列表');
      if (value.some(item => def.options && !def.options.includes(item) || def.type === 'cidr_list' && !validCidr(item) ||
        def.key === 'upload.allowed_extensions' && !/^\.[a-z0-9]{1,8}$/.test(item) || def.key === 'obs.email_to' && !emailPattern.test(item) ||
        def.key === 'preview.slug_reserved_words' && !/^[a-z0-9-]+$/.test(item) || def.key === 'safety.blacklist_domains' && !hostPattern.test(item) ||
        def.key === 'ratelimit.ban_escalation' && !/^[1-9]\d*[smhd]$/.test(item))) fail('列表含不支持的值');
      return;
    }
  }
  if (typeof value !== 'string') return fail('需要字符串');
  if (value === '' && def.defaultValue === '' && !['auth.jwt_secret','auth.passcode_sign_secret','admin.session_secret','obs.uptime_probe_token','sms.webhook_hmac_secret'].includes(def.key)) return;
  if (!bounds(def.isSecret ? Buffer.byteLength(value) : [...value].length) || def.pattern && !new RegExp(def.pattern).test(value) || /[\x00-\x1f\x7f]/.test(value)) fail('字符串长度或格式不符');
  if (def.isSecret && /^\*{4}/.test(value)) fail('请提交完整新值');
  if (def.type === 'url') {
    if (def.key.startsWith('site.brand_') && /^\/(?!\/)[^\\]*$/.test(value)) return;
    try {
      const parsed = new URL(value);
      const protocols = def.key === 'ratelimit.redis_url' ? ['redis:','rediss:'] : ['http:','https:'];
      if (!protocols.includes(parsed.protocol) || (def.key.endsWith('_origin') && (parsed.origin !== value || isProd && parsed.protocol !== 'https:')) ||
        (['sms.webhook_url','ai.llm_base_url'].includes(def.key) && parsed.protocol !== 'https:')) fail('非法 URL');
    } catch { fail('非法 URL'); }
  }
  if (def.type === 'email' && !emailPattern.test(value)) fail('邮箱格式不符');
  if (def.type === 'cron' && !validCron(value)) fail('需要五段有效 cron 表达式');
  if (def.key === 'site.timezone') try { new Intl.DateTimeFormat('en',{timeZone:value}); } catch { fail('未知时区'); }
  if (def.key === 'site.maintenance_until' && (!/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value)))) fail('需要 ISO8601 时间');
  if (['site.cookie_domain','obs.email_smtp_host'].includes(def.key) && !hostPattern.test(value.replace(/^\./,''))) fail('非法域名');
  if (def.key === 'storage.local_dir' && !path.isAbsolute(value)) fail('需要绝对路径');
  if (def.key === 'preview.slug_pattern') try { new RegExp(value); } catch { fail('无法编译正则表达式'); }
  if (def.key === 'preview.public_sandbox_policy' && !isValidPublicSandboxPolicy(value)) fail('公开预览沙箱策略不安全');
  if (def.key === 'preview.sandbox_policy' && (!/^sandbox(?:\s+allow-[a-z-]+)*$/.test(value) || value.includes('allow-same-origin'))) fail('预览沙箱策略不安全');
  if (isProd && ['auth.jwt_secret','auth.passcode_sign_secret','admin.session_secret'].includes(def.key) && !isStrongSigningSecret(value)) fail('签名密钥强度不足');
}
