import { useEffect, useState } from 'react';
import type { FaceState } from '../core/types';

const DEFAULT_FACE:FaceState={eyeOpenLeft:1,eyeOpenRight:1,gazeX:0,gazeY:0,browLeft:0,browRight:0,jawOpen:0,smile:0};
type Props={frame:number;characterId:string;face:FaceState|null;hasKeyframe:boolean;onSave:(face:FaceState)=>void;onDelete:()=>void};
const controls:{key:keyof FaceState;label:string;min:number;max:number;step:number}[]=[
 {key:'eyeOpenLeft',label:'Левый глаз',min:0,max:1,step:.05},{key:'eyeOpenRight',label:'Правый глаз',min:0,max:1,step:.05},
 {key:'gazeX',label:'Взгляд X',min:-1,max:1,step:.05},{key:'gazeY',label:'Взгляд Y',min:-1,max:1,step:.05},
 {key:'browLeft',label:'Левая бровь',min:-1,max:1,step:.05},{key:'browRight',label:'Правая бровь',min:-1,max:1,step:.05},
 {key:'jawOpen',label:'Открытие челюсти',min:0,max:1,step:.05},{key:'smile',label:'Улыбка',min:-1,max:1,step:.05},
];
export function FacialPerformancePanel({frame,characterId,face,hasKeyframe,onSave,onDelete}:Props){
 const [draft,setDraft]=useState<FaceState>(face??DEFAULT_FACE);
 useEffect(()=>setDraft(face??DEFAULT_FACE),[frame,characterId,face]);
 if(!characterId)return null;
 return <section className="panel-section facial-performance"><div className="section-heading">ЛИЦЕВАЯ АНИМАЦИЯ · КАДР {frame}</div>
  {controls.map(control=><label key={control.key} style={{display:'grid',gridTemplateColumns:'1fr auto',gap:6,alignItems:'center',margin:'8px 0'}}>
   <span>{control.label}</span><strong>{draft[control.key].toFixed(2)}</strong>
   <input aria-label={control.label} type="range" min={control.min} max={control.max} step={control.step} value={draft[control.key]} onChange={event=>setDraft(current=>({...current,[control.key]:Number(event.target.value)}))} style={{gridColumn:'1 / -1',width:'100%'}}/>
  </label>)}
  <button className="lock-toggle" onClick={()=>onSave(draft)}>Сохранить лицевую позу · кадр {frame}</button>
  <button className="lock-toggle" disabled={!hasKeyframe} onClick={onDelete}>Удалить ключ лицевой позы · кадр {frame}</button>
  <small className="hint">Ключ сохраняет положение глаз, направление взгляда, брови, челюсть и улыбку. Между ключами выполняется плавная интерполяция.</small>
 </section>;
}
