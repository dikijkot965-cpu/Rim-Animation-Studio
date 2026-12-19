export const AUDIO_EFFECT_DEFAULTS = Object.freeze({ lowDb: 0, midDb: 0, highDb: 0, midHz: 1200, compressorThreshold: 0, compressorRatio: 1, delayMs: 0, delayFeedback: 0, delayMix: 0, reverbMix: 0 });
export function normalizeAudioEffects(input = {}) {
  const number = (key, fallback, min, max) => { const value = Number(input[key]); return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback; };
  return { lowDb:number("lowDb",0,-18,18), midDb:number("midDb",0,-18,18), highDb:number("highDb",0,-18,18), midHz:number("midHz",1200,200,8000), compressorThreshold:number("compressorThreshold",0,-48,0), compressorRatio:number("compressorRatio",1,1,12), delayMs:number("delayMs",0,0,700), delayFeedback:number("delayFeedback",0,0,.75), delayMix:number("delayMix",0,0,1), reverbMix:number("reverbMix",0,0,1) };
}
/** Build one shared effects bus per mixer track in OfflineAudioContext. */
export function createAudioTrackEffectChain(context, destination, settings = {}) {
  const fx = normalizeAudioEffects(settings);
  const input = context.createGain();
  let tail = input;
  const filter = (type, frequency, gain) => { const node=context.createBiquadFilter(); node.type=type; node.frequency.value=frequency; node.gain.value=gain; tail.connect(node); tail=node; };
  filter("lowshelf",120,fx.lowDb); filter("peaking",fx.midHz,fx.midDb); filter("highshelf",8500,fx.highDb);
  if (fx.compressorRatio > 1.001) { const comp=context.createDynamicsCompressor(); comp.threshold.value=fx.compressorThreshold; comp.knee.value=8; comp.ratio.value=fx.compressorRatio; comp.attack.value=.008; comp.release.value=.16; tail.connect(comp); tail=comp; }
  const dry=context.createGain(); dry.gain.value=1-Math.max(fx.delayMix,fx.reverbMix)*.12; tail.connect(dry); dry.connect(destination);
  if (fx.delayMs>0 && fx.delayMix>0) { const delay=context.createDelay(1), feedback=context.createGain(), wet=context.createGain(); delay.delayTime.value=fx.delayMs/1000; feedback.gain.value=fx.delayFeedback; wet.gain.value=fx.delayMix; tail.connect(delay); delay.connect(feedback); feedback.connect(delay); delay.connect(wet); wet.connect(destination); }
  if (fx.reverbMix>0) { const convolver=context.createConvolver(), wet=context.createGain(), seconds=1.8, impulse=context.createBuffer(2,Math.floor(context.sampleRate*seconds),context.sampleRate); for(let channel=0;channel<2;channel++){const samples=impulse.getChannelData(channel);for(let i=0;i<samples.length;i++){const decay=Math.pow(1-i/samples.length,3.2);samples[i]=Math.sin(i*(channel?.071:.067))*Math.cos(i*.013)*decay*.32;}} convolver.buffer=impulse; wet.gain.value=fx.reverbMix; tail.connect(convolver); convolver.connect(wet); wet.connect(destination); }
  return input;
}
