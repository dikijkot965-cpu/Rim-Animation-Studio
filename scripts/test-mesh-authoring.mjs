import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const root=resolve(import.meta.dirname,'..');const out=mkdtempSync(join(root,'.rim-mesh-test-'));
writeFileSync(join(out,'package.json'),'{"type":"commonjs"}');
try{
 const compile=spawnSync('tsc',[join(root,'src/core/types.ts'),join(root,'src/animation/skeleton.ts'),join(root,'src/animation/meshAuthoring.ts'),'--target','ES2022','--module','commonjs','--outDir',out,'--strict','--skipLibCheck'],{stdio:'inherit'});
 if(compile.status!==0)process.exit(compile.status??1);
 const {createHumanoidSkeleton}=await import('file://'+join(out,'animation/skeleton.js'));
 const {createHumanoidMesh,addMeshVertex,moveMeshVertex,deleteMeshVertex,setMeshVertexWeight,addMeshPolygon,inspectCharacterMesh}=await import('file://'+join(out,'animation/meshAuthoring.js'));
 const character={id:'c',name:'Test',description:'',palette:['#35594e','#d9b99a','#292522'],locked:false,referenceAssetIds:[],proportions:{headScale:1,torsoScale:1,limbScale:1},appearance:{hair:'',eyes:'',clothing:'',accessories:[]},skeleton:createHumanoidSkeleton()};
 const mesh=createHumanoidMesh(character);assert.ok(mesh.vertices.length>=40);assert.ok(mesh.polygons.length>=12);
 const dna={...character,mesh};assert.deepEqual(inspectCharacterMesh(dna),[]);
 const first=mesh.vertices[0],moved=moveMeshVertex(mesh,first.id,first.x+5,first.y+8);assert.equal(moved.vertices[0].x,first.x+5);assert.equal(mesh.vertices[0].x,first.x);
 const weighted=setMeshVertexWeight(mesh,first.id,'torso',0.25);assert.ok(Math.abs(Object.values(weighted.vertices[0].weights).reduce((a,b)=>a+b,0)-1)<1e-9);
 const extra=addMeshVertex(mesh,{id:'extra',x:1,y:2,weights:{pelvis:2}});assert.equal(extra.vertices.at(-1).weights.pelvis,1);assert.equal(addMeshVertex(extra,{id:'extra',x:0,y:0,weights:{pelvis:1}}),extra);
 const poly=addMeshPolygon(extra,{id:'extra-poly',vertexIds:[first.id,mesh.vertices[1].id,mesh.vertices[2].id],fill:'#fff',stroke:'#000',strokeWidth:1,layer:1});assert.equal(poly.polygons.length,mesh.polygons.length+1);
 const deleted=deleteMeshVertex(poly,'extra');assert.equal(deleted.vertices.some(v=>v.id==='extra'),false);assert.equal(deleteMeshVertex(mesh,'not-found'),mesh);
 assert.ok(inspectCharacterMesh({...dna,mesh:{...mesh,vertices:[{...first,weights:{ghost:1}}]}}).some(i=>i.code==='bone-missing'));
 console.log('PASS: mesh authoring mutations, humanoid templates, weight normalization and mesh QC');
}finally{rmSync(out,{recursive:true,force:true})}
