import { getProportionAdjustedRig } from '../../src/animation/rigReadback.mjs';
import { Buffer } from 'node:buffer';
import { deflateSync } from 'node:zlib';
import { renderCharacterRaster, evaluateCharacterPose, evaluateSecondaryMotion } from './headlessCharacterRenderer.mjs';
import { evaluateRigConstraints } from '../../src/animation/constraints.mjs';
import { evaluateFaceKeyframes } from '../../src/animation/faceAnimation.mjs';
import { compositeRasterCel } from '../../src/core/rasterCel.mjs';
import { decodePngRgba } from '../../src/core/pngDecoder.mjs';

function cubicBezier(value,mode){const m=typeof mode==='string'&&/^cubic-bezier\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(mode);if(!m)return null;const [x1,y1,x2,y2]=m.slice(1).map(Number);if(![x1,y1,x2,y2].every(Number.isFinite)||x1<0||x1>1||x2<0||x2>1||Math.abs(y1)>10||Math.abs(y2)>10)throw new Error('Invalid cubic Bézier controls');const c=(t,a,b)=>3*(1-t)*(1-t)*t*a+3*(1-t)*t*t*b+t*t*t,s=(t,a,b)=>3*(1-t)*(1-t)*a+6*(1-t)*t*(b-a)+3*t*t*(1-b);let t=Math.max(0,Math.min(1,value));for(let i=0;i<8;i++){const e=c(t,x1,x2)-value,d=s(t,x1,x2);if(Math.abs(e)<1e-7||Math.abs(d)<1e-7)break;const n=t-e/d;if(n<0||n>1)break;t=n;}let lo=0,hi=1;for(let i=0;i<18;i++){const x=c(t,x1,x2);if(Math.abs(x-value)<1e-7)break;if(x<value)lo=t;else hi=t;t=(lo+hi)/2;}return c(t,y1,y2);}
const MAX_WIDTH = 3840;
const MAX_HEIGHT = 2160;
const MAX_PIXELS = MAX_WIDTH * MAX_HEIGHT;
const MAX_RASTER_OPERATIONS = 50_000_000;
const NAMED_COLORS = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff',
  yellow: '#ffff00', gray: '#808080', grey: '#808080', silver: '#c0c0c0', maroon: '#800000',
  purple: '#800080', fuchsia: '#ff00ff', lime: '#00ff00', olive: '#808000', navy: '#000080',
  teal: '#008080', aqua: '#00ffff', orange: '#ffa500', transparent: '#00000000',
};
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

function finite(value, label, min = -100000, max = 100000) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(label + ' is outside the rasterizer limits');
  return value;
}
function parseColor(value, label) {
  if (typeof value !== 'string' || value.length > 64) throw new Error(label + ' is not a supported color');
  const normalized = NAMED_COLORS[value.toLowerCase()] ?? value;
  const match = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(normalized);
  if (!match) throw new Error(label + ' must use a supported named color or hex value');
  const hex = match[1];
  if (hex.length <= 4) {
    return [
      parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16), hex.length === 4 ? parseInt(hex[3] + hex[3], 16) : 255,
    ];
  }
  return [
    parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16), hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255,
  ];
}
function blend(data, width, height, x, y, color, opacity) {
  const px = Math.floor(x);
  const py = Math.floor(y);
  if (px < 0 || py < 0 || px >= width || py >= height || opacity <= 0) return;
  const alpha = Math.max(0, Math.min(1, opacity * color[3] / 255));
  if (alpha <= 0) return;
  const index = (py * width + px) * 4;
  const oldAlpha = data[index + 3] / 255;
  const outAlpha = alpha + oldAlpha * (1 - alpha);
  if (outAlpha <= 0) return;
  data[index] = Math.round((color[0] * alpha + data[index] * oldAlpha * (1 - alpha)) / outAlpha);
  data[index + 1] = Math.round((color[1] * alpha + data[index + 1] * oldAlpha * (1 - alpha)) / outAlpha);
  data[index + 2] = Math.round((color[2] * alpha + data[index + 2] * oldAlpha * (1 - alpha)) / outAlpha);
  data[index + 3] = Math.round(outAlpha * 255);
}
/** Convert signed pixel-edge distance into one-pixel coverage for stable subpixel antialiasing. */
function edgeCoverage(distance, radius = 0) {
  return Math.max(0, Math.min(1, radius + 0.5 - distance));
}
function blendCovered(data, width, height, x, y, color, opacity, coverage) {
  if (coverage > 0) blend(data, width, height, x, y, color, opacity * coverage);
}
export function evaluateObjectTransform(object, frame) {
  const keys = [...(object.keyframes ?? [])].sort((a, b) => a.frame - b.frame);
  if (keys.length > 1000) throw new Error('Object exceeds the 1,000 keyframe limit');
  const base = { x: object.x, y: object.y, rotation: 0, scaleX: 1, scaleY: 1, opacity: object.opacity };
  if (!keys.length) return base;
  if (!Number.isFinite(frame)) frame = keys[0].frame;
  const seen = new Set();
  for (const key of keys) {
    if (!Number.isInteger(key.frame) || key.frame < 1 || seen.has(key.frame)) throw new Error('Object keyframes must use unique positive integer frames');
    seen.add(key.frame);
    for (const field of ['x', 'y', 'rotation', 'opacity']) finite(key[field], 'Keyframe ' + field, field === 'opacity' ? 0 : -100000, field === 'opacity' ? 1 : 100000);
    finite(key.scaleX, 'Keyframe scaleX', -100, 100);
    finite(key.scaleY, 'Keyframe scaleY', -100, 100);
    if (Math.abs(key.scaleX) < 0.01) throw new Error('Keyframe scaleX magnitude must be at least 0.01');
    if (Math.abs(key.scaleY) < 0.01) throw new Error('Keyframe scaleY magnitude must be at least 0.01');
    if (key.easing !== undefined && !['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing) && cubicBezier(.5,key.easing)===null) throw new Error('Unsupported keyframe easing');
  }
  if (frame <= keys[0].frame) return { ...base, ...keys[0] };
  if (frame >= keys[keys.length - 1].frame) return { ...base, ...keys[keys.length - 1] };
  const rightIndex = keys.findIndex(key => key.frame >= frame);
  const left = keys[rightIndex - 1];
  const right = keys[rightIndex];
  const raw = (frame - left.frame) / (right.frame - left.frame);
  const easing = left.easing ?? 'linear';
  const t = cubicBezier(raw,easing) ?? (easing === 'ease-in' ? raw * raw
    : easing === 'ease-out' ? 1 - (1 - raw) ** 2
      : easing === 'ease-in-out' ? raw < 0.5 ? 2 * raw * raw : 1 - ((-2 * raw + 2) ** 2) / 2
        : raw);
  const lerp = field => left[field] + (right[field] - left[field]) * t;
  let rotationDelta = (right.rotation - left.rotation) % 360;
  if (rotationDelta > 180) rotationDelta -= 360;
  if (rotationDelta < -180) rotationDelta += 360;
  return {
    x: lerp('x'), y: lerp('y'), rotation: left.rotation + rotationDelta * t,
    scaleX: lerp('scaleX'), scaleY: lerp('scaleY'), opacity: lerp('opacity'),
  };
}
/** Evaluate a character transform track with the same strict numeric contract as the browser evaluator. */
export function evaluateCharacterTransform(instance, frame, fallback) {
  const keys = instance?.keyframes ?? [];
  if (!Array.isArray(keys) || keys.length > 1000) throw new Error('Character transform keyframes must be an array of at most 1,000 entries');
  const seen = new Set();
  for (const key of keys) {
    if (!key || !Number.isInteger(key.frame) || key.frame < 1 || seen.has(key.frame)) {
      throw new Error('Character transform keyframes must use unique positive integer frames');
    }
    seen.add(key.frame);
    for (const field of ['x', 'y', 'rotation', 'scaleX', 'scaleY']) {
      const min = field.startsWith('scale') ? -100 : -100000;
      const max = field.startsWith('scale') ? 100 : 100000;
      finite(key[field], 'Character keyframe ' + field, min, max);
    }
    if (key.easing !== undefined && !['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing) && cubicBezier(.5,key.easing)===null) throw new Error('Unsupported character keyframe easing');
  }
  if (!keys.length) return fallback;
  const ordered = [...keys].sort((a, b) => a.frame - b.frame);
  const at = Number.isFinite(frame) ? frame : ordered[0].frame;
  const read = key => ({ x: key.x, y: key.y, rotation: key.rotation, scaleX: key.scaleX, scaleY: key.scaleY });
  const first = ordered[0], last = ordered[ordered.length - 1];
  if (at <= first.frame) return read(first);
  if (at >= last.frame) return read(last);
  const rightIndex = ordered.findIndex(key => key.frame >= at);
  const left = ordered[rightIndex - 1], right = ordered[rightIndex];
  const raw = (at - left.frame) / (right.frame - left.frame);
  const easing = left.easing ?? 'linear';
  const t = cubicBezier(raw,easing) ?? (easing === 'ease-in' ? raw * raw
    : easing === 'ease-out' ? 1 - (1 - raw) ** 2
      : easing === 'ease-in-out' ? raw < 0.5 ? 2 * raw * raw : 1 - ((-2 * raw + 2) ** 2) / 2
        : raw);
  const lerp = field => left[field] + (right[field] - left[field]) * t;
  let delta = (right.rotation - left.rotation) % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return { x: lerp('x'), y: lerp('y'), rotation: left.rotation + delta * t,
    scaleX: lerp('scaleX'), scaleY: lerp('scaleY') };
}

function makeTransform(object, transform) {
  const width = finite(object.width, 'Object width', 0, 100000);
  const height = finite(object.height, 'Object height', 0, 100000);
  const ox = finite(object.x, 'Object geometry x');
  const oy = finite(object.y, 'Object geometry y');
  const tx = finite(transform.x, 'Object transform x');
  const ty = finite(transform.y, 'Object transform y');
  const scaleX = finite(transform.scaleX, 'Object scaleX', -100, 100);
  const scaleY = finite(transform.scaleY, 'Object scaleY', -100, 100);
  const rotation = finite(transform.rotation, 'Object rotation', -360000, 360000) * Math.PI / 180;
  const cosine = Math.cos(rotation);
  const sine = Math.sin(rotation);
  const baseX = ox + width / 2;
  const baseY = oy + height / 2;
  const centerX = tx + width / 2;
  const centerY = ty + height / 2;
  const forward = (x, y) => {
    const dx = (x - baseX) * scaleX;
    const dy = (y - baseY) * scaleY;
    return { x: centerX + dx * cosine - dy * sine, y: centerY + dx * sine + dy * cosine };
  };
  const inverse = (x, y) => {
    const dx = x - centerX;
    const dy = y - centerY;
    return {
      x: baseX + (dx * cosine + dy * sine) / scaleX,
      y: baseY + (-dx * sine + dy * cosine) / scaleY,
    };
  };
  return { width, height, ox, oy, scaleX, scaleY, forward, inverse };
}
function boundsOf(points, pad, width, height) {
  return {
    left: Math.max(0, Math.floor(Math.min(...points.map(p => p.x)) - pad)),
    top: Math.max(0, Math.floor(Math.min(...points.map(p => p.y)) - pad)),
    right: Math.min(width - 1, Math.ceil(Math.max(...points.map(p => p.x)) + pad)),
    bottom: Math.min(height - 1, Math.ceil(Math.max(...points.map(p => p.y)) + pad)),
  };
}
function drawShape(data, width, height, object, frame, layerOpacity, operationBudget) {
  const transform = evaluateObjectTransform(object, frame);
  const matrix = makeTransform(object, transform);
  if (matrix.scaleX === 0 || matrix.scaleY === 0) return 0;
  const opacity = finite(transform.opacity, 'Object opacity', 0, 1) * layerOpacity;
  if (opacity <= 0) return 0;
  const strokeWidth = finite(object.strokeWidth, 'Stroke width', 0, 1000);
  const stroke = parseColor(object.stroke, 'Object stroke');
  const fill = object.fill === 'transparent' ? null : parseColor(object.fill, 'Object fill');
  const { ox, oy, width: ow, height: oh, forward, inverse } = matrix;
  const corners = [forward(ox, oy), forward(ox + ow, oy), forward(ox + ow, oy + oh), forward(ox, oy + oh)];
  const strokeRadius = strokeWidth / 2 * Math.max(Math.abs(matrix.scaleX), Math.abs(matrix.scaleY));
  const strokePad = strokeRadius + 1;
  if (object.kind === 'path') {
    if (strokeWidth === 0) return 0;
    if (!Array.isArray(object.points) || object.points.length < 2 || object.points.length > 10000) throw new Error('Path needs 2 to 10,000 points');
    const points = object.points.map(point => forward(finite(point.x, 'Path point x'), finite(point.y, 'Path point y')));
    let operations = 0;
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1];
      const b = points[i];
      const box = boundsOf([a, b], strokePad, width, height);
      operations += Math.max(0, box.right - box.left + 1) * Math.max(0, box.bottom - box.top + 1);
      if (operations > operationBudget) throw new Error('Headless PNG frame exceeds the raster operation budget');
      const vx = b.x - a.x;
      const vy = b.y - a.y;
      const lengthSquared = vx * vx + vy * vy;
      for (let py = box.top; py <= box.bottom; py += 1) {
        for (let px = box.left; px <= box.right; px += 1) {
          const wx = px + 0.5;
          const wy = py + 0.5;
          const projection = lengthSquared ? ((wx - a.x) * vx + (wy - a.y) * vy) / lengthSquared : 0;
          // CanvasRenderingContext2D defaults to butt caps. Keep the first and last
          // path endpoints flat instead of extending their stroke into round caps.
          if ((i === 1 && projection < 0) || (i === points.length - 1 && projection > 1)) continue;
          const t = Math.max(0, Math.min(1, projection));
          const dx = wx - (a.x + t * vx);
          const dy = wy - (a.y + t * vy);
          const distance = Math.sqrt(dx * dx + dy * dy);
          blendCovered(data, width, height, px, py, stroke, opacity, edgeCoverage(distance, strokeRadius));
        }
      }
    }
    return operations;
  }
  const box = boundsOf(corners, strokePad, width, height);
  const operations = Math.max(0, box.right - box.left + 1) * Math.max(0, box.bottom - box.top + 1);
  if (operations > operationBudget) throw new Error('Headless PNG frame exceeds the raster operation budget');
  for (let py = box.top; py <= box.bottom; py += 1) {
    for (let px = box.left; px <= box.right; px += 1) {
      const local = inverse(px + 0.5, py + 0.5);
      let signedInsideDistance = -Infinity;
      if (object.kind === 'rect') {
        const qx = (Math.abs(local.x - (ox + ow / 2)) - Math.abs(ow / 2)) * Math.abs(matrix.scaleX);
        const qy = (Math.abs(local.y - (oy + oh / 2)) - Math.abs(oh / 2)) * Math.abs(matrix.scaleY);
        const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
        const inside = Math.min(Math.max(qx, qy), 0);
        signedInsideDistance = -(outside + inside);
      } else if (object.kind === 'ellipse') {
        const rx = Math.abs(ow / 2);
        const ry = Math.abs(oh / 2);
        if (rx > 0 && ry > 0) {
          const dx = local.x - (ox + ow / 2);
          const dy = local.y - (oy + oh / 2);
          const k0 = Math.sqrt((dx / rx) ** 2 + (dy / ry) ** 2);
          const k1 = Math.sqrt((dx / (rx * rx)) ** 2 + (dy / (ry * ry)) ** 2);
          const localSignedDistance = k1 > 0 ? (k0 * (k0 - 1)) / k1 : -Math.min(rx, ry);
          signedInsideDistance = -localSignedDistance * Math.min(Math.abs(matrix.scaleX), Math.abs(matrix.scaleY));
        }
      } else throw new Error('Unsupported drawing object kind: ' + object.kind);
      if (fill) blendCovered(data, width, height, px, py, fill, opacity, edgeCoverage(-signedInsideDistance));
      if (strokeWidth > 0) {
        const screenStrokeRadius = strokeWidth / 2 * (Math.abs(matrix.scaleX) + Math.abs(matrix.scaleY)) / 2;
        blendCovered(data, width, height, px, py, stroke, opacity, edgeCoverage(Math.abs(signedInsideDistance), screenStrokeRadius));
      }
    }
  }
  return operations;
}

export function rasterLine(data, width, height, points, colorValue, strokeWidth, opacity, operationBudget = MAX_RASTER_OPERATIONS) {
  if (!Array.isArray(points) || points.length < 2 || strokeWidth <= 0 || opacity <= 0) return 0;
  const color = parseColor(colorValue, 'Character line color');
  if (points.length > 10000) throw new Error('Character line exceeds the 10,000 point limit');
  for (const point of points) {
    finite(point.x, 'Character line point x');
    finite(point.y, 'Character line point y');
  }
  const radius = strokeWidth / 2;
  const box = boundsOf(points, radius + 1, width, height);
  const pixelCount = Math.max(0, box.right - box.left + 1) * Math.max(0, box.bottom - box.top + 1);
  const segments = points.slice(1).map((point, index) => [points[index], point]);
  const operations = pixelCount * segments.length;
  if (!Number.isSafeInteger(operations) || operations > operationBudget) throw new Error('Headless PNG frame exceeds the raster operation budget');
  for (let py = box.top; py <= box.bottom; py += 1) {
    for (let px = box.left; px <= box.right; px += 1) {
      const wx = px + 0.5;
      const wy = py + 0.5;
      let nearest = Infinity;
      for (const [a, b] of segments) {
        const vx = b.x - a.x;
        const vy = b.y - a.y;
        const lengthSquared = vx * vx + vy * vy;
        const t = lengthSquared ? Math.max(0, Math.min(1, ((wx - a.x) * vx + (wy - a.y) * vy) / lengthSquared)) : 0;
        const dx = wx - (a.x + t * vx);
        const dy = wy - (a.y + t * vy);
        nearest = Math.min(nearest, dx * dx + dy * dy);
      }
      blendCovered(data, width, height, px, py, color, opacity, edgeCoverage(Math.sqrt(nearest), radius));
    }
  }
  return operations;
}
function pointInPolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i];
    const b = points[j];
    const crosses = (a.y > y) !== (b.y > y) &&
      x < ((b.x - a.x) * (y - a.y)) / ((b.y - a.y) || Number.EPSILON) + a.x;
    if (crosses) inside = !inside;
  }
  return inside;
}
export function rasterPolygon(data, width, height, points, fillValue, strokeValue, strokeWidth, opacity, operationBudget = MAX_RASTER_OPERATIONS) {
  if (!Array.isArray(points) || points.length < 3 || opacity <= 0) return 0;
  if (points.length > 512) throw new Error('Character polygon exceeds the 512 vertex limit');
  for (const point of points) {
    finite(point.x, 'Character polygon point x');
    finite(point.y, 'Character polygon point y');
  }
  const fill = fillValue && fillValue !== 'transparent' ? parseColor(fillValue, 'Character polygon fill') : null;
  const stroke = strokeValue && strokeValue !== 'transparent' && strokeWidth > 0 ? parseColor(strokeValue, 'Character polygon stroke') : null;
  if (!fill && !stroke) return 0;
  const strokeRadius = stroke ? strokeWidth / 2 : 0;
  const pad = stroke ? strokeRadius + 1 : 1;
  const box = boundsOf(points, pad, width, height);
  const pixelCount = Math.max(0, box.right - box.left + 1) * Math.max(0, box.bottom - box.top + 1);
  const edgePasses = (fill ? points.length : 0) + (stroke ? points.length : 0);
  const operations = pixelCount * (1 + edgePasses);
  if (!Number.isSafeInteger(operations) || operations > operationBudget) throw new Error('Headless PNG frame exceeds the raster operation budget');
  for (let py = box.top; py <= box.bottom; py += 1) {
    for (let px = box.left; px <= box.right; px += 1) {
      const x = px + 0.5;
      const y = py + 0.5;
      let nearest = Infinity;
      for (let i = 0; i < points.length; i += 1) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        const vx = b.x - a.x;
        const vy = b.y - a.y;
        const lengthSquared = vx * vx + vy * vy;
        const t = lengthSquared ? Math.max(0, Math.min(1, ((x - a.x) * vx + (y - a.y) * vy) / lengthSquared)) : 0;
        const dx = x - (a.x + t * vx);
        const dy = y - (a.y + t * vy);
        nearest = Math.min(nearest, dx * dx + dy * dy);
      }
      const distance = Math.sqrt(nearest);
      const inside = fill ? pointInPolygon(x, y, points) : false;
      if (fill) blendCovered(data, width, height, px, py, fill, opacity, edgeCoverage(distance * (inside ? -1 : 1)));
      if (stroke) blendCovered(data, width, height, px, py, stroke, opacity, edgeCoverage(distance, strokeRadius));
    }
  }
  return operations;
}

function drawImageObject(data,width,height,object,frame,layerOpacity,decoded,operationBudget){
 const t=evaluateObjectTransform(object,frame),m=makeTransform(object,t);if(!m.width||!m.height||m.scaleX===0||m.scaleY===0)return 0;
 const opacity=finite(t.opacity,'Image opacity',0,1)*layerOpacity;if(opacity<=0)return 0;
 const {ox,oy,width:ow,height:oh,forward,inverse}=m,corners=[forward(ox,oy),forward(ox+ow,oy),forward(ox+ow,oy+oh),forward(ox,oy+oh)],box=boundsOf(corners,1,width,height);
 const operations=Math.max(0,box.right-box.left+1)*Math.max(0,box.bottom-box.top+1);if(!Number.isSafeInteger(operations)||operations>operationBudget)throw new Error('Headless PNG frame exceeds the raster operation budget');
 for(let y=box.top;y<=box.bottom;y++)for(let x=box.left;x<=box.right;x++){const p=inverse(x+.5,y+.5),u=(p.x-ox)/ow,v=(p.y-oy)/oh;if(u<0||v<0||u>=1||v>=1)continue;const sx=Math.min(decoded.width-1,Math.floor(u*decoded.width)),sy=Math.min(decoded.height-1,Math.floor(v*decoded.height)),i=(sy*decoded.width+sx)*4,a=decoded.rgba[i+3];if(a)blend(data,width,height,x,y,[decoded.rgba[i],decoded.rgba[i+1],decoded.rgba[i+2],a],opacity);}
 return operations;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, payload) {
  const typeBytes = Buffer.from(type, 'ascii');
  const data = Buffer.concat([typeBytes, payload]);
  const chunk = Buffer.allocUnsafe(payload.length + 12);
  chunk.writeUInt32BE(payload.length, 0);
  data.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(data), payload.length + 8);
  return chunk;
}
function encodePng(width, height, rgba) {
  const stride = width * 4;
  const scanlines = Buffer.allocUnsafe(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    scanlines[row] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(scanlines, row + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(scanlines, { level: 6 })), pngChunk('IEND', Buffer.alloc(0))]);
}

export function evaluateCameraSettings(camera, width, height, frame = 1) {
  const base = camera ?? { x: width / 2, y: height / 2, zoom: 1, rotation: 0 };
  const baseSettings = {
    x: finite(base.x, 'Camera x', -100000, 100000),
    y: finite(base.y, 'Camera y', -100000, 100000),
    zoom: finite(base.zoom, 'Camera zoom', 0.1, 8),
    rotation: finite(base.rotation, 'Camera rotation', -360, 360),
  };
  if (base.keyframes !== undefined && (!Array.isArray(base.keyframes) || base.keyframes.length > 1000)) throw new Error('Camera keyframes must be an array of at most 1,000 entries');
  const keys = [...(base.keyframes ?? [])].sort((a, b) => a.frame - b.frame);
  if (!Number.isFinite(frame)) frame = keys[0]?.frame ?? 1;
  const seenFrames = new Set();
  for (const key of keys) {
    if (!Number.isInteger(key.frame) || key.frame < 1 || seenFrames.has(key.frame)) throw new Error('Camera keyframe frames must be unique positive integers');
    seenFrames.add(key.frame);
    if (key.easing !== undefined && !['linear', 'ease-in', 'ease-out', 'ease-in-out'].includes(key.easing) && cubicBezier(.5,key.easing)===null) throw new Error('Unsupported camera keyframe easing');
    finite(key.x, 'Camera keyframe x', -100000, 100000);
    finite(key.y, 'Camera keyframe y', -100000, 100000);
    finite(key.zoom, 'Camera keyframe zoom', 0.1, 8);
    finite(key.rotation, 'Camera keyframe rotation', -360, 360);
  }
  if (!keys.length) return baseSettings;
  const readKey = key => ({
    x: finite(key.x, 'Camera keyframe x', -100000, 100000),
    y: finite(key.y, 'Camera keyframe y', -100000, 100000),
    zoom: finite(key.zoom, 'Camera keyframe zoom', 0.1, 8),
    rotation: finite(key.rotation, 'Camera keyframe rotation', -360, 360),
  });
  const first = keys[0];
  if (frame <= first.frame) return readKey(first);
  const last = keys[keys.length - 1];
  if (frame >= last.frame) return readKey(last);
  const rightIndex = keys.findIndex(key => key.frame >= frame);
  const left = keys[rightIndex - 1];
  const right = keys[rightIndex];
  const raw = (frame - left.frame) / (right.frame - left.frame);
  const progress = cubicBezier(raw, left.easing ?? 'linear') ?? (left.easing === 'ease-in' ? raw * raw
    : left.easing === 'ease-out' ? 1 - (1 - raw) ** 2
      : left.easing === 'ease-in-out' ? raw < 0.5 ? 2 * raw * raw : 1 - ((-2 * raw + 2) ** 2) / 2
        : raw);
  const a = readKey(left);
  const b = readKey(right);
  let delta = (b.rotation - a.rotation) % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return {
    x: a.x + (b.x - a.x) * progress,
    y: a.y + (b.y - a.y) * progress,
    zoom: a.zoom + (b.zoom - a.zoom) * progress,
    rotation: a.rotation + delta * progress,
  };
}

function applySceneCamera(rgba, width, height, camera, background, frame) {
  const settings = evaluateCameraSettings(camera, width, height, frame);
  const cameraX = settings.x;
  const cameraY = settings.y;
  const zoom = settings.zoom;
  const rotation = settings.rotation;
  if (cameraX === width / 2 && cameraY === height / 2 && zoom === 1 && rotation === 0) return rgba;
  const output = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < output.length; offset += 4) {
    output[offset] = background[0];
    output[offset + 1] = background[1];
    output[offset + 2] = background[2];
    output[offset + 3] = background[3];
  }
  const angle = rotation * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = (x + 0.5 - width / 2) / zoom;
      const dy = (y + 0.5 - height / 2) / zoom;
      const worldX = cameraX + dx * cos - dy * sin;
      const worldY = cameraY + dx * sin + dy * cos;
      const target = (y * width + x) * 4;
      // Preserve the established scale-only sampling baseline. Rotated camera
      // transforms need subpixel interpolation to avoid nearest-neighbour stair steps.
      if (Math.abs(rotation % 360) < 1e-9) {
        const sourceX = Math.floor(worldX);
        const sourceY = Math.floor(worldY);
        if (sourceX >= 0 && sourceY >= 0 && sourceX < width && sourceY < height) {
          const source = (sourceY * width + sourceX) * 4;
          output[target] = rgba[source];
          output[target + 1] = rgba[source + 1];
          output[target + 2] = rgba[source + 2];
          output[target + 3] = rgba[source + 3];
        }
        continue;
      }
      // Canvas 2D rasterizes rotated vector edges with subpixel coverage.
      // Bilinear sampling in premultiplied-alpha space avoids stair-stepping.
      const sampleX = worldX - 0.5;
      const sampleY = worldY - 0.5;
      const x0 = Math.floor(sampleX);
      const y0 = Math.floor(sampleY);
      const tx = sampleX - x0;
      const ty = sampleY - y0;
      let alpha = 0;
      let red = 0, green = 0, blue = 0;
      for (let oy = 0; oy <= 1; oy += 1) {
        for (let ox = 0; ox <= 1; ox += 1) {
          const sx = x0 + ox;
          const sy = y0 + oy;
          const weight = (ox ? tx : 1 - tx) * (oy ? ty : 1 - ty);
          const source = sx < 0 || sy < 0 || sx >= width || sy >= height
            ? null : (sy * width + sx) * 4;
          const a = source === null ? background[3] / 255 : rgba[source + 3] / 255;
          const r = source === null ? background[0] : rgba[source];
          const g = source === null ? background[1] : rgba[source + 1];
          const b = source === null ? background[2] : rgba[source + 2];
          alpha += a * weight;
          red += r * a * weight;
          green += g * a * weight;
          blue += b * a * weight;
        }
      }
      if (alpha > 0) {
        output[target] = Math.round(red / alpha);
        output[target + 1] = Math.round(green / alpha);
        output[target + 2] = Math.round(blue / alpha);
        output[target + 3] = Math.round(alpha * 255);
      }
    }
  }
  return output;
}

export function renderSceneFramePng(project, scene, requestedFrame) {
  if (!project || !scene) throw new Error('A project and scene are required');
  const width = project.settings?.width;
  const height = project.settings?.height;
  const fps = project.settings?.fps;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 16 || height < 16 || width > MAX_WIDTH || height > MAX_HEIGHT || width * height > MAX_PIXELS) {
    throw new Error('Project dimensions must be valid integers within 3840×2160');
  }
  if (!Number.isFinite(fps) || fps < 1 || fps > 60) throw new Error('Project FPS must be between 1 and 60');
  if (!Number.isInteger(scene.durationFrames) || scene.durationFrames < 1 || scene.durationFrames > 10800) throw new Error('Scene duration must be between 1 and 10,800 frames');
  if (!Number.isFinite(requestedFrame)) throw new Error('Frame number must be finite');
  const frame = Math.max(1, Math.min(scene.durationFrames, Math.round(requestedFrame)));
  const rgba = new Uint8Array(width * height * 4);
  const background = parseColor(scene.background, 'Scene background');
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba[offset] = background[0];
    rgba[offset + 1] = background[1];
    rgba[offset + 2] = background[2];
    rgba[offset + 3] = background[3];
  }
  const characterById = new Map((project.characters ?? []).map(character => [character.id, character]));
  const assetById = new Map((project.assets ?? []).map(asset => [asset.id, asset]));
  const decodedAssets = new Map();
  const items = [];
  (scene.layers ?? []).forEach((layer, index) => {
    if (layer.visible === false) return;
    items.push({ kind: 'layer', layer, z: layer.zIndex ?? index, order: index });
  });
  (scene.characters ?? []).forEach((instance, index) => {
    const character = characterById.get(instance.characterId);
    if (!character?.skeleton) return;
    const fallback = { x: width * (0.32 + index * 0.24), y: height * 0.72, rotation: 0, scaleX: 1, scaleY: 1 };
    const transform = evaluateCharacterTransform(instance, frame, fallback);
    let layeredTransform = { ...transform };
    const layeredPose = evaluateCharacterPose(instance.poseKeyframes, frame);
    for (const layer of instance.animationLayers ?? []) {
      if (!layer.enabled || layer.weight === 0) continue;
      if (!Number.isFinite(layer.weight) || layer.weight < 0 || layer.weight > 1) {
        throw new Error('Animation layer weight must be in [0,1]');
      }
      const weight = layer.weight;
      if (layer.transformKeyframes?.length) {
        const sampled = evaluateCharacterTransform({ keyframes: layer.transformKeyframes }, frame, layeredTransform);
        if (layer.mode === 'additive') {
          layeredTransform = {
            x: layeredTransform.x + sampled.x * weight,
            y: layeredTransform.y + sampled.y * weight,
            rotation: layeredTransform.rotation + sampled.rotation * weight,
            scaleX: layeredTransform.scaleX * Math.pow(Math.max(0.01, Math.abs(sampled.scaleX)), weight),
            scaleY: layeredTransform.scaleY * Math.pow(Math.max(0.01, Math.abs(sampled.scaleY)), weight),
          };
        } else {
          const mix = (from, to) => from + (to - from) * weight;
          layeredTransform = {
            x: mix(layeredTransform.x, sampled.x),
            y: mix(layeredTransform.y, sampled.y),
            rotation: mix(layeredTransform.rotation, sampled.rotation),
            scaleX: mix(layeredTransform.scaleX, sampled.scaleX),
            scaleY: mix(layeredTransform.scaleY, sampled.scaleY),
          };
        }
      }
      const pose = evaluateCharacterPose(layer.poseKeyframes, frame);
      if (layer.mode === 'additive') {
        for (const [boneId, angle] of Object.entries(pose)) {
          layeredPose[boneId] = (layeredPose[boneId] ?? 0) + angle * weight;
        }
      } else if (Object.keys(pose).length) {
        // Match interpolateSkeletonPose: an override layer blends the union of
        // existing and incoming bone IDs, treating omitted target bones as zero.
        const boneIds = new Set([...Object.keys(layeredPose), ...Object.keys(pose)]);
        for (const boneId of boneIds) {
          const current = layeredPose[boneId] ?? 0;
          const target = pose[boneId] ?? 0;
          let delta = (target - current) % 360;
          if (delta > 180) delta -= 360;
          if (delta < -180) delta += 360;
          layeredPose[boneId] = current + delta * weight;
        }
      }
    }
    items.push({ kind: 'character', instance, character, transform: layeredTransform, face:evaluateFaceKeyframes(instance.faceKeyframes??[],frame), pose: evaluateRigConstraints(
        getProportionAdjustedRig(character),
        evaluateSecondaryMotion(character.skeleton, layeredPose, frame, project.settings?.fps ?? 24, instance.secondaryMotion ?? []),
        instance.constraints ?? [],
        frame,
        layeredTransform,
      ),
      z: instance.zIndex ?? (scene.layers?.length ?? 0) + index, order: (scene.layers?.length ?? 0) + index });
  });
  items.sort((a, b) => a.z - b.z || a.order - b.order);
  let objectCount = 0;
  let rasterOperations = 0;
  for (const item of items) {
    if (item.kind === 'layer') {
      const opacity = finite(item.layer.opacity, 'Layer opacity', 0, 1);
      const cel = (item.layer.rasterCels ?? []).find(candidate => candidate.frame === frame);
      if (cel) { rasterOperations += compositeRasterCel(rgba, width, height, cel, opacity, MAX_RASTER_OPERATIONS - rasterOperations); objectCount += 1; }
      for (const object of item.layer.objects ?? []) {
        if (frame < (object.frameStart ?? 1) || frame > (object.frameEnd ?? scene.durationFrames)) continue;
        objectCount += 1;
        if (objectCount > 5000) throw new Error('Headless PNG render limit is 5,000 visible objects and character primitives per frame');
        if (object.kind === 'image') {
          let decoded = decodedAssets.get(object.assetId);
          if (!decoded) {
            const asset = assetById.get(object.assetId);
            if (!asset || asset.mimeType !== 'image/png') throw new Error('Image object references a missing or unsupported PNG asset: ' + object.assetId);
            decoded = decodePngRgba(Buffer.from(asset.dataBase64, 'base64'));
            decodedAssets.set(object.assetId, decoded);
          }
          rasterOperations += drawImageObject(rgba, width, height, object, frame, opacity, decoded, MAX_RASTER_OPERATIONS - rasterOperations);
        } else rasterOperations += drawShape(rgba, width, height, object, frame, opacity, MAX_RASTER_OPERATIONS - rasterOperations);
      }
    } else {
      const rendered = renderCharacterRaster(
        rgba, width, height, item.character,
        { x: item.transform.x, y: item.transform.y }, item.pose, item.transform,
        1, MAX_RASTER_OPERATIONS - rasterOperations,
        [...(item.instance.mouthKeyframes ?? [])].filter(key => key.frame <= frame).sort((a,b) => b.frame - a.frame)[0]?.viseme ?? 'rest', item.face ?? null,
      );
      objectCount += rendered.primitives;
      if (objectCount > 5000) throw new Error('Headless PNG render limit is 5,000 visible objects and character primitives per frame');
      rasterOperations += rendered.operations;
    }
  }
  const cameraRgba = applySceneCamera(rgba, width, height, scene.camera, background, frame);
  const png = encodePng(width, height, cameraRgba);
  return { frame, width, height, objectCount, rasterOperations, bytes: png.length, png, rgba: Buffer.from(cameraRgba).toString('base64') };
}
