const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));
const norm=a=>((a%360+540)%360)-180;
const rad=a=>a*Math.PI/180;
const finitePoint=p=>p&&Number.isFinite(p.x)&&Number.isFinite(p.y);
function rigWorld(rig,pose){
 const byId=new Map(rig.bones.map(b=>[b.id,b])),cache=new Map(),visiting=new Set();
 const visit=id=>{if(cache.has(id))return cache.get(id);if(visiting.has(id))throw new Error('Rig hierarchy contains a cycle');const b=byId.get(id);if(!b)throw new Error('Constraint references an unknown bone');visiting.add(id);const parent=b.parentId?visit(b.parentId):null;const angle=(parent?.worldAngle??0)+b.restAngle+(pose[id]??b.rotation);const start=parent?{x:parent.start.x+Math.cos(rad(parent.worldAngle))*byId.get(b.parentId).length*(b.attachment??1),y:parent.start.y+Math.sin(rad(parent.worldAngle))*byId.get(b.parentId).length*(b.attachment??1)}:{x:0,y:0};const end={x:start.x+Math.cos(rad(angle))*b.length,y:start.y+Math.sin(rad(angle))*b.length};const result={start,end,worldAngle:angle};visiting.delete(id);cache.set(id,result);return result;};
 for(const b of rig.bones)visit(b.id);return cache;
}
function toCharacterPoint(point,transform){
 if(!finitePoint(point))throw new TypeError('Constraint target must contain finite x/y values');
 const dx=point.x-(transform?.x??0),dy=point.y-(transform?.y??0),angle=rad(-(transform?.rotation??0));
 const x=dx*Math.cos(angle)-dy*Math.sin(angle),y=dx*Math.sin(angle)+dy*Math.cos(angle);
 const sx=transform?.scaleX??1,sy=transform?.scaleY??1;
 if(Math.abs(sx)<1e-8||Math.abs(sy)<1e-8)throw new RangeError('Constraint cannot invert a zero instance scale');
 return{x:x/sx,y:y/sy};
}
function solvePin(rig,pose,c){
 const byId=new Map(rig.bones.map(b=>[b.id,b])),a=byId.get(c.rootBoneId),b=byId.get(c.childBoneId);
 if(!a||!b||b.parentId!==a.id||(b.attachment??1)!==1)throw new Error('Pin constraint requires a direct two-bone chain with endpoint attachment');
 const world=rigWorld(rig,{...pose,[a.id]:0}),origin=world.get(a.id).start,parentAngle=a.parentId?world.get(a.parentId).worldAngle:0;
 const L1=a.length,L2=b.length,dx=c.target.x-origin.x,dy=c.target.y-origin.y,d=Math.hypot(dx,dy);
 const safe=clamp(d,Math.max(1e-8,Math.abs(L1-L2)+1e-8),Math.max(1e-8,L1+L2-1e-8));
 const direction=Math.atan2(dy,dx),cos=clamp((L1*L1+safe*safe-L2*L2)/(2*L1*safe),-1,1);
 const desiredRoot=direction-(c.bendDirection??1)*Math.acos(cos),elbow={x:origin.x+Math.cos(desiredRoot)*L1,y:origin.y+Math.sin(desiredRoot)*L1};
 const desiredChild=Math.atan2(c.target.y-elbow.y,c.target.x-elbow.x)*180/Math.PI;
 const rootLocal=clamp(norm(desiredRoot*180/Math.PI-parentAngle-a.restAngle),a.minRotation,a.maxRotation);
 const childLocal=clamp(norm(desiredChild-desiredRoot*180/Math.PI-b.restAngle),b.minRotation,b.maxRotation);
 const w=c.weight??1;
 for(const [id,v] of [[a.id,rootLocal],[b.id,childLocal]])pose[id]=clamp((pose[id]??0)+norm(v-(pose[id]??0))*w,byId.get(id).minRotation,byId.get(id).maxRotation);
}
export function validateRigConstraints(rig,constraints){
 if(!Array.isArray(constraints)||constraints.length>128)throw new RangeError('Rig constraints must be an array of at most 128 entries');
 const ids=new Set(),bones=new Map((rig?.bones??[]).map(b=>[b.id,b]));
 for(const [i,c] of constraints.entries()){
  if(!c||typeof c!=='object'||Array.isArray(c))throw new TypeError('Constraint '+i+' must be an object');
  if(typeof c.id!=='string'||!c.id.trim()||c.id.length>128||ids.has(c.id))throw new Error('Constraint IDs must be unique non-empty strings');ids.add(c.id);
  if(!['aim','look-at','pin','parent'].includes(c.type))throw new Error('Unsupported rig constraint type');
  if(c.enabled!==undefined&&typeof c.enabled!=='boolean')throw new TypeError('Constraint enabled must be boolean');
  if(c.startFrame!==undefined&&(!Number.isInteger(c.startFrame)||c.startFrame<1||c.startFrame>10800))throw new RangeError('Constraint startFrame must be in [1,10800]');
  if(c.endFrame!==undefined&&(!Number.isInteger(c.endFrame)||c.endFrame<1||c.endFrame>10800))throw new RangeError('Constraint endFrame must be in [1,10800]');
  if(c.startFrame!==undefined&&c.endFrame!==undefined&&c.startFrame>c.endFrame)throw new RangeError('Constraint startFrame must not exceed endFrame');
  if(c.weight!==undefined&&(!Number.isFinite(c.weight)||c.weight<0||c.weight>1))throw new RangeError('Constraint weight must be in [0,1]');
  if(c.type==='pin'){
   const a=bones.get(c.rootBoneId),b=bones.get(c.childBoneId);
   if(!a||!b||b.parentId!==a.id||(b.attachment??1)!==1)throw new Error('Pin constraint requires a direct two-bone chain with endpoint attachment');
   if(!finitePoint(c.target))throw new TypeError('Pin constraint target must contain finite x/y values');
   if(c.bendDirection!==undefined&&c.bendDirection!==1&&c.bendDirection!==-1)throw new RangeError('Pin bendDirection must be 1 or -1');
  }else{
   if(!bones.has(c.boneId))throw new Error('Constraint references unknown bone: '+c.boneId);
   if(c.type==='parent'){if(!bones.has(c.targetBoneId)||c.targetBoneId===c.boneId)throw new Error('Parent constraint requires a different targetBoneId in the same rig');}
   else{if(!finitePoint(c.target))throw new TypeError('Aim/look-at target must contain finite x/y values');if(c.offsetDegrees!==undefined&&(!Number.isFinite(c.offsetDegrees)||Math.abs(c.offsetDegrees)>360))throw new RangeError('offsetDegrees must be finite and within ±360');}
  }
 }
 return true;
}
export function evaluateRigConstraints(rig,basePose,constraints,frame,instanceTransform={x:0,y:0,rotation:0,scaleX:1,scaleY:1}){
 if(!constraints?.length)return{...basePose};
 if(!Number.isInteger(frame)||frame<1||frame>10800)throw new RangeError('Constraint evaluation frame must be in [1,10800]');
 validateRigConstraints(rig,constraints);
 const pose={...basePose},bones=new Map(rig.bones.map(b=>[b.id,b]));
 for(const c of constraints){
  if(c.enabled===false||frame<(c.startFrame??1)||frame>(c.endFrame??10800)||(c.weight??1)===0)continue;
  const w=c.weight??1;
  if(c.type==='pin'){const target=c.targetSpace==='character'?c.target:toCharacterPoint(c.target,instanceTransform);solvePin(rig,pose,{...c,target,weight:w});continue;}
  const world=rigWorld(rig,pose),bone=bones.get(c.boneId),current=world.get(c.boneId);
  let desiredWorld;
  if(c.type==='parent'){desiredWorld=world.get(c.targetBoneId).worldAngle+(c.offsetDegrees??0);}
  else{const target=c.targetSpace==='character'?c.target:toCharacterPoint(c.target,instanceTransform);desiredWorld=Math.atan2(target.y-current.start.y,target.x-current.start.x)*180/Math.PI+(c.offsetDegrees??0);}
  const parentAngle=bone.parentId?world.get(bone.parentId).worldAngle:0;
  const desiredLocal=clamp(norm(desiredWorld-parentAngle-bone.restAngle),bone.minRotation,bone.maxRotation);
  const old=pose[bone.id]??bone.rotation;pose[bone.id]=clamp(old+norm(desiredLocal-old)*w,bone.minRotation,bone.maxRotation);
 }
 return pose;
}
