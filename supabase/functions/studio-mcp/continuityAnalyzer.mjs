const HARD_LIMITS = Object.freeze({ maxFrames: 300, maxPixels: 8_294_400, maxTracks: 100, maxTrackSamples: 300 });
const DEFAULTS = Object.freeze({ ...HARD_LIMITS, sampleStride: 4, flickerThreshold: 0.18, appearanceThreshold: 0.2, clothingThreshold: 0.18, motionJumpThreshold: 48, accelerationThreshold: 28 });

function finite(value) { return typeof value === 'number' && Number.isFinite(value); }
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
function luminance(data, offset) { return (data[offset] * 0.2126 + data[offset + 1] * 0.7152 + data[offset + 2] * 0.0722) / 255; }
function validateLimits(limits) {
  for (const key of ['maxFrames','maxPixels','maxTracks','maxTrackSamples']) {
    if (!Number.isInteger(limits[key]) || limits[key] < 1 || limits[key] > HARD_LIMITS[key]) throw new TypeError(key + ' exceeds the hard safety limit');
  }
  if (!Number.isInteger(limits.sampleStride) || limits.sampleStride < 1 || limits.sampleStride > 64) throw new TypeError('sampleStride must be an integer from 1 to 64');
  if (!finite(limits.flickerThreshold) || limits.flickerThreshold < 0 || limits.flickerThreshold > 1) throw new TypeError('flickerThreshold must be from 0 to 1');
  if (!finite(limits.appearanceThreshold) || limits.appearanceThreshold < 0 || limits.appearanceThreshold > 1 || !finite(limits.clothingThreshold) || limits.clothingThreshold < 0 || limits.clothingThreshold > 1) throw new TypeError('Identity and clothing thresholds must be from 0 to 1');
  if (!finite(limits.motionJumpThreshold) || limits.motionJumpThreshold <= 0 || !finite(limits.accelerationThreshold) || limits.accelerationThreshold <= 0) throw new TypeError('Motion thresholds must be positive finite numbers');
}
function validateFrames(frames, limits) {
  if (!Array.isArray(frames) || frames.length < 2 || frames.length > limits.maxFrames) throw new TypeError('frames must contain 2..' + limits.maxFrames + ' entries');
  const first = frames[0];
  if (!first || !Number.isInteger(first.width) || !Number.isInteger(first.height) || first.width < 1 || first.height < 1 || first.width * first.height > limits.maxPixels) throw new TypeError('frame dimensions are invalid or exceed maxPixels');
  const expected = first.width * first.height * 4;
  for (const [index, frame] of frames.entries()) {
    if (!frame || frame.width !== first.width || frame.height !== first.height) throw new TypeError('all frames must have identical dimensions');
    if (!(frame.data instanceof Uint8Array) || frame.data.byteLength !== expected) throw new TypeError('frame ' + index + ' must contain tightly packed RGBA Uint8Array data');
  }
  return { width: first.width, height: first.height, pixels: first.width * first.height };
}
function compareFrames(a, b, stride) {
  let sampled = 0, changed = 0, delta = 0, squared = 0;
  const step = Math.max(1, stride) * 4;
  for (let offset = 0; offset < a.length; offset += step) {
    const d = (Math.abs(a[offset]-b[offset]) + Math.abs(a[offset+1]-b[offset+1]) + Math.abs(a[offset+2]-b[offset+2])) / 765;
    sampled += 1; delta += d; squared += d * d;
    if (d >= 0.12) changed += 1;
  }
  return { mean: sampled ? delta / sampled : 0, rms: sampled ? Math.sqrt(squared / sampled) : 0, changedRatio: sampled ? changed / sampled : 0 };
}
function inspectVisualQuality(frame, stride) {
  let samples = 0, clipped = 0, sum = 0, sumSq = 0, edges = 0, previous = null;
  for (let y = 0; y < frame.height; y += stride) {
    for (let x = 0; x < frame.width; x += stride) {
      const offset = (y * frame.width + x) * 4, l = luminance(frame.data, offset);
      samples++; sum += l; sumSq += l * l;
      if (l < 0.015 || l > 0.985) clipped++;
      if (previous !== null && Math.abs(l - previous) > 0.18) edges++;
      previous = l;
    }
  }
  const mean = sum / Math.max(1, samples);
  return { meanLuminance: mean, variance: Math.max(0, sumSq / Math.max(1, samples) - mean * mean), clippedRatio: clipped / Math.max(1, samples), edgeDensity: edges / Math.max(1, samples - 1) };
}
function regionSignature(frame, region) {
  if (!region || ![region.x,region.y,region.width,region.height].every(Number.isInteger) || region.x<0 || region.y<0 || region.width<1 || region.height<1 || region.x+region.width>frame.width || region.y+region.height>frame.height) throw new TypeError('Character appearance/clothing regions must be valid pixel-space rectangles inside their frame');
  const signature=[];
  for(let gy=0;gy<3;gy++) for(let gx=0;gx<3;gx++) {
    const x0=region.x+Math.floor(gx*region.width/3), x1=Math.max(x0+1,region.x+Math.floor((gx+1)*region.width/3));
    const y0=region.y+Math.floor(gy*region.height/3), y1=Math.max(y0+1,region.y+Math.floor((gy+1)*region.height/3));
    let red=0,green=0,blue=0,count=0;
    for(let sy=0;sy<4;sy++) for(let sx=0;sx<4;sx++) {
      const x=Math.min(frame.width-1,x0+Math.min(x1-x0-1,Math.floor((sx+0.5)*(x1-x0)/4)));
      const y=Math.min(frame.height-1,y0+Math.min(y1-y0-1,Math.floor((sy+0.5)*(y1-y0)/4)));
      const offset=(y*frame.width+x)*4;
      red+=frame.data[offset];green+=frame.data[offset+1];blue+=frame.data[offset+2];count++;
    }
    signature.push(red/(count*255),green/(count*255),blue/(count*255));
  }
  return signature;
}
function signatureDistance(a,b) {
  let sum=0;
  for(let i=0;i<a.length;i++) sum+=(a[i]-b[i])**2;
  return Math.sqrt(sum/Math.max(1,a.length));
}
function analyzeTracks(tracks, limits, frames) {
  if (tracks === undefined) return { findings: [], identityChecks: 0, usedPixelRegions: false };
  if (!Array.isArray(tracks) || tracks.length > limits.maxTracks) throw new TypeError('characterTracks must be an array within maxTracks');
  const findings=[]; let identityChecks=0, usedPixelRegions=false;
  for (const track of tracks) {
    if (!track || typeof track.id !== 'string' || !Array.isArray(track.samples) || track.samples.length > limits.maxTrackSamples) throw new TypeError('Each character track requires an ID and a bounded samples array');
    const samples=[...track.samples].filter(sample=>sample&&Number.isInteger(sample.frame)&&sample.frame>0).sort((a,b)=>a.frame-b.frame);
    for(let i=1;i<samples.length;i++) {
      const before=samples[i-1],current=samples[i];
      const beforeFrame=frames[before.frame-1],currentFrame=frames[current.frame-1];
      for(const [kind,hashKey,regionKey,threshold] of [['appearance','appearanceHash','appearanceRegion',limits.appearanceThreshold],['clothing','clothingHash','clothingRegion',limits.clothingThreshold]]) {
        let changed=false,metric;
        if(before[hashKey]&&current[hashKey]) { changed=before[hashKey]!==current[hashKey]; metric=changed?1:0; identityChecks++; }
        else if(before[regionKey]&&current[regionKey]) {
          if(!beforeFrame||!currentFrame) throw new TypeError('Character region sample frame is outside the analyzed sequence');
          metric=signatureDistance(regionSignature(beforeFrame,before[regionKey]),regionSignature(currentFrame,current[regionKey]));
          changed=metric>threshold; identityChecks++; usedPixelRegions=true;
        }
        if(changed) findings.push({type:kind==='appearance'?'appearance_drift':'clothing_drift',severity:'high',characterId:track.id,frame:current.frame,metric,message:kind==='appearance'?'Character pixel/signature appearance changed between tracked samples.':'Character clothing pixel/signature appearance changed between tracked samples.'});
      }
      if([before.x,before.y,current.x,current.y].every(finite)) {
        const gap=Math.max(1,current.frame-before.frame),velocity=Math.hypot(current.x-before.x,current.y-before.y)/gap;
        if(velocity>limits.motionJumpThreshold) findings.push({type:'motion_jump',severity:'medium',characterId:track.id,frame:current.frame,metric:velocity,message:'Landmark displacement exceeds the continuity threshold.'});
        if(i>1) {
          const prior=samples[i-2];
          if([prior.x,prior.y,before.x,before.y].every(finite)) {
            const priorGap=Math.max(1,before.frame-prior.frame),priorVelocity=Math.hypot(before.x-prior.x,before.y-prior.y)/priorGap,acceleration=Math.abs(velocity-priorVelocity);
            if(acceleration>limits.accelerationThreshold) findings.push({type:'motion_acceleration',severity:'low',characterId:track.id,frame:current.frame,metric:acceleration,message:'Motion acceleration changes sharply; review easing and keyframe spacing.'});
          }
        }
      }
    }
  }
  return {findings,identityChecks,usedPixelRegions};
}

/** Deterministic technical QC over decoded RGBA frames and caller-provided character signatures. */
export function analyzeFrameSequence(frames, options = {}) {
  const limits = { ...DEFAULTS, ...options };
  validateLimits(limits);
  const { width, height, pixels } = validateFrames(frames, limits);
  const findings = [], visual = frames.map(frame => inspectVisualQuality(frame, limits.sampleStride)), transitions = [];
  for (let i = 1; i < frames.length; i++) {
    const diff = compareFrames(frames[i-1].data, frames[i].data, limits.sampleStride);
    transitions.push({ fromFrame:i, toFrame:i+1, ...diff });
    if (diff.mean > limits.flickerThreshold && diff.changedRatio > 0.55) findings.push({ type:'possible_flicker', severity:'medium', frame:i+1, metric:diff.mean, message:'Large frame-to-frame color change; distinguish intentional cuts from unintended flicker.' });
  }
  for (let i=0;i<visual.length;i++) {
    if (visual[i].clippedRatio > 0.35) findings.push({ type:'exposure_clipping', severity:'low', frame:i+1, metric:visual[i].clippedRatio, message:'A large sampled region is near black or white; review intentional lighting and exposure.' });
    if (visual[i].variance < 0.0015 && pixels > 256) findings.push({ type:'low_visual_variance', severity:'info', frame:i+1, metric:visual[i].variance, message:'Frame has very low luminance variation; this may be an intentional blank or title frame.' });
  }
  const tracks = options.characterTracks ?? [];
  const trackReport = analyzeTracks(tracks, limits, frames);
  findings.push(...trackReport.findings);
  const weights = { high:18, medium:9, low:3, info:0 };
  const score = clamp(100-findings.reduce((sum,item)=>sum+(weights[item.severity]??0),0),0,100);
  const identityChecks = trackReport.identityChecks;
  return {
    schemaVersion:1, dimensions:{width,height}, frameCount:frames.length, score,
    grade:score>=90?'excellent':score>=75?'review':score>=55?'poor':'critical',
    confidence:{visual:'heuristic',identity:trackReport.usedPixelRegions?'pixel-region-signature':identityChecks?'signature-comparison':'not-assessed',artistic:'technical-proxy-only'},
    summary:{findings:findings.length,high:findings.filter(x=>x.severity==='high').length,medium:findings.filter(x=>x.severity==='medium').length,transitions:transitions.length},
    findings, transitions, frameMetrics:visual,
    limitations:['Appearance and clothing checks compare caller-provided signatures; they do not infer identity from pixels.','Artistic quality is a technical proxy, not a subjective aesthetic judgment.','Large frame differences may be intentional cuts, camera moves, flashes, or action.'],
  };
}
export function planMinimalRepairs(report, sceneRevision) {
  if (!report || report.schemaVersion !== 1 || typeof sceneRevision !== 'string' || !sceneRevision) throw new TypeError('A valid QC report and sceneRevision are required');
  const proposals=[];
  for (const finding of report.findings ?? []) {
    if (finding.type==='motion_jump'||finding.type==='motion_acceleration') proposals.push({finding:finding.type,frame:finding.frame,action:'review_adjacent_keyframes',scope:'affected_character_only',preserve:['character_identity','wardrobe','unrelated_layers'],requiresApproval:true});
    else if (finding.type==='possible_flicker') proposals.push({finding:finding.type,frame:finding.frame,action:'inspect_temporal_exposure_and_layer_visibility',scope:'affected_transition_only',preserve:['scene_geometry','character_design','camera_path'],requiresApproval:true});
    else if (finding.type==='appearance_drift'||finding.type==='clothing_drift') proposals.push({finding:finding.type,frame:finding.frame,characterId:finding.characterId,action:'restore_reference_signature_for_affected_character',scope:'single_character_single_frame',preserve:['all_other_characters','background','camera','unrelated_keyframes'],requiresApproval:true});
    else if (finding.type==='pose_joint_limit_violation') proposals.push({finding:finding.type,frame:finding.frame,characterId:finding.characterId,boneId:finding.boneId,action:'clamp_pose_rotation_to_declared_joint_limits',scope:'single_bone_single_keyframe',preserve:['other_bones','other_keyframes','character_design','unrelated_layers'],requiresApproval:true});
    else if (finding.type==='exposure_clipping') proposals.push({finding:finding.type,frame:finding.frame,action:'propose_local_exposure_adjustment',scope:'affected_frame_or_light_only',preserve:['composition','palette_intent','character_assets'],requiresApproval:true});
  }
  return {schemaVersion:1,sceneRevision,mode:'proposal-only',automaticMutation:false,proposals};
}
