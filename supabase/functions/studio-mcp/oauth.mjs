const TOKEN_BYTES = 32;
export const OAUTH_SCOPES = Object.freeze(['studio:read', 'studio:write', 'studio:render']);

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
]);
const RENDER_TOOLS = new Set([
  'studio_enqueue_scene_render',
  'studio_enqueue_render',
  'studio_cancel_render_job',
]);

export function requiredScopeForTool(name) {
  if (typeof name !== 'string') return 'studio:write';
  if (READ_TOOLS.has(name)) return 'studio:read';
  if (RENDER_TOOLS.has(name)) return 'studio:render';
  return 'studio:write';
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
}

export function buildAuthorizationHtml({ clientName, scopes, params, supabaseUrl, publishableKey, decisionUrl, redirectUri }) {
  const safeJson = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  const scopeLabels = {
    'studio:read': 'Чтение проектов, сцен и персонажей',
    'studio:write': 'Создание и изменение проектов, слоёв и анимации',
    'studio:render': 'Запуск и отмена MP4-рендера',
  };
  const scopeMarkup = scopes.map(scope => '<li><label class="scope-row"><input type="checkbox" name="approved-scope" value="' + escapeHtml(scope) + '" checked><span><b>' + escapeHtml(scope) + '</b><small>' + escapeHtml(scopeLabels[scope] ?? scope) + '</small></span></label></li>').join('');
  const config = safeJson({ params, supabaseUrl, publishableKey, decisionUrl });
  return '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>Подключение RIM Studio</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:22px;background:#080d16;color:#edf2fa;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}.card{width:min(520px,100%);padding:28px;border:1px solid #2d394d;border-radius:20px;background:#111a28;box-shadow:0 24px 80px #0008}.brand{color:#9eafff;font-size:12px;font-weight:800;letter-spacing:.16em}.mark{width:42px;height:42px;border-radius:13px;background:#6577ec;display:grid;place-items:center;font-size:22px;margin-bottom:18px}h1{font-size:25px;line-height:1.2;margin:8px 0 10px}p{color:#aab7ca;margin:8px 0 20px}.client{color:#fff;font-weight:700}.field{display:block;width:100%;margin:12px 0;padding:13px 14px;border:1px solid #3b4960;border-radius:10px;background:#0b1220;color:#fff;font:inherit}.btn{width:100%;padding:13px 15px;border:0;border-radius:10px;background:#7182f3;color:white;font:inherit;font-weight:750;cursor:pointer;margin-top:12px}.btn.secondary{background:#26354b;border:1px solid #43536c}.muted{color:#9aa9be;font-size:13px}.error{color:#ff9b9b;min-height:24px}.scopes{padding:0;list-style:none}.scopes li{padding:11px 0;border-bottom:1px solid #263348}.scope-row{display:flex;gap:12px;align-items:flex-start;width:100%;cursor:pointer}.scope-row input{width:18px;height:18px;flex:none;margin:3px 0 0;accent-color:#7182f3}.scope-row small{display:block;color:#aab7ca;margin-top:3px}.hidden{display:none}.row{display:flex;gap:10px}.row button{flex:1}.footer{margin-top:22px;padding-top:16px;border-top:1px solid #263348;color:#8493aa;font-size:12px}</style></head><body><main class="card"><div class="mark">✳</div><div class="brand">RIM ANIMATION STUDIO</div><section id="login"><h1>Вход в RIM</h1><p>Чтобы подключить <span class="client">' + escapeHtml(clientName || 'MCP-клиент') + '</span>, войдите в свой аккаунт RIM Studio. Пароль проверяется непосредственно через RIM Auth.</p><input id="email" class="field" type="email" autocomplete="username" placeholder="Email"><input id="password" class="field" type="password" autocomplete="current-password" placeholder="Пароль"><div class="row"><button id="signin" class="btn">Войти</button><button id="signup" class="btn secondary">Создать аккаунт</button></div><p class="muted">Если включено подтверждение email, сначала подтвердите адрес из письма, затем выполните вход.</p></section><section id="consent" class="hidden"><h1>Разрешить доступ?</h1><p><span class="client">' + escapeHtml(clientName || 'MCP-клиент') + '</span> запрашивает доступ к вашему аккаунту RIM Studio.</p><p id="who" class="muted"></p><p class="muted">Отметьте только те права, которые хотите выдать. Неотмеченные права не попадут в OAuth-токен.</p><p class="muted">Адрес возврата: <strong>' + escapeHtml(redirectUri || '') + '</strong></p><ul class="scopes">' + scopeMarkup + '</ul><button id="approve" class="btn">Разрешить и подключить</button><button id="deny" class="btn secondary">Отказать</button></section><p id="error" class="error" role="status"></p><div class="footer">Доступ привязывается к вашему аккаунту. Позже его можно отозвать в RIM Studio → Cloud Sync → «Подключённые AI-приложения».</div></main><script>const cfg=' + config + ';let session=null;const $=id=>document.getElementById(id);function message(text){$("error").textContent=text||""}function showConsent(){ $("login").classList.add("hidden");$("consent").classList.remove("hidden");$("who").textContent="Вы вошли как "+(session.user?.email||"пользователь RIM");message("");}async function auth(mode){message("");const email=$("email").value.trim(),password=$("password").value;if(!email||!password){message("Введите email и пароль.");return}for(const id of ["signin","signup"])$(id).disabled=true;try{const path=mode==="signup"?"/auth/v1/signup":"/auth/v1/token?grant_type=password";const response=await fetch(cfg.supabaseUrl.replace(/\\/$/,"")+path,{method:"POST",headers:{apikey:cfg.publishableKey,"content-type":"application/json"},body:JSON.stringify({email,password})});const data=await response.json();if(!response.ok)throw new Error(data.msg||data.message||data.error_description||"RIM Auth отклонил вход");if(typeof data.access_token!=="string"){message("Аккаунт создан. Подтвердите email по письму и войдите.");return}session=data;showConsent()}catch(error){message(error.message||String(error))}finally{for(const id of ["signin","signup"])$(id).disabled=false}}async function decide(approve){message("");$("approve").disabled=true;$("deny").disabled=true;try{const approvedScope=approve?[...document.querySelectorAll(`input[name="approved-scope"]:checked`)].map(input=>input.value).join(" "):"";if(approve&&!approvedScope){message("Выберите хотя бы одно разрешение или нажмите «Отказать».");$("approve").disabled=false;$("deny").disabled=false;return}const response=await fetch(cfg.decisionUrl,{method:"POST",headers:{authorization:"Bearer "+(session?.access_token||""),"content-type":"application/json"},body:JSON.stringify({...cfg.params,approve,approved_scope:approvedScope})});const data=await response.json();if(!response.ok||!data.redirectUrl)throw new Error(data.error||"Не удалось сохранить разрешение");location.assign(data.redirectUrl)}catch(error){message(error.message||String(error));$("approve").disabled=false;$("deny").disabled=false}}$("signin").addEventListener("click",()=>auth("password"));$("signup").addEventListener("click",()=>auth("signup"));$("approve").addEventListener("click",()=>decide(true));$("deny").addEventListener("click",()=>decide(false));$("password").addEventListener("keydown",event=>{if(event.key==="Enter")auth("password")});</script></body></html>';
}
