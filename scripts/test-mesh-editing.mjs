import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const out = mkdtempSync(join(root, '.rim-mesh-test-'));
writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}');
try {
  const compile = spawnSync('tsc', [join(root, 'src/core/types.ts'), join(root, 'src/core/meshEditing.ts'), '--target', 'ES2022', '--module', 'commonjs', '--outDir', out, '--strict', '--skipLibCheck'], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);
  const { createProject } = await import(`file://${join(out, 'core/types.js')}`);
  const { addMeshVertex, moveMeshVertex, deleteMeshVertex, setMeshVertexInfluence, addMeshPolygon, updateMeshPolygon, deleteMeshPolygon, validateCharacterMesh } = await import(`file://${join(out, 'core/meshEditing.js')}`);
  const rig = { rootBoneId: 'root', bones: [{ id: 'root', name: 'Root', parentId: null, length: 20, restAngle: 0, rotation: 0, minRotation: -90, maxRotation: 90 }] };
  const dna = { id: 'character', name: 'Test', description: '', palette: [], locked: false, referenceAssetIds: [], proportions: { headScale: 1, torsoScale: 1, limbScale: 1 }, appearance: { hair: '', eyes: '', clothing: '', accessories: [] }, skeleton: rig };
  const locked = { ...dna, locked: true };
  assert.equal(addMeshVertex(locked, { x: 0, y: 0 }, 'root'), locked, 'Character Lock blocks mesh authoring');
  let character = addMeshVertex(dna, { x: 0, y: 0 }, 'root');
  character = addMeshVertex(character, { x: 40, y: 0 }, 'root');
  character = addMeshVertex(character, { x: 40, y: 40 }, 'root');
  character = addMeshVertex(character, { x: 0, y: 40 }, 'root');
  const ids = character.mesh.vertices.map((v) => v.id);
  assert.equal(validateCharacterMesh(character.mesh, rig).length, 0, 'four authored vertices have valid weights and coordinates');
  const before = character;
  character = addMeshPolygon(character, ids, { fill: '#345678', stroke: '#111111', strokeWidth: 2, layer: 0 });
  assert.equal(character.mesh.polygons.length, 1, 'valid polygon is committed');
  assert.notEqual(character, before);
  assert.equal(addMeshPolygon(character, [ids[0], ids[1], ids[0]], { fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }), character, 'duplicate polygon vertices are rejected');
  const polygonId = character.mesh.polygons[0].id;
  character = updateMeshPolygon(character, polygonId, { layer: 3, strokeWidth: 4 });
  assert.equal(character.mesh.polygons[0].layer, 3);
  assert.equal(character.mesh.polygons[0].strokeWidth, 4);
  character = moveMeshVertex(character, ids[2], { x: 50, y: 45 });
  assert.deepEqual({ x: character.mesh.vertices[2].x, y: character.mesh.vertices[2].y }, { x: 50, y: 45 });
  character = setMeshVertexInfluence(character, ids[0], 'root', 0.4);
  assert.equal(character.mesh.vertices[0].weights.root, 1, 'influence weights normalize after edits');
  assert.equal(setMeshVertexInfluence(character, ids[0], 'unknown', 0.5), character, 'unknown bones are rejected');
  assert.equal(setMeshVertexInfluence(character, ids[0], 'root', 0), character, 'the last positive influence cannot be removed');
  assert.equal(addMeshPolygon(character, ids, { fill: '#fff', stroke: '#111111', strokeWidth: 2, layer: 0 }), character, 'invalid polygon colors are rejected');
  character = deleteMeshVertex(character, ids[1]);
  assert.equal(character.mesh.vertices.some((v) => v.id === ids[1]), false);
  assert.equal(character.mesh.polygons.length, 0, 'deleting a vertex also removes dependent polygons');
  character = deleteMeshPolygon({ ...character, mesh: { ...character.mesh, polygons: [{ id: 'temporary', vertexIds: [ids[0], ids[2], ids[3]], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }] } }, 'temporary');
  assert.equal(character.mesh.polygons.length, 0);
  const bowTie = { vertices: [
    { id: 'a', x: 0, y: 0, weights: { root: 1 } }, { id: 'b', x: 40, y: 40, weights: { root: 1 } },
    { id: 'c', x: 0, y: 40, weights: { root: 1 } }, { id: 'd', x: 40, y: 0, weights: { root: 1 } },
  ], polygons: [{ id: 'crossed', vertexIds: ['a', 'b', 'c', 'd'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }] };
  assert.ok(validateCharacterMesh(bowTie, rig).some((issue) => issue.code === 'self-intersection'), 'QC detects self-intersecting contours');
  assert.ok(validateCharacterMesh({ vertices: [], polygons: [{ id: 'bad', vertexIds: ['x', 'y', 'z'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }] }, rig).some((issue) => issue.code === 'unknown-vertex'));
  console.log('PASS: mesh authoring mutations, Character Lock, normalized weights, topology validation and self-intersection QC');
} finally {
  rmSync(out, { recursive: true, force: true });
}
