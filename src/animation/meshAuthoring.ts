import type { CharacterDNA, CharacterMesh, SkinPolygon, SkinVertex } from '../core/types';
import { evaluateSkeleton, validateSkeleton } from './skeleton';

export type MeshIssue = {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  polygonId?: string;
  vertexId?: string;
};

const clone = <T,>(value: T): T => structuredClone(value);
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const EPSILON = 1e-8;

function exceedsOwnKeyLimit(value: Record<string, unknown>, limit: number): boolean {
  let count = 0;
  for (const key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key) && ++count > limit) return true;
  }
  return false;
}

function hasValidMeshRecords(mesh: CharacterMesh): boolean {
  return Array.isArray(mesh?.vertices) && Array.isArray(mesh?.polygons) &&
    mesh.vertices.length <= CHARACTER_MESH_LIMITS.vertices &&
    mesh.polygons.length <= CHARACTER_MESH_LIMITS.polygons &&
    mesh.vertices.every(vertex => vertex && typeof vertex.id === 'string') &&
    mesh.polygons.every(polygon => polygon && typeof polygon.id === 'string' && Array.isArray(polygon.vertexIds));
}

function cross(a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }): number {
  return (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
}

function onSegment(a: { x: number; y: number }, b: { x: number; y: number }, p: { x: number; y: number }): boolean {
  return Math.abs(cross(a, b, p)) <= EPSILON &&
    p.x >= Math.min(a.x, b.x) - EPSILON && p.x <= Math.max(a.x, b.x) + EPSILON &&
    p.y >= Math.min(a.y, b.y) - EPSILON && p.y <= Math.max(a.y, b.y) + EPSILON;
}

function segmentsIntersect(
  a: { x: number; y: number }, b: { x: number; y: number },
  c: { x: number; y: number }, d: { x: number; y: number },
): boolean {
  const abC = cross(a, b, c);
  const abD = cross(a, b, d);
  const cdA = cross(c, d, a);
  const cdB = cross(c, d, b);
  if (((abC > EPSILON && abD < -EPSILON) || (abC < -EPSILON && abD > EPSILON)) &&
      ((cdA > EPSILON && cdB < -EPSILON) || (cdA < -EPSILON && cdB > EPSILON))) return true;
  return (Math.abs(abC) <= EPSILON && onSegment(a, b, c)) ||
    (Math.abs(abD) <= EPSILON && onSegment(a, b, d)) ||
    (Math.abs(cdA) <= EPSILON && onSegment(c, d, a)) ||
    (Math.abs(cdB) <= EPSILON && onSegment(c, d, b));
}

function validPolygonStyle(polygon: Pick<SkinPolygon, 'fill' | 'stroke' | 'strokeWidth' | 'layer'>): boolean {
  return typeof polygon.fill === 'string' && polygon.fill.trim().length > 0 &&
    typeof polygon.stroke === 'string' && polygon.stroke.trim().length > 0 &&
    Number.isFinite(polygon.strokeWidth) && polygon.strokeWidth >= 0 &&
    Number.isInteger(polygon.layer) && polygon.layer >= 0;
}

/** Creates a deterministic starter mesh from the current rig. */
export function createHumanoidMesh(character: CharacterDNA): CharacterMesh {
  if (!character.skeleton) throw new Error('Для меша необходим скелет персонажа');
  // Author mesh vertices in the unscaled bind pose. Character proportions are
  // applied exactly once by deformCharacterMesh at evaluation/render time.
  const bones = evaluateSkeleton(character.skeleton, { x: 0, y: 0 }, {});
  const vertices: SkinVertex[] = [];
  const polygons: SkinPolygon[] = [];
  const addPolygon = (id: string, points: { x: number; y: number }[], boneId: string, fill: string, layer: number) => {
    const vertexIds = points.map((point, index) => {
      const vertexId = `${id}-v${index}`;
      vertices.push({ id: vertexId, x: point.x, y: point.y, weights: { [boneId]: 1 } });
      return vertexId;
    });
    polygons.push({ id, vertexIds, fill, stroke: '#252a28', strokeWidth: 3, layer });
  };
  const palette = character.palette ?? [];
  const clothing = palette[0] || '#35594e';
  const skin = palette[1] || '#d9b99a';
  const hair = palette[2] || '#292522';
  for (const bone of bones) {
    if (bone.boneId === 'head') {
      const radius = 22;
      const points = Array.from({ length: 12 }, (_, i) => ({
        x: bone.end.x + Math.cos(i * Math.PI / 6) * radius * 0.82,
        y: bone.end.y + Math.sin(i * Math.PI / 6) * radius,
      }));
      addPolygon('mesh-head', points, bone.boneId, skin, 20);
      const hairPoints = Array.from({ length: 8 }, (_, i) => ({
        x: bone.end.x + Math.cos(Math.PI + i * Math.PI / 7) * radius * 0.82,
        y: bone.end.y - radius * 0.35 + Math.sin(Math.PI + i * Math.PI / 7) * radius * 0.5,
      }));
      addPolygon('mesh-hair', hairPoints, bone.boneId, hair, 21);
      continue;
    }
    if (bone.boneId === 'neck') continue;
    const dx = bone.end.x - bone.start.x;
    const dy = bone.end.y - bone.start.y;
    const length = Math.hypot(dx, dy) || 1;
    const width = bone.boneId.includes('thigh') ? 13 : bone.boneId.includes('shin') ? 10 :
      bone.boneId.includes('arm') ? 9 : bone.boneId === 'torso' ? 24 : bone.boneId === 'pelvis' ? 19 : 5;
    const nx = -dy / length * width;
    const ny = dx / length * width;
    addPolygon(`mesh-${bone.boneId}`, [
      { x: bone.start.x + nx, y: bone.start.y + ny },
      { x: bone.end.x + nx, y: bone.end.y + ny },
      { x: bone.end.x - nx, y: bone.end.y - ny },
      { x: bone.start.x - nx, y: bone.start.y - ny },
    ], bone.boneId, bone.boneId.startsWith('hand') ? '#d9b99a' : clothing, bone.boneId === 'torso' ? 10 : 5);
  }
  return { vertices, polygons };
}

export function moveMeshVertex(mesh: CharacterMesh, vertexId: string, x: number, y: number): CharacterMesh {
  if (!hasValidMeshRecords(mesh) || !Number.isFinite(x) || !Number.isFinite(y) || !mesh.vertices.some(v => v.id === vertexId)) return mesh;
  return {
    ...mesh,
    vertices: mesh.vertices.map(v => v.id === vertexId
      ? { ...v, x: clamp(x, -100000, 100000), y: clamp(y, -100000, 100000) }
      : v),
  };
}

export function addMeshVertex(mesh: CharacterMesh, vertex: SkinVertex): CharacterMesh {
  if (!hasValidMeshRecords(mesh) || typeof vertex?.id !== 'string' || !vertex.id.trim() || mesh.vertices.some(v => v.id === vertex.id) ||
      !Number.isFinite(vertex.x) || !Number.isFinite(vertex.y)) return mesh;
  if (!vertex.weights || typeof vertex.weights !== 'object' || Array.isArray(vertex.weights) ||
      exceedsOwnKeyLimit(vertex.weights, CHARACTER_MESH_LIMITS.influencesPerVertex)) return mesh;
  const entries = Object.entries(vertex.weights);
  if (entries.some(([, weight]) => !Number.isFinite(weight) || weight < 0)) return mesh;
  const weights = Object.fromEntries(entries.filter(([, weight]) => weight > 0));
  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  if (!Number.isFinite(total) || total <= 0) return mesh;
  return {
    ...mesh,
    vertices: [...mesh.vertices, {
      ...vertex,
      x: clamp(vertex.x, -100000, 100000),
      y: clamp(vertex.y, -100000, 100000),
      weights: Object.fromEntries(Object.entries(weights).map(([id, weight]) => [id, weight / total])),
    }],
  };
}

export function deleteMeshVertex(mesh: CharacterMesh, vertexId: string): CharacterMesh {
  if (!hasValidMeshRecords(mesh) || !mesh.vertices.some(v => v.id === vertexId)) return mesh;
  return {
    ...mesh,
    vertices: mesh.vertices.filter(v => v.id !== vertexId),
    polygons: mesh.polygons.filter(p => !p.vertexIds.includes(vertexId)),
  };
}

export function setMeshVertexWeight(mesh: CharacterMesh, vertexId: string, boneId: string, weight: number): CharacterMesh {
  if (!hasValidMeshRecords(mesh) || !Number.isFinite(weight) || weight < 0 || weight > 1 ||
      typeof boneId !== 'string' || !boneId.trim() ||
      !mesh.vertices.some(v => v.id === vertexId)) return mesh;
  const target = mesh.vertices.find(vertex => vertex.id === vertexId);
  if (!target?.weights || typeof target.weights !== 'object' || Array.isArray(target.weights) ||
      exceedsOwnKeyLimit(target.weights, CHARACTER_MESH_LIMITS.influencesPerVertex)) return mesh;
  const existingWeights = Object.values(target.weights);
  if (existingWeights.some(value => !Number.isFinite(value) || value < 0) ||
      !existingWeights.some(value => value > 0)) return mesh;
  return {
    ...mesh,
    vertices: mesh.vertices.map(vertex => {
      if (vertex.id !== vertexId) return vertex;
      const others = Object.entries(vertex.weights).filter(([id]) => id !== boneId);
      const otherTotal = others.reduce((sum, [, value]) => sum + value, 0);
      if (weight === 0) {
        if (!others.length || !Number.isFinite(otherTotal) || otherTotal <= 0) return vertex;
        return { ...vertex, weights: Object.fromEntries(others.map(([id, value]) => [id, value / otherTotal])) };
      }
      const next: Record<string, number> = { [boneId]: weight };
      if (others.length && otherTotal > 0) {
        for (const [id, value] of others) next[id] = (1 - weight) * value / otherTotal;
      } else next[boneId] = 1;
      return { ...vertex, weights: next };
    }),
  };
}

export function addMeshPolygon(mesh: CharacterMesh, polygon: SkinPolygon): CharacterMesh {
  if (!hasValidMeshRecords(mesh) || typeof polygon?.id !== 'string' || !polygon.id.trim() || mesh.polygons.some(p => p.id === polygon.id) ||
      !Array.isArray(polygon.vertexIds) || polygon.vertexIds.length < 3 || new Set(polygon.vertexIds).size !== polygon.vertexIds.length ||
      polygon.vertexIds.some(id => !mesh.vertices.some(v => v.id === id)) || !validPolygonStyle(polygon)) return mesh;
  return { ...mesh, polygons: [...mesh.polygons, clone(polygon)] };
}

export function updateMeshPolygon(
  mesh: CharacterMesh,
  polygonId: string,
  patch: Partial<Pick<SkinPolygon, 'fill' | 'stroke' | 'strokeWidth' | 'layer'>>,
): CharacterMesh {
  if (!hasValidMeshRecords(mesh)) return mesh;
  const current = mesh.polygons.find(polygon => polygon.id === polygonId);
  if (!current) return mesh;
  const updated = { ...current, ...patch };
  if (!validPolygonStyle(updated)) return mesh;
  return { ...mesh, polygons: mesh.polygons.map(polygon => polygon.id === polygonId ? updated : polygon) };
}

export function deleteMeshPolygon(mesh: CharacterMesh, polygonId: string): CharacterMesh {
  if (!hasValidMeshRecords(mesh) || !mesh.polygons.some(polygon => polygon.id === polygonId)) return mesh;
  return { ...mesh, polygons: mesh.polygons.filter(polygon => polygon.id !== polygonId) };
}

/** Reports structural, numeric, topology and display-style issues before skinning/export. */
export function inspectCharacterMesh(character: CharacterDNA): MeshIssue[] {
  const mesh = character.mesh;
  if (!mesh) return [{ severity: 'warning', code: 'mesh-missing', message: 'У персонажа пока нет деформируемого меша' }];

  const issues: MeshIssue[] = [];
  if (!Array.isArray(mesh.vertices) || !Array.isArray(mesh.polygons)) {
    return [{ severity: 'error', code: 'mesh-structure', message: 'Вершины и полигоны должны быть массивами' }];
  }
  if (mesh.vertices.length > CHARACTER_MESH_LIMITS.vertices ||
      mesh.polygons.length > CHARACTER_MESH_LIMITS.polygons) {
    return [{ severity: 'error', code: 'mesh-resource-limit', message: 'Сетка превышает допустимый бюджет вершин или полигонов' }];
  }
  if (mesh.vertices.length === 0 && mesh.polygons.length === 0) {
    issues.push({ severity: 'warning', code: 'mesh-empty', message: 'Сетка пуста — добавьте вершины и контуры, чтобы создать модель' });
    return issues;
  }
  if (mesh.polygons.length === 0) {
    issues.push({ severity: 'warning', code: 'mesh-no-polygons', message: 'У сетки пока нет полигонов: вершины сохранены, но модель не будет видна при рендеринге' });
  }
  const skeletonBones = character.skeleton?.bones;
  if (Array.isArray(skeletonBones) && skeletonBones.length > CHARACTER_MESH_LIMITS.skeletonBones) {
    issues.push({ severity: 'error', code: 'mesh-rig-resource-limit', message: 'Риг превышает допустимое число костей для проверки меша' });
    return issues;
  }
  const vertexById = new Map<string, SkinVertex>();
  const polygonIds = new Set<string>();
  const boneIds = new Set(Array.isArray(skeletonBones)
    ? skeletonBones.filter(bone => bone && typeof bone.id === 'string').map(bone => bone.id)
    : []);

  for (const vertex of mesh.vertices) {
    if (!vertex || typeof vertex !== 'object') {
      issues.push({ severity: 'error', code: 'vertex-record', message: 'Запись вершины повреждена' });
      continue;
    }
    if (typeof vertex.id !== 'string' || !vertex.id.trim()) issues.push({ severity: 'error', code: 'vertex-id-empty', message: 'У вершины отсутствует идентификатор', vertexId: typeof vertex.id === 'string' ? vertex.id : undefined });
    if (vertexById.has(vertex.id)) issues.push({ severity: 'error', code: 'vertex-id-duplicate', message: `Повторяется идентификатор вершины «${vertex.id}»`, vertexId: vertex.id });
    else vertexById.set(vertex.id, vertex);
    if (!Number.isFinite(vertex.x) || !Number.isFinite(vertex.y)) {
      issues.push({ severity: 'error', code: 'vertex-coordinate', message: 'Координаты вершины должны быть конечными числами', vertexId: vertex.id });
    }

    if (!vertex.weights || typeof vertex.weights !== 'object' || Array.isArray(vertex.weights)) {
      issues.push({ severity: 'error', code: 'weight-map', message: 'Карта весов вершины повреждена', vertexId: vertex.id });
      continue;
    }
    if (exceedsOwnKeyLimit(vertex.weights, CHARACTER_MESH_LIMITS.influencesPerVertex)) {
      issues.push({ severity: 'error', code: 'weight-influence-limit', message: 'У вершины слишком много влияний костей', vertexId: vertex.id });
      continue;
    }
    const weights = Object.entries(vertex.weights);
    const total = weights.reduce((sum, [, value]) => sum + value, 0);
    if (!weights.length || !Number.isFinite(total) || total <= 0) {
      issues.push({ severity: 'error', code: 'weight-empty', message: 'У вершины нет положительных весов костей', vertexId: vertex.id });
    }
    for (const [boneId, weight] of weights) {
      if (!boneIds.has(boneId)) issues.push({ severity: 'error', code: 'bone-missing', message: `Неизвестная кость влияния: ${boneId}`, vertexId: vertex.id });
      if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
        issues.push({ severity: 'error', code: 'weight-range', message: 'Вес должен быть конечным числом от 0 до 1', vertexId: vertex.id });
      }
    }
    if (weights.length && Number.isFinite(total) && total > 0 && Math.abs(total - 1) > 0.001) {
      issues.push({ severity: 'warning', code: 'weight-normalization', message: `Сумма весов равна ${total.toFixed(3)}, ожидается 1`, vertexId: vertex.id });
    }
  }

  let polygonReferences = 0;
  let topologyComparisons = 0;
  for (const polygon of mesh.polygons) {
    if (!polygon || typeof polygon !== 'object') {
      issues.push({ severity: 'error', code: 'polygon-record', message: 'Запись полигона повреждена' });
      continue;
    }
    if (typeof polygon.id !== 'string' || !polygon.id.trim()) issues.push({ severity: 'error', code: 'polygon-id-empty', message: 'У полигона отсутствует идентификатор', polygonId: typeof polygon.id === 'string' ? polygon.id : undefined });
    if (polygonIds.has(polygon.id)) issues.push({ severity: 'error', code: 'polygon-id-duplicate', message: `Повторяется идентификатор полигона «${polygon.id}»`, polygonId: polygon.id });
    polygonIds.add(polygon.id);
    if (!Array.isArray(polygon.vertexIds)) {
      issues.push({ severity: 'error', code: 'polygon-references', message: 'Список вершин полигона повреждён', polygonId: polygon.id });
      continue;
    }
    if (polygon.vertexIds.length > CHARACTER_MESH_LIMITS.polygonVertices) {
      issues.push({ severity: 'error', code: 'polygon-complexity', message: 'Полигон превышает допустимое число вершин для проверки топологии', polygonId: polygon.id });
      continue;
    }
    polygonReferences += polygon.vertexIds.length;
    if (polygonReferences > CHARACTER_MESH_LIMITS.polygonReferences) {
      issues.push({ severity: 'error', code: 'mesh-reference-budget', message: 'Сетка превышает общий бюджет ссылок на вершины' });
      return issues;
    }
    if (!validPolygonStyle(polygon)) {
      issues.push({ severity: 'error', code: 'polygon-style', message: 'У полигона некорректный цвет, толщина контура или номер слоя', polygonId: polygon.id });
    }
    if (polygon.vertexIds.length < 3) {
      issues.push({ severity: 'error', code: 'polygon-short', message: 'Контур должен содержать минимум три вершины', polygonId: polygon.id });
      continue;
    }
    if (new Set(polygon.vertexIds).size !== polygon.vertexIds.length) {
      issues.push({ severity: 'error', code: 'polygon-duplicate-vertex', message: 'Контур повторно использует одну вершину', polygonId: polygon.id });
      continue;
    }
    const points = polygon.vertexIds.map(id => vertexById.get(id));
    if (points.some(point => !point)) {
      issues.push({ severity: 'error', code: 'polygon-reference', message: 'Контур ссылается на отсутствующую вершину', polygonId: polygon.id });
      continue;
    }
    const vertices = points as SkinVertex[];
    if (vertices.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) continue;
    const area = Math.abs(vertices.reduce((sum, point, index) => {
      const next = vertices[(index + 1) % vertices.length];
      return sum + point.x * next.y - next.x * point.y;
    }, 0)) / 2;
    if (area < 0.01) {
      issues.push({ severity: 'warning', code: 'polygon-degenerate', message: 'Площадь контура близка к нулю', polygonId: polygon.id });
    }
    const requiredComparisons = vertices.length * (vertices.length - 3) / 2;
    if (topologyComparisons + requiredComparisons > CHARACTER_MESH_LIMITS.topologyComparisons) {
      issues.push({ severity: 'error', code: 'polygon-topology-budget', message: 'Проверка самопересечений остановлена: исчерпан общий бюджет геометрических сравнений', polygonId: polygon.id });
      continue;
    }
    topologyComparisons += requiredComparisons;
    let crossed = false;
    for (let i = 0; i < vertices.length && !crossed; i++) {
      for (let j = i + 2; j < vertices.length; j++) {
        if (i === 0 && j === vertices.length - 1) continue;
        if (segmentsIntersect(vertices[i], vertices[(i + 1) % vertices.length], vertices[j], vertices[(j + 1) % vertices.length])) {
          issues.push({ severity: 'warning', code: 'polygon-self-intersection', message: 'Контур самопересекается или имеет наложенные несмежные рёбра', polygonId: polygon.id });
          crossed = true;
          break;
        }
      }
    }
  }
  return issues;
}


export const CHARACTER_MESH_LIMITS = {
  vertices: 20_000,
  polygons: 10_000,
  polygonReferences: 100_000,
  coordinateMagnitude: 100_000,
  strokeWidth: 64,
  skeletonBones: 256,
  influencesPerVertex: 8,
  polygonVertices: 512,
  topologyComparisons: 250_000,
  identifierLength: 128,
} as const;

/**
 * Final commit boundary for editor-originated mesh changes.
 * UI disabled states are advisory; this function independently enforces Character Lock,
 * a valid rig, bounded resource use and structural mesh invariants before data is committed.
 * Non-fatal topology warnings remain editable so artists can repair an in-progress contour.
 */
export function commitCharacterMeshEdit(character: CharacterDNA, candidate: CharacterMesh): CharacterMesh | null {
  if (character.locked || !character.skeleton || !Array.isArray(candidate?.vertices) || !Array.isArray(candidate?.polygons)) {
    return null;
  }
  const rig = character.skeleton;
  if (typeof rig.rootBoneId !== 'string' || !Array.isArray(rig.bones) ||
      rig.bones.length > CHARACTER_MESH_LIMITS.skeletonBones ||
      rig.bones.some(bone => !bone || typeof bone !== 'object' ||
        typeof bone.id !== 'string' || typeof bone.name !== 'string' ||
        (bone.parentId !== null && typeof bone.parentId !== 'string'))) return null;
  if (validateSkeleton(rig).length > 0) return null;
  if (candidate.vertices.length > CHARACTER_MESH_LIMITS.vertices ||
      candidate.polygons.length > CHARACTER_MESH_LIMITS.polygons) return null;

  let polygonReferences = 0;
  for (const polygon of candidate.polygons) {
    if (!polygon || typeof polygon.id !== 'string' || !polygon.id.trim() ||
        polygon.id.length > CHARACTER_MESH_LIMITS.identifierLength ||
        !Array.isArray(polygon.vertexIds) || polygon.vertexIds.length < 3 ||
        polygon.vertexIds.length > CHARACTER_MESH_LIMITS.polygonVertices ||
        !Number.isInteger(polygon.layer) || polygon.layer < 0 || polygon.layer > 10_000 ||
        !Number.isFinite(polygon.strokeWidth) || polygon.strokeWidth < 0 ||
        polygon.strokeWidth > CHARACTER_MESH_LIMITS.strokeWidth) return null;
    polygonReferences += polygon.vertexIds.length;
    if (polygonReferences > CHARACTER_MESH_LIMITS.polygonReferences) return null;
  }
  for (const vertex of candidate.vertices) {
    if (!vertex || typeof vertex.id !== 'string' || !vertex.id.trim() ||
        vertex.id.length > CHARACTER_MESH_LIMITS.identifierLength ||
        !Number.isFinite(vertex.x) || !Number.isFinite(vertex.y) ||
        Math.abs(vertex.x) > CHARACTER_MESH_LIMITS.coordinateMagnitude ||
        Math.abs(vertex.y) > CHARACTER_MESH_LIMITS.coordinateMagnitude ||
        !vertex.weights || typeof vertex.weights !== 'object' || Array.isArray(vertex.weights) ||
        exceedsOwnKeyLimit(vertex.weights, CHARACTER_MESH_LIMITS.influencesPerVertex)) return null;
  }

  const errors = inspectCharacterMesh({ ...character, mesh: candidate })
    .filter(issue => issue.severity === 'error');
  if (errors.length) return null;
  return clone(candidate);
}
