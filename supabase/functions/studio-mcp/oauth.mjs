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
  'studio_list_assets',
  'studio_read_asset',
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
  'studio_read_raster_cel',
  'studio_render_frame_readback',
  'studio_pixel_diff',
]);
const RENDER_TOOLS = new Set([
  'studio_enqueue_scene_render',
  'studio_enqueue_render',
  'studio_cancel_render_job',
]);

const WRITE_TOOLS = new Set([
  'studio_write_project',
  'studio_restore_project_revision',
  'studio_register_asset',
  'studio_set_scene_asset',
  'studio_set_character_reference_asset',
  'studio_create_character_dna',
  'studio_update_character_dna',
  'studio_set_character_lock',
  'studio_add_character_to_scene',
  'studio_remove_character_instance',
  'studio_upsert_character_pose_keyframe',
  'studio_upsert_character_transform_keyframe',
  'studio_create_layer',
  'studio_create_drawing_object',
  'studio_create_raster_cel',
  'studio_duplicate_raster_cel',
  'studio_patch_raster_cel',
  'studio_brush_raster_cel',
  'studio_batch_raster_strokes',
  'studio_fill_raster_cel',
  'studio_delete_raster_cel',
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
    'studio:read': 'Чтение проектов, сцен и персонажей',
    'studio:write': 'Создание и изменение проектов, слоёв и анимации',
    'studio:render': 'Запуск и отмена MP4-рендера',
  };
  const scopeMarkup = scopes.map(scope =>
    '<li><strong>' + escapeHtml(scope) + '</strong><small>' + escapeHtml(scopeLabels[scope] ?? scope) + '</small></li>'
  ).join('');
  const payload = JSON.stringify({ ...params, client_name: clientName || 'MCP-клиент' });
  const bytes = new TextEncoder().encode(payload);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  const loginUrl = 'https://dikijkot965-cpu.github.io/Rim/?rim_mcp_oauth=' + encodeURIComponent(encoded);

  return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Подключение RIM Studio</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:22px;background:#080d16;color:#edf2fa;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}.card{width:min(520px,100%);padding:28px;border:1px solid #2d394d;border-radius:20px;background:#111a28;box-shadow:0 24px 80px #0008}.brand{color:#9eafff;font-size:12px;font-weight:800;letter-spacing:.16em}.mark{width:42px;height:42px;border-radius:13px;background:#6577ec;display:grid;place-items:center;font-size:22px;margin-bottom:18px}h1{font-size:25px;line-height:1.2;margin:8px 0 10px}p{color:#aab7ca;margin:8px 0 20px}.client{color:#fff;font-weight:700}.scopes{padding:0;list-style:none;margin:18px 0}.scopes li{padding:11px 0;border-bottom:1px solid #263348}.scopes small{display:block;color:#aab7ca;margin-top:3px}.btn{display:block;width:100%;padding:14px 15px;border:0;border-radius:10px;background:#7182f3;color:white;text-decoration:none;text-align:center;font:inherit;font-weight:750;margin-top:20px}.muted{color:#9aa9be;font-size:13px}.footer{margin-top:22px;padding-top:16px;border-top:1px solid #263348;color:#8493aa;font-size:12px}</style></head><body><main class="card"><div class="mark">✳</div><div class="brand">RIM ANIMATION STUDIO</div><h1>Вход через RIM</h1><p>Чтобы подключить <span class="client">' + name + '</span>, перейдите в приложение RIM и войдите привычным способом через RIM Auth. Поддерживаются доступные в вашем аккаунте способы входа, включая Telegram и секретную фразу.</p><p class="muted">После входа подтверждение доступа появится внутри RIM. Пароль, секретная фраза и токен вашей сессии не передаются Grok.</p><h2>Запрашиваемые разрешения</h2><ul class="scopes">' + scopeMarkup + '</ul><a class="btn" href="' + escapeHtml(loginUrl) + '">Продолжить через RIM Auth</a><p class="muted">Если вы уже вошли в RIM на этом устройстве, подтверждение подключения откроется автоматически.</p><div class="footer">Доступ можно отозвать в RIM → Cloud Sync → «Подключённые AI-приложения».</div></main></body></html>';
}
