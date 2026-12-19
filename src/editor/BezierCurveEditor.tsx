import type { KeyframeEasing } from '../core/types';
import { parseCubicBezier } from '../animation/interpolate';

type Props = { value: KeyframeEasing; onChange: (value: KeyframeEasing) => void };

export function BezierCurveEditor({ value, onChange }: Props) {
  const controls = parseCubicBezier(value) ?? [0.25, 0.1, 0.25, 1];
  const update = (index: number, raw: string) => {
    const next = [...controls] as [number, number, number, number];
    next[index] = Number(raw);
    if (!Number.isFinite(next[index])) return;
    onChange(`cubic-bezier(${next.map(point => Number(point.toFixed(4))).join(',')})` as KeyframeEasing);
  };
  return <div className="bezier-editor" aria-label="Cubic Bézier control points">
    {(['x1','y1','x2','y2'] as const).map((label,index)=><label key={label}>{label}
      <input aria-label={`Bézier ${label}`} type="number" min={index%2===0?0:-10} max={index%2===0?1:10} step="0.01" value={controls[index]} onChange={event=>update(index,event.target.value)}/>
    </label>)}
  </div>;
}
