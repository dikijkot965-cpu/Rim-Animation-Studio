import type { CharacterDNA, CharacterMesh, SkinPolygon, SkinVertex } from '../core/types';
import { evaluateSkeleton } from './skeleton';

export type MeshIssue = { severity: 'error' | 'warning'; code: string; message: string; polygonId?: string; vertexId?: string };
const clone = <T,>(value: T): T => structuredClone(value);
const clamp = (value:number,min:number,max:number) => Math.max(min,Math.min(max,value));

export function createHumanoidMesh(character: CharacterDNA): CharacterMesh {
  if (!character.skeleton) throw new Error('Для меша необходим скелет персонажа');
  const scale = (value:number) => Math.max(0.25,Math.min(3,Number.isFinite(value)?value:1));
  const {headScale,torsoScale,limbScale}=character.proportions;
  const rig={...character.skeleton,bones:character.skeleton.bones.map(bone=>({...bone,length:bone.length*(bone.id==='head'?scale(headScale):bone.id==='torso'?scale(torsoScale):scale(limbScale))}))};
  const bones = evaluateSkeleton(rig,{x:0,y:0},{});
  const vertices: SkinVertex[] = [];
  const polygons: SkinPolygon[] = [];
  const addPolygon = (id:string, points:{x:number;y:number}[], boneId:string, fill:string, layer:number) => {
    const vertexIds = points.map((point,index) => {
      const vertexId = `${id}-v${index}`;
      vertices.push({id:vertexId,x:point.x,y:point.y,weights:{[boneId]:1}});
      return vertexId;
    });
    polygons.push({id,vertexIds,fill,stroke:'#252a28',strokeWidth:3,layer});
  };
  const palette = character.palette ?? [];
  const clothing = palette[0] || '#35594e';
  const skin = palette[1] || '#d9b99a';
  const hair = palette[2] || '#292522';
  for (const bone of bones) {
    if (bone.boneId === 'head') {
      const radius=22;
      const points=Array.from({length:12},(_,i)=>({x:bone.end.x+Math.cos(i*Math.PI/6)*radius*.82,y:bone.end.y+Math.sin(i*Math.PI/6)*radius}));
      addPolygon('mesh-head',points,bone.boneId,skin,20);
      const hairPoints=Array.from({length:8},(_,i)=>({x:bone.end.x+Math.cos(Math.PI+i*Math.PI/7)*radius*.82,y:bone.end.y-radius*.35+Math.sin(Math.PI+i*Math.PI/7)*radius*.5}));
      addPolygon('mesh-hair',hairPoints,bone.boneId,hair,21);
      continue;
    }
    if (bone.boneId==='neck') continue;
    const dx=bone.end.x-bone.start.x,dy=bone.end.y-bone.start.y;
    const length=Math.hypot(dx,dy)||1;
    const width=bone.boneId.includes('thigh')?13:bone.boneId.includes('shin')?10:bone.boneId.includes('arm')?9:bone.boneId==='torso'?24:bone.boneId==='pelvis'?19:5;
    const nx=-dy/length*width,ny=dx/length*width;
    addPolygon(`mesh-${bone.boneId}`,[{x:bone.start.x+nx,y:bone.start.y+ny},{x:bone.end.x+nx,y:bone.end.y+ny},{x:bone.end.x-nx,y:bone.end.y-ny},{x:bone.start.x-nx,y:bone.start.y-ny}],bone.boneId,bone.boneId.startsWith('hand')?'#d9b99a':clothing,bone.boneId==='torso'?10:5);
  }
  return {vertices,polygons};
}

export function moveMeshVertex(mesh:CharacterMesh,vertexId:string,x:number,y:number):CharacterMesh {
  if(!Number.isFinite(x)||!Number.isFinite(y)) return mesh;
  if(!mesh.vertices.some(v=>v.id===vertexId)) return mesh;
  return {...mesh,vertices:mesh.vertices.map(v=>v.id===vertexId?{...v,x:clamp(x,-100000,100000),y:clamp(y,-100000,100000)}:v)};
}
export function addMeshVertex(mesh:CharacterMesh,vertex:SkinVertex):CharacterMesh {
  if(!vertex.id||mesh.vertices.some(v=>v.id===vertex.id)||!Number.isFinite(vertex.x)||!Number.isFinite(vertex.y)) return mesh;
  const weights=Object.fromEntries(Object.entries(vertex.weights).filter(([,w])=>Number.isFinite(w)&&w>0));
  const total=Object.values(weights).reduce((a,b)=>a+b,0);
  if(!total)return mesh;
  return {...mesh,vertices:[...mesh.vertices,{...vertex,weights:Object.fromEntries(Object.entries(weights).map(([id,w])=>[id,w/total]))}]};
}
export function deleteMeshVertex(mesh:CharacterMesh,vertexId:string):CharacterMesh {
  if(!mesh.vertices.some(v=>v.id===vertexId)) return mesh;
  const polygons=mesh.polygons.filter(p=>!p.vertexIds.includes(vertexId));
  return {...mesh,vertices:mesh.vertices.filter(v=>v.id!==vertexId),polygons};
}
export function setMeshVertexWeight(mesh:CharacterMesh,vertexId:string,boneId:string,weight:number):CharacterMesh {
  if(!Number.isFinite(weight)||weight<0||weight>1||!boneId||!mesh.vertices.some(v=>v.id===vertexId)) return mesh;
  return {...mesh,vertices:mesh.vertices.map(v=>{
    if(v.id!==vertexId)return v;
    const others=Object.entries(v.weights).filter(([id])=>id!==boneId);
    const otherTotal=others.reduce((sum,[,value])=>sum+value,0);
    if(weight===0){
      if(!others.length)return v;
      return {...v,weights:Object.fromEntries(others.map(([id,value])=>[id,value/otherTotal]))};
    }
    const next:Record<string,number>={[boneId]:weight};
    if(others.length&&otherTotal>0)for(const [id,value] of others)next[id]=(1-weight)*value/otherTotal;
    else next[boneId]=1;
    return {...v,weights:next};
  })};
}
export function addMeshPolygon(mesh:CharacterMesh,polygon:SkinPolygon):CharacterMesh {
  if(!polygon.id||mesh.polygons.some(p=>p.id===polygon.id)||polygon.vertexIds.length<3||new Set(polygon.vertexIds).size!==polygon.vertexIds.length||polygon.vertexIds.some(id=>!mesh.vertices.some(v=>v.id===id)))return mesh;
  return {...mesh,polygons:[...mesh.polygons,clone(polygon)]};
}
function cross(a:{x:number;y:number},b:{x:number;y:number},c:{x:number;y:number}){return (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x)}
function segmentsIntersect(a:{x:number;y:number},b:{x:number;y:number},c:{x:number;y:number},d:{x:number;y:number}){const ab1=cross(a,b,c),ab2=cross(a,b,d),cd1=cross(c,d,a),cd2=cross(c,d,b);return ab1*ab2<0&&cd1*cd2<0}
export function inspectCharacterMesh(character:CharacterDNA):MeshIssue[] {
  const mesh=character.mesh;if(!mesh)return [{severity:'warning',code:'mesh-missing',message:'У персонажа пока нет деформируемого меша'}];
  const issues:MeshIssue[]=[];const ids=new Set(mesh.vertices.map(v=>v.id));const boneIds=new Set(character.skeleton?.bones.map(b=>b.id)??[]);
  const vertices=new Map(mesh.vertices.map(v=>[v.id,v]));
  for(const vertex of mesh.vertices){const entries=Object.entries(vertex.weights);const total=entries.reduce((s,[,w])=>s+w,0);if(!Number.isFinite(vertex.x)||!Number.isFinite(vertex.y))issues.push({severity:'error',code:'vertex-coordinate',message:'Координаты вершины не являются конечными числами',vertexId:vertex.id});if(!entries.length||total<=0)issues.push({severity:'error',code:'weight-empty',message:'У вершины нет положительных весов',vertexId:vertex.id});for(const [bone,w] of entries){if(!boneIds.has(bone))issues.push({severity:'error',code:'bone-missing',message:`Неизвестная кость влияния: ${bone}`,vertexId:vertex.id});if(!Number.isFinite(w)||w<0||w>1)issues.push({severity:'error',code:'weight-range',message:'Вес должен находиться в диапазоне 0–1',vertexId:vertex.id});}if(entries.length&&Math.abs(total-1)>0.001)issues.push({severity:'warning',code:'weight-normalization',message:`Сумма весов равна ${total.toFixed(3)}, ожидается 1`,vertexId:vertex.id});}
  for(const polygon of mesh.polygons){if(polygon.vertexIds.length<3||polygon.vertexIds.some(id=>!ids.has(id))){issues.push({severity:'error',code:'polygon-reference',message:'Контур содержит менее трёх вершин или неизвестную вершину',polygonId:polygon.id});continue;}const pts=polygon.vertexIds.map(id=>vertices.get(id)!);const area=Math.abs(pts.reduce((s,p,i)=>s+p.x*pts[(i+1)%pts.length].y-pts[(i+1)%pts.length].x*p.y,0))/2;if(area<0.01)issues.push({severity:'warning',code:'polygon-degenerate',message:'Площадь контура близка к нулю',polygonId:polygon.id});for(let i=0;i<pts.length;i++)for(let j=i+2;j<pts.length;j++){if(i===0&&j===pts.length-1)continue;if(segmentsIntersect(pts[i],pts[(i+1)%pts.length],pts[j],pts[(j+1)%pts.length])){issues.push({severity:'warning',code:'polygon-self-intersection',message:'Контур самопересекается',polygonId:polygon.id});i=pts.length;break;}}}
  return issues;
}
