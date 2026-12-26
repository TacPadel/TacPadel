import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Capacitor } from "@capacitor/core";
import { Haptics } from "@capacitor/haptics";

import ScenarioCourt3D from "./ScenarioCourt3D/ScenarioCourt3D";
import { SHOT_TYPES, type Command, type TurnResult } from "../engine/GameLogic";
import { AI_PROFILES, type AiProfile } from "../engine/AiProfiles";
import {
  calculateMatchTrajectory,
  resolveMatchIntercept,
} from "../lib/glassPhysics";
import { soundManager } from "../lib/SoundManager";
import { calculateLoadoutStats, SHOP_PARTNERS } from "../lib/loadout";
import { useTranslation, formatShotName } from "../lib/i18n";
import { useEntitlements } from "../lib/entitlements";
import {
  BOARD_V_WIDTH,
  type PlaybookDraggableItem,
  type PlaybookKeyframe,
  type PlaybookStudioDrawing,
  type ReplayStep,
  type SavedPlay,
  upsertPlaybookEntry,
  zoneToBoardCoords,
} from "../lib/playbook";
import {
  PVP_EMOTES,
  PVP_LIVE_MAX_STRIKES,
  PVP_MAX_STAMINA,
  type PvpEmoteDef,
} from "../lib/pvpBalance";
import {
  type PvpMatchRecord,
  type PvpMovePayload,
  type PvpShotDisableReason,
  applyTeamStaminaForTurn,
  evaluatePvpShot,
  getPvpServerInfo,
  getPvpShotAvailability,
  getViewerRole,
  getZoneDist,
  isInterceptExpired,
  projectMatchForViewer,
} from "../lib/pvpEngine";
import {
  type OnlinePlayerPresence,
  applyLiveTimeoutStrike,
  claimPvpTimeout,
  confirmPvpInterceptSuccess,
  forfeitPvpMatch,
  formatRemainingDeadline,
  isLiveClaimBufferPassed,
  markPvpInterceptStarted,
  resolvePvpPointAfterFailedDefense,
  sendPvpEmote,
  submitPvpAttackMove,
  subscribeToPvpMatch,
  subscribeToPvpPresence,
} from "../lib/pvpService";

interface PvpGameScreenProps {
  initialMatch: PvpMatchRecord;
  userId: string;
  userName: string;
  onExitToLobby: () => void;
}

type LocalPvpPhase =
  | "waiting_guest"
  | "waiting_opponent"
  | "ready_to_accept"
  | "live_countdown"
  | "timer_running"
  | "planning"
  | "animating_attack"
  | "point_overlay"
  | "match_over";

type BallInterceptPayload = {
  segmentKind: "approach" | "to_glass" | "after_glass" | "por_exit";
  hitHeight: number;
  isBajadaWindow: boolean;
  isAfterGlass: boolean;
  isVolley: boolean;
  hasGlassLock: boolean;
  catcherId: "you" | "partner";
  interceptZone: string;
};

type PointOverlayState = {
  title: string;
  message: string;
  isSecondServe: boolean;
  didIWinPoint: boolean;
  nextMatch: PvpMatchRecord;
};

type OnlinePresenceMap = Map<string, OnlinePlayerPresence>;
type TimeoutHandle = ReturnType<typeof setTimeout>;
type TimeoutSet = Set<TimeoutHandle>;
type OppZonePair = { opp1: string; opp2: string };

const LETTERS = ["A", "B", "C", "D", "E"];

function zoneToCourtXZ(side: "left" | "right", zoneId: string): { x: number; z: number } {
  const colIdx = Math.max(0, LETTERS.indexOf((zoneId?.[0] || "C").toUpperCase()));
  const row = parseInt(zoneId?.[1] || "2", 10) || 2;
  const x = -5 + colIdx * 2 + 1;
  const z = side === "left" ? 10 - row * 2 + 1 : -10 + row * 2 - 1;
  return { x, z };
}

function getFrontXZ(side: "left" | "right", zoneId: string): { x: number; z: number } {
  const p = zoneToCourtXZ(side, zoneId);
  return { x: p.x, z: side === "left" ? p.z - 0.7 : p.z + 0.7 };
}

function resolvePartnerDisplayName(): string {
  const id = localStorage.getItem("tacpadel_partner_id") || "partner_rookie";
  const shopPartner = SHOP_PARTNERS.find((p) => p.id === id);
  return shopPartner ? shopPartner.name.split(" (")[0] : SHOP_PARTNERS[0].name.split(" (")[0];
}

function formatDisableReason(reason: PvpShotDisableReason | undefined, lang: string): string {
  if (!reason) return "";
  if (lang === "en") {
    switch (reason) {
      case "serve_only":
        return "SERVE ONLY";
      case "not_serve":
        return "IN RALLY";
      case "needs_glass":
        return "AFTER GLASS";
      case "before_glass_only":
        return "BEFORE GLASS";
      case "too_close_net":
        return "TOO CLOSE";
      case "too_far_back":
        return "TOO FAR BACK";
    }
  }
  if (lang === "es") {
    switch (reason) {
      case "serve_only":
        return "SOLO SAQUE";
      case "not_serve":
        return "EN JUEGO";
      case "needs_glass":
        return "TRAS CRISTAL";
      case "before_glass_only":
        return "ANTES CRISTAL";
      case "too_close_net":
        return "MUY CERCA";
      case "too_far_back":
        return "MUY ATRÁS";
    }
  }
  switch (reason) {
    case "serve_only":
      return "NUR AUFSCHLAG";
    case "not_serve":
      return "IM BALLWECHSEL";
    case "needs_glass":
      return "NACH SCHEIBE";
    case "before_glass_only":
      return "VOR SCHEIBE";
    case "too_close_net":
      return "ZU NAH AM NETZ";
    case "too_far_back":
      return "ZU WEIT HINTEN";
  }
}

function buildBoardItems(
  youZone: string,
  partnerZone: string,
  opp1Zone: string,
  opp2Zone: string,
  ballZone: string,
  ballSide: "left" | "right"
): PlaybookDraggableItem[] {
  const a1 = zoneToBoardCoords(youZone, "left");
  const a2 = zoneToBoardCoords(partnerZone, "left");
  const b1 = zoneToBoardCoords(opp1Zone, "right");
  const b2 = zoneToBoardCoords(opp2Zone, "right");
  const ball = zoneToBoardCoords(ballZone, ballSide);

  return [
    { id: "a1", x: a1.x, y: a1.y, color: "#e74c3c", label: "A1", isPlayer: true },
    { id: "a2", x: a2.x, y: a2.y, color: "#e74c3c", label: "A2", isPlayer: true },
    { id: "b1", x: b1.x, y: b1.y, color: "#f1c40f", label: "B1", isPlayer: true },
    { id: "b2", x: b2.x, y: b2.y, color: "#f1c40f", label: "B2", isPlayer: true },
    { id: "ball", x: ball.x, y: ball.y, color: "#2ecc71", label: "●", isPlayer: false },
  ];
}

function triggerWinHaptic() {
  if (localStorage.getItem("tacpadel_haptics") === "false") return;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate([100, 40, 160]);
    }
    if (Capacitor.isNativePlatform()) {
      Haptics.vibrate({ duration: 150 }).catch(() => {});
    }
  } catch {}
}

function playSfx(soundId: string) {
  if (localStorage.getItem("tacpadel_sound") !== "false") {
    soundManager.play(soundId);
  }
}

export default function PvpGameScreen({
  initialMatch,
  userId,
  userName,
  onExitToLobby,
}: PvpGameScreenProps) {
  const { lang, t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;

  const { entitlements } = useEntitlements();

  const [match, setMatch] = useState<PvpMatchRecord>(initialMatch);
  const matchRef = useRef<PvpMatchRecord>(initialMatch);
  matchRef.current = match;

  const myRole = getViewerRole(match, userId) || "host";
  const projection = useMemo(() => projectMatchForViewer(match, myRole), [match, myRole]);
  const projectionRef = useRef(projection);
  projectionRef.current = projection;
  const isLiveMatch = projection.isLive;

  // Merkt sich die letzten echten Gegner-Positionen vor dem Gegner-Abschlag,
  // damit der Gegner nicht schon während live_countdown / ready_to_accept ans Netz vorläuft
  const preIncomingOppPosRef = useRef<OppZonePair | null>(
    initialMatch.turn_owner !== myRole
      ? {
          opp1: projection.courtPositions.opp1,
          opp2: projection.courtPositions.opp2,
        }
      : null
  );

  useEffect(() => {
    if (match.turn_owner !== myRole) {
      preIncomingOppPosRef.current = {
        opp1: projection.courtPositions.opp1,
        opp2: projection.courtPositions.opp2,
      };
    }
  }, [
    match.turn_owner,
    myRole,
    projection.courtPositions.opp1,
    projection.courtPositions.opp2,
  ]);

  const partnerName = useMemo(() => resolvePartnerDisplayName(), []);
  const activeLoadout = useMemo(() => calculateLoadoutStats(), []);
  const showNameTags = useMemo(() => localStorage.getItem("tacpadel_show_nametags") !== "false", []);

  const [onlineMap, setOnlineMap] = useState<OnlinePresenceMap>(() => new Map());
  const [localPhase, setLocalPhase] = useState<LocalPvpPhase>(() => {
    if (initialMatch.status === "waiting") return "waiting_guest";
    if (initialMatch.status === "finished" || initialMatch.status === "abandoned") return "match_over";
    const role = getViewerRole(initialMatch, userId) || "host";
    if (initialMatch.turn_owner !== role) return "waiting_opponent";
    return initialMatch.turn_phase === "awaiting_intercept" ? "ready_to_accept" : "planning";
  });
  const localPhaseRef = useRef<LocalPvpPhase>(localPhase);
  localPhaseRef.current = localPhase;

  const [activeChar, setActiveChar] = useState<"you" | "partner">("you");
  const [hitterId, setHitterId] = useState<"you" | "partner">("you");
  const [commands, setCommands] = useState<{ you: Command; partner: Command }>({
    you: { run: null, shot: null, target: null },
    partner: { run: null, shot: null, target: null },
  });
  const commandsRef = useRef(commands);
  commandsRef.current = commands;

  const [isShotModalOpen, setIsShotModalOpen] = useState(false);
  const [showForfeitConfirm, setShowForfeitConfirm] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [sentEmoteId, setSentEmoteId] = useState<PvpEmoteDef["id"] | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  // Scheiben-Sperre & Kontakt-Info
  const [hasGlassLock, setHasGlassLock] = useState(false);
  const hasGlassLockRef = useRef(false);
  const [postGlassZones, setPostGlassZones] = useState<string[]>([]);
  const postGlassZonesRef = useRef<string[]>([]);
  const [lastBallContactType, setLastBallContactType] = useState<
    "before_glass" | "after_glass" | null
  >(null);

  // Eigener laufender Angriff (für sofortige 3D-Ballflug-Animation)
  const [attackAnim, setAttackAnim] = useState<{
    hitterSlot: "you" | "partner";
    shot: string;
    fromZone: string;
    targetZone: string;
    youRun: string;
    partnerRun: string;
    turnResult: TurnResult;
    flightMs: number;
  } | null>(null);

  // Punkt-/Ergebnis-Overlay (Gewinn, Fehler, verpasster Ball, Strike oder Por-3-Crit)
  const [pointOverlay, setPointOverlay] = useState<PointOverlayState | null>(null);
  const pendingWinOverlayRef = useRef<PointOverlayState | null>(null);

  // Flash-Banner
  const [flashMsg, setFlashMsg] = useState<{ text: string; color: string } | null>(null);
  const flashTimerRef = useRef<TimeoutHandle | null>(null);
  const pendingTimersRef = useRef<TimeoutSet>(new Set());

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      pendingTimersRef.current.delete(id);
      fn();
    }, ms);
    pendingTimersRef.current.add(id);
    return id;
  }, []);

  const clearPendingTimers = useCallback(() => {
    pendingTimersRef.current.forEach((id) => clearTimeout(id));
    pendingTimersRef.current.clear();
    if (flashTimerRef.current) {
      clearTimeout(flashTimerRef.current);
      flashTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearPendingTimers(), [clearPendingTimers]);

  const showFlash = useCallback((text: string, color: string = "text-cyan-300", ms = 2400) => {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    setFlashMsg({ text, color });
    flashTimerRef.current = setTimeout(() => {
      setFlashMsg(null);
      flashTimerRef.current = null;
    }, ms);
  }, []);

  // Timer-Progressbar Ref & Abfang-Sperre
  const progressBarRef = useRef<HTMLDivElement>(null);
  const interceptResolvedRef = useRef<boolean>(false);

  // Playbook Rally-Rekorder für PvP-Ballwechsel
  const rallyKeyframesRef = useRef<PlaybookKeyframe[]>([]);
  const rallyStepsRef = useRef<ReplayStep[]>([]);
  const [rallySaved, setRallySaved] = useState(false);

  // Synthetisches Gegner-Profil für 3D-Scoreboard & Namensschilder
  const syntheticOppProfile: AiProfile = useMemo(
    () => ({
      ...AI_PROFILES[0],
      id: `pvp-${match.id}`,
      teamName: projection.oppName,
      p1: projection.oppName,
      p2: "Partner",
    }),
    [match.id, projection.oppName]
  );

  // Im Live-Modus sekundengenauer Takt für 45s-Shot-Clock, im 24h-Modus 1× pro Minute
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const intervalMs = isLiveMatch && match.status === "active" ? 1000 : 60000;
    const iv = setInterval(() => setClockTick((n) => n + 1), intervalMs);
    return () => clearInterval(iv);
  }, [isLiveMatch, match.status]);

  // =========================================================================
  // 1. REALTIME-SYNC & LIVE ONLINE-STATUS (SUPABASE PRESENCE)
  // =========================================================================

  const lastTurnNumberRef = useRef<number>(initialMatch.turn_number);
  const lastKnownScoreRef = useRef<{ host: number; guest: number }>({
    host: initialMatch.score_host,
    guest: initialMatch.score_guest,
  });

  const initPlanningStateForMatch = useCallback(
    (m: PvpMatchRecord) => {
      const role = getViewerRole(m, userId) || "host";
      const totalPts = m.score_host + m.score_guest;
      const srv = getPvpServerInfo(totalPts);
      const isMyServe = m.court_state.ballType === "PREPARE_SERVE" && srv.serverRole === role;

      let nextHitter: "you" | "partner" = "you";
      if (isMyServe) {
        nextHitter = srv.serverSlot;
        setLastBallContactType(null);
      } else {
        const myYou = role === "host" ? m.court_state.hostYou : m.court_state.guestYou;
        const myPartner = role === "host" ? m.court_state.hostPartner : m.court_state.guestPartner;
        const ballZ = m.court_state.ballZone;
        if (ballZ === myPartner && ballZ !== myYou) nextHitter = "partner";
        else nextHitter = "you";
      }

      setHitterId(nextHitter);
      setActiveChar(nextHitter);
      setCommands({
        you: { run: null, shot: isMyServe && nextHitter === "you" ? "AUFSCHLAG" : null, target: null },
        partner: {
          run: null,
          shot: isMyServe && nextHitter === "partner" ? "AUFSCHLAG" : null,
          target: null,
        },
      });
    },
    [userId]
  );

  // Initiales Planning-Setup falls wir direkt in der Planungsphase starten
  useEffect(() => {
    if (localPhase === "planning") {
      initPlanningStateForMatch(initialMatch);
    }
  }, []);

  // Presence: meldet live, dass wir genau in diesem Match sind
  useEffect(() => {
    const presence = subscribeToPvpPresence({
      userId,
      userName,
      activeMatchId: match.id,
      onSync: (map) => setOnlineMap(new Map(map)),
    });
    return () => presence.unsubscribe();
  }, [userId, userName, match.id]);

  // Startet den Live-Ballflug + Anti-Reload-Lock in Supabase
  const launchInterceptSequence = useCallback(
    async (currentMatch: PvpMatchRecord) => {
      const tr = tRef.current;
      const role = getViewerRole(currentMatch, userId) || "host";
      const proj = projectMatchForViewer(currentMatch, role);
      const incoming = proj.mirroredIncomingMove;
      if (!incoming) return;

      // Anti-Reload-Check vor dem Start
      if (isInterceptExpired(incoming.interceptStartedAt, incoming.timerDurationMs)) {
        setIsSyncing(true);
        try {
          const updated = await resolvePvpPointAfterFailedDefense({
            match: currentMatch,
            defenderRole: role,
            reason: "reload_expired",
          });
          lastKnownScoreRef.current = { host: updated.score_host, guest: updated.score_guest };
          lastTurnNumberRef.current = updated.turn_number;
          setMatch(updated);
          setPointOverlay({
            title: tr("pvp_game_reload_expired_title"),
            message: tr("pvp_game_reload_expired_desc").replace("{name}", proj.oppName),
            isSecondServe: false,
            didIWinPoint: false,
            nextMatch: updated,
          });
          setLocalPhase("point_overlay");
        } catch {
          setSyncError(tr("pvp_game_sync_error"));
        } finally {
          setIsSyncing(false);
        }
        return;
      }

      setSyncError(null);
      setIsSyncing(true);
      try {
        const lockedMatch = await markPvpInterceptStarted(currentMatch);
        setMatch(lockedMatch);
      } catch {
        setSyncError(tr("pvp_game_sync_error"));
        setIsSyncing(false);
        return;
      }
      setIsSyncing(false);

      // Playbook-Rekorder: Gegnerzug mitschneiden
      const startItems = buildBoardItems(
        proj.courtPositions.you,
        proj.courtPositions.partner,
        proj.courtPositions.opp1,
        proj.courtPositions.opp2,
        incoming.fromZoneRight,
        "right"
      );
      const pBallStart = zoneToBoardCoords(incoming.fromZoneRight, "right");
      const pBallEnd = zoneToBoardCoords(incoming.targetZoneLeft, "left");
      const oppDrawings: PlaybookStudioDrawing[] = [
        {
          id: `pvp-opp-ball-${Date.now()}`,
          type: incoming.shot.includes("LOB") ? "arrow_lob" : "arrow_ball",
          x1: pBallStart.x,
          y1: pBallStart.y,
          x2: pBallEnd.x,
          y2: pBallEnd.y,
          linkedItemId: "ball",
        },
      ];
      rallyKeyframesRef.current.push({
        id: `pvp-kf-opp-${Date.now()}`,
        items: startItems,
        drawings: oppDrawings,
      });
      rallyStepsRef.current.push({
        actor: incoming.hitterOppId,
        shot: incoming.shot,
        fromZone: incoming.fromZoneRight,
        toZone: incoming.targetZoneLeft,
        ballSideBefore: "right",
        ballSideAfter: "left",
        youBefore: proj.courtPositions.you,
        partnerBefore: proj.courtPositions.partner,
        opp1Before: proj.courtPositions.opp1,
        opp2Before: proj.courtPositions.opp2,
        youAfter: proj.courtPositions.you,
        partnerAfter: proj.courtPositions.partner,
        opp1After: incoming.opp1RunRight,
        opp2After: incoming.opp2RunRight,
      });

      // Reset für den laufenden Abfang-Timer
      interceptResolvedRef.current = false;
      hasGlassLockRef.current = false;
      setHasGlassLock(false);
      postGlassZonesRef.current = [];
      setPostGlassZones([]);
      setCommands({
        you: { run: null, shot: null, target: null },
        partner: { run: null, shot: null, target: null },
      });

      // Sinnvolle Vorauswahl des näheren Spielers (jederzeit per Karte wechselbar)
      const dYou = getZoneDist(proj.courtPositions.you, incoming.targetZoneLeft);
      const dPartner = getZoneDist(proj.courtPositions.partner, incoming.targetZoneLeft);
      setActiveChar(dPartner < dYou ? "partner" : "you");

      const shotUpper = incoming.shot.toUpperCase();
      if (["SMASH", "VIBORA", "BAJADA", "VOLLEY"].includes(shotUpper) || incoming.isCrit) {
        playSfx("hit_smash");
      } else if (["LOB", "BLOCK", "CHIQUITA"].includes(shotUpper)) {
        playSfx("hit_soft");
      } else {
        playSfx("hit_hard");
      }

      if (incoming.title) {
        showFlash(
          incoming.title,
          incoming.isPor3Crit
            ? "text-red-500"
            : incoming.isCrit
            ? "text-orange-400"
            : "text-cyan-300",
          Math.min(incoming.timerDurationMs, 3200)
        );
      }

      if (progressBarRef.current) {
        progressBarRef.current.style.width = "100%";
        progressBarRef.current.className = "h-full bg-emerald-500";
      }

      setLocalPhase("timer_running");
    },
    [userId, showFlash]
  );

  // Anti-Reload-Sofortprüfung beim Öffnen eines Matches in `ready_to_accept`
  useEffect(() => {
    if (localPhase !== "ready_to_accept") return;
    const incoming = projection.mirroredIncomingMove;
    if (incoming && isInterceptExpired(incoming.interceptStartedAt, incoming.timerDurationMs)) {
      launchInterceptSequence(match);
    }
  }, [localPhase, projection.mirroredIncomingMove, match, launchInterceptSequence]);

  // Realtime-Abo für Live-Übergänge, Live-Strikes + zuverlässige Punktgewinn-Banner & Overlays
  useEffect(() => {
    const unsub = subscribeToPvpMatch(match.id, (updated) => {
      const role = getViewerRole(updated, userId) || "host";
      const oppRole = role === "host" ? "guest" : "host";
      const prevTurn = lastTurnNumberRef.current;
      const prevScores = lastKnownScoreRef.current;

      const myPrev = role === "host" ? prevScores.host : prevScores.guest;
      const myNow = role === "host" ? updated.score_host : updated.score_guest;
      const oppPrev = role === "host" ? prevScores.guest : prevScores.host;
      const oppNow = role === "host" ? updated.score_guest : updated.score_host;

      const didIJustScore = myNow > myPrev;
      const didOppJustScore = oppNow > oppPrev;
      const scoreChanged = didIJustScore || didOppJustScore;

      lastKnownScoreRef.current = { host: updated.score_host, guest: updated.score_guest };

      const oppDisplayName =
        role === "host" ? updated.guest_name || "Gegner" : updated.host_name || "Gegner";

      // Emote vom Gegner anzeigen, falls neu gesetzt
      if (
        updated.last_move?.emoteId &&
        updated.last_move.emoteId !== matchRef.current.last_move?.emoteId &&
        updated.last_move.actorRole !== role
      ) {
        const em = PVP_EMOTES.find((e) => e.id === updated.last_move?.emoteId);
        if (em) {
          const txt = lang === "en" ? em.en : lang === "es" ? em.es : em.de;
          showFlash(`${em.icon} ${txt}`, "text-amber-300", 2800);
        }
      }

      setMatch(updated);

      // Match beendet
      if (updated.status === "finished" || updated.status === "abandoned") {
        if (didIJustScore || updated.winner_role === role) {
          triggerWinHaptic();
          playSfx("crowd_cheer");
        }
        if (localPhaseRef.current !== "point_overlay") {
          setLocalPhase("match_over");
        }
        lastTurnNumberRef.current = updated.turn_number;
        return;
      }

      // Gegner hat unsere abgelaufene Live-Shot-Clock eingefordert (z. B. nach kurzem Netz-Hänger)
      if (didOppJustScore && updated.last_move?.timeoutStrikeByRole === role) {
        lastTurnNumberRef.current = updated.turn_number;
        playSfx("error_net");
        playSfx("crowd_gasp");
        const strikeCount = updated.last_move.timeoutStrikeCount || 1;
        const title =
          lang === "en"
            ? `⏱️ SHOT CLOCK EXPIRED (${strikeCount}/${PVP_LIVE_MAX_STRIKES})`
            : lang === "es"
            ? `⏱️ TIEMPO AGOTADO (${strikeCount}/${PVP_LIVE_MAX_STRIKES})`
            : `⏱️ ZEIT ABGELAUFEN (${strikeCount}/${PVP_LIVE_MAX_STRIKES})`;
        const message =
          lang === "en"
            ? `45s shot clock expired – point to ${oppDisplayName}. Warning ${strikeCount}/${PVP_LIVE_MAX_STRIKES}.`
            : lang === "es"
            ? `Reloj de 45s agotado – punto para ${oppDisplayName}. Aviso ${strikeCount}/${PVP_LIVE_MAX_STRIKES}.`
            : `45s Shot-Clock abgelaufen – 1 Punkt für ${oppDisplayName}. Verwarnung ${strikeCount}/${PVP_LIVE_MAX_STRIKES}.`;
        showFlash(title, "text-red-400", 3200);
        setPointOverlay({
          title,
          message,
          isSecondServe: false,
          didIWinPoint: false,
          nextMatch: updated,
        });
        setLocalPhase("point_overlay");
        return;
      }

      // Punkt gewonnen (egal ob wir oder Gegner danach Aufschlag haben!)
      if (didIJustScore) {
        lastTurnNumberRef.current = updated.turn_number;
        triggerWinHaptic();
        playSfx("crowd_cheer");

        const isOppTimeoutStrike = updated.last_move?.timeoutStrikeByRole === oppRole;
        const strikeCount = updated.last_move?.timeoutStrikeCount || 1;
        const isMyPor3 = Boolean(
          updated.last_move?.isPor3Crit && updated.last_move.actorRole === role
        );
        const isOppUnforcedError = Boolean(
          updated.last_move?.actorRole !== role &&
            updated.last_move?.turnResult?.startsWith("error")
        );

        const winTitle = isOppTimeoutStrike
          ? lang === "en"
            ? `⏱️ TIME PENALTY (${strikeCount}/${PVP_LIVE_MAX_STRIKES}) • ${myNow}:${oppNow}`
            : lang === "es"
            ? `⏱️ PENALIZACIÓN (${strikeCount}/${PVP_LIVE_MAX_STRIKES}) • ${myNow}:${oppNow}`
            : `⏱️ ZEITSTRAFE GEGNER (${strikeCount}/${PVP_LIVE_MAX_STRIKES}) • ${myNow}:${oppNow}`
          : isMyPor3
          ? lang === "en"
            ? `💥 POR-3 WINNER! (${myNow}:${oppNow})`
            : lang === "es"
            ? `💥 ¡GANADOR POR 3! (${myNow}:${oppNow})`
            : `💥 POR-3 WINNER! (${myNow}:${oppNow})`
          : lang === "en"
          ? `🏆 POINT WON! (${myNow}:${oppNow})`
          : lang === "es"
          ? `🏆 ¡PUNTO GANADO! (${myNow}:${oppNow})`
          : `🏆 PUNKT GEWONNEN! (${myNow}:${oppNow})`;

        const winMessage = isOppTimeoutStrike
          ? lang === "en"
            ? `${oppDisplayName} exceeded the 45s shot clock – point awarded to you!`
            : lang === "es"
            ? `${oppDisplayName} superó el reloj de 45s – ¡punto para ti!`
            : `${oppDisplayName} hat die 45s Shot-Clock überschritten – Punkt für dich!`
          : isMyPor3
          ? lang === "en"
            ? `Unstoppable Por-3 Smash against ${oppDisplayName}!`
            : lang === "es"
            ? `¡Remate Por 3 imparable contra ${oppDisplayName}!`
            : `Unaufhaltbarer Por-3 Smash gegen ${oppDisplayName}!`
          : isOppUnforcedError
          ? lang === "en"
            ? `${oppDisplayName} made an unforced error (${updated.last_move?.title || "Error"}).`
            : lang === "es"
            ? `${oppDisplayName} cometió un error no forzado (${updated.last_move?.title || "Error"}).`
            : `${oppDisplayName} macht einen Fehler (${updated.last_move?.title || "Fehler"}).`
          : lang === "en"
          ? `${oppDisplayName} couldn't reach your shot!`
          : lang === "es"
          ? `¡${oppDisplayName} no pudo alcanzar tu golpe!`
          : `${oppDisplayName} konnte deinen Ball nicht mehr erreichen!`;

        showFlash(winTitle, "text-emerald-400", 3400);

        const winOverlay: PointOverlayState = {
          title: winTitle,
          message: winMessage,
          isSecondServe: false,
          didIWinPoint: true,
          nextMatch: updated,
        };

        if (localPhaseRef.current === "animating_attack") {
          pendingWinOverlayRef.current = winOverlay;
        } else {
          setRallySaved(false);
          setSentEmoteId(null);
          setPointOverlay(winOverlay);
          setLocalPhase("point_overlay");
        }
        return;
      }

      if (scoreChanged) {
        rallyKeyframesRef.current = [];
        rallyStepsRef.current = [];
        setRallySaved(false);
      }

      if (updated.turn_number === prevTurn) {
        // Gleicher Zug (z. B. Gast ist gerade beigetreten -> waiting -> active)
        if (updated.status === "active" && localPhaseRef.current === "waiting_guest") {
          if (updated.turn_owner === role) {
            initPlanningStateForMatch(updated);
            setLocalPhase("planning");
          } else {
            setLocalPhase("waiting_opponent");
          }
        }
        return;
      }

      lastTurnNumberRef.current = updated.turn_number;

      // Neuer Zug kam rein: Live-Start NUR, wenn der Spieler das Fenster wirklich im Fokus hat (Variante A)
      if (updated.turn_owner === role) {
        if (updated.turn_phase === "awaiting_intercept") {
          const isActivelyViewing =
            typeof document !== "undefined" && !document.hidden && document.hasFocus();

          if (localPhaseRef.current === "waiting_opponent" && isActivelyViewing) {
            setLocalPhase("live_countdown");
            scheduleTimeout(() => {
              const stillViewing =
                typeof document !== "undefined" && !document.hidden && document.hasFocus();
              if (stillViewing) {
                launchInterceptSequence(updated);
              } else {
                setLocalPhase("ready_to_accept");
              }
            }, 1300);
          } else if (localPhaseRef.current !== "timer_running") {
            setLocalPhase("ready_to_accept");
          }
        } else {
          if (localPhaseRef.current !== "point_overlay" && localPhaseRef.current !== "animating_attack") {
            initPlanningStateForMatch(updated);
            setLocalPhase("planning");
          }
        }
      } else {
        if (localPhaseRef.current !== "animating_attack" && localPhaseRef.current !== "point_overlay") {
          setLocalPhase("waiting_opponent");
        }
      }
    });

    return () => unsub();
  }, [match.id, userId, lang, showFlash, scheduleTimeout, launchInterceptSequence, initPlanningStateForMatch]);

  // =========================================================================
  // 2. ABFANG-PHASE (LIVE-TIMER + GLAS-PHYSIK + POR-3-CRIT DURCHLAUF)
  // =========================================================================

  const finishDefenseRef = useRef<(override?: BallInterceptPayload) => void>(() => {});

  const finishDefense = async (interceptOverride?: BallInterceptPayload) => {
    if (interceptResolvedRef.current) return;
    interceptResolvedRef.current = true;

    const currentMatch = matchRef.current;
    const proj = projectionRef.current;
    const incoming = proj.mirroredIncomingMove;
    if (!incoming) return;

    // Por-3 Crit: Ball ist real über die 3-Meter-Wand geflogen -> sauberer Punkt für Angreifer
    if (incoming.isPor3Crit) {
      playSfx("crowd_gasp");
      setIsSyncing(true);
      try {
        const updated = await resolvePvpPointAfterFailedDefense({
          match: currentMatch,
          defenderRole: myRole,
          reason: "por3_crit",
        });
        lastKnownScoreRef.current = { host: updated.score_host, guest: updated.score_guest };
        lastTurnNumberRef.current = updated.turn_number;
        setMatch(updated);
        setPointOverlay({
          title: t("pvp_game_por3_title"),
          message: t("pvp_game_por3_desc").replace("{name}", proj.oppName),
          isSecondServe: false,
          didIWinPoint: false,
          nextMatch: updated,
        });
        setLocalPhase("point_overlay");
      } catch {
        setSyncError(t("pvp_game_sync_error"));
      } finally {
        setIsSyncing(false);
      }
      return;
    }

    const youFrom = proj.courtPositions.you;
    const partnerFrom = proj.courtPositions.partner;
    const youRun = commandsRef.current.you.run || youFrom;
    const partnerRun = commandsRef.current.partner.run || partnerFrom;

    // Prüfen, ob Ball abgefangen wurde (direkt über 3D-Event oder stehend/Zielzone bei Ablauf)
    let caught = false;
    let catcherId: "you" | "partner" = "you";
    let caughtAfterGlass = hasGlassLockRef.current;

    if (interceptOverride) {
      caught = true;
      catcherId = interceptOverride.catcherId;
      caughtAfterGlass = interceptOverride.isAfterGlass;
    } else {
      const sim = calculateMatchTrajectory({
        startPos: getFrontXZ("right", incoming.fromZoneRight),
        bouncePos: zoneToCourtXZ("left", incoming.targetZoneLeft),
        shotType: incoming.shot,
        outcome: "playable",
      });

      const tryCatch = (slot: "you" | "partner", startZone: string, endZone: string) => {
        const info = resolveMatchIntercept({
          sim,
          playerStartPos: zoneToCourtXZ("left", startZone),
          targetZonePos: zoneToCourtXZ("left", endZone),
          targetZoneId: endZone,
          side: "left",
          currentBallTime: 0,
          hasHitGlass: hasGlassLockRef.current,
          preferAfterGlass: hasGlassLockRef.current,
        });
        return { slot, info };
      };

      const yRes = tryCatch("you", youFrom, youRun);
      const pRes = tryCatch("partner", partnerFrom, partnerRun);

      // Aufschlag-Regel: Nur der diagonale Returner darf annehmen
      const totalPts = currentMatch.score_host + currentMatch.score_guest;
      const { isRightCourt } = getPvpServerInfo(totalPts);
      const isServeBall = incoming.shot.toUpperCase() === "AUFSCHLAG";
      const expectedReturner: "you" | "partner" = isRightCourt ? "partner" : "you";

      const yAllowed = !isServeBall || expectedReturner === "you";
      const pAllowed = !isServeBall || expectedReturner === "partner";

      if (yAllowed && yRes.info.canIntercept && (!pAllowed || !pRes.info.canIntercept)) {
        caught = true;
        catcherId = "you";
        caughtAfterGlass = yRes.info.isAfterGlass;
      } else if (pAllowed && pRes.info.canIntercept && (!yAllowed || !yRes.info.canIntercept)) {
        caught = true;
        catcherId = "partner";
        caughtAfterGlass = pRes.info.isAfterGlass;
      } else if (yAllowed && pAllowed && yRes.info.canIntercept && pRes.info.canIntercept) {
        caught = true;
        catcherId = yRes.info.interceptTime <= pRes.info.interceptTime ? "you" : "partner";
        caughtAfterGlass =
          catcherId === "you" ? yRes.info.isAfterGlass : pRes.info.isAfterGlass;
      }
    }

    // Aufschlag-Returner-Prüfung auch bei direktem 3D-Event
    if (caught && incoming.shot.toUpperCase() === "AUFSCHLAG") {
      const totalPts = currentMatch.score_host + currentMatch.score_guest;
      const { isRightCourt } = getPvpServerInfo(totalPts);
      const expectedReturner: "you" | "partner" = isRightCourt ? "partner" : "you";
      if (catcherId !== expectedReturner) {
        caught = false;
      }
    }

    // Playbook-Schritt mit unseren Laufwegen aktualisieren
    const lastStep = rallyStepsRef.current[rallyStepsRef.current.length - 1];
    if (lastStep) {
      lastStep.youAfter = youRun;
      lastStep.partnerAfter = partnerRun;
    }

    if (caught) {
      playSfx("hit_soft");
      setLastBallContactType(caughtAfterGlass ? "after_glass" : "before_glass");

      // Lauf-Ausdauer für das Abfangen abziehen
      const updatedStamina = { ...currentMatch.stamina_state };
      if (currentMatch.settings?.staminaEnabled) {
        const yKey = myRole === "host" ? "hostYou" : "guestYou";
        const pKey = myRole === "host" ? "hostPartner" : "guestPartner";
        updatedStamina[yKey] = Math.max(
          0,
          Number((updatedStamina[yKey] - getZoneDist(youFrom, youRun)).toFixed(1))
        );
        updatedStamina[pKey] = Math.max(
          0,
          Number((updatedStamina[pKey] - getZoneDist(partnerFrom, partnerRun)).toFixed(1))
        );
      }

      const catcherZone = catcherId === "you" ? youRun : partnerRun;
      setIsSyncing(true);
      try {
        const saved = await confirmPvpInterceptSuccess({
          match: currentMatch,
          defenderRole: myRole,
          defenderYouZone: youRun,
          defenderPartnerZone: partnerRun,
          catcherZone,
          updatedStamina,
        });
        setMatch(saved);
        setHitterId(catcherId);
        setActiveChar(catcherId);
        setCommands({
          you: { run: null, shot: null, target: null },
          partner: { run: null, shot: null, target: null },
        });
        showFlash(t("pvp_game_caught_flash"), "text-emerald-400", 2000);
        setLocalPhase("planning");
      } catch {
        setSyncError(t("pvp_game_sync_error"));
      } finally {
        setIsSyncing(false);
      }
    } else {
      playSfx("error_net");
      playSfx("crowd_gasp");
      const failReason =
        !commandsRef.current.you.run && !commandsRef.current.partner.run
          ? "missed_time"
          : incoming.shot.toUpperCase() === "SMASH"
          ? "smash_over_head"
          : "wrong_zone";

      setIsSyncing(true);
      try {
        const updated = await resolvePvpPointAfterFailedDefense({
          match: currentMatch,
          defenderRole: myRole,
          reason: failReason,
        });
        lastKnownScoreRef.current = { host: updated.score_host, guest: updated.score_guest };
        lastTurnNumberRef.current = updated.turn_number;
        setMatch(updated);
        setPointOverlay({
          title:
            failReason === "missed_time"
              ? t("game_err_too_late_title")
              : t("game_err_wrong_dir_title"),
          message: t("pvp_game_missed_desc").replace("{name}", proj.oppName),
          isSecondServe: false,
          didIWinPoint: false,
          nextMatch: updated,
        });
        setLocalPhase("point_overlay");
      } catch {
        setSyncError(t("pvp_game_sync_error"));
      } finally {
        setIsSyncing(false);
      }
    }
  };

  finishDefenseRef.current = finishDefense;

  const handleBallIntercepted = useCallback((info: BallInterceptPayload) => {
    if (localPhaseRef.current !== "timer_running") return;
    // Bei Por-3-Crit fliegt der Ball real über die 3m-Wand durch (kein Blocken)
    if (projectionRef.current.mirroredIncomingMove?.isPor3Crit) return;
    finishDefenseRef.current(info);
  }, []);

  const handleGlassHit = useCallback(
    (info: { postGlassZones: string[]; wall: "back" | "side_left" | "side_right" }) => {
      if (localPhaseRef.current !== "timer_running") return;
      hasGlassLockRef.current = true;
      setHasGlassLock(true);
      postGlassZonesRef.current = info.postGlassZones;
      setPostGlassZones(info.postGlassZones);
    },
    []
  );

  // Echtzeit-Timer (pausiert im PvP absichtlich NICHT beim App-Wechsel -> fairer Anti-Cheat)
  useEffect(() => {
    if (localPhase !== "timer_running") return;
    const duration = projection.mirroredIncomingMove?.timerDurationMs || 5000;
    const startMs = Date.now();
    let frameId: number;

    const tick = () => {
      if (interceptResolvedRef.current) return;
      const elapsed = Date.now() - startMs;
      const remaining = Math.max(0, duration - elapsed);

      if (progressBarRef.current) {
        const pct = (remaining / duration) * 100;
        progressBarRef.current.style.width = `${pct}%`;
        if (pct > 50) progressBarRef.current.className = "h-full bg-emerald-500";
        else if (pct > 25) progressBarRef.current.className = "h-full bg-amber-500";
        else progressBarRef.current.className = "h-full bg-red-500";
      }

      if (remaining > 0) {
        frameId = requestAnimationFrame(tick);
      } else {
        finishDefenseRef.current();
      }
    };

    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [localPhase, projection.mirroredIncomingMove?.timerDurationMs]);

  // =========================================================================
  // 2b. LIVE-MODE SHOT-CLOCK AUTO-STRIKE (BEI ABLAUF DER EIGENEN 45s-UHR)
  // =========================================================================

  const deadlineInfo = formatRemainingDeadline(match.turn_deadline_at, lang, isLiveMatch);
  const liveTimeoutTurnRef = useRef<number>(-1);

  useEffect(() => {
    if (!isLiveMatch || match.status !== "active" || match.turn_owner !== myRole) return;
    if (localPhase !== "planning" && localPhase !== "ready_to_accept") return;
    if (!deadlineInfo.isExpired || isSyncing) return;
    if (liveTimeoutTurnRef.current === match.turn_number) return;

    liveTimeoutTurnRef.current = match.turn_number;
    let cancelled = false;

    const triggerOwnStrike = async () => {
      setIsSyncing(true);
      setSyncError(null);
      try {
        const current = matchRef.current;
        const updated = await applyLiveTimeoutStrike({
          match: current,
          timedOutRole: myRole,
        });
        if (cancelled) return;

        lastKnownScoreRef.current = { host: updated.score_host, guest: updated.score_guest };
        lastTurnNumberRef.current = updated.turn_number;
        setMatch(updated);
        playSfx("error_net");
        playSfx("crowd_gasp");

        const strikeCount =
          updated.last_move?.timeoutStrikeCount ||
          (myRole === "host"
            ? updated.court_state.hostTimeoutStrikes || 1
            : updated.court_state.guestTimeoutStrikes || 1);
        const reachedLimit = strikeCount >= PVP_LIVE_MAX_STRIKES || updated.status === "finished";
        const oppName = projectionRef.current.oppName;

        const title =
          lang === "en"
            ? `⏱️ SHOT CLOCK EXPIRED (${strikeCount}/${PVP_LIVE_MAX_STRIKES})`
            : lang === "es"
            ? `⏱️ TIEMPO AGOTADO (${strikeCount}/${PVP_LIVE_MAX_STRIKES})`
            : `⏱️ ZEIT ABGELAUFEN (${strikeCount}/${PVP_LIVE_MAX_STRIKES})`;
        const message = reachedLimit
          ? lang === "en"
            ? `Second timeout – match lost against ${oppName}.`
            : lang === "es"
            ? `Segundo aviso de tiempo – partido perdido contra ${oppName}.`
            : `Zweite Zeitüberschreitung – Matchverlust gegen ${oppName}.`
          : lang === "en"
          ? `45s shot clock expired – point to ${oppName}. Warning 1/${PVP_LIVE_MAX_STRIKES} (next timeout loses the match).`
          : lang === "es"
          ? `Reloj de 45s agotado – punto para ${oppName}. Aviso 1/${PVP_LIVE_MAX_STRIKES}.`
          : `45s Shot-Clock abgelaufen – 1 Punkt für ${oppName}. Verwarnung 1/${PVP_LIVE_MAX_STRIKES} (beim nächsten Mal ist das Match verloren).`;

        showFlash(title, "text-red-400", 3200);
        setPointOverlay({
          title,
          message,
          isSecondServe: false,
          didIWinPoint: false,
          nextMatch: updated,
        });
        setLocalPhase("point_overlay");
      } catch {
        if (!cancelled) {
          liveTimeoutTurnRef.current = -1;
          setSyncError(tRef.current("pvp_game_sync_error"));
        }
      } finally {
        if (!cancelled) setIsSyncing(false);
      }
    };

    triggerOwnStrike();
    return () => {
      cancelled = true;
    };
  }, [
    isLiveMatch,
    match.status,
    match.turn_owner,
    match.turn_number,
    myRole,
    localPhase,
    deadlineInfo.isExpired,
    isSyncing,
    lang,
    showFlash,
  ]);

  // =========================================================================
  // 3. EIGENEN ANGRIFFS-ZUG PLANEN & SENDEN
  // =========================================================================

  const updateCommand = (char: "you" | "partner", updates: Partial<Command>) => {
    setCommands((prev) => ({
      ...prev,
      [char]: { ...prev[char], ...updates },
    }));
  };

  const suppId: "you" | "partner" = hitterId === "you" ? "partner" : "you";
  const isHitterReady = Boolean(
    commands[hitterId].run && commands[hitterId].shot && commands[hitterId].target
  );
  const needsSupporterConfirm =
    isHitterReady && !commands[suppId].run && localPhase === "planning";
  const canSubmit = isHitterReady && Boolean(commands[suppId].run) && localPhase === "planning";

  const handleSubmitAttack = async () => {
    if (!canSubmit || isSyncing) return;

    const currentMatch = matchRef.current;
    const proj = projectionRef.current;
    const totalPts = currentMatch.score_host + currentMatch.score_guest;
    const srv = getPvpServerInfo(totalPts);
    const isServeTurn =
      currentMatch.court_state.ballType === "PREPARE_SERVE" && srv.serverRole === myRole;
    const isReturnTurn =
      currentMatch.last_move?.shot === "AUFSCHLAG" && currentMatch.last_move.actorRole !== myRole;

    const expectedSlot = isServeTurn
      ? srv.serverSlot
      : isReturnTurn
      ? srv.isRightCourt
        ? "partner"
        : "you"
      : undefined;

    const fromZone = hitterId === "you" ? proj.courtPositions.you : proj.courtPositions.partner;
    const targetZone = commands[hitterId].target!;
    const chosenShot = commands[hitterId].shot!;
    const youRun = commands.you.run || proj.courtPositions.you;
    const partnerRun = commands.partner.run || proj.courtPositions.partner;

    const evalRes = evaluatePvpShot({
      shot: chosenShot,
      fromZone,
      targetZone,
      opp1ZoneRight: proj.courtPositions.opp1,
      opp2ZoneRight: proj.courtPositions.opp2,
      isServeTurn,
      isReturnTurn,
      hitterSlot: hitterId,
      expectedSlot,
      hitterStamina: hitterId === "you" ? proj.stamina.you : proj.stamina.partner,
      defenderMinStamina: Math.min(proj.stamina.opp1, proj.stamina.opp2),
      staminaEnabled: currentMatch.settings?.staminaEnabled !== false,
      previousIncomingQuality: proj.mirroredIncomingMove?.quality || null,
      ballContactType: lastBallContactType,
      previousIncomingShot: proj.mirroredIncomingMove?.shot || null,
    });

    const o1Row = parseInt(proj.courtPositions.opp1[1] || "2", 10);
    const o2Row = parseInt(proj.courtPositions.opp2[1] || "2", 10);
    const oppsAtNet = o1Row >= 3 || o2Row >= 3;

    const updatedStamina = currentMatch.settings?.staminaEnabled
      ? applyTeamStaminaForTurn({
          currentStamina: currentMatch.stamina_state,
          role: myRole,
          hitterSlot: hitterId,
          shot: chosenShot,
          youFrom: proj.courtPositions.you,
          youTo: youRun,
          partnerFrom: proj.courtPositions.partner,
          partnerTo: partnerRun,
          oppsAtNet,
          receivedCrit: Boolean(proj.mirroredIncomingMove?.isCrit),
        })
      : currentMatch.stamina_state;

    const movePayload: PvpMovePayload = {
      turnNumber: currentMatch.turn_number + 1,
      actorRole: myRole,
      hitterSlot: hitterId,
      shot: chosenShot,
      fromZone,
      targetZone,
      actorYouRun: youRun,
      actorPartnerRun: partnerRun,
      quality: evalRes.quality,
      isCrit: evalRes.isCrit,
      isPor3Crit: evalRes.isPor3Crit,
      turnResult: evalRes.turnResult,
      outcome: evalRes.outcome,
      timerDurationMs: evalRes.timerDurationMs,
      flightDurationMs: evalRes.flightDurationMs,
      title: evalRes.title,
      message: evalRes.message,
      interceptStartedAt: null,
      emoteId: null,
      createdAt: new Date().toISOString(),
    };

    // Playbook-Rekorder: Eigenen Schlag mitschneiden
    const pItems = buildBoardItems(
      proj.courtPositions.you,
      proj.courtPositions.partner,
      proj.courtPositions.opp1,
      proj.courtPositions.opp2,
      fromZone,
      "left"
    );
    const bStart = zoneToBoardCoords(fromZone, "left");
    const bRawEnd = zoneToBoardCoords(targetZone, "right");
    const bEnd =
      evalRes.turnResult === "error_net"
        ? { x: BOARD_V_WIDTH / 2 - 8, y: Math.round((bStart.y + bRawEnd.y) / 2) }
        : bRawEnd;

    rallyKeyframesRef.current.push({
      id: `pvp-kf-me-${Date.now()}`,
      items: pItems,
      drawings: [
        {
          id: `pvp-me-ball-${Date.now()}`,
          type: chosenShot.includes("LOB") ? "arrow_lob" : "arrow_ball",
          x1: bStart.x,
          y1: bStart.y,
          x2: bEnd.x,
          y2: bEnd.y,
          linkedItemId: "ball",
        },
      ],
    });
    rallyStepsRef.current.push({
      actor: hitterId,
      shot: chosenShot,
      fromZone,
      toZone: targetZone,
      ballSideBefore: "left",
      ballSideAfter: "right",
      youBefore: proj.courtPositions.you,
      partnerBefore: proj.courtPositions.partner,
      opp1Before: proj.courtPositions.opp1,
      opp2Before: proj.courtPositions.opp2,
      youAfter: youRun,
      partnerAfter: partnerRun,
      opp1After: proj.courtPositions.opp1,
      opp2After: proj.courtPositions.opp2,
    });

    // Sound & sofortige lokale Ball-Animation
    if (["SMASH", "VIBORA", "BAJADA", "VOLLEY"].includes(chosenShot) || evalRes.isCrit) {
      playSfx("hit_smash");
    } else if (["LOB", "BLOCK", "CHIQUITA"].includes(chosenShot)) {
      playSfx("hit_soft");
    } else {
      playSfx("hit_hard");
    }

    const animMs = Math.max(1900, Math.round(evalRes.flightDurationMs * 1.1) + 280);
    setAttackAnim({
      hitterSlot: hitterId,
      shot: chosenShot,
      fromZone,
      targetZone,
      youRun,
      partnerRun,
      turnResult: evalRes.turnResult,
      flightMs: animMs,
    });
    setLocalPhase("animating_attack");
    setSyncError(null);
    setIsSyncing(true);

    const flashColor = evalRes.turnResult?.startsWith("error")
      ? "text-red-500"
      : evalRes.isPor3Crit
      ? "text-cyan-400"
      : evalRes.isCrit
      ? "text-amber-300"
      : evalRes.quality === "wobble"
      ? "text-amber-400"
      : "text-emerald-400";
    showFlash(evalRes.title, flashColor, 2400);

    try {
      const updated = await submitPvpAttackMove({
        match: currentMatch,
        actorRole: myRole,
        move: movePayload,
        updatedStamina,
      });

      lastKnownScoreRef.current = { host: updated.score_host, guest: updated.score_guest };
      lastTurnNumberRef.current = updated.turn_number;
      setMatch(updated);
      setIsSyncing(false);

      const isError = Boolean(evalRes.turnResult && evalRes.turnResult.startsWith("error"));
      const isFirstServeFault = isError && chosenShot === "AUFSCHLAG" && currentMatch.serve_number === 1;

      scheduleTimeout(() => {
        setAttackAnim(null);
        setLastBallContactType(null);
        setSentEmoteId(null);
        setCommands({
          you: { run: null, shot: null, target: null },
          partner: { run: null, shot: null, target: null },
        });

        const latest = matchRef.current;

        // Falls während unserer Schlag-Animation bereits ein Punktgewinn einging -> Overlay jetzt anzeigen
        if (pendingWinOverlayRef.current) {
          const queued = pendingWinOverlayRef.current;
          pendingWinOverlayRef.current = null;
          setRallySaved(false);
          setPointOverlay(queued);
          setLocalPhase("point_overlay");
          return;
        }

        if (isFirstServeFault) {
          setPointOverlay({
            title: evalRes.title,
            message: evalRes.message,
            isSecondServe: true,
            didIWinPoint: false,
            nextMatch: latest,
          });
          setLocalPhase("point_overlay");
        } else if (isError) {
          playSfx("error_net");
          setPointOverlay({
            title: evalRes.title,
            message: evalRes.message,
            isSecondServe: false,
            didIWinPoint: false,
            nextMatch: latest,
          });
          setLocalPhase("point_overlay");
        } else if (latest.status === "finished" || latest.status === "abandoned") {
          setLocalPhase("match_over");
        } else if (latest.turn_owner === myRole) {
          if (latest.turn_phase === "awaiting_intercept") {
            setLocalPhase("ready_to_accept");
          } else {
            initPlanningStateForMatch(latest);
            setLocalPhase("planning");
          }
        } else {
          showFlash(
            t("pvp_game_move_sent").replace("{name}", proj.oppName),
            "text-cyan-300",
            2600
          );
          setLocalPhase("waiting_opponent");
        }
      }, animMs + 250);
    } catch {
      setAttackAnim(null);
      setIsSyncing(false);
      setSyncError(t("pvp_game_sync_error"));
      setLocalPhase("planning");
    }
  };

  const handleContinueFromOverlay = () => {
    if (!pointOverlay) return;
    const next = pointOverlay.nextMatch;
    if (!pointOverlay.isSecondServe) {
      rallyKeyframesRef.current = [];
      rallyStepsRef.current = [];
    }
    setPointOverlay(null);
    setRallySaved(false);
    setSentEmoteId(null);

    if (next.status === "finished" || next.status === "abandoned") {
      setLocalPhase("match_over");
      return;
    }

    if (next.turn_owner === myRole) {
      if (next.turn_phase === "awaiting_intercept") {
        setLocalPhase("ready_to_accept");
      } else {
        initPlanningStateForMatch(next);
        setLocalPhase("planning");
      }
    } else {
      setLocalPhase("waiting_opponent");
    }
  };

  // =========================================================================
  // 4. PLAYBOOK-EXPORT, EMOTES, TIMEOUT & AUFGABE
  // =========================================================================

  const handleSavePvpRally = () => {
    if (!entitlements.canSaveMatchRally || rallySaved) return;
    const frames = rallyKeyframesRef.current;
    if (!frames || frames.length === 0) return;

    const clonedFrames: PlaybookKeyframe[] = frames.map((f) => ({
      id: f.id,
      items: f.items.map((it) => ({ ...it })),
      drawings: f.drawings.map((dr) => ({ ...dr })),
    }));

    const scoreTag = `${projection.myScore}:${projection.oppScore}`;
    const entry: SavedPlay = {
      id: `pvp-play-${Date.now()}`,
      title: `⚔️ PvP vs. ${projection.oppName} (${scoreTag})`,
      updatedAt: Date.now(),
      items: clonedFrames[0].items.map((it) => ({ ...it })),
      drawings: clonedFrames[0].drawings.map((dr) => ({ ...dr })),
      keyframes: clonedFrames,
      source: "match",
      replayContext: {
        you: projection.courtPositions.you,
        partner: projection.courtPositions.partner,
        opp1: projection.courtPositions.opp1,
        opp2: projection.courtPositions.opp2,
        ballZone: projection.courtPositions.ball.zone,
        ballSide: projection.courtPositions.ball.side,
        incomingShot: match.last_move?.shot || "DRIVE",
        steps: rallyStepsRef.current.map((s) => ({ ...s })),
      },
    };

    const res = upsertPlaybookEntry(userId, entry, entitlements.maxPlaybookSlots);
    if (!res.limitReached) {
      setRallySaved(true);
      showFlash(`📘 ${t("game_pb_saved_btn")}`, "text-cyan-400", 2000);
    }
  };

  const handleSendEmote = async (emote: PvpEmoteDef) => {
    setSentEmoteId(emote.id);
    await sendPvpEmote(matchRef.current, emote.id);
  };

  const handleForfeit = async () => {
    setShowForfeitConfirm(false);
    setIsSyncing(true);
    try {
      const updated = await forfeitPvpMatch(matchRef.current, myRole);
      setMatch(updated);
      setLocalPhase("match_over");
    } catch {
      setSyncError(t("pvp_game_sync_error"));
    } finally {
      setIsSyncing(false);
    }
  };

  const handleClaimOppTimeout = async () => {
    setIsSyncing(true);
    setSyncError(null);
    try {
      const current = matchRef.current;
      const updated = isLiveMatch
        ? await applyLiveTimeoutStrike({
            match: current,
            timedOutRole: current.turn_owner,
          })
        : await claimPvpTimeout(current.id);

      lastKnownScoreRef.current = { host: updated.score_host, guest: updated.score_guest };
      lastTurnNumberRef.current = updated.turn_number;
      setMatch(updated);

      if (updated.status === "finished" || updated.status === "abandoned") {
        triggerWinHaptic();
        playSfx("crowd_cheer");
        setLocalPhase("match_over");
      } else if (isLiveMatch && updated.last_move?.timeoutStrikeByRole) {
        const strikeCount = updated.last_move.timeoutStrikeCount || 1;
        const myNow = myRole === "host" ? updated.score_host : updated.score_guest;
        const oppNow = myRole === "host" ? updated.score_guest : updated.score_host;
        triggerWinHaptic();
        playSfx("crowd_cheer");

        const title =
          lang === "en"
            ? `⏱️ TIME PENALTY (${strikeCount}/${PVP_LIVE_MAX_STRIKES}) • ${myNow}:${oppNow}`
            : lang === "es"
            ? `⏱️ PENALIZACIÓN (${strikeCount}/${PVP_LIVE_MAX_STRIKES}) • ${myNow}:${oppNow}`
            : `⏱️ ZEITSTRAFE GEGNER (${strikeCount}/${PVP_LIVE_MAX_STRIKES}) • ${myNow}:${oppNow}`;
        const message =
          lang === "en"
            ? `${projectionRef.current.oppName} exceeded the 45s shot clock – point awarded to you!`
            : lang === "es"
            ? `${projectionRef.current.oppName} superó el reloj de 45s – ¡punto para ti!`
            : `${projectionRef.current.oppName} hat die 45s Shot-Clock überschritten – Punkt für dich!`;

        showFlash(title, "text-emerald-400", 3000);
        setPointOverlay({
          title,
          message,
          isSecondServe: false,
          didIWinPoint: true,
          nextMatch: updated,
        });
        setLocalPhase("point_overlay");
      }
    } catch {
      setSyncError(t("pvp_game_sync_error"));
    } finally {
      setIsSyncing(false);
    }
  };

  const handleCopyInviteCode = async () => {
    try {
      await navigator.clipboard.writeText(match.invite_code);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    } catch {}
  };

  // =========================================================================
  // 5. COURT-PROPS BERECHNEN
  // =========================================================================

  const isTimerPhase = localPhase === "timer_running";
  const isAnimatingAttack = localPhase === "animating_attack" && Boolean(attackAnim);
  const incoming = projection.mirroredIncomingMove;

  const oppId = myRole === "host" ? match.guest_id : match.host_id;
  const oppPresence = oppId ? onlineMap.get(oppId) : undefined;
  const isOppLiveHere = oppPresence?.activeMatchId === match.id;
  const isOppOnline = Boolean(oppPresence);

  const canClaimTimeout =
    localPhase === "waiting_opponent" &&
    (isLiveMatch ? isLiveClaimBufferPassed(match.turn_deadline_at) : deadlineInfo.isExpired);

  // Positionen für ScenarioCourt3D
  const renderedPositions = useMemo(() => {
    if (isAnimatingAttack && attackAnim) {
      return {
        you: attackAnim.youRun,
        partner: attackAnim.partnerRun,
        opp1: projection.courtPositions.opp1,
        opp2: projection.courtPositions.opp2,
        ball: { side: "left" as const, zone: attackAnim.fromZone, type: attackAnim.shot },
      };
    }

    if (localPhase === "waiting_opponent") {
      // Solange der Gegner unseren Ball noch nicht abgefangen hat, liegt der Ball auf seiner Seite am Zielpunkt
      if (match.turn_phase === "awaiting_intercept" && match.last_move?.actorRole === myRole) {
        return {
          you: projection.courtPositions.you,
          partner: projection.courtPositions.partner,
          opp1: projection.courtPositions.opp1,
          opp2: projection.courtPositions.opp2,
          ball: {
            side: "right" as const,
            zone: match.last_move.targetZone,
            type: match.last_move.shot,
          },
        };
      }
      // Gegner hat den Ball gefangen (planning) oder schlägt auf -> Ball liegt bei ihm auf seiner Seite
      return {
        ...projection.courtPositions,
        ball: {
          ...projection.courtPositions.ball,
          side: "right" as const,
        },
      };
    }

    if ((localPhase === "ready_to_accept" || localPhase === "live_countdown") && incoming) {
      // Vor dem Abschlag steht der schlagende Gegner exakt an seiner Schlag-Zone (fromZoneRight)
      // und nicht schon an seinem späteren Laufziel am Netz
      const preOpp1 = preIncomingOppPosRef.current?.opp1 || projection.courtPositions.opp1;
      const preOpp2 = preIncomingOppPosRef.current?.opp2 || projection.courtPositions.opp2;
      return {
        you: projection.courtPositions.you,
        partner: projection.courtPositions.partner,
        opp1: incoming.hitterOppId === "opp1" ? incoming.fromZoneRight : preOpp1,
        opp2: incoming.hitterOppId === "opp2" ? incoming.fromZoneRight : preOpp2,
        ball: { side: "right" as const, zone: incoming.fromZoneRight, type: incoming.shot },
      };
    }

    if (isTimerPhase && incoming) {
      return {
        you: projection.courtPositions.you,
        partner: projection.courtPositions.partner,
        opp1: incoming.opp1RunRight,
        opp2: incoming.opp2RunRight,
        ball: { side: "right" as const, zone: incoming.fromZoneRight, type: incoming.shot },
      };
    }

    return projection.courtPositions;
  }, [
    isAnimatingAttack,
    attackAnim,
    localPhase,
    match.turn_phase,
    match.last_move?.actorRole,
    match.last_move?.targetZone,
    match.last_move?.shot,
    myRole,
    isTimerPhase,
    incoming,
    projection.courtPositions,
  ]);

  const isOpponentTurnVisual =
    localPhase === "waiting_opponent" ||
    localPhase === "ready_to_accept" ||
    localPhase === "live_countdown" ||
    isTimerPhase;

  const waitingOppHitter = useMemo<"opp1" | "opp2">(() => {
    const bZone = renderedPositions.ball.zone;
    const d1 = getZoneDist(renderedPositions.opp1, bZone);
    const d2 = getZoneDist(renderedPositions.opp2, bZone);
    return d2 < d1 ? "opp2" : "opp1";
  }, [renderedPositions.ball.zone, renderedPositions.opp1, renderedPositions.opp2]);

  const courtHasSubmitted = isTimerPhase || isAnimatingAttack;
  const courtIsAiActive = isOpponentTurnVisual;

  const courtHitterId: "you" | "partner" | "opp1" | "opp2" =
    (isTimerPhase || localPhase === "ready_to_accept" || localPhase === "live_countdown") && incoming
      ? incoming.hitterOppId
      : localPhase === "waiting_opponent"
      ? waitingOppHitter
      : isAnimatingAttack && attackAnim
      ? attackAnim.hitterSlot
      : hitterId;

  const courtActiveChar: "you" | "partner" | "opp1" | "opp2" = isOpponentTurnVisual
    ? courtHitterId
    : activeChar;

  const courtPhase = isTimerPhase
    ? "timer_running"
    : localPhase === "planning"
    ? "player_planning"
    : isOpponentTurnVisual
    ? "ai_prepare"
    : "player_animating";

  const courtSelectedZone = isAnimatingAttack
    ? attackAnim?.targetZone || null
    : isTimerPhase
    ? incoming?.targetZoneLeft || null
    : localPhase === "planning"
    ? commands[hitterId].target
    : null;

  const courtTurnResult: TurnResult = isAnimatingAttack
    ? attackAnim?.turnResult || null
    : isTimerPhase && incoming?.isPor3Crit
    ? "perfect"
    : null;

  const totalPts = match.score_host + match.score_guest;
  const srvInfo = getPvpServerInfo(totalPts);
  const isMyTeamServe = srvInfo.serverRole === myRole;
  const isMyServeTurnNow =
    localPhase === "planning" &&
    match.court_state.ballType === "PREPARE_SERVE" &&
    isMyTeamServe;
  const hitterFromZoneNow =
    hitterId === "you" ? projection.courtPositions.you : projection.courtPositions.partner;
  const hasCounterCritOpportunity = Boolean(
    localPhase === "planning" &&
      match.court_state.ballType !== "PREPARE_SERVE" &&
      incoming?.quality === "wobble"
  );

  const staminaEnabled = match.settings?.staminaEnabled !== false;
  const opp1Pct = Math.max(0, Math.min(100, (projection.stamina.opp1 / PVP_MAX_STAMINA) * 100));
  const opp2Pct = Math.max(0, Math.min(100, (projection.stamina.opp2 / PVP_MAX_STAMINA) * 100));
  const youPct = Math.max(0, Math.min(100, (projection.stamina.you / PVP_MAX_STAMINA) * 100));
  const partnerPct = Math.max(
    0,
    Math.min(100, (projection.stamina.partner / PVP_MAX_STAMINA) * 100)
  );

  const isOpp1Low = projection.stamina.opp1 <= PVP_MAX_STAMINA * 0.3;
  const isOpp2Low = projection.stamina.opp2 <= PVP_MAX_STAMINA * 0.3;
  const isYouLow = projection.stamina.you <= PVP_MAX_STAMINA * 0.3;
  const isPartnerLow = projection.stamina.partner <= PVP_MAX_STAMINA * 0.3;

  const canSwitchPlayer = localPhase === "planning" || isTimerPhase;
  const isYouSelected = canSwitchPlayer && activeChar === "you";
  const isPartnerSelected = canSwitchPlayer && activeChar === "partner";

  let submitText = t("game_submit_move");
  if (!commands[hitterId].run) submitText = t("game_missing_run");
  else if (!commands[hitterId].shot) submitText = t("game_missing_shot");
  else if (!commands[hitterId].target) submitText = t("game_missing_target");
  else if (needsSupporterConfirm) submitText = t("game_confirm_partner_pos");

  const onMainButtonClick = () => {
    if (isTimerPhase || isSyncing) return;
    if (needsSupporterConfirm) updateCommand(suppId, { run: projection.courtPositions[suppId] });
    else if (canSubmit) handleSubmitAttack();
  };

  // Klarer Warte-Hinweis für Live-Duell vs. 24h-Duell
  const waitingSubHint = isLiveMatch
    ? match.turn_phase === "awaiting_intercept"
      ? lang === "en"
        ? `${projection.oppName} is receiving your shot...`
        : lang === "es"
        ? `${projection.oppName} está recibiendo tu golpe...`
        : `${projection.oppName} nimmt deinen Ball an...`
      : lang === "en"
      ? `${projection.oppName} is planning the next shot...`
      : lang === "es"
      ? `${projection.oppName} está planeando su golpe...`
      : `${projection.oppName} plant seinen Schlag...`
    : isOppLiveHere
    ? t("pvp_game_opp_live_hint").replace("{name}", projection.oppName)
    : isOppOnline
    ? t("pvp_game_opp_online_hint").replace("{name}", projection.oppName)
    : t("pvp_game_opp_offline_hint").replace("{name}", projection.oppName);

  return (
    <div
      className="w-full flex-1 flex flex-col bg-[#050b18] rounded-2xl border border-cyan-900/50 shadow-2xl select-none text-slate-200 relative overflow-hidden"
      style={{ height: "calc(100dvh - 120px)", minHeight: "640px" }}
    >
      {/* KOMPAKTE PVP-TOPBAR (ONLINE-STATUS, LIVE SHOT-CLOCK, SCORE & AUFGEBEN) */}
      <div className="px-3 py-2 bg-[#040915] border-b border-slate-800 flex items-center justify-between gap-2 z-40 shrink-0">
        <button
          onClick={onExitToLobby}
          className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] font-black uppercase tracking-wider text-slate-200 active:scale-95 transition-all shrink-0"
        >
          ← {t("pvp_game_back")}
        </button>

        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-xs font-black text-white truncate max-w-[85px] sm:max-w-[130px]">
            vs. {projection.oppName}
          </span>
          {oppId && (
            <span
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[8px] font-black uppercase tracking-wider shrink-0 ${
                isOppLiveHere
                  ? "bg-cyan-500/20 border-cyan-400/60 text-cyan-300"
                  : isOppOnline
                  ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                  : "bg-slate-800 border-slate-700 text-slate-400"
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  isOppLiveHere
                    ? "bg-cyan-400 animate-ping"
                    : isOppOnline
                    ? "bg-emerald-400"
                    : "bg-slate-500"
                }`}
              />
              {isOppLiveHere
                ? t("pvp_status_live_match")
                : isOppOnline
                ? t("pvp_status_online")
                : t("pvp_status_offline")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isLiveMatch && match.status === "active" && !isTimerPhase && (
            <span
              className={`px-1.5 py-0.5 rounded border text-[9px] font-black tracking-wider ${
                deadlineInfo.isUrgent
                  ? "bg-red-950/70 border-red-500/70 text-red-300 animate-pulse"
                  : match.turn_owner === myRole
                  ? "bg-amber-500/20 border-amber-400/60 text-amber-200"
                  : "bg-slate-900 border-slate-700 text-slate-300"
              }`}
            >
              ⚡ {deadlineInfo.label}
            </span>
          )}
          <span className="text-xs font-black text-cyan-300 tracking-wider">
            {projection.myScore}:{projection.oppScore}
          </span>
          {match.status === "active" && (
            <button
              onClick={() => setShowForfeitConfirm(true)}
              className="px-2 py-1 rounded-lg bg-red-950/40 hover:bg-red-900/60 border border-red-500/40 text-[9px] font-black uppercase tracking-wider text-red-300 active:scale-95 transition-all"
            >
              {t("pvp_game_forfeit")}
            </button>
          )}
        </div>
      </div>

      {/* FLASH BANNER */}
      <AnimatePresence>
        {flashMsg && (
          <motion.div
            initial={{ y: -25, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: -25, opacity: 0 }}
            className="absolute top-14 left-0 right-0 z-[120] pointer-events-none flex justify-center px-4"
          >
            <div className="bg-[#03060c]/95 border border-cyan-500/50 px-5 py-2 rounded-xl shadow-[0_8px_25px_rgba(0,0,0,0.85)] backdrop-blur-md">
              <span
                className={`text-xs sm:text-sm font-black uppercase tracking-widest ${flashMsg.color}`}
              >
                {flashMsg.text}
              </span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* SYNC ERROR */}
      {syncError && (
        <div className="mx-3 mt-2 px-3 py-1.5 rounded-lg bg-red-950/70 border border-red-500/50 text-red-300 text-[10px] font-bold text-center z-40">
          ⚠️ {syncError}
        </div>
      )}

      {/* 3D COURT BEREICH */}
      <div className="relative w-full flex-1 min-h-[380px] overflow-hidden pointer-events-auto">
        {/* AUSDAUER & KLICKBARE SPIELERWECHSEL-KARTEN */}
        {localPhase !== "match_over" && (
          <div className="absolute inset-0 z-30 pointer-events-none">
            {staminaEnabled && (
              <>
                <div className="absolute top-3 left-3 flex flex-col gap-1 w-24 sm:w-32 opacity-85">
                  <div className="flex justify-between items-end">
                    <span className="text-[9px] font-black text-red-400 uppercase tracking-widest truncate">
                      {projection.oppName}
                    </span>
                    {isOpp1Low && (
                      <span className="text-[8px] text-red-500 font-black animate-pulse">LOW</span>
                    )}
                  </div>
                  <div className="h-1.5 w-full bg-slate-900/80 rounded-full border border-slate-700 overflow-hidden">
                    <div
                      className={`h-full transition-[width] duration-500 ${
                        isOpp1Low ? "bg-red-500" : "bg-gradient-to-r from-red-600 to-red-400"
                      }`}
                      style={{ width: `${opp1Pct}%` }}
                    />
                  </div>
                </div>

                <div className="absolute top-3 right-3 flex flex-col gap-1 w-24 sm:w-32 opacity-85 items-end">
                  <div className="flex justify-between items-end w-full flex-row-reverse">
                    <span className="text-[9px] font-black text-red-400 uppercase tracking-widest">
                      Partner
                    </span>
                    {isOpp2Low && (
                      <span className="text-[8px] text-red-500 font-black animate-pulse">LOW</span>
                    )}
                  </div>
                  <div className="h-1.5 w-full bg-slate-900/80 rounded-full border border-slate-700 overflow-hidden">
                    <div
                      className={`h-full transition-[width] duration-500 ml-auto ${
                        isOpp2Low ? "bg-red-500" : "bg-gradient-to-l from-red-600 to-red-400"
                      }`}
                      style={{ width: `${opp2Pct}%` }}
                    />
                  </div>
                </div>
              </>
            )}

            {/* KLICKBARE KARTE LINKS (DU) */}
            <button
              type="button"
              disabled={!canSwitchPlayer}
              onClick={() => canSwitchPlayer && setActiveChar("you")}
              className={`absolute bottom-3 left-3 flex flex-col gap-1.5 w-32 sm:w-40 px-2.5 py-2 rounded-xl border backdrop-blur-md transition-all text-left ${
                canSwitchPlayer
                  ? "pointer-events-auto cursor-pointer active:scale-95"
                  : "pointer-events-none"
              } ${
                isYouSelected
                  ? isTimerPhase
                    ? "bg-purple-950/85 border-purple-400 shadow-[0_0_18px_rgba(168,85,247,0.55)] scale-[1.03]"
                    : "bg-purple-950/75 border-purple-400/90 shadow-[0_0_14px_rgba(168,85,247,0.35)]"
                  : canSwitchPlayer
                  ? "bg-[#050b18]/80 border-slate-700/90 hover:border-purple-400/70 opacity-85 hover:opacity-100"
                  : "bg-[#050b18]/60 border-slate-800/70 opacity-75"
              }`}
            >
              <div className="flex justify-between items-center gap-1 w-full">
                <span className="text-[10px] font-black uppercase tracking-widest truncate text-purple-200">
                  {projection.myName}
                </span>
                {staminaEnabled && isYouLow ? (
                  <span className="text-[9px] text-red-400 font-black animate-pulse shrink-0">
                    LOW
                  </span>
                ) : canSwitchPlayer && commands.you.run ? (
                  <span className="text-[8px] font-black px-1.5 py-0.5 rounded bg-purple-500/25 border border-purple-400/50 text-purple-200 shrink-0">
                    → {commands.you.run}
                  </span>
                ) : isYouSelected ? (
                  <span className="w-2 h-2 rounded-full bg-purple-400 shrink-0" />
                ) : canSwitchPlayer ? (
                  <span className="text-[9px] font-black text-slate-400 shrink-0">⇄</span>
                ) : null}
              </div>
              {staminaEnabled && (
                <div className="h-2 w-full bg-slate-900/90 rounded-full border border-slate-700 overflow-hidden">
                  <div
                    className={`h-full transition-[width] duration-500 ${
                      isYouLow
                        ? "bg-red-500 animate-pulse"
                        : "bg-gradient-to-r from-purple-600 to-purple-400"
                    }`}
                    style={{ width: `${youPct}%` }}
                  />
                </div>
              )}
            </button>

            {/* KLICKBARE KARTE RECHTS (PARTNER) */}
            <button
              type="button"
              disabled={!canSwitchPlayer}
              onClick={() => canSwitchPlayer && setActiveChar("partner")}
              className={`absolute bottom-3 right-3 flex flex-col gap-1.5 w-32 sm:w-40 px-2.5 py-2 rounded-xl border backdrop-blur-md transition-all text-right items-end ${
                canSwitchPlayer
                  ? "pointer-events-auto cursor-pointer active:scale-95"
                  : "pointer-events-none"
              } ${
                isPartnerSelected
                  ? isTimerPhase
                    ? "bg-cyan-950/85 border-cyan-400 shadow-[0_0_18px_rgba(6,182,212,0.55)] scale-[1.03]"
                    : "bg-cyan-950/75 border-cyan-400/90 shadow-[0_0_14px_rgba(6,182,212,0.35)]"
                  : canSwitchPlayer
                  ? "bg-[#050b18]/80 border-slate-700/90 hover:border-cyan-400/70 opacity-85 hover:opacity-100"
                  : "bg-[#050b18]/60 border-slate-800/70 opacity-75"
              }`}
            >
              <div className="flex justify-between items-center gap-1 w-full flex-row-reverse">
                <span className="text-[10px] font-black uppercase tracking-widest truncate text-cyan-200">
                  {partnerName}
                </span>
                {staminaEnabled && isPartnerLow ? (
                  <span className="text-[9px] text-red-400 font-black animate-pulse shrink-0">
                    LOW
                  </span>
                ) : canSwitchPlayer && commands.partner.run ? (
                  <span className="text-[8px] font-black px-1.5 py-0.5 rounded bg-cyan-500/25 border border-cyan-400/50 text-cyan-200 shrink-0">
                    → {commands.partner.run}
                  </span>
                ) : isPartnerSelected ? (
                  <span className="w-2 h-2 rounded-full bg-cyan-400 shrink-0" />
                ) : canSwitchPlayer ? (
                  <span className="text-[9px] font-black text-slate-400 shrink-0">⇄</span>
                ) : null}
              </div>
              {staminaEnabled && (
                <div className="h-2 w-full bg-slate-900/90 rounded-full border border-slate-700 overflow-hidden">
                  <div
                    className={`h-full transition-[width] duration-500 ml-auto ${
                      isPartnerLow
                        ? "bg-red-500 animate-pulse"
                        : "bg-gradient-to-l from-cyan-600 to-cyan-400"
                    }`}
                    style={{ width: `${partnerPct}%` }}
                  />
                </div>
              )}
            </button>
          </div>
        )}

        {/* BALL-ANNEHMEN OVERLAY (ASYNCHRONER EINSTIEG MIT ANTI-RELOAD-SCHUTZ) */}
        <AnimatePresence>
          {localPhase === "ready_to_accept" && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 z-40 bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-4"
            >
              <div className="bg-[#050b18]/95 border border-orange-500/60 rounded-2xl p-5 max-w-sm w-full text-center flex flex-col gap-3 shadow-[0_0_35px_rgba(249,115,22,0.25)]">
                <h3 className="text-base font-black uppercase tracking-widest text-orange-400">
                  {t("pvp_game_incoming_title").replace("{name}", projection.oppName)}
                </h3>
                <p className="text-xs text-slate-300 leading-relaxed">
                  {t("pvp_game_incoming_desc")}
                </p>
                {isLiveMatch && (
                  <div
                    className={`text-xs font-black uppercase tracking-widest ${
                      deadlineInfo.isUrgent ? "text-red-400 animate-pulse" : "text-amber-300"
                    }`}
                  >
                    ⚡ Shot-Clock: {deadlineInfo.label}
                  </div>
                )}
                <button
                  disabled={isSyncing}
                  onClick={() => launchInterceptSequence(match)}
                  className="w-full py-3.5 rounded-xl bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-400 hover:to-amber-400 text-black font-black text-xs uppercase tracking-[0.18em] shadow-[0_0_20px_rgba(249,115,22,0.4)] active:scale-95 transition-all disabled:opacity-50"
                >
                  {t("pvp_game_btn_accept_ball")}
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* 3D COURT */}
        <div className="absolute inset-0 z-10 w-full h-full">
          <ScenarioCourt3D
            partnerId={activeLoadout.partner.id}
            racketId={activeLoadout.racket.id}
            playIntro={false}
            gameOver={localPhase === "match_over"}
            level="Spielzug"
            positions={renderedPositions}
            hasSubmitted={courtHasSubmitted}
            bestZones={[]}
            acceptableZones={[]}
            profiMode={Boolean(match.settings?.profiMode)}
            aiDifficulty={4500}
            showZoneLabels={false}
            showCourtMarkings={false}
            selectedZone={courtSelectedZone}
            selectedLaufZone={localPhase === "planning" || isTimerPhase ? commands.you.run : null}
            selectedPartnerZone={
              localPhase === "planning" || isTimerPhase ? commands.partner.run : null
            }
            activeChar={courtActiveChar}
            hitterId={courtHitterId}
            isTimerActive={isTimerPhase}
            turnResult={courtTurnResult}
            previewShot={localPhase === "planning" ? commands[hitterId].shot : null}
            timerDuration={
              isAnimatingAttack && attackAnim
                ? attackAnim.flightMs
                : incoming?.timerDurationMs || 5000
            }
            validInterceptZones={postGlassZones}
            disableOpponentAutoMove={true}
            onBallIntercepted={handleBallIntercepted}
            onGlassHit={handleGlassHit}
            onZoneClick={(id) => {
              if (localPhase === "planning" && activeChar === hitterId) {
                updateCommand(activeChar, { target: id });
              }
            }}
            onLaufZoneClick={(id) => {
              if (localPhase === "planning" || isTimerPhase) {
                updateCommand(activeChar, { run: id });
              }
            }}
            onPlayerClick={(char) => {
              if (localPhase === "planning") {
                setActiveChar(char);
              }
            }}
            playerScore={projection.myScore}
            aiScore={projection.oppScore}
            isAiActive={courtIsAiActive}
            phase={courtPhase}
            isTimerPhase={isTimerPhase}
            isPlayerTeamServe={isMyTeamServe}
            hidePlayerLabels={!showNameTags}
            userTeamName={projection.myName}
            activeAiProfile={syntheticOppProfile}
            targetScore={match.settings?.targetScore || 7}
            matchTitle={`PvP ${isLiveMatch ? "LIVE" : "24h"} ${match.settings?.targetScore || 7}P`}
          />
        </div>
      </div>

      {/* UNTERE ACTION-BAR (KONSTANTE HÖHE OHNE SPRÜNGE) */}
      <div className="w-full z-40 bg-[#050b18] border-t border-slate-700 p-2 sm:p-3 shadow-[0_-10px_30px_rgba(0,0,0,0.8)] flex flex-col gap-2 shrink-0">
        {localPhase === "waiting_guest" && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-2 py-1">
            <div className="flex flex-col text-center sm:text-left">
              <span className="text-xs font-black uppercase tracking-widest text-purple-300">
                {t("pvp_game_waiting_guest_title")} • {match.invite_code}
                {isLiveMatch ? " • ⚡ LIVE 45s" : ""}
              </span>
              <span className="text-[10px] text-slate-400">{t("pvp_game_waiting_guest_desc")}</span>
            </div>
            <button
              onClick={handleCopyInviteCode}
              className="px-4 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white font-black text-[10px] uppercase tracking-wider shrink-0"
            >
              {copiedCode ? t("pvp_btn_copied") : t("pvp_btn_copy_code")}
            </button>
          </div>
        )}

        {localPhase === "waiting_opponent" && (
          <div className="flex flex-col gap-2 py-1">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-3.5 h-3.5 rounded-full border-t-2 border-cyan-400 animate-spin shrink-0" />
                <div className="flex flex-col min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[11px] font-black uppercase tracking-wider text-cyan-300 truncate">
                      {t("pvp_game_waiting_opp_turn").replace("{name}", projection.oppName)}
                    </span>
                    {isLiveMatch && projection.oppTimeoutStrikes > 0 && (
                      <span className="text-[8px] font-black uppercase px-1.5 py-0.5 rounded bg-red-950/60 border border-red-500/50 text-red-300 shrink-0">
                        ⚠️ {projection.oppTimeoutStrikes}/{PVP_LIVE_MAX_STRIKES}
                      </span>
                    )}
                  </div>
                  <span className="text-[9px] text-slate-400 truncate">{waitingSubHint}</span>
                </div>
              </div>

              <span
                className={`text-[10px] font-black uppercase tracking-wider shrink-0 ${
                  deadlineInfo.isUrgent ? "text-red-400 animate-pulse" : "text-amber-300"
                }`}
              >
                {isLiveMatch ? "⚡ " : "⏱️ "}
                {deadlineInfo.label}
              </span>
            </div>

            {canClaimTimeout && (
              <button
                disabled={isSyncing}
                onClick={handleClaimOppTimeout}
                className="w-full py-2.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-black text-[10px] uppercase tracking-widest active:scale-95 transition-all"
              >
                {isLiveMatch
                  ? lang === "en"
                    ? "⏱️ Claim Time Penalty (+1 Point)"
                    : lang === "es"
                    ? "⏱️ Reclamar penalización (+1 punto)"
                    : "⏱️ Zeitstrafe einfordern (+1 Punkt)"
                  : `🏆 ${t("pvp_btn_claim_timeout")}`}
              </button>
            )}
          </div>
        )}

        {localPhase === "live_countdown" && (
          <div className="flex items-center justify-center gap-2 py-3">
            <span className="text-xs font-black uppercase tracking-widest text-orange-400 animate-pulse">
              {t("pvp_game_live_incoming").replace("{name}", projection.oppName)}
            </span>
          </div>
        )}

        {localPhase === "animating_attack" && (
          <div className="flex items-center justify-center gap-2 py-3">
            <span className="text-xs font-black uppercase tracking-widest text-cyan-400 animate-pulse">
              {isSyncing ? t("pvp_game_sending_move") : t("game_ball_in_flight")}
            </span>
          </div>
        )}

        {(localPhase === "planning" || isTimerPhase) && (
          <>
            <div className="flex items-center justify-between px-1 gap-2">
              <div className="flex items-center gap-1.5 truncate">
                <span
                  className={`text-[9px] font-black tracking-widest uppercase ${
                    activeChar === "you" ? "text-purple-400" : "text-cyan-400"
                  }`}
                >
                  {activeChar === "you" ? projection.myName.toUpperCase() : partnerName.toUpperCase()}{" "}
                  {hitterId === activeChar
                    ? match.court_state.ballType === "PREPARE_SERVE"
                      ? `(${match.serve_number}. ${t("game_serve_num")})`
                      : `(${t("game_hitter_role")})`
                    : `(${t("game_cover_role")})`}
                </span>

                {localPhase === "planning" &&
                  match.court_state.ballType !== "PREPARE_SERVE" &&
                  lastBallContactType && (
                    <span
                      className={`text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded border shrink-0 ${
                        lastBallContactType === "after_glass"
                          ? "bg-orange-950/60 border-orange-500/60 text-orange-300"
                          : "bg-emerald-950/60 border-emerald-500/50 text-emerald-300"
                      }`}
                    >
                      {lastBallContactType === "after_glass"
                        ? t("pvp_game_after_glass_badge")
                        : t("pvp_game_before_glass_badge")}
                    </span>
                  )}

                {hasCounterCritOpportunity && (
                  <span className="text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/60 text-amber-300 animate-pulse shrink-0">
                    {lang === "en"
                      ? "🔥 COUNTER +CRIT"
                      : lang === "es"
                      ? "🔥 CONTRA +CRIT"
                      : "🔥 KONTER +CRIT"}
                  </span>
                )}

                {isLiveMatch && localPhase === "planning" && projection.myTimeoutStrikes > 0 && (
                  <span className="text-[8px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded bg-red-950/60 border border-red-500/60 text-red-300 shrink-0">
                    ⚠️ {projection.myTimeoutStrikes}/{PVP_LIVE_MAX_STRIKES}
                  </span>
                )}

                {match.settings?.equalizedGear && !isLiveMatch && (
                  <span className="hidden sm:inline-block text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-950/40 border border-cyan-500/30 text-cyan-300">
                    {t("pvp_game_equalized_badge")}
                  </span>
                )}
              </div>

              <div className="w-2/5 sm:w-1/2 bg-slate-900 rounded-full h-1.5 overflow-hidden border border-slate-800 shrink-0">
                <div
                  ref={progressBarRef}
                  className={`h-full ${isTimerPhase ? "bg-emerald-500 w-full" : "w-0 opacity-0"}`}
                />
              </div>
            </div>

            {isTimerPhase ? (
              <div
                className={`w-full mb-1 min-h-[42px] px-3 py-1.5 rounded-lg border flex items-center justify-between gap-2 transition-colors ${
                  hasGlassLock
                    ? "bg-orange-950/45 border-orange-500/60"
                    : activeChar === "you"
                    ? "bg-purple-950/35 border-purple-500/50"
                    : "bg-cyan-950/35 border-cyan-500/50"
                }`}
              >
                <div className="flex flex-col leading-tight truncate">
                  <span
                    className={`text-[9px] font-black uppercase tracking-widest truncate ${
                      hasGlassLock
                        ? "text-orange-300"
                        : activeChar === "you"
                        ? "text-purple-300"
                        : "text-cyan-300"
                    }`}
                  >
                    {hasGlassLock
                      ? t("pvp_game_glass_tap_hint")
                      : t("pvp_game_intercept_tap_hint").replace(
                          "{player}",
                          activeChar === "you" ? projection.myName : partnerName
                        )}
                  </span>
                  <span className="text-[8px] font-bold text-slate-400 truncate">
                    {t("pvp_game_switch_cards_hint")}
                  </span>
                </div>

                <div
                  className={`px-2.5 py-1 rounded border text-[10px] font-black uppercase tracking-wider shrink-0 ${
                    commands[activeChar].run
                      ? activeChar === "you"
                        ? "bg-purple-500/20 border-purple-400 text-purple-200"
                        : "bg-cyan-500/20 border-cyan-400 text-cyan-200"
                      : "bg-slate-900/70 border-slate-700 text-slate-500"
                  }`}
                >
                  {commands[activeChar].run ? `→ ${commands[activeChar].run}` : "—"}
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-1.5 mb-1 min-h-[42px]">
                <div
                  className={`p-1.5 rounded border text-center ${
                    commands[activeChar].run
                      ? activeChar === "you"
                        ? "border-purple-500/50 bg-purple-950/20"
                        : "border-cyan-500/50 bg-cyan-950/20"
                      : "border-slate-800 bg-slate-900/40"
                  }`}
                >
                  <div
                    className={`text-[7px] font-black uppercase ${
                      activeChar === "you" ? "text-purple-400" : "text-cyan-400"
                    }`}
                  >
                    {t("game_run_zone")}
                  </div>
                  <div className="text-[9px] font-bold text-white truncate">
                    {commands[activeChar].run || "-"}
                  </div>
                </div>

                {hitterId === activeChar ? (
                  <>
                    <div
                      className={`p-1.5 rounded border text-center ${
                        commands[activeChar].target
                          ? "border-emerald-500/50 bg-emerald-950/20"
                          : "border-slate-800 bg-slate-900/40"
                      }`}
                    >
                      <div className="text-[7px] font-black text-emerald-400 uppercase">
                        {t("game_shot_target")}
                      </div>
                      <div className="text-[9px] font-bold text-white truncate">
                        {commands[activeChar].target || "-"}
                      </div>
                    </div>

                    <div
                      onClick={() => !isTimerPhase && setIsShotModalOpen(true)}
                      className={`p-1.5 rounded border text-center cursor-pointer ${
                        commands[activeChar].shot
                          ? "border-orange-500/50 bg-orange-950/20"
                          : "border-orange-500/40 bg-orange-950/30 animate-pulse"
                      }`}
                    >
                      <div className="text-[7px] font-black text-orange-400 uppercase">
                        {t("game_shot_label")}
                      </div>
                      <div className="text-[9px] font-bold text-white truncate">
                        {commands[activeChar].shot
                          ? formatShotName(commands[activeChar].shot!, lang)
                          : t("game_choose_caps")}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="col-span-2 flex flex-col items-center justify-center border border-dashed border-slate-700/50 bg-slate-800/20 rounded p-1.5 pointer-events-none opacity-60">
                    <span className="text-[9px] font-black text-slate-500 uppercase tracking-widest mb-0.5">
                      {t("game_court_coverage")}
                    </span>
                    <span className="text-[7px] font-bold text-slate-600">
                      {hitterId === "you" ? projection.myName : partnerName} {t("game_has_ball")}
                    </span>
                  </div>
                )}
              </div>
            )}

            <button
              onClick={onMainButtonClick}
              disabled={(!canSubmit && !needsSupporterConfirm) || isTimerPhase || isSyncing}
              className={`w-full py-2.5 font-black text-[10px] tracking-widest uppercase rounded-lg border transition-all ${
                isTimerPhase
                  ? "bg-slate-900 text-slate-700 border-slate-800 cursor-not-allowed"
                  : canSubmit
                  ? "bg-gradient-to-r from-emerald-600 to-green-600 text-white border-emerald-400/50 shadow-[0_0_15px_rgba(16,185,129,0.3)]"
                  : needsSupporterConfirm
                  ? "bg-emerald-900/50 text-emerald-400 border-emerald-500/50 animate-pulse"
                  : "bg-slate-800 text-slate-500 border-slate-700 cursor-not-allowed"
              }`}
            >
              {isTimerPhase ? t("game_time_running") : submitText}
            </button>
          </>
        )}
      </div>

      {/* DYNAMISCHES SCHLAG-AUSWAHL MODAL (UNMÖGLICHE SCHLÄGE AUSGEGRAUT) */}
      <AnimatePresence>
        {isShotModalOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsShotModalOpen(false)}
              className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-sm"
            />
            <motion.div
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              className="fixed bottom-20 lg:bottom-6 left-3 right-3 lg:left-1/2 lg:-translate-x-1/2 lg:w-full lg:max-w-2xl z-[70] bg-[#050b18] border border-orange-500/40 p-5 rounded-3xl shadow-[0_-20px_50px_rgba(0,0,0,0.95)] flex flex-col max-h-[70vh]"
            >
              <div className="w-12 h-1.5 bg-slate-700 rounded-full mx-auto mb-3" />
              <div className="flex items-center justify-between gap-2 mb-3">
                <h3 className="text-sm font-black tracking-widest text-orange-400 uppercase">
                  {t("game_which_shot_modal")}
                </h3>
                {hasCounterCritOpportunity && (
                  <span className="text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/60 text-amber-300">
                    {lang === "en"
                      ? "🔥 COUNTER +CRIT"
                      : lang === "es"
                      ? "🔥 CONTRA +CRIT"
                      : "🔥 KONTER +CRIT"}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-3 sm:grid-cols-4 gap-2 overflow-y-auto custom-scrollbar pb-2">
                {SHOT_TYPES.map((shot) => {
                  const isSelected = commands[activeChar].shot === shot;
                  const avail = getPvpShotAvailability({
                    shot,
                    fromZone: hitterFromZoneNow,
                    isServeTurn: isMyServeTurnNow,
                    ballContactType: lastBallContactType,
                    incomingShot: incoming?.shot || null,
                  });

                  const reasonLabel = !avail.available
                    ? formatDisableReason(avail.reason, lang)
                    : avail.isTacticalRisk
                    ? lang === "en"
                      ? "RISKY"
                      : lang === "es"
                      ? "RIESGO"
                      : "RISIKO"
                    : "";

                  return (
                    <button
                      key={shot}
                      disabled={!avail.available}
                      onClick={() => {
                        if (!avail.available) return;
                        updateCommand(activeChar, { shot });
                        setIsShotModalOpen(false);
                      }}
                      className={`py-2.5 px-1 rounded-lg border text-[9px] font-black uppercase tracking-wider transition-all flex flex-col items-center justify-center gap-0.5 ${
                        !avail.available
                          ? "bg-slate-950/60 border-slate-800/60 text-slate-600 opacity-40 cursor-not-allowed"
                          : isSelected
                          ? "bg-orange-600/20 border-orange-500 text-orange-300"
                          : avail.isTacticalRisk
                          ? "bg-amber-950/20 border-amber-500/35 text-amber-200/90 hover:bg-amber-900/30"
                          : "bg-slate-900/50 border-slate-800 text-slate-300 hover:bg-slate-800"
                      }`}
                    >
                      <span>{formatShotName(shot, lang)}</span>
                      {reasonLabel && (
                        <span
                          className={`text-[7px] font-bold leading-none ${
                            !avail.available ? "text-slate-500" : "text-amber-400"
                          }`}
                        >
                          {reasonLabel}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* PUNKT-OVERLAY MIT 4 PADEL-EMOTES & PLAYBOOK-SPEICHERN */}
      <AnimatePresence>
        {localPhase === "point_overlay" && pointOverlay && (
          <motion.div
            initial={{ y: 90, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 90, opacity: 0 }}
            className={`absolute bottom-4 left-3 right-3 z-50 bg-[#050b18]/95 backdrop-blur-xl border p-4 rounded-2xl shadow-[0_-10px_40px_rgba(0,0,0,0.9)] flex flex-col gap-3 ${
              pointOverlay.didIWinPoint
                ? "border-emerald-500/60 shadow-[0_0_30px_rgba(16,185,129,0.2)]"
                : "border-slate-700"
            }`}
          >
            <div className="flex flex-col gap-1">
              <h3
                className={`text-sm sm:text-base font-black uppercase tracking-widest ${
                  pointOverlay.didIWinPoint ? "text-emerald-400" : "text-white"
                }`}
              >
                {pointOverlay.title}
              </h3>
              <p className="text-xs text-slate-300 leading-relaxed">{pointOverlay.message}</p>
            </div>

            {/* 4 PADEL-EMOTES */}
            {!pointOverlay.isSecondServe && (
              <div className="grid grid-cols-4 gap-1.5">
                {PVP_EMOTES.map((em) => {
                  const label = lang === "en" ? em.en : lang === "es" ? em.es : em.de;
                  const isSent = sentEmoteId === em.id;
                  return (
                    <button
                      key={em.id}
                      onClick={() => handleSendEmote(em)}
                      className={`py-1.5 px-1 rounded-lg border text-[9px] font-black transition-all flex flex-col items-center gap-0.5 ${
                        isSent
                          ? "bg-amber-500/25 border-amber-400 text-amber-200"
                          : "bg-slate-900/80 border-slate-800 text-slate-300 hover:border-slate-600"
                      }`}
                    >
                      <span className="text-sm leading-none">{em.icon}</span>
                      <span className="truncate w-full text-center">
                        {isSent ? t("pvp_game_emote_sent") : label}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex gap-2">
              {entitlements.canSaveMatchRally &&
                !pointOverlay.isSecondServe &&
                rallyKeyframesRef.current.length > 0 && (
                  <button
                    disabled={rallySaved}
                    onClick={handleSavePvpRally}
                    className={`px-4 py-3 rounded-xl border text-[10px] font-black uppercase tracking-wider transition-all ${
                      rallySaved
                        ? "bg-emerald-950/60 border-emerald-500/50 text-emerald-300"
                        : "bg-cyan-950/60 hover:bg-cyan-900/80 border-cyan-500/50 text-cyan-300"
                    }`}
                  >
                    {rallySaved ? t("game_pb_saved_btn") : t("game_pb_save_btn")}
                  </button>
                )}

              <button
                onClick={handleContinueFromOverlay}
                className={`flex-1 py-3 rounded-xl font-black text-xs uppercase tracking-[0.18em] active:scale-95 transition-all ${
                  pointOverlay.didIWinPoint
                    ? "bg-gradient-to-r from-emerald-500 to-cyan-500 hover:brightness-110 text-black"
                    : "bg-white hover:bg-slate-200 text-black"
                }`}
              >
                {pointOverlay.isSecondServe
                  ? t("pvp_game_second_serve_btn")
                  : t("pvp_game_continue_btn")}
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* MATCH-OVER OVERLAY */}
      <AnimatePresence>
        {localPhase === "match_over" && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="absolute inset-0 z-[100] bg-black/92 backdrop-blur-md flex flex-col items-center justify-center p-6 text-center gap-5"
          >
            <h2
              className={`text-3xl sm:text-4xl font-black uppercase tracking-widest ${
                match.winner_role === myRole ? "text-emerald-400" : "text-red-500"
              }`}
            >
              {match.winner_role === myRole ? t("pvp_game_over_win") : t("pvp_game_over_loss")}
            </h2>

            <div className="text-4xl font-black text-white tracking-widest">
              {projection.myScore} : {projection.oppScore}
            </div>

            <p className="text-xs font-bold uppercase tracking-widest text-slate-400">
              vs. {projection.oppName}
              {match.end_reason === "timeout"
                ? ` • ${t("pvp_reason_timeout")}`
                : match.end_reason === "forfeit"
                ? ` • ${t("pvp_reason_forfeit")}`
                : ""}
            </p>

            <button
              onClick={onExitToLobby}
              className="px-8 py-4 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 text-white font-black text-xs uppercase tracking-[0.18em] shadow-[0_0_25px_rgba(6,182,212,0.35)] active:scale-95 transition-all"
            >
              {t("pvp_game_back_lobby")}
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* AUFGEBEN-BESTÄTIGUNG */}
      <AnimatePresence>
        {showForfeitConfirm && (
          <div className="fixed inset-0 z-[200] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0, scale: 0.92 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.92 }}
              className="bg-[#050b18] border border-red-500/50 rounded-2xl p-6 max-w-sm w-full text-center flex flex-col gap-4"
            >
              <h3 className="text-lg font-black uppercase tracking-widest text-white">
                {t("pvp_game_forfeit_title")}
              </h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                {t("pvp_game_forfeit_desc")}
              </p>
              <div className="flex flex-col gap-2">
                <button
                  onClick={handleForfeit}
                  className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-black text-xs uppercase tracking-widest"
                >
                  {t("pvp_game_forfeit_confirm")}
                </button>
                <button
                  onClick={() => setShowForfeitConfirm(false)}
                  className="w-full py-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-black text-xs uppercase tracking-widest"
                >
                  {t("pvp_game_forfeit_cancel")}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
