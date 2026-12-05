import { useEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import type { DrawingObject, Layer, Point } from '../core/types';
import { interpolateObjectKeyframes } from '../animation/interpolate';
import { getOnionSkinFrames } from '../animation/onionSkin';
type Tool = 'select'|'brush'|'rect'|'ellipse';
type Props = { width:number; height:number; durationFrames:number; background:string; layers:Layer[]; activeLayerId:string; tool:Tool; color:string; frame:number; onionSkin:boolean; selectedObjectId:string|null; onSelect:(id:string|null)=>void; onMoveStart:()=>void; onAdd:(layerId:string, object:DrawingObject)=>void; onMove:(layerId:string,objectId:string,dx:number,dy:number)=>void };
type Draft = { kind:Tool; start:Point; end:Point; points:Point[] };
const transform=(obj:DrawingObject,frame:number)=>interpolateObjectKeyframes(obj.keyframes,frame,{x:obj.x,y:obj.y,rotation:0,scaleX:1,scaleY:1,opacity:obj.opacity});
function drawObject(ctx:CanvasRenderingContext2D,obj:DrawingObject,frame:number,selected=false){
 const t=transform(obj,frame); ctx.save(); ctx.globalAlpha*=t.opacity; ctx.translate(t.x+obj.width/2,t.y+obj.height/2);ctx.rotate(t.rotation*Math.PI/180);ctx.scale(t.scaleX,t.scaleY);ctx.translate(-obj.x-obj.width/2,-obj.y-obj.height/2);
 ctx.lineWidth=obj.strokeWidth;ctx.strokeStyle=obj.stroke;ctx.fillStyle=obj.fill;
 if(obj.kind==='rect'){if(obj.fill!=='transparent')ctx.fillRect(obj.x,obj.y,obj.width,obj.height);ctx.strokeRect(obj.x,obj.y,obj.width,obj.height)}
 if(obj.kind==='ellipse'){ctx.beginPath();ctx.ellipse(obj.x+obj.width/2,obj.y+obj.height/2,Math.abs(obj.width/2),Math.abs(obj.height/2),0,0,Math.PI*2);if(obj.fill!=='transparent')ctx.fill();ctx.stroke()}
 if(obj.kind==='path'&&obj.points?.length){ctx.beginPath();ctx.moveTo(obj.points[0].x,obj.points[0].y);for(const p of obj.points.slice(1))ctx.lineTo(p.x,p.y);ctx.stroke()}
 if(selected){ctx.setLineDash([10,8]);ctx.lineWidth=2;ctx.strokeStyle='#d19d4d';ctx.strokeRect(obj.x-8,obj.y-8,Math.max(16,obj.width+16),Math.max(16,obj.height+16))}
 ctx.restore();
}
export function CanvasStage({width,height,durationFrames,background,layers,activeLayerId,tool,color,frame,onionSkin,selectedObjectId,onSelect,onMoveStart,onAdd,onMove}:Props){
 const canvasRef=useRef<HTMLCanvasElement>(null);const draftRef=useRef<Draft|null>(null);const dragRef=useRef<{id:string;layerId:string;last:Point}|null>(null);const [draft,setDraft]=useState<Draft|null>(null);
 const scaleFor=(canvas:HTMLCanvasElement)=>Math.min(canvas.clientWidth/width,canvas.clientHeight/height);
 const coords=(event:PointerEvent<HTMLCanvasElement>)=>{const rect=event.currentTarget.getBoundingClientRect();const s=scaleFor(event.currentTarget);const ox=(rect.width-width*s)/2,oy=(rect.height-height*s)/2;return{x:(event.clientX-rect.left-ox)/s,y:(event.clientY-rect.top-oy)/s};};
 useEffect(()=>{const canvas=canvasRef.current;const ctx=canvas?.getContext('2d');if(!canvas||!ctx)return;ctx.clearRect(0,0,width,height);ctx.fillStyle=background;ctx.fillRect(0,0,width,height);
  if(onionSkin){for(const ghost of getOnionSkinFrames(frame,durationFrames)){for(const layer of layers){if(!layer.visible)continue;ctx.save();ctx.globalAlpha=layer.opacity*ghost.opacity;for(const obj of layer.objects)drawObject(ctx,{...obj,stroke:ghost.tint,fill:obj.fill==='transparent'?'transparent':ghost.tint},ghost.frame,false);ctx.restore();}}}
  for(const layer of layers){if(!layer.visible)continue;ctx.save();ctx.globalAlpha=layer.opacity;for(const obj of layer.objects)drawObject(ctx,obj,frame,obj.id===selectedObjectId);ctx.restore();}
  if(draft){ctx.save();ctx.strokeStyle=color;ctx.lineWidth=7;ctx.setLineDash([]);if(draft.kind==='brush'&&draft.points.length){ctx.beginPath();ctx.moveTo(draft.points[0].x,draft.points[0].y);for(const p of draft.points.slice(1))ctx.lineTo(p.x,p.y);ctx.stroke()}else if(draft.kind==='rect'){ctx.strokeRect(draft.start.x,draft.start.y,draft.end.x-draft.start.x,draft.end.y-draft.start.y)}else if(draft.kind==='ellipse'){ctx.beginPath();ctx.ellipse((draft.start.x+draft.end.x)/2,(draft.start.y+draft.end.y)/2,Math.abs(draft.end.x-draft.start.x)/2,Math.abs(draft.end.y-draft.start.y)/2,0,0,Math.PI*2);ctx.stroke()}ctx.restore();}
 },[width,height,durationFrames,background,layers,frame,onionSkin,selectedObjectId,draft,color]);
 const hitTest=(p:Point)=>{for(const layer of [...layers].reverse()){if(!layer.visible||layer.locked)continue;for(const obj of [...layer.objects].reverse()){const t=transform(obj,frame);const x=p.x-(t.x-obj.x),y=p.y-(t.y-obj.y);if(x>=obj.x-12&&x<=obj.x+obj.width+12&&y>=obj.y-12&&y<=obj.y+obj.height+12)return{obj,layer};}}return null};
 const down=(e:PointerEvent<HTMLCanvasElement>)=>{const p=coords(e);if(tool==='select'){const hit=hitTest(p);onSelect(hit?.obj.id??null);if(hit&&!hit.layer.locked){e.currentTarget.setPointerCapture(e.pointerId);onMoveStart();dragRef.current={id:hit.obj.id,layerId:hit.layer.id,last:p};}return;}const layer=layers.find(l=>l.id===activeLayerId);if(!layer||layer.locked||!layer.visible)return;e.currentTarget.setPointerCapture(e.pointerId);const d={kind:tool,start:p,end:p,points:[p]};draftRef.current=d;setDraft(d);};
 const move=(e:PointerEvent<HTMLCanvasElement>)=>{const p=coords(e);if(dragRef.current){const d=dragRef.current;onMove(d.layerId,d.id,p.x-d.last.x,p.y-d.last.y);dragRef.current={...d,last:p};return;}if(!draftRef.current)return;const old=draftRef.current;const next={...old,end:p,points:old.kind==='brush'?[...old.points,p]:old.points};draftRef.current=next;setDraft(next);};
 const up=(_e:PointerEvent<HTMLCanvasElement>)=>{if(dragRef.current){dragRef.current=null;return;}const d=draftRef.current;if(!d)return;const x=Math.min(d.start.x,d.end.x),y=Math.min(d.start.y,d.end.y),w=Math.abs(d.end.x-d.start.x),h=Math.abs(d.end.y-d.start.y);const common={id:crypto.randomUUID(),x,y,width:w,height:h,stroke:color,fill:'transparent',strokeWidth:7,opacity:1};let object:DrawingObject|null=null;if(d.kind==='brush')object={...common,kind:'path',points:d.points};if(d.kind==='rect'&&w>1&&h>1)object={...common,kind:'rect'};if(d.kind==='ellipse'&&w>1&&h>1)object={...common,kind:'ellipse'};if(object)onAdd(activeLayerId,object);draftRef.current=null;setDraft(null);};
 return <div className="stage-wrap"><canvas ref={canvasRef} width={width} height={height} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} aria-label="Холст анимации" /></div>;
}
