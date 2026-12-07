import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = mkdtempSync(join(root, '.rim-mesh-domain-test-'));
writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}');
try {
  const sources = [
    'src/core/types.ts',
    'src/animation/interpolate.ts',
    'src/animation/skeleton.ts',
    'src/animation/meshDeformation.ts',
    'src/animation/meshAuthoring.ts',
  ].map(path => join(root, path));
  const compile = spawnSync('tsc', [
    ...sources, '--target', 'ES2022', '--module', 'commonjs',
    '--outDir', out, '--strict', '--skipLibCheck',
  ], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);

  const { createHumanoidSkeleton } = await import(`file://${join(out, 'animation/skeleton.js')}`);
  const { createHumanoidMesh, commitCharacterMeshEdit, inspectCharacterMesh, CHARACTER_MESH_LIMITS } =
    await import(`file://${join(out, 'animation/meshAuthoring.js')}`);
  const skeleton = createHumanoidSkeleton();
  const character = {
    id: 'domain-test', name: 'Domain test', description: '', palette: [],
    locked: false, referenceAssetIds: [],
    proportions: { headScale: 1, torsoScale: 1, limbScale: 1 },
    appearance: { hair: '', eyes: '', clothing: '', accessories: [] },
    skeleton,
  };
  const validMesh = createHumanoidMesh(character);
  const accepted = commitCharacterMeshEdit(character, validMesh);
  assert.ok(accepted, 'valid generated mesh is accepted');
  assert.notEqual(accepted, validMesh, 'committed mesh is detached from mutable editor preview state');
  assert.equal(commitCharacterMeshEdit({ ...character, locked: true }, validMesh), null,
    'Character Lock is enforced at the commit boundary');
  assert.equal(commitCharacterMeshEdit({ ...character, skeleton: undefined }, validMesh), null,
    'meshes without a valid rig cannot be committed');

  const rootBone = skeleton.rootBoneId;
  const validVertex = { id: 'v', x: 0, y: 0, weights: { [rootBone]: 1 } };
  const emptyPolygonMesh = { vertices: [validVertex], polygons: [] };
  assert.ok(commitCharacterMeshEdit(character, emptyPolygonMesh),
    'non-fatal authoring warnings do not prevent incremental editing');

  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [{ ...validVertex, weights: { ghost: 1 } }], polygons: [],
  }), null, 'unknown bone influences are rejected');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [{ ...validVertex, x: Number.POSITIVE_INFINITY }], polygons: [],
  }), null, 'non-finite geometry is rejected');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [{ ...validVertex, x: CHARACTER_MESH_LIMITS.coordinateMagnitude + 1 }], polygons: [],
  }), null, 'coordinates outside the documented authoring envelope are rejected');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [null], polygons: [],
  }), null, 'malformed null vertex records are rejected without throwing');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [validVertex],
    polygons: [{ id: 'bad-layer', vertexIds: ['v', 'v2', 'v3'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 10_001 }],
  }), null, 'excessive polygon layers are rejected');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [validVertex],
    polygons: [{ id: 'complex', vertexIds: Array(CHARACTER_MESH_LIMITS.polygonVertices + 1).fill('v'), fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }],
  }), null, 'per-polygon vertex ceilings reject quadratic-time topology workloads');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [{ ...validVertex, weights: Object.fromEntries(Array.from({ length: CHARACTER_MESH_LIMITS.influencesPerVertex + 1 }, (_, i) => ['bone-' + i, 1])) }],
    polygons: [],
  }), null, 'per-vertex influence ceilings reject unbounded skinning work');
  assert.equal(commitCharacterMeshEdit({ ...character, skeleton: { ...skeleton, bones: [null] } }, emptyPolygonMesh), null,
    'malformed null bone records are rejected without throwing');
  assert.equal(commitCharacterMeshEdit({ ...character, skeleton: { ...skeleton, bones: [{ ...skeleton.bones[0], id: 17 }] } }, emptyPolygonMesh), null,
    'non-string bone identifiers are rejected before rig validation');
  assert.equal(commitCharacterMeshEdit({ ...character, skeleton: { ...skeleton, rootBoneId: 17 } }, emptyPolygonMesh), null,
    'non-string root identifiers are rejected before rig validation');
  assert.equal(commitCharacterMeshEdit({ ...character, skeleton: { ...skeleton, bones: Array(CHARACTER_MESH_LIMITS.skeletonBones + 1).fill(skeleton.bones[0]) } }, emptyPolygonMesh), null,
    'skeleton bone ceilings reject pathological hierarchy depth');

  const topologyVertices = Array.from({ length: CHARACTER_MESH_LIMITS.polygonVertices }, (_, index) => {
    const angle = index * Math.PI * 2 / CHARACTER_MESH_LIMITS.polygonVertices;
    return { id: `topology-${index}`, x: Math.cos(angle) * 100, y: Math.sin(angle) * 100, weights: { [rootBone]: 1 } };
  });
  const topologyIds = topologyVertices.map(vertex => vertex.id);
  const topologyBudgetIssues = inspectCharacterMesh({ ...character, mesh: {
    vertices: topologyVertices,
    polygons: [0, 1].map(index => ({
      id: `topology-poly-${index}`, vertexIds: topologyIds,
      fill: '#fff', stroke: '#000', strokeWidth: 1, layer: index,
    })),
  } });
  assert.ok(topologyBudgetIssues.some(issue => issue.code === 'polygon-topology-budget'),
    'mesh QC enforces one aggregate ceiling across quadratic polygon-intersection scans');
  const rigBudgetIssues = inspectCharacterMesh({
    ...character,
    skeleton: { ...skeleton, bones: Array(CHARACTER_MESH_LIMITS.skeletonBones + 1).fill(skeleton.bones[0]) },
    mesh: emptyPolygonMesh,
  });
  assert.ok(rigBudgetIssues.some(issue => issue.code === 'mesh-rig-resource-limit'),
    'mesh QC short-circuits oversized imported rigs before traversing their bone records');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [validVertex, { ...validVertex }], polygons: [],
  }), null, 'duplicate vertex identities are rejected');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [validVertex],
    polygons: [{ id: 'bad', vertexIds: ['v', 'missing', 'v3'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }],
  }), null, 'dangling polygon references are rejected');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: Array.from({ length: CHARACTER_MESH_LIMITS.vertices + 1 }, (_, i) =>
      ({ id: 'v' + i, x: 0, y: 0, weights: { [rootBone]: 1 } })),
    polygons: [],
  }), null, 'vertex resource ceiling is enforced before expensive topology inspection');
  assert.equal(commitCharacterMeshEdit(character, {
    vertices: [validVertex],
    polygons: [{ id: 'large', vertexIds: Array(CHARACTER_MESH_LIMITS.polygonReferences + 1).fill('v'), fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }],
  }), null, 'polygon-reference budget is enforced before topology inspection');
  console.log('PASS: Character Lock, skeleton validity, detached commits, malformed data rejection and mesh resource budgets');
} finally {
  rmSync(out, { recursive: true, force: true });
}
