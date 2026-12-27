import { useEffect, useRef, useState } from 'react';
import type { PointerEvent } from 'react';
import type { CameraSettings, CharacterDNA, DrawingObject, FaceState, Layer, Point, RasterCel, SkeletonPose, SkeletonRig, StudioAsset } from '../core/types';
import { applyCameraTransform, screenToWorldPoint } from '../animation/camera';
import { evaluateDrawingObject, isDrawingObjectVisibleAtFrame, sortCompositorItems } from '../animation/sceneEvaluator';
import { getOnionSkinFrames } from '../animation/onionSkin';
import { hitTestDrawingObject } from '../animation/geometry';
import { smoothFreehandPath } from '../animation/pathSmoothing';
import { rigLocalHitTolerance, screenPointToRigLocal } from '../animation/rigGeometry';
import { evaluateCharacterSkeleton, drawCharacter } from '../animation/characterSkinning';
import { rasterCelToRgba } from '../core/rasterCel.mjs';
type Tool = 'select'|'brush'|'raster'|'raster-erase'|'raster-fill'|'line'|'rect'|'ellipse';
export type RigOverlay = { characterId:string; character:CharacterDNA; rig:SkeletonRig; pose:SkeletonPose; rootPosition:Point; rotation:number; scaleX:number; scaleY:number; mouthViseme?:'rest'|'closed'|'open'|'wide'|'round'|'teeth'|'fv'|'tongue'; face?:FaceState|null; selectedBoneId?:string|null; zIndex?:number };
type Props = { width:number; height:number; durationFrames:number; background:string; camera?:CameraSettings; layers:Layer[]; assets:StudioAsset[]; activeLayerId:string; tool:Tool; color:string; fillColor:string; strokeWidth:number; frame:number; onionSkin:boolean; onionRadius:number; onionOpacity:number; selectedObjectId:string|null; rigs?:RigOverlay[]; onBoneSelect?:(characterId:string,boneId:string)=>void; onSelect:(id:string|null)=>void; onMoveStart:()=>void; onAdd:(layerId:string, object:DrawingObject)=>void; onRasterStroke:(layerId:string,frame:number,points:Point[],mode?:'paint'|'erase')=>void; onRasterFill:(layerId:string,frame:number,point:Point)=>void; onMove:(layerId:string,objectId:string,dx:number,dy:number)=>void };
type Draft = { kind:Tool; start:Point; end:Point; points:Point[] };
const transform=(obj:DrawingObject,frame:number)=>evaluateDrawingObject(obj,frame).transform;
function distanceToSegment(point:Point,start:Point,end:Point):number{
 const dx=end.x-start.x,dy=end.y-start.y;
 if(dx===0&&dy===0)return Math.hypot(point.x-start.x,point.y-start.y);
 const t=Math.max(0,Math.min(1,((point.x-start.x)*dx+(point.y-start.y)*dy)/(dx*dx+dy*dy)));
 return Math.hypot(point.x-(start.x+t*dx),point.y-(start.y+t*dy));
}
type RasterCelCanvas = RasterCel;
const rasterCanvasCache = new WeakMap<object,HTMLCanvasElement>();
const rasterTintCache = new WeakMap<object,Map<string,HTMLCanvasElement>>();
function rasterCanvasFor(cel:RasterCelCanvas){
 let canvas=rasterCanvasCache.get(cel);
 if(!canvas){const binary=atob(rasterCelToRgba(cel));const bytes=new Uint8ClampedArray(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);canvas=document.createElement('canvas');canvas.width=cel.width;canvas.height=cel.height;const rasterContext=canvas.getContext('2d');if(!rasterContext)throw new Error('Raster cel canvas context is unavailable');rasterContext.putImageData(new ImageData(bytes,cel.width,cel.height),0,0);rasterCanvasCache.set(cel,canvas);}
 return canvas;
}
function drawRasterCel(ctx:CanvasRenderingContext2D,cel:RasterCelCanvas,opacity=1,tint?:string){
 let canvas=rasterCanvasFor(cel);
 if(tint){let cache=rasterTintCache.get(cel);if(!cache){cache=new Map();rasterTintCache.set(cel,cache);}let tinted=cache.get(tint);if(!tinted){tinted=document.createElement('canvas');tinted.width=cel.width;tinted.height=cel.height;const tintContext=tinted.getContext('2d');if(!tintContext)throw new Error('Raster tint canvas context is unavailable');tintContext.drawImage(canvas,0,0);tintContext.globalCompositeOperation='source-in';tintContext.fillStyle=tint;tintContext.fillRect(0,0,cel.width,cel.height);cache.set(tint,tinted);}canvas=tinted;}
 ctx.save();ctx.globalAlpha*=opacity;ctx.drawImage(canvas,0,0);ctx.restore();
}
function drawRig(ctx:CanvasRenderingContext2D,overlay:RigOverlay){
 ctx.save();
 try{
  ctx.translate(overlay.rootPosition.x,overlay.rootPosition.y);
  ctx.rotate(overlay.rotation*Math.PI/180);
  ctx.scale(overlay.scaleX,overlay.scaleY);
  ctx.translate(-overlay.rootPosition.x,-overlay.rootPosition.y);
  drawCharacter(ctx,overlay.character,overlay.rootPosition,overlay.pose,overlay.mouthViseme??'rest',overlay.face??undefined);
  // Selection remains a visible editor-only affordance over the rendered artwork.
  if(overlay.selectedBoneId){
   const selected=evaluateCharacterSkeleton(overlay.character,overlay.rootPosition,overlay.pose).find(bone=>bone.boneId===overlay.selectedBoneId);
   if(selected){ctx.save();ctx.beginPath();ctx.moveTo(selected.start.x,selected.start.y);ctx.lineTo(selected.end.x,selected.end.y);ctx.strokeStyle='#d19d4d';ctx.lineWidth=4;ctx.setLineDash([7,5]);ctx.stroke();ctx.restore();}
  }
 }catch(error){console.warn('Skipping invalid character skin overlay',error);}
 finally{ctx.restore();}
}
function drawObject(ctx:CanvasRenderingContext2D,obj:DrawingObject,frame:number,selected=false,assetImages:ReadonlyMap<string,HTMLImageElement>=new Map()){
 const t=transform(obj,frame); ctx.save(); ctx.globalAlpha*=t.opacity; ctx.translate(t.x+obj.width/2,t.y+obj.height/2);ctx.rotate(t.rotation*Math.PI/180);ctx.scale(t.scaleX,t.scaleY);ctx.translate(-obj.x-obj.width/2,-obj.y-obj.height/2);
 ctx.lineWidth=obj.strokeWidth;ctx.strokeStyle=obj.stroke;ctx.fillStyle=obj.fill;
 if(obj.kind==='rect'){if(obj.fill!=='transparent')ctx.fillRect(obj.x,obj.y,obj.width,obj.height);ctx.strokeRect(obj.x,obj.y,obj.width,obj.height)}
 if(obj.kind==='ellipse'){ctx.beginPath();ctx.ellipse(obj.x+obj.width/2,obj.y+obj.height/2,Math.abs(obj.width/2),Math.abs(obj.height/2),0,0,Math.PI*2);if(obj.fill!=='transparent')ctx.fill();ctx.stroke()}
 if(obj.kind==='path'&&obj.points?.length){ctx.beginPath();ctx.moveTo(obj.points[0].x,obj.points[0].y);for(const p of obj.points.slice(1))ctx.lineTo(p.x,p.y);ctx.stroke()}
 if(obj.kind==='image'){const image=assetImages.get(obj.assetId??'');if(image){ctx.imageSmoothingEnabled=false;ctx.drawImage(image,obj.x,obj.y,obj.width,obj.height)}}
 if(selected){ctx.setLineDash([10,8]);ctx.lineWidth=2;ctx.strokeStyle='#d19d4d';ctx.strokeRect(obj.x-8,obj.y-8,Math.max(16,obj.width+16),Math.max(16,obj.height+16))}
 ctx.restore();
}
/** Shared production compositor used by the editor and browser pixel-diff harness. */
export function drawSceneContent(ctx:CanvasRenderingContext2D,layers:Layer[],frame:number,rigs:RigOverlay[]=[],selectedObjectId:string|null=null,assetImages:ReadonlyMap<string,HTMLImageElement>=new Map()){
 const compositeItems=sortCompositorItems([
  ...layers.filter(layer=>layer.visible).map(layer=>({kind:'layer' as const,zIndex:layer.zIndex??layers.indexOf(layer),sourceOrder:layers.indexOf(layer),layer})),
  ...rigs.map((rig,index)=>({kind:'character' as const,zIndex:rig.zIndex??layers.length+index,sourceOrder:layers.length+index,rig})),
 ]);
 for(const item of compositeItems){
  if(item.kind==='layer'){ctx.save();ctx.globalAlpha*=item.layer.opacity;const cel=item.layer.rasterCels?.find(candidate=>candidate.frame===frame);if(cel)drawRasterCel(ctx,cel);for(const obj of item.layer.objects)if(isDrawingObjectVisibleAtFrame(obj,frame))drawObject(ctx,obj,frame,obj.id===selectedObjectId,assetImages);ctx.restore();}
  else drawRig(ctx,item.rig);
 }
}

export function CanvasStage({width,height,durationFrames,background,camera,layers,assets,activeLayerId,tool,color,fillColor,strokeWidth,frame,onionSkin,onionRadius,onionOpacity,selectedObjectId,rigs=[],onBoneSelect,onSelect,onMoveStart,onAdd,onRasterStroke,onRasterFill,onMove}:Props){
 const canvasRef=useRef<HTMLCanvasElement>(null);const draftRef=useRef<Draft|null>(null);const dragRef=useRef<{id:string;layerId:string;last:Point}|null>(null);const [draft,setDraft]=useState<Draft|null>(null);const [assetImages,setAssetImages]=useState<ReadonlyMap<string,HTMLImageElement>>(()=>new Map());
 useEffect(()=>{let cancelled=false;Promise.all(assets.filter(asset=>asset.mimeType==='image/png').map(async asset=>{try{const image=new Image();image.src='data:image/png;base64,'+asset.dataBase64;await image.decode();return [asset.id,image] as const}catch(error){console.warn('Unable to decode scene image asset',asset.id,error);return null}})).then(entries=>{if(!cancelled)setAssetImages(new Map(entries.filter((entry):entry is readonly [string,HTMLImageElement]=>entry!==null)))});return()=>{cancelled=true}},[assets]);
 const scaleFor=(canvas:HTMLCanvasElement)=>Math.min(canvas.clientWidth/width,canvas.clientHeight/height);
 const coordsFromClient=(canvas:HTMLCanvasElement,clientX:number,clientY:number)=>{const rect=canvas.getBoundingClientRect();const s=scaleFor(canvas);const ox=(rect.width-width*s)/2,oy=(rect.height-height*s)/2;return screenToWorldPoint({x:(clientX-rect.left-ox)/s,y:(clientY-rect.top-oy)/s},camera,width,height,frame);};
 const coords=(event:PointerEvent<HTMLCanvasElement>)=>coordsFromClient(event.currentTarget,event.clientX,event.clientY);
 useEffect(()=>{const canvas=canvasRef.current;const ctx=canvas?.getContext('2d');if(!canvas||!ctx)return;ctx.clearRect(0,0,width,height);ctx.fillStyle=background;ctx.fillRect(0,0,width,height);ctx.save();applyCameraTransform(ctx,camera,width,height,frame);
  if(onionSkin){for(const ghost of getOnionSkinFrames(frame,durationFrames,{beforeFrames:onionRadius,afterFrames:onionRadius,opacity:onionOpacity})){for(const layer of layers){if(!layer.visible)continue;ctx.save();ctx.globalAlpha=layer.opacity*ghost.opacity;const rasterGhost=layer.rasterCels?.find(candidate=>candidate.frame===ghost.frame);if(rasterGhost)drawRasterCel(ctx,rasterGhost,1,ghost.tint);for(const obj of layer.objects)if(isDrawingObjectVisibleAtFrame(obj,ghost.frame))drawObject(ctx,{...obj,stroke:ghost.tint,fill:obj.fill==='transparent'?'transparent':ghost.tint},ghost.frame,false,assetImages);ctx.restore();}}}
  drawSceneContent(ctx,layers,frame,rigs,selectedObjectId,assetImages);
  if(draft){ctx.save();ctx.strokeStyle=color;ctx.fillStyle=fillColor==='transparent'?'#000000':fillColor;ctx.lineWidth=strokeWidth;ctx.setLineDash([]);if((draft.kind==='brush'||draft.kind==='raster'||draft.kind==='raster-erase')&&draft.points.length){const smooth=smoothFreehandPath(draft.points);ctx.lineCap='round';ctx.lineJoin='round';ctx.beginPath();ctx.moveTo(smooth[0].x,smooth[0].y);for(const p of smooth.slice(1))ctx.lineTo(p.x,p.y);ctx.stroke()}else if(draft.kind==='rect'){if(fillColor!=='transparent')ctx.fillRect(draft.start.x,draft.start.y,draft.end.x-draft.start.x,draft.end.y-draft.start.y);ctx.strokeRect(draft.start.x,draft.start.y,draft.end.x-draft.start.x,draft.end.y-draft.start.y)}else if(draft.kind==='ellipse'){ctx.beginPath();ctx.ellipse((draft.start.x+draft.end.x)/2,(draft.start.y+draft.end.y)/2,Math.abs(draft.end.x-draft.start.x)/2,Math.abs(draft.end.y-draft.start.y)/2,0,0,Math.PI*2);if(fillColor!=='transparent')ctx.fill();ctx.stroke()}else if(draft.kind==='line'){ctx.beginPath();ctx.moveTo(draft.start.x,draft.start.y);ctx.lineTo(draft.end.x,draft.end.y);ctx.stroke()}ctx.restore();}ctx.restore();
 },[width,height,durationFrames,background,camera,layers,frame,onionSkin,onionRadius,onionOpacity,selectedObjectId,rigs,draft,color,fillColor,strokeWidth,assetImages]);
 const hitRig=(rig:RigOverlay,p:Point)=>{
  try{
   const local=screenPointToRigLocal(p,rig.rootPosition,rig.rotation,rig.scaleX,rig.scaleY);
   const tolerance=rigLocalHitTolerance(12,rig.scaleX,rig.scaleY,camera?.zoom??1);
   if(!local||tolerance===null)return null;
   const bones=evaluateCharacterSkeleton(rig.character,rig.rootPosition,rig.pose);
   for(const bone of [...bones].reverse()){if(distanceToSegment(local,bone.start,bone.end)<=tolerance)return{characterId:rig.characterId,boneId:bone.boneId}}
  }catch{/* Invalid rig geometry must not block selection of lower compositor items. */}
  return null;
 };
 const hitTest=(p:Point)=>{
  const compositeItems=sortCompositorItems([
   ...layers.filter(layer=>layer.visible).map(layer=>({kind:'layer' as const,zIndex:layer.zIndex??layers.indexOf(layer),sourceOrder:layers.indexOf(layer),layer})),
   ...rigs.map((rig,index)=>({kind:'character' as const,zIndex:rig.zIndex??layers.length+index,sourceOrder:layers.length+index,rig})),
  ]);
  for(const item of compositeItems.reverse()){
   if(item.kind==='character'){
    const hit=hitRig(item.rig,p);
    if(hit)return{kind:'character' as const,hit};
    continue;
   }
   if(item.layer.locked)continue;
   for(const obj of [...item.layer.objects].reverse()){
    if(!isDrawingObjectVisibleAtFrame(obj,frame))continue;
    if(hitTestDrawingObject(obj,frame,p,12))return{kind:'layer' as const,obj,layer:item.layer};
   }
  }
  return null;
 };
 const down=(e:PointerEvent<HTMLCanvasElement>)=>{const p=coords(e);if(tool==='select'){const hit=hitTest(p);if(hit?.kind==='character'){onSelect(null);onBoneSelect?.(hit.hit.characterId,hit.hit.boneId);return;}onSelect(hit?.kind==='layer'?hit.obj.id:null);if(hit?.kind==='layer'){e.currentTarget.setPointerCapture(e.pointerId);onMoveStart();dragRef.current={id:hit.obj.id,layerId:hit.layer.id,last:p};}return;}const layer=layers.find(l=>l.id===activeLayerId);if(!layer||layer.locked||!layer.visible)return;if(tool==='raster-fill'){onRasterFill(activeLayerId,frame,p);return;}e.currentTarget.setPointerCapture(e.pointerId);const d={kind:tool,start:p,end:p,points:[p]};draftRef.current=d;setDraft(d);};
 const move=(e:PointerEvent<HTMLCanvasElement>)=>{const canvas=e.currentTarget;const coalesced=e.nativeEvent.getCoalescedEvents?.();const nativeSamples=coalesced?.length?coalesced:[e.nativeEvent];const samples=nativeSamples.map(sample=>coordsFromClient(canvas,sample.clientX,sample.clientY));const p=samples.at(-1)??coords(e);if(dragRef.current){const d=dragRef.current;onMove(d.layerId,d.id,p.x-d.last.x,p.y-d.last.y);dragRef.current={...d,last:p};return;}if(!draftRef.current)return;const old=draftRef.current;let points=old.points;if(old.kind==='brush'||old.kind==='raster'||old.kind==='raster-erase'){points=[...old.points];for(const sample of samples){const last=points[points.length-1];if(!last||Math.hypot(sample.x-last.x,sample.y-last.y)>=0.25)points.push(sample);}if(points.length>4096){const bounded:Point[]=[];const stride=(points.length-1)/4095;for(let index=0;index<4096;index+=1)bounded.push(points[Math.round(index*stride)]);points=bounded;}}const next={...old,end:p,points};draftRef.current=next;setDraft(next);};
 const up=(e:PointerEvent<HTMLCanvasElement>)=>{if(dragRef.current){dragRef.current=null;return;}const d=draftRef.current;if(!d)return;const rawPoints=d.kind==='brush'||d.kind==='raster'||d.kind==='raster-erase'?[...d.points,coords(e)]:[d.start,d.end];const points=d.kind==='brush'||d.kind==='raster'||d.kind==='raster-erase'?smoothFreehandPath(rawPoints):rawPoints;if(d.kind==='raster'||d.kind==='raster-erase'){onRasterStroke(activeLayerId,frame,points,d.kind==='raster-erase'?'erase':'paint');draftRef.current=null;setDraft(null);return;}const bounds=points.reduce((value,p)=>({minX:Math.min(value.minX,p.x),minY:Math.min(value.minY,p.y),maxX:Math.max(value.maxX,p.x),maxY:Math.max(value.maxY,p.y)}),{minX:Number.POSITIVE_INFINITY,minY:Number.POSITIVE_INFINITY,maxX:Number.NEGATIVE_INFINITY,maxY:Number.NEGATIVE_INFINITY});const x=bounds.minX,y=bounds.minY,w=Math.max(1,bounds.maxX-bounds.minX),h=Math.max(1,bounds.maxY-bounds.minY);const common={id:crypto.randomUUID(),x,y,width:w,height:h,stroke:color,fill:d.kind==='brush'||d.kind==='line'?'transparent':fillColor,strokeWidth,opacity:1};let object:DrawingObject|null=null;if((d.kind==='brush'&&points.length>1)||(d.kind==='line'&&Math.hypot(d.end.x-d.start.x,d.end.y-d.start.y)>1))object={...common,kind:'path',points:d.kind==='brush'?points:[d.start,d.end]};if(d.kind==='rect'&&w>1&&h>1)object={...common,kind:'rect'};if(d.kind==='ellipse'&&w>1&&h>1)object={...common,kind:'ellipse'};if(object)onAdd(activeLayerId,object);draftRef.current=null;setDraft(null);};
 const cancel=(_e:PointerEvent<HTMLCanvasElement>)=>{if(dragRef.current){dragRef.current=null;return;}draftRef.current=null;setDraft(null);};
 return <div className="stage-wrap"><canvas ref={canvasRef} width={width} height={height} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} aria-label="Холст анимации" /></div>;
}
