const STAGES = Object.freeze([
  { name: 'analysis', label: 'Анализ проекта', area: 'AI Director' },
  { name: 'character_assets', label: 'Подготовка персонажей', area: 'Character Studio' },
  { name: 'scene_layout', label: 'Подготовка сцены и камеры', area: 'Scene Studio' },
  { name: 'animation', label: 'Анимация и таймлайн', area: 'Animation' },
  { name: 'quality_control', label: 'Контроль качества', area: 'Quality Control' },
  { name: 'repair', label: 'Исправление подтверждённых дефектов', area: 'Quality Control' },
  { name: 'render', label: 'Финальный рендер', area: 'Render Engine' },
  { name: 'delivery', label: 'Экспорт и доставка', area: 'Delivery' },
]);

function finite(value) { return typeof value === 'number' && Number.isFinite(value); }

/**
 * Deterministic project-aware production plan. This does not pretend to be an
 * LLM and never mutates the supplied project; it gives an AI Director a
 * validated, ordered hand-off across the real editor subsystems.
 */
export function buildDirectorPlan(project, sceneId) {
  if (!project || typeof project !== 'object' || !Array.isArray(project.scenes) || !Array.isArray(project.characters)) {
    throw new TypeError('A valid RIM Animation Studio project is required');
  }
  if (typeof sceneId !== 'string' || !sceneId) throw new TypeError('sceneId is required');
  const scene = project.scenes.find(item => item?.id === sceneId);
  if (!scene) throw new Error('Scene not found in the supplied project');
  const characterById = new Map(project.characters.map(character => [character.id, character]));
  const sceneCharacters = scene.characters.map(instance => ({
    instance,
    character: characterById.get(instance.characterId),
  }));
  const missingCharacters = sceneCharacters.filter(item => !item.character);
  const unriggedCharacters = sceneCharacters.filter(item => item.character && !item.character.skeleton);
  const unlockedCharacters = sceneCharacters.filter(item => item.character && !item.character.locked);
  const visibleLayers = scene.layers.filter(layer => layer.visible);
  const hasCamera = scene.camera && [scene.camera.x, scene.camera.y, scene.camera.zoom, scene.camera.rotation].every(finite);
  const animatedObjects = scene.layers.reduce((count, layer) => count + layer.objects.filter(object => (object.keyframes?.length ?? 0) > 0).length, 0);
  const animatedCharacters = scene.characters.filter(character => (character.keyframes?.length ?? 0) > 1 || (character.poseKeyframes?.length ?? 0) > 1).length;
  const durationValid = Number.isInteger(scene.durationFrames) && scene.durationFrames >= 1 && scene.durationFrames <= 10800;
  const dimensionsValid = Number.isInteger(project.settings?.width) && project.settings.width >= 1 &&
    Number.isInteger(project.settings?.height) && project.settings.height >= 1 &&
    project.settings.width <= 3840 && project.settings.height <= 2160 &&
    finite(project.settings?.fps) && project.settings.fps > 0 && project.settings.fps <= 60;
  const findings = [];
  if (!sceneCharacters.length) findings.push({ severity: 'warning', area: 'Character Studio', message: 'В сцене пока нет экземпляров персонажей.' });
  if (missingCharacters.length) findings.push({ severity: 'blocker', area: 'Character Studio', message: 'Есть экземпляры, у которых отсутствует Character DNA.' });
  if (unriggedCharacters.length) findings.push({ severity: 'warning', area: 'Character Studio', message: 'Некоторым персонажам требуется скелетный риг.' });
  if (unlockedCharacters.length) findings.push({ severity: 'warning', area: 'Character Studio', message: 'Паспорта части персонажей не заблокированы от случайных изменений.' });
  if (!visibleLayers.length) findings.push({ severity: 'blocker', area: 'Scene Studio', message: 'В сцене нет видимых слоёв.' });
  if (!hasCamera) findings.push({ severity: 'warning', area: 'Scene Studio', message: 'Камера отсутствует или содержит некорректные параметры.' });
  if (!durationValid || !dimensionsValid) findings.push({ severity: 'blocker', area: 'Render Engine', message: 'Длительность или параметры вывода выходят за поддерживаемые пределы.' });
  if (!animatedObjects && !animatedCharacters) findings.push({ severity: 'warning', area: 'Animation', message: 'Не обнаружены анимированные ключевые кадры.' });
  const stage = (name, ready, detail) => ({ name, label: STAGES.find(item => item.name === name).label, area: STAGES.find(item => item.name === name).area, status: ready ? 'ready' : 'needs_attention', detail });
  const stages = [
    stage('analysis', true, 'Структура проекта и целевая сцена прочитаны.'),
    stage('character_assets', !missingCharacters.length && !!sceneCharacters.length, `${sceneCharacters.length} персонажей; без Character DNA: ${missingCharacters.length}; без рига: ${unriggedCharacters.length}.`),
    stage('scene_layout', !!visibleLayers.length && !!hasCamera, `${visibleLayers.length} видимых слоёв; камера: ${hasCamera ? 'валидна' : 'требует проверки'}.`),
    stage('animation', !!(animatedObjects || animatedCharacters), `${animatedObjects} анимированных объектов; ${animatedCharacters} анимированных персонажей.`),
    stage('quality_control', true, 'Можно запускать покадровый QC-анализ после рендера выборки.'),
    stage('repair', true, 'Исправления формируются как предложения и требуют подтверждения оператора.'),
    stage('render', durationValid && dimensionsValid, `${project.settings.width}×${project.settings.height}, ${project.settings.fps} FPS, ${scene.durationFrames} кадров.`),
    stage('delivery', durationValid && dimensionsValid, 'После успешного рендера можно выполнить экспорт.'),
  ];
  const blockers = findings.filter(item => item.severity === 'blocker').length;
  const warnings = findings.filter(item => item.severity === 'warning').length;
  return {
    schemaVersion: 1,
    mode: 'deterministic-orchestration',
    automaticMutation: false,
    project: { id: project.id, name: project.name, updatedAt: project.updatedAt },
    scene: { id: scene.id, name: scene.name, durationFrames: scene.durationFrames },
    readiness: { score: Math.max(0, 100 - blockers * 30 - warnings * 8), blockers, warnings, ready: blockers === 0 },
    stages,
    findings,
    suggestedTaskStages: STAGES.map(item => item.name),
    subsystemContracts: {
      characterStudio: 'Character DNA, references, skeleton and mesh remain authoritative project data.',
      sceneStudio: 'Scene layers, camera and compositor order remain authoritative project data.',
      qualityControl: 'QC reports are technical heuristics; identity checks require tracked pixel regions or signatures.',
      repair: 'Repair plans are proposals only; no scene mutation is performed automatically.',
    },
  };
}
