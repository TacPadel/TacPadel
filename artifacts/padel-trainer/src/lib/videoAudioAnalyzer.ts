export type AudioSensitivity = "quiet" | "hall" | "loud";
export type EstimatedShotType = "arrow_ball" | "arrow_lob" | "arrow_glass";

export interface AudioHitCandidate {
  /** Zeitpunkt des erkannten Schlags im Video (Sekunden) */
  timeSec: number;
  /** Normierte Stärke relativ zum lokalen Hallen-Grundrauschen (0..1) */
  confidence: number;
  /** Geschätzter Schlagtyp aus Flugzeit & möglichem Scheiben-Vorimpuls */
  estimatedShot: EstimatedShotType;
  /** Hinweis, ob kurz vor dem Schlag ein leiserer Boden-/Glas-Peak lag */
  hasPreBounce: boolean;
}

export interface AudioAnalysisResult {
  hits: AudioHitCandidate[];
  usedFallback: boolean;
  fallbackReason?:
    | "file_too_large"
    | "no_audio_track"
    | "decode_failed"
    | "too_few_hits";
  durationSec: number;
}

export interface AnalyzeAudioOptions {
  /** Startzeit des zu analysierenden Ausschnitts in Sekunden */
  clipStart: number;
  /** Endzeit des zu analysierenden Ausschnitts in Sekunden */
  clipEnd: number;
  /** Hallen-Filter-Profil (Standard: "hall") */
  sensitivity?: AudioSensitivity;
  /** Minimaler Abstand zwischen zwei eigenständigen Schlägen (Standard: 0.42s) */
  minGapSec?: number;
  /** Maximal zurückgegebene Schlag-Kandidaten (Standard: 26) */
  maxHits?: number;
  /** Sicherheitsgrenze für Browser-RAM bei riesigen GoPro-Dateien (Standard: 180 MB) */
  maxFileSizeMb?: number;
}

interface SensitivityConfig {
  /** Wie stark ein Peak über dem lokalen Median liegen muss */
  floorMultiplier: number;
  /** Mindest-Impuls-Schärfe (Peak-Frame vs. umliegendes 120ms-Fenster) */
  minSharpness: number;
  /** Mindest-RMS im Bandpass-Signal, um Stille auszuschließen */
  minAbsoluteEnergy: number;
}

const SENSITIVITY_PRESETS: Record<AudioSensitivity, SensitivityConfig> = {
  quiet: {
    floorMultiplier: 2.6,
    minSharpness: 1.55,
    minAbsoluteEnergy: 0.008,
  },
  hall: {
    floorMultiplier: 3.4,
    minSharpness: 1.85,
    minAbsoluteEnergy: 0.014,
  },
  loud: {
    floorMultiplier: 4.4,
    minSharpness: 2.15,
    minAbsoluteEnergy: 0.022,
  },
};

/**
 * 2nd-Order Biquad Bandpass-Filter in reinem TypeScript (center ~1850 Hz, Q = 1.05).
 * Isoliert den typischen Schläger-Plopp (800–3500 Hz) und dämpft Hall, Bass & Stimmen.
 */
function applyPadelBandpass(
  samples: Float32Array,
  sampleRate: number,
  centerFreq: number = 1850,
  q: number = 1.05
): Float32Array {
  const out = new Float32Array(samples.length);
  const omega = (2 * Math.PI * centerFreq) / sampleRate;
  const sinW = Math.sin(omega);
  const cosW = Math.cos(omega);
  const alpha = sinW / (2 * q);

  const b0 = alpha;
  const b1 = 0;
  const b2 = -alpha;
  const a0 = 1 + alpha;
  const a1 = -2 * cosW;
  const a2 = 1 - alpha;

  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = a1 / a0;
  const na2 = a2 / a0;

  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;

  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = nb0 * x0 + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }

  return out;
}

/** Mischt beliebige Kanäle in einen Mono-Ausschnitt [startSample, endSample) */
function extractMonoSlice(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number
): Float32Array {
  const sr = buffer.sampleRate;
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(buffer.length, Math.ceil(endSec * sr));
  const len = Math.max(0, endIdx - startIdx);
  const mono = new Float32Array(len);

  if (len === 0 || buffer.numberOfChannels === 0) return mono;

  const channels = Math.min(2, buffer.numberOfChannels);
  const invCh = 1 / channels;

  for (let ch = 0; ch < channels; ch++) {
    const chData = buffer.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      mono[i] += chData[startIdx + i] * invCh;
    }
  }

  return mono;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/**
 * Erzeugt eine gleichmäßige Zeitstempel-Liste als Fallback, falls ein Video stumm,
 * über 180 MB groß oder akustisch zu stark überlagert ist.
 */
export function buildIntervalFallbackTimestamps(
  clipStart: number,
  clipEnd: number,
  intervalSec: number = 0.8,
  maxSteps: number = 22
): number[] {
  const safeStart = Math.max(0, clipStart);
  const safeEnd = Math.max(safeStart + 0.5, clipEnd);
  const span = safeEnd - safeStart;
  const effectiveStep = Math.max(intervalSec, span / Math.max(2, maxSteps - 1));

  const out: number[] = [];
  for (
    let t = safeStart;
    t <= safeEnd + 0.01 && out.length < maxSteps;
    t += effectiveStep
  ) {
    out.push(Number(Math.min(t, safeEnd).toFixed(2)));
  }
  return out;
}

/**
 * Analysiert die Tonspur einer lokalen Videodatei im angegebenen Zeitfenster
 * und liefert vor-gefilterte Schlag-Kandidaten inkl. geschätztem Schlagtyp.
 */
export async function detectAudioHitCandidates(
  file: File,
  options: AnalyzeAudioOptions
): Promise<AudioAnalysisResult> {
  const {
    clipStart,
    clipEnd,
    sensitivity = "hall",
    minGapSec = 0.42,
    maxHits = 26,
    maxFileSizeMb = 180,
  } = options;

  const fileSizeMb = file.size / (1024 * 1024);
  if (fileSizeMb > maxFileSizeMb) {
    return {
      hits: [],
      usedFallback: true,
      fallbackReason: "file_too_large",
      durationSec: Math.max(0, clipEnd - clipStart),
    };
  }

  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;

  if (!AudioCtxCtor) {
    return {
      hits: [],
      usedFallback: true,
      fallbackReason: "decode_failed",
      durationSec: Math.max(0, clipEnd - clipStart),
    };
  }

  const audioCtx = new AudioCtxCtor();

  try {
    const arrayBuffer = await file.arrayBuffer();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);

    if (!audioBuffer || audioBuffer.numberOfChannels === 0 || audioBuffer.duration <= 0) {
      return {
        hits: [],
        usedFallback: true,
        fallbackReason: "no_audio_track",
        durationSec: 0,
      };
    }

    const safeStart = Math.max(0, Math.min(clipStart, audioBuffer.duration));
    const safeEnd = Math.max(
      safeStart + 0.5,
      Math.min(clipEnd, audioBuffer.duration)
    );
    const mono = extractMonoSlice(audioBuffer, safeStart, safeEnd);

    if (mono.length < 1024) {
      return {
        hits: [],
        usedFallback: true,
        fallbackReason: "no_audio_track",
        durationSec: safeEnd - safeStart,
      };
    }

    // 1. Bandpass-Filter auf typische Padelschlag-Frequenzen
    const filtered = applyPadelBandpass(mono, audioBuffer.sampleRate);

    // 2. Kurzzeit-Energie (25 ms Fenster, 12 ms Schrittweite)
    const sr = audioBuffer.sampleRate;
    const winSize = Math.max(64, Math.round(sr * 0.025));
    const hopSize = Math.max(32, Math.round(sr * 0.012));
    const numFrames = Math.max(0, Math.floor((filtered.length - winSize) / hopSize));

    if (numFrames < 8) {
      return {
        hits: [],
        usedFallback: true,
        fallbackReason: "too_few_hits",
        durationSec: safeEnd - safeStart,
      };
    }

    const energies = new Float32Array(numFrames);
    for (let f = 0; f < numFrames; f++) {
      const base = f * hopSize;
      let sumSq = 0;
      for (let k = 0; k < winSize; k++) {
        const v = filtered[base + k];
        sumSq += v * v;
      }
      energies[f] = Math.sqrt(sumSq / winSize);
    }

    const cfg = SENSITIVITY_PRESETS[sensitivity];
    const floorHalfWin = Math.round(1.0 / (hopSize / sr)); // ±1.0s lokaler Hallen-Boden
    const surroundHalfWin = Math.max(3, Math.round(0.08 / (hopSize / sr))); // ±80ms für Impulsschärfe

    interface RawPeak {
      frameIdx: number;
      timeSec: number;
      energy: number;
      ratio: number;
      sharpness: number;
    }

    const rawPeaks: RawPeak[] = [];
    const subPeaks: { timeSec: number; energy: number }[] = [];

    for (let f = 2; f < numFrames - 2; f++) {
      const e = energies[f];
      if (e < cfg.minAbsoluteEnergy * 0.55) continue;

      // Lokales Maximum im ±2-Frame-Umfeld
      if (
        e < energies[f - 1] ||
        e < energies[f + 1] ||
        e < energies[f - 2] ||
        e < energies[f + 2]
      ) {
        continue;
      }

      // Lokales Hallen-Grundrauschen per Median (nimmt alle 3 Frames für Speed)
      const floorSamples: number[] = [];
      const fStart = Math.max(0, f - floorHalfWin);
      const fEnd = Math.min(numFrames - 1, f + floorHalfWin);
      for (let i = fStart; i <= fEnd; i += 3) {
        floorSamples.push(energies[i]);
      }
      const localFloor = Math.max(0.0025, medianOf(floorSamples));
      const ratio = e / localFloor;

      // Impuls-Schärfe: echter Schlag ist kurz & knackig, Jubel/Stimme ist breit
      let surroundSum = 0;
      let surroundCount = 0;
      const sStart = Math.max(0, f - surroundHalfWin);
      const sEnd = Math.min(numFrames - 1, f + surroundHalfWin);
      for (let i = sStart; i <= sEnd; i++) {
        if (Math.abs(i - f) <= 1) continue;
        surroundSum += energies[i];
        surroundCount++;
      }
      const surroundAvg = Math.max(0.002, surroundSum / Math.max(1, surroundCount));
      const sharpness = e / surroundAvg;

      const timeSec = Number((safeStart + (f * hopSize) / sr).toFixed(2));

      // Kleinere Peaks als mögliche Boden-/Glas-Kontakte merken
      if (ratio >= cfg.floorMultiplier * 0.55 && sharpness >= 1.25) {
        subPeaks.push({ timeSec, energy: e });
      }

      if (
        e >= cfg.minAbsoluteEnergy &&
        ratio >= cfg.floorMultiplier &&
        sharpness >= cfg.minSharpness
      ) {
        rawPeaks.push({
          frameIdx: f,
          timeSec,
          energy: e,
          ratio,
          sharpness,
        });
      }
    }

    // 3. Non-Maximum-Suppression: Zu nahe Peaks (z. B. Hall-Echo) zusammenfassen
    const strongFirst = [...rawPeaks].sort(
      (a, b) => b.ratio * b.sharpness - a.ratio * a.sharpness
    );
    const accepted: RawPeak[] = [];

    for (const cand of strongFirst) {
      const tooClose = accepted.some(
        (existing) => Math.abs(existing.timeSec - cand.timeSec) < minGapSec
      );
      if (!tooClose) {
        accepted.push(cand);
      }
      if (accepted.length >= maxHits) break;
    }

    accepted.sort((a, b) => a.timeSec - b.timeSec);

    if (accepted.length < 2) {
      return {
        hits: [],
        usedFallback: true,
        fallbackReason: "too_few_hits",
        durationSec: safeEnd - safeStart,
      };
    }

    // 4. Schlagtyp-Vorschätzung aus Zeitlücke & möglichem Glas-/Boden-Vorimpuls
    const hits: AudioHitCandidate[] = accepted.map((peak, idx) => {
      const nextPeak = accepted[idx + 1];
      const deltaToNext = nextPeak ? nextPeak.timeSec - peak.timeSec : 1.0;

      // Prüfen, ob 0.14s bis 0.45s VOR diesem Schlag ein weicherer Glas-/Bodenkontakt lag
      const hasPreBounce = subPeaks.some(
        (sp) =>
          sp.timeSec >= peak.timeSec - 0.45 &&
          sp.timeSec <= peak.timeSec - 0.14 &&
          sp.energy < peak.energy * 0.85
      );

      let estimatedShot: EstimatedShotType = "arrow_ball";
      if (deltaToNext >= 1.55) {
        estimatedShot = "arrow_lob";
      } else if (hasPreBounce && deltaToNext >= 0.75) {
        estimatedShot = "arrow_glass";
      }

      const rawScore =
        (peak.ratio / (cfg.floorMultiplier * 2.2)) * 0.6 +
        (peak.sharpness / (cfg.minSharpness * 1.8)) * 0.4;
      const confidence = Number(Math.max(0.2, Math.min(1, rawScore)).toFixed(2));

      return {
        timeSec: peak.timeSec,
        confidence,
        estimatedShot,
        hasPreBounce,
      };
    });

    return {
      hits,
      usedFallback: false,
      durationSec: safeEnd - safeStart,
    };
  } catch (err) {
    console.warn("Audio-Schlag-Analyse nutzt Fallback:", err);
    return {
      hits: [],
      usedFallback: true,
      fallbackReason: "decode_failed",
      durationSec: Math.max(0, clipEnd - clipStart),
    };
  } finally {
    await audioCtx.close().catch(() => {});
  }
}