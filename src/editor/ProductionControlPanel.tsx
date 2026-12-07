import { useMemo, useState } from 'react';\nimport type { CSSProperties } from 'react';
import type { RimProject } from '../core/types';
import { interpolateKeyframes } from '../animation/interpolate';
import { renderSceneFrame } from '../animation/videoExport';
import { analyzeFrameSequence, planMinimalRepairs } from '../quality/continuityAnalyzer.mjs';
import type { QualityReport } from '../quality/continuityAnalyzer.mjs';
import { buildDirectorPlan } from '../production/directorPlanner.mjs';

type Props = { project: RimProject; sceneId: string };
type FrameSample = { width: number; height: number; data: Uint8Array };

const panelStyle: CSSProperties = { margin: '12px 18px', padding: 14, border: '1px solid #46534a', borderRadius: 10, background: '#1b211d', color: '#e5ece6' };
const buttonStyle: CSSProperties = { padding: '8px 12px', borderRadius: 6, border: '1px solid #627064', background: '#29352d', color: '#f1f5f1', cursor: 'pointer' };

export function ProductionControlPanel({ project, sceneId }: Props) {
  const [report, setReport] = useState<QualityReport | null>(null);
  const [repairs, setRepairs] = useState<ReturnType<typeof planMinimalRepairs> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('AI Director связан с Character DNA, Scene/Camera и QC проекта.');
  const scene = project.scenes.find(item => item.id === sceneId) ?? project.scenes[0];
  const plan = useMemo(() => {
    if (!scene) return null;
    try { return buildDirectorPlan(project, scene.id); }
    catch { return null; }
  }, [project, scene?.id]);

  const runQc = async () => {
    if (busy) return;
    if (!scene) { setMessage('В проекте нет сцены для анализа.'); return; }
    setBusy(true); setMessage('Рендер выборки кадров и анализ QC…'); setReport(null); setRepairs(null);
    try {
      const source = document.createElement('canvas');
      source.width = project.settings.width; source.height = project.settings.height;
      const sourceContext = source.getContext('2d', { alpha: false });
      const sample = document.createElement('canvas');
      sample.width = 320; sample.height = 180;
      const sampleContext = sample.getContext('2d', { alpha: false, willReadFrequently: true });
      if (!sourceContext || !sampleContext) throw new Error('Не удалось создать Canvas-контексты для QC');
      const count = Math.min(24, Math.max(2, scene.durationFrames));
      const frames: FrameSample[] = [];
      const frameNumbers: number[] = [];
      for (let index = 0; index < count; index += 1) {
        const frame = count === 1 ? 1 : Math.max(1, Math.min(scene.durationFrames, Math.round(1 + index * (scene.durationFrames - 1) / (count - 1))));
        renderSceneFrame(sourceContext, scene, project.settings.width, project.settings.height, frame, project.characters);
        sampleContext.clearRect(0, 0, sample.width, sample.height);
        sampleContext.drawImage(source, 0, 0, sample.width, sample.height);
        const pixels = sampleContext.getImageData(0, 0, sample.width, sample.height);
        frames.push({ width: sample.width, height: sample.height, data: new Uint8Array(pixels.data) });
        frameNumbers.push(frame);
      }
      const characterTracks = scene.characters.map((instance, index) => ({
        id: instance.characterId,
        samples: frameNumbers.map((frame, sampleIndex) => {
          const transform = interpolateKeyframes(instance.keyframes, frame);
          return {
            frame: sampleIndex + 1,
            x: transform?.x ?? project.settings.width * (0.32 + index * 0.24),
            y: transform?.y ?? project.settings.height * 0.72,
          };
        }),
      }));
      const next = analyzeFrameSequence(frames, { characterTracks, sampleStride: 2 });
      const revision = `${project.id}:${project.updatedAt}:${scene.id}`;
      const proposals = planMinimalRepairs(next, revision);
      setReport(next); setRepairs(proposals);
      setMessage(`QC завершён: ${next.summary.findings} замечаний, оценка ${next.score}/100. Проект не изменён.`);
    } catch (error) {
      setMessage(`QC не выполнен: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  return <section style={panelStyle} aria-label="AI Director и Quality Control">
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
      <div>
        <strong style={{ fontSize: 14 }}>AI DIRECTOR · PRODUCTION CONTROL</strong>
        <div style={{ fontSize: 12, color: '#aebbb1', marginTop: 4 }}>Character Studio → Scene Studio → Animation → Quality Control → Render</div>
      </div>
      <button style={buttonStyle} onClick={runQc} disabled={busy}>{busy ? 'Анализ…' : 'Запустить QC текущей сцены'}</button>
    </div>
    <div style={{ fontSize: 12, color: '#c3cec5', marginTop: 9 }}>{message}</div>
    {plan && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(190px,1fr))', gap: 8, marginTop: 12 }}>
      {plan.stages.map(stage => <div key={stage.name} style={{ padding: 9, borderRadius: 7, background: '#252e28', border: '1px solid #3b493f' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 12 }}>
          <strong>{stage.area}</strong><span style={{ color: stage.status === 'ready' ? '#9ad7a7' : '#e6c27e' }}>{stage.status === 'ready' ? 'готово' : 'проверить'}</span>
        </div>
        <div style={{ fontSize: 12, marginTop: 4 }}>{stage.label}</div>
        <div style={{ fontSize: 11, color: '#aebbb1', marginTop: 4 }}>{stage.detail}</div>
      </div>)}
    </div>}
    {plan && <div style={{ fontSize: 12, marginTop: 10, color: plan.readiness.ready ? '#9ad7a7' : '#e6c27e' }}>
      Готовность: {plan.readiness.score}/100 · блокирующих проблем: {plan.readiness.blockers} · предупреждений: {plan.readiness.warnings}
    </div>}
    {report && <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid #3b493f' }}>
      <strong style={{ fontSize: 13 }}>Quality Control: {report.grade} · {report.score}/100</strong>
      <div style={{ fontSize: 12, color: '#b9c5bc', marginTop: 4 }}>
        {report.frameCount} выборочных кадров · {report.summary.findings} замечаний · {report.confidence.identity === 'not-assessed' ? 'постоянство внешности/одежды не оценивалось без трекера регионов' : 'проверка идентичности по переданным признакам'}
      </div>
      {report.findings.slice(0, 8).map((finding, index) => <div key={index} style={{ fontSize: 12, marginTop: 5 }}>
        <span style={{ color: finding.severity === 'high' ? '#f19b8d' : '#e6c27e' }}>{String(finding.severity).toUpperCase()}</span> · {String(finding.type)} · кадр {String(finding.frame ?? '—')}
      </div>)}
      {repairs && <div style={{ fontSize: 12, color: '#b9c5bc', marginTop: 8 }}>
        Предложения по ремонту: {repairs.proposals.length}. Все предложения требуют подтверждения; автоматического изменения сцены нет.
      </div>}
    </div>}
  </section>;
}
