import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = mkdtempSync(join(root, '.rim-mesh-test-'));
writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}');
try {
  const compile = spawnSync('tsc', [
    join(root, 'src/core/types.ts'),
    join(root, 'src/animation/skeleton.ts'),
    join(root, 'src/animation/meshDeformation.ts'),
    join(root, 'src/animation/meshAuthoring.ts'),
    '--target', 'ES2022', '--module', 'commonjs', '--outDir', out, '--strict', '--skipLibCheck',
  ], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);
  const { createHumanoidSkeleton } = await import(`file://${join(out, 'animation/skeleton.js')}`);
  const { deformCharacterMesh } = await import(`file://${join(out, 'animation/meshDeformation.js')}`);
  const {
    createHumanoidMesh, addMeshVertex, moveMeshVertex, deleteMeshVertex,
    setMeshVertexWeight, addMeshPolygon, updateMeshPolygon, deleteMeshPolygon,
    inspectCharacterMesh,
  } = await import(`file://${join(out, 'animation/meshAuthoring.js')}`);

  const character = {
    id: 'c', name: 'Test', description: '', palette: ['#35594e', '#d9b99a', '#292522'],
    locked: false, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton: createHumanoidSkeleton(),
  };
  const mesh = createHumanoidMesh(character);
  const scaledCharacter = { ...character, proportions: { headScale: 1.6, torsoScale: 0.7, limbScale: 1.25 } };
  const scaledMesh = createHumanoidMesh(scaledCharacter);
  assert.deepEqual(scaledMesh, mesh, 'mesh authoring always uses the original bind pose, independent of display proportions');
  const baselineDeformation = deformCharacterMesh({ ...character, mesh }, { x: 0, y: 0 });
  const scaledDeformation = deformCharacterMesh({ ...scaledCharacter, mesh: scaledMesh }, { x: 0, y: 0 });
  assert.notDeepEqual(scaledDeformation.vertices, baselineDeformation.vertices, 'DNA proportions are applied during mesh deformation');
  assert.ok(mesh.vertices.length >= 40);
  assert.ok(mesh.polygons.length >= 12);
  assert.deepEqual(inspectCharacterMesh({ ...character, mesh }), []);
  const clearedMesh = { vertices: [], polygons: [] };
  assert.equal(inspectCharacterMesh({ ...character, mesh: clearedMesh })[0]?.code, 'mesh-empty', 'cleared mesh is a recoverable authoring state');
  assert.equal(inspectCharacterMesh({ ...character, mesh: { vertices: mesh.vertices, polygons: [] } })[0]?.code, 'mesh-no-polygons', 'vertex-only mesh warns that it will not render');

  const first = mesh.vertices[0];
  const moved = moveMeshVertex(mesh, first.id, first.x + 5, first.y + 8);
  assert.equal(moved.vertices[0].x, first.x + 5);
  assert.equal(mesh.vertices[0].x, first.x, 'mesh edits are immutable');
  assert.equal(moveMeshVertex(mesh, first.id, Number.NaN, 0), mesh, 'non-finite edits are rejected');

  const weighted = setMeshVertexWeight(mesh, first.id, 'torso', 0.25);
  assert.ok(Math.abs(Object.values(weighted.vertices[0].weights).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  const extra = addMeshVertex(mesh, { id: 'extra', x: 1, y: 2, weights: { pelvis: 2 } });
  assert.equal(extra.vertices.at(-1).weights.pelvis, 1);
  assert.equal(addMeshVertex(extra, { id: 'extra', x: 0, y: 0, weights: { pelvis: 1 } }), extra);
  assert.equal(addMeshVertex(extra, { id: 'negative-weight', x: 0, y: 0, weights: { pelvis: -1, torso: 2 } }), extra,
    'negative input weights are rejected instead of silently discarded');
  assert.equal(addMeshVertex(extra, { id: 'nan-weight', x: 0, y: 0, weights: { pelvis: Number.NaN } }), extra,
    'non-finite input weights are rejected');
  const corruptWeights = { ...mesh, vertices: mesh.vertices.map((vertex, index) =>
    index === 0 ? { ...vertex, weights: { pelvis: -0.5, torso: 1.5 } } : vertex) };
  assert.equal(setMeshVertexWeight(corruptWeights, first.id, 'torso', 0.25), corruptWeights,
    'weight editing refuses to normalize already-corrupt data');
  assert.equal(addMeshVertex(extra, { id: 'bad', x: 0, y: 0, weights: { ghost: 1 } }).vertices.at(-1).id, 'bad',
    'authoring can create a vertex; QC separately reports missing bone influences');

  const polygon = addMeshPolygon(extra, {
    id: 'extra-poly', vertexIds: [first.id, mesh.vertices[1].id, mesh.vertices[2].id],
    fill: '#ffffff', stroke: '#000000', strokeWidth: 1, layer: 1,
  });
  assert.equal(polygon.polygons.length, mesh.polygons.length + 1);
  assert.equal(addMeshPolygon(extra, {
    id: 'invalid-style', vertexIds: [first.id, mesh.vertices[1].id, mesh.vertices[2].id],
    fill: '', stroke: '#000000', strokeWidth: 1, layer: 0,
  }), extra, 'empty styles are rejected');
  const restyled = updateMeshPolygon(polygon, 'extra-poly', { layer: 3, strokeWidth: 4, fill: '#123456' });
  assert.equal(restyled.polygons.at(-1).layer, 3);
  assert.equal(restyled.polygons.at(-1).strokeWidth, 4);
  assert.equal(restyled.polygons.at(-1).fill, '#123456');
  assert.equal(updateMeshPolygon(restyled, 'extra-poly', { layer: -1 }), restyled, 'invalid layer updates are rejected');
  assert.equal(deleteMeshPolygon(restyled, 'extra-poly').polygons.length, mesh.polygons.length);

  const deleted = deleteMeshVertex(polygon, 'extra');
  assert.equal(deleted.vertices.some(vertex => vertex.id === 'extra'), false);
  assert.equal(deleted.polygons.some(item => item.vertexIds.includes('extra')), false);
  assert.equal(deleteMeshVertex(mesh, 'not-found'), mesh);

  const duplicateVertex = { ...mesh, vertices: [...mesh.vertices, { ...first }] };
  assert.ok(inspectCharacterMesh({ ...character, mesh: duplicateVertex }).some(issue => issue.code === 'vertex-id-duplicate'));
  const duplicatePolygon = { ...mesh, polygons: [...mesh.polygons, { ...mesh.polygons[0] }] };
  assert.ok(inspectCharacterMesh({ ...character, mesh: duplicatePolygon }).some(issue => issue.code === 'polygon-id-duplicate'));
  assert.ok(inspectCharacterMesh({ ...character, mesh: { ...mesh, vertices: [{ ...first, weights: { ghost: 1 } }] } }).some(issue => issue.code === 'bone-missing'));

  const crossing = {
    vertices: [
      { id: 'a', x: 0, y: 0, weights: { pelvis: 1 } },
      { id: 'b', x: 10, y: 10, weights: { pelvis: 1 } },
      { id: 'c', x: 0, y: 10, weights: { pelvis: 1 } },
      { id: 'd', x: 10, y: 0, weights: { pelvis: 1 } },
    ],
    polygons: [{ id: 'cross', vertexIds: ['a', 'b', 'c', 'd'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }],
  };
  assert.ok(inspectCharacterMesh({ ...character, mesh: crossing }).some(issue => issue.code === 'polygon-self-intersection'));
  const malformed = {
    vertices: [{ id: 'v', x: 0, y: 0, weights: { pelvis: 1 } }],
    polygons: [{ id: 'bad', vertexIds: ['v', 'v', 'missing'], fill: '#fff', stroke: '#000', strokeWidth: -1, layer: -1 }],
  };
  const malformedIssues = inspectCharacterMesh({ ...character, mesh: malformed });
  assert.ok(malformedIssues.some(issue => issue.code === 'polygon-style'));
  assert.ok(malformedIssues.some(issue => issue.code === 'polygon-duplicate-vertex'));
  console.log('PASS: mesh authoring, immutable edits, polygon styling, duplicate-ID QC, topology QC and weight validation');
} finally {
  rmSync(out, { recursive: true, force: true });
}
