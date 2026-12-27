const DEFAULT_FACE = Object.freeze({ eyeOpenLeft:1, eyeOpenRight:1, gazeX:0, gazeY:0, browLeft:0, browRight:0, jawOpen:0, smile:0 });
const clamp=(v,min,max)=>Math.max(min,Math.min(max,v)), FIELDS=Object.keys(DEFAULT_FACE);
export function evaluateFaceKeyframes(keys=[],requestedFrame=1){
 if(!Array.isArray(keys))throw new TypeError('Face keyframes must be an array');
 if(!Number.isFinite(requestedFrame))throw new TypeError('Face sample frame must be finite');
 if(keys.length>1000)throw new RangeError('Face animation is limited to 1,000 keyframes');
 const sorted=[...keys].sort((a,b)=>a.frame-b.frame),frames=new Set(),ids=new Set();
 for(const [i,key] of sorted.entries()){
  if(!Number.isInteger(key.frame)||key.frame<1)throw new RangeError('Face keyframe frame must be a positive integer');
  if(typeof key.id!=='string'||!key.id)throw new TypeError('Face keyframe ID must be non-empty');
  if(frames.has(key.frame)||ids.has(key.id))throw new Error('Face keyframe frames and IDs must be unique');
  frames.add(key.frame);ids.add(key.id);
  for(const field of FIELDS)if(!Number.isFinite(key[field]))throw new TypeError(`Face keyframe ${i} field ${field} must be finite`);
 }
 if(!sorted.length)return null;
 const frame=Math.max(1,requestedFrame);let left=sorted[0],right=sorted.at(-1);
 if(frame<=left.frame)right=left;else if(frame>=right.frame)left=right;else{
  let lo=0,hi=sorted.length-1;while(lo+1<hi){const mid=(lo+hi)>>1;if(sorted[mid].frame<=frame)lo=mid;else hi=mid;}left=sorted[lo];right=sorted[hi];
 }
 const span=right.frame-left.frame,t=span>0?clamp((frame-left.frame)/span,0,1):0,result={};
 for(const field of FIELDS){const min=field.startsWith('eyeOpen')||field==='jawOpen'?0:-1;result[field]=clamp(left[field],min,1)+(clamp(right[field],min,1)-clamp(left[field],min,1))*t;}
 return result;
}
