let audioCtx: AudioContext | null = null;

const TONE_SEQUENCES = {
  success: [
    [660, 0],
    [990, 0.07],
  ],
  info: [[740, 0]],
  warning: [
    [520, 0],
    [520, 0.12],
  ],
  error: [
    [330, 0],
    [247, 0.1],
  ],
} as const;

export type Tone = keyof typeof TONE_SEQUENCES;

export function playTone(kind: Tone) {
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    audioCtx ??= new Ctor();
    if (audioCtx.state === 'suspended') void audioCtx.resume();
    const now = audioCtx.currentTime;
    for (const [freq, offset] of TONE_SEQUENCES[kind]) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, now + offset);
      gain.gain.linearRampToValueAtTime(0.06, now + offset + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.22);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.25);
    }
  } catch {
    // Web Audio unavailable or blocked by autoplay policy
  }
}
