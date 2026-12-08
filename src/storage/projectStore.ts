import { openDB } from 'idb';
import type { RimProject } from '../core/types';
import { projectSchema } from '../core/projectSchema';
import type { ZodError } from 'zod';

const DB_NAME = 'rim-animation-studio';
const PROJECTS = 'projects';
const ASSETS = 'assets';

function hasUnsafeAssetName(name: string): boolean {
  return name.includes('/') || name.includes('\\') || [...name].some(character => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}


export type StoredAsset = {
  id: string;
  name: string;
  type: string;
  size: number;
  createdAt: string;
  blob: Blob;
};
export type AssetInfo = Omit<StoredAsset, 'blob'>;

async function db() {
  return openDB(DB_NAME, 2, {
    upgrade(database) {
      if (!database.objectStoreNames.contains(PROJECTS)) {
        database.createObjectStore(PROJECTS, { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains(ASSETS)) {
        const assets = database.createObjectStore(ASSETS, { keyPath: 'id' });
        assets.createIndex('createdAt', 'createdAt');
      }
    }
  });
}

export async function saveProject(project: RimProject): Promise<void> {
  const database = await db();
  const validated = projectSchema.safeParse(project);
  if (!validated.success) {
    throw new Error(`Проект не сохранён: ${validated.error.issues.slice(0, 3).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  await database.put(PROJECTS, { ...validated.data, updatedAt: new Date().toISOString() });
}

function describeValidationFailure(prefix: string, error: ZodError): Error {
  const details = error.issues.slice(0, 3)
    .map((issue) => `${issue.path.join('.') || 'project'}: ${issue.message}`)
    .join('; ');
  return new Error(`${prefix}: ${details}`);
}

export async function loadProject(id: string): Promise<RimProject | undefined> {
  const stored: unknown = await (await db()).get(PROJECTS, id);
  if (stored === undefined) return undefined;
  const parsed = projectSchema.safeParse(stored);
  if (!parsed.success) {
    throw describeValidationFailure('Сохранённый проект повреждён или несовместим', parsed.error);
  }
  return parsed.data;
}

export async function listProjects(): Promise<Pick<RimProject, 'id'|'name'|'updatedAt'>[]> {
  const records: unknown[] = await (await db()).getAll(PROJECTS);
  return records.flatMap((record) => {
    const parsed = projectSchema.safeParse(record);
    if (!parsed.success) return [];
    const { id, name, updatedAt } = parsed.data;
    return [{ id, name, updatedAt }];
  }).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function saveAsset(file: File): Promise<AssetInfo> {
  if (file.size === 0) throw new Error('Нельзя сохранить пустой файл');
  const estimate = await navigator.storage?.estimate?.();
  if (estimate?.quota && estimate.usage !== undefined && estimate.usage + file.size > estimate.quota * 0.9) {
    throw new Error('Недостаточно свободного места в браузерном хранилище. Экспортируйте проекты или освободите место.');
  }
  const asset: StoredAsset = {
    id: globalThis.crypto?.randomUUID?.() ?? `asset-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    name: file.name,
    type: file.type || 'application/octet-stream',
    size: file.size,
    createdAt: new Date().toISOString(),
    blob: file.slice(0, file.size, file.type || 'application/octet-stream')
  };
  await (await db()).put(ASSETS, asset);
  return { id: asset.id, name: asset.name, type: asset.type, size: asset.size, createdAt: asset.createdAt };
}

export async function listAssets(): Promise<AssetInfo[]> {
  const records: StoredAsset[] = await (await db()).getAll(ASSETS);
  return records
    .map((record) => ({ id: record.id, name: record.name, type: record.type, size: record.size, createdAt: record.createdAt }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function loadAsset(id: string): Promise<StoredAsset | undefined> {
  return (await db()).get(ASSETS, id);
}


export async function restoreAssets(assets: Array<{ id: string; name: string; type: string; bytes: Uint8Array }>): Promise<void> {
  if (!Array.isArray(assets) || assets.length > 1000) throw new Error('Облачный архив содержит недопустимое количество ресурсов.');
  const seen = new Set<string>();
  let total = 0;
  const records: StoredAsset[] = assets.map(asset => {
    if (!asset || typeof asset.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(asset.id) || asset.id.includes('..')
      || typeof asset.name !== 'string' || !asset.name.trim() || asset.name.length > 255 || hasUnsafeAssetName(asset.name)
      || asset.name.includes('/') || asset.name.includes(String.fromCharCode(92)) || /[\\x00-\\x1f]/.test(asset.name) || typeof asset.type !== 'string || !asset.type
      || asset.type.length > 160 || !(asset.bytes instanceof Uint8Array) || asset.bytes.byteLength < 1
      || asset.bytes.byteLength > 64 * 1024 * 1024) throw new Error('Облачный ресурс содержит недопустимые метаданные или данные.');
    seen.add(asset.id);
    total += asset.bytes.byteLength;
    if (total > 256 * 1024 * 1024) throw new Error('Облачные ресурсы превышают лимит восстановления 256 MiB.');
    const copy = new Uint8Array(asset.bytes.byteLength);
    copy.set(asset.bytes);
    const blob = new Blob([copy.buffer], { type: asset.type });
    return { id: asset.id, name: asset.name, type: asset.type, size: blob.size, createdAt: new Date().toISOString(), blob };
  });
  const estimate = await navigator.storage?.estimate?.();
  if (estimate?.quota && estimate.usage !== undefined && estimate.usage + total > estimate.quota * 0.9) {
    throw new Error('Недостаточно места в браузерном хранилище для восстановления ресурсов.');
  }
  const database = await db();
  const transaction = database.transaction(ASSETS, 'readwrite');
  try {
    await Promise.all(records.map(record => transaction.store.put(record)));
    await transaction.done;
  } catch (error) {
    transaction.abort();
    throw error;
  }
}

export async function deleteAsset(id: string): Promise<void> {
  await (await db()).delete(ASSETS, id);
}

export async function getLocalStorageUsage(): Promise<{ usage?: number; quota?: number; persisted?: boolean }> {
  const [estimate, persisted] = await Promise.all([
    navigator.storage?.estimate?.(),
    navigator.storage?.persisted?.()
  ]);
  return { usage: estimate?.usage, quota: estimate?.quota, persisted };
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (!navigator.storage?.persist) return false;
  return navigator.storage.persist();
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function exportProject(project: RimProject): void {
  const blob = new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' });
  downloadBlob(blob, `${project.name.replace(/[^\p{L}\p{N}_-]+/gu, '-')}.rimanim`);
}

export async function importProject(file: File): Promise<RimProject> {
  let value: unknown;
  try {
    value = JSON.parse(await file.text());
  } catch {
    throw new Error('Файл проекта не является корректным JSON');
  }
  const parsed = projectSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Файл проекта не прошёл проверку: ${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  return parsed.data;
}
