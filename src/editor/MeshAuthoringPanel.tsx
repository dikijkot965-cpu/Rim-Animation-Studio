import { useMemo, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { CharacterDNA, CharacterMesh, Point, SkinPolygon } from '../core/types';
import {
  addMeshPolygon, addMeshVertex, createHumanoidMesh, deleteMeshPolygon, deleteMeshVertex,
  inspectCharacterMesh, moveMeshVertex, setMeshVertexWeight, updateMeshPolygon, commitCharacterMeshEdit,
} from '../animation/meshAuthoring';

type Props = { character: CharacterDNA; onChange: (mesh: CharacterMesh) => void; disabled?: boolean };
const VIEW_BOX = '-190 -260 380 540';

export function MeshAuthoringPanel({ character, onChange, disabled = false }: Props) {
  const [selectedVertexId, setSelectedVertexId] = useState('');
  const [selectedPolygonId, setSelectedPolygonId] = useState('');
  const [boneId, setBoneId] = useState(typeof character.skeleton?.rootBoneId === 'string' ? character.skeleton.rootBoneId : '');
  const [draggingVertexId, setDraggingVertexId] = useState('');
  const [dragPreviewMesh, setDragPreviewMesh] = useState<CharacterMesh | null>(null);
  const [drawingContour, setDrawingContour] = useState(false);
  const [contourPoints, setContourPoints] = useState<Point[]>([]);
  const [contourFill, setContourFill] = useState('#35594e');
  const mesh = dragPreviewMesh ?? character.mesh;
  const meshBones = Array.isArray(character.skeleton?.bones)
    ? character.skeleton.bones.slice(0, 256).filter(bone =>
      bone && typeof bone.id === 'string' && typeof bone.name === 'string')
    : [];
  const activeBoneId = meshBones.some(bone => bone.id === boneId) ? boneId : (meshBones[0]?.id ?? '');
  // Imported projects are untrusted input: keep the inspector usable even when
  // malformed records are present, and cap the amount of SVG work per render.
  const meshVertices = Array.isArray(mesh?.vertices)
    ? mesh.vertices.slice(0, 20_000).filter(vertex =>
      vertex && typeof vertex.id === 'string' && Number.isFinite(vertex.x) &&
      Number.isFinite(vertex.y) && vertex.weights && typeof vertex.weights === 'object' &&
      !Array.isArray(vertex.weights))
    : [];
  const meshPolygons = Array.isArray(mesh?.polygons)
    ? mesh.polygons.slice(0, 10_000).filter(polygon =>
      polygon && typeof polygon.id === 'string' && Array.isArray(polygon.vertexIds) &&
      polygon.vertexIds.length >= 3 && polygon.vertexIds.length <= 512 &&
      Number.isFinite(polygon.layer))
    : [];
  const vertexById = new Map(meshVertices.map(vertex => [vertex.id, vertex]));
  const selectedVertex = meshVertices.find(vertex => vertex.id === selectedVertexId);
  const selectedPolygon = meshPolygons.find(polygon => polygon.id === selectedPolygonId);
  const issues = useMemo(() => inspectCharacterMesh(character), [character]);
  const patch = (next: CharacterMesh) => {
    if (disabled) return;
    const committed = commitCharacterMeshEdit(character, next);
    if (committed) onChange(committed);
  };

  const toMeshPointFromClient = (svg: SVGSVGElement, clientX: number, clientY: number) => {
    const matrix = svg.getScreenCTM();
    if (!matrix) return null;
    const point = svg.createSVGPoint();
    point.x = clientX;
    point.y = clientY;
    const local = point.matrixTransform(matrix.inverse());
    return Number.isFinite(local.x) && Number.isFinite(local.y) ? { x: local.x, y: local.y } : null;
  };

  const toMeshPoint = (event: ReactPointerEvent<SVGSVGElement>) =>
    toMeshPointFromClient(event.currentTarget, event.clientX, event.clientY);

  const beginVertexDrag = (event: ReactPointerEvent<SVGCircleElement>, vertexId: string) => {
    if (disabled || !mesh) return;
    event.preventDefault();
    event.stopPropagation();
    if (drawingContour) {
      const vertex = vertexById.get(vertexId);
      if (vertex) setContourPoints(current => [...current, { x: vertex.x, y: vertex.y }]);
      return;
    }
    const svg = event.currentTarget.ownerSVGElement;
    if (!svg) return;
    svg.setPointerCapture(event.pointerId);
    setSelectedVertexId(vertexId);
    setSelectedPolygonId('');
    setDragPreviewMesh(mesh);
    setDraggingVertexId(vertexId);
  };

  const addContourPoint = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!drawingContour || disabled || !mesh) return;
    const point = toMeshPoint(event);
    if (point) setContourPoints(current => [...current, point]);
  };

  const finishContour = () => {
    if (!mesh || contourPoints.length < 3 || !activeBoneId) return;
    const polygonId = `custom-poly-${crypto.randomUUID()}`;
    let next = mesh;
    const vertexIds = contourPoints.map((point, index) => {
      const id = `${polygonId}-v${index}`;
      next = addMeshVertex(next, { id, x: point.x, y: point.y, weights: { [activeBoneId]: 1 } });
      return id;
    });
    const polygon: SkinPolygon = {
      id: polygonId, vertexIds, fill: contourFill, stroke: '#252a28', strokeWidth: 3, layer: 30,
    };
    next = addMeshPolygon(next, polygon);
    if (next !== mesh) {
      patch(next);
      setSelectedPolygonId(polygonId);
      setSelectedVertexId('');
    }
    setContourPoints([]);
    setDrawingContour(false);
  };

  const moveVertex = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!draggingVertexId || !mesh || disabled) return;
    const point = toMeshPoint(event);
    if (point) setDragPreviewMesh(moveMeshVertex(mesh, draggingVertexId, point.x, point.y));
  };

  const finishVertexDrag = () => {
    setDraggingVertexId('');
    if (dragPreviewMesh && dragPreviewMesh !== character.mesh) patch(dragPreviewMesh);
    setDragPreviewMesh(null);
  };

  const create = () => {
    try {
      patch(createHumanoidMesh(character));
      setSelectedVertexId('');
      setSelectedPolygonId('');
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    }
  };

  const addVertex = () => {
    if (!mesh || !activeBoneId) return;
    const id = `vertex-${crypto.randomUUID()}`;
    const next = addMeshVertex(mesh, { id, x: 0, y: 0, weights: { [activeBoneId]: 1 } });
    if (next !== mesh) setSelectedVertexId(id);
    patch(next);
  };

  const updateSelectedPolygon = (values: Partial<Pick<CharacterMesh['polygons'][number], 'fill' | 'stroke' | 'strokeWidth' | 'layer'>>) => {
    if (!mesh || !selectedPolygon) return;
    patch(updateMeshPolygon(mesh, selectedPolygon.id, values));
  };

  const nudgeVertex = (vertexId: string, dx: number, dy: number) => {
    if (!mesh || disabled) return;
    const vertex = vertexById.get(vertexId);
    if (!vertex) return;
    patch(moveMeshVertex(mesh, vertexId, vertex.x + dx, vertex.y + dy));
    setSelectedVertexId(vertexId);
    setSelectedPolygonId('');
  };

  return <div className="rig-editor mesh-authoring">
    <div className="section-heading">МЕШ И ДЕФОРМАЦИЯ</div>
    {!mesh ? <>
      <p className="hint">Создайте базовую полигональную модель, привязанную к костям рига. Затем перемещайте вершины прямо на холсте.</p>
      <button className="lock-toggle" onClick={create} disabled={disabled || !meshBones.length}>Создать базовый меш персонажа</button>
    </> : <>
      <div className="property-row"><span>Вершины / полигоны</span><strong>{meshVertices.length} / {meshPolygons.length}</strong></div>
      <svg
        className="mesh-viewport"
        viewBox={VIEW_BOX}
        role="group"
        aria-label="Редактор геометрии персонажа: перетаскивайте маркеры или выберите вершину и перемещайте стрелками"
        onPointerDown={addContourPoint}
        onPointerMove={moveVertex}
        onPointerUp={event => { finishVertexDrag(); if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
        onPointerCancel={finishVertexDrag}
      >
        <defs><pattern id="mesh-grid" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M 20 0 L 0 0 0 20" fill="none" stroke="#777" strokeOpacity=".16" strokeWidth=".7"/></pattern></defs>
        <rect x="-190" y="-260" width="380" height="540" fill="url(#mesh-grid)"/>
        <line x1="0" y1="-260" x2="0" y2="280" stroke="#a4a4a4" strokeOpacity=".3" strokeDasharray="4 5"/>
        {meshPolygons.slice().sort((a, b) => a.layer - b.layer).map(polygon => {
          const points = polygon.vertexIds.map(id => vertexById.get(id)).filter(Boolean);
          if (points.length !== polygon.vertexIds.length) return null;
          return <polygon
            key={polygon.id}
            points={points.map(point => `${point!.x},${point!.y}`).join(' ')}
            fill={polygon.fill}
            fillOpacity=".78"
            stroke={polygon.stroke}
            strokeWidth={polygon.strokeWidth}
            vectorEffect="non-scaling-stroke"
            className={selectedPolygonId === polygon.id ? 'selected' : ''}
            onPointerDown={event => {
              event.stopPropagation();
              if (drawingContour) {
                const svg = event.currentTarget.ownerSVGElement;
                const point = svg ? toMeshPointFromClient(svg, event.clientX, event.clientY) : null;
                if (point) setContourPoints(current => [...current, point]);
                return;
              }
              setSelectedPolygonId(polygon.id);
              setSelectedVertexId('');
            }}
          />;
        })}
        {drawingContour && contourPoints.length > 0 && <>
          <polyline points={contourPoints.map(point => `${point.x},${point.y}`).join(' ')} fill="none" stroke="#f0c16f" strokeWidth="2" strokeDasharray="5 3" vectorEffect="non-scaling-stroke"/>
          {contourPoints.map((point, index) => <circle key={index} cx={point.x} cy={point.y} r="3" fill="#fff2d1" stroke="#b47a2e" vectorEffect="non-scaling-stroke"/>)}
        </>}
        {meshVertices.map(vertex => <circle
          key={vertex.id}
          cx={vertex.x}
          cy={vertex.y}
          r={selectedVertexId === vertex.id ? 5.5 : 3.5}
          className={selectedVertexId === vertex.id ? 'mesh-vertex selected' : 'mesh-vertex'}
          tabIndex={disabled ? -1 : 0}
          role="button"
          aria-label={`Вершина ${vertex.id}, координаты ${Math.round(vertex.x)}, ${Math.round(vertex.y)}. Стрелки перемещают на 1 пиксель, Shift плюс стрелка — на 10.`}
          onFocus={() => setSelectedVertexId(vertex.id)}
          onKeyDown={event => {
            const step = event.shiftKey ? 10 : 1;
            const delta = event.key === 'ArrowLeft' ? [-step, 0] : event.key === 'ArrowRight' ? [step, 0] : event.key === 'ArrowUp' ? [0, -step] : event.key === 'ArrowDown' ? [0, step] : null;
            if (delta) { event.preventDefault(); nudgeVertex(vertex.id, delta[0], delta[1]); }
          }}
          onPointerDown={event => beginVertexDrag(event, vertex.id)}
        />)}
      </svg>
      <small className="hint">Перетаскивайте маркеры или выберите вершину клавишами Tab и перемещайте стрелками (Shift + стрелка — 10 px). Выберите полигон для изменения оформления и порядка отрисовки. Новый контур можно нарисовать касаниями или мышью.</small>
      <div className="mesh-actions">
        {!drawingContour ? <button className="lock-toggle" onClick={() => { setDrawingContour(true); setContourPoints([]); setSelectedPolygonId(''); setSelectedVertexId(''); }} disabled={disabled}>＋ Нарисовать полигон</button> : <>
          <button className="lock-toggle" onClick={finishContour} disabled={disabled || contourPoints.length < 3 || !activeBoneId}>Завершить контур ({contourPoints.length}/3+)</button>
          <button className="lock-toggle" onClick={() => { setDrawingContour(false); setContourPoints([]); }} disabled={disabled}>Отмена</button>
        </>}
      </div>
      {drawingContour && <label>Цвет нового полигона<input type="color" value={contourFill} onChange={event => setContourFill(event.target.value)}/></label>}
      <label>Вершина<select value={selectedVertexId} onChange={event => setSelectedVertexId(event.target.value)}><option value="">Выберите вершину</option>{meshVertices.map(vertex => <option key={vertex.id} value={vertex.id}>{vertex.id} · {Math.round(vertex.x)},{Math.round(vertex.y)}</option>)}</select></label>
      <div className="property-grid">
        <label>X<input type="number" value={selectedVertex?.x ?? 0} disabled={!selectedVertex || disabled} onChange={event => patch(moveMeshVertex(mesh, selectedVertexId, Number(event.target.value), selectedVertex?.y ?? 0))}/></label>
        <label>Y<input type="number" value={selectedVertex?.y ?? 0} disabled={!selectedVertex || disabled} onChange={event => patch(moveMeshVertex(mesh, selectedVertexId, selectedVertex?.x ?? 0, Number(event.target.value)))}/></label>
      </div>
      <label>Кость влияния<select value={activeBoneId} onChange={event => setBoneId(event.target.value)} disabled={!meshBones.length}>{meshBones.map(bone => <option key={bone.id} value={bone.id}>{bone.name}</option>)}</select></label>
      <label>Вес выбранной кости<input type="range" min="0" max="1" step="0.01" value={selectedVertex?.weights[activeBoneId] ?? 0} disabled={!selectedVertex || disabled} onChange={event => patch(setMeshVertexWeight(mesh, selectedVertexId, activeBoneId, Number(event.target.value)))}/></label>
      <div className="property-row"><span>Влияние кости</span><strong>{((selectedVertex?.weights[activeBoneId] ?? 0) * 100).toFixed(0)}%</strong></div>
      {selectedVertex && <div className="mesh-weight-list" aria-label="Все веса выбранной вершины">
        <strong>Распределение веса по костям</strong>
        {meshBones.map(bone => {
          const weight = selectedVertex.weights[bone.id] ?? 0;
          return <label key={bone.id} className="mesh-weight-row">
            <span>{bone.name}</span>
            <input
              aria-label={`Вес кости ${bone.name}`}
              type="range"
              min="0"
              max="1"
              step="0.01"
              value={weight}
              disabled={disabled}
              onChange={event => patch(setMeshVertexWeight(mesh, selectedVertexId, bone.id, Number(event.target.value)))}
            />
            <strong>{(weight * 100).toFixed(0)}%</strong>
          </label>;
        })}
        <small className="hint">Каждое изменение автоматически нормализует остальные влияния; сумма весов должна оставаться равной 100%.</small>
      </div>}
      <div className="mesh-actions">
        <button className="lock-toggle" onClick={addVertex} disabled={disabled}>＋ Вершина</button>
        <button className="lock-toggle" onClick={() => { if (selectedVertex) { patch(deleteMeshVertex(mesh, selectedVertexId)); setSelectedVertexId(''); } }} disabled={!selectedVertex || disabled}>Удалить вершину</button>
      </div>
      {selectedPolygon && <div className="mesh-polygon-editor">
        <strong>Полигон: {selectedPolygon.id}</strong>
        <label>Заливка<input type="color" value={/^#[0-9a-f]{6}$/i.test(selectedPolygon.fill) ? selectedPolygon.fill : '#ffffff'} disabled={disabled} onChange={event => updateSelectedPolygon({ fill: event.target.value })}/></label>
        <label>Контур<input type="color" value={/^#[0-9a-f]{6}$/i.test(selectedPolygon.stroke) ? selectedPolygon.stroke : '#252a28'} disabled={disabled} onChange={event => updateSelectedPolygon({ stroke: event.target.value })}/></label>
        <div className="property-grid">
          <label>Толщина<input type="number" min="0" max="32" step=".5" value={selectedPolygon.strokeWidth} disabled={disabled} onChange={event => updateSelectedPolygon({ strokeWidth: Number(event.target.value) })}/></label>
          <label>Слой<input type="number" min="0" step="1" value={selectedPolygon.layer} disabled={disabled} onChange={event => updateSelectedPolygon({ layer: Number(event.target.value) })}/></label>
        </div>
        <button className="lock-toggle" onClick={() => { patch(deleteMeshPolygon(mesh, selectedPolygon.id)); setSelectedPolygonId(''); }} disabled={disabled}>Удалить полигон</button>
      </div>}
      <div className="mesh-qc">
        <strong>Проверка сетки: {issues.filter(issue => issue.severity === 'error').length} ошибок · {issues.filter(issue => issue.severity === 'warning').length} предупреждений</strong>
        {issues.slice(0, 8).map((issue, index) => <small key={`${issue.code}-${issue.vertexId ?? issue.polygonId ?? index}`} className={issue.severity === 'error' ? 'error' : 'hint'}>{issue.message}</small>)}
      </div>
    </>}
  </div>;
}
