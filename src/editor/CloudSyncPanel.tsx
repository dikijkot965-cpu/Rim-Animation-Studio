import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { RimProject } from '../core/types';
import { projectSchema } from '../core/projectSchema';
import { listAssets, loadAsset, restoreAssets } from '../storage/projectStore';
import { createCloudProjectSync } from '../storage/cloudProjectSync.mjs';
import { createSupabaseProjectTransport } from '../storage/supabaseProjectTransport.mjs';
import { DistributedRenderPanel } from './DistributedRenderPanel';

type McpTokenRecord = { id: string; label: string; created_at: string; last_used_at: string | null; revoked_at: string | null };
type Props = { project: RimProject; onLoadProject: (project: RimProject) => void; onClose?: () => void };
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
  const [mcpToken, setMcpToken] = useState('');
  const [mcpTokenId, setMcpTokenId] = useState('');
  const [mcpTokenRecords, setMcpTokenRecords] = useState<McpTokenRecord[]>([]);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [remoteRevision, setRemoteRevision] = useState<string | null>(null);
  const [revisionKnown, setRevisionKnown] = useState(false);
  const [status, setStatus] = useState('Создайте аккаунт RIM Studio или войдите. Затем выпустите персональный ключ для Grok.');
  const filename = `${project.id}.rimanim`;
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

  const mcpEndpoint = (supabaseUrl.endsWith('/') ? supabaseUrl.slice(0, -1) : supabaseUrl) + '/functions/v1/studio-mcp';
  const loadMcpTokens = async (sessionToken = accessToken) => {
    if (!sessionToken) { setMcpTokenRecords([]); return; }
    try {
      const response = await fetch(mcpEndpoint + '/tokens', { method: 'GET', headers: { apikey: anonKey, authorization: 'Bearer ' + sessionToken } });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !Array.isArray(result.tokens)) throw new Error(result.error ?? 'Не удалось получить список MCP-ключей.');
      setMcpTokenRecords(result.tokens as McpTokenRecord[]);
    } catch (error) {
      setStatus('Не удалось загрузить список MCP-ключей: ' + (error instanceof Error ? error.message : String(error)));
    }
  };
  useEffect(() => { if (accessToken) void loadMcpTokens(accessToken); else setMcpTokenRecords([]); }, [accessToken]);

  const createMcpToken = async () => {
    if (busy || !accessToken) return;
    setBusy(true);
    try {
      const response = await fetch(mcpEndpoint + '/tokens', {
        method: 'POST',
        headers: { apikey: anonKey, authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Grok' }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || typeof result.token !== 'string' || typeof result.credential?.id !== 'string') throw new Error(result.error ?? 'Не удалось создать MCP-ключ.');
      setMcpToken(result.token);
      setMcpTokenId(result.credential.id);
      setMcpTokenRecords(current => [result.credential as McpTokenRecord, ...current]);
      setStatus('Создан персональный ключ Grok. Он показан только сейчас; скопируйте его и сохраните в Grok Connectors. В базе хранится только SHA-256 хеш.');
    } catch (error) {
      setStatus('Создание MCP-ключа не выполнено: ' + (error instanceof Error ? error.message : String(error)));
    } finally { setBusy(false); }
  };

  const revokeMcpToken = async (id: string) => {
    if (busy || !accessToken || !id) return;
    setBusy(true);
    try {
      const response = await fetch(mcpEndpoint + '/tokens/' + encodeURIComponent(id), {
        method: 'DELETE', headers: { apikey: anonKey, authorization: 'Bearer ' + accessToken },
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.revoked !== true) throw new Error(result.error ?? 'Не удалось отозвать ключ.');
      setMcpTokenRecords(current => current.filter(item => item.id !== id));
      if (mcpTokenId === id) { setMcpToken(''); setMcpTokenId(''); }
      setStatus('MCP-ключ отозван. Grok больше не сможет авторизоваться этим ключом.');
    } catch (error) {
      setStatus('Отзыв MCP-ключа не выполнен: ' + (error instanceof Error ? error.message : String(error)));
    } finally { setBusy(false); }
  };

  const copyMcpToken = async () => {
    if (!mcpToken) { setStatus('Сначала создайте новый MCP-ключ. Старые ключи нельзя восстановить — создайте новый.'); return; }
    try { await navigator.clipboard.writeText(mcpToken); setStatus('Персональный Bearer token скопирован. Вставьте его в Authentication Grok Connector.'); }
    catch { setStatus('Не удалось скопировать ключ. Проверьте разрешение браузера на буфер обмена.'); }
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
      setAccountEmail('');
      setMcpToken(''); setMcpTokenId(''); setMcpTokenRecords([]);
      setRemoteRevision(null);
      setRevisionKnown(false);
      setStatus('Сессия очищена из памяти интерфейса.');
      setBusy(false);
    }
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

  const checkMcp = async () => {
    if (busy) return;
    if (!configured) { setStatus('Сначала войдите в аккаунт RIM Studio.'); return; }
    if (!mcpToken) { setStatus('Сначала создайте персональный ключ Grok — он не истекает и может быть отозван в любой момент.'); return; }
    setBusy(true);
    try {
      const endpoint = mcpEndpoint;
      const headers = { apikey: anonKey, authorization: 'Bearer ' + mcpToken, 'content-type': 'application/json' };
      const initializeResponse = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'rim-studio-onboarding', version: '1.0.0' } } }) });
      const initialized = await initializeResponse.json().catch(() => ({}));
      if (!initializeResponse.ok || !initialized.result?.serverInfo) throw new Error('MCP initialize отклонён (HTTP ' + initializeResponse.status + '). ' + String(initialized.error?.message ?? initialized.message ?? 'Проверьте сессию и развёртывание endpoint.'));
      const listResponse = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) });
      const listed = await listResponse.json().catch(() => ({}));
      if (!listResponse.ok || !Array.isArray(listed.result?.tools)) throw new Error('MCP tools/list не выполнен (HTTP ' + listResponse.status + ').');
      const count = listed.result.tools.length;
      setStatus(count === 21
        ? 'MCP полностью отвечает: initialize и tools/list успешны, опубликовано 21 инструмент. Аккаунт и права пользователя подтверждены.'
        : 'MCP доступен, но на сервере опубликовано ' + count + ' из 21 ожидаемого инструмента. Обновление серверной функции ещё не завершено.');
    } catch (error) {
      setStatus('Проверка MCP не пройдена: ' + (error instanceof Error ? error.message : String(error)));
    } finally { setBusy(false); }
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

  const copyMcpConfig = async () => {
    if (!configured || !mcpToken.trim()) { setStatus('Сначала создайте персональный MCP-ключ Grok.'); return; }
    const endpoint = mcpEndpoint;
    const config = {
      mcpServers: {
        'rim-studio': {
          url: endpoint,
          headers: {
            apikey: anonKey.trim(),
            Authorization: 'Bearer ' + mcpToken.trim(),
          },
        },
      },
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(config, null, 2));
      setStatus('Настройки MCP скопированы. Это персональный ключ, который не зависит от срока сессии Studio; отозвать его можно в этом окне.');
    } catch {
      setStatus('Не удалось скопировать MCP-конфигурацию. Проверьте разрешение браузера на доступ к буферу обмена.');
    }
  };

  return <section className="rim-account-card" style={panel} aria-label="Аккаунт RIM Studio и подключение AI">
    <header className="rim-account-head">
      <div className="rim-account-brand"><div className="rim-account-mark">R</div><div><span className="rim-eyebrow">RIM STUDIO · ACCOUNT</span><h2>Аккаунт и AI-подключения</h2><p>Облачные проекты, безопасный доступ Grok и производственный рендеринг</p></div></div>
      <button className="rim-close" type="button" onClick={onClose} aria-label="Закрыть">×</button>
    </header>
    <div className="rim-account-body">
      {!configured ? <div className="rim-auth-layout">
        <div className="rim-auth-copy"><span className="rim-eyebrow">YOUR CREATIVE WORKSPACE</span><h3>{authMode === 'signup' ? 'Создайте свой аккаунт' : 'С возвращением'}</h3><p>Один аккаунт для проектов RIM Studio и подключения AI-агентов. Данные проектов изолированы по владельцу.</p><div className="rim-auth-benefit"><span>01</span><div><b>Облачные проекты</b><small>Сохранение и восстановление ревизий .rimanim</small></div></div><div className="rim-auth-benefit"><span>02</span><div><b>Персональный MCP</b><small>Grok работает только с вашими проектами</small></div></div><div className="rim-auth-benefit"><span>03</span><div><b>История и контроль</b><small>Проверяемые изменения и контроль доступа</small></div></div></div>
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
        <div className="rim-mcp-card"><div className="rim-mcp-title"><div className="rim-mcp-icon">✳</div><div><span className="rim-eyebrow">AI CONNECTION</span><h3>Подключить Grok через MCP</h3><p>Персональный ключ привязан к вашей учётной записи; сервер проверяет владельца каждого проекта и хранит только SHA-256 ключа.</p></div><span className="rim-live-pill">SECURE</span></div>
          <div className="rim-endpoint"><small>MCP SERVER URL</small><code>{mcpEndpoint}</code></div>
          <div className="rim-mcp-actions"><button style={primary} onClick={createMcpToken} disabled={busy}>Создать персональный ключ Grok</button>{mcpToken && <><button style={action} onClick={copyMcpToken} disabled={busy}>Скопировать Bearer token</button><button style={action} onClick={copyMcpConfig} disabled={busy}>Конфигурация Grok CLI</button><button style={action} onClick={checkMcp} disabled={busy}>Проверить MCP</button><button style={action} onClick={() => revokeMcpToken(mcpTokenId)} disabled={busy}>Отозвать новый ключ</button></>}<a href="https://grok.com/connectors" target="_blank" rel="noreferrer" className="rim-grok-link">Открыть Grok Connectors ↗</a></div>
          {mcpToken && <div className="rim-key-display"><small>НОВЫЙ КЛЮЧ · ПОКАЗЫВАЕТСЯ ТОЛЬКО ОДИН РАЗ</small><code>{mcpToken}</code><span>Скопируйте сейчас. В базе хранится только SHA-256 хеш, исходный ключ восстановить нельзя.</span></div>}
          {mcpTokenRecords.filter(item => !item.revoked_at).length > 0 && <div className="rim-token-list"><b>Ключи этого аккаунта</b>{mcpTokenRecords.filter(item => !item.revoked_at).map(item => <div key={item.id}><span><strong>{item.label}</strong><small>Создан {new Date(item.created_at).toLocaleString()} · {item.last_used_at ? 'Использован ' + new Date(item.last_used_at).toLocaleString() : 'Ещё не использовался'}</small></span><button style={action} onClick={() => revokeMcpToken(item.id)} disabled={busy}>Отозвать</button></div>)}</div>}
          <div className="rim-steps"><div><b>1</b><span>Создайте персональный ключ. Он привязан к аккаунту и не истекает автоматически.</span></div><div><b>2</b><span>Откройте grok.com/connectors → New Connector → Custom. Укажите URL выше, в Authentication выберите Bearer token и вставьте ключ; добавьте HTTP header <code>apikey</code> со значением publishable key.</span></div><div><b>3</b><span>Сохраните подключение и попросите Grok вызвать <code>studio_list_projects</code>. Ключ можно отозвать здесь в любой момент.</span></div></div>
          <small className="rim-security-note">Персональный ключ позволяет читать и изменять только проекты владельца. Не публикуйте его и не добавляйте в GitHub. Для отключения Grok отзовите ключ в списке выше.</small>
        </div>
        <div className="rim-render-note"><b>FFmpeg Production</b><span>Очередь и серверный рендер доступны после запуска доверенного Render Worker. Это отдельный серверный процесс, а не функция браузера.</span></div>
        <DistributedRenderPanel project={project} supabaseUrl={supabaseUrl} anonKey={anonKey} accessToken={accessToken}/>
      </div>}
      <div className="rim-status" role="status" aria-live="polite">{busy ? 'Выполняется запрос…' : status}</div>
    </div>
  </section>;
}
