export type PvpDeadlineHours = 1 | 24;
export type PvpPace = "live" | "daily";
export type PvpTargetScore = 7 | 10;
export type PvpShotQuality = "crit" | "strong" | "solid" | "wobble" | "error";

export const PVP_MIN_TACSCORE = 2000;
export const PVP_MAX_ACTIVE_MATCHES = 5;
export const PVP_MAX_STAMINA = 50;

export const PVP_DEADLINE_OPTIONS: readonly PvpDeadlineHours[] = [1, 24] as const;
export const PVP_PACE_OPTIONS: readonly PvpPace[] = ["live", "daily"] as const;
export const PVP_TARGET_SCORE_OPTIONS: readonly PvpTargetScore[] = [7, 10] as const;

/** Live-Duell Shot-Clock & 2-Strike-Schutz gegen kurze Netz-Hänger */
export const PVP_LIVE_TURN_LIMIT_SEC = 45;
export const PVP_DAILY_TURN_LIMIT_SEC = 24 * 60 * 60;
/** 5s Puffer bevor der wartende Gegner den Strike einfordern darf (verhindert Race-Conditions) */
export const PVP_LIVE_CLAIM_BUFFER_SEC = 5;
/** 1. Zeitablauf = 1 Punkt für Gegner, 2. Zeitablauf = Matchverlust */
export const PVP_LIVE_MAX_STRIKES = 2;

/** Zeitpuffer beim Anti-Reload-Check, damit kleine Netzwerklatenzen nicht bestraft werden */
export const PVP_INTERCEPT_RELOAD_GRACE_MS = 2800;

/** Angeglichene Basis-Stats im Freundschafts-PvP (Stufe 1: 100 % Skill) */
export const PVP_EQUALIZED_STATS = {
  smash: 60,
  control: 60,
  defense: 60,
  agility: 60,
} as const;

/**
 * Minimierter RPG-Würfel:
 * - Kein künstliches Winner-Blocken, sondern gezielte Crit-Chancen bei sauberem Stellungsspiel.
 * - Bei SMASH entscheidet die Por-3-Crit-Chance, ob der Ball real über die 3m-Wand fliegt.
 */
export const PVP_CRIT_CHANCES = {
  /** Por-3 Crit-Chance beim optimalen Smash vom Netz (Row >= 3, Ziel Row <= 3) */
  smashPor3Base: 0.24,
  /** Bonus, wenn der vorherige Gegnerball ein Wackler / hoher Ball war */
  smashPor3VsWobbleBonus: 0.14,
  /** Crit-Chance für besonders scharfe Offensivschläge (kürzerer Abfang-Timer, schwerer Winkel) */
  offensiveCritBase: 0.14,
  /** Kleine Streuung bei extrem aggressivem Schlag aus schwerer Position -> Wackler statt Solid */
  pressureWobbleChance: 0.12,
  /** Risiko bei 0 Ausdauer, dass ein Schlag ins Netz fällt oder wackelt */
  exhaustedNetErrorChance: 0.28,
} as const;

/**
 * Timer- & Flugzeit-Skalierung (Symbiose aus Timer, Laufweg & Glas-Physik)
 * Basis ist immer die reale 3D-Flugzeit aus glassPhysics.getMatchFlightDurationMs().
 */
export const PVP_TIMER_CONFIG = {
  launchDelayMs: 280,
  /** Multiplikator auf die reale Flugzeit je nach Schlagqualität des Angreifers */
  qualityFlightMultiplier: {
    crit: 1.48,
    strong: 1.72,
    solid: 1.98,
    wobble: 2.30,
  },
  /** Untere & obere Grenzen für faire mobile Bedienbarkeit */
  minPlayableMs: 3600,
  maxPlayableMs: 6800,
  /** Extra-Druck: Smash gegen Verteidiger, die weit vorne am Netz stehen */
  smashVsNetMultiplier: 0.86,
  /** Ausdauer-Strafe, wenn der Verteidiger bei 0 Stamina steht */
  exhaustedDefenderMultiplier: 0.78,
  /** Animationszeit für direkte Fehler oder Por-3-Ausflug */
  errorAnimMs: 2500,
  por3FlightFactor: 1.18,
} as const;

export const PVP_STAMINA_CONFIG = {
  shotBaseCost: 2,
  /** Kritische/harte Bälle kosten den Verteidiger beim nächsten Schlag leicht mehr Kondition */
  receiveCritExtraCost: 1,
  tacticalRunRegen: 3,
  pointRegen: 1.5,
} as const;

export interface PvpEmoteDef {
  id: "vamos" | "nice_shot" | "glass_magic" | "gg";
  icon: string;
  de: string;
  en: string;
  es: string;
}

export const PVP_EMOTES: readonly PvpEmoteDef[] = [
  { id: "vamos", icon: "\u{1F525}", de: "Vamos!", en: "Vamos!", es: "¡Vamos!" },
  { id: "nice_shot", icon: "\u{1F44F}", de: "Starker Ball!", en: "Great shot!", es: "¡Buena bola!" },
  { id: "glass_magic", icon: "\u{1FA9F}", de: "Was ein Glasball!", en: "What a glass ball!", es: "¡Vaya cristal!" },
  { id: "gg", icon: "\u{1F91D}", de: "Starkes Match!", en: "GG!", es: "¡Buen partido!" },
] as const;
