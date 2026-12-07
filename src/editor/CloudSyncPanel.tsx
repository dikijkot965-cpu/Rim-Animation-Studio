import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { RimProject } from '../core/types';
import { projectSchema } from '../core/projectSchema';
import { createCloudProjectSync } from '../storage/cloudProjectSync.mjs';
import { createSupabaseProjectTransport } from '../storage/supabaseProjectTransport.mjs';

type Props = { project: RimProject; onLoadProject: (project: RimProject) => void };
const box: CSSProperties = { margin: '12px 18px', padding: 14, border: '1px solid #46534a', borderRadius: 10, background: '#1b211d', color: '#e5ece6' };
const input: CSSProperties = { width: '100%', minWidth: 180, boxSizing: 'border-box', padding: 8, borderRadius: 6, border: '1px solid #58645b', background: '#151a17', color: '#fff' };
const button: CSSProperties = { padding: '8px 12px', borderRadius: 6, border: '1px solid #627064', background: '#29352d', color: '#f1f5f1', cursor: 'pointer' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  const [busy, setBusy] = useState(false);
  const [remoteRevision, setRemoteRevision] = useState<string | null>(null);
  const [revisionKnown, setRevisionKnown] = useState(false);
  const [status, setStatus] = useState('Облачная синхронизация выключена. Введите публичный URL, anon key и пользовательский JWT.');
  const filename = `${project.id}.rimanim`;
  const configured = !!supabaseUrl.trim() && !!anonKey.trim() && !!accessToken.trim();
  useEffect(() => { setRemoteRevision(null); setRevisionKnown(false); }, [supabaseUrl, anonKey, accessToken]);
  const connection = useMemo(() => {
    if (!configured) return null;
    try {
      const userId = authenticatedUserId(accessToken);
      const transport = createSupabaseProjectTransport({ supabaseUrl: supabaseUrl.trim(), anonKey: anonKey.trim(), accessToken: accessToken.trim(), userId });
      return { transport, sync: createCloudProjectSync({ transport }) };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  }, [supabaseUrl, anonKey, accessToken, configured]);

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
      const result = await connection.sync.push(filename, bytes, remoteRevision);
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
      onLoadProject(parsed.data);
      setRemoteRevision(result.revision); setRevisionKnown(true);
      setStatus(`Проект загружен из Supabase. Ревизия ${result.revision}; SHA-256 проверен.`);
    } catch (error) { setStatus(`Загрузка из облака не выполнена: ${error instanceof Error ? error.message : String(error)}`); }
    finally { setBusy(false); }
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
      <label style={{ display: 'grid', gap: 4, fontSize: 11, color: '#bdc9bf' }}>Пользовательский JWT access token
        <input style={input} type="password" value={accessToken} onChange={event => setAccessToken(event.target.value)} placeholder="Supabase Auth access_token" autoComplete="off"/>
      </label>
    </div>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
      <button style={button} onClick={check} disabled={busy || !configured}>Проверить соединение</button>
      <button style={button} onClick={push} disabled={busy || !configured}>Отправить проект в облако</button>
      <button style={button} onClick={pull} disabled={busy || !configured}>Загрузить из облака</button>
      <button style={button} onClick={() => { setAccessToken(''); setStatus('Пользовательский JWT очищен из памяти интерфейса.'); }}>Очистить JWT</button>
    </div>
    <div role="status" aria-live="polite" style={{ fontSize: 12, color: '#c3cec5', marginTop: 9 }}>{busy ? 'Выполняется запрос…' : status}</div>
    <small style={{ display: 'block', color: '#91a096', fontSize: 11, marginTop: 7 }}>
      Используется только пользовательский JWT и RLS. Service role key запрещён и не должен попадать в браузер. JWT не сохраняется в localStorage или проекте. Перед синхронизацией примените cloud-sync migrations и создайте private buckets rim-projects и rim-render-artifacts.
    </small>
  </section>;
}
