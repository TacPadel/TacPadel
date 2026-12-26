import type { TurnResult } from "../engine/GameLogic";
import { getMatchFlightDurationMs, type MatchOutcome } from "./glassPhysics";
import {
  PVP_CRIT_CHANCES,
  PVP_DAILY_TURN_LIMIT_SEC,
  PVP_DEADLINE_OPTIONS,
  PVP_INTERCEPT_RELOAD_GRACE_MS,
  PVP_LIVE_MAX_STRIKES,
  PVP_LIVE_TURN_LIMIT_SEC,
  PVP_MAX_STAMINA,
  PVP_STAMINA_CONFIG,
  PVP_TIMER_CONFIG,
  type PvpDeadlineHours,
  type PvpPace,
  type PvpShotQuality,
  type PvpTargetScore,
} from "./pvpBalance";

export type PvpRole = "host" | "guest";
export type PvpMatchMode = "friendly" | "open" | "ranked";
export type PvpMatchStatus = "waiting" | "active" | "finished" | "abandoned";
export type PvpTurnPhase = "planning" | "awaiting_intercept";
export type PvpEndReason = "score" | "forfeit" | "timeout";

export interface PvpSettings {
  targetScore: PvpTargetScore;
  deadlineHours: PvpDeadlineHours;
  /** Tempo-Modus: "live" (45s Shot-Clock + 2-Strike) oder "daily" (24h Zug-um-Zug) */
  pace?: PvpPace;
  /** Exaktes Zuglimit in Sekunden (45 im Live-Modus, 86400 im 24h-Modus) */
  turnLimitSec?: number;
  profiMode: boolean;
  staminaEnabled: boolean;
  equalizedGear: boolean;
}

/**
 * Kanonischer Court-Zustand in Supabase:
 * Jedes Team ist in SEINER EIGENEN lokalen Sicht ("left"-Hälfte) gespeichert.
 * Beim Anzeigen für den jeweiligen Spieler wird nur der Gegner 180° gespiegelt.
 */
export interface PvpCourtState {
  hostYou: string;
  hostPartner: string;
  guestYou: string;
  guestPartner: string;
  /** Wer den Ball aktuell hat bzw. zuletzt gespielt hat */
  ballOwner: PvpRole;
  /** Zone des Balls in der lokalen Perspektive von ballOwner */
  ballZone: string;
  /** Schlagtyp oder "PREPARE_SERVE" */
  ballType: string;
  /** Live-Modus 2-Strike-Zähler (1. Zeitablauf = Punktverlust, 2. = Matchverlust) */
  hostTimeoutStrikes?: number;
  guestTimeoutStrikes?: number;
}

export interface PvpStaminaState {
  hostYou: number;
  hostPartner: number;
  guestYou: number;
  guestPartner: number;
}

export interface PvpMovePayload {
  turnNumber: number;
  actorRole: PvpRole;
  hitterSlot: "you" | "partner";
  shot: string;
  /** Alle Zonen in der Perspektive von actorRole */
  fromZone: string;
  targetZone: string;
  actorYouRun: string;
  actorPartnerRun: string;

  quality: PvpShotQuality;
  isCrit: boolean;
  isPor3Crit: boolean;
  turnResult: TurnResult;
  outcome: MatchOutcome;
  timerDurationMs: number;
  flightDurationMs: number;

  /** Feedback-Keys/Texte für Overlay */
  title: string;
  message: string;

  /** Anti-Reload-Schutz: gesetzt sobald der Verteidiger "Ball annehmen" drückt oder Live startet */
  interceptStartedAt?: string | null;
  /** Live-Strike-Marker, damit beide Clients das 1/2-Strike-Overlay sauber anzeigen */
  timeoutStrikeByRole?: PvpRole | null;
  timeoutStrikeCount?: number | null;
  /** Optionales Emote nach Punktabschluss */
  emoteId?: "vamos" | "nice_shot" | "glass_magic" | "gg" | null;
  createdAt: string;
}

export interface PvpMatchRecord {
  id: string;
  invite_code: string;
  mode: PvpMatchMode;
  status: PvpMatchStatus;
  host_id: string;
  guest_id: string | null;
  host_name: string;
  guest_name: string | null;
  host_avatar: string | null;
  guest_avatar: string | null;
  winner_role: PvpRole | null;
  end_reason: PvpEndReason | null;
  turn_owner: PvpRole;
  turn_phase: PvpTurnPhase;
  turn_number: number;
  score_host: number;
  score_guest: number;
  serve_number: 1 | 2;
  settings: PvpSettings;
  court_state: PvpCourtState;
  stamina_state: PvpStaminaState;
  last_move: PvpMovePayload | null;
  turn_deadline_at: string;
  created_at: string;
  updated_at: string;
}

export interface PvpStatsRecord {
  user_id: string;
  matches_played: number;
  wins: number;
  losses: number;
  current_streak: number;
  best_streak: number;
  updated_at: string;
}

// ============================================================================
// 1. KOORDINATEN-SPIEGELUNG, PACE & DEADLINE-HELFER
// ============================================================================

const MIRROR_COL_MAP: Record<string, string> = {
  A: "E",
  B: "D",
  C: "C",
  D: "B",
  E: "A",
};

/** Spiegelt eine Zone um 180° (A<->E, B<->D, C<->C; Zeile 1..5 bleibt identisch) */
export function mirrorZone(zone: string): string {
  if (!zone || zone.length < 2) return zone || "C2";
  const col = zone[0].toUpperCase();
  const row = zone.slice(1);
  return `${MIRROR_COL_MAP[col] || col}${row}`;
}

export function getOppositeRole(role: PvpRole): PvpRole {
  return role === "host" ? "guest" : "host";
}

export function getViewerRole(match: PvpMatchRecord, userId: string | null): PvpRole | null {
  if (!userId) return null;
  if (match.host_id === userId) return "host";
  if (match.guest_id === userId) return "guest";
  return null;
}

export function getZoneDist(z1: string, z2: string): number {
  if (!z1 || !z2) return 0;
  const cols = ["A", "B", "C", "D", "E"];
  const c1 = cols.indexOf(z1[0].toUpperCase());
  const r1 = parseInt(z1[1], 10);
  const c2 = cols.indexOf(z2[0].toUpperCase());
  const r2 = parseInt(z2[1], 10);
  if (c1 < 0 || c2 < 0 || isNaN(r1) || isNaN(r2)) return 0;
  return Math.abs(c1 - c2) + Math.abs(r1 - r2);
}

/** Generiert lesbare Raum-Codes ohne verwechselbare Zeichen (z. B. TP-7K4M) */
export function generatePvpInviteCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `TP-${code}`;
}

export function getMatchPace(settings?: Partial<PvpSettings> | null): PvpPace {
  return settings?.pace === "live" ? "live" : "daily";
}

export function isLivePvpMatch(settings?: Partial<PvpSettings> | null): boolean {
  return getMatchPace(settings) === "live";
}

export function getTurnLimitSec(settings?: Partial<PvpSettings> | null): number {
  if (getMatchPace(settings) === "live") {
    return settings?.turnLimitSec && settings.turnLimitSec >= 15
      ? settings.turnLimitSec
      : PVP_LIVE_TURN_LIMIT_SEC;
  }
  if (settings?.turnLimitSec && settings.turnLimitSec >= 60) {
    return settings.turnLimitSec;
  }
  return settings?.deadlineHours === 1 ? 3600 : PVP_DAILY_TURN_LIMIT_SEC;
}

export function getTimeoutStrikes(courtState?: Partial<PvpCourtState> | null): {
  host: number;
  guest: number;
} {
  return {
    host: Math.max(0, Number(courtState?.hostTimeoutStrikes || 0)),
    guest: Math.max(0, Number(courtState?.guestTimeoutStrikes || 0)),
  };
}

export function computeDeadlineIso(
  settingsOrHours: PvpDeadlineHours | Partial<PvpSettings>
): string {
  if (typeof settingsOrHours === "number") {
    const safeHours = PVP_DEADLINE_OPTIONS.includes(settingsOrHours) ? settingsOrHours : 24;
    return new Date(Date.now() + safeHours * 60 * 60 * 1000).toISOString();
  }
  const limitSec = getTurnLimitSec(settingsOrHours);
  return new Date(Date.now() + limitSec * 1000).toISOString();
}

// ============================================================================
// 2. TIEBREAK-AUFSCHLAGROTATION & STARTAUFSTELLUNG PRO PUNKT
// ============================================================================

export function getPvpServerInfo(totalPoints: number): {
  serverRole: PvpRole;
  serverSlot: "you" | "partner";
  isRightCourt: boolean;
} {
  const isRightCourt = totalPoints % 2 === 0;
  if (totalPoints === 0) {
    return { serverRole: "host", serverSlot: "you", isRightCourt: true };
  }

  const block = Math.floor((totalPoints + 1) / 2) % 4;
  switch (block) {
    case 1:
      return { serverRole: "guest", serverSlot: "you", isRightCourt };
    case 2:
      return { serverRole: "host", serverSlot: "partner", isRightCourt };
    case 3:
      return { serverRole: "guest", serverSlot: "partner", isRightCourt };
    default:
      return { serverRole: "host", serverSlot: "you", isRightCourt };
  }
}

/** Erstellt die saubere Startaufstellung beider Teams (jeweils in lokaler Sicht) und übernimmt Live-Strikes */
export function buildInitialPointCourtState(
  totalPoints: number,
  strikes?: { hostTimeoutStrikes?: number; guestTimeoutStrikes?: number }
): PvpCourtState {
  const { serverRole, serverSlot, isRightCourt } = getPvpServerInfo(totalPoints);

  const serverYou =
    serverSlot === "you" ? (isRightCourt ? "D1" : "B1") : "B4";
  const serverPartner =
    serverSlot === "partner" ? (isRightCourt ? "D1" : "B1") : "D4";

  // Diagonaler Returner: Wenn Aufschläger von rechts (D1) schlägt, nimmt Gegner auf seiner rechten Seite (D1) an
  const receiverYou = isRightCourt ? "B2" : "B1";
  const receiverPartner = isRightCourt ? "D1" : "D2";

  const ballZone = serverSlot === "you" ? serverYou : serverPartner;
  const strikeMeta = {
    hostTimeoutStrikes: strikes?.hostTimeoutStrikes || 0,
    guestTimeoutStrikes: strikes?.guestTimeoutStrikes || 0,
  };

  if (serverRole === "host") {
    return {
      hostYou: serverYou,
      hostPartner: serverPartner,
      guestYou: receiverYou,
      guestPartner: receiverPartner,
      ballOwner: "host",
      ballZone,
      ballType: "PREPARE_SERVE",
      ...strikeMeta,
    };
  }

  return {
    hostYou: receiverYou,
    hostPartner: receiverPartner,
    guestYou: serverYou,
    guestPartner: serverPartner,
    ballOwner: "guest",
    ballZone,
    ballType: "PREPARE_SERVE",
    ...strikeMeta,
  };
}

export function createInitialPvpStamina(): PvpStaminaState {
  return {
    hostYou: PVP_MAX_STAMINA,
    hostPartner: PVP_MAX_STAMINA,
    guestYou: PVP_MAX_STAMINA,
    guestPartner: PVP_MAX_STAMINA,
  };
}

// ============================================================================
// 3. PROJEKTION FÜR SCENARIOCOURT3D (AUS SICHT DES AKTUELLEN SPIELERS)
// ============================================================================

export interface PvpViewerProjection {
  myRole: PvpRole;
  oppRole: PvpRole;
  isMyTurn: boolean;
  pace: PvpPace;
  isLive: boolean;
  turnLimitSec: number;
  myTimeoutStrikes: number;
  oppTimeoutStrikes: number;
  maxTimeoutStrikes: number;
  myScore: number;
  oppScore: number;
  myName: string;
  oppName: string;
  myAvatar: string | null;
  oppAvatar: string | null;
  /** Direkt kompatibel mit ScenarioCourt3D `positions` */
  courtPositions: {
    you: string;
    partner: string;
    opp1: string;
    opp2: string;
    ball: { side: "left" | "right"; zone: string; type: string };
  };
  stamina: {
    you: number;
    partner: number;
    opp1: number;
    opp2: number;
  };
  /** Eingehender Gegnerzug bereits in die Perspektive des aktuellen Spielers gespiegelt */
  mirroredIncomingMove: {
    hitterOppId: "opp1" | "opp2";
    shot: string;
    fromZoneRight: string;
    targetZoneLeft: string;
    opp1RunRight: string;
    opp2RunRight: string;
    quality: PvpShotQuality;
    isCrit: boolean;
    isPor3Crit: boolean;
    turnResult: TurnResult;
    outcome: MatchOutcome;
    timerDurationMs: number;
    flightDurationMs: number;
    interceptStartedAt: string | null;
    title: string;
    message: string;
  } | null;
}

export function projectMatchForViewer(
  match: PvpMatchRecord,
  myRole: PvpRole
): PvpViewerProjection {
  const oppRole = getOppositeRole(myRole);
  const c = match.court_state;
  const s = match.stamina_state;
  const strikes = getTimeoutStrikes(c);
  const pace = getMatchPace(match.settings);

  const myYou = myRole === "host" ? c.hostYou : c.guestYou;
  const myPartner = myRole === "host" ? c.hostPartner : c.guestPartner;
  const oppYouRaw = myRole === "host" ? c.guestYou : c.hostYou;
  const oppPartnerRaw = myRole === "host" ? c.guestPartner : c.hostPartner;

  const ballIsMine = c.ballOwner === myRole;
  const ballSide: "left" | "right" = ballIsMine ? "left" : "right";
  const ballZone = ballIsMine ? c.ballZone : mirrorZone(c.ballZone);

  const last = match.last_move;
  const hasIncomingFromOpp = Boolean(last && last.actorRole === oppRole);

  const mirroredIncomingMove =
    hasIncomingFromOpp && last
      ? {
          hitterOppId: (last.hitterSlot === "you" ? "opp1" : "opp2") as "opp1" | "opp2",
          shot: last.shot,
          fromZoneRight: mirrorZone(last.fromZone),
          targetZoneLeft: mirrorZone(last.targetZone),
          opp1RunRight: mirrorZone(last.actorYouRun),
          opp2RunRight: mirrorZone(last.actorPartnerRun),
          quality: last.quality,
          isCrit: last.isCrit,
          isPor3Crit: last.isPor3Crit,
          turnResult: last.turnResult,
          outcome: last.outcome,
          timerDurationMs: last.timerDurationMs,
          flightDurationMs: last.flightDurationMs,
          interceptStartedAt: last.interceptStartedAt || null,
          title: last.title,
          message: last.message,
        }
      : null;

  return {
    myRole,
    oppRole,
    isMyTurn: match.turn_owner === myRole && match.status === "active",
    pace,
    isLive: pace === "live",
    turnLimitSec: getTurnLimitSec(match.settings),
    myTimeoutStrikes: myRole === "host" ? strikes.host : strikes.guest,
    oppTimeoutStrikes: myRole === "host" ? strikes.guest : strikes.host,
    maxTimeoutStrikes: PVP_LIVE_MAX_STRIKES,
    myScore: myRole === "host" ? match.score_host : match.score_guest,
    oppScore: myRole === "host" ? match.score_guest : match.score_host,
    myName: myRole === "host" ? match.host_name : match.guest_name || "Spieler 2",
    oppName: myRole === "host" ? match.guest_name || "Warte auf Gegner..." : match.host_name,
    myAvatar: myRole === "host" ? match.host_avatar : match.guest_avatar,
    oppAvatar: myRole === "host" ? match.guest_avatar : match.host_avatar,
    courtPositions: {
      you: myYou,
      partner: myPartner,
      opp1: mirrorZone(oppYouRaw),
      opp2: mirrorZone(oppPartnerRaw),
      ball: {
        side: ballSide,
        zone: ballZone,
        type: c.ballType || "DRIVE",
      },
    },
    stamina: {
      you: myRole === "host" ? s.hostYou : s.guestYou,
      partner: myRole === "host" ? s.hostPartner : s.guestPartner,
      opp1: myRole === "host" ? s.guestYou : s.hostYou,
      opp2: myRole === "host" ? s.guestPartner : s.hostPartner,
    },
    mirroredIncomingMove,
  };
}

// ============================================================================
// 3b. DYNAMISCHE SCHLAG-VERFÜGBARKEIT (AUSGRAUEN PHYSISCH UNMÖGLICHER SCHLÄGE)
// ============================================================================

export type PvpShotDisableReason =
  | "serve_only"
  | "not_serve"
  | "needs_glass"
  | "before_glass_only"
  | "too_close_net"
  | "too_far_back";

export interface PvpShotAvailability {
  available: boolean;
  reason?: PvpShotDisableReason;
  /** Schlag ist spielbar, aber taktisch ungünstig -> Vorlage mit erhöhter Gegner-Crit-Chance */
  isTacticalRisk?: boolean;
}

export function getPvpShotAvailability(params: {
  shot: string;
  fromZone: string;
  isServeTurn: boolean;
  ballContactType: "before_glass" | "after_glass" | null;
  incomingShot?: string | null;
}): PvpShotAvailability {
  const s = (params.shot || "").toUpperCase();
  const hRow = parseInt(params.fromZone?.[1] || "2", 10);
  const contact = params.ballContactType;

  // Aufschlag-Zug: ausschließlich AUFSCHLAG erlaubt
  if (params.isServeTurn) {
    return s === "AUFSCHLAG"
      ? { available: true }
      : { available: false, reason: "serve_only" };
  }

  // Laufender Ballwechsel: AUFSCHLAG nie erlaubt
  if (s === "AUFSCHLAG") {
    return { available: false, reason: "not_serve" };
  }

  // BAJADA: nur nach Scheibenkontakt, bis inkl. Reihe 3 (z. B. weiter Smash-Abpraller)
  if (s === "BAJADA") {
    if (contact === "before_glass") {
      return { available: false, reason: "needs_glass" };
    }
    if (hRow >= 4) {
      return { available: false, reason: "too_close_net" };
    }
    return { available: true };
  }

  // VOLLEY & BLOCK: nur vor der Scheibe und nicht ganz hinten an der Rückwand (Reihe 1)
  if (s === "VOLLEY" || s === "BLOCK") {
    if (contact === "after_glass") {
      return { available: false, reason: "before_glass_only" };
    }
    if (hRow <= 1) {
      return { available: false, reason: "too_far_back" };
    }
    return { available: true, isTacticalRisk: hRow === 2 };
  }

  // Taktisch ungünstige, aber physisch spielbare Schläge -> bleiben wählbar mit Risiko-Hinweis
  if (s === "SMASH" && hRow <= 2) {
    return { available: true, isTacticalRisk: true };
  }
  if ((s === "BANDEJA" || s === "VIBORA") && (hRow <= 1 || hRow >= 5)) {
    return { available: true, isTacticalRisk: true };
  }
  if (s === "DRIVE" && hRow >= 4) {
    return { available: true, isTacticalRisk: true };
  }

  return { available: true };
}

// ============================================================================
// 4. PVP-SCHLAGAUSWERTUNG (SOFT-PENALTY + KONTER-CRIT STATT "FALSCHE ZONE")
// ============================================================================

export interface EvaluatePvpShotInput {
  shot: string;
  fromZone: string;
  targetZone: string;
  /** Gegnerpositionen in der Perspektive des Angreifers (also bereits auf "right") */
  opp1ZoneRight: string;
  opp2ZoneRight: string;
  isServeTurn: boolean;
  isReturnTurn: boolean;
  hitterSlot: "you" | "partner";
  expectedSlot?: "you" | "partner";
  hitterStamina: number;
  defenderMinStamina: number;
  staminaEnabled: boolean;
  previousIncomingQuality?: PvpShotQuality | null;
  ballContactType?: "before_glass" | "after_glass" | null;
  previousIncomingShot?: string | null;
}

export interface EvaluatePvpShotOutput {
  quality: PvpShotQuality;
  isCrit: boolean;
  isPor3Crit: boolean;
  turnResult: TurnResult;
  outcome: MatchOutcome;
  flightDurationMs: number;
  timerDurationMs: number;
  title: string;
  message: string;
}

export function evaluatePvpShot(input: EvaluatePvpShotInput): EvaluatePvpShotOutput {
  const s = (input.shot || "DRIVE").toUpperCase();
  const hCol = (input.fromZone?.[0] || "B").toUpperCase();
  const hRow = parseInt(input.fromZone?.[1] || "2", 10);
  const tCol = (input.targetZone?.[0] || "C").toUpperCase();
  const tRow = parseInt(input.targetZone?.[1] || "3", 10);

  const o1Row = parseInt(input.opp1ZoneRight?.[1] || "2", 10);
  const o2Row = parseInt(input.opp2ZoneRight?.[1] || "2", 10);
  const oppsAtNet = o1Row >= 3 || o2Row >= 3;

  const makeError = (
    turnResult: TurnResult,
    title: string,
    message: string
  ): EvaluatePvpShotOutput => ({
    quality: "error",
    isCrit: false,
    isPor3Crit: false,
    turnResult,
    outcome: "error",
    flightDurationMs: PVP_TIMER_CONFIG.errorAnimMs,
    timerDurationMs: PVP_TIMER_CONFIG.errorAnimMs,
    title,
    message,
  });

  // 1. HARTE REGELPRÜFUNG (nur echte Padel-Regelverstöße beim Aufschlag/Return)
  if (input.isServeTurn) {
    if (input.expectedSlot && input.hitterSlot !== input.expectedSlot) {
      return makeError(
        "error_wrong_zone",
        "❌ FALSCHER AUFSCHLÄGER",
        "Der Aufschlag muss vom regulären Aufschläger ausgeführt werden."
      );
    }
    if (s !== "AUFSCHLAG") {
      return makeError(
        "error_out",
        "❌ UNGÜLTIGER AUFSCHLAG",
        "Ein Punkt muss mit einem regulären Aufschlag eröffnet werden."
      );
    }
    // Exakt synchron zur 3D-Linie: Spalte C (T-Linie) ist von links und rechts gültig!
    const isHitRight = hCol === "D" || hCol === "E";
    const isHitLeft = hCol === "A" || hCol === "B";
    const isDiagonal =
      (isHitRight && ["A", "B", "C"].includes(tCol)) ||
      (isHitLeft && ["C", "D", "E"].includes(tCol)) ||
      hCol === "C";

    if (!isDiagonal || (tRow !== 2 && tRow !== 3)) {
      return makeError(
        "error_out",
        "❌ AUFSCHLAGFEHLER",
        "Der Aufschlag muss diagonal im gegnerischen Aufschlagfeld (Reihe 2–3, inkl. T-Linie C) landen."
      );
    }
  } else if (input.isReturnTurn && input.expectedSlot && input.hitterSlot !== input.expectedSlot) {
    return makeError(
      "error_wrong_zone",
      "❌ FALSCHER RETURNER",
      "Den Aufschlag darf nur der diagonal gegenüberstehende Returner annehmen."
    );
  }

  // 2. TAKTISCHE QUALITÄT BESTIMMEN (ungünstige Position = schwache Vorlage statt künstlichem Fehler)
  let quality: PvpShotQuality = "solid";
  let isCrit = false;
  let isPor3Crit = false;
  let isAwkwardPosition = false;

  const isExhausted = input.staminaEnabled && input.hitterStamina <= 0;
  if (isExhausted && Math.random() < PVP_CRIT_CHANCES.exhaustedNetErrorChance) {
    return makeError(
      "error_net",
      "❌ ERSCHÖPFT INS NETZ",
      "Keine Ausdauer mehr – dem Schlag fehlte die Kraft über das Netz."
    );
  }

  // Bewertung je Schlagtyp
  switch (s) {
    case "AUFSCHLAG":
      quality =
        tRow === 3 && (tCol === "A" || tCol === "E" || tCol === "C") ? "strong" : "solid";
      break;
    case "LOB":
      if (tRow >= 3) {
        quality = "wobble";
        isAwkwardPosition = true;
      } else {
        quality = oppsAtNet ? "strong" : "solid";
      }
      break;
    case "CHIQUITA":
      if (tRow <= 2) {
        quality = "wobble";
        isAwkwardPosition = true;
      } else {
        quality = oppsAtNet && tRow >= 4 ? "strong" : "solid";
      }
      break;
    case "BANDEJA":
      if (hRow <= 1 || hRow >= 5) {
        quality = "wobble";
        isAwkwardPosition = true;
      } else {
        quality = tRow <= 2 ? "strong" : tRow >= 4 ? "wobble" : "solid";
      }
      break;
    case "VIBORA":
      if (hRow <= 1 || hRow >= 5) {
        quality = "wobble";
        isAwkwardPosition = true;
      } else {
        quality = tRow <= 2 && tCol !== "C" ? "strong" : tRow >= 4 ? "wobble" : "solid";
      }
      break;
    case "BAJADA": {
      // Bajada funktioniert in Reihe 1–2 und nach Scheiben-Abpraller (z. B. Smash) auch stark in Reihe 3
      const validRow3Rebound =
        hRow === 3 && input.ballContactType !== "before_glass";
      if (hRow >= 4 || input.ballContactType === "before_glass") {
        quality = "wobble";
        isAwkwardPosition = true;
      } else if (hRow <= 2 || validRow3Rebound) {
        quality = tRow <= 2 ? "strong" : "solid";
      } else {
        quality = "solid";
      }
      break;
    }
    case "VOLLEY":
      if (hRow <= 2 || input.ballContactType === "after_glass") {
        quality = "wobble";
        isAwkwardPosition = true;
      } else {
        quality = tRow <= 2 ? "strong" : tRow >= 4 && oppsAtNet ? "wobble" : "solid";
      }
      break;
    case "SMASH":
      if (hRow <= 2) {
        quality = "wobble";
        isAwkwardPosition = true;
      } else if (hRow >= 3 && tRow <= 3) {
        quality = "strong";
      } else {
        quality = "wobble";
        isAwkwardPosition = true;
      }
      break;
    case "BLOCK":
      if (hRow <= 2 || input.ballContactType === "after_glass") {
        quality = "wobble";
        isAwkwardPosition = true;
      } else {
        quality = tRow >= 2 && tRow <= 4 ? "solid" : "wobble";
      }
      break;
    default:
      // DRIVE
      if (hRow >= 4) {
        quality = "wobble";
        isAwkwardPosition = true;
      } else {
        quality = tRow >= 4 && oppsAtNet ? "wobble" : "solid";
      }
      break;
  }

  // Erschöpfung drückt starke Schläge eine Stufe runter
  if (isExhausted) {
    if (quality === "strong") quality = "solid";
    else if (quality === "solid") quality = "wobble";
  }

  // 3. RPG-CRIT-WÜRFEL (DEUTLICH ERHÖHTE KONTER-CRIT-CHANCE GEGEN SCHWACHE VORLAGE / WOBBLE)
  const vsWobble = input.previousIncomingQuality === "wobble";
  const counterCritBonus = vsWobble ? 0.25 : 0;

  if (!isExhausted && quality === "strong") {
    if (s === "SMASH" && hRow >= 3 && tRow <= 3) {
      const por3Chance =
        PVP_CRIT_CHANCES.smashPor3Base +
        (vsWobble ? PVP_CRIT_CHANCES.smashPor3VsWobbleBonus + 0.1 : 0);

      if (Math.random() < por3Chance) {
        quality = "crit";
        isCrit = true;
        isPor3Crit = true;
      } else if (vsWobble && Math.random() < 0.35) {
        quality = "crit";
        isCrit = true;
      }
    } else if (["VIBORA", "BAJADA", "VOLLEY", "BANDEJA"].includes(s)) {
      const critChance = PVP_CRIT_CHANCES.offensiveCritBase + counterCritBonus;
      if (Math.random() < critChance) {
        quality = "crit";
        isCrit = true;
      }
    } else if (vsWobble && Math.random() < 0.18) {
      quality = "crit";
      isCrit = true;
    }
  } else if (
    !isExhausted &&
    quality === "solid" &&
    vsWobble &&
    ["SMASH", "VIBORA", "BAJADA", "VOLLEY", "BANDEJA"].includes(s) &&
    Math.random() < counterCritBonus
  ) {
    quality = "crit";
    isCrit = true;
  } else if (
    !isExhausted &&
    quality === "solid" &&
    !vsWobble &&
    ["SMASH", "VIBORA"].includes(s) &&
    Math.random() < PVP_CRIT_CHANCES.pressureWobbleChance
  ) {
    quality = "wobble";
  }

  // 4. FLUGBAHN & SYMBIOSE AUS TIMER + LAUFWEG BERECHNEN
  const outcome: MatchOutcome = isPor3Crit ? "winner" : "playable";

  const physicsFlightMs = getMatchFlightDurationMs({
    startSide: "left",
    startZone: input.fromZone,
    targetZone: input.targetZone,
    shotType: s,
    outcome,
  });

  let timerDurationMs: number;
  if (isPor3Crit) {
    timerDurationMs = Math.max(
      2400,
      Math.round(physicsFlightMs * PVP_TIMER_CONFIG.por3FlightFactor) +
        PVP_TIMER_CONFIG.launchDelayMs
    );
  } else {
    const mult = PVP_TIMER_CONFIG.qualityFlightMultiplier[quality];
    let rawTimer = Math.round(physicsFlightMs * mult) + PVP_TIMER_CONFIG.launchDelayMs;

    if (isAwkwardPosition) {
      rawTimer = Math.round(rawTimer * 1.12);
    }

    if (s === "SMASH" && oppsAtNet && !isAwkwardPosition) {
      rawTimer = Math.round(rawTimer * PVP_TIMER_CONFIG.smashVsNetMultiplier);
    }

    if (input.staminaEnabled && input.defenderMinStamina <= 0) {
      rawTimer = Math.round(rawTimer * PVP_TIMER_CONFIG.exhaustedDefenderMultiplier);
    }

    timerDurationMs = Math.max(
      PVP_TIMER_CONFIG.minPlayableMs,
      Math.min(PVP_TIMER_CONFIG.maxPlayableMs, Math.max(rawTimer, physicsFlightMs + 650))
    );
  }

  // Titel & TurnResult für UI-Feedback
  let turnResult: TurnResult = "success";
  let title = `✓ ${s}`;
  let message = `${s} auf ${input.targetZone} – dein Gegner muss reagieren!`;

  if (isPor3Crit) {
    turnResult = "perfect";
    title = "💥 CRIT POR 3 SMASH!";
    message = "Perfekt getroffener Smash – der Ball fliegt hoch über die 3-Meter-Seitenwand!";
  } else if (isCrit) {
    turnResult = "success";
    title = vsWobble ? `🔥 KONTER-CRIT ${s}!` : `⚡ CRIT ${s}!`;
    message = vsWobble
      ? `Vorlage eiskalt bestraft – extrem wenig Reaktionszeit für den Gegner!`
      : `Scharfer kritischer ${s} – extrem wenig Reaktionszeit für den Gegner!`;
  } else if (quality === "strong") {
    turnResult = "success";
    title = `⭐ STARKER ${s}`;
    message = `Druckvoller ${s} auf ${input.targetZone} – der Gegner steht unter Druck.`;
  } else if (quality === "wobble") {
    turnResult = "recovery";
    title = isAwkwardPosition ? `⚠️ SCHWACHE VORLAGE (${s})` : `⚠️ WACKLER (${s})`;
    message = isAwkwardPosition
      ? `Ungünstige Position für ${s} – harmloser Ball, dein Gegner hat erhöhte Crit-Chance!`
      : `Unpräziser ${s} – dein Gegner bekommt viel Zeit und erhöhte Crit-Chance für den Konter.`;
  }

  return {
    quality,
    isCrit,
    isPor3Crit,
    turnResult,
    outcome,
    flightDurationMs: physicsFlightMs,
    timerDurationMs,
    title,
    message,
  };
}

// ============================================================================
// 5. AUSDAUER-UPDATE & ANTI-RELOAD-SCHUTZ
// ============================================================================

export function evalPvpRunTactics(shot: string, runZone: string, oppsAtNet: boolean): number {
  if (!shot || !runZone) return 0;
  const r = parseInt(runZone[1], 10);
  const s = shot.toUpperCase();
  if (["LOB", "CHIQUITA", "AUFSCHLAG", "SMASH", "VOLLEY", "BANDEJA", "VIBORA", "BLOCK"].includes(s)) {
    return r >= 3 ? PVP_STAMINA_CONFIG.tacticalRunRegen : 0;
  }
  if (s === "BAJADA") {
    return oppsAtNet ? (r <= 2 ? PVP_STAMINA_CONFIG.tacticalRunRegen : 0) : r >= 3 ? PVP_STAMINA_CONFIG.tacticalRunRegen : 0;
  }
  if (s === "DRIVE") {
    return r <= 2 ? PVP_STAMINA_CONFIG.tacticalRunRegen : 0;
  }
  return 0;
}

export function applyTeamStaminaForTurn(params: {
  currentStamina: PvpStaminaState;
  role: PvpRole;
  hitterSlot: "you" | "partner";
  shot: string;
  youFrom: string;
  youTo: string;
  partnerFrom: string;
  partnerTo: string;
  oppsAtNet: boolean;
  receivedCrit: boolean;
}): PvpStaminaState {
  const next = { ...params.currentStamina };
  const youKey = params.role === "host" ? "hostYou" : "guestYou";
  const partnerKey = params.role === "host" ? "hostPartner" : "guestPartner";

  const youDist = getZoneDist(params.youFrom, params.youTo);
  const partnerDist = getZoneDist(params.partnerFrom, params.partnerTo);

  const youRegen = evalPvpRunTactics(params.shot, params.youTo, params.oppsAtNet);
  const partnerRegen = evalPvpRunTactics(params.shot, params.partnerTo, params.oppsAtNet);

  const shotCost =
    PVP_STAMINA_CONFIG.shotBaseCost +
    (params.receivedCrit ? PVP_STAMINA_CONFIG.receiveCritExtraCost : 0);

  next[youKey] = Math.max(
    0,
    Math.min(
      PVP_MAX_STAMINA,
      Number(
        (next[youKey] - youDist + youRegen - (params.hitterSlot === "you" ? shotCost : 0)).toFixed(1)
      )
    )
  );

  next[partnerKey] = Math.max(
    0,
    Math.min(
      PVP_MAX_STAMINA,
      Number(
        (
          next[partnerKey] -
          partnerDist +
          partnerRegen -
          (params.hitterSlot === "partner" ? shotCost : 0)
        ).toFixed(1)
      )
    )
  );

  return next;
}

export function applyPointEndStaminaRegen(stamina: PvpStaminaState): PvpStaminaState {
  const regen = PVP_STAMINA_CONFIG.pointRegen;
  const clamp = (v: number) => Math.min(PVP_MAX_STAMINA, Number((v + regen).toFixed(1)));
  return {
    hostYou: clamp(stamina.hostYou),
    hostPartner: clamp(stamina.hostPartner),
    guestYou: clamp(stamina.guestYou),
    guestPartner: clamp(stamina.guestPartner),
  };
}

/** Anti-Reload-Check: true, wenn der Verteidiger die App mitten im Ballflug zugemacht hat */
export function isInterceptExpired(
  interceptStartedAt?: string | null,
  timerDurationMs: number = 5000
): boolean {
  if (!interceptStartedAt) return false;
  const started = new Date(interceptStartedAt).getTime();
  if (isNaN(started)) return false;
  return Date.now() - started > timerDurationMs + PVP_INTERCEPT_RELOAD_GRACE_MS;
}

export function isMatchWon(scoreA: number, scoreB: number, targetScore: number): boolean {
  return scoreA >= targetScore && scoreA - scoreB >= 2;
}
