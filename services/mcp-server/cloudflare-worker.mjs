const PROTOCOL_VERSION = '2025-03-26';
const SERVER = { name: 'rim-animation-studio-mcp-edge', version: '1.0.0' };
const MAX_BODY_BYTES = 1024 * 1024;
const TOOLS = [
  { name: 'studio_capabilities', description: 'Describe the public RIM Animation Studio MCP analysis capabilities and current integration boundaries.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'studio_ai_director_plan', description: 'Inspect a supplied RIM Animation Studio project and scene, then produce an ordered plan across Character Studio, Scene Studio, Animation, Quality Control, Render and Delivery. Read-only; project data is processed in memory for this request only.', inputSchema: { type: 'object', properties: { project: { type: 'object' }, sceneId: { type: 'string', minLength: 1, maxLength: 120 } }, required: ['project','sceneId'], additionalProperties: false } },
  { name: 'studio_quality_repair_plan', description: 'Turn a supplied version-1 Quality Control report into minimal revision-bound repair proposals. Proposal-only; never edits a scene.', inputSchema: { type: 'object', properties: { report: { type: 'object' }, sceneRevision: { type: 'string', minLength: 1, maxLength: 256 } }, required: ['report','sceneRevision'], additionalProperties: false } },
];

function finite(value) { return typeof value === 'number' && Number.isFinite(value); }
function buildDirectorPlan(project, sceneId) {
  if (!project || typeof project !== 'object' || project.format !== 'rimanim' || project.schemaVersion !== 1 ||
      !Array.isArray(project.scenes) || !Array.isArray(project.characters) || !project.settings) {
    throw new Error('project must be a schema-v1 RIM Animation Studio project');
  }
  if (project.scenes.length > 500 || project.characters.length > 5000) throw new Error('project exceeds the scene or character count limit');
  const scene = project.scenes.find(item => item && item.id === sceneId);
  if (!scene) throw new Error('Scene not found');
  if (!Array.isArray(scene.layers) || !Array.isArray(scene.characters)) throw new Error('Scene layers and characters must be arrays');
  const characterById = new Map(project.characters.filter(item => item && typeof item.id === 'string').map(item => [item.id, item]));
  const sceneCharacters = scene.characters.map(instance => ({ instance, character: characterById.get(instance.characterId) }));
  const missing = sceneCharacters.filter(item => !item.character);
  const unrigged = sceneCharacters.filter(item => item.character && !item.character.skeleton);
  const unlocked = sceneCharacters.filter(item => item.character && item.character.locked !== true);
  const visibleLayers = scene.layers.filter(layer => layer && layer.visible === true);
  const camera = scene.camera;
  const hasCamera = !!camera && [camera.x,camera.y,camera.zoom,camera.rotation].every(finite) && camera.zoom > 0;
  const animatedObjects = scene.layers.reduce((sum, layer) => sum + (Array.isArray(layer?.objects) ? layer.objects.filter(object => (object.keyframes?.length ?? 0) > 0).length : 0), 0);
  const animatedCharacters = scene.characters.filter(item => (item.keyframes?.length ?? 0) > 1 || (item.poseKeyframes?.length ?? 0) > 1).length;
  const durationValid = Number.isInteger(scene.durationFrames) && scene.durationFrames >= 1 && scene.durationFrames <= 10800;
  const settings = project.settings;
  const dimensionsValid = Number.isInteger(settings.width) && settings.width >= 1 && settings.width <= 3840 &&
    Number.isInteger(settings.height) && settings.height >= 1 && settings.height <= 2160 &&
    finite(settings.fps) && settings.fps > 0 && settings.fps <= 60;
  const findings = [];
  if (!sceneCharacters.length) findings.push({ severity:'warning', area:'Character Studio', message:'В сцене пока нет персонажей.' });
  if (missing.length) findings.push({ severity:'blocker', area:'Character Studio', message:'Есть экземпляры без Character DNA.' });
  if (unrigged.length) findings.push({ severity:'warning', area:'Character Studio', message:'Некоторым персонажам нужен скелетный риг.' });
  if (unlocked.length) findings.push({ severity:'warning', area:'Character Studio', message:'Часть паспортов персонажей не заблокирована.' });
  if (!visibleLayers.length) findings.push({ severity:'blocker', area:'Scene Studio', message:'Нет видимых слоёв.' });
  if (!hasCamera) findings.push({ severity:'warning', area:'Scene Studio', message:'Камера отсутствует или некорректна.' });
  if (!durationValid || !dimensionsValid) findings.push({ severity:'blocker', area:'Render Engine', message:'Параметры вывода выходят за поддерживаемые пределы.' });
  if (!animatedObjects && !animatedCharacters) findings.push({ severity:'warning', area:'Animation', message:'Не найдены анимированные ключевые кадры.' });
  const stage = (name,label,area,ready,detail) => ({name,label,area,status:ready?'ready':'needs_attention',detail});
  const stages = [
    stage('analysis','Анализ проекта','AI Director',true,'Структура проекта и сцена прочитаны.'),
    stage('character_assets','Подготовка персонажей','Character Studio',!missing.length && !!sceneCharacters.length,`${sceneCharacters.length} персонажей; отсутствует DNA: ${missing.length}; без рига: ${unrigged.length}.`),
    stage('scene_layout','Сцена и камера','Scene Studio',!!visibleLayers.length && hasCamera,`${visibleLayers.length} видимых слоёв; камера: ${hasCamera?'валидна':'проверить'}.`),
    stage('animation','Анимация и таймлайн','Animation',!!(animatedObjects||animatedCharacters),`${animatedObjects} анимированных объектов; ${animatedCharacters} персонажей.`),
    stage('quality_control','Контроль качества','Quality Control',true,'QC должен быть выполнен по выборке отрендеренных кадров.'),
    stage('repair','Минимальный ремонт','Quality Control',true,'Предложения требуют подтверждения; сцена не изменяется автоматически.'),
    stage('render','Финальный рендер','Render Engine',durationValid&&dimensionsValid,`${settings.width}×${settings.height}, ${settings.fps} FPS, ${scene.durationFrames} кадров.`),
    stage('delivery','Экспорт и доставка','Delivery',durationValid&&dimensionsValid,'Экспорт доступен после успешного рендера.'),
  ];
  const blockers = findings.filter(item=>item.severity==='blocker').length;
  const warnings = findings.filter(item=>item.severity==='warning').length;
  return {
    schemaVersion:1, mode:'deterministic-orchestration', automaticMutation:false,
    project:{id:project.id??null,name:project.name??null,updatedAt:project.updatedAt??null},
    scene:{id:scene.id,name:scene.name??null,durationFrames:scene.durationFrames},
    readiness:{score:Math.max(0,100-blockers*30-warnings*8),blockers,warnings,ready:blockers===0},
    stages, findings,
    suggestedTaskStages:['analysis','character_assets','scene_layout','animation','quality_control','repair','render','delivery'],
    subsystemContracts:{
      characterStudio:'Character DNA, references, skeleton and mesh remain authoritative project data.',
      sceneStudio:'Scene layers, camera and compositor order remain authoritative project data.',
      qualityControl:'Identity and wardrobe checks require tracked pixel regions or signatures; visual scores are technical heuristics.',
      repair:'Repair plans are proposals only and do not mutate project data.',
    },
  };
}
function planMinimalRepairs(report, sceneRevision) {
  if (!report || report.schemaVersion !== 1 || !Array.isArray(report.findings) || report.findings.length > 1000 ||
      typeof sceneRevision !== 'string' || !sceneRevision || sceneRevision.length > 256) throw new Error('A valid version-1 QC report and sceneRevision are required');
  const proposals = [];
  for (const finding of report.findings) {
    if (!finding || typeof finding.type !== 'string') continue;
    if (finding.type === 'motion_jump' || finding.type === 'motion_acceleration') proposals.push({ finding:finding.type, frame:finding.frame, action:'review_adjacent_keyframes', scope:'affected_character_only', preserve:['character_identity','wardrobe','unrelated_layers'], requiresApproval:true });
    else if (finding.type === 'possible_flicker') proposals.push({ finding:finding.type, frame:finding.frame, action:'inspect_temporal_exposure_and_layer_visibility', scope:'affected_transition_only', preserve:['scene_geometry','character_design','camera_path'], requiresApproval:true });
    else if (finding.type === 'appearance_drift' || finding.type === 'clothing_drift') proposals.push({ finding:finding.type, frame:finding.frame, characterId:finding.characterId, action:'restore_reference_signature_for_affected_character', scope:'single_character_single_frame', preserve:['all_other_characters','background','camera','unrelated_keyframes'], requiresApproval:true });
    else if (finding.type === 'exposure_clipping') proposals.push({ finding:finding.type, frame:finding.frame, action:'propose_local_exposure_adjustment', scope:'affected_frame_or_light_only', preserve:['composition','palette_intent','character_assets'], requiresApproval:true });
  }
  return { schemaVersion:1, sceneRevision, mode:'proposal-only', automaticMutation:false, proposals };
}
function json(value,status=200,headers={}) {
  return new Response(JSON.stringify(value), { status, headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff',...headers} });
}
function toolResult(value) { return { content:[{type:'text',text:JSON.stringify(value)}], isError:false }; }
async function dispatch(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return {jsonrpc:'2.0',id:message?.id??null,error:{code:-32600,message:'Invalid JSON-RPC request'}};
  const {id,method,params={}} = message;
  if (method.startsWith('notifications/')) return null;
  if (method === 'initialize') return {jsonrpc:'2.0',id,result:{protocolVersion:PROTOCOL_VERSION,capabilities:{tools:{}},serverInfo:SERVER}};
  if (method === 'ping') return {jsonrpc:'2.0',id,result:{}};
  if (method === 'tools/list') return {jsonrpc:'2.0',id,result:{tools:TOOLS}};
  if (method === 'tools/call') {
    const name = params.name, args = params.arguments ?? {};
    try {
      let value;
      if (name === 'studio_capabilities') {
        value = {server:SERVER,transport:'stateless-streamable-http',tools:TOOLS.map(tool=>tool.name),boundaries:{projectStorage:false,renderQueue:false,supabaseConnection:false,durableTasks:false},notes:['This public edge endpoint only analyzes project/report data explicitly supplied in each request.','It does not persist project data or render video.','The full Node.js MCP and FFmpeg services remain separate deployment targets.']};
      } else if (name === 'studio_ai_director_plan') {
        if (!args.project || typeof args.project !== 'object' || typeof args.sceneId !== 'string') throw new Error('project object and sceneId are required');
        if (JSON.stringify(args.project).length > 900000) throw new Error('Project JSON exceeds the 900 KiB tool limit');
        value = buildDirectorPlan(args.project,args.sceneId);
      } else if (name === 'studio_quality_repair_plan') {
        if (!args.report || typeof args.report !== 'object' || typeof args.sceneRevision !== 'string') throw new Error('report object and sceneRevision are required');
        if (JSON.stringify(args.report).length > 250000) throw new Error('QC report exceeds the 250 KiB tool limit');
        value = planMinimalRepairs(args.report,args.sceneRevision);
      } else throw new Error('Unknown tool: '+String(name));
      return {jsonrpc:'2.0',id,result:toolResult(value)};
    } catch (error) {
      return {jsonrpc:'2.0',id,result:{content:[{type:'text',text:error instanceof Error?error.message:String(error)}],isError:true}};
    }
  }
  return {jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found: '+method}};
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const cors = {'access-control-allow-origin':'*','access-control-allow-methods':'GET, POST, OPTIONS','access-control-allow-headers':'Content-Type, Accept, MCP-Protocol-Version'};
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:cors});
    if (request.method === 'GET' && url.pathname === '/healthz') return json({status:'ok',service:SERVER.name,version:SERVER.version,transport:'stateless-streamable-http',tools:TOOLS.length},200,cors);
    if (request.method === 'GET' && url.pathname === '/') return json({service:SERVER.name,version:SERVER.version,mcp:'/mcp',health:'/healthz',authentication:'none; analysis-only tools; no persistence'},200,cors);
    if (url.pathname !== '/mcp') return json({error:'Not found'},404,cors);
    if (request.method !== 'POST') return json({error:'MCP endpoint accepts POST; GET health is /healthz'},405,{...cors,allow:'POST, OPTIONS'});
    if (!(request.headers.get('content-type')??'').toLowerCase().includes('application/json')) return json({error:'Content-Type must be application/json'},415,cors);
    const body = await request.text();
    if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) return json({error:'MCP request exceeds the 1 MiB limit'},413,cors);
    let message;
    try { message=JSON.parse(body); } catch { return json({error:'Malformed JSON'},400,cors); }
    const response = await dispatch(message);
    if (!response) return new Response(null,{status:202,headers:cors});
    return json(response,200,{...cors,'mcp-protocol-version':PROTOCOL_VERSION});
  }
};
