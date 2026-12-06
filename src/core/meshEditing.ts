import type { CharacterDNA, CharacterMesh, SkinPolygon, SkinVertex } from './types';
import { uid } from './types';

export type MeshIssueCode =
  | 'duplicate-vertex-id' | 'duplicate-polygon-id' | 'non-finite-coordinate'
  | 'missing-influence' | 'invalid-weight' | 'unknown-bone'
  | 'short-polygon' | 'duplicate-polygon-vertex' | 'unknown-vertex'
  | 'zero-area' | 'self-intersection';

export type MeshIssue = { code: MeshIssueCode; message: string; entityId?: string };

const finite = (value: number): boolean => Number.isFinite(value);
const cross = (a: SkinVertex, b: SkinVertex, c: SkinVertex): number =>
  (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

function onSegment(a: SkinVertex, b: SkinVertex, p: SkinVertex): boolean {
  return Math.abs(cross(a, b, p)) < 1e-8 &&
    p.x >= Math.min(a.x, b.x) - 1e-8 && p.x <= Math.max(a.x, b.x) + 1e-8 &&
    p.y >= Math.min(a.y, b.y) - 1e-8 && p.y <= Math.max(a.y, b.y) + 1e-8;
}
function segmentsIntersect(a: SkinVertex, b: SkinVertex, c: SkinVertex, d: SkinVertex): boolean {
  const abC = cross(a, b, c), abD = cross(a, b, d);
  const cdA = cross(c, d, a), cdB = cross(c, d, b);
  if (((abC > 0 && abD < 0) || (abC < 0 && abD > 0)) &&
      ((cdA > 0 && cdB < 0) || (cdA < 0 && cdB > 0))) return true;
  return (Math.abs(abC) < 1e-8 && onSegment(a, b, c)) ||
    (Math.abs(abD) < 1e-8 && onSegment(a, b, d)) ||
    (Math.abs(cdA) < 1e-8 && onSegment(c, d, a)) ||
    (Math.abs(cdB) < 1e-8 && onSegment(c, d, b));
}

/** Performs structural and geometric checks before a mesh is rendered or exported. */
export function validateCharacterMesh(mesh: CharacterMesh, skeleton: CharacterDNA['skeleton']): MeshIssue[] {
  const issues: MeshIssue[] = [];
  const vertices = new Map<string, SkinVertex>();
  const polygons = new Set<string>();
  const bones = new Set(skeleton?.bones.map((bone) => bone.id) ?? []);
  for (const vertex of mesh.vertices) {
    if (vertices.has(vertex.id)) issues.push({ code: 'duplicate-vertex-id', message: `Duplicate vertex id "${vertex.id}"`, entityId: vertex.id });
    vertices.set(vertex.id, vertex);
    if (!finite(vertex.x) || !finite(vertex.y)) issues.push({ code: 'non-finite-coordinate', message: `Vertex "${vertex.id}" has non-finite coordinates`, entityId: vertex.id });
    const influences = Object.entries(vertex.weights ?? {});
    if (!influences.length || influences.every(([, weight]) => weight === 0)) issues.push({ code: 'missing-influence', message: `Vertex "${vertex.id}" has no positive bone influence`, entityId: vertex.id });
    for (const [boneId, weight] of influences) {
      if (!bones.has(boneId)) issues.push({ code: 'unknown-bone', message: `Vertex "${vertex.id}" references unknown bone "${boneId}"`, entityId: vertex.id });
      if (!finite(weight) || weight < 0 || weight > 1) issues.push({ code: 'invalid-weight', message: `Vertex "${vertex.id}" has invalid weight for "${boneId}"`, entityId: vertex.id });
    }
  }
  for (const polygon of mesh.polygons) {
    if (polygons.has(polygon.id)) issues.push({ code: 'duplicate-polygon-id', message: `Duplicate polygon id "${polygon.id}"`, entityId: polygon.id });
    polygons.add(polygon.id);
    if (polygon.vertexIds.length < 3) {
      issues.push({ code: 'short-polygon', message: `Polygon "${polygon.id}" needs at least three vertices`, entityId: polygon.id });
      continue;
    }
    if (new Set(polygon.vertexIds).size !== polygon.vertexIds.length) {
      issues.push({ code: 'duplicate-polygon-vertex', message: `Polygon "${polygon.id}" repeats a vertex`, entityId: polygon.id });
      continue;
    }
    const points = polygon.vertexIds.map((id) => vertices.get(id));
    if (points.some((point) => !point)) {
      issues.push({ code: 'unknown-vertex', message: `Polygon "${polygon.id}" references a missing vertex`, entityId: polygon.id });
      continue;
    }
    const ring = points as SkinVertex[];
    let twiceArea = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      twiceArea += a.x * b.y - b.x * a.y;
    }
    if (Math.abs(twiceArea) < 1e-6) issues.push({ code: 'zero-area', message: `Polygon "${polygon.id}" has zero area`, entityId: polygon.id });
    let crossed = false;
    for (let i = 0; i < ring.length && !crossed; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      for (let j = i + 1; j < ring.length; j++) {
        if (j === i || j === (i + 1) % ring.length || (j + 1) % ring.length === i) continue;
        if (segmentsIntersect(a, b, ring[j], ring[(j + 1) % ring.length])) { crossed = true; break; }
      }
    }
    if (crossed) issues.push({ code: 'self-intersection', message: `Polygon "${polygon.id}" intersects itself`, entityId: polygon.id });
  }
  return issues;
}

function editable(character: CharacterDNA): character is CharacterDNA & { skeleton: NonNullable<CharacterDNA['skeleton']> } {
  return !character.locked && Boolean(character.skeleton);
}
function withMesh(character: CharacterDNA, mesh: CharacterMesh): CharacterDNA {
  return { ...character, mesh };
}

/** Adds a bind-space vertex with a full initial influence on an existing bone. */
export function addMeshVertex(character: CharacterDNA, point: { x: number; y: number }, boneId: string): CharacterDNA {
  if (!editable(character) || !finite(point.x) || !finite(point.y) ||
      !character.skeleton.bones.some((bone) => bone.id === boneId) ||
      (character.mesh?.vertices.length ?? 0) >= 20000) return character;
  const mesh = character.mesh ?? { vertices: [], polygons: [] };
  return withMesh(character, { ...mesh, vertices: [...mesh.vertices, { id: uid(), x: point.x, y: point.y, weights: { [boneId]: 1 } }] });
}

export function moveMeshVertex(character: CharacterDNA, vertexId: string, point: { x: number; y: number }): CharacterDNA {
  if (!editable(character) || !finite(point.x) || !finite(point.y) || !character.mesh?.vertices.some((v) => v.id === vertexId)) return character;
  return withMesh(character, { ...character.mesh, vertices: character.mesh.vertices.map((v) => v.id === vertexId ? { ...v, x: point.x, y: point.y } : v) });
}

export function deleteMeshVertex(character: CharacterDNA, vertexId: string): CharacterDNA {
  if (!editable(character) || !character.mesh?.vertices.some((v) => v.id === vertexId)) return character;
  const mesh = { vertices: character.mesh.vertices.filter((v) => v.id !== vertexId), polygons: character.mesh.polygons.filter((p) => !p.vertexIds.includes(vertexId)) };
  return withMesh(character, mesh);
}

export function setMeshVertexInfluence(character: CharacterDNA, vertexId: string, boneId: string, weight: number): CharacterDNA {
  if (!editable(character) || !finite(weight) || weight < 0 || weight > 1 ||
      !character.skeleton.bones.some((bone) => bone.id === boneId) || !character.mesh?.vertices.some((v) => v.id === vertexId)) return character;
  const vertices = character.mesh.vertices.map((vertex) => {
    if (vertex.id !== vertexId) return vertex;
    const weights = { ...vertex.weights };
    if (weight === 0) delete weights[boneId]; else weights[boneId] = weight;
    const total = Object.values(weights).reduce((sum, value) => sum + value, 0);
    if (!Number.isFinite(total) || total <= 0) return vertex;
    for (const key of Object.keys(weights)) weights[key] /= total;
    return { ...vertex, weights };
  });
  return withMesh(character, { ...character.mesh, vertices });
}

export function addMeshPolygon(character: CharacterDNA, vertexIds: string[], style: Pick<SkinPolygon, 'fill' | 'stroke' | 'strokeWidth' | 'layer'>): CharacterDNA {
  if (!editable(character) || !character.mesh || character.mesh.polygons.length >= 10000 ||
      !/^#[0-9a-f]{6}$/i.test(style.fill) || !/^#[0-9a-f]{6}$/i.test(style.stroke) ||
      !finite(style.strokeWidth) || style.strokeWidth < 0 || style.strokeWidth > 512 ||
      !Number.isInteger(style.layer) || style.layer < -10000 || style.layer > 10000 ||
      vertexIds.length < 3 || vertexIds.length > 256 || new Set(vertexIds).size !== vertexIds.length ||
      vertexIds.some((id) => !character.mesh?.vertices.some((vertex) => vertex.id === id))) return character;
  const polygon: SkinPolygon = { id: uid(), vertexIds: [...vertexIds], ...style };
  const mesh = { ...character.mesh, polygons: [...character.mesh.polygons, polygon] };
  if (validateCharacterMesh(mesh, character.skeleton).some((issue) => issue.entityId === polygon.id)) return character;
  return withMesh(character, mesh);
}

export function updateMeshPolygon(character: CharacterDNA, polygonId: string, patch: Partial<Pick<SkinPolygon, 'fill' | 'stroke' | 'strokeWidth' | 'layer'>>): CharacterDNA {
  if (!editable(character) || !character.mesh?.polygons.some((p) => p.id === polygonId)) return character;
  if (patch.fill !== undefined && !/^#[0-9a-f]{6}$/i.test(patch.fill)) return character;
  if (patch.stroke !== undefined && !/^#[0-9a-f]{6}$/i.test(patch.stroke)) return character;
  if (patch.strokeWidth !== undefined && (!finite(patch.strokeWidth) || patch.strokeWidth < 0 || patch.strokeWidth > 512)) return character;
  if (patch.layer !== undefined && (!Number.isInteger(patch.layer) || patch.layer < -10000 || patch.layer > 10000)) return character;
  return withMesh(character, { ...character.mesh, polygons: character.mesh.polygons.map((p) => p.id === polygonId ? { ...p, ...patch } : p) });
}

export function deleteMeshPolygon(character: CharacterDNA, polygonId: string): CharacterDNA {
  if (!editable(character) || !character.mesh?.polygons.some((p) => p.id === polygonId)) return character;
  return withMesh(character, { ...character.mesh, polygons: character.mesh.polygons.filter((p) => p.id !== polygonId) });
}
