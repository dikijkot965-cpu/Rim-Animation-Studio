import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { RimProject } from '../core/types';
import { projectSchema } from '../core/projectSchema';
import { listAssets, loadAsset, restoreAssets } from '../storage/projectStore';
import { createCloudProjectSync } from '../storage/cloudProjectSync.mjs';
import { createSupabaseProjectTransport } from '../storage/supabaseProjectTransport.mjs';
import { DistributedRenderPanel } from './DistributedRenderPanel';
import { beginRimStudioOAuth, callRimStudioTool, clearRimStudioOAuthSession, completeRimStudioOAuth, readRimStudioOAuthSession, revokeRimStudioOAuthSession } from '../storage/rimStudioOAuth.mjs';

type Props = { project: RimProject; onLoadProject: (project: RimProject) => void; onClose?: () => void };
type OAuthConnection = { id: string; clientName: string; scope: string; createdAt: string; lastUsedAt: string | null; accessExpiresAt: string; refreshExpiresAt: string };
const MCP_ENDPOINT = 'https://rim-studio-mcp-oauth.dikijkot965.workers.dev/mcp';
const SUPABASE_URL = 'https://rmfjdzlybnuxywnqhcaj.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_SedZKtuQpklpAAYanh_1HA_HN-JgVQc';
const SESSION_KEY = 'rim.studio.auth.session.v1';
const panel: CSSProperties = { width: 'min(920px, calc(100vw - 32px))', margin: '0 auto', padding: 0, border: '1px solid #303747', borderRadius: 20, background: '#111722', color: '#edf2fa', boxShadow: '0 28px 90px rgba(0,0,0,.55)', overflow: 'hidden' };
const field: CSSProperties = { width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '13px 14px', borderRadius: 10, border: '1px solid #364153', background: '#0d131e', color: '#f4f7fb', font: 'inherit', outlineColor: '#8b9cf5' };
const action: CSSProperties = { padding: '11px 15px', borderRadius: 10, border: '1px solid #45516a', background: '#202b3d', color: '#f4f7fb', cursor: 'pointer', fontWeight: 650 };
const primary: CSSProperties = { ...action, background: 'linear-gradient(135deg,#7c8cf4,#5969d9)', borderColor: '#7c8cf4', color: '#fff' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function tokenExpiry(token: string): number | null {
  try {
    const part = token.trim().split('.')[1];
    if (!part) return null;
    const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch { return null; }
}

function authenticatedUserId(token: string): string {
  const parts = token.trim().split('.');
  if (parts.length !== 3) throw new Error('Нужен действующий JWT access token Supabase.');
  let payload: Record<string, unknown>;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')));
  } catch { throw new Error('JWT access token имеет неверный формат.'); }
  if (payload.role !== 'authenticated' || typeof payload.sub !== 'string' || !UUID.test(payload.sub)) {
    throw new Error('Разрешён только пользовательский JWT с role=authenticated. Service role key здесь запрещён.');
  }
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) throw new Error('JWT access token истёк. Получите новый токен в Supabase Auth.');
  return payload.sub;
}

export function CloudSyncPanel({ project, onLoadProject, onClose }: Props) {
  const supabaseUrl = SUPABASE_URL;
  const anonKey = SUPABASE_PUBLISHABLE_KEY;
  const [accessToken, setAccessToken] = useState(() => { try { return JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null')?.accessToken ?? ''; } catch { return ''; } });
  const [refreshToken, setRefreshToken] = useState(() => { try { return JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null')?.refreshToken ?? ''; } catch { return ''; } });
  const [accountEmail, setAccountEmail] = useState(() => { try { return JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null')?.email ?? ''; } catch { return ''; } });
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [oauthConnections, setOAuthConnections] = useState<OAuthConnection[]>([]);
  const [connectionsBusy, setConnectionsBusy] = useState(false);
  const [remoteRevision, setRemoteRevision] = useState<string | null>(null);
  const [revisionKnown, setRevisionKnown] = useState(false);
  const [status, setStatus] = useState('Для проектов, созданных через MCP, войдите через RIM ID. Email/пароль ниже — отдельная legacy-сессия Cloud Sync.');
  const [rimSession, setRimSession] = useState(() => readRimStudioOAuthSession());
  const [rimProjects, setRimProjects] = useState<{ name: string; revision_id: string; updated_at: string }[]>([]);
  const [rimProjectsBusy, setRimProjectsBusy] = useState(false);
  const [rimAuthBusy, setRimAuthBusy] = useState(false);
  const filename = `${project.id}.rimanim`;
  useEffect(() => {
    let active = true;
    void completeRimStudioOAuth().then(session => {
      if (active && session) { setRimSession(session); setStatus('Вход через RIM ID выполнен. Загружаю проекты, созданные через MCP.'); }
    }).catch(error => {
      if (active) setStatus('Вход через RIM ID не завершён: ' + (error instanceof Error ? error.message : String(error)));
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!rimSession) { setRimProjects([]); return; }
    let active = true;
    setRimProjectsBusy(true);
    void callRimStudioTool('studio_list_projects').then(value => {
      if (!Array.isArray(value)) throw new Error('Сервер вернул некорректный список проектов.');
      const projects = value.filter(item => item && typeof item.name === 'string' && typeof item.revision_id === 'string');
      if (active) setRimProjects(projects);
    }).catch(error => {
      if (active) setStatus('Не удалось загрузить MCP-проекты: ' + (error instanceof Error ? error.message : String(error)));
    }).finally(() => { if (active) setRimProjectsBusy(false); });
    return () => { active = false; };
  }, [rimSession?.clientId]);
  const configured = !!accessToken.trim();
  useEffect(() => {
    try {
      if (accessToken && refreshToken) localStorage.setItem(SESSION_KEY, JSON.stringify({ accessToken, refreshToken, email: accountEmail }));
      else localStorage.removeItem(SESSION_KEY);
    } catch { setStatus('Не удалось сохранить сессию в памяти браузера. Разрешите локальное хранилище для RIM Studio.'); }
  }, [accessToken, refreshToken, accountEmail]);
  useEffect(() => {
    if (!accessToken) return;
    const expiresAt = tokenExpiry(accessToken);
    if (!expiresAt || (expiresAt <= Date.now() && !refreshToken)) {
      setAccessToken(''); setRefreshToken('');
      setStatus('Срок сессии истёк. Войдите в аккаунт повторно.');
    }
    // If an access token expired while a refresh token is still present,
    // the refresh effect below renews the session instead of dropping it.
  }, []);
  useEffect(() => { setRemoteRevision(null); setRevisionKnown(false); }, [supabaseUrl, anonKey, accessToken]);
  useEffect(() => {
    if (!accessToken) { setOAuthConnections([]); return; }
    const controller = new AbortController();
    let active = true;
    setConnectionsBusy(true);
    void fetch(MCP_ENDPOINT + '/oauth/connections', { headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' }, signal: controller.signal })
      .then(async response => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(String(payload.error_description ?? payload.error ?? 'Не удалось получить список подключений.'));
        if (active) setOAuthConnections(Array.isArray(payload.connections) ? payload.connections : []);
      })
      .catch(error => { if (active && !controller.signal.aborted) setStatus('Не удалось загрузить список AI-подключений: ' + (error instanceof Error ? error.message : String(error))); })
      .finally(() => { if (active) setConnectionsBusy(false); });
    return () => { active = false; controller.abort(); };
  }, [accessToken]);
  useEffect(() => {
    if (!accessToken || !refreshToken || !supabaseUrl.trim() || !anonKey.trim()) return;
    const expiresAt = tokenExpiry(accessToken);
    if (!expiresAt) return;
    const delay = Math.max(1000, expiresAt - Date.now() - 60_000);
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(supabaseUrl.trim().replace(/\/$/, '') + '/auth/v1/token?grant_type=refresh_token', {
          method: 'POST',
          headers: { apikey: anonKey.trim(), 'content-type': 'application/json' },
          body: JSON.stringify({ refresh_token: refreshToken }),
          signal: controller.signal,
        });
        const result = await response.json().catch(() => ({}));
        if (!active) return;
        if (!response.ok || typeof result.access_token !== 'string' || typeof result.refresh_token !== 'string') {
          throw new Error(String(result.msg ?? result.message ?? 'Supabase session refresh failed'));
        }
        authenticatedUserId(result.access_token);
        setAccessToken(result.access_token);
        setRefreshToken(result.refresh_token);
      } catch {
        if (!active) return;
        setAccessToken('');
        setRefreshToken('');
        setStatus('Сессия истекла или не может быть обновлена. Выполните вход повторно.');
      }
    }, delay);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [accessToken, refreshToken, supabaseUrl, anonKey]);
  const connection = useMemo(() => {
    if (!configured) return null;
    try {
      const userId = authenticatedUserId(accessToken);
      const transport = createSupabaseProjectTransport({ supabaseUrl: supabaseUrl.trim(), anonKey: anonKey.trim(), accessToken: accessToken.trim(), userId });
      return { transport, sync: createCloudProjectSync({ transport }) };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }, [supabaseUrl, anonKey, accessToken, configured]);

  const mcpEndpoint = MCP_ENDPOINT;
  const copyMcpEndpoint = async () => {
    try { await navigator.clipboard.writeText(mcpEndpoint); setStatus('Адрес RIM Studio MCP скопирован. Вставьте его в поле Server URL в Grok.'); }
    catch { setStatus('Не удалось скопировать адрес. Выделите URL сервера и скопируйте вручную.'); }
  };
  const refreshOAuthConnections = async () => {
    if (!accessToken || connectionsBusy) return;
    setConnectionsBusy(true);
    try {
      const response = await fetch(mcpEndpoint + '/oauth/connections', { headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' } });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(String(payload.error_description ?? payload.error ?? 'Не удалось получить список подключений.'));
      setOAuthConnections(Array.isArray(payload.connections) ? payload.connections : []);
      setStatus('Список подключённых AI-приложений обновлён.');
    } catch (error) { setStatus('Не удалось обновить подключения: ' + (error instanceof Error ? error.message : String(error))); }
    finally { setConnectionsBusy(false); }
  };
  const revokeOAuthConnection = async (connection: OAuthConnection) => {
    if (!accessToken || connectionsBusy) return;
    if (!window.confirm('Отозвать доступ приложения «' + connection.clientName + '» к аккаунту RIM Studio?')) return;
    setConnectionsBusy(true);
    try {
      const response = await fetch(mcpEndpoint + '/oauth/connections/' + encodeURIComponent(connection.id), {
        method: 'DELETE', headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' },
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || payload.revoked !== true) throw new Error(String(payload.error_description ?? payload.error ?? 'Сервер не подтвердил отзыв доступа.'));
      setOAuthConnections(current => current.filter(item => item.id !== connection.id));
      setStatus('Доступ приложения «' + connection.clientName + '» отозван. Его токены больше не принимаются.');
    } catch (error) { setStatus('Не удалось отозвать доступ: ' + (error instanceof Error ? error.message : String(error))); }
    finally { setConnectionsBusy(false); }
  };

  const checkMcpOAuth = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch('https://rim-studio-mcp-oauth.dikijkot965.workers.dev/.well-known/oauth-authorization-server/mcp', { headers: { accept: 'application/json' } });
      const metadata = await response.json().catch(() => ({}));
      if (!response.ok || metadata.code_challenge_methods_supported?.includes('S256') !== true ||
          typeof metadata.authorization_endpoint !== 'string' || typeof metadata.token_endpoint !== 'string' ||
          typeof metadata.registration_endpoint !== 'string') {
        throw new Error('OAuth discovery не опубликован или сервер ещё не обновлён.');
      }
      setStatus('OAuth 2.1 обнаружен: PKCE S256, Dynamic Client Registration и refresh tokens доступны. Сервер готов к автоматическому подключению.');
    } catch (error) {
      setStatus('Проверка OAuth не пройдена: ' + (error instanceof Error ? error.message : String(error)));
    } finally { setBusy(false); }
  };
  const authenticate = async (mode: 'password' | 'signup') => {
    if (busy) return;
    setBusy(true);
    try {
      const base = supabaseUrl.trim().replace(/\/$/, '');
      if (!/^https:\/\//i.test(base) || !anonKey.trim()) throw new Error('Укажите HTTPS URL Supabase и публичный ключ.');
      if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) throw new Error('Укажите корректный email.');
      if (password.length < 6) throw new Error('Пароль должен содержать не менее 6 символов.');
      const endpoint = mode === 'signup' ? '/auth/v1/signup' : '/auth/v1/token?grant_type=password';
      const response = await fetch(base + endpoint, {
        method: 'POST',
        headers: { apikey: anonKey.trim(), 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), password }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(String(result.msg ?? result.message ?? result.error_description ?? result.error ?? 'Supabase Auth отклонил запрос.'));
      if (typeof result.access_token !== 'string') {
        setPassword('');
        setAuthMode('login');
        setStatus('Аккаунт создан. Проверьте почту и подтвердите адрес, затем войдите.');
        return;
      }
      authenticatedUserId(result.access_token);
      setAccessToken(result.access_token);
      setRefreshToken(typeof result.refresh_token === 'string' ? result.refresh_token : '');
      setAccountEmail(email.trim());
      setPassword('');
      setStatus(mode === 'signup' ? 'Регистрация завершена, пользовательская сессия активна.' : 'Вход выполнен. Пользовательская сессия активна.');
    } catch (error) {
      setStatus('Авторизация не выполнена: ' + (error instanceof Error ? error.message : String(error)));
    } finally { setBusy(false); }
  };

  const signOut = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (accessToken && supabaseUrl.trim() && anonKey.trim()) {
        await fetch(supabaseUrl.trim().replace(/\/$/, '') + '/auth/v1/logout', {
          method: 'POST',
          headers: { apikey: anonKey.trim(), authorization: 'Bearer ' + accessToken },
        }).catch(() => undefined);
      }
    } finally {
      setAccessToken('');
      setRefreshToken('');
      setOAuthConnections([]);
      setConnectionsBusy(false);
      setAccountEmail('');
      setRemoteRevision(null);
      setRevisionKnown(false);
      setStatus('Сессия очищена из памяти интерфейса.');
      setBusy(false);
    }
  };

  const connectRimId = async () => {
    if (rimAuthBusy) return;
    setRimAuthBusy(true);
    try {
      await beginRimStudioOAuth();
      setStatus('Открываю защищённый вход RIM ID…');
    } catch (error) {
      setStatus('Не удалось начать вход через RIM ID: ' + (error instanceof Error ? error.message : String(error)));
      setRimAuthBusy(false);
    }
  };
  const disconnectRimId = () => {
    setRimSession(null);
    setRimProjects([]);
    setStatus('Завершаю RIM ID-сессию и отзываю токен на сервере…');
    void revokeRimStudioOAuthSession().then(() => {
      setStatus('Сессия RIM ID завершена, refresh token отозван. Локальные проекты не затронуты.');
    }).catch(error => {
      setStatus('Локальная сессия завершена, но серверный отзыв токена не подтверждён: ' + (error instanceof Error ? error.message : String(error)));
    });
  };
  const refreshRimProjects = async () => {
    if (!rimSession || rimProjectsBusy) return;
    setRimProjectsBusy(true);
    try {
      const value = await callRimStudioTool('studio_list_projects');
      if (!Array.isArray(value)) throw new Error('Сервер вернул некорректный список проектов.');
      setRimProjects(value.filter(item => item && typeof item.name === 'string' && typeof item.revision_id === 'string'));
      setStatus('Список проектов RIM ID обновлён.');
    } catch (error) {
      setStatus('Не удалось обновить MCP-проекты: ' + (error instanceof Error ? error.message : String(error)));
    } finally { setRimProjectsBusy(false); }
  };
  const openRimProject = async (name: string) => {
    if (!rimSession || busy) return;
    setBusy(true);
    try {
      const result = await callRimStudioTool('studio_read_project', { name });
      const parsed = projectSchema.safeParse(result?.project);
      if (!parsed.success) throw new Error('Проект не прошёл проверку схемы .rimanim.');
      onLoadProject(parsed.data);
      setStatus('Проект «' + name + '» загружен из пространства RIM ID. SHA-256: ' + String(result.sha256 ?? 'не указан'));
      onClose?.();
    } catch (error) {
      setStatus('Не удалось открыть проект «' + name + '»: ' + (error instanceof Error ? error.message : String(error)));
    } finally { setBusy(false); }
  };

  const check = async () => {
    if (busy) return;
    if (!connection) { setStatus('Заполните все поля подключения.'); return; }
    if ('error' in connection) { setStatus(String(connection.error ?? 'Ошибка конфигурации Supabase')); return; }
    setBusy(true);
    try {
      const revision = await connection.transport.getRevision(filename);
      setRemoteRevision(revision?.revision ?? null); setRevisionKnown(true);
      setStatus(revision ? `Соединение подтверждено. Облачная ревизия: ${revision.revision}` : 'Соединение подтверждено. Облачной копии этого проекта пока нет.');
    } catch (error) { setStatus(`Проверка не пройдена: ${error instanceof Error ? error.message : String(error)}`); }
    finally { setBusy(false); }
  };

  const push = async () => {
    if (busy) return;
    if (!connection || 'error' in connection) { setStatus(connection && 'error' in connection ? String(connection.error ?? 'Ошибка конфигурации Supabase') : 'Заполните поля подключения.'); return; }
    setBusy(true);
    try {
      if (!revisionKnown) {
        const current = await connection.transport.getRevision(filename);
        setRemoteRevision(current?.revision ?? null); setRevisionKnown(true);
        if (current) throw new Error('Найдена существующая облачная версия. Проверьте соединение и повторите отправку, чтобы подтвердить ожидаемую ревизию.');
      }
      const bytes = new TextEncoder().encode(JSON.stringify(project));
      const referencedIds = [...new Set(project.characters.flatMap(character => character.referenceAssetIds ?? []))];
      const availableAssets = new Map((await listAssets()).map(asset => [asset.id, asset]));
      const cloudAssets = [];
      let assetBytes = 0;
      for (const id of referencedIds) {
        const info = availableAssets.get(id);
        const stored = await loadAsset(id);
        if (!info || !stored) throw new Error('Не найден локальный файл ресурса ' + id + '. Синхронизация остановлена, чтобы не потерять связь с персонажем.');
        const bytes = new Uint8Array(await stored.blob.arrayBuffer());
        assetBytes += bytes.byteLength;
        if (assetBytes > 256 * 1024 * 1024) throw new Error('Ресурсы проекта превышают облачный лимит передачи 256 MiB.');
        cloudAssets.push({ id: stored.id, name: stored.name, type: stored.type, bytes });
      }
      const result = await connection.sync.push(filename, bytes, remoteRevision, cloudAssets);
      if (result.status !== 'synced') throw new Error('Облачная ревизия изменилась после последней проверки. Повторно проверьте соединение перед отправкой.');
      setRemoteRevision(result.revision); setRevisionKnown(true);
      setStatus(`Загружено в Supabase. Ревизия ${result.revision}; SHA-256 ${result.sha256.slice(0, 16)}…`);
    } catch (error) { setStatus(`Загрузка не выполнена: ${error instanceof Error ? error.message : String(error)}`); }
    finally { setBusy(false); }
  };

  const pull = async () => {
    if (busy) return;
    if (!connection || 'error' in connection) { setStatus(connection && 'error' in connection ? String(connection.error ?? 'Ошибка конфигурации Supabase') : 'Заполните поля подключения.'); return; }
    if (!window.confirm('Заменить открытый проект версией из Supabase? Текущую локальную версию предварительно сохраните, если она нужна.')) return;
    setBusy(true);
    try {
      const result = await connection.sync.pull(filename);
      if (result.status !== 'downloaded') throw new Error('Удалённый проект не удалось получить.');
      const parsed = projectSchema.safeParse(JSON.parse(new TextDecoder().decode(result.bytes)));
      if (!parsed.success) throw new Error('Облачный файл не прошёл проверку схемы проекта.');
      if (parsed.data.id !== project.id) throw new Error('ID облачного проекта не совпадает с открытым проектом.');
      await restoreAssets(result.assets ?? []);
      onLoadProject(parsed.data);
      setRemoteRevision(result.revision); setRevisionKnown(true);
      setStatus(`Проект загружен из Supabase. Ревизия ${result.revision}; SHA-256 проверен.`);
    } catch (error) { setStatus(`Загрузка из облака не выполнена: ${error instanceof Error ? error.message : String(error)}`); }
    finally { setBusy(false); }
  };

  return <section className="rim-account-card" style={panel} aria-label="Аккаунт RIM Studio и подключение AI">
    <header className="rim-account-head">
      <div className="rim-account-brand"><div className="rim-account-mark">R</div><div><span className="rim-eyebrow">RIM STUDIO · ACCOUNT</span><h2>Аккаунт и AI-подключения</h2><p>Облачные проекты, безопасный доступ Grok и производственный рендеринг</p></div></div>
      <button className="rim-close" type="button" onClick={onClose} aria-label="Закрыть">×</button>
    </header>
    <div className="rim-account-body">
      <div className="rim-mcp-card" style={{ marginBottom: 16 }}>
        <div className="rim-mcp-title"><div className="rim-mcp-icon">✳</div><div><span className="rim-eyebrow">RIM ID · MCP PROJECTS</span><h3>Проекты, созданные нейросетью</h3><p>Этот вход использует тот же RIM ID, которым авторизуется MCP. Он открывает проекты из того же пространства владельца, без отдельной учётной записи Studio.</p></div><span className="rim-live-pill">RIM ID</span></div>
        {!rimSession ? <button style={primary} type="button" onClick={connectRimId} disabled={rimAuthBusy}>{rimAuthBusy ? 'Открываю вход…' : 'Войти через RIM ID'}</button> : <>
          <div className="rim-account-user" style={{ marginTop: 12 }}><div className="rim-user-avatar">R</div><div><span className="rim-eyebrow">RIM ID CONNECTED</span><b>Единая учётная запись RIM</b><small>Доступ только на чтение · studio:read</small></div><button style={action} type="button" onClick={disconnectRimId}>Выйти</button></div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginTop: 14 }}><b>Облачные MCP-проекты ({rimProjects.length})</b><button style={action} type="button" onClick={refreshRimProjects} disabled={rimProjectsBusy}>{rimProjectsBusy ? 'Обновление…' : 'Обновить'}</button></div>
          {rimProjectsBusy && rimProjects.length === 0 ? <p style={{ color: '#aab4c4' }}>Загружаю список проектов…</p> : rimProjects.length === 0 ? <p style={{ color: '#aab4c4' }}>В пространстве RIM ID пока нет сохранённых MCP-проектов.</p> : <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
            {rimProjects.map(item => <div key={item.name} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: 11, border: '1px solid #364153', borderRadius: 10, background: '#0d131e' }}>
              <div style={{ minWidth: 0, flex: '1 1 220px' }}><b style={{ display: 'block', overflowWrap: 'anywhere' }}>{item.name}</b><small style={{ color: '#8793a7' }}>Изменён: {item.updated_at ? new Date(item.updated_at).toLocaleString() : 'дата неизвестна'}</small></div>
              <button style={primary} type="button" onClick={() => void openRimProject(item.name)} disabled={busy}>Открыть в редакторе</button>
            </div>)}
          </div>}
        </>}
      </div>
      {!configured ? <div className="rim-auth-layout">
        <div className="rim-auth-copy"><span className="rim-eyebrow">YOUR CREATIVE WORKSPACE</span><h3>{authMode === 'signup' ? 'Создайте свой аккаунт' : 'С возвращением'}</h3><p>Отдельный legacy-вход Supabase для старой синхронизации. Для проектов, созданных через MCP с RIM ID, используйте блок выше.</p><div className="rim-auth-benefit"><span>01</span><div><b>Облачные проекты</b><small>Сохранение и восстановление ревизий .rimanim</small></div></div><div className="rim-auth-benefit"><span>02</span><div><b>Персональный MCP</b><small>Grok работает только с вашими проектами</small></div></div><div className="rim-auth-benefit"><span>03</span><div><b>История и контроль</b><small>Проверяемые изменения и контроль доступа</small></div></div></div>
        <form className="rim-auth-form" onSubmit={event => { event.preventDefault(); void authenticate(authMode === 'signup' ? 'signup' : 'password'); }}>
          <div className="rim-auth-tabs"><button type="button" className={authMode === 'signup' ? 'active' : ''} onClick={() => setAuthMode('signup')}>Регистрация</button><button type="button" className={authMode === 'login' ? 'active' : ''} onClick={() => setAuthMode('login')}>Вход</button></div>
          <label>Email<input style={field} type="email" value={email} onChange={event => setEmail(event.target.value)} placeholder="you@example.com" autoComplete="email" required/></label>
          <label>Пароль<input style={field} type="password" value={password} onChange={event => setPassword(event.target.value)} placeholder="Не менее 8 символов" autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'} minLength={8} required/></label>
          <button style={primary} type="submit" disabled={busy}>{busy ? 'Подождите…' : authMode === 'signup' ? 'Создать аккаунт' : 'Войти в RIM Studio'}</button>
          <small>Регистрация использует защищённую авторизацию Supabase. Пароль не сохраняется в браузере.</small>
        </form>
      </div> : <div className="rim-account-content">
        <div className="rim-account-user"><div className="rim-user-avatar">{(accountEmail || 'R').slice(0,1).toUpperCase()}</div><div><span className="rim-eyebrow">SIGNED IN</span><b>{accountEmail || 'Аккаунт RIM Studio'}</b><small>Персональная сессия активна · проекты принадлежат этому аккаунту</small></div><button style={action} onClick={signOut} disabled={busy}>Выйти</button></div>
        <div className="rim-section-title"><div><span className="rim-eyebrow">CLOUD WORKSPACE</span><h3>Синхронизация проекта</h3></div><span className="rim-project-chip">{filename}</span></div>
        <div className="rim-action-grid"><button style={action} onClick={check} disabled={busy}>Проверить облако</button><button style={primary} onClick={push} disabled={busy}>Сохранить в облако</button><button style={action} onClick={pull} disabled={busy}>Восстановить из облака</button></div>
        <div className="rim-mcp-card">
          <div className="rim-mcp-title"><div className="rim-mcp-icon">✳</div><div><span className="rim-eyebrow">OAUTH 2.1 · PKCE</span><h3>Подключить Grok автоматически</h3><p>Без персональных Bearer-ключей, ручных HTTP-заголовков и копирования секретов. Grok сам зарегистрирует подключение и откроет безопасный вход в RIM.</p></div><span className="rim-live-pill">OAUTH</span></div>
          <div className="rim-endpoint"><small>MCP SERVER URL · ВСТАВИТЬ В GROK</small><code>{mcpEndpoint}</code></div>
          <div className="rim-mcp-actions"><button style={primary} onClick={copyMcpEndpoint}>Скопировать адрес сервера</button><button style={action} onClick={checkMcpOAuth} disabled={busy}>Проверить OAuth</button><a href="https://grok.com/connectors" target="_blank" rel="noreferrer" className="rim-grok-link">Открыть Grok Connectors ↗</a></div>
          <div className="rim-steps"><div><b>1</b><span>В Grok откройте New Connector → Custom и вставьте URL сервера. Другие заголовки и ключи не добавляйте.</span></div><div><b>2</b><span>Grok автоматически обнаружит OAuth 2.1 и зарегистрирует свой клиент. Откроется защищённая страница входа RIM Studio.</span></div><div><b>3</b><span>Войдите в аккаунт RIM и подтвердите показанные разрешения. После согласия Grok подключится и сможет работать только с вашими проектами.</span></div></div>
          <div className="rim-connected-apps" style={{ marginTop: 16, padding: 14, border: '1px solid #364153', borderRadius: 12, background: '#0d131e' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <div><span className="rim-eyebrow">ACCESS CONTROL</span><h4 style={{ margin: '4px 0 0' }}>Подключённые AI-приложения</h4></div>
              <button style={action} type="button" onClick={refreshOAuthConnections} disabled={connectionsBusy}>{connectionsBusy ? 'Обновление…' : 'Обновить список'}</button>
            </div>
            {oauthConnections.length === 0 ? <p style={{ color: '#aab4c4', margin: '12px 0 2px', fontSize: 13 }}>{connectionsBusy ? 'Загрузка подключений…' : 'Активных OAuth-подключений пока нет.'}</p> : <div style={{ display: 'grid', gap: 9, marginTop: 12 }}>
              {oauthConnections.map(connection => <div key={connection.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', padding: 10, border: '1px solid #2d394b', borderRadius: 10 }}>
                <div style={{ minWidth: 0, flex: '1 1 240px' }}>
                  <b style={{ display: 'block', overflowWrap: 'anywhere' }}>{connection.clientName}</b>
                  <small style={{ display: 'block', color: '#aab4c4', marginTop: 4 }}>Права: {connection.scope.split(' ').map(scope => scope.replace('studio:', '')).join(' · ')}</small>
                  <small style={{ display: 'block', color: '#8793a7', marginTop: 3 }}>Последнее использование: {connection.lastUsedAt ? new Date(connection.lastUsedAt).toLocaleString() : 'ещё не использовалось'}</small>
                  <small style={{ display: 'block', color: '#8793a7', marginTop: 3 }}>Access token до: {new Date(connection.accessExpiresAt).toLocaleString()}</small>
                </div>
                <button style={{ ...action, borderColor: '#80504d', color: '#ffc8c2' }} type="button" onClick={() => void revokeOAuthConnection(connection)} disabled={connectionsBusy}>Отозвать</button>
              </div>)}
            </div>}
          </div>
          <small className="rim-security-note">Доступ выдаётся через PKCE S256. Ключи доступа хранятся на сервере в виде хешей; права разделены на чтение, изменение и MP4-рендер. Подключение можно отозвать здесь или удалить в Grok.</small>
        </div>
        <div className="rim-render-note"><b>FFmpeg Production</b><span>Очередь и серверный рендер доступны после запуска доверенного Render Worker. Это отдельный серверный процесс, а не функция браузера.</span></div>
        <DistributedRenderPanel project={project} supabaseUrl={supabaseUrl} anonKey={anonKey} accessToken={accessToken}/>
      </div>}
      <div className="rim-status" role="status" aria-live="polite">{busy ? 'Выполняется запрос…' : status}</div>
    </div>
  </section>;
}
