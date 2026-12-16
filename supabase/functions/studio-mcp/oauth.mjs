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
  'studio_list_projects',
  'studio_read_project',
  'studio_list_project_revisions',
  'studio_read_scene',
  'studio_validate_video_export',
  'studio_read_character',
  'studio_get_render_job',
  'studio_project_summary',
  'studio_ai_director_plan',
  'studio_quality_repair_plan',
  'studio_list_motion_clips',
  'studio_task_status',
]);
const RENDER_TOOLS = new Set([
  'studio_enqueue_scene_render',
  'studio_enqueue_render',
  'studio_cancel_render_job',
]);

const WRITE_TOOLS = new Set([
  'studio_write_project',
  'studio_restore_project_revision',
  'studio_create_character_dna',
  'studio_update_character_dna',
  'studio_set_character_lock',
  'studio_add_character_to_scene',
  'studio_remove_character_instance',
  'studio_upsert_character_pose_keyframe',
  'studio_upsert_character_transform_keyframe',
  'studio_create_layer',
  'studio_create_drawing_object',
  'studio_update_drawing_object',
  'studio_upsert_object_keyframe',
  'studio_update_layer',
  'studio_upsert_camera_keyframe',
  'studio_delete_drawing_object',
  'studio_save_motion_clip',
  'studio_apply_motion_clip',
  'studio_delete_motion_clip',
  'studio_task_create',
  'studio_task_start_stage',
  'studio_task_complete_stage',
  'studio_task_fail_stage',
  'studio_task_cancel',
]);

export const MCP_TOOL_SCOPE_MAP = Object.freeze(Object.fromEntries([
  ...Array.from(READ_TOOLS, name => [name, 'studio:read']),
  ...Array.from(WRITE_TOOLS, name => [name, 'studio:write']),
  ...Array.from(RENDER_TOOLS, name => [name, 'studio:render']),
]));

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
    'studio:read': ['Чтение проектов', 'Просмотр проектов, сцен, персонажей и истории изменений.'],
    'studio:write': ['Редактирование', 'Создание и изменение проектов, объектов, слоёв и анимации.'],
    'studio:render': ['Рендеринг', 'Запуск и отмена задач экспорта видео.'],
  };
  const scopeMarkup = scopes.map(scope =>
    '<li class="permission"><span class="permission-check" aria-hidden="true">✓</span><span class="permission-copy"><strong>' +
    escapeHtml(scopeLabels[scope]?.[0] ?? scope) + '</strong><small>' +
    escapeHtml(scopeLabels[scope]?.[1] ?? scope) + '</small></span><code>' + escapeHtml(scope) + '</code></li>'
  ).join('');
  const payload = JSON.stringify({ ...params, client_name: clientName || 'MCP-клиент' });
  const bytes = new TextEncoder().encode(payload);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const loginUrl = 'https://dikijkot965-cpu.github.io/Rim/?rim_mcp_oauth=' + encodeURIComponent(encoded);
  const callback = new URL(params.redirect_uri);
  const callbackLabel = callback.host + callback.pathname;

  return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#090d18"><title>Безопасное подключение · RIM Studio</title><style>' +
    '*{box-sizing:border-box}html{min-height:100%;background:#090d18}body{margin:0;min-height:100vh;padding:32px 18px;display:grid;place-items:center;color:#eef2fb;font:15px/1.55 Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:radial-gradient(ellipse at 12% 8%,rgba(82,104,197,.22),transparent 36%),radial-gradient(ellipse at 90% 92%,rgba(191,147,83,.13),transparent 34%),#090d18}.shell{width:min(620px,100%)}.topline{display:flex;align-items:center;justify-content:space-between;margin:0 4px 15px;color:#8592aa;font-size:10px;font-weight:800;letter-spacing:.18em}.secure{display:inline-flex;align-items:center;gap:7px;color:#9ad9c2;letter-spacing:.08em}.secure i{width:7px;height:7px;border-radius:50%;background:#65c7a2;box-shadow:0 0 12px #65c7a2}.card{position:relative;overflow:hidden;padding:clamp(23px,5vw,38px);border:1px solid rgba(151,169,210,.2);border-radius:25px;background:linear-gradient(145deg,rgba(32,43,69,.96),rgba(15,22,37,.98) 58%,rgba(20,25,40,.98));box-shadow:0 28px 90px rgba(0,0,0,.48),inset 0 1px rgba(255,255,255,.045)}.card:before{content:"";position:absolute;inset:0 0 auto;height:2px;background:linear-gradient(90deg,transparent,#8e9df7 24%,#d8b27b 75%,transparent);opacity:.9}.brand-row{display:flex;align-items:center;gap:13px}.mark{width:48px;height:48px;display:grid;place-items:center;border:1px solid rgba(177,190,255,.34);border-radius:15px;background:linear-gradient(145deg,#596bd0,#303d79);color:#fff;font-size:23px;box-shadow:0 9px 24px rgba(67,83,166,.28)}.brand{font-size:11px;font-weight:850;letter-spacing:.2em;color:#c5ceff}.brand small{display:block;margin-top:4px;color:#8492ac;font-size:9px;font-weight:650;letter-spacing:.14em}.eyebrow{margin:27px 0 8px;color:#d9b77f;font-size:10px;font-weight:850;letter-spacing:.17em;text-transform:uppercase}h1{margin:0;color:#f5f6fc;font-size:clamp(27px,6vw,35px);line-height:1.12;letter-spacing:-.045em}.intro{max-width:500px;margin:13px 0 22px;color:#aab7cd;font-size:14px;line-height:1.7}.client-box{display:flex;align-items:center;gap:12px;padding:13px 15px;border:1px solid rgba(132,151,192,.2);border-radius:14px;background:rgba(7,12,23,.32)}.client-icon{width:34px;height:34px;display:grid;place-items:center;flex:none;border-radius:10px;background:#28365c;color:#c8d0ff;font-size:16px}.client-meta{min-width:0}.client-meta small,.client-meta strong{display:block}.client-meta small{color:#8796b0;font-size:10px}.client-meta strong{margin-top:2px;color:#edf1fb;font-size:13px;overflow-wrap:anywhere}.section-heading{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:25px 0 10px}.section-heading h2{margin:0;font-size:13px;font-weight:750}.section-heading span{color:#8593aa;font-size:10px}.permissions{list-style:none;padding:0;margin:0;border-top:1px solid rgba(132,151,192,.16)}.permission{display:flex;align-items:center;gap:12px;padding:13px 2px;border-bottom:1px solid rgba(132,151,192,.16)}.permission-check{width:25px;height:25px;display:grid;place-items:center;flex:none;border:1px solid rgba(103,193,161,.3);border-radius:8px;background:rgba(56,139,112,.14);color:#8fdbbc;font-size:12px}.permission-copy{flex:1;min-width:0}.permission-copy strong,.permission-copy small{display:block}.permission-copy strong{font-size:12px;color:#e8edf8}.permission-copy small{margin-top:3px;color:#8f9db5;font-size:10px;line-height:1.45}.permission code{max-width:42%;overflow-wrap:anywhere;color:#aebcf4;font-size:9px;text-align:right}.callback{display:flex;gap:10px;align-items:flex-start;margin-top:17px;padding:12px 14px;border:1px solid rgba(208,174,119,.2);border-radius:12px;background:rgba(174,130,68,.07)}.callback-icon{color:#d8b47b;font-size:14px}.callback-copy{min-width:0}.callback-copy small{display:block;color:#9b9eaa;font-size:9px;font-weight:750;letter-spacing:.1em;text-transform:uppercase}.callback-copy strong{display:block;margin-top:3px;color:#e8d4b4;font-size:11px;overflow-wrap:anywhere}.cta{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:52px;margin-top:22px;padding:13px 18px;border:1px solid rgba(197,207,255,.34);border-radius:13px;background:linear-gradient(110deg,#7183ef,#596bd2);color:white;text-decoration:none;text-align:center;font-size:13px;font-weight:800;box-shadow:0 12px 28px rgba(74,91,191,.27);transition:transform .16s ease,filter .16s ease}.cta:hover{filter:brightness(1.09);transform:translateY(-1px)}.cta:focus-visible{outline:3px solid #d9b77f;outline-offset:3px}.cta-arrow{font-size:18px}.reassurance{display:flex;gap:9px;align-items:flex-start;margin:13px 2px 0;color:#8998b0;font-size:10px;line-height:1.55}.reassurance span{color:#82cbb0}.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:23px}.step{padding:10px 11px;border:1px solid rgba(132,151,192,.15);border-radius:11px;background:rgba(8,13,24,.24)}.step b{display:block;color:#dce3f3;font-size:10px}.step small{display:block;margin-top:4px;color:#8492a9;font-size:9px;line-height:1.4}.footer{display:flex;justify-content:space-between;gap:14px;margin-top:19px;padding-top:15px;border-top:1px solid rgba(132,151,192,.15);color:#7f8ca3;font-size:10px}.footer strong{color:#aab6cb;font-weight:650}@media(max-width:480px){body{padding:16px 11px}.card{border-radius:19px}.topline{font-size:9px}.permission code{display:none}.steps{grid-template-columns:1fr}.step{display:flex;gap:9px;align-items:center}.step small{margin:0}.footer{flex-direction:column}.intro{font-size:13px}}@media(prefers-reduced-motion:reduce){.cta{transition:none}}' +
    '</style></head><body><main class="shell"><div class="topline"><span>RIM · SECURE AUTHORIZATION</span><span class="secure"><i></i> ЗАЩИЩЁННОЕ СОЕДИНЕНИЕ</span></div><section class="card"><div class="brand-row"><div class="mark" aria-hidden="true">✳</div><div class="brand">RIM ANIMATION STUDIO<small>CREATIVE WORKSPACE · MCP ACCESS</small></div></div><div class="eyebrow">Запрос на подключение</div><h1>Подключите AI к RIM Studio</h1><p class="intro">Войдите в свой аккаунт RIM, чтобы подтвердить подключение. Вы сами контролируете доступ: разрешения ограничены выбранными возможностями и могут быть отозваны в настройках.</p><div class="client-box"><div class="client-icon" aria-hidden="true">◇</div><div class="client-meta"><small>Приложение запрашивает доступ</small><strong>' + name + '</strong></div></div><div class="section-heading"><h2>Запрашиваемые разрешения</h2><span>' + scopes.length + ' ' + (scopes.length === 1 ? 'разрешение' : 'разрешения') + '</span></div><ul class="permissions">' + scopeMarkup + '</ul><div class="callback"><span class="callback-icon" aria-hidden="true">↗</span><div class="callback-copy"><small>Куда вернётся подтверждение</small><strong>' + escapeHtml(callbackLabel) + '</strong></div></div><a class="cta" href="' + escapeHtml(loginUrl) + '"><span>Продолжить через RIM Auth</span><span class="cta-arrow" aria-hidden="true">→</span></a><p class="reassurance"><span aria-hidden="true">●</span><span>Пароль, секретная фраза и токен вашей сессии не передаются Grok. После входа решение о выдаче доступа будет показано отдельно.</span></p><div class="steps"><div class="step"><b>01 · Вход</b><small>Откройте RIM Auth</small></div><div class="step"><b>02 · Проверка</b><small>Просмотрите разрешения</small></div><div class="step"><b>03 · Готово</b><small>Вернитесь в AI-клиент</small></div></div><div class="footer"><span>Доступ можно отозвать в RIM → Cloud Sync.</span><strong>OAuth 2.1 · PKCE S256</strong></div></section></main></body></html>';
}
