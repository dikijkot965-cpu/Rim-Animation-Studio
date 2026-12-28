import type { CharacterDNA, FaceState, MouthKeyframe, Point, SkeletonPose } from '../core/types';
import { evaluateSkeleton, SkeletonValidationError } from './skeleton';
import { deformCharacterMesh, SkinningError } from './meshDeformation';
import { getProportionAdjustedRig } from './rigReadback.mjs';

type BoneTransform = ReturnType<typeof evaluateSkeleton>[number];

const clampScale = (value: number | undefined): number =>
  Number.isFinite(value) ? Math.max(0.25, Math.min(3, value as number)) : 1;


function segment(
  ctx: CanvasRenderingContext2D,
  bone: BoneTransform | undefined,
  width: number,
  color: string,
  outline: string,
): void {
  if (!bone) return;
  ctx.beginPath();
  ctx.moveTo(bone.start.x, bone.start.y);
  ctx.lineTo(bone.end.x, bone.end.y);
  ctx.strokeStyle = outline;
  ctx.lineWidth = width + 4;
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
}

function ellipse(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radiusX: number,
  radiusY: number,
  fill: string,
  rotation = 0,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.beginPath();
  ctx.ellipse(0, 0, radiusX, radiusY, 0, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.restore();
}

/** Evaluates the same proportion-adjusted rig used by the visible character renderer. */
export function evaluateCharacterSkeleton(
  character: CharacterDNA,
  rootPosition: Point,
  pose: SkeletonPose = {},
): BoneTransform[] {
  if (!character.skeleton) return [];
  return evaluateSkeleton(getProportionAdjustedRig(character), rootPosition, pose);
}

/**
 * Draws a deterministic, editable-by-rig vector character.
 * Body parts are attached to evaluated bone transforms, so the editor and export
 * use the same geometry and animation pose.
 */
function canUseProceduralFallback(character: CharacterDNA, rootPosition: Point, pose: SkeletonPose): boolean {
  const rig = character.skeleton;
  if (!rig || typeof rig.rootBoneId !== 'string' || !Array.isArray(rig.bones) ||
      rig.bones.length === 0 || rig.bones.length > 256 ||
      rig.bones.some(bone => !bone || typeof bone !== 'object' ||
        typeof bone.id !== 'string' || bone.id.length === 0 || bone.id.length > 128 ||
        typeof bone.name !== 'string' || bone.name.length > 128 ||
        (bone.parentId !== null && (typeof bone.parentId !== 'string' || bone.parentId.length > 128)))) return false;
  if (!character.proportions || typeof character.proportions !== 'object' ||
      Array.isArray(character.proportions) ||
      !Number.isFinite(rootPosition?.x) || !Number.isFinite(rootPosition?.y) ||
      !pose || typeof pose !== 'object' || Array.isArray(pose)) return false;
  const poseEntries = Object.entries(pose);
  return poseEntries.length <= 256 && poseEntries.every(([id, rotation]) =>
    id.length > 0 && id.length <= 128 && Number.isFinite(rotation));
}

function drawFaceControls(ctx:CanvasRenderingContext2D,radius:number,face:FaceState,skin:string):void {
 for(const eye of [{x:-radius*.28,open:face.eyeOpenLeft},{x:radius*.28,open:face.eyeOpenRight}]){
  const open=Math.max(0,Math.min(1,eye.open));ellipse(ctx,eye.x,-radius*.02,radius*.105,radius*.105*open,'#fffaf2');
  ellipse(ctx,eye.x+face.gazeX*radius*.045,-radius*.02+face.gazeY*radius*.035,radius*.047,radius*.065*open,'#252525');
  if(open<.98){ctx.beginPath();ctx.moveTo(eye.x-radius*.11,-radius*.02);ctx.quadraticCurveTo(eye.x,-radius*.02+radius*.12*(1-open),eye.x+radius*.11,-radius*.02);ctx.strokeStyle=skin;ctx.lineWidth=Math.max(1,radius*.07);ctx.stroke();}
 }
 for(const [x,value] of [[-radius*.28,face.browLeft],[radius*.28,face.browRight]] as const){const lift=Math.max(-1,Math.min(1,value))*radius*.10;ctx.beginPath();ctx.moveTo(x-radius*.13,-radius*.20-lift);ctx.quadraticCurveTo(x,-radius*.25-lift,x+radius*.13,-radius*.20-lift);ctx.strokeStyle='#352a25';ctx.lineWidth=Math.max(1.2,radius*.075);ctx.lineCap='round';ctx.stroke();}
 if(Math.abs(face.smile)>.02){const curve=Math.max(-1,Math.min(1,face.smile))*radius*.10;ctx.beginPath();ctx.moveTo(-radius*.17,radius*.52);ctx.quadraticCurveTo(0,radius*.52+curve,radius*.17,radius*.52);ctx.strokeStyle='#704b40';ctx.lineWidth=Math.max(1,radius*.07);ctx.lineCap='round';ctx.stroke();}
}
function drawMouthViseme(ctx: CanvasRenderingContext2D, radius: number, viseme: MouthKeyframe['viseme'] = 'rest', mouthY = radius * 0.4): void {
  const mouthOffset = mouthY - radius * 0.4;
  if (viseme === 'rest') {
    ctx.beginPath(); ctx.moveTo(-radius * 0.16, radius * 0.38 + mouthOffset);
    ctx.quadraticCurveTo(0, radius * 0.46 + mouthOffset, radius * 0.16, radius * 0.38 + mouthOffset);
    ctx.strokeStyle = '#704b40'; ctx.lineWidth = 1.6; ctx.stroke(); return;
  }
  if (viseme === 'closed' || viseme === 'fv') {
    ctx.beginPath(); ctx.moveTo(-radius * 0.16, radius * 0.40 + mouthOffset); ctx.lineTo(radius * 0.16, radius * 0.40 + mouthOffset);
    ctx.strokeStyle = '#704b40'; ctx.lineWidth = 1.6; ctx.stroke(); return;
  }
  const sizes: Partial<Record<MouthKeyframe['viseme'], [number, number]>> = {
    open:[radius*.19,radius*.25], wide:[radius*.26,radius*.12], round:[radius*.13,radius*.20],
    teeth:[radius*.22,radius*.18], tongue:[radius*.20,radius*.22],
  };
  const [rx,ry]=sizes[viseme]??sizes.open!;
  ctx.beginPath(); ctx.ellipse(0,radius*.40+mouthOffset,rx,ry,0,0,Math.PI*2); ctx.fillStyle='#442323'; ctx.fill();
  if(viseme==='teeth'){ctx.beginPath();ctx.moveTo(-rx*.72,radius*.39+mouthOffset);ctx.lineTo(rx*.72,radius*.39+mouthOffset);ctx.strokeStyle='#f4e7d8';ctx.lineWidth=Math.max(1,ry*.28);ctx.stroke();}
  else if(viseme==='tongue'){ctx.beginPath();ctx.ellipse(0,radius*.49+mouthOffset,rx*.55,ry*.30,0,0,Math.PI*2);ctx.fillStyle='#c96d78';ctx.fill();}
}

export function drawCharacter(
  ctx: CanvasRenderingContext2D,
  character: CharacterDNA,
  rootPosition: Point,
  pose: SkeletonPose = {},
  mouthViseme: MouthKeyframe['viseme'] = 'rest',
  face?: FaceState,
): void {
  if (!character.skeleton) return;
  if (character.mesh) {
    try {
      const mesh = deformCharacterMesh(character, rootPosition, pose);
      const vertices = new Map(mesh.vertices.map(vertex => [vertex.id, vertex]));
      ctx.save();
      try {
        ctx.lineJoin = 'round';
        const orderedPolygons = mesh.polygons.map((polygon, index) => ({ polygon, index }))
          .sort((a, b) => a.polygon.layer - b.polygon.layer || a.index - b.index);
        for (const { polygon } of orderedPolygons) {
          const points = polygon.vertexIds.map(id => vertices.get(id));
          if (points.some(point => !point)) continue;
          ctx.beginPath();
          ctx.moveTo(points[0]!.x, points[0]!.y);
          for (const point of points.slice(1)) ctx.lineTo(point!.x, point!.y);
          ctx.closePath();
          if (polygon.fill !== 'transparent') { ctx.fillStyle = polygon.fill; ctx.fill(); }
          if (polygon.strokeWidth > 0 && polygon.stroke !== 'transparent') { ctx.strokeStyle = polygon.stroke; ctx.lineWidth = polygon.strokeWidth; ctx.stroke(); }
        }
      } finally {
        // Never leak Canvas state, including when a renderer throws mid-mesh.
        ctx.restore();
      }
      const head = evaluateCharacterSkeleton(character, rootPosition, pose).find(item => item.boneId === 'head');
      if (head) {
        ctx.save();
        ctx.translate(head.end.x, head.end.y);
        ctx.rotate((head.worldAngle + 90) * Math.PI / 180);
        const mouthRadius = 22 * clampScale(character.proportions.headScale);
        // Mesh rigs place the head-bone endpoint above the mouth; offset the mouth slightly below the face centre.
        drawMouthViseme(ctx, mouthRadius, (face?.jawOpen ?? 0) > .15 && mouthViseme === 'rest' ? 'open' : mouthViseme, mouthRadius * -0.1);
        if(face) drawFaceControls(ctx,mouthRadius,face,character.palette?.[1]??'#d9b99a');
        ctx.restore();
      }
      return;
    } catch (error) {
      // A malformed imported skin must not take down the entire preview/export.
      // Fall through to the deterministic procedural skeleton renderer.
      if (!(error instanceof SkinningError)) throw error;
      // A procedural fallback is only safe when the rig and animation inputs are
      // independently bounded and structurally usable. Never feed the same corrupt
      // imported skeleton into the fallback evaluator after rejecting its mesh.
      if (!canUseProceduralFallback(character, rootPosition, pose)) return;
    }
  }
  let transforms: BoneTransform[];
  try {
    transforms = evaluateCharacterSkeleton(character, rootPosition, pose);
  } catch (error) {
    // Invalid project data is a recoverable rendering condition, not a preview/export crash.
    if (error instanceof SkeletonValidationError || error instanceof TypeError || error instanceof RangeError) return;
    throw error;
  }
  const byId = new Map(transforms.map((bone) => [bone.boneId, bone]));
  const bone = (id: string) => byId.get(id);
  const palette = character.palette ?? [];
  const clothing = palette[0] || '#35594e';
  const skin = palette[1] || '#d9b99a';
  const hair = palette[2] || '#292522';
  const outline = '#252a28';
  const headScale = clampScale(character.proportions.headScale);
  const line = (id: string, width: number, color = clothing) =>
    segment(ctx, bone(id), width, color, outline);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Far-side limbs first, then near-side limbs, to keep joints visually connected.
  line('thigh-left', 23);
  line('shin-left', 18);
  line('thigh-right', 23);
  line('shin-right', 18);
  line('upper-arm-left', 17);
  line('forearm-left', 14);
  line('upper-arm-right', 17);
  line('forearm-right', 14);

  // Shoes follow the animated foot direction.
  for (const id of ['foot-left', 'foot-right']) {
    const foot = bone(id);
    if (foot) ellipse(ctx, foot.end.x, foot.end.y, 17, 8, '#252a28', foot.worldAngle * Math.PI / 180);
  }

  // Torso and pelvis are rounded vector forms bound to their respective bones.
  line('pelvis', 39);
  line('torso', 47);
  line('neck', 17, skin);

  const torso = bone('torso');
  if (torso) {
    const middle = { x: (torso.start.x + torso.end.x) / 2, y: (torso.start.y + torso.end.y) / 2 };
    ctx.save();
    ctx.translate(middle.x, middle.y);
    ctx.rotate(torso.worldAngle * Math.PI / 180);
    ctx.beginPath();
    ctx.moveTo(-17, -27);
    ctx.lineTo(17, -27);
    ctx.moveTo(-15, 0);
    ctx.lineTo(15, 0);
    ctx.strokeStyle = '#ffffff';
    ctx.globalAlpha *= 0.22;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  }

  // Hands are independent endpoints, not decorative dots on the arm segments.
  for (const id of ['hand-left', 'hand-right']) {
    const hand = bone(id);
    if (hand) ellipse(ctx, hand.end.x, hand.end.y, 8, 8, skin);
  }

  // Head follows the neck/head chain; facial marks rotate with the head.
  const head = bone('head');
  if (head) {
    const center = head.end;
    const radius = 22 * headScale;
    ellipse(ctx, center.x, center.y, radius * 0.82, radius, skin);
    ctx.save();
    ctx.translate(center.x, center.y);
    ctx.rotate((head.worldAngle + 90) * Math.PI / 180);
    // Hair cap and side fringe.
    ctx.beginPath();
    ctx.ellipse(0, -radius * 0.38, radius * 0.84, radius * 0.55, 0, Math.PI, Math.PI * 2);
    ctx.lineTo(radius * 0.72, -radius * 0.12);
    ctx.quadraticCurveTo(0, -radius * 0.55, -radius * 0.72, -radius * 0.12);
    ctx.closePath();
    ctx.fillStyle = hair;
    ctx.fill();
    // Eyes and the active animated mouth viseme.
    ctx.fillStyle = '#252525';
    ellipse(ctx, -radius * 0.28, -radius * 0.02, 2.2 * headScale, 2.8 * headScale, '#252525');
    ellipse(ctx, radius * 0.28, -radius * 0.02, 2.2 * headScale, 2.8 * headScale, '#252525');
    drawMouthViseme(ctx, radius, (face?.jawOpen ?? 0) > .15 && mouthViseme === 'rest' ? 'open' : mouthViseme);
    if(face) drawFaceControls(ctx,radius,face,skin);
    ctx.restore();
  }

  ctx.restore();
}
