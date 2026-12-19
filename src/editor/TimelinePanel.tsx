import { useEffect, useMemo, useRef, useState } from 'react';
import type { Scene, StudioAsset } from '../core/types';
import { frameFromTimelinePosition, getTimelineVirtualWindow, getTimelineViewportState, stepTimelineFrame } from '../animation/timeline';

type Props = {
  scene: Scene;
  audioAssets: Pick<StudioAsset, 'id' | 'name'>[];
  frame: number;
  selectedObjectId: string | null;
  selectedCharacterId: string | null;
  onFrameChange: (frame: number) => void;
  onSelectObject: (id: string) => void;
  onSelectCharacter: (id: string) => void;
  onMoveObjectKeyframe: (objectId: string, fromFrame: number, toFrame: number) => void;
  onMoveCharacterTransformKeyframe: (sceneCharacterId: string, fromFrame: number, toFrame: number) => void;
  onMoveCharacterPoseKeyframe: (sceneCharacterId: string, fromFrame: number, toFrame: number) => void;
  onMoveCameraKeyframe: (fromFrame: number, toFrame: number) => void;
  onSelectRasterCel: (layerId: string, celId: string) => void;
  onMoveRasterCel: (layerId: string, fromFrame: number, toFrame: number) => void;
  onMoveAnimationLayerKeyframe: (instanceId:string,layerId:string,track:'transform'|'pose',keyframeId:string,fromFrame:number,toFrame:number)=>void;
  onMoveAudioClip: (clipId: string, toFrame: number) => void;
  onMoveAudioAutomationKeyframe: (trackId: string, lane: 'gain' | 'pan', fromFrame: number, toFrame: number) => void;
};

type Marker = { id: string; frame: number; label: string; track?: 'transform' | 'pose' | 'gain' | 'pan'; durationFrames?: number };
type TrackDescriptor = {
  key: string; label: string; markers: Marker[];
  kind: 'object' | 'character-transform' | 'character-pose' | 'animation-layer' | 'camera' | 'raster' | 'audio' | 'audio-automation';
  objectId?: string; instanceId?: string; characterId?: string; layerId?: string; audioTrackId?: string;
};

function TrackRow({ label, markers, frame, duration, active, onSelect, onScrub, onMove }: {
  label: string;
  markers: Marker[];
  frame: number;
  duration: number;
  active: boolean;
  onSelect: (marker: Marker) => void;
  onScrub: (frame: number) => void;
  onMove: (marker: Marker, toFrame: number) => void;
}) {
  const drag = useRef<{ marker: Marker; pointerId: number } | null>(null);
  const suppressClick = useRef(false);
  return <div className={`timeline-lane-row ${active ? 'active' : ''}`}>
    <span className="timeline-lane-label" title={label}>{label}</span>
    <div className="timeline-lane" role="slider" aria-label={`Позиция на дорожке: ${label}`} aria-valuemin={1} aria-valuemax={duration} aria-valuenow={frame} tabIndex={0}
      onClick={event => onScrub(frameFromTimelinePosition(event.clientX, event.currentTarget.getBoundingClientRect().left, event.currentTarget.getBoundingClientRect().width, duration))}
      onKeyDown={event => { if (event.key === "ArrowLeft") onScrub(stepTimelineFrame(frame, -1, duration)); else if (event.key === "ArrowRight") onScrub(stepTimelineFrame(frame, 1, duration)); else if (event.key === "Home") onScrub(1); else if (event.key === "End") onScrub(duration); }}
      onPointerUp={event => {
        const current = drag.current;
        if (!current || current.pointerId !== event.pointerId) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        const nextFrame = frameFromTimelinePosition(event.clientX, bounds.left, bounds.width, duration);
        if (nextFrame !== current.marker.frame) {
          suppressClick.current = true;
          onMove(current.marker, nextFrame);
        }
        drag.current = null;
      }}
      onPointerCancel={event => { if (drag.current?.pointerId === event.pointerId) drag.current = null; }}>
      <span className="timeline-playhead" style={{ left: `${duration <= 1 ? 0 : ((frame - 1) / (duration - 1)) * 100}%` }} />
      {markers.map(marker => <button
        key={marker.id}
        type="button"
        className={`${marker.durationFrames ? 'timeline-audio-clip' : marker.track === 'gain' ? 'timeline-audio-automation-gain' : marker.track === 'pan' ? 'timeline-audio-automation-pan' : 'timeline-marker'} ${marker.frame === frame ? 'current' : ''}`}
        style={marker.durationFrames ? { left: `${duration <= 1 ? 0 : ((marker.frame - 1) / (duration - 1)) * 100}%`, width: `${duration <= 1 ? 100 : Math.max(0.8, Math.min(100 - ((marker.frame - 1) / (duration - 1)) * 100, (marker.durationFrames / duration) * 100))}%` } : { left: `${duration <= 1 ? 0 : ((marker.frame - 1) / (duration - 1)) * 100}%` }}
        title={marker.durationFrames ? `${label}: кадры ${marker.frame}–${Math.min(duration, marker.frame + marker.durationFrames - 1)}. Перетащите клип для перемещения.` : `${label}: кадр ${marker.frame}. Перетащите для перемещения ключа.`}
        aria-label={marker.durationFrames ? `${label}, аудиоклип с кадра ${marker.frame}, длительность ${marker.durationFrames} кадров. Перетащите для перемещения.` : `${label}, ключевой кадр ${marker.frame}. Перетащите для перемещения.`}
        onPointerDown={event => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          drag.current = { marker, pointerId: event.pointerId };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onKeyDown={event => {
          const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
          const target = event.key === 'Home' ? 1 : event.key === 'End' ? duration : delta ? stepTimelineFrame(marker.frame, delta, duration) : marker.frame;
          if (target !== marker.frame) {
            event.preventDefault();
            event.stopPropagation();
            onMove(marker, target);
          }
        }}
        onClick={event => {
          event.stopPropagation();
          if (suppressClick.current) { suppressClick.current = false; return; }
          onSelect(marker);
        }}
      />)}
    </div>
    <span className="timeline-lane-count">{markers.length || '—'}</span>
  </div>;
}

export function TimelinePanel({ scene, audioAssets, frame, selectedObjectId, selectedCharacterId, onFrameChange, onSelectObject, onSelectCharacter, onMoveObjectKeyframe, onMoveCharacterTransformKeyframe, onMoveCharacterPoseKeyframe, onMoveCameraKeyframe, onSelectRasterCel, onMoveRasterCel, onMoveAnimationLayerKeyframe, onMoveAudioClip, onMoveAudioAutomationKeyframe }: Props) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 0 });
  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport) return;
    const updateViewport = () => {
      const next = getTimelineViewportState(viewport.scrollTop, viewport.clientHeight, viewport.scrollHeight);
      setScroll(current => current.top === next.top && current.height === next.height ? current : next);
    };
    updateViewport();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateViewport);
      observer.observe(viewport);
      if (content) observer.observe(content);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', updateViewport);
    return () => window.removeEventListener('resize', updateViewport);
  }, []);

  // Scene data is stable during frame playback; memoizing descriptors avoids
  // rebuilding thousands of track objects on every playhead tick.
  const tracks = useMemo<TrackDescriptor[]>(() => {
    const objectTracks = scene.layers.flatMap(layer => layer.objects.map(object => ({
      key: `object:${object.id}`,
      label: `${layer.name} / ${object.kind === 'path' ? 'Рисунок' : object.kind === 'rect' ? 'Прямоугольник' : 'Эллипс'}`,
      markers: (object.keyframes ?? []).map(key => ({ id: key.id, frame: key.frame, label: 'Объект' })),
      kind: 'object' as const,
      objectId: object.id,
    })));
    const rasterTracks: TrackDescriptor[] = scene.layers.flatMap(layer => layer.rasterCels?.length ? [{
      key: `raster:${layer.id}`, label: `${layer.name} / RGBA кадры`,
      markers: layer.rasterCels.map(cel => ({ id: cel.id, frame: cel.frame, label: 'RGBA' })),
      kind: 'raster' as const, layerId: layer.id,
    }] : []);
    const characterTracks = scene.characters.flatMap(instance => [
      {
        key: `character-transform:${instance.id}`, label: `${instance.name} / Положение`,
        markers: instance.keyframes.map(key => ({ id: key.id, frame: key.frame, label: 'Трансформация' })),
        kind: 'character-transform' as const, instanceId: instance.id, characterId: instance.characterId,
      },
      {
        key: `character-pose:${instance.id}`, label: `${instance.name} / Скелетная поза`,
        markers: (instance.poseKeyframes ?? []).map(key => ({ id: key.id, frame: key.frame, label: 'Поза' })),
        kind: 'character-pose' as const, instanceId: instance.id, characterId: instance.characterId,
      },
    ]);
    const animationLayerTracks:TrackDescriptor[]=scene.characters.flatMap(instance=>(instance.animationLayers??[]).map(layer=>({key:`animation-layer:${instance.id}:${layer.id}`,label:`${instance.name} / ${layer.name} (${layer.mode})`,markers:[...layer.transformKeyframes.map(key=>({id:key.id,frame:key.frame,label:'Layer transform',track:'transform' as const})),...layer.poseKeyframes.map(key=>({id:key.id,frame:key.frame,label:'Layer pose',track:'pose' as const}))],kind:'animation-layer' as const,instanceId:instance.id,characterId:instance.characterId,layerId:layer.id})));
    const audioNames = new Map(audioAssets.map(asset => [asset.id, asset.name]));
    const mixerTrackNames = new Map((scene.audioTracks ?? []).map(track => [track.id, track.name]));
    const audioAutomationTracks: TrackDescriptor[] = (scene.audioTracks ?? []).flatMap(track => [
      { key: `audio-automation:${track.id}:gain`, label: `${track.name} / Автоматизация громкости`, markers: (track.gainAutomation ?? []).map(point => ({ id: `gain:${point.frame}`, frame: point.frame, label: 'Автоматизация громкости', track: 'gain' as const })), kind: 'audio-automation' as const, audioTrackId: track.id },
      { key: `audio-automation:${track.id}:pan`, label: `${track.name} / Автоматизация панорамы`, markers: (track.panAutomation ?? []).map(point => ({ id: `pan:${point.frame}`, frame: point.frame, label: 'Автоматизация панорамы', track: 'pan' as const })), kind: 'audio-automation' as const, audioTrackId: track.id },
    ]);
    const audioTracks: TrackDescriptor[] = (scene.audioClips ?? []).map(clip => ({
      key: `audio:${clip.id}`, label: `${mixerTrackNames.get(clip.trackId ?? '') ?? 'Без шины'} / ${audioNames.get(clip.assetId) ?? clip.id.slice(0, 8)}`,
      markers: [{ id: clip.id, frame: clip.startFrame, label: 'Аудиоклип', durationFrames: clip.durationFrames }],
      kind: 'audio' as const,
    }));
    const cameraTracks: TrackDescriptor[] = scene.camera?.keyframes?.length ? [{
      key: 'camera:scene',
      label: 'Камера / Положение',
      markers: scene.camera.keyframes.map(key => ({ id: key.id, frame: key.frame, label: 'Камера' })),
      kind: 'camera',
    }] : [];
    return [...objectTracks, ...rasterTracks, ...characterTracks, ...animationLayerTracks, ...cameraTracks, ...audioAutomationTracks, ...audioTracks];
  }, [scene, audioAssets]);
  const virtualWindow = getTimelineVirtualWindow(tracks.length, scroll.top, scroll.height, 25, 8);
  const visibleTracks = tracks.slice(virtualWindow.start, virtualWindow.end);

  return <div
    ref={viewportRef}
    className="timeline-lanes"
    aria-label="Дорожки ключевых кадров"
    onScroll={event => setScroll(getTimelineViewportState(
      event.currentTarget.scrollTop, event.currentTarget.clientHeight, event.currentTarget.scrollHeight,
    ))}
  >
    <div ref={contentRef}>
    <div aria-hidden="true" style={{ height: virtualWindow.topSpacer }} />
    {visibleTracks.map(track => <TrackRow
      key={track.key}
      label={track.label}
      markers={track.markers}
      frame={frame}
      duration={scene.durationFrames}
      active={
        track.kind === 'object' ? selectedObjectId === track.objectId :
        track.kind === 'camera' ? track.markers.some(marker => marker.frame === frame) :
        track.kind === 'audio' ? track.markers.some(marker => frame >= marker.frame && frame < marker.frame + (marker.durationFrames ?? 1)) :
        track.kind === 'audio-automation' ? track.markers.some(marker => marker.frame === frame) :
        track.kind === 'animation-layer' ? selectedCharacterId === track.characterId :
        track.kind === 'raster' ? track.markers.some(marker => marker.frame === frame) :
        selectedCharacterId === track.characterId
      }
      onSelect={marker => {
        if (track.kind === 'object' && track.objectId) onSelectObject(track.objectId);
        else if (track.kind === 'raster' && track.layerId) onSelectRasterCel(track.layerId, marker.id);
        else if (track.kind !== 'camera' && track.kind !== 'audio-automation' && track.characterId) onSelectCharacter(track.characterId);
        onFrameChange(marker.frame);
      }}
      onScrub={onFrameChange}
      onMove={(marker, toFrame) => {
        if (track.kind === 'object' && track.objectId) onMoveObjectKeyframe(track.objectId, marker.frame, toFrame);
        else if (track.kind === 'character-transform' && track.instanceId) onMoveCharacterTransformKeyframe(track.instanceId, marker.frame, toFrame);
        else if (track.kind === 'character-pose' && track.instanceId) onMoveCharacterPoseKeyframe(track.instanceId, marker.frame, toFrame);
        else if (track.kind === 'animation-layer' && track.instanceId && track.layerId && (marker.track === 'transform' || marker.track === 'pose')) onMoveAnimationLayerKeyframe(track.instanceId,track.layerId,marker.track,marker.id,marker.frame,toFrame);
        else if (track.kind === 'camera') onMoveCameraKeyframe(marker.frame, toFrame);
        else if (track.kind === 'raster' && track.layerId) onMoveRasterCel(track.layerId, marker.frame, toFrame);
        else if (track.kind === 'audio') onMoveAudioClip(marker.id, toFrame);
        else if (track.kind === 'audio-automation' && track.audioTrackId && (marker.track === 'gain' || marker.track === 'pan')) onMoveAudioAutomationKeyframe(track.audioTrackId, marker.track, marker.frame, toFrame);
      }}
    />)}
    <div aria-hidden="true" style={{ height: virtualWindow.bottomSpacer }} />
    {!tracks.length && <p className="timeline-empty">Добавьте рисунок, RGBA-кадр или персонажа, чтобы создавать отдельные дорожки анимации</p>}
    </div>
  </div>;
}
