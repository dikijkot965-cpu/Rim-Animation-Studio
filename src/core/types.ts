export type Point = { x: number; y: number };
export type KeyframeEasing = 'linear' | 'ease-in' | 'ease-out' | 'ease-in-out' | `cubic-bezier(${number},${number},${number},${number})`;
export type ObjectKeyframe = { id: string; frame: number; x: number; y: number; rotation: number; scaleX: number; scaleY: number; opacity: number; easing?: KeyframeEasing };
export type DrawingObject = {
  id: string; kind: 'path' | 'ellipse' | 'rect' | 'image'; assetId?: string; points?: Point[];
  x: number; y: number; width: number; height: number;
  stroke: string; fill: string; strokeWidth: number; opacity: number;
  /** Inclusive exposure range. Omitted bounds mean the object is visible for the full scene. */
  frameStart?: number; frameEnd?: number;
  keyframes?: ObjectKeyframe[];
};
export type SkeletonBone = {
  id: string;
  name: string;
  parentId: string | null;
  /** Segment length in character-local canvas units. Must be finite and > 0. */
  length: number;
  /** Rest angle in degrees; positive angles rotate clockwise in canvas coordinates. */
  restAngle: number;
  /** Animated offset from restAngle, in degrees. */
  rotation: number;
  minRotation: number;
  maxRotation: number;
  /** Attachment point along the parent segment, from 0 (start) to 1 (end). */
  attachment?: number;
};
export type SkeletonRig = { rootBoneId: string; bones: SkeletonBone[] };
export type SkeletonPose = Record<string, number>;
export type NamedCharacterPose = { id: string; name: string; description: string; pose: SkeletonPose };
export type SkeletonPoseKeyframe = { id: string; frame: number; pose: SkeletonPose; easing?: KeyframeEasing };
export type MotionTransformKeyframe = { id: string; frame: number; dx: number; dy: number; rotation: number; scaleX: number; scaleY: number; easing?: KeyframeEasing };
export type MotionClip = { id: string; name: string; description: string; durationFrames: number; loopable: boolean; transformKeyframes: MotionTransformKeyframe[]; poseKeyframes: SkeletonPoseKeyframe[] };

export type SkinVertex = { id: string; x: number; y: number; weights: Record<string, number> };
export type SkinPolygon = { id: string; vertexIds: string[]; fill: string; stroke: string; strokeWidth: number; layer: number };
export type CharacterMesh = { vertices: SkinVertex[]; polygons: SkinPolygon[] };

export type CharacterDNA = {
  id: string; name: string; description: string; palette: string[];
  locked: boolean; referenceAssetIds: string[];
  /** Monotonic design revision; absent on legacy projects until first MCP edit. */
  revision?: number;
  /** Optional persistent offline TTS voice profile for this character. */
  voiceProfileId?: string;
  proportions: { headScale: number; torsoScale: number; limbScale: number };
  appearance: { hair: string; eyes: string; clothing: string; accessories: string[] };
  /** Optional for backwards compatibility with existing schema-v1 projects. */
  skeleton?: SkeletonRig;
  /** Optional weighted vector skin; absent on legacy projects. */
  mesh?: CharacterMesh;
  /** Optional reusable, character-specific poses; absent on legacy projects. */
  poseLibrary?: NamedCharacterPose[];
};
export type RasterTile = { x: number; y: number; data: string };
export type RasterCel =
  | { id: string; frame: number; width: number; height: number; format: 'rgba8'; data: string }
  | { id: string; frame: number; width: number; height: number; format: 'rgba8-tiles'; tileSize: 128; tiles: RasterTile[] };
export type Layer = { id: string; name: string; visible: boolean; locked: boolean; opacity: number; objects: DrawingObject[]; rasterCels?: RasterCel[]; /** Optional compositor depth; lower values render behind higher values. */ zIndex?: number };
export type Keyframe = { id: string; frame: number; x: number; y: number; rotation: number; scaleX: number; scaleY: number; easing?: KeyframeEasing };
export type AnimationLayer = { id:string; name:string; mode:'override'|'additive'; weight:number; enabled:boolean; transformKeyframes:Keyframe[]; poseKeyframes:SkeletonPoseKeyframe[] };
export type SecondaryMotionSetting = { type:'breathing'|'idle'|'overlap'; amplitude:number; frequency:number; phase?:number; boneIds?:string[] };
export type RigConstraint =
  | { id:string; type:'aim'|'look-at'; boneId:string; target:{x:number;y:number}; targetSpace?:'scene'|'character'; offsetDegrees?:number; weight?:number; enabled?:boolean; startFrame?:number; endFrame?:number }
  | { id:string; type:'pin'; rootBoneId:string; childBoneId:string; target:{x:number;y:number}; targetSpace?:'scene'|'character'; bendDirection?:1|-1; weight?:number; enabled?:boolean; startFrame?:number; endFrame?:number }
  | { id:string; type:'parent'; boneId:string; targetBoneId:string; offsetDegrees?:number; weight?:number; enabled?:boolean; startFrame?:number; endFrame?:number };
export type MouthKeyframe = { id: string; frame: number; viseme: 'rest'|'closed'|'open'|'wide'|'round'|'teeth'|'fv'|'tongue'; /** Audio clip that owns this generated key, when linked. */ audioClipId?: string };
export type FaceKeyframe = { id:string; frame:number; eyeOpenLeft:number; eyeOpenRight:number; gazeX:number; gazeY:number; browLeft:number; browRight:number; jawOpen:number; smile:number };
export type FaceState = Omit<FaceKeyframe,'id'|'frame'>;
export type SceneCharacter = { id: string; characterId: string; name: string; keyframes: Keyframe[]; poseKeyframes?: SkeletonPoseKeyframe[]; animationLayers?:AnimationLayer[]; secondaryMotion?:SecondaryMotionSetting[]; constraints?:RigConstraint[]; mouthKeyframes?:MouthKeyframe[]; faceKeyframes?:FaceKeyframe[]; /** Optional compositor depth; lower values render behind higher values. */ zIndex?: number };
export type CameraKeyframe = { id: string; frame: number; x: number; y: number; zoom: number; rotation: number; easing?: KeyframeEasing };
export type CameraSettings = { x: number; y: number; zoom: number; rotation: number; keyframes?: CameraKeyframe[] };
export type AudioAutomationPoint = { frame: number; value: number };
export type AudioTrackEffects = { lowDb?: number; midDb?: number; highDb?: number; midHz?: number; compressorThreshold?: number; compressorRatio?: number; delayMs?: number; delayFeedback?: number; delayMix?: number; reverbMix?: number };
export type AudioTrack = { id: string; name: string; gain: number; pan: number; muted: boolean; solo: boolean; gainAutomation?: AudioAutomationPoint[]; panAutomation?: AudioAutomationPoint[]; effects?: AudioTrackEffects };
export type AudioClip = { id: string; assetId: string; startFrame: number; durationFrames: number; gain: number; muted?: boolean; fadeInFrames?: number; fadeOutFrames?: number; sourceStartFrame?: number; pan?: number; trackId?: string };
export type Scene = { id: string; name: string; durationFrames: number; background: string; layers: Layer[]; characters: SceneCharacter[]; /** Project asset IDs used by this scene; binary remains in the project asset registry. */ assetIds?: string[]; /** Optional scene audio clips remain backwards compatible with schema-v1 projects. */ audioClips?: AudioClip[]; audioTracks?: AudioTrack[]; /** Optional camera metadata keeps schema-v1 legacy projects compatible. */ camera?: CameraSettings };
export type StudioAsset = { id: string; name: string; category: 'character-reference' | 'background' | 'prop' | 'texture' | 'effect' | 'audio' | 'storyboard' | 'other'; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'audio/mpeg' | 'audio/wav' | 'audio/ogg'; extension: string; bytes: number; sha256: string; dataBase64: string; description: string; tags: string[]; createdAt: string };
export type RimProject = { format: 'rimanim'; schemaVersion: 1; id: string; name: string; createdAt: string; updatedAt: string; settings: { width: number; height: number; fps: number }; characters: CharacterDNA[]; scenes: Scene[]; assets?: StudioAsset[]; motionLibrary?: MotionClip[] };
export const uid = () => globalThis.crypto?.randomUUID?.() ?? `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
export function createProject(name = 'Новый проект'): RimProject {
  const now = new Date().toISOString();
  return { format: 'rimanim', schemaVersion: 1, id: uid(), name, createdAt: now, updatedAt: now,
    settings: { width: 1920, height: 1080, fps: 24 }, characters: [], motionLibrary: [],
    scenes: [{ id: uid(), name: 'Сцена 1', durationFrames: 240, background: '#e8e4dc', layers: [
      { id: uid(), name: 'Фон', visible: true, locked: false, opacity: 1, objects: [] },
      { id: uid(), name: 'Персонажи', visible: true, locked: false, opacity: 1, objects: [] },
      { id: uid(), name: 'Передний план', visible: true, locked: false, opacity: 1, objects: [] }
    ], characters: [], camera: { x: 960, y: 540, zoom: 1, rotation: 0 } }] };
}
