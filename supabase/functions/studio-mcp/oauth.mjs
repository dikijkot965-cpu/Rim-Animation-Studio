import { MCP_TOOLS } from './core.mjs';
const TOKEN_BYTES = 32;
export const OAUTH_SCOPES = Object.freeze(['studio:read', 'studio:write', 'studio:render']);

const RIM_AUTH_URL = 'https://xxvcsaomkyknudoaixbs.supabase.co';
const RIM_AUTH_PUBLISHABLE_KEY = 'sb_publishable_8uEQ0o-7uF66sPZi8EVp5g_SDHXXJx0';
const RIM_USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Validate the consent user's JWT against the RIM Messenger Auth project.
 * Studio's data plane is a separate Supabase project; its auth.getUser()
 * must not be used to validate a JWT minted by RIM Messenger.
 */
export async function authenticateRimUser(token, fetchRef = fetch) {
  if (typeof token !== 'string' || !token || token.length > 8192) return null;
  const response = await fetchRef(RIM_AUTH_URL + '/auth/v1/user', {
    method: 'GET',
    headers: {
      apikey: RIM_AUTH_PUBLISHABLE_KEY,
      authorization: 'Bearer ' + token,
      accept: 'application/json',
    },
    cache: 'no-store',
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error('RIM Auth verification returned HTTP ' + response.status);
  const user = await response.json().catch(() => null);
  if (!user || typeof user.id !== 'string' || !RIM_USER_ID.test(user.id)) return null;
  return user;
}


export function randomOpaqueToken(prefix = '') {
  const bytes = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return prefix + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function pkceS256(verifier) {
  if (typeof verifier !== 'string' || verifier.length < 43 || verifier.length > 128 ||
      !/^[A-Za-z0-9._~-]+$/.test(verifier)) return false;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  let binary = '';
  for (const byte of new Uint8Array(digest)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function isAllowedRedirectUri(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export function normalizeScopes(value) {
  const requested = typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : [];
  const unique = [...new Set(requested.length ? requested : ['studio:read'])];
  if (unique.some(scope => !OAUTH_SCOPES.includes(scope))) throw new Error('Unsupported OAuth scope');
  return unique;
}

const READ_TOOLS = new Set([
  'studio_capabilities',
  'studio_list_projects',
  'studio_list_assets',
  'studio_read_asset',
  'studio_read_project',
  'studio_list_project_revisions',
  'studio_read_scene',
  'studio_audio_voiceover_status',
  'studio_audio_read_timeline',
  'studio_audio_read_lipsync',
  'studio_validate_video_export',
  'studio_read_character',
  'studio_read_character_rig',
  'studio_read_character_pose_library',
  'studio_read_character_timeline',
  'studio_evaluate_character_pose',
  'studio_read_character_mesh',
  'studio_get_render_job',
  'studio_list_queued_jobs',
  'studio_project_summary',
  'studio_ai_director_plan',
  'studio_quality_repair_plan',
  'studio_analyze_scene_quality',
  'studio_review_pack',
  'studio_list_motion_clips',
  'studio_task_status',
  'studio_read_raster_cel',
  'studio_render_frame_readback',
  'studio_get_frame',
  'studio_get_frames',
  'studio_pixel_diff',
]);
const RENDER_TOOLS = new Set([
  'studio_enqueue_scene_render',
  'studio_enqueue_render',
  'studio_cancel_render_job',
]);

/** Derive OAuth exposure from the same registry used by tools/list; unknown names never enter the map. */
export function buildToolScopeMap(tools) {
  if (!Array.isArray(tools)) throw new TypeError('MCP tool registry must be an array');
  const seen = new Set();
  const entries = tools.map(tool => {
    const name = tool?.name;
    if (typeof name !== 'string' || !/^studio_[a-z0-9_]+$/.test(name)) {
      throw new TypeError('MCP tool names must use the studio_<snake_case> contract');
    }
    if (seen.has(name)) throw new Error('Duplicate MCP tool name: ' + name);
    seen.add(name);
    // New tools are write-capable by default. Read and render permissions
    // are explicit opt-ins, so adding a tool never silently grants read access.
    const scope = READ_TOOLS.has(name) ? 'studio:read'
      : RENDER_TOOLS.has(name) ? 'studio:render'
      : 'studio:write';
    return [name, scope];
  });
  return Object.freeze(Object.fromEntries(entries));
}

export const MCP_TOOL_SCOPE_MAP = buildToolScopeMap(MCP_TOOLS);

export function requiredScopeForTool(name) {
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(MCP_TOOL_SCOPE_MAP, name)) return null;
  return MCP_TOOL_SCOPE_MAP[name];
}

export function filterToolsByScopes(tools, scopes) {
  if (!Array.isArray(tools)) return [];
  const granted = new Set(Array.isArray(scopes) ? scopes.filter(scope => OAUTH_SCOPES.includes(scope)) : []);
  return tools.filter(tool => {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return false;
    return granted.has(requiredScopeForTool(tool.name));
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}

export function buildAuthorizationHtml({ clientName, scopes, params }) {
  const name = escapeHtml(clientName || 'MCP-клиент');
  const scopeLabels = {
    'studio:read': 'Чтение проектов, сцен, Character DNA, кадров и аудиодорожек',
    'studio:write': 'Создание и изменение проектов, персонажей, анимации, ассетов и аудиомикшера',
    'studio:render': 'Запуск и отмена MP4-рендера, включая микширование звука',
  };
  const scopeMarkup = scopes.map((scope, index) =>
    '<li class="permission"><span class="permission-icon" aria-hidden="true">' +
      (index === 0 ? '◈' : index === 1 ? '✳' : '▶') +
    '</span><span class="permission-copy"><strong>' + escapeHtml(scope) +
    '</strong><small>' + escapeHtml(scopeLabels[scope] ?? scope) +
    '</small></span><span class="permission-check" aria-hidden="true">✓</span></li>'
  ).join('');
  const payload = JSON.stringify({ ...params, client_name: clientName || 'MCP-клиент' });
  const bytes = new TextEncoder().encode(payload);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const loginUrl = 'https://dikijkot965-cpu.github.io/Rim/?rim_mcp_oauth=' + encodeURIComponent(encoded);

  return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#090b16"><title>Безопасное подключение · RIM Studio</title><style>' +
    '*{box-sizing:border-box}html{min-height:100%;background:#090b16}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:32px 18px;background:radial-gradient(ellipse at 12% 8%,#343b8b55 0,transparent 36%),radial-gradient(ellipse at 92% 88%,#4b287455 0,transparent 34%),linear-gradient(145deg,#090b16,#101629 55%,#0b1020);color:#f4f6ff;font:15px/1.55 Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.shell{width:min(100%,560px)}.topline{display:flex;align-items:center;justify-content:space-between;margin:0 4px 16px;color:#a8b2d0;font-size:11px;font-weight:800;letter-spacing:.18em}.secure{display:inline-flex;align-items:center;gap:7px;padding:7px 10px;border:1px solid #5b6b9b66;border-radius:999px;background:#17213a99;color:#cbd5f7;letter-spacing:.04em;font-size:11px}.secure-dot{width:7px;height:7px;border-radius:50%;background:#71dfb2;box-shadow:0 0 12px #71dfb2}.card{position:relative;overflow:hidden;padding:clamp(24px,6vw,42px);border:1px solid #6977a64d;border-radius:26px;background:linear-gradient(155deg,#1a2340f5,#11192cf7 58%,#14162bf5);box-shadow:0 34px 100px #0008,inset 0 1px #ffffff12}.card:before{content:"";position:absolute;inset:0 0 auto;height:2px;background:linear-gradient(90deg,transparent,#9aa9ff,#d6a5ff,transparent)}.brand-row{display:flex;align-items:center;gap:13px;margin-bottom:28px}.mark{width:48px;height:48px;display:grid;place-items:center;border:1px solid #aeb8ff55;border-radius:16px;background:linear-gradient(145deg,#7184ff,#6e55c8);box-shadow:0 8px 26px #6678ff55;color:white;font-size:25px;font-weight:800}.brand{font-size:12px;font-weight:850;letter-spacing:.16em;color:#d9defe}.brand-sub{display:block;margin-top:3px;color:#8f9bbc;font-size:11px;letter-spacing:.04em;font-weight:600}.eyebrow{margin:0 0 9px;color:#a9b5ff;font-size:11px;font-weight:800;letter-spacing:.14em;text-transform:uppercase}h1{margin:0;font-size:clamp(27px,5vw,36px);line-height:1.13;letter-spacing:-.035em;font-weight:780}.intro{margin:14px 0 22px;color:#b8c2dc;font-size:14px;line-height:1.7}.client{color:#fff;font-weight:750}.flow{display:flex;align-items:center;gap:10px;padding:13px 15px;border:1px solid #53648e66;border-radius:14px;background:#0d1528a8;color:#dce4ff;font-size:13px}.flow-icon{width:30px;height:30px;flex:0 0 30px;display:grid;place-items:center;border-radius:10px;background:#6c7df32b;color:#b9c5ff;font-size:16px}.flow strong{display:block;color:#f3f5ff;font-size:13px}.flow small{display:block;color:#9eabc9;font-size:11px;margin-top:1px}.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:26px 0 10px}.section-head h2{margin:0;color:#e8ecff;font-size:14px;font-weight:750}.count{color:#9ba8cb;font-size:11px}.permissions{list-style:none;padding:0;margin:0;border:1px solid #52618a55;border-radius:15px;background:#0c1426a8}.permission{display:flex;align-items:center;gap:12px;padding:13px 14px}.permission+.permission{border-top:1px solid #ffffff0d}.permission-icon{width:34px;height:34px;flex:0 0 34px;display:grid;place-items:center;border-radius:11px;background:#7888f31c;color:#b6c1ff;font-size:17px}.permission-copy{min-width:0;flex:1}.permission-copy strong{display:block;color:#edf0ff;font-size:12px;letter-spacing:.02em}.permission-copy small{display:block;margin-top:2px;color:#98a6c5;font-size:11px;line-height:1.4}.permission-check{width:22px;height:22px;display:grid;place-items:center;border-radius:50%;background:#65d9ad1b;color:#83e5bd;font-size:12px}.cta{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:54px;margin-top:24px;padding:14px 18px;border:1px solid #aab4ff66;border-radius:14px;background:linear-gradient(105deg,#7588ff,#8065d9);box-shadow:0 12px 30px #6576e944;color:#fff;text-decoration:none;text-align:center;font:inherit;font-size:14px;font-weight:800;transition:transform .15s ease,filter .15s ease}.cta:hover{filter:brightness(1.09);transform:translateY(-1px)}.cta:focus-visible{outline:3px solid #d5dcff;outline-offset:3px}.cta-arrow{font-size:18px}.trust{display:flex;align-items:flex-start;gap:10px;margin:18px 2px 0;color:#9eabc8;font-size:11px;line-height:1.6}.trust-icon{color:#83dfbb;font-size:15px}.footer{display:flex;justify-content:space-between;gap:12px;margin:18px 4px 0;color:#7785a7;font-size:10px}.footer span:last-child{text-align:right}@media(max-width:420px){body{padding:18px 12px}.topline{font-size:9px}.card{border-radius:20px}.footer{flex-direction:column}.footer span:last-child{text-align:left}}@media(prefers-reduced-motion:reduce){.cta{transition:none}.cta:hover{transform:none}}' +
    '</style></head><body><main class="shell"><div class="topline"><span>SECURE AUTHORIZATION</span><span class="secure"><i class="secure-dot"></i> Защищённое соединение</span></div><section class="card"><div class="brand-row"><div class="mark" aria-hidden="true">✳</div><div><div class="brand">RIM STUDIO</div><span class="brand-sub">CREATIVE WORKSPACE · MCP ACCESS</span></div></div><p class="eyebrow">OAuth 2.1 · PKCE S256</p><h1>Подключите AI к RIM</h1><p class="intro">Чтобы подключить <span class="client">' + name + '</span>, продолжите в приложении RIM и войдите привычным способом через RIM Auth. После входа вы отдельно подтвердите доступ и выберете разрешения.</p><div class="flow"><span class="flow-icon" aria-hidden="true">↗</span><span><strong>Вход выполняется через RIM Auth</strong><small>Telegram и другие способы, доступные вашему аккаунту</small></span></div><div class="section-head"><h2>Запрашиваемые разрешения</h2><span class="count">' + scopes.length + ' ' + (scopes.length === 1 ? 'разрешение' : 'разрешения') + '</span></div><ul class="permissions">' + scopeMarkup + '</ul><a class="cta" href="' + escapeHtml(loginUrl) + '"><span>Продолжить через RIM Auth</span><span class="cta-arrow" aria-hidden="true">→</span></a><div class="trust"><span class="trust-icon" aria-hidden="true">◆</span><span>Пароль, секретная фраза и токен вашей сессии не передаются Grok. Сессионный токен отправляется только серверу RIM Studio по HTTPS после вашего согласия.</span></div></section><div class="footer"><span>RIM ANIMATION STUDIO</span><span>Доступ можно отозвать в настройках подключённых AI-приложений.</span></div></main></body></html>';
}
