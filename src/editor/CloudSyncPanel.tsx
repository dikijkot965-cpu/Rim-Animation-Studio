import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { RimProject } from '../core/types';
import { projectSchema } from '../core/projectSchema';
import { listAssets, loadAsset, restoreAssets } from '../storage/projectStore';
import { createCloudProjectSync } from '../storage/cloudProjectSync.mjs';
import { createSupabaseProjectTransport } from '../storage/supabaseProjectTransport.mjs';
import { DistributedRenderPanel } from './DistributedRenderPanel';

type Props = { project: RimProject; onLoadProject: (project: RimProject) => void };
const box: CSSProperties = { margin: '12px 18px', padding: 14, border: '1px solid #46534a', borderRadius: 10, background: '#1b211d', color: '#e5ece6' };
const input: CSSProperties = { width: '100%', minWidth: 180, boxSizing: 'border-box', padding: 8, borderRadius: 6, border: '1px solid #58645b', background: '#151a17', color: '#fff' };
const button: CSSProperties = { padding: '8px 12px', borderRadius: 6, border: '1px solid #627064', background: '#29352d', color: '#f1f5f1', cursor: 'pointer' };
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

export function CloudSyncPanel({ project, onLoadProject }: Props) {
  const [supabaseUrl, setSupabaseUrl] = useState('');
  const [anonKey, setAnonKey] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [remoteRevision, setRemoteRevision] = useState<string | null>(null);
  const [revisionKnown, setRevisionKnown] = useState(false);
  const [status, setStatus] = useState('Подключите Supabase и войдите по email и паролю. Пользовательский JWT будет получен автоматически и останется в памяти интерфейса.');
  const filename = `${project.id}.rimanim`;
  const configured = !!supabaseUrl.trim() && !!anonKey.trim() && !!accessToken.trim();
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
        setStatus('Аккаунт создан. Если включено подтверждение email, проверьте почту, затем выполните вход.');
        return;
      }
      authenticatedUserId(result.access_token);
      setAccessToken(result.access_token);
      setRefreshToken(typeof result.refresh_token === 'string' ? result.refresh_token : '');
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
    if (!configured || !accessToken.trim()) return;
    const endpoint = supabaseUrl.trim().replace(/\/+$/, '') + '/functions/v1/studio-mcp';
    const config = {
      mcpServers: {
        'rim-studio': {
          url: endpoint,
          headers: {
            apikey: anonKey.trim(),
            Authorization: 'Bearer ' + accessToken.trim(),
          },
        },
      },
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(config, null, 2));
      setStatus('MCP-конфигурация скопирована. Вставьте её только в доверенный MCP-клиент; access token действует ограниченное время.');
    } catch {
      setStatus('Не удалось скопировать MCP-конфигурацию. Проверьте разрешение браузера на доступ к буферу обмена.');
    }
  };

  return <section style={box} aria-label="Облачная синхронизация Supabase">
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
      <strong style={{ fontSize: 14 }}>CLOUD PROJECT SYNC · SUPABASE</strong>
      <span style={{ fontSize: 11, color: '#aebbb1' }}>Проект: {filename}</span>
    </div>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 9, marginTop: 10 }}>
      <label style={{ display: 'grid', gap: 4, fontSize: 11, color: '#bdc9bf' }}>Supabase Project URL
        <input style={input} type="url" value={supabaseUrl} onChange={event => setSupabaseUrl(event.target.value)} placeholder="https://project-ref.supabase.co" autoComplete="url"/>
      </label>
      <label style={{ display: 'grid', gap: 4, fontSize: 11, color: '#bdc9bf' }}>Publishable / anon key
        <input style={input} type="password" value={anonKey} onChange={event => setAnonKey(event.target.value)} placeholder="sb_publishable_… / anon JWT" autoComplete="off"/>
      </label>
      <label style={{ display: 'grid', gap: 4, fontSize: 11, color: '#bdc9bf' }}>Email
        <input style={input} type="email" value={email} onChange={event => setEmail(event.target.value)} placeholder="name@example.com" autoComplete="email"/>
      </label>
      <label style={{ display: 'grid', gap: 4, fontSize: 11, color: '#bdc9bf' }}>Пароль Supabase Auth
        <input style={input} type="password" value={password} onChange={event => setPassword(event.target.value)} placeholder="Пароль аккаунта" autoComplete="current-password"/>
      </label>
    </div>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
      <button style={button} onClick={() => authenticate('password')} disabled={busy || !supabaseUrl.trim() || !anonKey.trim()}>Войти</button>
      <button style={button} onClick={() => authenticate('signup')} disabled={busy || !supabaseUrl.trim() || !anonKey.trim()}>Создать аккаунт</button>
      <button style={button} onClick={copyMcpConfig} disabled={busy || !configured}>Скопировать MCP-конфигурацию</button>
      <button style={button} onClick={check} disabled={busy || !configured}>Проверить соединение</button>
      <button style={button} onClick={push} disabled={busy || !configured}>Отправить проект в облако</button>
      <button style={button} onClick={pull} disabled={busy || !configured}>Загрузить из облака</button>
      <button style={button} onClick={signOut} disabled={busy || !accessToken}>Выйти</button>
    </div>
    <div role="status" aria-live="polite" style={{ fontSize: 12, color: '#c3cec5', marginTop: 9 }}>{busy ? 'Выполняется запрос…' : status}</div>
    <small style={{ display: 'block', color: '#91a096', fontSize: 11, marginTop: 7 }}>
      Удалённый MCP endpoint: <code>https://rmfjdzlybnuxywnqhcaj.supabase.co/functions/v1/studio-mcp</code>. Кнопка копирует конфигурацию с текущим access token; не публикуйте её и не отправляйте в чаты.
    </small>

      Используется только пользовательский JWT и RLS. Service role key запрещён и не должен попадать в браузер. Пароль не сохраняется. JWT хранится только в памяти интерфейса и действует ограниченное время; после истечения срока выполните вход повторно. Service role key никогда не используется в браузере.
    </small>
    <DistributedRenderPanel project={project} supabaseUrl={supabaseUrl.trim()} anonKey={anonKey.trim()} accessToken={accessToken.trim()} />
  </section>;
}

      Используется только пользовательский JWT и RLS. Service role key запрещён и не должен попадать в браузер. Пароль не сохраняется. JWT хранится только в памяти интерфейса и действует ограниченное время; после истечения срока выполните вход повторно. Service role key никогда не используется в браузере.
    </small>
    <DistributedRenderPanel project={project} supabaseUrl={supabaseUrl.trim()} anonKey={anonKey.trim()} accessToken={accessToken.trim()} />
  </section>;
}
