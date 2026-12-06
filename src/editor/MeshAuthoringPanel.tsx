import { useMemo, useState } from 'react';
import type { CharacterDNA, CharacterMesh } from '../core/types';
import { addMeshVertex, createHumanoidMesh, deleteMeshVertex, inspectCharacterMesh, moveMeshVertex, setMeshVertexWeight } from '../animation/meshAuthoring';
type Props={character:CharacterDNA;onChange:(mesh:CharacterMesh)=>void;disabled?:boolean};
export function MeshAuthoringPanel({character,onChange,disabled=false}:Props){
 const [selected,setSelected]=useState('');
 const [bone,setBone]=useState(character.skeleton?.rootBoneId??'');
 const mesh=character.mesh;
 const vertex=mesh?.vertices.find(v=>v.id===selected);
 const issues=useMemo(()=>inspectCharacterMesh(character),[character]);
 const patch=(next:CharacterMesh)=>onChange(next);
 const create=()=>{try{patch(createHumanoidMesh(character));setSelected('');}catch(error){window.alert(error instanceof Error?error.message:String(error));}};
 const add=()=>{if(!mesh||!bone)return;const id=`vertex-${crypto.randomUUID()}`;const next=addMeshVertex(mesh,{id,x:0,y:0,weights:{[bone]:1}});if(next!==mesh){patch(next);setSelected(id)}};
 return <div className="rig-editor mesh-authoring">
  <div className="section-heading">МЕШ И ДЕФОРМАЦИЯ</div>
  {!mesh?<><p className="hint">Создайте базовую полигональную модель, привязанную к костям рига. Старый процедурный рендер останется резервным вариантом.</p><button className="lock-toggle" onClick={create} disabled={disabled||!character.skeleton}>Создать базовый меш персонажа</button></>:<>
   <div className="property-row"><span>Вершины / полигоны</span><strong>{mesh.vertices.length} / {mesh.polygons.length}</strong></div>
   <label>Вершина<select value={selected} onChange={e=>setSelected(e.target.value)}><option value="">Выберите вершину</option>{mesh.vertices.map(v=><option key={v.id} value={v.id}>{v.id} · {Math.round(v.x)},{Math.round(v.y)}</option>)}</select></label>
   <div className="property-grid"><label>X<input type="number" value={vertex?.x??0} disabled={!vertex||disabled} onChange={e=>patch(moveMeshVertex(mesh,selected,Number(e.target.value),vertex?.y??0))}/></label><label>Y<input type="number" value={vertex?.y??0} disabled={!vertex||disabled} onChange={e=>patch(moveMeshVertex(mesh,selected,vertex?.x??0,Number(e.target.value)))}/></label></div>
   <label>Кость влияния<select value={bone} onChange={e=>setBone(e.target.value)}>{character.skeleton?.bones.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
   <label>Вес кости<input type="range" min="0" max="1" step="0.01" value={vertex?.weights[bone]??0} disabled={!vertex||disabled} onChange={e=>patch(setMeshVertexWeight(mesh,selected,bone,Number(e.target.value)))}/></label>
   <div className="property-row"><span>Вес выбранной кости</span><strong>{((vertex?.weights[bone]??0)*100).toFixed(0)}%</strong></div>
   <div className="mesh-actions"><button className="lock-toggle" onClick={add} disabled={disabled}>＋ Вершина</button><button className="lock-toggle" onClick={()=>{if(vertex){patch(deleteMeshVertex(mesh,selected));setSelected('')}}} disabled={!vertex||disabled}>Удалить вершину</button></div>
   <div className="mesh-qc"><strong>Проверка сетки: {issues.filter(i=>i.severity==='error').length} ошибок · {issues.filter(i=>i.severity==='warning').length} предупреждений</strong>{issues.slice(0,5).map((issue,i)=><small key={i} className={issue.severity==='error'?'error':'hint'}>{issue.message}</small>)}</div>
  </>}
 </div>;
}
