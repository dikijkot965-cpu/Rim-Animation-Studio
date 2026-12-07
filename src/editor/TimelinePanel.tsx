import { useRef } from 'react';
import type { Scene } from '../core/types';
import { frameFromTimelinePosition, stepTimelineFrame } from '../animation/timeline';

type Props = {
  scene: Scene;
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
};

type Marker = { id: string; frame: number; label: string };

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
        className={`timeline-marker ${marker.frame === frame ? 'current' : ''}`}
        style={{ left: `${duration <= 1 ? 0 : ((marker.frame - 1) / (duration - 1)) * 100}%` }}
        title={`${label}: кадр ${marker.frame}. Перетащите для перемещения ключа.`}
        aria-label={`${label}, ключевой кадр ${marker.frame}. Перетащите для перемещения.`}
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

export function TimelinePanel({ scene, frame, selectedObjectId, selectedCharacterId, onFrameChange, onSelectObject, onSelectCharacter, onMoveObjectKeyframe, onMoveCharacterTransformKeyframe, onMoveCharacterPoseKeyframe, onMoveCameraKeyframe }: Props) {
  const objectTracks = scene.layers.flatMap(layer => layer.objects.map(object => ({
    key: `object:${object.id}`,
    label: `${layer.name} / ${object.kind === 'path' ? 'Рисунок' : object.kind === 'rect' ? 'Прямоугольник' : 'Эллипс'}`,
    objectId: object.id,
    markers: (object.keyframes ?? []).map(key => ({ id: key.id, frame: key.frame, label: 'Объект' })),
  })));
  const cameraTrack = scene.camera?.keyframes?.length ? [{
    key: 'camera:scene',
    label: 'Камера / Положение',
    markers: scene.camera.keyframes.map(key => ({ id: key.id, frame: key.frame, label: 'Камера' })),
  }] : [];
  const characterTracks = scene.characters.flatMap(instance => {
    const transform = instance.keyframes.map(key => ({ id: key.id, frame: key.frame, label: 'Трансформация' }));
    const pose = (instance.poseKeyframes ?? []).map(key => ({ id: key.id, frame: key.frame, label: 'Поза' }));
    return [
      { key: `character-transform:${instance.id}`, label: `${instance.name} / Положение`, characterId: instance.characterId, instanceId: instance.id, kind: 'transform' as const, markers: transform },
      { key: `character-pose:${instance.id}`, label: `${instance.name} / Скелетная поза`, characterId: instance.characterId, instanceId: instance.id, kind: 'pose' as const, markers: pose },
    ];
  });
  return <div className="timeline-lanes" aria-label="Дорожки ключевых кадров">
    {objectTracks.map(track => <TrackRow key={track.key} label={track.label} markers={track.markers} frame={frame} duration={scene.durationFrames} active={selectedObjectId === track.objectId} onSelect={marker => { onSelectObject(track.objectId); onFrameChange(marker.frame); }} onScrub={onFrameChange} onMove={(marker, toFrame) => onMoveObjectKeyframe(track.objectId, marker.frame, toFrame)} />)}
    {cameraTrack.map(track => <TrackRow key={track.key} label={track.label} markers={track.markers} frame={frame} duration={scene.durationFrames} active={track.markers.some(marker => marker.frame === frame)} onSelect={marker => onFrameChange(marker.frame)} onScrub={onFrameChange} onMove={(marker, toFrame) => onMoveCameraKeyframe(marker.frame, toFrame)} />)}
    {characterTracks.map(track => <TrackRow key={track.key} label={track.label} markers={track.markers} frame={frame} duration={scene.durationFrames} active={selectedCharacterId === track.characterId} onSelect={marker => { onSelectCharacter(track.characterId); onFrameChange(marker.frame); }} onScrub={onFrameChange} onMove={(marker, toFrame) => track.kind === 'transform' ? onMoveCharacterTransformKeyframe(track.instanceId, marker.frame, toFrame) : onMoveCharacterPoseKeyframe(track.instanceId, marker.frame, toFrame)} />)}
    {!objectTracks.length && !characterTracks.length && !cameraTrack.length && <p className="timeline-empty">Добавьте рисунок или персонажа, чтобы создавать отдельные дорожки анимации</p>}
  </div>;
}
