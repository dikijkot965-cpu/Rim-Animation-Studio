import { openDB } from 'idb';
import type { RimProject } from '../core/types';
import { projectSchema } from '../core/projectSchema';
import type { ZodError } from 'zod';
const DB_NAME = 'rim-animation-studio';
const STORE = 'projects';
async function db() { return openDB(DB_NAME, 1, { upgrade(database) { if (!database.objectStoreNames.contains(STORE)) database.createObjectStore(STORE, { keyPath: 'id' }); } }); }
export async function saveProject(project: RimProject): Promise<void> {
  const database = await db();
  const validated = projectSchema.safeParse(project);
  if (!validated.success) throw new Error(`Проект не сохранён: ${validated.error.issues.slice(0, 3).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  await database.put(STORE, { ...validated.data, updatedAt: new Date().toISOString() });
}
function describeValidationFailure(prefix: string, error: ZodError): Error {
  const details = error.issues.slice(0, 3)
    .map((issue) => `${issue.path.join('.') || 'project'}: ${issue.message}`)
    .join('; ');
  return new Error(`${prefix}: ${details}`);
}

export async function loadProject(id: string): Promise<RimProject | undefined> {
  const stored: unknown = await (await db()).get(STORE, id);
  if (stored === undefined) return undefined;

  const parsed = projectSchema.safeParse(stored);
  if (!parsed.success) {
    throw describeValidationFailure('Сохранённый проект повреждён или несовместим', parsed.error);
  }
  return parsed.data;
}

export async function listProjects(): Promise<Pick<RimProject, 'id'|'name'|'updatedAt'>[]> {
  const records: unknown[] = await (await db()).getAll(STORE);
  return records.flatMap((record) => {
    const parsed = projectSchema.safeParse(record);
    if (!parsed.success) return [];
    const { id, name, updatedAt } = parsed.data;
    return [{ id, name, updatedAt }];
  }).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
}
export function exportProject(project: RimProject): void {
  const blob = new Blob([JSON.stringify(project, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob); const anchor = document.createElement('a');
  anchor.href = url; anchor.download = `${project.name.replace(/[^\p{L}\p{N}_-]+/gu, '-')}.rimanim`;
  document.body.appendChild(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function importProject(file: File): Promise<RimProject> {
  const value: unknown = JSON.parse(await file.text());
  const parsed = projectSchema.safeParse(value);
  if (!parsed.success) throw new Error(`Файл проекта не прошёл проверку: ${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  return parsed.data as RimProject;
}
