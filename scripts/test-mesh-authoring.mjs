import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const out = mkdtempSync(join(root, '.rim-mesh-test-'));
writeFileSync(join(out, 'package.json'), '{"type":"commonjs"}');
try {
  const compile = spawnSync('tsc', [
    join(root, 'src/core/types.ts'),
    join(root, 'src/animation/skeleton.ts'),
    join(root, 'src/animation/meshDeformation.ts'),
    join(root, 'src/animation/characterSkinning.ts'),
    join(root, 'src/animation/meshAuthoring.ts'),
    '--target', 'ES2022', '--module', 'commonjs', '--outDir', out, '--strict', '--skipLibCheck',
  ], { stdio: 'inherit' });
  if (compile.status !== 0) process.exit(compile.status ?? 1);
  copyFileSync(join(root, 'src/animation/rigReadback.mjs'), join(out, 'animation/rigReadback.mjs'));
  const { createHumanoidSkeleton } = await import(`file://${join(out, 'animation/skeleton.js')}`);
  const { deformCharacterMesh, SkinningError } = await import(`file://${join(out, 'animation/meshDeformation.js')}`);
  const { drawCharacter } = await import(`file://${join(out, 'animation/characterSkinning.js')}`);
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
  assert.throws(() => deformCharacterMesh({ ...character, mesh: { vertices: [null], polygons: [] } }, { x: 0, y: 0 }),
    SkinningError, 'malformed imported vertex records fail with a domain error, not a raw TypeError');
  assert.throws(() => deformCharacterMesh({ ...character, mesh: { vertices: [{ id: 'v', x: 0, y: 0, weights: null }], polygons: [] } }, { x: 0, y: 0 }),
    SkinningError, 'missing influence maps are rejected before Object.entries');
  assert.throws(() => deformCharacterMesh({ ...character, mesh: { vertices: [], polygons: [{ id: 'p', vertexIds: ['a', 'b', 'missing'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }] } }, { x: 0, y: 0 }),
    SkinningError, 'dangling polygon references cannot escape into renderers');
  assert.throws(() => deformCharacterMesh({ ...character, skeleton: { ...character.skeleton, bones: [null] }, mesh }, { x: 0, y: 0 }),
    SkinningError, 'malformed imported rigs fail with a domain error before recursive skeleton evaluation');
  assert.throws(() => deformCharacterMesh({ ...character, skeleton: { ...character.skeleton, bones: [{ ...character.skeleton.bones[0], id: 17 }] }, mesh }, { x: 0, y: 0 }),
    SkinningError, 'non-string imported bone identifiers are rejected before rig evaluation');
  assert.throws(() => deformCharacterMesh({ ...character, proportions: null, mesh }, { x: 0, y: 0 }),
    SkinningError, 'malformed imported proportions fail with a skinning domain error');
  assert.throws(() => deformCharacterMesh({ ...character, mesh }, null),
    SkinningError, 'invalid render root positions fail with a skinning domain error');
  assert.throws(() => deformCharacterMesh({ ...character, mesh }, { x: 0, y: 0 }, null),
    SkinningError, 'malformed imported poses fail with a skinning domain error');

  // Preview/export must not retry a rejected mesh against the same corrupt rig.
  // The strict context proves these malformed projects return before drawing.
  const strictContext = new Proxy({}, {
    get(_target, property) {
      if (property === 'canvas') return {};
      return () => { throw new Error(`Unexpected canvas operation: ${String(property)}`); };
    },
    set() { return true; },
  });
  assert.doesNotThrow(() => drawCharacter(strictContext, {
    ...character, skeleton: { ...character.skeleton, bones: [null] }, mesh,
  }, { x: 0, y: 0 }), 'malformed skeletons must not crash the preview fallback');
  assert.doesNotThrow(() => drawCharacter(strictContext, { ...character, proportions: null, mesh }, { x: 0, y: 0 }),
    'malformed Character DNA proportions must not crash the preview fallback');
  assert.doesNotThrow(() => drawCharacter(strictContext, { ...character, mesh }, null),
    'invalid root positions must not crash the preview fallback');
  assert.throws(() => deformCharacterMesh({ ...character, mesh: { vertices: [], polygons: [{ id: 'huge', vertexIds: Array(513).fill('v'), fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }] } }, { x: 0, y: 0 }),
    SkinningError, 'oversized polygon topology is rejected before render-time work');
  assert.throws(() => deformCharacterMesh({ ...character, mesh }, { x: 0, y: 0 },
    Object.fromEntries(Array.from({ length: 257 }, (_, index) => [`pose-${index}`, 0]))),
    SkinningError, 'oversized pose maps are rejected before skeleton evaluation');
  assert.throws(() => deformCharacterMesh({ ...character, skeleton: { ...character.skeleton, bones: [{ ...character.skeleton.bones[0], id: 'b'.repeat(129) }] }, mesh }, { x: 0, y: 0 }),
    SkinningError, 'oversized bone identifiers are rejected before rig evaluation');
  assert.throws(() => deformCharacterMesh({ ...character, mesh: { vertices: [{ id: 'v', x: 0, y: 0, weights: { ['b'.repeat(129)]: 1 } }], polygons: [] } }, { x: 0, y: 0 }),
    SkinningError, 'oversized bone influence identifiers are rejected before map lookup');
  const duplicatePolygonIds = { vertices: [], polygons: [
    { id: 'same', vertexIds: ['a', 'b', 'c'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 },
    { id: 'same', vertexIds: ['d', 'e', 'f'], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 1 },
  ] };
  assert.throws(() => deformCharacterMesh({ ...character, mesh: duplicatePolygonIds }, { x: 0, y: 0 }),
    SkinningError, 'duplicate polygon identities are rejected before rendering');

  // Linear-blend skinning contract: a blended vertex must equal the weighted
  // sum of the same bind-space point transformed independently by each bone.
  const armId = 'upper-arm-right';
  const forearmId = 'forearm-right';
  assert.ok(character.skeleton.bones.some(bone => bone.id === armId));
  assert.ok(character.skeleton.bones.some(bone => bone.id === forearmId));
  const bindPoint = { x: 18, y: -34 };
  const makeInfluenceCharacter = weights => ({
    ...character,
    mesh: {
      vertices: [{ id: 'probe', ...bindPoint, weights }],
      polygons: [],
    },
  });
  const animatedPose = { [armId]: 58, [forearmId]: -72, torso: 14, head: -9 };
  const armOnly = deformCharacterMesh(makeInfluenceCharacter({ [armId]: 1 }), { x: 120, y: 80 }, animatedPose).vertices[0];
  const forearmOnly = deformCharacterMesh(makeInfluenceCharacter({ [forearmId]: 1 }), { x: 120, y: 80 }, animatedPose).vertices[0];
  const blended = deformCharacterMesh(makeInfluenceCharacter({ [armId]: 0.25, [forearmId]: 0.75 }), { x: 120, y: 80 }, animatedPose).vertices[0];
  assert.ok(Math.abs(blended.x - (armOnly.x * 0.25 + forearmOnly.x * 0.75)) < 1e-8,
    'multi-bone X deformation is the normalized weighted sum of each bone transform');
  assert.ok(Math.abs(blended.y - (armOnly.y * 0.25 + forearmOnly.y * 0.75)) < 1e-8,
    'multi-bone Y deformation is the normalized weighted sum of each bone transform');

  // Complex animation regression: exercise every authored mesh vertex over a
  // long deterministic pose/proportion/root-motion sequence, not just one pose.
  let animatedFrames = 0;
  let largestDisplacement = 0;
  for (let frame = 1; frame <= 240; frame += 1) {
    const phase = frame * Math.PI * 2 / 48;
    const animatedCharacter = {
      ...character,
      proportions: {
        headScale: 0.75 + 0.2 * Math.sin(phase * 0.5),
        torsoScale: 0.85 + 0.12 * Math.cos(phase * 0.75),
        limbScale: 0.9 + 0.18 * Math.sin(phase),
      },
    };
    const pose = {
      'upper-arm-right': 65 * Math.sin(phase),
      'forearm-right': 105 * Math.cos(phase * 0.8),
      'upper-arm-left': -58 * Math.cos(phase * 0.9),
      'forearm-left': -92 * Math.sin(phase * 0.7),
      'thigh-left': 32 * Math.sin(phase),
      'shin-left': 48 * Math.cos(phase),
      'thigh-right': -32 * Math.sin(phase),
      'shin-right': -48 * Math.cos(phase),
      torso: 12 * Math.sin(phase * 0.5),
      head: 18 * Math.cos(phase * 0.4),
    };
    const root = { x: 320 + frame * 0.75, y: 180 + 14 * Math.sin(phase) };
    const result = deformCharacterMesh({ ...animatedCharacter, mesh }, root, pose);
    assert.equal(result.vertices.length, mesh.vertices.length, `frame ${frame} preserves vertex cardinality`);
    assert.equal(result.polygons.length, mesh.polygons.length, `frame ${frame} preserves polygon cardinality`);
    for (let index = 0; index < result.vertices.length; index += 1) {
      const vertex = result.vertices[index];
      assert.ok(Number.isFinite(vertex.x) && Number.isFinite(vertex.y), `frame ${frame} vertex ${vertex.id} remains finite`);
      largestDisplacement = Math.max(largestDisplacement, Math.hypot(vertex.x - mesh.vertices[index].x, vertex.y - mesh.vertices[index].y));
    }
    for (const polygon of result.polygons) {
      assert.ok(polygon.vertexIds.every(id => result.vertices.some(vertex => vertex.id === id)),
        `frame ${frame} polygon ${polygon.id} retains valid vertex references`);
    }
    if (frame % 24 === 0) {
      const repeated = deformCharacterMesh({ ...animatedCharacter, mesh }, root, pose);
      assert.deepEqual(repeated, result, `frame ${frame} deformation is deterministic`);
    }
    animatedFrames += 1;
  }
  assert.equal(animatedFrames, 240, 'the stress suite covers ten seconds at 24 fps');
  assert.ok(largestDisplacement > 10, 'the animation exercises meaningful joint and proportion deformation');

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
  assert.ok(inspectCharacterMesh({ ...character, mesh: { vertices: [null], polygons: [] } }).some(issue => issue.code === 'vertex-record'),
    'mesh QC reports malformed imported vertex records without throwing');
  assert.ok(inspectCharacterMesh({ ...character, mesh: { vertices: [{ ...first, id: 42 }], polygons: [] } }).some(issue => issue.code === 'vertex-id-empty'),
    'mesh QC treats non-string vertex IDs as invalid instead of throwing');
  assert.ok(inspectCharacterMesh({ ...character, mesh: { vertices: [], polygons: [null] } }).some(issue => issue.code === 'polygon-record'),
    'mesh QC reports malformed imported polygon records without throwing');
  assert.ok(inspectCharacterMesh({ ...character, mesh: { vertices: [], polygons: [{ id: 7, vertexIds: [], fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }] } }).some(issue => issue.code === 'polygon-id-empty'),
    'mesh QC treats non-string polygon IDs as invalid instead of throwing');
  assert.ok(inspectCharacterMesh({ ...character, mesh: { vertices: [], polygons: [{ id: 'oversized', vertexIds: Array(513).fill('v'), fill: '#fff', stroke: '#000', strokeWidth: 1, layer: 0 }] } }).some(issue => issue.code === 'polygon-complexity'),
    'mesh QC refuses quadratic topology scans for oversized polygons');
  assert.ok(inspectCharacterMesh({ ...character, mesh: { vertices: Array(20_001).fill(first), polygons: [] } }).some(issue => issue.code === 'mesh-resource-limit'),
    'mesh QC short-circuits above the total resource budget');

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
