import { normalizeAudioEffects } from './audioEffects.mjs';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const dbToGain = db => 10 ** (db / 20);

/** RBJ cookbook biquad coefficients, matching Web Audio filter types and defaults. */
function biquadCoefficients(type, frequency, gainDb, sampleRate) {
  const f = clamp(frequency, 10, sampleRate * 0.475);
  const w = 2 * Math.PI * f / sampleRate;
  const c = Math.cos(w), s = Math.sin(w), A = dbToGain(gainDb / 2);
  const alphaPeak = s / 2; // Web Audio BiquadFilterNode default Q = 1.
  const alphaShelf = s / Math.SQRT2; // RBJ shelf slope S = 1.
  let b0, b1, b2, a0, a1, a2;
  if (type === 'peaking') {
    b0 = 1 + alphaPeak * A; b1 = -2 * c; b2 = 1 - alphaPeak * A;
    a0 = 1 + alphaPeak / A; a1 = -2 * c; a2 = 1 - alphaPeak / A;
  } else if (type === 'lowshelf') {
    const beta = 2 * Math.sqrt(A) * alphaShelf;
    b0 = A * ((A + 1) - (A - 1) * c + beta);
    b1 = 2 * A * ((A - 1) - (A + 1) * c);
    b2 = A * ((A + 1) - (A - 1) * c - beta);
    a0 = (A + 1) + (A - 1) * c + beta;
    a1 = -2 * ((A - 1) + (A + 1) * c);
    a2 = (A + 1) + (A - 1) * c - beta;
  } else {
    const beta = 2 * Math.sqrt(A) * alphaShelf;
    b0 = A * ((A + 1) + (A - 1) * c + beta);
    b1 = -2 * A * ((A - 1) + (A + 1) * c);
    b2 = A * ((A + 1) + (A - 1) * c - beta);
    a0 = (A + 1) - (A - 1) * c + beta;
    a1 = 2 * ((A - 1) - (A + 1) * c);
    a2 = (A + 1) - (A - 1) * c - beta;
  }
  return [b0/a0,b1/a0,b2/a0,a1/a0,a2/a0];
}

function runBiquad(samples, coefficients) {
  const [b0,b1,b2,a1,a2] = coefficients;
  let x1=0,x2=0,y1=0,y2=0;
  for (let i=0;i<samples.length;i++) {
    const x=samples[i], y=b0*x+b1*x1+b2*x2-a1*y1-a2*y2;
    samples[i]=Number.isFinite(y)?y:0;
    x2=x1;x1=x;y2=y1;y1=samples[i];
  }
}

function applyCompressor(left,right,sampleRate,{threshold=-18,ratio=4,knee=8,attack=.008,release=.16}={}) {
  if (ratio <= 1) return;
  const attackCoeff=Math.exp(-1/(sampleRate*Math.max(.001,attack)));
  const releaseCoeff=Math.exp(-1/(sampleRate*Math.max(.001,release)));
  const kneeStart=threshold-knee/2;
  let envelope=0;
  for(let i=0;i<left.length;i++){
    const detector=Math.max(Math.abs(left[i]),Math.abs(right[i]));
    const coeff=detector>envelope?attackCoeff:releaseCoeff;
    envelope=coeff*envelope+(1-coeff)*detector;
    const level=20*Math.log10(Math.max(envelope,1e-8));
    let reduction=0;
    if(knee>0&&level>kneeStart&&level<threshold+knee/2){
      const x=level-kneeStart;
      reduction=(1/ratio-1)*x*x/(2*knee);
    }else if(level>=threshold+knee/2){
      reduction=threshold+(level-threshold)/ratio-level;
    }
    const gain=dbToGain(Math.min(0,reduction));
    left[i]*=gain;right[i]*=gain;
  }
}

/** Deterministic Schroeder-style stereo room approximation for server-side rendering. */
function applyReverb(left,right,mix,sampleRate) {
  if(mix<=0)return;
  const delays=[.0297,.0371,.0411,.0437].map(seconds=>Math.max(1,Math.round(seconds*sampleRate)));
  const lines=[0,1].map(()=>delays.map(length=>new Float32Array(length)));
  const positions=delays.map(()=>0), feedback=.72;
  for(let i=0;i<left.length;i++){
    let wetL=0,wetR=0;
    for(let line=0;line<delays.length;line++){
      const p=positions[line], dl=lines[0][line][p], dr=lines[1][line][p];
      lines[0][line][p]=left[i]+dr*feedback;
      lines[1][line][p]=right[i]+dl*feedback;
      wetL+=dl;wetR+=dr;
      positions[line]=(p+1)%delays[line];
    }
    left[i]+=wetL*(mix*.25);
    right[i]+=wetR*(mix*.25);
  }
}

function applyDelay(left,right,settings,sampleRate) {
  if(settings.delayMs<=0||settings.delayMix<=0)return;
  const length=Math.max(1,Math.round(settings.delayMs*sampleRate/1000));
  const dl=new Float32Array(length),dr=new Float32Array(length);
  let position=0;
  for(let i=0;i<left.length;i++){
    const inputL=left[i],inputR=right[i],echoL=dl[position],echoR=dr[position];
    dl[position]=inputL+echoL*settings.delayFeedback;
    dr[position]=inputR+echoR*settings.delayFeedback;
    const dry=1-Math.max(settings.delayMix,settings.reverbMix)*.12;
    left[i]=inputL*dry+echoL*settings.delayMix;
    right[i]=inputR*dry+echoR*settings.delayMix;
    position=(position+1)%length;
  }
}

export function processTrackAudioNode(left,right,settings={},sampleRate=44100) {
  if(left.length!==right.length)throw new TypeError('Track audio channels must have equal frame counts');
  if(!Number.isInteger(sampleRate)||sampleRate<8000||sampleRate>96000)throw new RangeError('Invalid audio DSP sample rate');
  const fx=normalizeAudioEffects(settings);
  const filters=[
    ['lowshelf',120,fx.lowDb],
    ['peaking',fx.midHz,fx.midDb],
    ['highshelf',8500,fx.highDb],
  ];
  for(const [type,frequency,gain] of filters){
    if(gain===0)continue;
    const coefficients=biquadCoefficients(type,frequency,gain,sampleRate);
    runBiquad(left,coefficients);runBiquad(right,coefficients);
  }
  applyCompressor(left,right,sampleRate,{threshold:fx.compressorThreshold,ratio:fx.compressorRatio,knee:8,attack:.008,release:.16});
  applyDelay(left,right,fx,sampleRate);
  if(fx.delayMs<=0||fx.delayMix<=0){const dry=1-Math.max(fx.delayMix,fx.reverbMix)*.12;for(let i=0;i<left.length;i++){left[i]*=dry;right[i]*=dry;}}
  applyReverb(left,right,fx.reverbMix,sampleRate);
  return {left,right};
}

export function processMasterAudioNode(left,right,sampleRate=44100) {
  applyCompressor(left,right,sampleRate,{threshold:-1,ratio:12,knee:0,attack:.003,release:.18});
  return {left,right};
}
