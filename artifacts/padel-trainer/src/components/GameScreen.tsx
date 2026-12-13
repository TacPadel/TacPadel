import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Capacitor } from "@capacitor/core";
import { Haptics } from "@capacitor/haptics";
import { supabase } from "../lib/supabase";

import {
  SHOT_TYPES,
  TurnResult,
  GamePhase,
  Command,
  Scenario,
  getServerInfo,
  evaluatePlayerShot,
  calculateSmartAITurn,
} from "../engine/GameLogic";
import {
  getMatchFlightDurationMs,
  resolveAiPadelIntercept,
  type MatchOutcome,
} from "../lib/glassPhysics";
import { soundManager } from "../lib/SoundManager";
import {
  recordMatchTurn,
  recordMatchDefenseError,
  QualityLevel,
} from "../lib/tacticStats";
import { useEntitlements } from "../lib/entitlements";
import {
  BOARD_V_WIDTH,
  PlaybookDraggableItem,
  PlaybookStudioDrawing,
  PlaybookKeyframe,
  ReplayContext,
  ReplayStep,
  SavedPlay,
  zoneToBoardCoords,
  upsertPlaybookEntry,
} from "../lib/playbook";

import ScenarioCourt3D from "../components/ScenarioCourt3D/ScenarioCourt3D";
import TourScreen from "./TourScreen";
import GameTutorial from "./GameTutorial";
import InGameShopModal from "./InGameShopModal";
import ShareCardModal, { ShareCardPayload } from "./ShareCardModal";
import RatingPromptModal, { shouldShowRatingPrompt } from "./RatingPromptModal";

// --- IMPORTE ---
import { AiProfile, AI_PROFILES } from "../engine/AiProfiles";
import { TOURNAMENTS as LEGACY_TOURNAMENTS } from "../engine/Tournaments";
import { TOURNAMENTS as SEASON1_TOURNAMENTS } from "../engine/TournamentsSeason1";
import {
  calculateLoadoutStats,
  SHOP_PARTNERS,
  normalizeShotId,
  addMatchXpToEquippedLoadout,
} from "../lib/loadout";
import { useTranslation, formatShotName } from "../lib/i18n";

// Kombiniert Season 1 (Priorität) + eventuelle Alt-Turniere für sicheres ID-Lookup
const ALL_TOURNAMENTS = [...SEASON1_TOURNAMENTS, ...LEGACY_TOURNAMENTS];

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

const buildBoardItemsFromCourt = (
  youZone: string,
  partnerZone: string,
  opp1Zone: string,
  opp2Zone: string,
  ballZone: string,
  ballSide: "left" | "right"
): PlaybookDraggableItem[] => {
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
};

const resolveBallArrowType = (
  shotType?: string | null,
  isWallHit?: boolean,
  result?: TurnResult
): "arrow_ball" | "arrow_lob" | "arrow_glass" => {
  const s = (shotType || "").toUpperCase();
  if (s.includes("LOB")) return "arrow_lob";
  if (isWallHit || s === "BAJADA" || result === "error_wall_direct") return "arrow_glass";
  return "arrow_ball";
};

// --- HILFSFUNKTION: Erkennt ausschließlich iPads / große Tablets (niemals Smartphones) ---
const detectIPadViewport = (): boolean => {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isTouchMac = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  const isIPadUA = /iPad/i.test(ua) || isTouchMac;
  const w = window.innerWidth;
  const h = window.innerHeight;
  const isIPadPortraitSize = w >= 740 && w <= 1100 && h >= 900;
  const isIPadLandscapeSize = isIPadUA && w >= 900 && h >= 700;
  return isIPadPortraitSize || isIPadLandscapeSize;
};

// --- HILFSFUNKTION: Partnernamen aus Shop (oder altem KI-Profil) sauber auflösen ---
const resolvePartnerDisplayName = (rawPartnerId?: string | null): string => {
  const id = rawPartnerId || localStorage.getItem("tacpadel_partner_id") || "partner_rookie";
  const shopPartner = SHOP_PARTNERS.find((p) => p.id === id);
  if (shopPartner) {
    return shopPartner.name.split(" (")[0];
  }
  if (id.includes("-")) {
    const [pId, pNum] = id.split("-");
    const prof = AI_PROFILES.find((p) => p.id === pId);
    if (prof) return pNum === "1" ? prof.p1 : prof.p2;
  }
  return SHOP_PARTNERS[0].name.split(" (")[0];
};

// Ordnet die Shop-ID des Spezial-Fokus dem echten Schlag-Typ im Spiel zu
const getFocusShotType = (shotId?: string | null): string => {
  const s = normalizeShotId(shotId || localStorage.getItem("tacpadel_power_shot")).toLowerCase();
  if (s.includes("volley") || s === "kick_x3") return "VOLLEY";
  if (s.includes("chiquita") || s === "vibora") return "CHIQUITA";
  if (s.includes("bandeja")) return "BANDEJA";
  if (s.includes("defense") || s === "block") return "BLOCK";
  return "";
};

// --- ROOKIE-HILFE 1: Berechnet automatisch die passende Partner-Abdeckung (< 2000 TacScore) ---
const computeAutoPartnerRunZone = (
  hitter: "you" | "partner",
  hitterFromZone: string,
  hitterRunZone: string | null,
  chosenShot: string | null,
  currentPartnerZone: string,
  oppsAtNet: boolean,
  isServeTurn: boolean
): string => {
  if (isServeTurn && currentPartnerZone) {
    return currentPartnerZone;
  }

  const effectiveHitterZone = hitterRunZone || hitterFromZone || "B1";
  const hCol = effectiveHitterZone[0].toUpperCase();
  const hRow = parseInt(effectiveHitterZone[1], 10) || 1;

  let targetCol = "D";
  if (hCol === "D" || hCol === "E") targetCol = "B";
  else if (hCol === "A" || hCol === "B") targetCol = "D";
  else targetCol = hitter === "you" ? "D" : "B";

  const s = (chosenShot || "").toUpperCase();
  let targetRow = hRow >= 3 ? 3 : 1;

  if (["LOB", "CHIQUITA", "AUFSCHLAG", "VOLLEY", "BANDEJA", "VIBORA", "SMASH", "BLOCK"].includes(s)) {
    targetRow = 3;
  } else if (s === "BAJADA") {
    targetRow = oppsAtNet ? 1 : 3;
  } else if (s === "DRIVE") {
    targetRow = hRow >= 3 ? 3 : 1;
  }

  return `${targetCol}${targetRow}`;
};

// --- ROOKIE-HILFE 2: Geführte Schlag-Auswahl & Coach-Empfehlung (< 2000 TacScore) ---
const getRookieShotOptions = (
  hitFromZone: string,
  ballType: string,
  opp1Zone: string,
  opp2Zone: string,
  focusShot: string
): { shots: string[]; recommended: string[] } => {
  if (ballType === "PREPARE_SERVE") {
    return { shots: ["AUFSCHLAG"], recommended: ["AUFSCHLAG"] };
  }

  const row = parseInt(hitFromZone?.[1] || "1", 10);
  const o1Row = parseInt(opp1Zone?.[1] || "1", 10);
  const o2Row = parseInt(opp2Zone?.[1] || "1", 10);
  const oppsAtNet = o1Row >= 3 || o2Row >= 3;
  const incomingUpper = (ballType || "").toUpperCase();
  const isIncomingFast = ["SMASH", "VIBORA", "BAJADA"].includes(incomingUpper);

  let baseShots: string[] = [];
  let recommended: string[] = [];

  if (row <= 2) {
    if (isIncomingFast) {
      baseShots = ["LOB", "BLOCK", "DRIVE", "CHIQUITA"];
      recommended = ["BLOCK", "LOB"];
    } else {
      baseShots = ["LOB", "DRIVE", "CHIQUITA", "BAJADA"];
      recommended = oppsAtNet ? ["LOB", "CHIQUITA"] : ["DRIVE", "BAJADA"];
    }
  } else {
    baseShots = ["VOLLEY", "BANDEJA", "VIBORA", "SMASH", "LOB"];
    recommended = incomingUpper === "LOB" ? ["BANDEJA", "SMASH"] : ["VOLLEY", "VIBORA"];
  }

  if (focusShot && !baseShots.includes(focusShot)) {
    baseShots.push(focusShot);
  }

  return { shots: baseShots, recommended };
};

// --- HAPTICS: Kräftiger, synchroner Impuls bei Punktgewinn ---
const triggerPointWinHaptic = () => {
  if (localStorage.getItem("tacpadel_haptics") === "false") return;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate([120, 40, 180]);
    }
    if (Capacitor.isNativePlatform()) {
      Haptics.vibrate({ duration: 180 }).catch(() => {});
    }
  } catch (e) {}
};

type Stats = {
  winners: number;
  aces: number;
  unforcedErrors: number;
  totalShots: number;
  shotsPerfect: number;
  shotsSuccess: number;
  shotsRecovery: number;
  shotsError: number;
};

type MatchStatsState = { player: Stats; ai: Stats };

const createEmptyStats = (): Stats => ({
  winners: 0,
  aces: 0,
  unforcedErrors: 0,
  totalShots: 0,
  shotsPerfect: 0,
  shotsSuccess: 0,
  shotsRecovery: 0,
  shotsError: 0,
});

const createInitialStats = (): MatchStatsState => ({
  player: createEmptyStats(),
  ai: createEmptyStats(),
});

const MAX_PLAYER_STAMINA = 50;
const STAMINA_REGEN_BETWEEN_ROUNDS = 20;

const getAiMaxStamina = (score: number) => (score >= 4000 ? 60 : score < 2000 ? 35 : 50);

const getZoneDist = (z1: string, z2: string) => {
  if (!z1 || !z2) return 0;
  const c1 = ["A", "B", "C", "D", "E"].indexOf(z1[0]);
  const r1 = parseInt(z1[1]);
  const c2 = ["A", "B", "C", "D", "E"].indexOf(z2[0]);
  const r2 = parseInt(z2[1]);
  return Math.abs(c1 - c2) + Math.abs(r1 - r2);
};

const evalRunTactics = (shot: string, runZone: string, oppsAtNet: boolean = false) => {
  if (!shot || !runZone) return 0;
  const r = parseInt(runZone[1]);
  const s = shot.toUpperCase();

  if (["LOB", "CHIQUITA", "AUFSCHLAG", "SMASH", "VOLLEY", "BANDEJA", "VIBORA", "BLOCK"].includes(s)) {
    return r >= 3 ? 3 : 0;
  }

  if (s === "BAJADA") {
    return oppsAtNet ? (r <= 2 ? 3 : 0) : r >= 3 ? 3 : 0;
  }

  if (["DRIVE"].includes(s)) {
    return r <= 2 ? 3 : 0;
  }
  return 0;
};

// --- COACH-BEWERTUNG: Sprachunabhängige Auswertung pro eigenem Match-Zug ---
const evaluateMatchTurnForCoach = (params: {
  chosenShot: string;
  hitFromPos: string;
  targetPos: string;
  hitterRun: string;
  suppRun: string;
  oppsAtNet: boolean;
  isRuleError: boolean;
  isDugOut: boolean;
  isRookie: boolean;
  result: TurnResult;
}): {
  shotChoiceQuality: QualityLevel;
  placementQuality: QualityLevel;
  executionQuality: QualityLevel;
  positioningQuality: QualityLevel;
  isUnforcedError: boolean;
} => {
  const s = (params.chosenShot || "DRIVE").toUpperCase();
  const hCol = (params.hitFromPos?.[0] || "B").toUpperCase();
  const hRow = parseInt(params.hitFromPos?.[1] || "2", 10);
  const tCol = (params.targetPos?.[0] || "C").toUpperCase();
  const tRow = parseInt(params.targetPos?.[1] || "3", 10);

  const executionQuality: QualityLevel =
    params.result === "perfect"
      ? "perfect"
      : params.result === "success"
      ? "good"
      : params.result === "recovery"
      ? "wobble"
      : "error";

  let shotChoiceQuality: QualityLevel = params.result === "perfect" ? "perfect" : "good";

  if (params.isRuleError) {
    shotChoiceQuality = "error";
  } else if (["VOLLEY", "BLOCK", "SMASH"].includes(s) && hRow <= 2) {
    shotChoiceQuality = "error";
  } else if (["BANDEJA", "VIBORA"].includes(s) && (hRow <= 1 || hRow >= 4)) {
    shotChoiceQuality = "error";
  } else if (s === "BAJADA" && hRow >= 3) {
    shotChoiceQuality = "error";
  } else if (s === "DRIVE" && hRow >= 4) {
    shotChoiceQuality = "error";
  } else if (params.isDugOut) {
    shotChoiceQuality = "wobble";
  }

  let placementQuality: QualityLevel = params.result === "perfect" ? "perfect" : "good";

  if (params.isRuleError) {
    placementQuality = "error";
  } else {
    switch (s) {
      case "AUFSCHLAG": {
        const isCross =
          (["A", "B"].includes(hCol) && ["C", "D", "E"].includes(tCol)) ||
          (["D", "E"].includes(hCol) && ["A", "B", "C"].includes(tCol));
        if (!isCross || (tRow !== 2 && tRow !== 3)) placementQuality = "error";
        else if (tRow === 2 || ["A", "C", "E"].includes(tCol)) placementQuality = "good";
        else placementQuality = "perfect";
        break;
      }
      case "DRIVE":
      case "VOLLEY":
        if (tRow >= 4 && params.oppsAtNet) placementQuality = "error";
        break;
      case "BLOCK":
        if (tRow <= 1) placementQuality = "error";
        break;
      case "LOB":
        if (tRow >= 3) placementQuality = "error";
        else placementQuality = params.oppsAtNet ? "perfect" : "wobble";
        break;
      case "CHIQUITA":
        if (tRow <= 3 || (hRow >= 4 && params.oppsAtNet)) placementQuality = "error";
        else placementQuality = params.oppsAtNet ? "perfect" : "wobble";
        break;
      case "BAJADA":
        if (tRow >= 3) placementQuality = "error";
        else placementQuality = params.oppsAtNet ? "wobble" : "perfect";
        break;
      case "BANDEJA":
        if (tRow >= 4) placementQuality = "error";
        else placementQuality = "perfect";
        break;
      case "VIBORA":
        if (tRow >= 3) placementQuality = "error";
        else placementQuality = tCol === "C" ? "good" : "perfect";
        break;
      case "SMASH":
        if (tRow >= 4) placementQuality = "error";
        else placementQuality = "perfect";
        break;
    }
  }

  const hitterRunOk = evalRunTactics(s, params.hitterRun, params.oppsAtNet) > 0;
  const suppRunOk = params.isRookie
    ? true
    : evalRunTactics(s, params.suppRun, params.oppsAtNet) > 0;

  const positioningQuality: QualityLevel =
    hitterRunOk && suppRunOk
      ? "perfect"
      : hitterRunOk || suppRunOk
      ? "wobble"
      : "error";

  const isUnforcedError =
    params.result === "error_net" ||
    params.result === "error_out" ||
    params.result === "error_wall_direct";

  return {
    shotChoiceQuality,
    placementQuality,
    executionQuality,
    positioningQuality,
    isUnforcedError,
  };
};

const getContinueFee = (tourId: string, currentRound: number) => {
  const tour = ALL_TOURNAMENTS.find((t) => t.id === tourId);
  if (!tour || currentRound > 2) return null;

  const baseFee = tour.entryFee === 0 ? 50 : tour.entryFee;

  if (currentRound === 1) return baseFee;
  if (currentRound === 2) return baseFee * 2;

  return null;
};

export default function GameScreen() {
  const { lang, t } = useTranslation();
  const { entitlements } = useEntitlements();

  // --- ZENTRALES TIMEOUT-MANAGEMENT (verhindert Ghost-Overlays & Phantom-Sounds) ---
  const pendingTimeoutsRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const flashTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      pendingTimeoutsRef.current.delete(id);
      fn();
    }, ms);
    pendingTimeoutsRef.current.add(id);
    return id;
  }, []);

  const clearAllTimeouts = useCallback(() => {
    pendingTimeoutsRef.current.forEach((id) => clearTimeout(id));
    pendingTimeoutsRef.current.clear();
    if (flashTimeoutRef.current) {
      clearTimeout(flashTimeoutRef.current);
      flashTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearAllTimeouts();
    };
  }, [clearAllTimeouts]);

  // --- IPAD SPEZIAL-SKALIERUNG (Greift ausschließlich auf iPads) ---
  const [isIpadScreen, setIsIpadScreen] = useState<boolean>(() => detectIPadViewport());

  useEffect(() => {
    const handleResize = () => setIsIpadScreen(detectIPadViewport());
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const [playerScore, setPlayerScore] = useState<number>(0);
  const [aiScore, setAiScore] = useState<number>(0);
  const [gameOver, setGameOver] = useState<boolean>(false);
  const [showGameOverUI, setShowGameOverUI] = useState<boolean>(false);
  const [isMenuOpen, setIsMenuOpen] = useState<boolean>(true);

  const [isTourOpen, setIsTourOpen] = useState<boolean>(false);
  const [isShopOpen, setIsShopOpen] = useState<boolean>(false);

  // Share-Card & Store-Rating Modals
  const [sharePayload, setSharePayload] = useState<ShareCardPayload | null>(null);
  const [showRatingModal, setShowRatingModal] = useState<boolean>(false);

  // --- PLAYBOOK RALLY-REKORDER (Studio-Keyframes + parallele 3D-ReplaySteps) ---
  const rallyKeyframesRef = useRef<PlaybookKeyframe[]>([]);
  const rallyStepsRef = useRef<ReplayStep[]>([]);
  const [rallySaved, setRallySaved] = useState<boolean>(false);

  const [activeTournamentId, setActiveTournamentId] = useState<string | null>(null);
  const [activeTournamentRound, setActiveTournamentRound] = useState<number>(1);
  const [activeTournamentDifficulty, setActiveTournamentDifficulty] = useState<number>(0);

  // Synchrone Refs gegen Stale-Closures direkt beim Starten / Speichern von Turnier-Matches
  const activeTournamentIdRef = useRef<string | null>(null);
  const activeTournamentRoundRef = useRef<number>(1);
  const activeTournamentDifficultyRef = useRef<number>(0);
  useEffect(() => {
    activeTournamentIdRef.current = activeTournamentId;
    activeTournamentRoundRef.current = activeTournamentRound;
    activeTournamentDifficultyRef.current = activeTournamentDifficulty;
  }, [activeTournamentId, activeTournamentRound, activeTournamentDifficulty]);

  const [earnedTP, setEarnedTP] = useState<number>(0);
  const [earnedItemXp, setEarnedItemXp] = useState<number>(0);

  const [retryUsed, setRetryUsed] = useState<boolean>(false);
  const [isProcessingRetry, setIsProcessingRetry] = useState<boolean>(false);
  const [currentTacPoints, setCurrentTacPoints] = useState<number>(() =>
    parseInt(localStorage.getItem("tacpadel_tac_points") || "0", 10)
  );

  const [abandonWarning, setAbandonWarning] = useState<{
    action: "single" | "tour";
    tourParams?: { tourId: string; round: number; difficulty: number };
  } | null>(null);

  const [showTutorial, setShowTutorial] = useState(false);

  // --- AKTIVES LOADOUT & VISUELLES FEEDBACK FÜR AUSRÜSTUNGS-EFFEKT ---
  const [activeLoadout, setActiveLoadout] = useState(() => calculateLoadoutStats());
  const [activeGearBoostMsg, setActiveGearBoostMsg] = useState<string | null>(null);

  const refreshLoadoutAndPartner = (customPartnerId?: string | null) => {
    const freshLoadout = calculateLoadoutStats(customPartnerId || undefined);
    setActiveLoadout(freshLoadout);
    setPartnerName(resolvePartnerDisplayName(customPartnerId));
    setCurrentTacPoints(parseInt(localStorage.getItem("tacpadel_tac_points") || "0", 10));
    return freshLoadout;
  };

  useEffect(() => {
    const hasSeen = localStorage.getItem("tacpadel_hasSeenGameTutorial");
    if (!hasSeen) {
      setShowTutorial(true);
    }
  }, []);

  const handleTutorialComplete = () => {
    localStorage.setItem("tacpadel_hasSeenGameTutorial", "true");
    setShowTutorial(false);
  };

  const [activeAiProfile, setActiveAiProfile] = useState<AiProfile>(AI_PROFILES[0]);
  const activeAiProfileRef = useRef<AiProfile>(activeAiProfile);
  useEffect(() => {
    activeAiProfileRef.current = activeAiProfile;
  }, [activeAiProfile]);

  const [userTeamName, setUserTeamName] = useState<string>("Dein Team");
  const [partnerName, setPartnerName] = useState<string>(() => resolvePartnerDisplayName());
  const [playerName, setPlayerName] = useState<string>(() => t("home_you_tag"));

  const [userId, setUserId] = useState<string | null>(null);
  const userIdRef = useRef<string | null>(null);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  const [playIntro, setPlayIntro] = useState<boolean>(false);
  const [isIntroPlaying, setIsIntroPlaying] = useState<boolean>(false);
  const [isVisible, setIsVisible] = useState(!document.hidden);
  const isVisibleRef = useRef<boolean>(isVisible);
  useEffect(() => {
    isVisibleRef.current = isVisible;
  }, [isVisible]);

  const [tacScore, setTacScore] = useState<number>(3000);
  const [lastScoreChange, setLastScoreChange] = useState<number>(0);
  const [matchStats, setMatchStats] = useState<MatchStatsState>(() => createInitialStats());
  const [shotHistory, setShotHistory] = useState<string[]>([]);
  const [aiShotHistory, setAiShotHistory] = useState<string[]>([]);
  const [serveNumber, setServeNumber] = useState<1 | 2>(1);

  const currentTargetScore = activeTournamentId
    ? activeTournamentRound === 1
      ? 6
      : activeTournamentRound === 2
      ? 8
      : 10
    : 7;

  const currentMatchTitle = activeTournamentId
    ? activeTournamentRound === 3
      ? t("game_round_f")
      : activeTournamentRound === 2
      ? t("game_round_sf")
      : t("game_round_qf")
    : t("game_tiebreak");

  const [matchSeconds, setMatchSeconds] = useState<number>(0);
  const matchSecondsRef = useRef<number>(0);

  const formatMatchTime = (totalSeconds: number) => {
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  };

  useEffect(() => {
    if (
      gameOver ||
      isMenuOpen ||
      isTourOpen ||
      isShopOpen ||
      !isVisible ||
      showTutorial ||
      abandonWarning
    ) {
      return;
    }
    const interval = setInterval(() => {
      matchSecondsRef.current += 1;
    }, 1000);
    return () => clearInterval(interval);
  }, [gameOver, isMenuOpen, isTourOpen, isShopOpen, isVisible, showTutorial, abandonWarning]);

  const [staminaModeEnabled, setStaminaModeEnabled] = useState<boolean>(true);
  const [stamina, setStamina] = useState({
    you: MAX_PLAYER_STAMINA,
    partner: MAX_PLAYER_STAMINA,
    opp1: getAiMaxStamina(3000),
    opp2: getAiMaxStamina(3000),
  });
  const staminaRef = useRef(stamina);
  useEffect(() => {
    staminaRef.current = stamina;
  }, [stamina]);

  useEffect(() => {
    const savedStaminaSetting = localStorage.getItem("tacpadel_stamina");
    if (savedStaminaSetting === "false") {
      setStaminaModeEnabled(false);
    }
  }, []);

  const effectiveAiDifficulty = activeTournamentId
    ? (activeTournamentDifficulty > 0 ? activeTournamentDifficulty : tacScore) +
      (activeTournamentRound - 1) * 100
    : tacScore;

  const aiMaxStamina = Math.max(
    1,
    Math.floor(getAiMaxStamina(effectiveAiDifficulty) * activeAiProfile.staminaMult)
  );

  const isProfi =
    activeTournamentId !== null ? activeTournamentDifficulty >= 4000 : tacScore >= 4000;

  // --- ROOKIE-MODUS: Aktiv bis 1.999 TacScore (ab 2.000 TacScore alles wie gehabt) ---
  const isRookie = !isProfi && tacScore < 2000;

  const [showProfiBanner, setShowProfiBanner] = useState<boolean>(false);
  const [showRookieBanner, setShowRookieBanner] = useState<boolean>(false);

  const triggerProfiBanner = () => {
    const isProfiMatch =
      activeTournamentIdRef.current !== null
        ? activeTournamentDifficultyRef.current >= 4000
        : tacScore >= 4000;
    const isRookieMatch = !isProfiMatch && tacScore < 2000;

    if (isProfiMatch) {
      setShowProfiBanner(true);
      scheduleTimeout(() => setShowProfiBanner(false), 4000);
    } else if (isRookieMatch) {
      setShowRookieBanner(true);
      scheduleTimeout(() => setShowRookieBanner(false), 4000);
    }
  };

  const [showNameTags] = useState(() => {
    return localStorage.getItem("tacpadel_show_nametags") !== "false";
  });

  const bgmRef = useRef<HTMLAudioElement | null>(null);

  const playSfx = (soundId: string) => {
    if (localStorage.getItem("tacpadel_sound") !== "false") {
      soundManager.play(soundId);
    }
  };

  useEffect(() => {
    const fetchUserScore = async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (session?.user) {
          setUserId(session.user.id);
          userIdRef.current = session.user.id;

          const rawSave = localStorage.getItem("tacpadel_savegame");
          if (rawSave) {
            try {
              const parsedSave = JSON.parse(rawSave);
              if (parsedSave.userId !== session.user.id) {
                localStorage.removeItem("tacpadel_savegame");
              }
            } catch {
              localStorage.removeItem("tacpadel_savegame");
            }
          }

          const { data, error } = await supabase
            .from("user_stats")
            .select(
              "points, tac_points, team_name, partner_id, equipped_racket, equipped_shot, display_name"
            )
            .eq("id", session.user.id)
            .single();

          const defaultName =
            session.user.user_metadata?.display_name ||
            session.user.user_metadata?.full_name ||
            session.user.email?.split("@")[0] ||
            t("player_fallback");

          if (data && !error) {
            setTacScore(data.points);
            localStorage.setItem("tacpadel_score", data.points.toString());

            if (data.tac_points != null) {
              setCurrentTacPoints(data.tac_points);
              localStorage.setItem("tacpadel_tac_points", data.tac_points.toString());
            }

            if (data.display_name) setPlayerName(data.display_name);
            else setPlayerName(defaultName);

            if (data.team_name) setUserTeamName(data.team_name);
            if (data.partner_id) {
              localStorage.setItem("tacpadel_partner_id", data.partner_id);
            }
            if (data.equipped_racket) {
              localStorage.setItem("tacpadel_racket_id", data.equipped_racket);
            }
            if (data.equipped_shot) {
              localStorage.setItem("tacpadel_power_shot", normalizeShotId(data.equipped_shot));
            }
            refreshLoadoutAndPartner(data.partner_id);
            return;
          }
        } else {
          setUserId(null);
          userIdRef.current = null;
          setPlayerName(t("guest_name"));
          setUserTeamName(`Team ${t("guest_name")}`);
          refreshLoadoutAndPartner("partner_rookie");
          localStorage.removeItem("tacpadel_savegame");
          localStorage.removeItem("tacpadel_tour_stamina");
          localStorage.removeItem("tacpadel_score");
          localStorage.removeItem("tacpadel_tac_points");
          return;
        }
      } catch (err) {
        console.log("Konnte Daten nicht von Supabase laden, nutze lokalen Speicher.");
      }

      const saved = localStorage.getItem("tacpadel_score");
      if (saved) setTacScore(parseInt(saved, 10));
      refreshLoadoutAndPartner();
    };
    fetchUserScore();

    const clearGuestData = () => {
      if (!userIdRef.current) {
        localStorage.removeItem("tacpadel_savegame");
        localStorage.removeItem("tacpadel_tour_stamina");
        localStorage.removeItem("tacpadel_score");
        localStorage.removeItem("tacpadel_tac_points");
      }
    };

    window.addEventListener("beforeunload", clearGuestData);
    return () => {
      window.removeEventListener("beforeunload", clearGuestData);
      clearGuestData();
    };
  }, []);

  useEffect(() => {
    const handleVisibilityChange = () => setIsVisible(!document.hidden);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, []);

  useEffect(() => {
    bgmRef.current = new Audio("/sounds/background.mp3");
    bgmRef.current.loop = true;
    bgmRef.current.volume = 0.2;
    return () => {
      if (bgmRef.current) {
        bgmRef.current.pause();
        bgmRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (bgmRef.current) {
      const isMusicEnabled = localStorage.getItem("tacpadel_music") !== "false";
      if (!isMenuOpen && !gameOver && isMusicEnabled && isVisible && !showTutorial) {
        bgmRef.current.play().catch((e) => console.log("Browser blockiert Autoplay:", e));
      } else {
        bgmRef.current.pause();
        if (gameOver) bgmRef.current.currentTime = 0;
      }
    }
  }, [isMenuOpen, gameOver, isVisible, showTutorial]);

  const totalPoints = playerScore + aiScore;
  const { serverId } = getServerInfo(totalPoints);
  const isPlayerTeamServe = serverId === "you" || serverId === "partner";

  const [activeScenario, setActiveScenario] = useState<Scenario | null>(null);

  const [courtState, setCourtState] = useState({
    you: "B1",
    partner: "D4",
    opp1: "B1",
    opp2: "D1",
    ball: { side: "left" as "left" | "right", zone: "B1", type: "PREPARE_SERVE" },
  });
  const courtStateRef = useRef(courtState);
  useEffect(() => {
    courtStateRef.current = courtState;
  }, [courtState]);

  const [phase, setPhase] = useState<GamePhase>("player_planning");
  const phaseRef = useRef<GamePhase>(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const [aiTarget, setAiTarget] = useState<string>("B3");
  const aiTargetRef = useRef(aiTarget);
  useEffect(() => {
    aiTargetRef.current = aiTarget;
  }, [aiTarget]);

  const [aiHitterId, setAiHitterId] = useState<"opp1" | "opp2">("opp1");
  const [validInterceptZones, setValidInterceptZones] = useState<string[]>([]);
  const validInterceptZonesRef = useRef<string[]>([]);
  useEffect(() => {
    validInterceptZonesRef.current = validInterceptZones;
  }, [validInterceptZones]);

  // --- SCHEIBEN-SPERRE & DIFFERENZIERUNG (VOR vs. NACH DER SCHEIBE) ---
  const [hasGlassLock, setHasGlassLock] = useState<boolean>(false);
  const hasGlassLockRef = useRef<boolean>(false);
  const [postGlassZones, setPostGlassZones] = useState<string[]>([]);
  const postGlassZonesRef = useRef<string[]>([]);
  const [lastBallContactType, setLastBallContactType] = useState<
    "before_glass" | "after_glass" | null
  >(null);
  const lastInterceptContextRef = useRef<{
    isAfterGlass: boolean;
    isVolley: boolean;
    hitHeight: number;
  } | null>(null);

  const [aiTrajectory, setAiTrajectory] = useState({
    impactZone: "B3",
    reboundZone: null as string | null,
    isWallHit: false,
  });
  const aiTrajectoryRef = useRef(aiTrajectory);
  useEffect(() => {
    aiTrajectoryRef.current = aiTrajectory;
  }, [aiTrajectory]);

  const [catchStatus, setCatchStatus] = useState<
    "ok" | "missed_time" | "wrong_zone" | "smash_over_head"
  >("ok");
  const [timerDuration, setTimerDuration] = useState<number>(5000);
  const progressBarRef = useRef<HTMLDivElement>(null);

  const [activeChar, setActiveChar] = useState<"you" | "partner">("you");
  const [hitterId, setHitterId] = useState<"you" | "partner">("you");

  const [commands, setCommands] = useState<{ you: Command; partner: Command }>({
    you: { run: null, shot: null, target: null },
    partner: { run: null, shot: null, target: null },
  });
  const commandsRef = useRef(commands);
  useEffect(() => {
    commandsRef.current = commands;
  }, [commands]);

  // 🟢 ROOKIE-HILFE: Provisorisches Schlagziel "C3" setzen, damit der Flugbogen sofort sichtbar ist
  useEffect(() => {
    if (isRookie && phase === "player_planning") {
      setCommands((prev) => {
        if (prev[hitterId].target) return prev;
        return {
          ...prev,
          [hitterId]: {
            ...prev[hitterId],
            target: "C3",
          },
        };
      });
    }
  }, [isRookie, phase, hitterId]);

  const [turnResult, setTurnResult] = useState<TurnResult>(null);
  const [turnTitle, setTurnTitle] = useState<string>("");
  const [turnMessage, setTurnMessage] = useState<string>("");

  const turnResultRef = useRef(turnResult);
  const turnTitleRef = useRef(turnTitle);
  useEffect(() => {
    turnResultRef.current = turnResult;
    turnTitleRef.current = turnTitle;
  }, [turnResult, turnTitle]);

  const [showResultOverlay, setShowResultOverlay] = useState<boolean>(false);
  const [isShotModalOpen, setIsShotModalOpen] = useState<boolean>(false);
  const [lastShotQuality, setLastShotQuality] = useState<TurnResult>(null);

  const [showExplanations, setShowExplanations] = useState<boolean>(true);

  useEffect(() => {
    const saved = localStorage.getItem("tacpadel_show_explanations");
    if (saved === "false") setShowExplanations(false);
  }, []);

  const [flashMsg, setFlashMsg] = useState<{ text: string; color: string } | null>(null);

  const showFlash = (text: string, color: string = "text-white", duration: number = 2000) => {
    if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current);

    setFlashMsg({ text, color });

    flashTimeoutRef.current = setTimeout(() => {
      setFlashMsg(null);
      flashTimeoutRef.current = null;
    }, duration);
  };

  const abortMatchAndPenalize = async () => {
    clearAllTimeouts();
    const savedData = localStorage.getItem("tacpadel_savegame");
    if (!savedData) return;

    const parsed = JSON.parse(savedData);
    const tId = parsed.tournamentId;
    const scoreChange = -50;
    const finalScore = Math.max(0, tacScore + scoreChange);

    setTacScore(finalScore);
    if (userIdRef.current) {
      localStorage.setItem("tacpadel_score", finalScore.toString());
    }
    setLastScoreChange(scoreChange);

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (session?.user) {
        await supabase.from("user_stats").update({ points: finalScore }).eq("id", session.user.id);

        await supabase.from("match_history").insert({
          user_id: session.user.id,
          points: finalScore,
          result: "loss",
          match_type: tId ? "tournament" : "single",
          duration_seconds: parsed.matchSeconds || 0,
        });

        if (tId) {
          await supabase
            .from("tour_progress")
            .update({ status: "eliminated" })
            .eq("user_id", session.user.id)
            .eq("tournament_id", tId);

          const savedTourStamina = JSON.parse(
            localStorage.getItem("tacpadel_tour_stamina") || "{}"
          );
          if (savedTourStamina[tId]) {
            delete savedTourStamina[tId];
            localStorage.setItem("tacpadel_tour_stamina", JSON.stringify(savedTourStamina));
          }
        }
      }
    } catch (err) {
      console.error("Fehler beim Abbrechen des Matches:", err);
    }

    localStorage.removeItem("tacpadel_savegame");
  };

  const hasOwnSavegame = () => {
    if (!userIdRef.current) return false;
    const raw = localStorage.getItem("tacpadel_savegame");
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      return parsed.userId === userIdRef.current;
    } catch {
      return false;
    }
  };

  const attemptStartNewGame = () => {
    if (hasOwnSavegame()) {
      setAbandonWarning({ action: "single" });
    } else {
      localStorage.removeItem("tacpadel_savegame");
      setIsMenuOpen(false);
      startNewGame();
    }
  };

  const attemptStartTournamentMatch = (tourId: string, round: number, difficulty: number = 0) => {
    if (hasOwnSavegame()) {
      setAbandonWarning({ action: "tour", tourParams: { tourId, round, difficulty } });
    } else {
      localStorage.removeItem("tacpadel_savegame");
      handleStartTournamentMatch(tourId, round, difficulty);
    }
  };

  const confirmAbandon = async () => {
    await abortMatchAndPenalize();

    if (abandonWarning?.action === "single") {
      setIsMenuOpen(false);
      startNewGame();
    } else if (abandonWarning?.action === "tour" && abandonWarning.tourParams) {
      const { tourId, round, difficulty } = abandonWarning.tourParams;
      handleStartTournamentMatch(tourId, round, difficulty);
    }
    setAbandonWarning(null);
  };

  const loadGame = () => {
    if (!userIdRef.current) {
      localStorage.removeItem("tacpadel_savegame");
      return false;
    }

    const savedData = localStorage.getItem("tacpadel_savegame");
    if (savedData) {
      clearAllTimeouts();
      setFlashMsg(null);
      setIsShotModalOpen(false);
      setActiveGearBoostMsg(null);

      const parsed = JSON.parse(savedData);

      if (parsed.userId !== userIdRef.current) {
        localStorage.removeItem("tacpadel_savegame");
        return false;
      }

      refreshLoadoutAndPartner();
      rallyKeyframesRef.current = [];
      rallyStepsRef.current = [];
      setRallySaved(false);

      const loadedTourId = parsed.tournamentId || null;
      const loadedTourRound = Number(parsed.tournamentRound) || 1;
      const loadedTourDiff = Number(parsed.tournamentDifficulty) || 0;

      activeTournamentIdRef.current = loadedTourId;
      activeTournamentRoundRef.current = loadedTourRound;
      activeTournamentDifficultyRef.current = loadedTourDiff;
      setActiveTournamentId(loadedTourId);
      setActiveTournamentRound(loadedTourRound);
      setActiveTournamentDifficulty(loadedTourDiff);

      if (parsed.activeAiProfile) {
        activeAiProfileRef.current = parsed.activeAiProfile;
        setActiveAiProfile(parsed.activeAiProfile);
      }

      setPlayerScore(parsed.playerScore);
      setAiScore(parsed.aiScore);
      setCourtState(parsed.courtState);
      setPhase(parsed.phase || "player_planning");

      if (parsed.matchStats) {
        setMatchStats({
          player: { ...createEmptyStats(), ...parsed.matchStats.player },
          ai: { ...createEmptyStats(), ...parsed.matchStats.ai },
        });
      }

      const loadedSeconds = Number(parsed.matchSeconds) || 0;
      matchSecondsRef.current = loadedSeconds;
      setMatchSeconds(loadedSeconds);

      if (staminaModeEnabled) {
        if (parsed.stamina) setStamina(parsed.stamina);
        else {
          const loadedProfile: AiProfile = parsed.activeAiProfile || activeAiProfileRef.current;
          const aiScoreBase = loadedTourId
            ? (loadedTourDiff > 0 ? loadedTourDiff : tacScore) + (loadedTourRound - 1) * 100
            : tacScore;
          const maxAi = Math.floor(getAiMaxStamina(aiScoreBase) * loadedProfile.staminaMult);
          setStamina({
            you: MAX_PLAYER_STAMINA,
            partner: MAX_PLAYER_STAMINA,
            opp1: maxAi,
            opp2: maxAi,
          });
        }
      }

      const total = parsed.playerScore + parsed.aiScore;
      const { serverId: loadedServerId, isRightCourt } = getServerInfo(total);
      let receiverId = "you";
      if (loadedServerId === "opp1" || loadedServerId === "opp2") {
        receiverId = isRightCourt ? "partner" : "you";
      }

      const initialHitter =
        loadedServerId === "you" || loadedServerId === "partner" ? loadedServerId : receiverId;
      const isOurServe =
        parsed.courtState.ball.type === "PREPARE_SERVE" &&
        (loadedServerId === "you" || loadedServerId === "partner");
      resetSelections(initialHitter as "you" | "partner", isOurServe);

      setGameOver(false);
      setShowGameOverUI(false);
      setShowResultOverlay(false);

      setPlayIntro(false);
      setIsIntroPlaying(false);
      triggerProfiBanner();

      return true;
    }
    return false;
  };

  const handleStartTournamentMatch = (
    tourId: string,
    round: number,
    difficulty: number = 0,
    isRematch: boolean = false
  ) => {
    clearAllTimeouts();
    setFlashMsg(null);
    setIsShotModalOpen(false);
    setShowResultOverlay(false);
    setActiveGearBoostMsg(null);

    refreshLoadoutAndPartner();
    setIsTourOpen(false);
    setIsMenuOpen(false);

    const safeRound = Number(round) || 1;
    const safeDifficulty = Number(difficulty) || 0;
    activeTournamentIdRef.current = tourId;
    activeTournamentRoundRef.current = safeRound;
    activeTournamentDifficultyRef.current = safeDifficulty;

    setActiveTournamentId(tourId);
    setActiveTournamentRound(safeRound);
    setActiveTournamentDifficulty(safeDifficulty);

    const selectedProfile = isRematch
      ? activeAiProfileRef.current
      : AI_PROFILES[Math.floor(Math.random() * AI_PROFILES.length)];
    activeAiProfileRef.current = selectedProfile;
    setActiveAiProfile(selectedProfile);

    const freshStats = createInitialStats();
    setPlayerScore(0);
    setAiScore(0);
    matchSecondsRef.current = 0;
    setMatchSeconds(0);
    setGameOver(false);
    setShowGameOverUI(false);
    setMatchStats(freshStats);
    setAiShotHistory([]);
    setEarnedTP(0);
    setEarnedItemXp(0);
    rallyKeyframesRef.current = [];
    rallyStepsRef.current = [];
    setRallySaved(false);

    if (isRematch) {
      setRetryUsed(true);
    } else {
      (async () => {
        try {
          const {
            data: { session },
          } = await supabase.auth.getSession();
          if (session?.user && tourId) {
            const { data } = await supabase
              .from("tour_progress")
              .select("retry_used")
              .eq("user_id", session.user.id)
              .eq("tournament_id", tourId)
              .single();
            if (data) {
              setRetryUsed(Boolean(data.retry_used));
            } else {
              setRetryUsed(false);
            }
          } else {
            setRetryUsed(false);
          }
        } catch {
          setRetryUsed(false);
        }
      })();
    }

    const baseDifficulty = safeDifficulty > 0 ? safeDifficulty : tacScore;
    const roundDifficultyBonus = (safeRound - 1) * 100;
    const aiTargetScore = baseDifficulty + roundDifficultyBonus;

    if (staminaModeEnabled) {
      let startYou = MAX_PLAYER_STAMINA;
      let startPartner = MAX_PLAYER_STAMINA;

      if (safeRound > 1) {
        const savedTourStamina = JSON.parse(localStorage.getItem("tacpadel_tour_stamina") || "{}");
        const prevStamina = savedTourStamina[tourId];

        if (prevStamina) {
          startYou = Math.min(MAX_PLAYER_STAMINA, prevStamina.you + STAMINA_REGEN_BETWEEN_ROUNDS);
          startPartner = Math.min(
            MAX_PLAYER_STAMINA,
            prevStamina.partner + STAMINA_REGEN_BETWEEN_ROUNDS
          );
        }
      } else {
        const savedTourStamina = JSON.parse(localStorage.getItem("tacpadel_tour_stamina") || "{}");
        delete savedTourStamina[tourId];
        localStorage.setItem("tacpadel_tour_stamina", JSON.stringify(savedTourStamina));
      }

      const startAiStamina = Math.floor(
        getAiMaxStamina(aiTargetScore) * selectedProfile.staminaMult
      );
      const nextStamina = {
        you: startYou,
        partner: startPartner,
        opp1: startAiStamina,
        opp2: startAiStamina,
      };
      staminaRef.current = nextStamina;
      setStamina(nextStamina);
    }

    resetForNextPoint(0, 0, 0, freshStats, true, false, selectedProfile);

    setPlayIntro(true);
    setIsIntroPlaying(true);

    let roundName = t("game_round_qf");
    if (safeRound === 2) roundName = t("game_round_sf");
    if (safeRound === 3) roundName = t("game_round_f");

    if (safeRound > 1 && staminaModeEnabled) {
      showFlash(
        `🏆 ${roundName} ${t("game_round_started")} ${t("game_stamina_regen_info")}`,
        "text-amber-400",
        3500
      );
    } else {
      showFlash(`🏆 ${roundName} ${t("game_round_started")}`, "text-orange-400", 3500);
    }

    scheduleTimeout(() => {
      const styleText =
        selectedProfile.style === "aggressive"
          ? t("game_style_aggressive")
          : selectedProfile.style === "defensive"
          ? t("game_style_defensive")
          : t("game_style_balanced");
      showFlash(
        `${t("game_opponent")}: ${selectedProfile.teamName} (${styleText})`,
        "text-cyan-400",
        4000
      );
    }, 3600);
  };

  const startNewGame = () => {
    clearAllTimeouts();
    setFlashMsg(null);
    setIsShotModalOpen(false);
    setShowResultOverlay(false);
    setActiveGearBoostMsg(null);

    refreshLoadoutAndPartner();
    activeTournamentIdRef.current = null;
    activeTournamentRoundRef.current = 1;
    activeTournamentDifficultyRef.current = 0;

    setActiveTournamentId(null);
    setActiveTournamentRound(1);
    setActiveTournamentDifficulty(0);

    const randomProfile = AI_PROFILES[Math.floor(Math.random() * AI_PROFILES.length)];
    activeAiProfileRef.current = randomProfile;
    setActiveAiProfile(randomProfile);

    const freshStats = createInitialStats();
    setPlayerScore(0);
    setAiScore(0);
    matchSecondsRef.current = 0;
    setMatchSeconds(0);
    setGameOver(false);
    setShowGameOverUI(false);
    setEarnedTP(0);
    setEarnedItemXp(0);
    rallyKeyframesRef.current = [];
    rallyStepsRef.current = [];
    setRallySaved(false);

    setMatchStats(freshStats);
    setAiShotHistory([]);

    if (staminaModeEnabled) {
      const startAiStamina = Math.floor(getAiMaxStamina(tacScore) * randomProfile.staminaMult);
      const nextStamina = {
        you: MAX_PLAYER_STAMINA,
        partner: MAX_PLAYER_STAMINA,
        opp1: startAiStamina,
        opp2: startAiStamina,
      };
      staminaRef.current = nextStamina;
      setStamina(nextStamina);
    }

    resetForNextPoint(0, 0, 0, freshStats, true, false, randomProfile);

    setPlayIntro(true);
    setIsIntroPlaying(true);

    scheduleTimeout(() => {
      const styleText =
        randomProfile.style === "aggressive"
          ? t("game_style_aggressive")
          : randomProfile.style === "defensive"
          ? t("game_style_defensive")
          : t("game_style_balanced");
      showFlash(
        `${t("game_opponent")}: ${randomProfile.teamName} (${styleText})`,
        "text-cyan-400",
        4000
      );
    }, 3500);
  };

  useEffect(() => {
    let tTimer: ReturnType<typeof setTimeout>;

    if (phase === "ai_prepare" && !isIntroPlaying) {
      const isAiServing = courtState.ball.type === "PREPARE_SERVE";
      const delay = isAiServing ? 2800 : 1500;

      tTimer = setTimeout(() => {
        const currentLoadout = calculateLoadoutStats();
        setActiveLoadout(currentLoadout);

        let currentAiHitter: "opp1" | "opp2" = "opp1";
        const { isRightCourt } = getServerInfo(totalPoints);
        const ballLandedAt = courtState.ball.zone;

        if (isAiServing) {
          currentAiHitter = serverId as "opp1" | "opp2";
        } else if (courtState.ball.type === "AUFSCHLAG") {
          currentAiHitter = isRightCourt ? "opp1" : "opp2";
        } else {
          const bCol = ballLandedAt[0];
          if (bCol === "A" || bCol === "B") currentAiHitter = "opp1";
          else if (bCol === "D" || bCol === "E") currentAiHitter = "opp2";
          else {
            const getRowIdx = (pos: string) => parseInt(pos[1]);
            const dist1 = Math.abs(getRowIdx(courtState.opp1) - getRowIdx(ballLandedAt));
            const dist2 = Math.abs(getRowIdx(courtState.opp2) - getRowIdx(ballLandedAt));
            if (dist1 < dist2) currentAiHitter = "opp1";
            else if (dist2 < dist1) currentAiHitter = "opp2";
            else currentAiHitter = "opp1";
          }
        }

        const brain = calculateSmartAITurn(
          ballLandedAt,
          courtState.you,
          courtState.partner,
          isAiServing,
          lastShotQuality,
          effectiveAiDifficulty,
          courtState.ball.type,
          aiShotHistory,
          serveNumber,
          staminaRef.current.you,
          staminaRef.current.partner,
          activeAiProfile.style
        );

        setAiShotHistory((prev) => [brain.shot, ...prev].slice(0, 3));

        let finalAiResult = brain.aiResult as TurnResult;
        let finalAiTitle = brain.aiTitle;
        let finalAiMessage = brain.aiMessage;

        if (staminaModeEnabled) {
          const currentAiStamina = staminaRef.current[currentAiHitter];
          if (currentAiStamina <= 0) {
            const aiName = currentAiHitter === "opp1" ? activeAiProfile.p1 : activeAiProfile.p2;
            if (finalAiResult === "perfect") {
              finalAiResult = "success";
            } else if (finalAiResult === "success") {
              finalAiResult = "recovery";
            } else if (
              finalAiResult === "recovery" ||
              (finalAiResult && !finalAiResult.startsWith("error"))
            ) {
              finalAiResult = "error_net";
              finalAiTitle = `🤖 ${aiName} ${t("game_ai_exhausted_title")}`;
              finalAiMessage = `${aiName} ${t("game_ai_exhausted_msg")}`;
            }
          }
        }

        // =========================================================================
        // 🛡️ CLUTCH DEFENSE-SAVE: Chance, einen verbleibenden KI-Winner per Reflex zu retten
        // =========================================================================
        const defSaveChance = Math.max(0, currentLoadout.matchModifiers.defenseSaveBonus * 0.5);
        if (finalAiResult === "perfect" && defSaveChance > 0 && Math.random() < defSaveChance) {
          finalAiResult = "success";
          finalAiTitle = `${t("game_reflex_save_title")} (${partnerName.toUpperCase()})!`;
          finalAiMessage = `${t("game_reflex_save_msg_1")} (${currentLoadout.stats.defense} DEF): ${partnerName} ${t("game_reflex_save_msg_2")}`;
          setActiveGearBoostMsg(`🛡️ DEFENSE SAVE (${currentLoadout.stats.defense} DEF)`);
        }

        const aiShotUpper = (brain.shot || "").toUpperCase();
        if (
          ["SMASH", "VIBORA", "BAJADA", "VOLLEY"].includes(aiShotUpper) ||
          finalAiResult === "perfect"
        ) {
          playSfx("hit_smash");
        } else if (["LOB", "BLOCK", "CHIQUITA"].includes(aiShotUpper)) {
          playSfx("hit_soft");
        } else {
          playSfx("hit_hard");
        }

        scheduleTimeout(() => {
          if (finalAiResult === "perfect") {
            playSfx("hit_smash");
            playSfx("crowd_gasp");
          } else if (finalAiResult === "error_net") {
            playSfx("error_net");
            playSfx("crowd_cheer");
          } else if (finalAiResult === "error_wall_direct" || finalAiResult === "error_out") {
            playSfx("bounce_glass");
            playSfx("crowd_cheer");
          } else if (brain.isWallHit) {
            playSfx("bounce_glass");
          }
        }, 450);

        setMatchStats((prev) => {
          const newAiStats = { ...prev.ai };
          newAiStats.totalShots += 1;
          if (finalAiResult === "perfect") newAiStats.shotsPerfect += 1;
          else if (finalAiResult === "recovery") newAiStats.shotsRecovery += 1;
          else if (finalAiResult?.startsWith("error")) newAiStats.shotsError += 1;
          else newAiStats.shotsSuccess += 1;
          return { ...prev, ai: newAiStats };
        });

        setAiHitterId(currentAiHitter);
        setValidInterceptZones(brain.interceptZones);
        setAiTarget(brain.target);

        // Scheiben-Sperre für den neuen Gegnerball sauber zurücksetzen
        hasGlassLockRef.current = false;
        setHasGlassLock(false);
        postGlassZonesRef.current = [];
        setPostGlassZones([]);

        const aiOutcome: MatchOutcome =
          finalAiResult === "perfect"
            ? "winner"
            : finalAiResult && finalAiResult.startsWith("error")
            ? "error"
            : "playable";

        const physicsFlightMs = getMatchFlightDurationMs({
          startSide: "right",
          startZone: ballLandedAt,
          targetZone: brain.target,
          shotType: brain.shot || "DRIVE",
          outcome: aiOutcome,
        });

        const LAUNCH_DELAY_MS = 280;
        let calcDuration = Math.round(physicsFlightMs * 2.0) + LAUNCH_DELAY_MS;

        if (
          activeAiProfile.style === "aggressive" &&
          finalAiResult !== "error_net" &&
          finalAiResult !== "error_out"
        ) {
          calcDuration = Math.round(calcDuration * 0.88);
        }
        if (
          activeAiProfile.style === "defensive" &&
          finalAiResult !== "error_net" &&
          finalAiResult !== "error_out"
        ) {
          calcDuration = Math.round(calcDuration * 1.12);
        }

        if (
          finalAiResult === "error_net" ||
          finalAiResult === "error_wall_direct" ||
          finalAiResult === "error_out"
        ) {
          calcDuration = 2500;
        } else if (finalAiResult === "perfect") {
          calcDuration = Math.max(2300, Math.round(physicsFlightMs * 1.15) + LAUNCH_DELAY_MS);
        } else {
          calcDuration = Math.max(calcDuration, physicsFlightMs + LAUNCH_DELAY_MS + 1200, 5400);
        }

        // ⚡ AGILITY-MODIFIKATOR: Gibt dir bis zu +12% mehr Reaktionszeit beim Timer
        const agilityTimeBonus =
          1 + Math.max(-0.04, Math.min(0.12, (currentLoadout.stats.agility - 50) * 0.008));
        if (finalAiResult !== "perfect" && !finalAiResult?.startsWith("error")) {
          calcDuration = Math.round(calcDuration * agilityTimeBonus);
        }

        // 🟢 ROOKIE-HILFE 3: +25% Reaktionszeit & automatische Vorauswahl des passenden Verteidigers
        if (isRookie && finalAiResult !== "perfect" && !finalAiResult?.startsWith("error")) {
          calcDuration = Math.round(calcDuration * 1.25);

          let suggestedDefender: "you" | "partner" = "you";
          if (isAiServing) {
            suggestedDefender = isRightCourt ? "partner" : "you";
          } else {
            const targetZ = brain.reboundZone || brain.target || "B1";
            const tCol = targetZ[0].toUpperCase();
            if (tCol === "D" || tCol === "E") suggestedDefender = "partner";
            else if (tCol === "A" || tCol === "B") suggestedDefender = "you";
            else {
              const dYou = getZoneDist(courtState.you, targetZ);
              const dPartner = getZoneDist(courtState.partner, targetZ);
              suggestedDefender = dPartner < dYou ? "partner" : "you";
            }
          }
          setActiveChar(suggestedDefender);
        }

        if (staminaModeEnabled && (staminaRef.current.you <= 0 || staminaRef.current.partner <= 0)) {
          if (finalAiResult !== "perfect" && !finalAiResult?.startsWith("error")) {
            calcDuration = Math.max(
              physicsFlightMs + LAUNCH_DELAY_MS,
              Math.round(calcDuration * 0.72)
            );
          }
        }

        setTimerDuration(calcDuration);

        setAiTrajectory({
          impactZone: brain.target,
          reboundZone: brain.reboundZone,
          isWallHit: brain.isWallHit,
        });

        let fColor = "text-red-400";
        if (finalAiResult?.startsWith("error")) fColor = "text-emerald-400";
        else if (finalAiResult === "recovery") fColor = "text-amber-400";
        else if (finalAiResult === "perfect") fColor = "text-red-600";
        else if (finalAiTitle.includes("REFLEX") || finalAiTitle.includes("SALVADA"))
          fColor = "text-cyan-400";

        showFlash(finalAiTitle, fColor, calcDuration + 800);

        let nextOpp1 = courtState.opp1;
        let nextOpp2 = courtState.opp2;

        if (isAiServing) {
          if (currentAiHitter === "opp1") nextOpp1 = "B4";
          else nextOpp2 = "D4";
        } else {
          if (currentAiHitter === "opp1") nextOpp1 = ballLandedAt;
          else nextOpp2 = ballLandedAt;

          const pId = currentAiHitter === "opp1" ? "opp2" : "opp1";
          let pTarget = brain.opp2Target || "C2";
          const targetRow = pTarget[1];
          const hitterCol = ballLandedAt[0];

          if (hitterCol === "A" || hitterCol === "B") pTarget = "D" + targetRow;
          else if (hitterCol === "D" || hitterCol === "E") pTarget = "B" + targetRow;
          else pTarget = pId === "opp1" ? "B" + targetRow : "D" + targetRow;

          if (pId === "opp1") nextOpp1 = pTarget;
          else nextOpp2 = pTarget;
        }

        // 📘 Rally-Rekorder: KI-Zug als Schritt fürs Playbook Studio mitschneiden
        const aiStartItems = buildBoardItemsFromCourt(
          courtState.you,
          courtState.partner,
          courtState.opp1,
          courtState.opp2,
          ballLandedAt,
          "right"
        );
        const aiStepDrawings: PlaybookStudioDrawing[] = [];
        const ballStartPt = zoneToBoardCoords(ballLandedAt, "right");
        const aiDestZone = brain.reboundZone || brain.target || "C2";
        const ballEndPt =
          finalAiResult === "error_net"
            ? {
                x: BOARD_V_WIDTH / 2 + 8,
                y: Math.round((ballStartPt.y + zoneToBoardCoords(aiDestZone, "left").y) / 2),
              }
            : zoneToBoardCoords(aiDestZone, "left");

        aiStepDrawings.push({
          id: `draw-ai-ball-${Date.now()}`,
          type: resolveBallArrowType(brain.shot, brain.isWallHit, finalAiResult),
          x1: ballStartPt.x,
          y1: ballStartPt.y,
          x2: ballEndPt.x,
          y2: ballEndPt.y,
          linkedItemId: "ball",
        });

        if (nextOpp1 !== courtState.opp1) {
          const fromO1 = zoneToBoardCoords(courtState.opp1, "right");
          const toO1 = zoneToBoardCoords(nextOpp1, "right");
          aiStepDrawings.push({
            id: `draw-o1-${Date.now()}`,
            type: "arrow_run",
            x1: fromO1.x,
            y1: fromO1.y,
            x2: toO1.x,
            y2: toO1.y,
            linkedItemId: "b1",
          });
        }
        if (nextOpp2 !== courtState.opp2) {
          const fromO2 = zoneToBoardCoords(courtState.opp2, "right");
          const toO2 = zoneToBoardCoords(nextOpp2, "right");
          aiStepDrawings.push({
            id: `draw-o2-${Date.now()}`,
            type: "arrow_run",
            x1: fromO2.x,
            y1: fromO2.y,
            x2: toO2.x,
            y2: toO2.y,
            linkedItemId: "b2",
          });
        }

        rallyKeyframesRef.current.push({
          id: `kf-ai-${Date.now()}-${rallyKeyframesRef.current.length}`,
          items: aiStartItems,
          drawings: aiStepDrawings,
        });

        // 🎬 Paralleler Zonen-Rekorder für animierte 3D-Replays
        rallyStepsRef.current.push({
          actor: currentAiHitter,
          shot: brain.shot || "DRIVE",
          fromZone: ballLandedAt,
          toZone: aiDestZone,
          ballSideBefore: "right",
          ballSideAfter: "left",
          youBefore: courtState.you,
          partnerBefore: courtState.partner,
          opp1Before: courtState.opp1,
          opp2Before: courtState.opp2,
          youAfter: courtState.you,
          partnerAfter: courtState.partner,
          opp1After: nextOpp1,
          opp2After: nextOpp2,
        });

        setCourtState((prev) => {
          const nextState = {
            ...prev,
            opp1: nextOpp1,
            opp2: nextOpp2,
            ball: { side: "right" as const, zone: ballLandedAt, type: brain.shot },
          };

          if (!isAiServing && staminaModeEnabled) {
            const opp1Dist = getZoneDist(prev.opp1, nextOpp1);
            const opp2Dist = getZoneDist(prev.opp2, nextOpp2);
            setStamina((s) => ({
              ...s,
              opp1: Math.max(0, s.opp1 - opp1Dist + (opp1Dist > 0 ? 1 : 0)),
              opp2: Math.max(0, s.opp2 - opp2Dist + (opp2Dist > 0 ? 1 : 0)),
            }));
          }

          return nextState;
        });

        const isAiWinnerOrError =
          finalAiResult === "perfect" || (finalAiResult && finalAiResult.startsWith("error"));
        if (isAiWinnerOrError) {
          setTurnResult(finalAiResult as TurnResult);
          setTurnTitle(finalAiTitle);
          setTurnMessage(finalAiMessage);

          setPhase("player_animating");
          scheduleTimeout(() => {
            setShowResultOverlay(true);
          }, calcDuration + 400);
          return;
        }

        setTurnResult(null);
        setLastShotQuality(finalAiResult as TurnResult);

        if (progressBarRef.current) {
          progressBarRef.current.style.width = "100%";
          progressBarRef.current.className = "h-full bg-emerald-500";
        }

        setCatchStatus("ok");
        setPhase("timer_running");
      }, delay);
    }
    return () => clearTimeout(tTimer);
  }, [
    phase,
    courtState.ball.zone,
    courtState.you,
    courtState.partner,
    courtState.opp1,
    courtState.opp2,
    serverId,
    lastShotQuality,
    totalPoints,
    isIntroPlaying,
    staminaModeEnabled,
    effectiveAiDifficulty,
    activeAiProfile,
    partnerName,
    isRookie,
    scheduleTimeout,
  ]);

  const interceptResolvedRef = useRef<boolean>(false);
  const finishInterceptRef = useRef<(interceptOverride?: BallInterceptPayload) => void>(() => {});

  const finishInterceptPhase = (interceptOverride?: BallInterceptPayload) => {
    if (interceptResolvedRef.current) return;
    interceptResolvedRef.current = true;

    if (
      turnResultRef.current === "perfect" ||
      (turnResultRef.current && turnResultRef.current.startsWith("error"))
    ) {
      setPhase("player_animating");
      scheduleTimeout(() => setShowResultOverlay(true), 1200);
      return;
    }

    const currentYouPos = courtStateRef.current.you;
    const currentPartnerPos = courtStateRef.current.partner;

    const interceptYouRun = commandsRef.current.you.run || currentYouPos;
    const interceptPartnerRun = commandsRef.current.partner.run || currentPartnerPos;

    // 📘 Rally-Rekorder: Spieler-Laufwege während des KI-Balls am letzten KI-Schritt ergänzen
    const lastRallyFrame = rallyKeyframesRef.current[rallyKeyframesRef.current.length - 1];
    if (lastRallyFrame) {
      if (interceptYouRun !== currentYouPos) {
        const fromY = zoneToBoardCoords(currentYouPos, "left");
        const toY = zoneToBoardCoords(interceptYouRun, "left");
        lastRallyFrame.drawings = [
          ...lastRallyFrame.drawings.filter(
            (d) => !(d.type === "arrow_run" && d.linkedItemId === "a1")
          ),
          {
            id: `draw-a1-int-${Date.now()}`,
            type: "arrow_run",
            x1: fromY.x,
            y1: fromY.y,
            x2: toY.x,
            y2: toY.y,
            linkedItemId: "a1",
          },
        ];
      }
      if (interceptPartnerRun !== currentPartnerPos) {
        const fromP = zoneToBoardCoords(currentPartnerPos, "left");
        const toP = zoneToBoardCoords(interceptPartnerRun, "left");
        lastRallyFrame.drawings = [
          ...lastRallyFrame.drawings.filter(
            (d) => !(d.type === "arrow_run" && d.linkedItemId === "a2")
          ),
          {
            id: `draw-a2-int-${Date.now()}`,
            type: "arrow_run",
            x1: fromP.x,
            y1: fromP.y,
            x2: toP.x,
            y2: toP.y,
            linkedItemId: "a2",
          },
        ];
      }
    }

    // 🎬 Parallelen ReplayStep mit den tatsächlichen Laufwegen nach dem Abfangen aktualisieren
    const lastReplayStep = rallyStepsRef.current[rallyStepsRef.current.length - 1];
    if (lastReplayStep) {
      lastReplayStep.youAfter = interceptYouRun;
      lastReplayStep.partnerAfter = interceptPartnerRun;
    }

    let isYouInZone = false;
    let isPartnerInZone = false;

    if (interceptOverride) {
      isYouInZone = interceptOverride.catcherId === "you";
      isPartnerInZone = interceptOverride.catcherId === "partner";
    } else {
      const glassLockedZones =
        postGlassZonesRef.current.length > 0
          ? postGlassZonesRef.current
          : aiTrajectoryRef.current.reboundZone
          ? [aiTrajectoryRef.current.reboundZone]
          : [];

      const activeAllowedZones =
        hasGlassLockRef.current && glassLockedZones.length > 0
          ? glassLockedZones
          : validInterceptZonesRef.current;

      isYouInZone = activeAllowedZones.includes(interceptYouRun);
      isPartnerInZone = activeAllowedZones.includes(interceptPartnerRun);
    }

    const { serverId: currentServer, isRightCourt: currentIsRight } = getServerInfo(totalPoints);
    if (
      courtStateRef.current.ball.type === "AUFSCHLAG" &&
      (currentServer === "opp1" || currentServer === "opp2")
    ) {
      const expectedReturner = currentIsRight ? "partner" : "you";
      if (expectedReturner === "you") {
        isPartnerInZone = false;
      } else {
        isYouInZone = false;
      }
    }

    let status: "ok" | "missed_time" | "wrong_zone" | "smash_over_head" = "ok";

    if (isYouInZone || isPartnerInZone) status = "ok";
    else if (!commandsRef.current.you.run && !commandsRef.current.partner.run)
      status = "missed_time";
    else status = courtStateRef.current.ball.type === "SMASH" ? "smash_over_head" : "wrong_zone";

    if (status === "ok") {
      let bestHitter = hitterId;
      if (
        interceptOverride &&
        (interceptOverride.catcherId === "you" ? isYouInZone : isPartnerInZone)
      ) {
        bestHitter = interceptOverride.catcherId;
      } else if (isYouInZone && !isPartnerInZone) {
        bestHitter = "you";
      } else if (isPartnerInZone && !isYouInZone) {
        bestHitter = "partner";
      } else {
        const actualBallPos = aiTrajectoryRef.current.reboundZone || aiTargetRef.current;
        const getColIdx = (col: string) => ["A", "B", "C", "D", "E"].indexOf(col[0]);
        const getRowIdx = (pos: string) => parseInt(pos[1]);
        const tCol = getColIdx(actualBallPos);
        const tRow = getRowIdx(actualBallPos);

        const distYou =
          Math.abs(getColIdx(interceptYouRun) - tCol) +
          Math.abs(getRowIdx(interceptYouRun) - tRow);
        const distPartner =
          Math.abs(getColIdx(interceptPartnerRun) - tCol) +
          Math.abs(getRowIdx(interceptPartnerRun) - tRow);

        if (distPartner < distYou) bestHitter = "partner";
        else if (distYou < distPartner) bestHitter = "you";
        else {
          if (commandsRef.current.partner.run && !commandsRef.current.you.run)
            bestHitter = "partner";
          else if (commandsRef.current.you.run && !commandsRef.current.partner.run)
            bestHitter = "you";
          else bestHitter = hitterId;
        }
      }

      const caughtAfterGlass = interceptOverride
        ? interceptOverride.isAfterGlass
        : hasGlassLockRef.current;
      lastInterceptContextRef.current = {
        isAfterGlass: caughtAfterGlass,
        isVolley: interceptOverride ? interceptOverride.isVolley : false,
        hitHeight: interceptOverride ? interceptOverride.hitHeight : caughtAfterGlass ? 1.15 : 0.95,
      };
      setLastBallContactType(caughtAfterGlass ? "after_glass" : "before_glass");

      // ⚡ AGILITY-MODIFIKATOR BEIM ANLAUFEN DES BALLS
      if (staminaModeEnabled) {
        const currentLoadout = calculateLoadoutStats();
        const drainMult = currentLoadout.matchModifiers.staminaDrainMultiplier;
        const rawYouDist = getZoneDist(currentYouPos, interceptYouRun);
        const rawPartnerDist = getZoneDist(currentPartnerPos, interceptPartnerRun);
        const youDist = Number((rawYouDist * drainMult).toFixed(1));
        const partnerDist = Number((rawPartnerDist * drainMult).toFixed(1));

        setStamina((s) => ({
          ...s,
          you: Math.max(0, Number((s.you - youDist).toFixed(1))),
          partner: Math.max(0, Number((s.partner - partnerDist).toFixed(1))),
        }));

        if (drainMult < 0.95 && (rawYouDist >= 3 || rawPartnerDist >= 3)) {
          setActiveGearBoostMsg(
            `${t("game_agility_save_badge")} (${currentLoadout.stats.agility} AGI)`
          );
        }
      }

      setHitterId(bestHitter);
      setActiveChar(bestHitter);
      setCatchStatus(status);

      const catcherZone = bestHitter === "you" ? interceptYouRun : interceptPartnerRun;

      setCourtState((prev) => ({
        ...prev,
        you: interceptYouRun,
        partner: interceptPartnerRun,
        ball: { side: "left", zone: catcherZone, type: prev.ball.type },
      }));

      playSfx("hit_soft");

      // 🟢 ROOKIE-HILFE: Setzt beim Übergang in die Planungsphase automatisch "C3" als provisorisches Schlagziel
      setCommands((prev) => ({
        you: {
          ...prev.you,
          run: null,
          target: isRookie && bestHitter === "you" ? "C3" : prev.you.target,
        },
        partner: {
          ...prev.partner,
          run: null,
          target: isRookie && bestHitter === "partner" ? "C3" : prev.partner.target,
        },
      }));
      setPhase("player_planning");
    } else {
      lastInterceptContextRef.current = null;
      setLastBallContactType(null);

      let errorResult: TurnResult = "error_net";
      let tTitle = "";
      let message = "";

      if (status === "smash_over_head") {
        errorResult = "error_smash_over_head";
        tTitle = t("game_err_lobbed_title");
        message = t("game_err_lobbed_msg");
      } else if (status === "missed_time") {
        errorResult = "error_net";
        tTitle = t("game_err_too_late_title");
        message = t("game_err_too_late_msg");
      } else {
        errorResult = "error_wrong_zone";
        tTitle = t("game_err_wrong_dir_title");
        message = t("game_err_wrong_dir_msg");
      }

      playSfx("error_net");
      playSfx("crowd_gasp");

      setTurnResult(errorResult);
      setTurnTitle(tTitle);
      setTurnMessage(message);
      setLastShotQuality(errorResult);

      setMatchStats((prev) => ({
        ...prev,
        player: {
          ...prev.player,
          totalShots: prev.player.totalShots + 1,
          shotsError: prev.player.shotsError + 1,
        },
      }));

      recordMatchDefenseError({
        userId: userIdRef.current,
        incomingShot: courtStateRef.current.ball.type,
        reason: status,
      });

      showFlash(tTitle, "text-red-500", 2500);

      const finalBallZone = aiTrajectoryRef.current.reboundZone || aiTargetRef.current;
      setCourtState((prev) => ({
        ...prev,
        you: interceptYouRun,
        partner: interceptPartnerRun,
        ball: { side: "left", zone: finalBallZone, type: prev.ball.type },
      }));

      setPhase("player_animating");
      scheduleTimeout(() => {
        setShowResultOverlay(true);
      }, 1500);
    }
  };

  finishInterceptRef.current = finishInterceptPhase;

  const handleBallIntercepted = useCallback((info: BallInterceptPayload) => {
    if (phaseRef.current !== "timer_running") return;
    finishInterceptRef.current(info);
  }, []);

  const handleGlassHit = useCallback(
    (info: { postGlassZones: string[]; wall: "back" | "side_left" | "side_right" }) => {
      if (phaseRef.current !== "timer_running") return;
      hasGlassLockRef.current = true;
      setHasGlassLock(true);
      postGlassZonesRef.current = info.postGlassZones;
      setPostGlassZones(info.postGlassZones);
    },
    []
  );

  // Fairer Timer: pausiert automatisch, wenn die App im Hintergrund ist
  useEffect(() => {
    if (phase !== "timer_running") return;
    interceptResolvedRef.current = false;
    let elapsedMs = 0;
    let lastTick = performance.now();
    let frameId: number;

    const tick = (now: number) => {
      if (interceptResolvedRef.current) return;
      const delta = now - lastTick;
      lastTick = now;

      if (isVisibleRef.current) {
        elapsedMs += Math.min(delta, 120);
      }

      const remaining = Math.max(0, timerDuration - elapsedMs);

      if (progressBarRef.current) {
        const percentage = (remaining / timerDuration) * 100;
        progressBarRef.current.style.width = `${percentage}%`;

        if (percentage > 50) progressBarRef.current.className = "h-full bg-emerald-500";
        else if (percentage > 25) progressBarRef.current.className = "h-full bg-amber-500";
        else progressBarRef.current.className = "h-full bg-red-500";
      }

      if (remaining > 0) {
        frameId = requestAnimationFrame(tick);
      } else {
        finishInterceptRef.current();
      }
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [phase, timerDuration, staminaModeEnabled, isRookie]);

  const updateCommand = (char: "you" | "partner", updates: Partial<Command>) => {
    setCommands((prev) => {
      const nextCharCmd = { ...prev[char], ...updates };
      const next = { ...prev, [char]: nextCharCmd };

      // 🟢 ROOKIE-HILFE 1: Partner-Position automatisch intelligent mitziehen (< 2000 TacScore)
      if (isRookie && phase === "player_planning" && char === hitterId) {
        const supp: "you" | "partner" = hitterId === "you" ? "partner" : "you";
        const isServeTurn = courtState.ball.type === "PREPARE_SERVE";
        const o1Row = parseInt(courtState.opp1[1] || "1", 10);
        const o2Row = parseInt(courtState.opp2[1] || "1", 10);
        const oppsAtNet = o1Row >= 3 || o2Row >= 3;

        const autoSuppZone = computeAutoPartnerRunZone(
          hitterId,
          courtState[hitterId],
          nextCharCmd.run,
          nextCharCmd.shot,
          courtState[supp],
          oppsAtNet,
          isServeTurn
        );
        next[supp] = { ...prev[supp], run: autoSuppZone };
      }

      return next;
    });
  };

  const handleBuySecondChance = async () => {
    const currentTourId = activeTournamentIdRef.current || activeTournamentId;
    const currentRoundNum =
      Number(activeTournamentRoundRef.current || activeTournamentRound) || 1;
    const currentDiff =
      Number(activeTournamentDifficultyRef.current || activeTournamentDifficulty) || 0;

    if (!currentTourId || isProcessingRetry) return;

    setIsProcessingRetry(true);
    const fee = getContinueFee(currentTourId, currentRoundNum);

    if (fee === null) {
      setIsProcessingRetry(false);
      return;
    }

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.user) throw new Error("Kein User gefunden");

      const newTacPoints = Math.max(0, currentTacPoints - fee);

      const { error: pointsError } = await supabase
        .from("user_stats")
        .update({ tac_points: newTacPoints })
        .eq("id", session.user.id);

      if (pointsError) throw pointsError;

      const { error: progressError } = await supabase
        .from("tour_progress")
        .update({ retry_used: true, status: "active", current_round: currentRoundNum })
        .eq("user_id", session.user.id)
        .eq("tournament_id", currentTourId);

      if (progressError) throw progressError;

      localStorage.setItem("tacpadel_tac_points", newTacPoints.toString());
      setCurrentTacPoints(newTacPoints);
      window.dispatchEvent(
        new CustomEvent("tacpadel-stats-updated", { detail: { tac_points: newTacPoints } })
      );
      setRetryUsed(true);
      setIsProcessingRetry(false);

      handleStartTournamentMatch(currentTourId, currentRoundNum, currentDiff, true);
    } catch (error) {
      console.error("Fehler beim Kauf der zweiten Chance:", error);
      setIsProcessingRetry(false);
    }
  };

  const handleSubmit = () => {
    const isPlayerServingTurn =
      courtState.ball.type === "PREPARE_SERVE" && (serverId === "you" || serverId === "partner");
    const isPlayerReturningTurn =
      courtState.ball.type === "AUFSCHLAG" && (serverId === "opp1" || serverId === "opp2");

    const hitFromPos = hitterId === "you" ? courtState.you : courtState.partner;
    const targetPos = commands[hitterId].target!;
    const chosenShot = commands[hitterId].shot!;

    // 🟢 ROOKIE-HILFE 4: Aufschlag-Leitplanke auf die 3. Linie (A3 / B3 bzw. D3 / E3)
    if (isRookie && isPlayerServingTurn) {
      const hCol = hitFromPos.charAt(0).toUpperCase();
      const tCol = targetPos.charAt(0).toUpperCase();
      const isHitRight = hCol === "D" || hCol === "E";
      const isHitLeft = hCol === "A" || hCol === "B";
      const isTargetRight = tCol === "D" || tCol === "E";
      const isTargetLeft = tCol === "A" || tCol === "B";
      const isWrongDiagonal =
        (isHitRight && isTargetRight) || (isHitLeft && isTargetLeft) || tCol === "C";

      if (isWrongDiagonal || chosenShot !== "AUFSCHLAG") {
        const suggestedTarget = isHitRight ? "A3 / B3" : "D3 / E3";
        const suggestedRun = isHitRight ? "D4" : "B4";
        const coachHint = t("game_rookie_serve_hint")
          .replace("{target}", suggestedTarget)
          .replace("{run}", suggestedRun);
        showFlash(coachHint, "text-amber-400", 3500);
        return;
      }
    }

    setPhase("player_animating");
    setActiveGearBoostMsg(null);

    const currentLoadout = calculateLoadoutStats();
    setActiveLoadout(currentLoadout);

    const focusShotType = getFocusShotType(currentLoadout.shot.id);
    const isUsingFocusShot = Boolean(focusShotType && chosenShot.toUpperCase() === focusShotType);

    const handleTurnResult = (result: TurnResult, shotType: string) => {
      if (["SMASH", "VIBORA", "BAJADA", "VOLLEY"].includes(shotType) || result === "perfect")
        playSfx("hit_smash");
      else if (["LOB", "BLOCK", "CHIQUITA"].includes(shotType)) playSfx("hit_soft");
      else playSfx("hit_hard");

      if (result === "perfect") {
        triggerPointWinHaptic();
      }

      scheduleTimeout(() => {
        if (result === "perfect") {
          playSfx("hit_smash");
          playSfx("crowd_cheer");
        } else if (result === "error_net") {
          playSfx("error_net");
          playSfx("crowd_gasp");
        } else if (result === "error_wall_direct") {
          playSfx("bounce_glass");
          playSfx("crowd_gasp");
        }
      }, 350);
    };

    const recoveryYouRun = commands.you.run || courtState.you;
    const recoveryPartnerRun = commands.partner.run || courtState.partner;

    // ⚡ AGILITY-MODIFIKATOR BEIM SCHLAGEN & VERSCHIEBEN
    if (staminaModeEnabled) {
      const drainMult = currentLoadout.matchModifiers.staminaDrainMultiplier;
      const staminaCostPerShot = Number((2 * drainMult).toFixed(1));
      const o1Row = parseInt(courtState.opp1[1]);
      const o2Row = parseInt(courtState.opp2[1]);
      const oppsAtNet = o1Row >= 3 || o2Row >= 3;

      const rawYouDist = getZoneDist(courtState.you, recoveryYouRun);
      const rawPartnerDist = getZoneDist(courtState.partner, recoveryPartnerRun);
      const youDist = Number((rawYouDist * drainMult).toFixed(1));
      const partnerDist = Number((rawPartnerDist * drainMult).toFixed(1));
      const youRegen = evalRunTactics(chosenShot, recoveryYouRun, oppsAtNet);
      const partnerRegen = evalRunTactics(chosenShot, recoveryPartnerRun, oppsAtNet);

      setStamina((s) => ({
        ...s,
        you: Math.max(
          0,
          Math.min(
            MAX_PLAYER_STAMINA,
            Number(
              (
                s.you -
                youDist +
                youRegen -
                (hitterId === "you" ? staminaCostPerShot : 0)
              ).toFixed(1)
            )
          )
        ),
        partner: Math.max(
          0,
          Math.min(
            MAX_PLAYER_STAMINA,
            Number(
              (
                s.partner -
                partnerDist +
                partnerRegen -
                (hitterId === "partner" ? staminaCostPerShot : 0)
              ).toFixed(1)
            )
          )
        ),
      }));

      if (drainMult < 0.95 && (rawYouDist >= 3 || rawPartnerDist >= 3)) {
        setActiveGearBoostMsg(
          `${t("game_agility_save_badge")} (${currentLoadout.stats.agility} AGI)`
        );
      }
    }

    setCourtState((prev) => ({
      ...prev,
      you: recoveryYouRun,
      partner: recoveryPartnerRun,
      ball: { ...prev.ball, type: chosenShot, zone: hitFromPos },
    }));

    const tookAfterGlass = Boolean(lastInterceptContextRef.current?.isAfterGlass);
    const isDugOut = Boolean(
      !tookAfterGlass &&
        !isPlayerReturningTurn &&
        aiTrajectoryRef.current.isWallHit &&
        aiTrajectoryRef.current.impactZone[1] === "1" &&
        aiTrajectoryRef.current.reboundZone &&
        aiTrajectoryRef.current.reboundZone !== aiTrajectoryRef.current.impactZone &&
        hitFromPos === aiTrajectoryRef.current.impactZone &&
        chosenShot !== "BAJADA"
    );

    let currentTurnResult: TurnResult = "success";
    let message = "";
    let tTitle = "";
    let isRuleError = false;

    if (isPlayerServingTurn && hitterId !== serverId) {
      currentTurnResult = "error_wrong_zone";
      tTitle = t("game_err_wrong_server_title");
      message =
        serverId === "you"
          ? t("game_err_wrong_server_you")
          : `${t("game_err_wrong_server_partner_1")} ${partnerName} ${t("game_err_wrong_server_partner_2")}`;
      isRuleError = true;
    } else if (isPlayerServingTurn) {
      const hCol = hitFromPos.charAt(0).toUpperCase();
      const tCol = targetPos.charAt(0).toUpperCase();

      const isHitRight = hCol === "D" || hCol === "E";
      const isHitLeft = hCol === "A" || hCol === "B";
      const isTargetRight = tCol === "D" || tCol === "E";
      const isTargetLeft = tCol === "A" || tCol === "B";

      if ((isHitRight && isTargetRight) || (isHitLeft && isTargetLeft)) {
        currentTurnResult = "error_out";
        tTitle = t("game_err_serve_diag_title");
        message = t("game_err_serve_diag_msg");
        isRuleError = true;
      }
    } else if (isPlayerReturningTurn) {
      const { isRightCourt: currentIsRightCourt } = getServerInfo(totalPoints);
      const expectedReturner = currentIsRightCourt ? "partner" : "you";

      if (hitterId !== expectedReturner) {
        currentTurnResult = "error_wrong_zone";
        tTitle = t("game_err_wrong_returner_title");
        message =
          expectedReturner === "you"
            ? t("game_err_wrong_returner_you")
            : `${t("game_err_wrong_returner_partner_1")} ${partnerName}${t("game_err_wrong_returner_partner_2")}`;
        isRuleError = true;
      }
    }

    if (!isRuleError) {
      const evalResult = evaluatePlayerShot(
        chosenShot,
        hitFromPos,
        targetPos,
        courtState.opp1,
        courtState.opp2,
        isPlayerServingTurn,
        isPlayerReturningTurn,
        isDugOut,
        activeScenario,
        lastShotQuality,
        tacScore,
        courtState.ball.type,
        shotHistory,
        serveNumber
      );
      currentTurnResult = evalResult.result;
      tTitle = evalResult.title;
      message = evalResult.message;

      // =======================================================================
      // 🎾 CLUTCH GEAR FEEDBACK: CONTROL & SMASH POWER + SPEZIAL-FOKUS SYNERGIE
      // =======================================================================
      const hitterStamina = staminaRef.current[hitterId];
      const isExhausted = staminaModeEnabled && hitterStamina <= 0;

      if (!isExhausted) {
        const controlBonusChance = Math.max(
          0,
          (1 - currentLoadout.matchModifiers.errorReductionFactor) * 0.5
        );
        const smashBonusChance = Math.max(
          0,
          (currentLoadout.matchModifiers.winnerChanceBonus + (isUsingFocusShot ? 0.04 : 0)) * 0.5
        );

        if (
          currentTurnResult === "perfect" &&
          (isUsingFocusShot || currentLoadout.stats.smash > 50)
        ) {
          setActiveGearBoostMsg(
            isUsingFocusShot
              ? `⚡ ${currentLoadout.shot.name}`
              : `💥 SMASH POWER (${currentLoadout.stats.smash} PWR)`
          );
        } else if (
          (currentTurnResult === "error_out" || currentTurnResult === "error_net") &&
          controlBonusChance > 0 &&
          Math.random() < controlBonusChance
        ) {
          currentTurnResult = "recovery";
          tTitle = `🎯 CONTROL SAVE (${currentLoadout.stats.control} CTRL)!`;
          setActiveGearBoostMsg(`🎯 CONTROL SAVE (${currentLoadout.racket.name})`);
        } else if (
          currentTurnResult === "recovery" &&
          controlBonusChance > 0 &&
          Math.random() < controlBonusChance * 1.15
        ) {
          currentTurnResult = "success";
          tTitle = `🎯 CONTROL BOOST (${currentLoadout.stats.control} CTRL)!`;
          setActiveGearBoostMsg(`🎯 CONTROL BOOST (${currentLoadout.stats.control} CTRL)`);
        } else if (
          currentTurnResult === "success" &&
          ["SMASH", "VIBORA", "BAJADA", "VOLLEY"].includes(chosenShot) &&
          smashBonusChance > 0 &&
          Math.random() < smashBonusChance
        ) {
          currentTurnResult = "perfect";
          tTitle = isUsingFocusShot
            ? `⚡ FOCUS WINNER (${currentLoadout.shot.name.toUpperCase()})!`
            : `💥 POWER WINNER (${currentLoadout.stats.smash} PWR)!`;
          setActiveGearBoostMsg(
            isUsingFocusShot
              ? `⚡ ${currentLoadout.shot.name}`
              : `💥 SMASH POWER (${currentLoadout.stats.smash} PWR)`
          );
        }
      }

      if (staminaModeEnabled) {
        const currentStamina = staminaRef.current[hitterId];
        if (currentStamina <= 0) {
          if (currentTurnResult === "success") {
            currentTurnResult = "recovery";
          } else if (currentTurnResult === "recovery") {
            currentTurnResult = "error_net";
            tTitle = t("game_exhausted_net_title");
          }
        }
      }
    }

    // 📘 Rally-Rekorder: Eigenen Spieler-Zug als Schritt fürs Playbook Studio mitschneiden
    const pStartItems = buildBoardItemsFromCourt(
      courtState.you,
      courtState.partner,
      courtState.opp1,
      courtState.opp2,
      hitFromPos,
      "left"
    );
    const pStepDrawings: PlaybookStudioDrawing[] = [];
    const pBallStart = zoneToBoardCoords(hitFromPos, "left");
    const pBallRawEnd = zoneToBoardCoords(targetPos, "right");
    const pBallEnd =
      currentTurnResult === "error_net"
        ? {
            x: BOARD_V_WIDTH / 2 - 8,
            y: Math.round((pBallStart.y + pBallRawEnd.y) / 2),
          }
        : pBallRawEnd;

    pStepDrawings.push({
      id: `draw-p-ball-${Date.now()}`,
      type: resolveBallArrowType(chosenShot, false, currentTurnResult),
      x1: pBallStart.x,
      y1: pBallStart.y,
      x2: pBallEnd.x,
      y2: pBallEnd.y,
      linkedItemId: "ball",
    });

    if (recoveryYouRun !== courtState.you) {
      const fromY = zoneToBoardCoords(courtState.you, "left");
      const toY = zoneToBoardCoords(recoveryYouRun, "left");
      pStepDrawings.push({
        id: `draw-p-a1-${Date.now()}`,
        type: "arrow_run",
        x1: fromY.x,
        y1: fromY.y,
        x2: toY.x,
        y2: toY.y,
        linkedItemId: "a1",
      });
    }
    if (recoveryPartnerRun !== courtState.partner) {
      const fromP = zoneToBoardCoords(courtState.partner, "left");
      const toP = zoneToBoardCoords(recoveryPartnerRun, "left");
      pStepDrawings.push({
        id: `draw-p-a2-${Date.now()}`,
        type: "arrow_run",
        x1: fromP.x,
        y1: fromP.y,
        x2: toP.x,
        y2: toP.y,
        linkedItemId: "a2",
      });
    }

    rallyKeyframesRef.current.push({
      id: `kf-p-${Date.now()}-${rallyKeyframesRef.current.length}`,
      items: pStartItems,
      drawings: pStepDrawings,
    });

    // 🎬 Paralleler Zonen-Rekorder für animierte 3D-Replays
    rallyStepsRef.current.push({
      actor: hitterId,
      shot: chosenShot,
      fromZone: hitFromPos,
      toZone: targetPos,
      ballSideBefore: "left",
      ballSideAfter: "right",
      youBefore: courtState.you,
      partnerBefore: courtState.partner,
      opp1Before: courtState.opp1,
      opp2Before: courtState.opp2,
      youAfter: recoveryYouRun,
      partnerAfter: recoveryPartnerRun,
      opp1After: courtState.opp1,
      opp2After: courtState.opp2,
    });

    setShotHistory((prev) => [chosenShot, ...prev].slice(0, 2));

    setMatchStats((prev) => {
      const pStats = { ...prev.player };
      pStats.totalShots += 1;
      if (currentTurnResult === "perfect") pStats.shotsPerfect += 1;
      else if (currentTurnResult === "recovery") pStats.shotsRecovery += 1;
      else if (currentTurnResult?.startsWith("error")) pStats.shotsError += 1;
      else pStats.shotsSuccess += 1;
      return { ...prev, player: pStats };
    });

    // 🎯 Coach-Tracking
    const coachOppsAtNet =
      parseInt(courtState.opp1[1] || "1", 10) >= 3 ||
      parseInt(courtState.opp2[1] || "1", 10) >= 3;
    const hitterRunZone = hitterId === "you" ? recoveryYouRun : recoveryPartnerRun;
    const suppRunZone = hitterId === "you" ? recoveryPartnerRun : recoveryYouRun;

    const coachEval = evaluateMatchTurnForCoach({
      chosenShot,
      hitFromPos,
      targetPos,
      hitterRun: hitterRunZone,
      suppRun: suppRunZone,
      oppsAtNet: coachOppsAtNet,
      isRuleError,
      isDugOut,
      isRookie,
      result: currentTurnResult,
    });

    recordMatchTurn({
      userId: userIdRef.current,
      shotType: chosenShot,
      ...coachEval,
    });

    setLastShotQuality(currentTurnResult);
    setTurnResult(currentTurnResult);
    setTurnTitle(tTitle);
    setTurnMessage(message);
    handleTurnResult(currentTurnResult, chosenShot);

    const playerOutcome: MatchOutcome =
      currentTurnResult === "perfect"
        ? "winner"
        : currentTurnResult && currentTurnResult.startsWith("error")
        ? "error"
        : "playable";

    let pFlightTime = 2500;
    if (currentTurnResult !== "error_net" && currentTurnResult !== "error_wall_direct") {
      const playerPhysicsMs = getMatchFlightDurationMs({
        startSide: "left",
        startZone: hitFromPos,
        targetZone: targetPos,
        shotType: chosenShot,
        outcome: playerOutcome,
      });
      pFlightTime = Math.max(2200, Math.round(playerPhysicsMs * 1.12) + 280);
    }

    setTimerDuration(pFlightTime);

    let fColor = "text-emerald-400";
    if (currentTurnResult?.startsWith("error")) fColor = "text-red-500";
    else if (currentTurnResult === "recovery") fColor = "text-amber-400";
    else if (currentTurnResult === "perfect") fColor = "text-cyan-400";

    showFlash(tTitle, fColor, 2500);
    scheduleTimeout(() => {
      setShowResultOverlay(true);
    }, pFlightTime + 300);
  };

  // --- AKTUELLEN BALLWECHSEL INS PLAYBOOK SPEICHERN ---
  const handleSaveRallyToPlaybook = () => {
    if (!entitlements.canSaveMatchRally || rallySaved) return;
    const rawFrames = rallyKeyframesRef.current;
    if (!rawFrames || rawFrames.length === 0) return;

    const isTimeout =
      turnMessage.includes("Time-Out") || turnMessage.includes("Tiempo agotado");
    const wasAiTurn = !commands[hitterId].shot && !isTimeout;
    const lastShotHit =
      (wasAiTurn || isTimeout ? courtState.ball.type : commands[hitterId].shot) || "DRIVE";

    const playerWonPoint =
      turnResult && turnResult.startsWith("error") ? wasAiTurn : !wasAiTurn;

    const scoreTag = playerWonPoint
      ? `${playerScore + 1}:${aiScore}`
      : `${playerScore}:${aiScore + 1}`;
    const shotLabel = formatShotName(lastShotHit, lang);
    const titlePrefix = playerWonPoint
      ? `🏆 ${t("game_pb_win_prefix")}`
      : `⚠️ ${t("game_pb_loss_prefix")}`;
    const playTitle = `${titlePrefix} (${shotLabel}) ${scoreTag}`;

    const clonedFrames: PlaybookKeyframe[] = rawFrames.map((f) => ({
      id: f.id,
      items: f.items.map((it) => ({ ...it })),
      drawings: f.drawings.map((dr) => ({ ...dr })),
    }));

    const oppsAtNet =
      parseInt(courtState.opp1[1] || "1", 10) >= 3 ||
      parseInt(courtState.opp2[1] || "1", 10) >= 3;

    const autoMarkAsDrill =
      !playerWonPoint &&
      clonedFrames.length === 1 &&
      entitlements.canCreateCustomDrills;

    const drillPrompt = `${t("game_pb_drill_prompt_prefix")} ${shotLabel} ${t(
      "game_pb_drill_prompt_suffix"
    )}`;

    const recordedSteps = rallyStepsRef.current.map((s) => ({ ...s }));
    const lastRecordedStep = recordedSteps[recordedSteps.length - 1];

    let builtReplayContext: ReplayContext;

    if (
      lastRecordedStep &&
      (lastRecordedStep.actor === "you" || lastRecordedStep.actor === "partner")
    ) {
      const introSteps = recordedSteps.slice(0, -1);
      const prevStep = introSteps[introSteps.length - 1];
      const isPartnerActor = lastRecordedStep.actor === "partner";
      const activeYouZone = isPartnerActor
        ? lastRecordedStep.partnerBefore
        : lastRecordedStep.youBefore;
      const activePartnerZone = isPartnerActor
        ? lastRecordedStep.youBefore
        : lastRecordedStep.partnerBefore;

      builtReplayContext = {
        you: activeYouZone,
        partner: activePartnerZone,
        opp1: lastRecordedStep.opp1Before,
        opp2: lastRecordedStep.opp2Before,
        ballZone: activeYouZone,
        ballSide: "left",
        incomingShot:
          prevStep?.shot ||
          (lastRecordedStep.shot === "AUFSCHLAG"
            ? "PREPARE_SERVE"
            : aiShotHistory[0] || "DRIVE"),
        note: turnMessage || turnTitle || undefined,
        steps: introSteps,
        actualLastMove: {
          actor: lastRecordedStep.actor,
          shot: lastRecordedStep.shot,
          targetZone: lastRecordedStep.toZone,
          runZone: isPartnerActor
            ? lastRecordedStep.partnerAfter
            : lastRecordedStep.youAfter,
          outcome: turnMessage || turnTitle || undefined,
        },
      };
    } else if (lastRecordedStep) {
      const distYou = getZoneDist(lastRecordedStep.youAfter, lastRecordedStep.toZone);
      const distPartner = getZoneDist(lastRecordedStep.partnerAfter, lastRecordedStep.toZone);
      const swapPartnerAsYou = distPartner < distYou;

      builtReplayContext = {
        you: swapPartnerAsYou ? lastRecordedStep.partnerAfter : lastRecordedStep.youAfter,
        partner: swapPartnerAsYou ? lastRecordedStep.youAfter : lastRecordedStep.partnerAfter,
        opp1: lastRecordedStep.opp1After,
        opp2: lastRecordedStep.opp2After,
        ballZone: lastRecordedStep.toZone,
        ballSide: "left",
        incomingShot: lastRecordedStep.shot || "DRIVE",
        note: turnMessage || turnTitle || undefined,
        steps: recordedSteps,
        actualLastMove: {
          actor: lastRecordedStep.actor,
          shot: lastRecordedStep.shot,
          targetZone: lastRecordedStep.toZone,
          outcome: turnMessage || turnTitle || undefined,
        },
      };
    } else {
      const replayYou = hitterId === "partner" ? courtState.partner : courtState.you;
      const replayPartner = hitterId === "partner" ? courtState.you : courtState.partner;
      builtReplayContext = {
        you: replayYou,
        partner: replayPartner,
        opp1: courtState.opp1,
        opp2: courtState.opp2,
        ballZone: replayYou,
        ballSide: "left",
        incomingShot:
          wasAiTurn || isTimeout
            ? courtState.ball.type || "DRIVE"
            : aiShotHistory[0] || "DRIVE",
        note: turnMessage || turnTitle || undefined,
      };
    }

    const newEntry: SavedPlay = {
      id: `match-play-${Date.now()}`,
      title: playTitle,
      updatedAt: Date.now(),
      items: clonedFrames[0].items.map((it) => ({ ...it })),
      drawings: clonedFrames[0].drawings.map((dr) => ({ ...dr })),
      keyframes: clonedFrames,
      source: "match",
      isDrill: autoMarkAsDrill,
      drillPrompt,
      drillExplanation: turnMessage || turnTitle || undefined,
      drillTargetDepth: oppsAtNet ? "back" : "net",
      replayContext: builtReplayContext,
    };

    const res = upsertPlaybookEntry(
      userIdRef.current,
      newEntry,
      entitlements.maxPlaybookSlots
    );

    if (res.limitReached) {
      showFlash(
        `📘 ${
          entitlements.isGuest || !userIdRef.current
            ? t("pb_guest_limit_reached")
            : t("pb_limit_reached").replace(
                /\{max\}/g,
                String(entitlements.maxPlaybookSlots)
              )
        }`,
        "text-amber-400",
        3500
      );
      return;
    }

    setRallySaved(true);
    showFlash(`📘 ${t("game_pb_saved_btn")}`, "text-cyan-400", 2000);
  };

  const handleNextTurn = () => {
    if (!showResultOverlay) return;

    setShowResultOverlay(false);
    setActiveGearBoostMsg(null);
    setRallySaved(false);

    let newPlayerScore = playerScore;
    let newAiScore = aiScore;

    const isTimeout =
      turnMessage.includes("Time-Out") || turnMessage.includes("Tiempo agotado");
    const wasAiTurn = !commands[hitterId].shot && !isTimeout;

    // Tiefe Kopie verhindert direkte State-Mutation (kein Doppelzählen bei StrictMode / Schnellklick)
    const newStats: MatchStatsState = {
      player: { ...matchStats.player },
      ai: { ...matchStats.ai },
    };

    const lastShotHit =
      wasAiTurn || isTimeout ? courtState.ball.type : commands[hitterId].shot;
    const isAce = lastShotHit === "AUFSCHLAG";

    const isServeError = isAce && turnResult && turnResult.startsWith("error") && !isTimeout;

    if (turnResult && turnResult.startsWith("error")) {
      if (isServeError && serveNumber === 1) {
        resetForNextPoint(
          newPlayerScore + newAiScore,
          newPlayerScore,
          newAiScore,
          newStats,
          false,
          true
        );
        return;
      }

      if (wasAiTurn) {
        newPlayerScore += 1;
        newStats.ai.unforcedErrors += 1;
      } else {
        newAiScore += 1;
        newStats.player.unforcedErrors += 1;
      }
      setActiveScenario(null);
    } else if (turnMessage.includes("PUNKT GEWONNEN") || turnResult === "perfect") {
      if (wasAiTurn) {
        newAiScore += 1;
        if (isAce) newStats.ai.aces += 1;
        else newStats.ai.winners += 1;
      } else {
        newPlayerScore += 1;
        if (isAce) newStats.player.aces += 1;
        else newStats.player.winners += 1;
      }
      setActiveScenario(null);
    } else {
      const chosenShot = commands[hitterId].shot || "DRIVE";
      const aimedTarget = commands[hitterId].target || "C4";
      const aiRead = resolveAiPadelIntercept({
        startZone: courtState.ball.zone,
        targetZone: aimedTarget,
        shotType: chosenShot,
        opp1Zone: courtState.opp1,
        opp2Zone: courtState.opp2,
        aiDifficulty: effectiveAiDifficulty,
      });
      const actualOppBallZone = aiRead?.interceptZone || aimedTarget;

      setActiveScenario(null);
      setCourtState((prev) => ({
        ...prev,
        ball: {
          side: "right",
          zone: actualOppBallZone,
          type: chosenShot,
        },
      }));
      resetSelections(hitterId, false);
      setPhase("ai_prepare");
      return;
    }

    if (newPlayerScore > playerScore) {
      triggerPointWinHaptic();
    }

    setPlayerScore(newPlayerScore);
    setAiScore(newAiScore);
    setMatchStats(newStats);

    const targetScore = currentTargetScore;

    if (
      (newPlayerScore >= targetScore && newPlayerScore - newAiScore >= 2) ||
      (newAiScore >= targetScore && newAiScore - newPlayerScore >= 2)
    ) {
      setMatchSeconds(matchSecondsRef.current);
      setGameOver(true);
      setPlayIntro(false);
      setIsIntroPlaying(false);
      setPhase("player_planning");

      // ⚡ RPG ITEM-XP VERGABE
      const xpResult = addMatchXpToEquippedLoadout(newPlayerScore);
      setEarnedItemXp(xpResult.xpGained);
      setActiveLoadout(calculateLoadoutStats());
      if (xpResult.newlyReadyToUpgrade.length > 0) {
        showFlash(`⚡ +${xpResult.xpGained} XP – ${t("rpg_ready_upgrade")}`, "text-amber-400", 3500);
      }

      scheduleTimeout(() => {
        setShowGameOverUI(true);
      }, 4000);

      if (newPlayerScore > newAiScore && shouldShowRatingPrompt()) {
        scheduleTimeout(() => {
          setShowRatingModal(true);
        }, 5200);
      }

      localStorage.removeItem("tacpadel_savegame");

      const playerWon = newPlayerScore > newAiScore;
      const diff = Math.abs(newPlayerScore - newAiScore);

      const currentTourId = activeTournamentIdRef.current || activeTournamentId;
      const currentRoundNum =
        Number(activeTournamentRoundRef.current || activeTournamentRound) || 1;

      if (currentTourId) {
        let scoreChange = 0;
        let tpReward = 0;
        const tour = ALL_TOURNAMENTS.find((tr) => tr.id === currentTourId);
        const totalReward = Number(tour?.tacPointsReward) || 0;

        if (playerWon) {
          if (currentRoundNum === 1) {
            scoreChange = 50;
            tpReward = Math.round(totalReward * 0.2);
          } else if (currentRoundNum === 2) {
            scoreChange = 75;
            tpReward = Math.round(totalReward * 0.3);
          } else if (currentRoundNum >= 3) {
            scoreChange = 100;
            tpReward = Math.round(totalReward * 0.5);
          }
        } else {
          scoreChange = -50;
        }

        setLastScoreChange(scoreChange);
        const finalScore = Math.max(0, tacScore + scoreChange);
        setTacScore(finalScore);
        if (userIdRef.current) {
          localStorage.setItem("tacpadel_score", finalScore.toString());
        }
        setEarnedTP(tpReward);

        (async () => {
          try {
            const {
              data: { session },
            } = await supabase.auth.getSession();
            if (session?.user) {
              const { data: statsData, error: fetchStatsErr } = await supabase
                .from("user_stats")
                .select("tac_points")
                .eq("id", session.user.id)
                .maybeSingle();

              if (fetchStatsErr) {
                console.error("Fehler beim Laden der TacPoints:", fetchStatsErr);
              }

              const localTp = parseInt(localStorage.getItem("tacpadel_tac_points") || "0", 10);
              const safeLocalTp = Number.isFinite(localTp) ? localTp : 0;
              const baseTp =
                typeof statsData?.tac_points === "number" &&
                Number.isFinite(statsData.tac_points)
                  ? statsData.tac_points
                  : safeLocalTp;

              const updatedTp = Math.max(0, Math.round(baseTp + tpReward));
              localStorage.setItem("tacpadel_tac_points", updatedTp.toString());
              setCurrentTacPoints(updatedTp);

              const { error: upsertStatsErr } = await supabase
                .from("user_stats")
                .upsert(
                  {
                    id: session.user.id,
                    email: session.user.email,
                    points: finalScore,
                    tac_points: updatedTp,
                  },
                  { onConflict: "id" }
                );

              if (upsertStatsErr) {
                console.error("Upsert user_stats fehlgeschlagen, Fallback auf Update:", upsertStatsErr);
                const { error: updateStatsErr } = await supabase
                  .from("user_stats")
                  .update({ points: finalScore, tac_points: updatedTp })
                  .eq("id", session.user.id);
                if (updateStatsErr) {
                  console.error("Update user_stats fehlgeschlagen:", updateStatsErr);
                }
              }

              window.dispatchEvent(
                new CustomEvent("tacpadel-stats-updated", {
                  detail: { points: finalScore, tac_points: updatedTp },
                })
              );

              const matchResult = playerWon ? "win" : "loss";

              if (playerWon) {
                if (currentRoundNum < 3 && staminaModeEnabled) {
                  const currentStamina = staminaRef.current;
                  const savedTourStamina = JSON.parse(
                    localStorage.getItem("tacpadel_tour_stamina") || "{}"
                  );
                  savedTourStamina[currentTourId] = {
                    you: currentStamina.you,
                    partner: currentStamina.partner,
                  };
                  localStorage.setItem("tacpadel_tour_stamina", JSON.stringify(savedTourStamina));
                }

                if (currentRoundNum >= 3) {
                  const savedTourStamina = JSON.parse(
                    localStorage.getItem("tacpadel_tour_stamina") || "{}"
                  );
                  if (savedTourStamina[currentTourId]) {
                    delete savedTourStamina[currentTourId];
                    localStorage.setItem(
                      "tacpadel_tour_stamina",
                      JSON.stringify(savedTourStamina)
                    );
                  }
                  const { error: tpWinErr } = await supabase
                    .from("tour_progress")
                    .update({ status: "won" })
                    .eq("user_id", session.user.id)
                    .eq("tournament_id", currentTourId);
                  if (tpWinErr) console.error("tour_progress win error:", tpWinErr);
                } else {
                  const { error: tpNextErr } = await supabase
                    .from("tour_progress")
                    .update({ current_round: currentRoundNum + 1, status: "active" })
                    .eq("user_id", session.user.id)
                    .eq("tournament_id", currentTourId);
                  if (tpNextErr) console.error("tour_progress next error:", tpNextErr);
                }
              } else {
                if (currentRoundNum >= 3 || retryUsed) {
                  const savedTourStamina = JSON.parse(
                    localStorage.getItem("tacpadel_tour_stamina") || "{}"
                  );
                  if (savedTourStamina[currentTourId]) {
                    delete savedTourStamina[currentTourId];
                    localStorage.setItem(
                      "tacpadel_tour_stamina",
                      JSON.stringify(savedTourStamina)
                    );
                  }
                }
              }

              const { error: histErr } = await supabase.from("match_history").insert({
                user_id: session.user.id,
                points: finalScore,
                result: matchResult,
                aces: newStats.player.aces,
                winners: newStats.player.winners,
                unforced_errors: newStats.player.unforcedErrors,
                total_shots: newStats.player.totalShots,
                shots_perfect: newStats.player.shotsPerfect,
                duration_seconds: matchSecondsRef.current,
                match_type: "tournament",
                tac_points: updatedTp,
              });
              if (histErr) console.error("match_history insert error:", histErr);

              supabase.auth
                .updateUser({ data: { item_progress: xpResult.progressMap } })
                .catch(() => {});
            }
          } catch (err) {
            console.error("Fehler beim Speichern des Turnier-Ergebnisses:", err);
          }
        })();
      } else {
        let scoreChange = 0;
        if (playerWon) scoreChange = 100 + diff * 15;
        else scoreChange = -50 - diff * 10;

        setLastScoreChange(scoreChange);

        const finalScore = Math.max(0, tacScore + scoreChange);
        setTacScore(finalScore);
        if (userIdRef.current) {
          localStorage.setItem("tacpadel_score", finalScore.toString());
        }
        setEarnedTP(0);

        (async () => {
          try {
            const {
              data: { session },
            } = await supabase.auth.getSession();
            if (session?.user) {
              await supabase
                .from("user_stats")
                .update({ points: finalScore })
                .eq("id", session.user.id);

              window.dispatchEvent(
                new CustomEvent("tacpadel-stats-updated", {
                  detail: { points: finalScore },
                })
              );

              const matchResult = playerWon ? "win" : "loss";

              await supabase.from("match_history").insert({
                user_id: session.user.id,
                points: finalScore,
                result: matchResult,
                aces: newStats.player.aces,
                winners: newStats.player.winners,
                unforced_errors: newStats.player.unforcedErrors,
                total_shots: newStats.player.totalShots,
                shots_perfect: newStats.player.shotsPerfect,
                duration_seconds: matchSecondsRef.current,
                match_type: "single",
              });

              supabase.auth
                .updateUser({ data: { item_progress: xpResult.progressMap } })
                .catch(() => {});
            }
          } catch (err) {
            console.error("Fehler beim Speichern des Match-Ergebnisses:", err);
          }
        })();
      }
    } else {
      resetForNextPoint(newPlayerScore + newAiScore, newPlayerScore, newAiScore, newStats);
    }
  };

  const resetSelections = (
    defaultHitter: "you" | "partner" = "you",
    isServeTurn: boolean = false
  ) => {
    const defaultTarget = isRookie ? "C3" : null;
    setCommands({
      you: {
        run: null,
        shot: isServeTurn && defaultHitter === "you" ? "AUFSCHLAG" : null,
        target: defaultHitter === "you" ? defaultTarget : null,
      },
      partner: {
        run: null,
        shot: isServeTurn && defaultHitter === "partner" ? "AUFSCHLAG" : null,
        target: defaultHitter === "partner" ? defaultTarget : null,
      },
    });
    setTurnResult(null);
    setTurnTitle("");
    setTurnMessage("");
    setActiveChar(defaultHitter);
    setHitterId(defaultHitter);
    setCatchStatus("ok");
    hasGlassLockRef.current = false;
    setHasGlassLock(false);
    postGlassZonesRef.current = [];
    setPostGlassZones([]);
    lastInterceptContextRef.current = null;
    setLastBallContactType(null);
  };

  const resetForNextPoint = (
    _total: number,
    newPScore?: number,
    newAScore?: number,
    newStats?: MatchStatsState,
    suppressFlash: boolean = false,
    isSecondServe: boolean = false,
    aiProfileOverride?: AiProfile
  ) => {
    rallyKeyframesRef.current = [];
    rallyStepsRef.current = [];
    setRallySaved(false);

    const pScore = newPScore ?? playerScore;
    const aScore = newAScore ?? aiScore;
    const stats = newStats ?? matchStats;
    const totalPointsForServe = pScore + aScore;
    const profileToUse = aiProfileOverride || activeAiProfileRef.current;

    const { serverId: nextServerId, isRightCourt } = getServerInfo(totalPointsForServe);
    const currentPartnerDisplay = resolvePartnerDisplayName();
    setPartnerName(currentPartnerDisplay);

    let pYou = "B1",
      pPartner = "D4",
      pOpp1 = "B1",
      pOpp2 = "D1";
    let ballZone = "B1",
      ballSide: "left" | "right" = "left";
    let nextPhase: GamePhase = "player_planning";
    let receiverId = "you";

    if (nextServerId === "you") {
      if (isRightCourt) {
        pYou = "D1";
        pPartner = "D4";
        pOpp1 = "B1";
        pOpp2 = "D2";
        ballZone = "D1";
      } else {
        pYou = "B1";
        pPartner = "D4";
        pOpp1 = "B2";
        pOpp2 = "D1";
        ballZone = "B1";
      }
      ballSide = "left";
      nextPhase = "player_planning";
      receiverId = "you";
      if (!suppressFlash)
        showFlash(
          isSecondServe
            ? t("game_2nd_serve_flash")
            : `${playerName.toUpperCase()} ${t("game_serves_flash")}`,
          isSecondServe ? "text-amber-400" : "text-purple-400",
          3000
        );
    } else if (nextServerId === "partner") {
      if (isRightCourt) {
        pPartner = "D1";
        pYou = "B4";
        pOpp1 = "B1";
        pOpp2 = "D2";
        ballZone = "D1";
      } else {
        pPartner = "B1";
        pYou = "B4";
        pOpp1 = "B2";
        pOpp2 = "D1";
        ballZone = "B1";
      }
      ballSide = "left";
      nextPhase = "player_planning";
      receiverId = "partner";
      if (!suppressFlash)
        showFlash(
          isSecondServe
            ? `${t("game_2nd_serve_flash")} (${currentPartnerDisplay.toUpperCase()})`
            : `${currentPartnerDisplay.toUpperCase()} ${t("game_serves_flash")}`,
          isSecondServe ? "text-amber-400" : "text-cyan-400",
          3000
        );
    } else if (nextServerId === "opp1") {
      if (isRightCourt) {
        pOpp1 = "B1";
        pOpp2 = "D4";
        pPartner = "D1";
        pYou = "B2";
        ballZone = "B1";
        receiverId = "partner";
      } else {
        pOpp1 = "D1";
        pOpp2 = "D4";
        pYou = "B1";
        pPartner = "D2";
        ballZone = "D1";
        receiverId = "you";
      }
      ballSide = "right";
      nextPhase = "ai_prepare";
      if (!suppressFlash)
        showFlash(
          isSecondServe ? t("game_ai_2nd_serve_flash") : t("game_opp_serves_flash"),
          isSecondServe ? "text-amber-400" : "text-red-400",
          3000
        );
    } else if (nextServerId === "opp2") {
      if (isRightCourt) {
        pOpp2 = "B1";
        pOpp1 = "B4";
        pPartner = "D1";
        pYou = "B2";
        ballZone = "B1";
        receiverId = "partner";
      } else {
        pOpp2 = "D1";
        pOpp1 = "B4";
        pYou = "B1";
        pPartner = "D2";
        ballZone = "D1";
        receiverId = "you";
      }
      ballSide = "right";
      nextPhase = "ai_prepare";
      if (!suppressFlash)
        showFlash(
          isSecondServe ? t("game_ai_2nd_serve_flash") : t("game_opp_serves_flash"),
          isSecondServe ? "text-amber-400" : "text-red-400",
          3000
        );
    }

    const initialHitter =
      nextServerId === "you" || nextServerId === "partner" ? nextServerId : receiverId;
    const isOurServe = nextServerId === "you" || nextServerId === "partner";

    resetSelections(initialHitter as "you" | "partner", isOurServe);
    setActiveScenario(null);
    setLastShotQuality(null);
    setShotHistory([]);
    setAiShotHistory([]);
    setServeNumber(isSecondServe ? 2 : 1);

    const nextCourt = {
      you: pYou,
      partner: pPartner,
      opp1: pOpp1,
      opp2: pOpp2,
      ball: { side: ballSide, zone: ballZone, type: "PREPARE_SERVE" as const },
    };

    setCourtState(nextCourt);
    setPhase(nextPhase);

    const curTourId = activeTournamentIdRef.current;
    const curTourRound = activeTournamentRoundRef.current;
    const curTourDiff = activeTournamentDifficultyRef.current;

    let newStamina = staminaRef.current;
    if (staminaModeEnabled) {
      const isNewMatch = totalPointsForServe === 0 && !isSecondServe;
      if (!isNewMatch) {
        const aiTargetScore = curTourId
          ? (curTourDiff > 0 ? curTourDiff : tacScore) + (curTourRound - 1) * 100
          : tacScore;
        const currentLoadout = calculateLoadoutStats();
        const playerRegenPerPoint = Number(
          (1 / currentLoadout.matchModifiers.staminaDrainMultiplier).toFixed(1)
        );
        const maxOppStamina = Math.floor(
          getAiMaxStamina(aiTargetScore) * profileToUse.staminaMult
        );
        newStamina = {
          you: Math.min(
            MAX_PLAYER_STAMINA,
            Number((staminaRef.current.you + playerRegenPerPoint).toFixed(1))
          ),
          partner: Math.min(
            MAX_PLAYER_STAMINA,
            Number((staminaRef.current.partner + playerRegenPerPoint).toFixed(1))
          ),
          opp1: Math.min(maxOppStamina, staminaRef.current.opp1 + 1),
          opp2: Math.min(maxOppStamina, staminaRef.current.opp2 + 1),
        };
        setStamina(newStamina);
      }
    }

    if (userIdRef.current) {
      let matchLockedLoadout = {
        partnerId: localStorage.getItem("tacpadel_partner_id") || "partner_rookie",
        racketId: localStorage.getItem("tacpadel_racket_id") || "racket_starter",
        shotId: normalizeShotId(localStorage.getItem("tacpadel_power_shot")),
      };
      if (totalPointsForServe > 0 || isSecondServe) {
        try {
          const prevSave = JSON.parse(localStorage.getItem("tacpadel_savegame") || "{}");
          if (prevSave?.lockedLoadout) matchLockedLoadout = prevSave.lockedLoadout;
        } catch {}
      }

      const gameStateToSave = {
        userId: userIdRef.current,
        playerScore: pScore,
        aiScore: aScore,
        courtState: nextCourt,
        phase: nextPhase,
        matchStats: stats,
        stamina: staminaModeEnabled ? newStamina : undefined,
        tournamentId: curTourId,
        tournamentRound: curTourRound,
        tournamentDifficulty: curTourDiff,
        activeAiProfile: profileToUse,
        matchSeconds: matchSecondsRef.current,
        lockedLoadout: matchLockedLoadout,
      };
      localStorage.setItem("tacpadel_savegame", JSON.stringify(gameStateToSave));
    } else {
      localStorage.removeItem("tacpadel_savegame");
    }
  };

  const suppId = hitterId === "you" ? "partner" : "you";
  const isHitterReady = Boolean(
    commands[hitterId].run && commands[hitterId].shot && commands[hitterId].target
  );
  const isSupporterReady = Boolean(commands[suppId].run) || isRookie;

  const needsSupporterConfirm =
    !isRookie && isHitterReady && !commands[suppId].run && phase === "player_planning";
  const canSubmit = isHitterReady && isSupporterReady && phase === "player_planning";

  const isTimerPhase = phase === "timer_running";
  const isAiActive =
    phase === "ai_prepare" ||
    phase === "timer_running" ||
    (phase === "player_animating" && courtState.ball.side === "right");
  const isAnimPhase = phase === "player_animating" || phase === "timer_running";

  const activeRadarZones =
    hasGlassLock && postGlassZones.length > 0 ? postGlassZones : validInterceptZones;

  let submitText = t("game_submit_move");
  if (!commands[hitterId].run) submitText = t("game_missing_run");
  else if (!commands[hitterId].shot) submitText = t("game_missing_shot");
  else if (!commands[hitterId].target) submitText = t("game_missing_target");
  else if (needsSupporterConfirm) submitText = t("game_confirm_partner_pos");

  const onMainButtonClick = () => {
    if (isTimerPhase) return;
    if (needsSupporterConfirm) updateCommand(suppId, { run: courtState[suppId] });
    else if (canSubmit) handleSubmit();
  };

  const overlayIsTimeout =
    turnMessage.includes("Time-Out") || turnMessage.includes("Tiempo agotado");
  const overlayWasAiTurn = !commands[hitterId].shot && !overlayIsTimeout;
  const overlayLastShot =
    overlayWasAiTurn || overlayIsTimeout ? courtState.ball.type : commands[hitterId].shot;
  const isFirstServeFaultOverlay =
    overlayLastShot === "AUFSCHLAG" &&
    Boolean(turnResult && turnResult.startsWith("error")) &&
    !overlayIsTimeout &&
    serveNumber === 1;
  const isPointEndedOverlay = Boolean(
    (turnResult && turnResult.startsWith("error")) ||
      turnResult === "perfect" ||
      turnMessage.includes("PUNKT GEWONNEN")
  );
  const canSaveRallyToPlaybook =
    entitlements.canSaveMatchRally &&
    isPointEndedOverlay &&
    !isFirstServeFaultOverlay &&
    rallyKeyframesRef.current.length > 0;

  const StatCell = ({
    val,
    total,
    noBorderTop,
  }: {
    val: number;
    total: number;
    noBorderTop?: boolean;
  }) => {
    const pct = total > 0 ? Math.round((val / total) * 100) : 0;
    return (
      <div
        className={`py-2 text-white text-sm sm:text-base font-black flex flex-col items-center justify-center gap-0.5 ${
          noBorderTop ? "" : "border-t border-slate-700/50"
        }`}
      >
        <span>{val}</span>
        {total > 0 && (
          <span className="text-[8px] sm:text-[9px] text-slate-500 font-bold leading-none">
            ({pct}%)
          </span>
        )}
      </div>
    );
  };

  const currentTour = activeTournamentId
    ? ALL_TOURNAMENTS.find((tr) => tr.id === activeTournamentId)
    : null;
  const currentArenaModel = currentTour?.arenaModel || "/TacPadel.glb";
  const focusShotType = getFocusShotType(activeLoadout.shot.id);

  const hitterCurrentZone = hitterId === "you" ? courtState.you : courtState.partner;
  const rookieShotGuide = getRookieShotOptions(
    hitterCurrentZone,
    courtState.ball.type,
    courtState.opp1,
    courtState.opp2,
    focusShotType
  );
  const displayedShots = isRookie ? rookieShotGuide.shots : SHOT_TYPES;

  // Savegame nur parsen, wenn das Hauptmenü offen ist
  const { hasValidSave, savedMatchSubtext } = useMemo(() => {
    if (!isMenuOpen || !userId) {
      return { hasValidSave: false, savedMatchSubtext: "" };
    }
    const savedGameStr = localStorage.getItem("tacpadel_savegame");
    if (!savedGameStr) {
      return { hasValidSave: false, savedMatchSubtext: "" };
    }
    try {
      const parsed = JSON.parse(savedGameStr);
      if (parsed.userId !== userId) {
        localStorage.removeItem("tacpadel_savegame");
        return { hasValidSave: false, savedMatchSubtext: "" };
      }

      let subtext = "";
      if (parsed.tournamentId) {
        const tour = ALL_TOURNAMENTS.find((tr) => tr.id === parsed.tournamentId);
        const rName =
          parsed.tournamentRound === 3
            ? t("game_round_f")
            : parsed.tournamentRound === 2
            ? t("game_round_sf")
            : t("game_round_qf");
        subtext = `🏆 ${tour?.name || t("game_tournament_word")} (${rName})`;
      } else {
        subtext = `🎾 ${t("game_single_vs")} ${parsed.activeAiProfile?.teamName || "AI"}`;
      }
      subtext += ` | Score: ${parsed.playerScore}:${parsed.aiScore}`;

      return { hasValidSave: true, savedMatchSubtext: subtext };
    } catch {
      localStorage.removeItem("tacpadel_savegame");
      return { hasValidSave: false, savedMatchSubtext: "" };
    }
  }, [isMenuOpen, userId, gameOver, lang, t]);

  // Ausdauer-Prozentwerte sauber begrenzt (0–100 %)
  const opp1Pct = Math.max(0, Math.min(100, (stamina.opp1 / aiMaxStamina) * 100));
  const opp2Pct = Math.max(0, Math.min(100, (stamina.opp2 / aiMaxStamina) * 100));
  const youPct = Math.max(0, Math.min(100, (stamina.you / MAX_PLAYER_STAMINA) * 100));
  const partnerPct = Math.max(0, Math.min(100, (stamina.partner / MAX_PLAYER_STAMINA) * 100));

  const isOpp1Low = stamina.opp1 <= aiMaxStamina * 0.3;
  const isOpp2Low = stamina.opp2 <= aiMaxStamina * 0.3;
  const isYouLow = stamina.you <= MAX_PLAYER_STAMINA * 0.3;
  const isPartnerLow = stamina.partner <= MAX_PLAYER_STAMINA * 0.3;

  const canSwitchPlayer = phase === "player_planning" || isTimerPhase;
  const isYouSelected = canSwitchPlayer && activeChar === "you";
  const isPartnerSelected = canSwitchPlayer && activeChar === "partner";

  if (showTutorial) {
    return <GameTutorial onComplete={handleTutorialComplete} />;
  }

  return (
    <div
      className="w-full flex-1 flex flex-col bg-[#050b18] rounded-2xl border border-slate-900 shadow-2xl select-none text-slate-200 relative overflow-hidden"
      style={{
        height: isIpadScreen ? "calc(100dvh - 150px)" : "calc(100dvh - 120px)",
        minHeight: isIpadScreen ? "calc(100dvh - 150px)" : "650px",
      }}
    >
      {/* --- SEPARATES IN-GAME SHOP MODAL --- */}
      <InGameShopModal
        isOpen={isShopOpen}
        onClose={() => setIsShopOpen(false)}
        userId={userId}
        onLoadoutChanged={() => refreshLoadoutAndPartner()}
      />

      {/* --- ABANDON WARNING MODAL --- */}
      <AnimatePresence>
        {abandonWarning && (
          <div className="fixed inset-0 z-[300] flex items-center justify-center p-4 bg-black/95 backdrop-blur-md pointer-events-auto">
            <motion.div
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.9 }}
              className="bg-[#050b18] border border-red-500/50 p-6 sm:p-8 rounded-2xl shadow-[0_0_50px_rgba(239,68,68,0.2)] max-w-lg w-full text-center relative overflow-hidden"
            >
              <div className="absolute top-0 left-0 w-full h-1 bg-red-600" />
              <span className="text-5xl mb-4 block">⚠️</span>
              <h2 className="text-2xl font-black text-white uppercase tracking-widest mb-2">
                {t("game_abandon_title")}
              </h2>
              <p className="text-slate-300 text-sm mb-6 leading-relaxed">
                {t("game_abandon_desc_1")}{" "}
                <b className="text-red-400">{t("game_abandon_desc_bold")}</b>{" "}
                {t("game_abandon_desc_2")}
              </p>

              <div className="flex flex-col gap-3">
                <button
                  onClick={confirmAbandon}
                  className="w-full py-4 bg-red-600/20 border border-red-500 text-red-400 hover:bg-red-600 hover:text-white rounded-xl font-black text-sm tracking-widest uppercase transition-all"
                >
                  {t("game_abandon_confirm")}
                </button>
                <button
                  onClick={() => setAbandonWarning(null)}
                  className="w-full py-4 bg-slate-800 text-white rounded-xl font-black text-sm tracking-widest uppercase hover:bg-slate-700 transition-all"
                >
                  {t("game_abandon_cancel")}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* =================================================== */}
      {/* HAUPTMENÜ OVERLAY                                   */}
      {/* =================================================== */}
      <AnimatePresence>
        {isMenuOpen && !isTourOpen && (
          <div className="absolute inset-0 z-[200] bg-[#050b18] rounded-2xl overflow-hidden pointer-events-auto">
            <button
              onClick={() => setShowTutorial(true)}
              title={t("game_tutorial_tooltip")}
              className="absolute top-4 right-4 z-50 w-10 h-10 bg-slate-800/80 hover:bg-cyan-600 border border-slate-700 hover:border-cyan-400 text-slate-400 hover:text-white rounded-full font-black text-xl flex items-center justify-center transition-all shadow-lg hover:scale-110 active:scale-95"
            >
              ?
            </button>

            <div className="absolute inset-0 pointer-events-none">
              <img
                src="/logo.png"
                alt="TacPadel Background"
                className="w-full h-full object-cover object-top -translate-y-6 sm:-translate-y-4 opacity-100"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-[#050b18] via-[#050b18]/35 to-transparent"></div>
            </div>

            <div
              className={`relative z-10 h-full flex flex-col items-center justify-end px-4 gap-2 sm:gap-2.5 w-full ${
                isIpadScreen ? "pb-10" : "pb-3 sm:pb-5"
              }`}
            >
              {/* KLICKBARE LOADOUT-BOX -> ÖFFNET DIREKT DEN IN-GAME SHOP */}
              <motion.div
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => setIsShopOpen(true)}
                className={`w-full ${
                  isIpadScreen ? "max-w-md" : "max-w-sm"
                } bg-[#030611]/90 hover:bg-[#060d20]/95 border border-cyan-500/40 hover:border-cyan-400 rounded-xl px-3 py-2 backdrop-blur-md shadow-[0_0_20px_rgba(6,182,212,0.15)] cursor-pointer transition-all flex flex-col gap-1.5 group`}
              >
                <div className="flex justify-between items-center text-[9px] font-black uppercase tracking-wider">
                  <span className="text-cyan-400 truncate max-w-[48%]">
                    🤝 {t("game_loadout_partner")} {partnerName}
                  </span>
                  <span className="text-amber-400 group-hover:text-amber-300 flex items-center gap-1 shrink-0">
                    {t("game_loadout_shop_hint")}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1.5 pt-1 border-t border-slate-800/90 text-center text-[9px] font-black">
                  <div className="bg-slate-900/90 rounded py-0.5 text-orange-400">
                    PWR {activeLoadout.stats.smash}
                  </div>
                  <div className="bg-slate-900/90 rounded py-0.5 text-cyan-400">
                    CTRL {activeLoadout.stats.control}
                  </div>
                  <div className="bg-slate-900/90 rounded py-0.5 text-emerald-400">
                    DEF {activeLoadout.stats.defense}
                  </div>
                  <div className="bg-slate-900/90 rounded py-0.5 text-purple-400">
                    AGI {activeLoadout.stats.agility}
                  </div>
                </div>
              </motion.div>

              {!userId && (
                <div
                  className={`w-full ${
                    isIpadScreen ? "max-w-md" : "max-w-sm"
                  } bg-amber-950/70 border border-amber-500/40 rounded-xl px-3 py-2 text-center backdrop-blur-md shadow-lg`}
                >
                  <p className="text-[10px] font-black text-amber-400 uppercase tracking-widest mb-0.5">
                    {t("game_guest_title")}
                  </p>
                  <p className="text-[9px] text-slate-300 leading-snug">{t("game_guest_desc")}</p>
                </div>
              )}

              {tacScore < 1500 ? (
                <button
                  disabled
                  className={`w-full ${
                    isIpadScreen ? "max-w-md" : "max-w-sm"
                  } py-2.5 bg-slate-800/80 border border-slate-700 text-slate-500 font-black tracking-widest uppercase rounded-xl shadow-lg cursor-not-allowed flex flex-col items-center justify-center gap-0.5`}
                >
                  <span className="text-xs sm:text-sm">{t("game_single_locked")}</span>
                  <span className="text-[9px] text-slate-500 normal-case tracking-normal">
                    {t("game_single_locked_sub")}
                  </span>
                </button>
              ) : (
                <button
                  onClick={attemptStartNewGame}
                  className={`w-full ${
                    isIpadScreen ? "max-w-md" : "max-w-sm"
                  } py-3 sm:py-3.5 bg-gradient-to-r from-orange-600 to-orange-500 hover:from-orange-500 hover:to-orange-400 text-white font-black text-sm tracking-widest uppercase rounded-xl shadow-[0_0_25px_rgba(255,119,0,0.4)] hover:scale-[1.02] active:scale-95 transition-all`}
                >
                  {t("game_new_single")}
                </button>
              )}

              {hasValidSave && (
                <button
                  onClick={() => {
                    if (loadGame()) setIsMenuOpen(false);
                  }}
                  className={`w-full ${
                    isIpadScreen ? "max-w-md" : "max-w-sm"
                  } py-2.5 bg-gradient-to-r from-emerald-600 to-green-600 hover:from-emerald-500 hover:to-green-500 text-white rounded-xl shadow-[0_0_25px_rgba(16,185,129,0.4)] hover:scale-[1.02] active:scale-95 transition-all flex flex-col items-center justify-center gap-1`}
                >
                  <span className="font-black tracking-widest uppercase text-sm">
                    {t("game_continue_match")}
                  </span>
                  <span className="text-[9px] font-bold text-emerald-100 uppercase tracking-widest bg-black/25 px-2 py-0.5 rounded border border-emerald-400/30 text-center">
                    {savedMatchSubtext}
                  </span>
                </button>
              )}

              <button
                onClick={() => setIsTourOpen(true)}
                className={`w-full ${
                  isIpadScreen ? "max-w-md" : "max-w-sm"
                } py-3 sm:py-3.5 bg-gradient-to-r from-fuchsia-600 to-purple-600 hover:from-fuchsia-500 hover:to-purple-500 text-white font-black text-sm tracking-widest uppercase rounded-xl shadow-[0_0_20px_rgba(217,70,239,0.4)] hover:scale-[1.02] active:scale-95 transition-all`}
              >
                {t("game_tour_events")}
              </button>
            </div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {isTourOpen && (
          <motion.div
            initial={{ opacity: 0, y: 50 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 50 }}
            className="absolute inset-0 z-[250] bg-[#02050a] rounded-2xl overflow-hidden pointer-events-auto"
          >
            <TourScreen
              onClose={() => setIsTourOpen(false)}
              onStartMatch={attemptStartTournamentMatch}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* PROFI BANNER */}
      <AnimatePresence>
        {showProfiBanner && (
          <motion.div
            initial={{ x: -800, skewX: 20, opacity: 0 }}
            animate={{ x: 0, skewX: 0, opacity: 1 }}
            exit={{ x: -800, skewX: 20, opacity: 0 }}
            transition={{ type: "spring", stiffness: 450, damping: 25, mass: 0.8 }}
            className="absolute top-24 left-0 right-0 z-[140] pointer-events-none flex justify-center px-4"
          >
            <div
              className="p-[2px] bg-gradient-to-r from-purple-500 via-[#050b14] to-fuchsia-500 shadow-[0_10px_30px_rgba(168,85,247,0.4)]"
              style={{
                clipPath:
                  "polygon(16px 0, calc(100% - 16px) 0, 100% 16px, 100% calc(100% - 16px), calc(100% - 16px) 100%, 16px 100%, 0 calc(100% - 14px), 0 16px)",
              }}
            >
              <div
                className="bg-[#03060c] flex items-center px-6 py-3 sm:px-8 sm:py-4 gap-4 sm:gap-6 relative overflow-hidden"
                style={{
                  clipPath:
                    "polygon(14px 0, calc(100% - 14px) 0, 100% 14px, 100% calc(100% - 14px), calc(100% - 14px) 100%, 14px 100%, 0 calc(100% - 14px), 0 14px)",
                }}
              >
                <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.03)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.03)_1px,transparent_1px)] bg-[size:8px_8px] opacity-30"></div>
                <div className="relative flex items-center justify-center shrink-0">
                  <div className="absolute w-10 h-10 sm:w-12 sm:h-12 rounded-full border border-dashed border-white/30 animate-[spin_4s_linear_infinite]"></div>
                  <div className="absolute w-12 h-12 sm:w-14 sm:h-14 rounded-full border-y-2 border-purple-500 opacity-70"></div>
                  <span className="text-xl sm:text-2xl z-10 font-black text-purple-400 drop-shadow-[0_0_10px_rgba(168,85,247,0.8)]">
                    🔥
                  </span>
                </div>
                <div className="flex flex-col justify-center z-10 leading-tight">
                  <span className="text-lg sm:text-2xl font-black uppercase tracking-widest text-purple-400 drop-shadow-[0_0_8px_rgba(168,85,247,0.5)]">
                    {t("game_pro_league_active")}
                  </span>
                  <span className="text-sm sm:text-lg font-black uppercase tracking-widest text-fuchsia-400 drop-shadow-[0_0_8px_rgba(217,70,239,0.5)]">
                    {t("game_no_tactic_lines")}
                  </span>
                </div>
                <div className="absolute right-2 sm:right-3 top-1/2 -translate-y-1/2 flex flex-col gap-1.5 opacity-60">
                  <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-fuchsia-500 rounded-full shadow-[0_0_5px_rgba(217,70,239,1)]"></div>
                  <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-fuchsia-500 rounded-full shadow-[0_0_5px_rgba(217,70,239,1)]"></div>
                  <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-fuchsia-500 rounded-full shadow-[0_0_5px_rgba(217,70,239,1)]"></div>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ROOKIE BANNER */}
      <AnimatePresence>
        {showRookieBanner && (
          <motion.div
            initial={{ x: -800, skewX: 20, opacity: 0 }}
            animate={{ x: 0, skewX: 0, opacity: 1 }}
            exit={{ x: -800, skewX: 20, opacity: 0 }}
            transition={{ type: "spring", stiffness: 450, damping: 25, mass: 0.8 }}
            className="absolute top-24 left-0 right-0 z-[140] pointer-events-none flex justify-center px-4"
          >
            <div
              className="p-[2px] bg-gradient-to-r from-emerald-500 via-[#050b14] to-cyan-500 shadow-[0_10px_30px_rgba(16,185,129,0.35)]"
              style={{
                clipPath:
                  "polygon(16px 0, calc(100% - 16px) 0, 100% 16px, 100% calc(100% - 16px), calc(100% - 16px) 100%, 16px 100%, 0 calc(100% - 14px), 0 16px)",
              }}
            >
              <div
                className="bg-[#03060c] flex items-center px-6 py-3 sm:px-8 sm:py-4 gap-4 sm:gap-6 relative overflow-hidden"
                style={{
                  clipPath:
                    "polygon(14px 0, calc(100% - 14px) 0, 100% 14px, 100% calc(100% - 14px), calc(100% - 14px) 100%, 14px 100%, 0 calc(100% - 14px), 0 14px)",
                }}
              >
                <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.03)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.03)_1px,transparent_1px)] bg-[size:8px_8px] opacity-30"></div>
                <div className="relative flex items-center justify-center shrink-0">
                  <div className="absolute w-10 h-10 sm:w-12 sm:h-12 rounded-full border border-dashed border-white/30 animate-[spin_4s_linear_infinite]"></div>
                  <div className="absolute w-12 h-12 sm:w-14 sm:h-14 rounded-full border-y-2 border-emerald-400 opacity-70"></div>
                  <span className="text-xl sm:text-2xl z-10 font-black text-emerald-400 drop-shadow-[0_0_10px_rgba(16,185,129,0.8)]">
                    💡
                  </span>
                </div>
                <div className="flex flex-col justify-center z-10 leading-tight">
                  <span className="text-base sm:text-xl font-black uppercase tracking-widest text-emerald-400 drop-shadow-[0_0_8px_rgba(16,185,129,0.5)]">
                    {lang === "en"
                      ? "ROOKIE COACH ACTIVE"
                      : lang === "es"
                      ? "COACH ROOKIE ACTIVO"
                      : "ROOKIE-COACH AKTIV"}
                  </span>
                  <span className="text-xs sm:text-sm font-black uppercase tracking-widest text-cyan-400 drop-shadow-[0_0_8px_rgba(6,182,212,0.5)]">
                    {lang === "en"
                      ? "AUTO-PARTNER & SHOT GUIDE (< 2000 TS)"
                      : lang === "es"
                      ? "AUTO-COMPAÑERO Y GUÍA (< 2000 TS)"
                      : "PARTNER-AUTOMATIK & ZIELHILFE (< 2000 TS)"}
                  </span>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* TRON FLASH BANNER */}
      <AnimatePresence>
        {flashMsg &&
          !isMenuOpen &&
          (() => {
            let rawText = flashMsg.text;
            let icon = "✓";

            const firstChar = rawText.charAt(0);
            if (["⭐", "❌", "⚠️", "✓", "🏆", "💥", "🎯", "🛡️", "⚡", "💡", "📘"].includes(firstChar)) {
              icon = firstChar;
              rawText = rawText.slice(1).trim();
            } else if (
              rawText.includes("KI ") ||
              rawText.includes("Gegner:") ||
              rawText.includes("Opponent:") ||
              rawText.includes("Rival:")
            ) {
              icon = "🤖";
            }

            const words = rawText.split(" ");
            const mid = Math.ceil(words.length / 2);
            const line1 = words.slice(0, mid).join(" ");
            const line2 = words.slice(mid).join(" ");

            const isError = flashMsg.color.includes("red");
            const isWarning = flashMsg.color.includes("amber");

            let leftGlow = "from-[#00f0ff]";
            let iconColor = "text-[#00f0ff] drop-shadow-[0_0_10px_rgba(0,240,255,0.8)]";
            let line1Color = "text-[#00f0ff] drop-shadow-[0_0_8px_rgba(0,240,255,0.5)]";
            const rightGlow = "to-[#ff7700]";
            const line2Color = "text-[#ff7700] drop-shadow-[0_0_8px_rgba(255,119,0,0.5)]";

            if (isError) {
              leftGlow = "from-red-500";
              iconColor = "text-red-500 drop-shadow-[0_0_10px_rgba(239,68,68,0.8)]";
              line1Color = "text-red-400 drop-shadow-[0_0_8px_rgba(239,68,68,0.5)]";
            } else if (isWarning) {
              leftGlow = "from-amber-400";
              iconColor = "text-amber-400 drop-shadow-[0_0_10px_rgba(251,191,36,0.8)]";
              line1Color = "text-amber-300 drop-shadow-[0_0_8px_rgba(251,191,36,0.5)]";
            }

            return (
              <motion.div
                initial={{ x: 800, skewX: -20, opacity: 0 }}
                animate={{ x: 0, skewX: 0, opacity: 1 }}
                exit={{ x: -800, skewX: 20, opacity: 0 }}
                transition={{ type: "spring", stiffness: 450, damping: 25, mass: 0.8 }}
                className="absolute top-6 left-0 right-0 z-[150] pointer-events-none flex justify-center px-4"
              >
                <div
                  className={`p-[2px] bg-gradient-to-r ${leftGlow} via-[#050b14] ${rightGlow} shadow-[0_10px_30px_rgba(0,0,0,0.8)]`}
                  style={{
                    clipPath:
                      "polygon(16px 0, calc(100% - 16px) 0, 100% 16px, 100% calc(100% - 16px), calc(100% - 16px) 100%, 16px 100%, 0 calc(100% - 14px), 0 16px)",
                  }}
                >
                  <div
                    className="bg-[#03060c] flex items-center px-6 py-3 sm:px-8 sm:py-4 gap-4 sm:gap-6 relative overflow-hidden"
                    style={{
                      clipPath:
                        "polygon(14px 0, calc(100% - 14px) 0, 100% 14px, 100% calc(100% - 14px), calc(100% - 14px) 100%, 14px 100%, 0 calc(100% - 14px), 0 14px)",
                    }}
                  >
                    <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.03)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.03)_1px,transparent_1px)] bg-[size:8px_8px] opacity-30"></div>
                    <div className="relative flex items-center justify-center shrink-0">
                      <div className="absolute w-10 h-10 sm:w-12 sm:h-12 rounded-full border border-dashed border-white/30 animate-[spin_4s_linear_infinite]"></div>
                      <div
                        className={`absolute w-12 h-12 sm:w-14 sm:h-14 rounded-full border-y-2 ${
                          isError
                            ? "border-red-500"
                            : isWarning
                            ? "border-amber-400"
                            : "border-[#00f0ff]"
                        } opacity-70`}
                      ></div>
                      <span className={`text-xl sm:text-2xl z-10 font-black ${iconColor}`}>
                        {icon}
                      </span>
                    </div>
                    <div className="flex flex-col justify-center z-10 leading-tight">
                      <span
                        className={`text-lg sm:text-2xl font-black uppercase tracking-widest ${line1Color}`}
                      >
                        {line1}
                      </span>
                      {line2 && (
                        <span
                          className={`text-lg sm:text-2xl font-black uppercase tracking-widest ${line2Color}`}
                        >
                          {line2}
                        </span>
                      )}
                    </div>
                    <div className="absolute right-2 sm:right-3 top-1/2 -translate-y-1/2 flex flex-col gap-1.5 opacity-60">
                      <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-orange-500 rounded-full shadow-[0_0_5px_rgba(255,119,0,1)]"></div>
                      <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-orange-500 rounded-full shadow-[0_0_5px_rgba(255,119,0,1)]"></div>
                      <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-orange-500 rounded-full shadow-[0_0_5px_rgba(255,119,0,1)]"></div>
                    </div>
                  </div>
                </div>
              </motion.div>
            );
          })()}
      </AnimatePresence>

      {/* GAME OVER OVERLAY */}
      <AnimatePresence>
        {showGameOverUI && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-[100] bg-black/95 backdrop-blur-md rounded-2xl border border-orange-500/50 pointer-events-auto overflow-y-auto custom-scrollbar"
          >
            <div className="min-h-full flex flex-col p-4 sm:p-8">
              <div className="m-auto flex flex-col items-center w-full max-w-5xl space-y-6 sm:space-y-8 py-6">
                {activeTournamentId && (
                  <div className="bg-purple-900/50 border border-purple-500 px-6 py-2 rounded-full mb-[-1rem]">
                    <span className="text-purple-300 font-black uppercase tracking-widest text-xs">
                      {t("game_tournament_word")}{" "}
                      {activeTournamentRound === 3
                        ? t("game_round_f")
                        : activeTournamentRound === 2
                        ? t("game_round_sf")
                        : t("game_round_qf")}
                    </span>
                  </div>
                )}

                <div className="text-center">
                  <h2 className="text-4xl sm:text-5xl font-black mb-2 uppercase tracking-widest drop-shadow-[0_0_20px_rgba(255,255,255,0.5)]">
                    {playerScore > aiScore ? (
                      <span className="text-emerald-400">{t("game_you_win")}</span>
                    ) : (
                      <span className="text-red-500">
                        💀 {activeAiProfile.teamName} {t("game_ai_wins")}
                      </span>
                    )}
                  </h2>
                  <p className="text-slate-300 text-lg font-bold">
                    {t("game_final_score_tb")} {playerScore} : {aiScore}
                  </p>

                  <div className="mt-4 flex flex-wrap justify-center gap-3">
                    <div className="bg-slate-800/50 border border-slate-700/50 px-6 py-2 rounded-lg flex flex-col items-center shadow-lg">
                      <span className="text-[10px] text-slate-500 uppercase tracking-widest font-black">
                        {t("game_match_duration")}
                      </span>
                      <span className="text-xl text-white font-black tracking-wider">
                        ⏱️ {formatMatchTime(matchSeconds)}
                      </span>
                    </div>

                    {earnedItemXp > 0 && (
                      <div className="bg-cyan-950/40 border border-cyan-500/40 px-6 py-2 rounded-lg flex flex-col items-center shadow-lg">
                        <span className="text-[10px] text-cyan-400 uppercase tracking-widest font-black">
                          {t("rpg_xp_label")}
                        </span>
                        <span className="text-xl text-white font-black tracking-wider">
                          ⚡ +{earnedItemXp} XP
                        </span>
                      </div>
                    )}
                  </div>

                  {activeTournamentId &&
                    playerScore < aiScore &&
                    getContinueFee(activeTournamentId, activeTournamentRound) !== null &&
                    !retryUsed && (
                      <div className="mt-8 flex flex-col items-center w-full max-w-sm mx-auto">
                        <div className="w-full h-px bg-gradient-to-r from-transparent via-amber-500/50 to-transparent mb-4"></div>
                        <span className="text-amber-400 font-black uppercase tracking-widest text-sm mb-2 drop-shadow-[0_0_8px_rgba(245,158,11,0.5)]">
                          {t("game_second_chance_q")}
                        </span>
                        <p className="text-[10px] text-slate-400 text-center mb-4 leading-relaxed">
                          {t("game_second_chance_desc")}
                        </p>

                        <button
                          disabled={
                            currentTacPoints <
                              getContinueFee(activeTournamentId, activeTournamentRound)! ||
                            isProcessingRetry
                          }
                          onClick={handleBuySecondChance}
                          className={`w-full py-4 rounded-xl font-black uppercase tracking-widest transition-all ${
                            currentTacPoints >=
                              getContinueFee(activeTournamentId, activeTournamentRound)! &&
                            !isProcessingRetry
                              ? "bg-amber-500 hover:bg-amber-400 text-black shadow-[0_0_15px_rgba(245,158,11,0.5)] hover:scale-105 active:scale-95"
                              : "bg-slate-800 text-slate-500 cursor-not-allowed"
                          }`}
                        >
                          {isProcessingRetry
                            ? t("game_buying")
                            : currentTacPoints <
                              getContinueFee(activeTournamentId, activeTournamentRound)!
                            ? `${t("game_not_enough_tp")} (${getContinueFee(
                                activeTournamentId,
                                activeTournamentRound
                              )} ${t("game_needed")})`
                            : `${t("game_replay_match")} (${getContinueFee(
                                activeTournamentId,
                                activeTournamentRound
                              )} TP)`}
                        </button>
                      </div>
                    )}
                </div>

                <div className="flex flex-col lg:flex-row gap-4 sm:gap-6 items-stretch justify-center w-full mt-6">
                  <div className="flex-1 flex flex-col gap-4 w-full">
                    <div className="flex-1 flex flex-col items-center justify-center bg-[#050b14] border border-slate-700/50 p-6 rounded-2xl shadow-[inset_0_0_20px_rgba(0,0,0,0.8)] w-full">
                      <span className="text-slate-400 text-xs font-black uppercase tracking-widest mb-4">
                        {t("game_your_tacscore")}
                      </span>
                      <div className="flex flex-col items-center gap-3">
                        <span className="text-6xl font-black text-white drop-shadow-[0_0_15px_rgba(255,255,255,0.2)]">
                          {tacScore}
                        </span>
                        <div
                          className={`px-5 py-1.5 rounded-full border ${
                            lastScoreChange > 0
                              ? "bg-emerald-900/30 border-emerald-500/50 text-emerald-400"
                              : "bg-red-900/30 border-red-500/50 text-red-500"
                          }`}
                        >
                          <span className="text-lg font-black tracking-widest whitespace-nowrap">
                            {lastScoreChange > 0 ? `+${lastScoreChange}` : lastScoreChange}{" "}
                            {t("game_points_label")}
                          </span>
                        </div>
                      </div>
                    </div>

                    {activeTournamentId && (
                      <div className="flex-1 flex flex-col items-center justify-center bg-[#050b14] border border-amber-900/50 p-4 rounded-2xl shadow-[inset_0_0_20px_rgba(245,158,11,0.1)] w-full">
                        <span className="text-amber-500/70 text-[10px] font-black uppercase tracking-widest mb-2">
                          {t("game_prize_money")} {activeTournamentRound})
                        </span>
                        <div className="flex flex-col items-center gap-1">
                          <span className="text-4xl font-black text-amber-400 drop-shadow-[0_0_15px_rgba(245,158,11,0.4)]">
                            +{earnedTP}
                          </span>
                          <span className="text-[10px] text-amber-500 font-bold uppercase tracking-widest">
                            TacPoints
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="flex-[1.5] w-full bg-[#050b14] border border-slate-700/50 rounded-2xl overflow-hidden shadow-[inset_0_0_20px_rgba(0,0,0,0.8)] flex flex-col">
                    <div className="bg-slate-800/50 py-2.5 text-center border-b border-slate-700/50 shrink-0">
                      <span className="text-slate-300 text-[10px] font-black uppercase tracking-widest">
                        {t("game_match_outcome")}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 text-center divide-x divide-slate-700/50">
                      <div className="py-2 flex flex-col justify-center bg-slate-900/40">
                        <span className="text-[10px] font-black text-cyan-400 uppercase tracking-widest">
                          {userTeamName}
                        </span>
                      </div>
                      <div className="py-2 flex flex-col justify-center bg-slate-900/20">
                        <span className="text-[9px] font-bold text-slate-500 uppercase tracking-widest">
                          {t("game_metric")}
                        </span>
                      </div>
                      <div className="py-2 flex flex-col justify-center bg-slate-900/40">
                        <span className="text-[10px] font-black text-red-400 uppercase tracking-widest">
                          {activeAiProfile.teamName}
                        </span>
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.player.aces}
                      </div>
                      <div className="py-2.5 text-orange-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex items-center justify-center border-t border-slate-700/50">
                        {t("game_aces")}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.ai.aces}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.player.winners}
                      </div>
                      <div className="py-2.5 text-emerald-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex items-center justify-center border-t border-slate-700/50">
                        {t("game_winners")}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.ai.winners}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.player.unforcedErrors}
                      </div>
                      <div className="py-2.5 text-red-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex items-center justify-center border-t border-slate-700/50">
                        {t("game_errors")}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.ai.unforcedErrors}
                      </div>
                    </div>
                    <div className="bg-slate-800/80 py-2.5 text-center border-y border-slate-700/50 shrink-0 mt-2">
                      <span className="text-slate-300 text-[10px] font-black uppercase tracking-widest">
                        {t("game_all_shots")}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 text-center divide-x divide-slate-700/50 mb-2">
                      <div className="py-2 text-slate-300 text-sm font-black flex items-center justify-center">
                        {matchStats.player.totalShots}
                      </div>
                      <div className="py-2 text-slate-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex items-center justify-center">
                        {t("game_total")}
                      </div>
                      <div className="py-2 text-slate-300 text-sm font-black flex items-center justify-center">
                        {matchStats.ai.totalShots}
                      </div>
                      <StatCell
                        val={matchStats.player.shotsPerfect}
                        total={matchStats.player.totalShots}
                      />
                      <div className="py-2 text-cyan-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex flex-col items-center justify-center border-t border-slate-700/50">
                        <span>{t("game_perfect")}</span>
                        <span className="text-[7px] opacity-60">⭐</span>
                      </div>
                      <StatCell val={matchStats.ai.shotsPerfect} total={matchStats.ai.totalShots} />
                      <StatCell
                        val={matchStats.player.shotsSuccess}
                        total={matchStats.player.totalShots}
                      />
                      <div className="py-2 text-emerald-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex flex-col items-center justify-center border-t border-slate-700/50">
                        <span>{t("game_solid")}</span>
                        <span className="text-[7px] opacity-60">✓</span>
                      </div>
                      <StatCell val={matchStats.ai.shotsSuccess} total={matchStats.ai.totalShots} />
                      <StatCell
                        val={matchStats.player.shotsRecovery}
                        total={matchStats.player.totalShots}
                      />
                      <div className="py-2 text-amber-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex flex-col items-center justify-center border-t border-slate-700/50">
                        <span>{t("game_shaky")}</span>
                        <span className="text-[7px] opacity-60">⚠️</span>
                      </div>
                      <StatCell
                        val={matchStats.ai.shotsRecovery}
                        total={matchStats.ai.totalShots}
                      />
                      <StatCell
                        val={matchStats.player.shotsError}
                        total={matchStats.player.totalShots}
                      />
                      <div className="py-2 text-red-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex flex-col items-center justify-center border-t border-slate-700/50">
                        <span>{t("game_miss")}</span>
                        <span className="text-[7px] opacity-60">❌</span>
                      </div>
                      <StatCell val={matchStats.ai.shotsError} total={matchStats.ai.totalShots} />
                    </div>
                  </div>
                </div>

                {/* MATCH-KARTE TEILEN BUTTON */}
                <button
                  onClick={() =>
                    setSharePayload({
                      mode: "match_result",
                      playerScore,
                      aiScore,
                      opponentTeam: activeAiProfile.teamName,
                      tacScore,
                      isWin: playerScore > aiScore,
                      userName: playerName,
                    })
                  }
                  className="w-full sm:w-auto px-8 py-4 bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/60 text-cyan-300 font-black tracking-widest uppercase text-xs rounded-xl shadow-[0_0_20px_rgba(6,182,212,0.2)] hover:scale-105 active:scale-95 transition-all shrink-0"
                >
                  {lang === "en"
                    ? "📤 Share Match Card"
                    : lang === "es"
                    ? "📤 Compartir Tarjeta"
                    : "📤 Match-Karte teilen"}
                </button>

                {activeTournamentId ? (
                  <button
                    onClick={() => {
                      clearAllTimeouts();
                      const tourIdToClean = activeTournamentId;
                      setIsTourOpen(true);
                      setShowGameOverUI(false);
                      setPlayIntro(false);
                      setIsIntroPlaying(false);
                      activeTournamentIdRef.current = null;
                      setActiveTournamentId(null);

                      if (playerScore < aiScore) {
                        const savedTourStamina = JSON.parse(
                          localStorage.getItem("tacpadel_tour_stamina") || "{}"
                        );
                        if (tourIdToClean && savedTourStamina[tourIdToClean]) {
                          delete savedTourStamina[tourIdToClean];
                          localStorage.setItem(
                            "tacpadel_tour_stamina",
                            JSON.stringify(savedTourStamina)
                          );
                        }

                        supabase.auth.getSession().then(({ data: { session } }) => {
                          if (session?.user) {
                            supabase
                              .from("tour_progress")
                              .update({ status: "eliminated" })
                              .eq("user_id", session.user.id)
                              .eq("tournament_id", tourIdToClean);
                          }
                        });
                      }
                    }}
                    className="w-full sm:w-auto px-8 sm:px-10 py-4 sm:py-5 bg-gradient-to-r from-purple-600 to-fuchsia-600 hover:from-purple-500 hover:to-fuchsia-500 text-white font-black tracking-widest uppercase rounded-xl shadow-[0_0_30px_rgba(217,70,239,0.4)] hover:scale-105 active:scale-95 transition-all shrink-0"
                  >
                    {playerScore < aiScore ? t("game_give_up_back_tour") : t("game_back_tour")}
                  </button>
                ) : (
                  <div className="flex flex-col sm:flex-row gap-4 w-full sm:w-auto justify-center">
                    {tacScore < 1500 ? (
                      <button
                        disabled
                        className="w-full sm:w-auto px-8 sm:px-10 py-3 bg-slate-800/80 border border-slate-700 text-slate-500 font-black tracking-widest uppercase rounded-xl shadow-lg cursor-not-allowed flex flex-col items-center justify-center gap-1 shrink-0"
                      >
                        <span className="text-sm">{t("game_match_locked_1500")}</span>
                        <span className="text-[8px] text-slate-500 normal-case tracking-normal">
                          {t("game_single_locked_sub")}
                        </span>
                      </button>
                    ) : (
                      <button
                        onClick={startNewGame}
                        className="w-full sm:w-auto px-8 sm:px-10 py-4 sm:py-5 bg-gradient-to-r from-orange-600 to-orange-500 hover:from-orange-500 hover:to-orange-400 text-white font-black tracking-widest uppercase rounded-xl shadow-[0_0_30px_rgba(255,119,0,0.4)] hover:scale-105 active:scale-95 transition-all shrink-0"
                      >
                        {t("game_new_match")}
                      </button>
                    )}
                    <button
                      onClick={() => {
                        clearAllTimeouts();
                        setShowGameOverUI(false);
                        setPlayIntro(false);
                        setIsIntroPlaying(false);
                        setIsMenuOpen(true);
                      }}
                      className="w-full sm:w-auto px-8 sm:px-10 py-4 sm:py-5 bg-slate-800 hover:bg-slate-700 text-white font-black tracking-widest uppercase rounded-xl border border-slate-700 shadow-lg hover:scale-105 active:scale-95 transition-all shrink-0"
                    >
                      {t("game_to_menu")}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* --- COURT BEREICH --- */}
      <div
        className={`relative w-full flex-1 ${
          isIpadScreen ? "min-h-[760px]" : "min-h-[400px] sm:min-h-[500px]"
        } overflow-hidden pointer-events-auto`}
      >
        {/* --- AUSDAUER & SPIELERWECHSEL HUD OVERLAY --- */}
        <AnimatePresence>
          {!isMenuOpen && !isIntroPlaying && !gameOver && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 z-30 pointer-events-none"
            >
              {staminaModeEnabled && (
                <>
                  <div className="absolute top-4 left-4 flex flex-col gap-1 w-24 sm:w-32 opacity-80">
                    <div className="flex justify-between items-end">
                      <span className="text-[9px] font-black text-red-400 uppercase tracking-widest drop-shadow-[0_0_5px_rgba(248,113,113,0.8)]">
                        {activeAiProfile.p1}
                      </span>
                      {isOpp1Low && (
                        <span className="text-[8px] text-red-500 font-black animate-pulse drop-shadow-[0_0_5px_rgba(239,68,68,0.8)]">
                          ⚠️ LOW
                        </span>
                      )}
                    </div>
                    <div
                      className={`h-1.5 w-full bg-slate-900/80 rounded-full border overflow-hidden shadow-[0_0_10px_rgba(0,0,0,0.5)] ${
                        isOpp1Low ? "border-red-500/80" : "border-slate-700"
                      }`}
                    >
                      <div
                        className={`h-full transition-[width] duration-500 ease-out ${
                          isOpp1Low
                            ? "bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.8)]"
                            : "bg-gradient-to-r from-red-600 to-red-400"
                        }`}
                        style={{ width: `${opp1Pct}%` }}
                      />
                    </div>
                  </div>

                  <div className="absolute top-4 right-4 flex flex-col gap-1 w-24 sm:w-32 opacity-80 items-end">
                    <div className="flex justify-between items-end w-full flex-row-reverse">
                      <span className="text-[9px] font-black text-red-400 uppercase tracking-widest drop-shadow-[0_0_5px_rgba(248,113,113,0.8)]">
                        {activeAiProfile.p2}
                      </span>
                      {isOpp2Low && (
                        <span className="text-[8px] text-red-500 font-black animate-pulse drop-shadow-[0_0_5px_rgba(239,68,68,0.8)]">
                          ⚠️ LOW
                        </span>
                      )}
                    </div>
                    <div
                      className={`h-1.5 w-full bg-slate-900/80 rounded-full border overflow-hidden shadow-[0_0_10px_rgba(0,0,0,0.5)] ${
                        isOpp2Low ? "border-red-500/80" : "border-slate-700"
                      }`}
                    >
                      <div
                        className={`h-full transition-[width] duration-500 ease-out ml-auto ${
                          isOpp2Low
                            ? "bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.8)]"
                            : "bg-gradient-to-l from-red-600 to-red-400"
                        }`}
                        style={{ width: `${opp2Pct}%` }}
                      />
                    </div>
                  </div>
                </>
              )}

              {/* KLICKBARE SPIELER-KARTE LINKS (DU) */}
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
                  <span
                    className={`text-[10px] font-black uppercase tracking-widest truncate ${
                      isYouSelected
                        ? "text-purple-200 drop-shadow-[0_0_8px_rgba(168,85,247,0.85)]"
                        : "text-purple-400/90"
                    }`}
                  >
                    {playerName}
                  </span>

                  {staminaModeEnabled && isYouLow ? (
                    <span className="text-[9px] text-red-400 font-black animate-pulse shrink-0">
                      ⚠️ LOW
                    </span>
                  ) : canSwitchPlayer && commands.you.run ? (
                    <span className="text-[8px] font-black px-1.5 py-0.5 rounded bg-purple-500/25 border border-purple-400/50 text-purple-200 shrink-0">
                      → {commands.you.run}
                    </span>
                  ) : isYouSelected ? (
                    <span className="w-2 h-2 rounded-full bg-purple-400 shadow-[0_0_8px_rgba(168,85,247,1)] shrink-0" />
                  ) : canSwitchPlayer ? (
                    <span className="text-[9px] font-black text-slate-400 shrink-0">⇄</span>
                  ) : null}
                </div>

                {staminaModeEnabled && (
                  <div
                    className={`h-2 w-full bg-slate-900/90 rounded-full border overflow-hidden shadow-[0_0_10px_rgba(0,0,0,0.8)] ${
                      isYouLow
                        ? "border-red-500/80"
                        : isYouSelected
                        ? "border-purple-400/60"
                        : "border-slate-700"
                    }`}
                  >
                    <div
                      className={`h-full transition-[width] duration-500 ease-out ${
                        isYouLow
                          ? "bg-red-500 shadow-[0_0_15px_rgba(239,68,68,1)] animate-pulse"
                          : "bg-gradient-to-r from-purple-600 to-purple-400 shadow-[0_0_10px_rgba(168,85,247,0.5)]"
                      }`}
                      style={{ width: `${youPct}%` }}
                    />
                  </div>
                )}
              </button>

              {/* KLICKBARE SPIELER-KARTE RECHTS (PARTNER) */}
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
                  <span
                    className={`text-[10px] font-black uppercase tracking-widest truncate ${
                      isPartnerSelected
                        ? "text-cyan-200 drop-shadow-[0_0_8px_rgba(6,182,212,0.85)]"
                        : "text-cyan-400/90"
                    }`}
                  >
                    {partnerName}
                  </span>

                  {staminaModeEnabled && isPartnerLow ? (
                    <span className="text-[9px] text-red-400 font-black animate-pulse shrink-0">
                      ⚠️ LOW
                    </span>
                  ) : canSwitchPlayer && commands.partner.run ? (
                    <span className="text-[8px] font-black px-1.5 py-0.5 rounded bg-cyan-500/25 border border-cyan-400/50 text-cyan-200 shrink-0">
                      → {commands.partner.run}
                    </span>
                  ) : isPartnerSelected ? (
                    <span className="w-2 h-2 rounded-full bg-cyan-400 shadow-[0_0_8px_rgba(6,182,212,1)] shrink-0" />
                  ) : canSwitchPlayer ? (
                    <span className="text-[9px] font-black text-slate-400 shrink-0">⇄</span>
                  ) : null}
                </div>

                {staminaModeEnabled && (
                  <div
                    className={`h-2 w-full bg-slate-900/90 rounded-full border overflow-hidden shadow-[0_0_10px_rgba(0,0,0,0.8)] ${
                      isPartnerLow
                        ? "border-red-500/80"
                        : isPartnerSelected
                        ? "border-cyan-400/60"
                        : "border-slate-700"
                    }`}
                  >
                    <div
                      className={`h-full transition-[width] duration-500 ease-out ml-auto ${
                        isPartnerLow
                          ? "bg-red-500 shadow-[0_0_15px_rgba(239,68,68,1)] animate-pulse"
                          : "bg-gradient-to-l from-cyan-600 to-cyan-400 shadow-[0_0_10px_rgba(6,182,212,0.5)]"
                      }`}
                      style={{ width: `${partnerPct}%` }}
                    />
                  </div>
                )}
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="absolute inset-0 z-10 w-full h-full">
          <ScenarioCourt3D
            arenaModel={currentArenaModel}
            partnerId={activeLoadout.partner.id}
            racketId={activeLoadout.racket.id}
            playIntro={playIntro}
            gameOver={gameOver}
            onIntroFinished={() => {
              setPlayIntro(false);
              setIsIntroPlaying(false);
              if (!isMenuOpen && !gameOver) {
                triggerProfiBanner();

                const info = getServerInfo(playerScore + aiScore);
                if (info.serverId === "you") {
                  showFlash(
                    `${playerName.toUpperCase()} ${t("game_serves_flash")}`,
                    "text-purple-400",
                    3000
                  );
                } else if (info.serverId === "partner") {
                  showFlash(
                    `${partnerName.toUpperCase()} ${t("game_serves_flash")}`,
                    "text-cyan-400",
                    3000
                  );
                } else {
                  showFlash(
                    `${activeAiProfile.teamName.toUpperCase()} ${t("game_serves_flash")}`,
                    "text-red-400",
                    3000
                  );
                }
              }
            }}
            level="Spielzug"
            positions={courtState}
            hasSubmitted={isAnimPhase}
            bestZones={activeScenario ? activeScenario.bestZones : []}
            acceptableZones={
              isRookie && isTimerPhase
                ? activeRadarZones
                : activeScenario
                ? [activeScenario.laufZone]
                : []
            }
            profiMode={isProfi}
            aiDifficulty={effectiveAiDifficulty}
            selectedZone={
              phase === "ai_prepare"
                ? null
                : isAiActive
                ? aiTarget
                : commands[hitterId].target || (isRookie ? "C3" : null)
            }
            selectedLaufZone={commands.you.run}
            selectedPartnerZone={commands.partner.run}
            activeChar={isAiActive ? aiHitterId : activeChar}
            hitterId={isAiActive ? aiHitterId : hitterId}
            isTimerActive={isTimerPhase}
            turnResult={turnResult}
            previewShot={
              phase === "player_planning"
                ? commands[hitterId].shot || (isRookie ? "DRIVE" : null)
                : null
            }
            timerDuration={timerDuration}
            validInterceptZones={validInterceptZones}
            aiTrajectory={aiTrajectory}
            onBallIntercepted={handleBallIntercepted}
            onGlassHit={handleGlassHit}
            onZoneClick={(id) => {
              if (phase === "player_planning" && activeChar === hitterId)
                updateCommand(activeChar, { target: id });
            }}
            onLaufZoneClick={(id) => {
              if (phase === "player_planning" || isTimerPhase)
                updateCommand(activeChar, { run: id });
            }}
            onPlayerClick={(char) => {
              if (phase === "player_planning" || isTimerPhase)
                setActiveChar(char as "you" | "partner");
            }}
            playerScore={playerScore}
            aiScore={aiScore}
            isAiActive={isAiActive}
            phase={phase}
            isTimerPhase={isTimerPhase}
            isPlayerTeamServe={isPlayerTeamServe}
            hidePlayerLabels={!showNameTags}
            userTeamName={userTeamName}
            activeAiProfile={activeAiProfile}
            targetScore={currentTargetScore}
            matchTitle={currentMatchTitle}
            showZoneLabels={isRookie}
            showCourtMarkings={isRookie}
          />
        </div>
      </div>

      {/* --- ACTION BAR (KONSTANTE HÖHE OHNE LAYOUT-SPRUNG) --- */}
      <div
        className={`w-full z-40 bg-[#050b18] border-t border-slate-700 p-2 sm:p-3 shadow-[0_-10px_30px_rgba(0,0,0,0.8)] flex flex-col gap-2 shrink-0 transition-opacity duration-700 ${
          isIntroPlaying || (gameOver && !showGameOverUI)
            ? "opacity-0 pointer-events-none"
            : "opacity-100"
        }`}
      >
        {phase === "ai_prepare" && (
          <div className="flex items-center justify-center gap-2 py-2">
            <div className="w-4 h-4 rounded-full border-t-2 border-red-500 animate-spin" />
            <h3 className="text-red-400 font-black tracking-widest uppercase text-[10px]">
              🤖 {activeAiProfile.teamName}{" "}
              {courtState.ball.type === "PREPARE_SERVE"
                ? t("game_ai_serving")
                : t("game_ai_checking_gaps")}
              ...
            </h3>
          </div>
        )}

        {phase === "player_animating" && !showResultOverlay && (
          <div className="flex items-center justify-center py-2">
            <h3 className="text-orange-400 font-black tracking-widest uppercase text-[10px] animate-pulse">
              {t("game_ball_in_flight")}
            </h3>
          </div>
        )}

        {(phase === "player_planning" || phase === "timer_running") && !gameOver && (
          <>
            <div className="flex items-center justify-between px-1 mb-1 mt-0.5 gap-2">
              <div className="flex items-center gap-2 truncate">
                <span
                  className={`text-[9px] font-black tracking-widest uppercase ${
                    activeChar === "you" ? "text-purple-400" : "text-cyan-400"
                  }`}
                >
                  {activeChar === "you" ? playerName.toUpperCase() : partnerName.toUpperCase()}{" "}
                  {hitterId === activeChar
                    ? courtState.ball.type === "PREPARE_SERVE"
                      ? `(${serveNumber}. ${t("game_serve_num")})`
                      : `(${t("game_hitter_role")})`
                    : `(${t("game_cover_role")})`}
                </span>

                {phase === "player_planning" &&
                  courtState.ball.type !== "PREPARE_SERVE" &&
                  lastBallContactType && (
                    <span
                      className={`text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded border shrink-0 ${
                        lastBallContactType === "after_glass"
                          ? "bg-orange-950/60 border-orange-500/60 text-orange-300"
                          : "bg-emerald-950/60 border-emerald-500/50 text-emerald-300"
                      }`}
                    >
                      {lastBallContactType === "after_glass"
                        ? lang === "en"
                          ? "🪟 AFTER GLASS"
                          : lang === "es"
                          ? "🪟 TRAS CRISTAL"
                          : "🪟 NACH SCHEIBE"
                        : lang === "en"
                        ? "⚡ BEFORE GLASS"
                        : lang === "es"
                        ? "⚡ ANTES CRISTAL"
                        : "⚡ VOR SCHEIBE"}
                    </span>
                  )}

                <span className="hidden sm:inline-block text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-400">
                  🎾 {activeLoadout.racket.name} • ⚡{" "}
                  {focusShotType ? formatShotName(focusShotType, lang) : activeLoadout.shot.badge}
                </span>
              </div>
              <div className="w-2/5 sm:w-1/2 bg-slate-900 rounded-full h-1.5 overflow-hidden border border-slate-800 shrink-0">
                <div
                  ref={progressBarRef}
                  className={`h-full ${isTimerPhase ? "bg-emerald-500 w-full" : "w-0 opacity-0"}`}
                />
              </div>
            </div>

            {/* 🟢 ROOKIE-HILFE 3: Abfang-Radar-Tipp während der Ball fliegt */}
            {isRookie && isTimerPhase && activeRadarZones.length > 0 && (
              <div
                className={`px-2.5 py-1 rounded-lg border text-[9px] font-black uppercase tracking-wider text-center animate-pulse ${
                  hasGlassLock
                    ? "bg-orange-950/50 border-orange-500/50 text-orange-300"
                    : "bg-emerald-950/50 border-emerald-500/40 text-emerald-300"
                }`}
              >
                {hasGlassLock
                  ? lang === "en"
                    ? `🪟 Off the glass! Catch rebound in zone ${activeRadarZones.slice(0, 2).join(" or ")}!`
                    : lang === "es"
                    ? `🪟 ¡Rebote en cristal! Atrápala en zona ${activeRadarZones.slice(0, 2).join(" o ")}!`
                    : `🪟 Scheiben-Abpraller! Fang den Ball in Zone ${activeRadarZones.slice(0, 2).join(" oder ")} ab!`
                  : lang === "en"
                  ? `🎯 Coach Radar: Move ${activeChar === "you" ? playerName : partnerName} to zone ${activeRadarZones.slice(0, 2).join(" or ")}!`
                  : lang === "es"
                  ? `🎯 Radar Coach: ¡Mueve a ${activeChar === "you" ? playerName : partnerName} a la zona ${activeRadarZones.slice(0, 2).join(" o ")}!`
                  : `🎯 Coach-Radar: Lauf mit ${activeChar === "you" ? playerName : partnerName} in Zone ${activeRadarZones.slice(0, 2).join(" oder ")}!`}
              </div>
            )}

            {isTimerPhase ? (
              <div
                className={`w-full mb-2 min-h-[42px] px-3 py-1.5 rounded-lg border flex items-center justify-between gap-2 transition-colors ${
                  hasGlassLock
                    ? "bg-orange-950/45 border-orange-500/60 shadow-[0_0_12px_rgba(249,115,22,0.2)]"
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
                      ? lang === "en"
                        ? "🪟 GLASS HIT — TAP ORANGE REBOUND ZONE"
                        : lang === "es"
                        ? "🪟 CRISTAL — TOCA ZONA NARANJA"
                        : "🪟 SCHEIBE — ORANGES FELD ANTIPPEN"
                      : lang === "en"
                      ? `⚡ TAP INTERCEPT ZONE (${activeChar === "you" ? playerName : partnerName})`
                      : lang === "es"
                      ? `⚡ TOCA ZONA DE DEFENSA (${activeChar === "you" ? playerName : partnerName})`
                      : `⚡ ABFANG-FELD ANTIPPEN (${activeChar === "you" ? playerName : partnerName})`}
                  </span>
                  <span className="text-[8px] font-bold text-slate-400 truncate">
                    {lang === "en"
                      ? "Switch player via the cards above"
                      : lang === "es"
                      ? "Cambia de jugador con las tarjetas de arriba"
                      : "Spielerwechsel über die Namenskarten oben"}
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
              <div className="grid grid-cols-3 gap-1.5 mb-2 min-h-[42px]">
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
                          ? commands[activeChar].shot === focusShotType
                            ? `⚡ ${formatShotName(commands[activeChar].shot!, lang)}`
                            : formatShotName(commands[activeChar].shot!, lang)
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
                      {hitterId === "you" ? playerName : partnerName} {t("game_has_ball")}
                    </span>
                  </div>
                )}
              </div>
            )}

            <button
              onClick={onMainButtonClick}
              disabled={(!canSubmit && !needsSupporterConfirm) || isTimerPhase}
              className={`w-full py-2.5 font-black text-[10px] tracking-widest uppercase rounded-lg border transition-all ${
                isTimerPhase
                  ? "bg-slate-900 text-slate-700 border-slate-800 cursor-not-allowed"
                  : canSubmit
                  ? "bg-gradient-to-r from-emerald-600 to-green-600 text-white border-emerald-400/50 shadow-[0_0_15px_rgba(16,185,129,0.3)]"
                  : needsSupporterConfirm
                  ? "bg-emerald-900/50 text-emerald-400 border-emerald-500/50 shadow-[0_0_15px_rgba(16,185,129,0.2)] animate-pulse"
                  : "bg-slate-800 text-slate-500 border-slate-700 cursor-not-allowed"
              }`}
            >
              {isTimerPhase ? t("game_time_running") : submitText}
            </button>
          </>
        )}
      </div>

      {/* SCHLAG-AUSWAHL MODAL */}
      <AnimatePresence>
        {isShotModalOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsShotModalOpen(false)}
              className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-sm pointer-events-auto"
            />
            <motion.div
              drag="y"
              dragConstraints={{ top: 0, bottom: 0 }}
              dragElastic={0.2}
              onDragEnd={(_, info) => {
                if (info.offset.y > 100) setIsShotModalOpen(false);
              }}
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              className={`fixed ${
                isIpadScreen ? "bottom-28" : "bottom-20 lg:bottom-6"
              } left-3 right-3 lg:left-1/2 lg:-translate-x-1/2 lg:w-full lg:max-w-2xl z-[70] bg-[#050b18] border border-orange-500/40 p-5 rounded-3xl shadow-[0_-20px_50px_rgba(0,0,0,0.95)] flex flex-col max-h-[75vh] touch-none pointer-events-auto`}
            >
              <div className="w-12 h-1.5 bg-slate-700 rounded-full mx-auto mb-4 cursor-grab active:cursor-grabbing" />
              <div className="flex justify-between items-center mb-3 gap-2">
                <h3 className="text-sm font-black tracking-widest text-orange-400 uppercase">
                  {t("game_which_shot_modal")}
                </h3>
                <span className="text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">
                  ⚡ {t("game_focus_label")} {activeLoadout.shot.name}
                </span>
              </div>
              <div
                className={`grid ${
                  isRookie ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-3 sm:grid-cols-4"
                } gap-2 overflow-y-auto custom-scrollbar pb-2`}
              >
                {displayedShots.map((shot) => {
                  const isSelected = commands[activeChar].shot === shot;
                  const isFocusShot = shot === focusShotType;
                  const isCoachRecommended = isRookie && rookieShotGuide.recommended.includes(shot);
                  const btnStyle = isSelected
                    ? "bg-orange-600/20 border-orange-500 text-orange-300 shadow-[0_0_10px_rgba(255,119,0,0.2)]"
                    : isCoachRecommended
                    ? "bg-emerald-950/40 border-emerald-500/60 text-emerald-300 shadow-[0_0_10px_rgba(16,185,129,0.15)]"
                    : isFocusShot
                    ? "bg-amber-950/30 border-amber-500/50 text-amber-300 hover:bg-amber-900/40"
                    : "bg-slate-900/40 border-slate-800 text-slate-400 hover:bg-slate-800/60";
                  return (
                    <button
                      key={shot}
                      disabled={isAnimPhase}
                      onClick={() => {
                        updateCommand(activeChar, { shot });
                        setIsShotModalOpen(false);
                      }}
                      className={`w-full flex flex-col items-center justify-center py-3 px-1 rounded-lg border text-[9px] font-black tracking-wider uppercase transition-all duration-200 text-center ${btnStyle}`}
                    >
                      <span>{formatShotName(shot, lang)}</span>
                      {isCoachRecommended && (
                        <span className="text-[7px] text-emerald-400 font-black mt-0.5">
                          💡 COACH
                        </span>
                      )}
                      {isFocusShot && (
                        <span className="text-[7px] text-amber-400 font-black mt-0.5">
                          {t("game_focus_boost")}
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

      {/* ERGEBNIS-OVERLAY NACH SCHLAG / PUNKT */}
      <AnimatePresence>
        {phase === "player_animating" && showResultOverlay && !gameOver && (
          <motion.div
            initial={{ y: 100, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 100, opacity: 0 }}
            transition={{ type: "spring", stiffness: 200, damping: 25 }}
            className={`fixed ${
              isIpadScreen ? "bottom-28" : "bottom-24 lg:bottom-6"
            } left-4 right-4 lg:left-1/2 lg:-translate-x-1/2 lg:w-full lg:max-w-5xl z-50 bg-[#050b18]/95 backdrop-blur-xl border border-slate-700 p-4 sm:p-6 rounded-2xl shadow-[0_-10px_50px_rgba(0,0,0,0.9)] pointer-events-auto`}
          >
            <div
              className={`flex flex-col md:flex-row gap-4 sm:gap-6 items-center ${
                showExplanations ? "justify-between" : "justify-center"
              }`}
            >
              {showExplanations && (
                <div className="flex-1 text-center md:text-left flex flex-col justify-center gap-2">
                  {activeGearBoostMsg && (
                    <div className="inline-flex items-center self-center md:self-start gap-2 px-3 py-1 rounded-full bg-gradient-to-r from-amber-500/20 to-cyan-500/20 border border-amber-400/50 text-amber-300 text-[10px] font-black uppercase tracking-wider shadow-[0_0_15px_rgba(245,158,11,0.25)]">
                      <span>{activeGearBoostMsg}</span>
                    </div>
                  )}
                  <p className="text-slate-200 text-sm sm:text-base leading-relaxed max-w-3xl font-medium">
                    {turnMessage}
                  </p>
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-2.5 w-full md:w-auto items-stretch sm:items-center justify-center shrink-0">
                {canSaveRallyToPlaybook && (
                  <button
                    onClick={handleSaveRallyToPlaybook}
                    disabled={rallySaved}
                    className={`w-full sm:w-auto px-5 py-4 sm:py-5 font-black text-xs tracking-[0.14em] uppercase rounded-xl border transition-all whitespace-nowrap ${
                      rallySaved
                        ? "bg-emerald-950/60 border-emerald-500/50 text-emerald-300 cursor-default"
                        : "bg-cyan-950/60 hover:bg-cyan-900/80 border-cyan-500/50 text-cyan-300 hover:scale-105 active:scale-95 shadow-[0_0_15px_rgba(6,182,212,0.2)]"
                    }`}
                  >
                    {rallySaved ? t("game_pb_saved_btn") : t("game_pb_save_btn")}
                  </button>
                )}

                <button
                  onClick={handleNextTurn}
                  className={`w-full ${
                    showExplanations ? "sm:w-auto" : "max-w-md"
                  } px-10 py-5 bg-white hover:bg-slate-200 text-black font-black text-xs tracking-[0.2em] uppercase rounded-xl shadow-[0_0_20px_rgba(255,255,255,0.2)] hover:scale-105 active:scale-95 whitespace-nowrap`}
                >
                  {isFirstServeFaultOverlay
                    ? lang === "en"
                      ? "2ND SERVE →"
                      : lang === "es"
                      ? "2.º SAQUE →"
                      : "2. AUFSCHLAG →"
                    : turnResult && turnResult.startsWith("error")
                    ? t("game_next_point_btn")
                    : turnResult === "perfect"
                    ? t("game_point_won_btn")
                    : t("game_next_action_ai_btn")}
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* --- SHARE CARD & RATING MODALS --- */}
      <ShareCardModal payload={sharePayload} onClose={() => setSharePayload(null)} />
      <RatingPromptModal isOpen={showRatingModal} onClose={() => setShowRatingModal(false)} />
    </div>
  );
} { motion, AnimatePresence } from "framer-motion";
import { Capacitor } from "@capacitor/core";
import { Haptics } from "@capacitor/haptics";
import { supabase } from "../lib/supabase";

import {
  SHOT_TYPES,
  TurnResult,
  GamePhase,
  Command,
  Scenario,
  getServerInfo,
  evaluatePlayerShot,
  calculateSmartAITurn,
} from "../engine/GameLogic";
import {
  getMatchFlightDurationMs,
  resolveAiPadelIntercept,
  type MatchOutcome,
} from "../lib/glassPhysics";
import { soundManager } from "../lib/SoundManager";
import {
  recordMatchTurn,
  recordMatchDefenseError,
  QualityLevel,
} from "../lib/tacticStats";
import { useEntitlements } from "../lib/entitlements";
import {
  BOARD_V_WIDTH,
  PlaybookDraggableItem,
  PlaybookStudioDrawing,
  PlaybookKeyframe,
  ReplayContext,
  ReplayStep,
  SavedPlay,
  zoneToBoardCoords,
  upsertPlaybookEntry,
} from "../lib/playbook";

import ScenarioCourt3D from "../components/ScenarioCourt3D/ScenarioCourt3D";
import TourScreen from "./TourScreen";
import GameTutorial from "./GameTutorial";
import InGameShopModal from "./InGameShopModal";
import ShareCardModal, { ShareCardPayload } from "./ShareCardModal";
import RatingPromptModal, { shouldShowRatingPrompt } from "./RatingPromptModal";

// --- IMPORTE ---
import { AiProfile, AI_PROFILES } from "../engine/AiProfiles";
import { TOURNAMENTS as LEGACY_TOURNAMENTS } from "../engine/Tournaments";
import { TOURNAMENTS as SEASON1_TOURNAMENTS } from "../engine/TournamentsSeason1";
import {
  calculateLoadoutStats,
  SHOP_PARTNERS,
  normalizeShotId,
  addMatchXpToEquippedLoadout,
} from "../lib/loadout";
import { useTranslation, formatShotName } from "../lib/i18n";

// Kombiniert Season 1 (Priorität) + eventuelle Alt-Turniere für sicheres ID-Lookup
const ALL_TOURNAMENTS = [...SEASON1_TOURNAMENTS, ...LEGACY_TOURNAMENTS];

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

const buildBoardItemsFromCourt = (
  youZone: string,
  partnerZone: string,
  opp1Zone: string,
  opp2Zone: string,
  ballZone: string,
  ballSide: "left" | "right"
): PlaybookDraggableItem[] => {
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
};

const resolveBallArrowType = (
  shotType?: string | null,
  isWallHit?: boolean,
  result?: TurnResult
): "arrow_ball" | "arrow_lob" | "arrow_glass" => {
  const s = (shotType || "").toUpperCase();
  if (s.includes("LOB")) return "arrow_lob";
  if (isWallHit || s === "BAJADA" || result === "error_wall_direct") return "arrow_glass";
  return "arrow_ball";
};

// --- HILFSFUNKTION: Erkennt ausschließlich iPads / große Tablets (niemals Smartphones) ---
const detectIPadViewport = (): boolean => {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isTouchMac = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
  const isIPadUA = /iPad/i.test(ua) || isTouchMac;
  const w = window.innerWidth;
  const h = window.innerHeight;
  const isIPadPortraitSize = w >= 740 && w <= 1100 && h >= 900;
  const isIPadLandscapeSize = isIPadUA && w >= 900 && h >= 700;
  return isIPadPortraitSize || isIPadLandscapeSize;
};

// --- HILFSFUNKTION: Partnernamen aus Shop (oder altem KI-Profil) sauber auflösen ---
const resolvePartnerDisplayName = (rawPartnerId?: string | null): string => {
  const id = rawPartnerId || localStorage.getItem("tacpadel_partner_id") || "partner_rookie";
  const shopPartner = SHOP_PARTNERS.find((p) => p.id === id);
  if (shopPartner) {
    return shopPartner.name.split(" (")[0];
  }
  if (id.includes("-")) {
    const [pId, pNum] = id.split("-");
    const prof = AI_PROFILES.find((p) => p.id === pId);
    if (prof) return pNum === "1" ? prof.p1 : prof.p2;
  }
  return SHOP_PARTNERS[0].name.split(" (")[0];
};

// Ordnet die Shop-ID des Spezial-Fokus dem echten Schlag-Typ im Spiel zu
const getFocusShotType = (shotId?: string | null): string => {
  const s = normalizeShotId(shotId || localStorage.getItem("tacpadel_power_shot")).toLowerCase();
  if (s.includes("volley") || s === "kick_x3") return "VOLLEY";
  if (s.includes("chiquita") || s === "vibora") return "CHIQUITA";
  if (s.includes("bandeja")) return "BANDEJA";
  if (s.includes("defense") || s === "block") return "BLOCK";
  return "";
};

// --- ROOKIE-HILFE 1: Berechnet automatisch die passende Partner-Abdeckung (< 2000 TacScore) ---
const computeAutoPartnerRunZone = (
  hitter: "you" | "partner",
  hitterFromZone: string,
  hitterRunZone: string | null,
  chosenShot: string | null,
  currentPartnerZone: string,
  oppsAtNet: boolean,
  isServeTurn: boolean
): string => {
  if (isServeTurn && currentPartnerZone) {
    return currentPartnerZone;
  }

  const effectiveHitterZone = hitterRunZone || hitterFromZone || "B1";
  const hCol = effectiveHitterZone[0].toUpperCase();
  const hRow = parseInt(effectiveHitterZone[1], 10) || 1;

  let targetCol = "D";
  if (hCol === "D" || hCol === "E") targetCol = "B";
  else if (hCol === "A" || hCol === "B") targetCol = "D";
  else targetCol = hitter === "you" ? "D" : "B";

  const s = (chosenShot || "").toUpperCase();
  let targetRow = hRow >= 3 ? 3 : 1;

  if (["LOB", "CHIQUITA", "AUFSCHLAG", "VOLLEY", "BANDEJA", "VIBORA", "SMASH", "BLOCK"].includes(s)) {
    targetRow = 3;
  } else if (s === "BAJADA") {
    targetRow = oppsAtNet ? 1 : 3;
  } else if (s === "DRIVE") {
    targetRow = hRow >= 3 ? 3 : 1;
  }

  return `${targetCol}${targetRow}`;
};

// --- ROOKIE-HILFE 2: Geführte Schlag-Auswahl & Coach-Empfehlung (< 2000 TacScore) ---
const getRookieShotOptions = (
  hitFromZone: string,
  ballType: string,
  opp1Zone: string,
  opp2Zone: string,
  focusShot: string
): { shots: string[]; recommended: string[] } => {
  if (ballType === "PREPARE_SERVE") {
    return { shots: ["AUFSCHLAG"], recommended: ["AUFSCHLAG"] };
  }

  const row = parseInt(hitFromZone?.[1] || "1", 10);
  const o1Row = parseInt(opp1Zone?.[1] || "1", 10);
  const o2Row = parseInt(opp2Zone?.[1] || "1", 10);
  const oppsAtNet = o1Row >= 3 || o2Row >= 3;
  const incomingUpper = (ballType || "").toUpperCase();
  const isIncomingFast = ["SMASH", "VIBORA", "BAJADA"].includes(incomingUpper);

  let baseShots: string[] = [];
  let recommended: string[] = [];

  if (row <= 2) {
    if (isIncomingFast) {
      baseShots = ["LOB", "BLOCK", "DRIVE", "CHIQUITA"];
      recommended = ["BLOCK", "LOB"];
    } else {
      baseShots = ["LOB", "DRIVE", "CHIQUITA", "BAJADA"];
      recommended = oppsAtNet ? ["LOB", "CHIQUITA"] : ["DRIVE", "BAJADA"];
    }
  } else {
    baseShots = ["VOLLEY", "BANDEJA", "VIBORA", "SMASH", "LOB"];
    recommended = incomingUpper === "LOB" ? ["BANDEJA", "SMASH"] : ["VOLLEY", "VIBORA"];
  }

  if (focusShot && !baseShots.includes(focusShot)) {
    baseShots.push(focusShot);
  }

  return { shots: baseShots, recommended };
};

// --- HAPTICS: Kräftiger, synchroner Impuls bei Punktgewinn ---
const triggerPointWinHaptic = () => {
  if (localStorage.getItem("tacpadel_haptics") === "false") return;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate([120, 40, 180]);
    }
    if (Capacitor.isNativePlatform()) {
      Haptics.vibrate({ duration: 180 }).catch(() => {});
    }
  } catch (e) {}
};

type Stats = {
  winners: number;
  aces: number;
  unforcedErrors: number;
  totalShots: number;
  shotsPerfect: number;
  shotsSuccess: number;
  shotsRecovery: number;
  shotsError: number;
};

type MatchStatsState = { player: Stats; ai: Stats };

const createEmptyStats = (): Stats => ({
  winners: 0,
  aces: 0,
  unforcedErrors: 0,
  totalShots: 0,
  shotsPerfect: 0,
  shotsSuccess: 0,
  shotsRecovery: 0,
  shotsError: 0,
});

const createInitialStats = (): MatchStatsState => ({
  player: createEmptyStats(),
  ai: createEmptyStats(),
});

const MAX_PLAYER_STAMINA = 50;
const STAMINA_REGEN_BETWEEN_ROUNDS = 20;

const getAiMaxStamina = (score: number) => (score >= 4000 ? 60 : score < 2000 ? 35 : 50);

const getZoneDist = (z1: string, z2: string) => {
  if (!z1 || !z2) return 0;
  const c1 = ["A", "B", "C", "D", "E"].indexOf(z1[0]);
  const r1 = parseInt(z1[1]);
  const c2 = ["A", "B", "C", "D", "E"].indexOf(z2[0]);
  const r2 = parseInt(z2[1]);
  return Math.abs(c1 - c2) + Math.abs(r1 - r2);
};

const evalRunTactics = (shot: string, runZone: string, oppsAtNet: boolean = false) => {
  if (!shot || !runZone) return 0;
  const r = parseInt(runZone[1]);
  const s = shot.toUpperCase();

  if (["LOB", "CHIQUITA", "AUFSCHLAG", "SMASH", "VOLLEY", "BANDEJA", "VIBORA", "BLOCK"].includes(s)) {
    return r >= 3 ? 3 : 0;
  }

  if (s === "BAJADA") {
    return oppsAtNet ? (r <= 2 ? 3 : 0) : r >= 3 ? 3 : 0;
  }

  if (["DRIVE"].includes(s)) {
    return r <= 2 ? 3 : 0;
  }
  return 0;
};

// --- COACH-BEWERTUNG: Sprachunabhängige Auswertung pro eigenem Match-Zug ---
const evaluateMatchTurnForCoach = (params: {
  chosenShot: string;
  hitFromPos: string;
  targetPos: string;
  hitterRun: string;
  suppRun: string;
  oppsAtNet: boolean;
  isRuleError: boolean;
  isDugOut: boolean;
  isRookie: boolean;
  result: TurnResult;
}): {
  shotChoiceQuality: QualityLevel;
  placementQuality: QualityLevel;
  executionQuality: QualityLevel;
  positioningQuality: QualityLevel;
  isUnforcedError: boolean;
} => {
  const s = (params.chosenShot || "DRIVE").toUpperCase();
  const hCol = (params.hitFromPos?.[0] || "B").toUpperCase();
  const hRow = parseInt(params.hitFromPos?.[1] || "2", 10);
  const tCol = (params.targetPos?.[0] || "C").toUpperCase();
  const tRow = parseInt(params.targetPos?.[1] || "3", 10);

  const executionQuality: QualityLevel =
    params.result === "perfect"
      ? "perfect"
      : params.result === "success"
      ? "good"
      : params.result === "recovery"
      ? "wobble"
      : "error";

  let shotChoiceQuality: QualityLevel = params.result === "perfect" ? "perfect" : "good";

  if (params.isRuleError) {
    shotChoiceQuality = "error";
  } else if (["VOLLEY", "BLOCK", "SMASH"].includes(s) && hRow <= 2) {
    shotChoiceQuality = "error";
  } else if (["BANDEJA", "VIBORA"].includes(s) && (hRow <= 1 || hRow >= 4)) {
    shotChoiceQuality = "error";
  } else if (s === "BAJADA" && hRow >= 3) {
    shotChoiceQuality = "error";
  } else if (s === "DRIVE" && hRow >= 4) {
    shotChoiceQuality = "error";
  } else if (params.isDugOut) {
    shotChoiceQuality = "wobble";
  }

  let placementQuality: QualityLevel = params.result === "perfect" ? "perfect" : "good";

  if (params.isRuleError) {
    placementQuality = "error";
  } else {
    switch (s) {
      case "AUFSCHLAG": {
        const isCross =
          (["A", "B"].includes(hCol) && ["C", "D", "E"].includes(tCol)) ||
          (["D", "E"].includes(hCol) && ["A", "B", "C"].includes(tCol));
        if (!isCross || (tRow !== 2 && tRow !== 3)) placementQuality = "error";
        else if (tRow === 2 || ["A", "C", "E"].includes(tCol)) placementQuality = "good";
        else placementQuality = "perfect";
        break;
      }
      case "DRIVE":
      case "VOLLEY":
        if (tRow >= 4 && params.oppsAtNet) placementQuality = "error";
        break;
      case "BLOCK":
        if (tRow <= 1) placementQuality = "error";
        break;
      case "LOB":
        if (tRow >= 3) placementQuality = "error";
        else placementQuality = params.oppsAtNet ? "perfect" : "wobble";
        break;
      case "CHIQUITA":
        if (tRow <= 3 || (hRow >= 4 && params.oppsAtNet)) placementQuality = "error";
        else placementQuality = params.oppsAtNet ? "perfect" : "wobble";
        break;
      case "BAJADA":
        if (tRow >= 3) placementQuality = "error";
        else placementQuality = params.oppsAtNet ? "wobble" : "perfect";
        break;
      case "BANDEJA":
        if (tRow >= 4) placementQuality = "error";
        else placementQuality = "perfect";
        break;
      case "VIBORA":
        if (tRow >= 3) placementQuality = "error";
        else placementQuality = tCol === "C" ? "good" : "perfect";
        break;
      case "SMASH":
        if (tRow >= 4) placementQuality = "error";
        else placementQuality = "perfect";
        break;
    }
  }

  const hitterRunOk = evalRunTactics(s, params.hitterRun, params.oppsAtNet) > 0;
  const suppRunOk = params.isRookie
    ? true
    : evalRunTactics(s, params.suppRun, params.oppsAtNet) > 0;

  const positioningQuality: QualityLevel =
    hitterRunOk && suppRunOk
      ? "perfect"
      : hitterRunOk || suppRunOk
      ? "wobble"
      : "error";

  const isUnforcedError =
    params.result === "error_net" ||
    params.result === "error_out" ||
    params.result === "error_wall_direct";

  return {
    shotChoiceQuality,
    placementQuality,
    executionQuality,
    positioningQuality,
    isUnforcedError,
  };
};

const getContinueFee = (tourId: string, currentRound: number) => {
  const tour = ALL_TOURNAMENTS.find((t) => t.id === tourId);
  if (!tour || currentRound > 2) return null;

  const baseFee = tour.entryFee === 0 ? 50 : tour.entryFee;

  if (currentRound === 1) return baseFee;
  if (currentRound === 2) return baseFee * 2;

  return null;
};

export default function GameScreen() {
  const { lang, t } = useTranslation();
  const { entitlements } = useEntitlements();

  // --- ZENTRALES TIMEOUT-MANAGEMENT (verhindert Ghost-Overlays & Phantom-Sounds) ---
  const pendingTimeoutsRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const flashTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      pendingTimeoutsRef.current.delete(id);
      fn();
    }, ms);
    pendingTimeoutsRef.current.add(id);
    return id;
  }, []);

  const clearAllTimeouts = useCallback(() => {
    pendingTimeoutsRef.current.forEach((id) => clearTimeout(id));
    pendingTimeoutsRef.current.clear();
    if (flashTimeoutRef.current) {
      clearTimeout(flashTimeoutRef.current);
      flashTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearAllTimeouts();
    };
  }, [clearAllTimeouts]);

  // --- IPAD SPEZIAL-SKALIERUNG (Greift ausschließlich auf iPads) ---
  const [isIpadScreen, setIsIpadScreen] = useState<boolean>(() => detectIPadViewport());

  useEffect(() => {
    const handleResize = () => setIsIpadScreen(detectIPadViewport());
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const [playerScore, setPlayerScore] = useState<number>(0);
  const [aiScore, setAiScore] = useState<number>(0);
  const [gameOver, setGameOver] = useState<boolean>(false);
  const [showGameOverUI, setShowGameOverUI] = useState<boolean>(false);
  const [isMenuOpen, setIsMenuOpen] = useState<boolean>(true);

  const [isTourOpen, setIsTourOpen] = useState<boolean>(false);
  const [isShopOpen, setIsShopOpen] = useState<boolean>(false);

  // Share-Card & Store-Rating Modals
  const [sharePayload, setSharePayload] = useState<ShareCardPayload | null>(null);
  const [showRatingModal, setShowRatingModal] = useState<boolean>(false);

  // --- PLAYBOOK RALLY-REKORDER (Studio-Keyframes + parallele 3D-ReplaySteps) ---
  const rallyKeyframesRef = useRef<PlaybookKeyframe[]>([]);
  const rallyStepsRef = useRef<ReplayStep[]>([]);
  const [rallySaved, setRallySaved] = useState<boolean>(false);

  const [activeTournamentId, setActiveTournamentId] = useState<string | null>(null);
  const [activeTournamentRound, setActiveTournamentRound] = useState<number>(1);
  const [activeTournamentDifficulty, setActiveTournamentDifficulty] = useState<number>(0);

  // Synchrone Refs gegen Stale-Closures direkt beim Starten / Speichern von Turnier-Matches
  const activeTournamentIdRef = useRef<string | null>(null);
  const activeTournamentRoundRef = useRef<number>(1);
  const activeTournamentDifficultyRef = useRef<number>(0);
  useEffect(() => {
    activeTournamentIdRef.current = activeTournamentId;
    activeTournamentRoundRef.current = activeTournamentRound;
    activeTournamentDifficultyRef.current = activeTournamentDifficulty;
  }, [activeTournamentId, activeTournamentRound, activeTournamentDifficulty]);

  const [earnedTP, setEarnedTP] = useState<number>(0);
  const [earnedItemXp, setEarnedItemXp] = useState<number>(0);

  const [retryUsed, setRetryUsed] = useState<boolean>(false);
  const [isProcessingRetry, setIsProcessingRetry] = useState<boolean>(false);
  const [currentTacPoints, setCurrentTacPoints] = useState<number>(() =>
    parseInt(localStorage.getItem("tacpadel_tac_points") || "0", 10)
  );

  const [abandonWarning, setAbandonWarning] = useState<{
    action: "single" | "tour";
    tourParams?: { tourId: string; round: number; difficulty: number };
  } | null>(null);

  const [showTutorial, setShowTutorial] = useState(false);

  // --- AKTIVES LOADOUT & VISUELLES FEEDBACK FÜR AUSRÜSTUNGS-EFFEKT ---
  const [activeLoadout, setActiveLoadout] = useState(() => calculateLoadoutStats());
  const [activeGearBoostMsg, setActiveGearBoostMsg] = useState<string | null>(null);

  const refreshLoadoutAndPartner = (customPartnerId?: string | null) => {
    const freshLoadout = calculateLoadoutStats(customPartnerId || undefined);
    setActiveLoadout(freshLoadout);
    setPartnerName(resolvePartnerDisplayName(customPartnerId));
    setCurrentTacPoints(parseInt(localStorage.getItem("tacpadel_tac_points") || "0", 10));
    return freshLoadout;
  };

  useEffect(() => {
    const hasSeen = localStorage.getItem("tacpadel_hasSeenGameTutorial");
    if (!hasSeen) {
      setShowTutorial(true);
    }
  }, []);

  const handleTutorialComplete = () => {
    localStorage.setItem("tacpadel_hasSeenGameTutorial", "true");
    setShowTutorial(false);
  };

  const [activeAiProfile, setActiveAiProfile] = useState<AiProfile>(AI_PROFILES[0]);
  const activeAiProfileRef = useRef<AiProfile>(activeAiProfile);
  useEffect(() => {
    activeAiProfileRef.current = activeAiProfile;
  }, [activeAiProfile]);

  const [userTeamName, setUserTeamName] = useState<string>("Dein Team");
  const [partnerName, setPartnerName] = useState<string>(() => resolvePartnerDisplayName());
  const [playerName, setPlayerName] = useState<string>(() => t("home_you_tag"));

  const [userId, setUserId] = useState<string | null>(null);
  const userIdRef = useRef<string | null>(null);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  const [playIntro, setPlayIntro] = useState<boolean>(false);
  const [isIntroPlaying, setIsIntroPlaying] = useState<boolean>(false);
  const [isVisible, setIsVisible] = useState(!document.hidden);
  const isVisibleRef = useRef<boolean>(isVisible);
  useEffect(() => {
    isVisibleRef.current = isVisible;
  }, [isVisible]);

  const [tacScore, setTacScore] = useState<number>(3000);
  const [lastScoreChange, setLastScoreChange] = useState<number>(0);
  const [matchStats, setMatchStats] = useState<MatchStatsState>(() => createInitialStats());
  const [shotHistory, setShotHistory] = useState<string[]>([]);
  const [aiShotHistory, setAiShotHistory] = useState<string[]>([]);
  const [serveNumber, setServeNumber] = useState<1 | 2>(1);

  const currentTargetScore = activeTournamentId
    ? activeTournamentRound === 1
      ? 6
      : activeTournamentRound === 2
      ? 8
      : 10
    : 7;

  const currentMatchTitle = activeTournamentId
    ? activeTournamentRound === 3
      ? t("game_round_f")
      : activeTournamentRound === 2
      ? t("game_round_sf")
      : t("game_round_qf")
    : t("game_tiebreak");

  const [matchSeconds, setMatchSeconds] = useState<number>(0);
  const matchSecondsRef = useRef<number>(0);

  const formatMatchTime = (totalSeconds: number) => {
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  };

  useEffect(() => {
    if (
      gameOver ||
      isMenuOpen ||
      isTourOpen ||
      isShopOpen ||
      !isVisible ||
      showTutorial ||
      abandonWarning
    ) {
      return;
    }
    const interval = setInterval(() => {
      matchSecondsRef.current += 1;
    }, 1000);
    return () => clearInterval(interval);
  }, [gameOver, isMenuOpen, isTourOpen, isShopOpen, isVisible, showTutorial, abandonWarning]);

  const [staminaModeEnabled, setStaminaModeEnabled] = useState<boolean>(true);
  const [stamina, setStamina] = useState({
    you: MAX_PLAYER_STAMINA,
    partner: MAX_PLAYER_STAMINA,
    opp1: getAiMaxStamina(3000),
    opp2: getAiMaxStamina(3000),
  });
  const staminaRef = useRef(stamina);
  useEffect(() => {
    staminaRef.current = stamina;
  }, [stamina]);

  useEffect(() => {
    const savedStaminaSetting = localStorage.getItem("tacpadel_stamina");
    if (savedStaminaSetting === "false") {
      setStaminaModeEnabled(false);
    }
  }, []);

  const effectiveAiDifficulty = activeTournamentId
    ? (activeTournamentDifficulty > 0 ? activeTournamentDifficulty : tacScore) +
      (activeTournamentRound - 1) * 100
    : tacScore;

  const aiMaxStamina = Math.max(
    1,
    Math.floor(getAiMaxStamina(effectiveAiDifficulty) * activeAiProfile.staminaMult)
  );

  const isProfi =
    activeTournamentId !== null ? activeTournamentDifficulty >= 4000 : tacScore >= 4000;

  // --- ROOKIE-MODUS: Aktiv bis 1.999 TacScore (ab 2.000 TacScore alles wie gehabt) ---
  const isRookie = !isProfi && tacScore < 2000;

  const [showProfiBanner, setShowProfiBanner] = useState<boolean>(false);
  const [showRookieBanner, setShowRookieBanner] = useState<boolean>(false);

  const triggerProfiBanner = () => {
    const isProfiMatch =
      activeTournamentIdRef.current !== null
        ? activeTournamentDifficultyRef.current >= 4000
        : tacScore >= 4000;
    const isRookieMatch = !isProfiMatch && tacScore < 2000;

    if (isProfiMatch) {
      setShowProfiBanner(true);
      scheduleTimeout(() => setShowProfiBanner(false), 4000);
    } else if (isRookieMatch) {
      setShowRookieBanner(true);
      scheduleTimeout(() => setShowRookieBanner(false), 4000);
    }
  };

  const [showNameTags] = useState(() => {
    return localStorage.getItem("tacpadel_show_nametags") !== "false";
  });

  const bgmRef = useRef<HTMLAudioElement | null>(null);

  const playSfx = (soundId: string) => {
    if (localStorage.getItem("tacpadel_sound") !== "false") {
      soundManager.play(soundId);
    }
  };

  useEffect(() => {
    const fetchUserScore = async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (session?.user) {
          setUserId(session.user.id);
          userIdRef.current = session.user.id;

          const rawSave = localStorage.getItem("tacpadel_savegame");
          if (rawSave) {
            try {
              const parsedSave = JSON.parse(rawSave);
              if (parsedSave.userId !== session.user.id) {
                localStorage.removeItem("tacpadel_savegame");
              }
            } catch {
              localStorage.removeItem("tacpadel_savegame");
            }
          }

          const { data, error } = await supabase
            .from("user_stats")
            .select(
              "points, tac_points, team_name, partner_id, equipped_racket, equipped_shot, display_name"
            )
            .eq("id", session.user.id)
            .single();

          const defaultName =
            session.user.user_metadata?.display_name ||
            session.user.user_metadata?.full_name ||
            session.user.email?.split("@")[0] ||
            t("player_fallback");

          if (data && !error) {
            setTacScore(data.points);
            localStorage.setItem("tacpadel_score", data.points.toString());

            if (data.tac_points != null) {
              setCurrentTacPoints(data.tac_points);
              localStorage.setItem("tacpadel_tac_points", data.tac_points.toString());
            }

            if (data.display_name) setPlayerName(data.display_name);
            else setPlayerName(defaultName);

            if (data.team_name) setUserTeamName(data.team_name);
            if (data.partner_id) {
              localStorage.setItem("tacpadel_partner_id", data.partner_id);
            }
            if (data.equipped_racket) {
              localStorage.setItem("tacpadel_racket_id", data.equipped_racket);
            }
            if (data.equipped_shot) {
              localStorage.setItem("tacpadel_power_shot", normalizeShotId(data.equipped_shot));
            }
            refreshLoadoutAndPartner(data.partner_id);
            return;
          }
        } else {
          setUserId(null);
          userIdRef.current = null;
          setPlayerName(t("guest_name"));
          setUserTeamName(`Team ${t("guest_name")}`);
          refreshLoadoutAndPartner("partner_rookie");
          localStorage.removeItem("tacpadel_savegame");
          localStorage.removeItem("tacpadel_tour_stamina");
          localStorage.removeItem("tacpadel_score");
          localStorage.removeItem("tacpadel_tac_points");
          return;
        }
      } catch (err) {
        console.log("Konnte Daten nicht von Supabase laden, nutze lokalen Speicher.");
      }

      const saved = localStorage.getItem("tacpadel_score");
      if (saved) setTacScore(parseInt(saved, 10));
      refreshLoadoutAndPartner();
    };
    fetchUserScore();

    const clearGuestData = () => {
      if (!userIdRef.current) {
        localStorage.removeItem("tacpadel_savegame");
        localStorage.removeItem("tacpadel_tour_stamina");
        localStorage.removeItem("tacpadel_score");
        localStorage.removeItem("tacpadel_tac_points");
      }
    };

    window.addEventListener("beforeunload", clearGuestData);
    return () => {
      window.removeEventListener("beforeunload", clearGuestData);
      clearGuestData();
    };
  }, []);

  useEffect(() => {
    const handleVisibilityChange = () => setIsVisible(!document.hidden);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, []);

  useEffect(() => {
    bgmRef.current = new Audio("/sounds/background.mp3");
    bgmRef.current.loop = true;
    bgmRef.current.volume = 0.2;
    return () => {
      if (bgmRef.current) {
        bgmRef.current.pause();
        bgmRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (bgmRef.current) {
      const isMusicEnabled = localStorage.getItem("tacpadel_music") !== "false";
      if (!isMenuOpen && !gameOver && isMusicEnabled && isVisible && !showTutorial) {
        bgmRef.current.play().catch((e) => console.log("Browser blockiert Autoplay:", e));
      } else {
        bgmRef.current.pause();
        if (gameOver) bgmRef.current.currentTime = 0;
      }
    }
  }, [isMenuOpen, gameOver, isVisible, showTutorial]);

  const totalPoints = playerScore + aiScore;
  const { serverId } = getServerInfo(totalPoints);
  const isPlayerTeamServe = serverId === "you" || serverId === "partner";

  const [activeScenario, setActiveScenario] = useState<Scenario | null>(null);

  const [courtState, setCourtState] = useState({
    you: "B1",
    partner: "D4",
    opp1: "B1",
    opp2: "D1",
    ball: { side: "left" as "left" | "right", zone: "B1", type: "PREPARE_SERVE" },
  });
  const courtStateRef = useRef(courtState);
  useEffect(() => {
    courtStateRef.current = courtState;
  }, [courtState]);

  const [phase, setPhase] = useState<GamePhase>("player_planning");
  const phaseRef = useRef<GamePhase>(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const [aiTarget, setAiTarget] = useState<string>("B3");
  const aiTargetRef = useRef(aiTarget);
  useEffect(() => {
    aiTargetRef.current = aiTarget;
  }, [aiTarget]);

  const [aiHitterId, setAiHitterId] = useState<"opp1" | "opp2">("opp1");
  const [validInterceptZones, setValidInterceptZones] = useState<string[]>([]);
  const validInterceptZonesRef = useRef<string[]>([]);
  useEffect(() => {
    validInterceptZonesRef.current = validInterceptZones;
  }, [validInterceptZones]);

  // --- SCHEIBEN-SPERRE & DIFFERENZIERUNG (VOR vs. NACH DER SCHEIBE) ---
  const [hasGlassLock, setHasGlassLock] = useState<boolean>(false);
  const hasGlassLockRef = useRef<boolean>(false);
  const [postGlassZones, setPostGlassZones] = useState<string[]>([]);
  const postGlassZonesRef = useRef<string[]>([]);
  const [lastBallContactType, setLastBallContactType] = useState<
    "before_glass" | "after_glass" | null
  >(null);
  const lastInterceptContextRef = useRef<{
    isAfterGlass: boolean;
    isVolley: boolean;
    hitHeight: number;
  } | null>(null);

  const [aiTrajectory, setAiTrajectory] = useState({
    impactZone: "B3",
    reboundZone: null as string | null,
    isWallHit: false,
  });
  const aiTrajectoryRef = useRef(aiTrajectory);
  useEffect(() => {
    aiTrajectoryRef.current = aiTrajectory;
  }, [aiTrajectory]);

  const [catchStatus, setCatchStatus] = useState<
    "ok" | "missed_time" | "wrong_zone" | "smash_over_head"
  >("ok");
  const [timerDuration, setTimerDuration] = useState<number>(5000);
  const progressBarRef = useRef<HTMLDivElement>(null);

  const [activeChar, setActiveChar] = useState<"you" | "partner">("you");
  const [hitterId, setHitterId] = useState<"you" | "partner">("you");

  const [commands, setCommands] = useState<{ you: Command; partner: Command }>({
    you: { run: null, shot: null, target: null },
    partner: { run: null, shot: null, target: null },
  });
  const commandsRef = useRef(commands);
  useEffect(() => {
    commandsRef.current = commands;
  }, [commands]);

  // 🟢 ROOKIE-HILFE: Provisorisches Schlagziel "C3" setzen, damit der Flugbogen sofort sichtbar ist
  useEffect(() => {
    if (isRookie && phase === "player_planning") {
      setCommands((prev) => {
        if (prev[hitterId].target) return prev;
        return {
          ...prev,
          [hitterId]: {
            ...prev[hitterId],
            target: "C3",
          },
        };
      });
    }
  }, [isRookie, phase, hitterId]);

  const [turnResult, setTurnResult] = useState<TurnResult>(null);
  const [turnTitle, setTurnTitle] = useState<string>("");
  const [turnMessage, setTurnMessage] = useState<string>("");

  const turnResultRef = useRef(turnResult);
  const turnTitleRef = useRef(turnTitle);
  useEffect(() => {
    turnResultRef.current = turnResult;
    turnTitleRef.current = turnTitle;
  }, [turnResult, turnTitle]);

  const [showResultOverlay, setShowResultOverlay] = useState<boolean>(false);
  const [isShotModalOpen, setIsShotModalOpen] = useState<boolean>(false);
  const [lastShotQuality, setLastShotQuality] = useState<TurnResult>(null);

  const [showExplanations, setShowExplanations] = useState<boolean>(true);

  useEffect(() => {
    const saved = localStorage.getItem("tacpadel_show_explanations");
    if (saved === "false") setShowExplanations(false);
  }, []);

  const [flashMsg, setFlashMsg] = useState<{ text: string; color: string } | null>(null);

  const showFlash = (text: string, color: string = "text-white", duration: number = 2000) => {
    if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current);

    setFlashMsg({ text, color });

    flashTimeoutRef.current = setTimeout(() => {
      setFlashMsg(null);
      flashTimeoutRef.current = null;
    }, duration);
  };

  const abortMatchAndPenalize = async () => {
    clearAllTimeouts();
    const savedData = localStorage.getItem("tacpadel_savegame");
    if (!savedData) return;

    const parsed = JSON.parse(savedData);
    const tId = parsed.tournamentId;
    const scoreChange = -50;
    const finalScore = Math.max(0, tacScore + scoreChange);

    setTacScore(finalScore);
    if (userIdRef.current) {
      localStorage.setItem("tacpadel_score", finalScore.toString());
    }
    setLastScoreChange(scoreChange);

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (session?.user) {
        await supabase.from("user_stats").update({ points: finalScore }).eq("id", session.user.id);

        await supabase.from("match_history").insert({
          user_id: session.user.id,
          points: finalScore,
          result: "loss",
          match_type: tId ? "tournament" : "single",
          duration_seconds: parsed.matchSeconds || 0,
        });

        if (tId) {
          await supabase
            .from("tour_progress")
            .update({ status: "eliminated" })
            .eq("user_id", session.user.id)
            .eq("tournament_id", tId);

          const savedTourStamina = JSON.parse(
            localStorage.getItem("tacpadel_tour_stamina") || "{}"
          );
          if (savedTourStamina[tId]) {
            delete savedTourStamina[tId];
            localStorage.setItem("tacpadel_tour_stamina", JSON.stringify(savedTourStamina));
          }
        }
      }
    } catch (err) {
      console.error("Fehler beim Abbrechen des Matches:", err);
    }

    localStorage.removeItem("tacpadel_savegame");
  };

  const hasOwnSavegame = () => {
    if (!userIdRef.current) return false;
    const raw = localStorage.getItem("tacpadel_savegame");
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      return parsed.userId === userIdRef.current;
    } catch {
      return false;
    }
  };

  const attemptStartNewGame = () => {
    if (hasOwnSavegame()) {
      setAbandonWarning({ action: "single" });
    } else {
      localStorage.removeItem("tacpadel_savegame");
      setIsMenuOpen(false);
      startNewGame();
    }
  };

  const attemptStartTournamentMatch = (tourId: string, round: number, difficulty: number = 0) => {
    if (hasOwnSavegame()) {
      setAbandonWarning({ action: "tour", tourParams: { tourId, round, difficulty } });
    } else {
      localStorage.removeItem("tacpadel_savegame");
      handleStartTournamentMatch(tourId, round, difficulty);
    }
  };

  const confirmAbandon = async () => {
    await abortMatchAndPenalize();

    if (abandonWarning?.action === "single") {
      setIsMenuOpen(false);
      startNewGame();
    } else if (abandonWarning?.action === "tour" && abandonWarning.tourParams) {
      const { tourId, round, difficulty } = abandonWarning.tourParams;
      handleStartTournamentMatch(tourId, round, difficulty);
    }
    setAbandonWarning(null);
  };

  const loadGame = () => {
    if (!userIdRef.current) {
      localStorage.removeItem("tacpadel_savegame");
      return false;
    }

    const savedData = localStorage.getItem("tacpadel_savegame");
    if (savedData) {
      clearAllTimeouts();
      setFlashMsg(null);
      setIsShotModalOpen(false);
      setActiveGearBoostMsg(null);

      const parsed = JSON.parse(savedData);

      if (parsed.userId !== userIdRef.current) {
        localStorage.removeItem("tacpadel_savegame");
        return false;
      }

      refreshLoadoutAndPartner();
      rallyKeyframesRef.current = [];
      rallyStepsRef.current = [];
      setRallySaved(false);

      const loadedTourId = parsed.tournamentId || null;
      const loadedTourRound = Number(parsed.tournamentRound) || 1;
      const loadedTourDiff = Number(parsed.tournamentDifficulty) || 0;

      activeTournamentIdRef.current = loadedTourId;
      activeTournamentRoundRef.current = loadedTourRound;
      activeTournamentDifficultyRef.current = loadedTourDiff;
      setActiveTournamentId(loadedTourId);
      setActiveTournamentRound(loadedTourRound);
      setActiveTournamentDifficulty(loadedTourDiff);

      if (parsed.activeAiProfile) {
        activeAiProfileRef.current = parsed.activeAiProfile;
        setActiveAiProfile(parsed.activeAiProfile);
      }

      setPlayerScore(parsed.playerScore);
      setAiScore(parsed.aiScore);
      setCourtState(parsed.courtState);
      setPhase(parsed.phase || "player_planning");

      if (parsed.matchStats) {
        setMatchStats({
          player: { ...createEmptyStats(), ...parsed.matchStats.player },
          ai: { ...createEmptyStats(), ...parsed.matchStats.ai },
        });
      }

      const loadedSeconds = Number(parsed.matchSeconds) || 0;
      matchSecondsRef.current = loadedSeconds;
      setMatchSeconds(loadedSeconds);

      if (staminaModeEnabled) {
        if (parsed.stamina) setStamina(parsed.stamina);
        else {
          const loadedProfile: AiProfile = parsed.activeAiProfile || activeAiProfileRef.current;
          const aiScoreBase = loadedTourId
            ? (loadedTourDiff > 0 ? loadedTourDiff : tacScore) + (loadedTourRound - 1) * 100
            : tacScore;
          const maxAi = Math.floor(getAiMaxStamina(aiScoreBase) * loadedProfile.staminaMult);
          setStamina({
            you: MAX_PLAYER_STAMINA,
            partner: MAX_PLAYER_STAMINA,
            opp1: maxAi,
            opp2: maxAi,
          });
        }
      }

      const total = parsed.playerScore + parsed.aiScore;
      const { serverId: loadedServerId, isRightCourt } = getServerInfo(total);
      let receiverId = "you";
      if (loadedServerId === "opp1" || loadedServerId === "opp2") {
        receiverId = isRightCourt ? "partner" : "you";
      }

      const initialHitter =
        loadedServerId === "you" || loadedServerId === "partner" ? loadedServerId : receiverId;
      const isOurServe =
        parsed.courtState.ball.type === "PREPARE_SERVE" &&
        (loadedServerId === "you" || loadedServerId === "partner");
      resetSelections(initialHitter as "you" | "partner", isOurServe);

      setGameOver(false);
      setShowGameOverUI(false);
      setShowResultOverlay(false);

      setPlayIntro(false);
      setIsIntroPlaying(false);
      triggerProfiBanner();

      return true;
    }
    return false;
  };

  const handleStartTournamentMatch = (
    tourId: string,
    round: number,
    difficulty: number = 0,
    isRematch: boolean = false
  ) => {
    clearAllTimeouts();
    setFlashMsg(null);
    setIsShotModalOpen(false);
    setShowResultOverlay(false);
    setActiveGearBoostMsg(null);

    refreshLoadoutAndPartner();
    setIsTourOpen(false);
    setIsMenuOpen(false);

    const safeRound = Number(round) || 1;
    const safeDifficulty = Number(difficulty) || 0;
    activeTournamentIdRef.current = tourId;
    activeTournamentRoundRef.current = safeRound;
    activeTournamentDifficultyRef.current = safeDifficulty;

    setActiveTournamentId(tourId);
    setActiveTournamentRound(safeRound);
    setActiveTournamentDifficulty(safeDifficulty);

    const selectedProfile = isRematch
      ? activeAiProfileRef.current
      : AI_PROFILES[Math.floor(Math.random() * AI_PROFILES.length)];
    activeAiProfileRef.current = selectedProfile;
    setActiveAiProfile(selectedProfile);

    const freshStats = createInitialStats();
    setPlayerScore(0);
    setAiScore(0);
    matchSecondsRef.current = 0;
    setMatchSeconds(0);
    setGameOver(false);
    setShowGameOverUI(false);
    setMatchStats(freshStats);
    setAiShotHistory([]);
    setEarnedTP(0);
    setEarnedItemXp(0);
    rallyKeyframesRef.current = [];
    rallyStepsRef.current = [];
    setRallySaved(false);

    if (isRematch) {
      setRetryUsed(true);
    } else {
      (async () => {
        try {
          const {
            data: { session },
          } = await supabase.auth.getSession();
          if (session?.user && tourId) {
            const { data } = await supabase
              .from("tour_progress")
              .select("retry_used")
              .eq("user_id", session.user.id)
              .eq("tournament_id", tourId)
              .single();
            if (data) {
              setRetryUsed(Boolean(data.retry_used));
            } else {
              setRetryUsed(false);
            }
          } else {
            setRetryUsed(false);
          }
        } catch {
          setRetryUsed(false);
        }
      })();
    }

    const baseDifficulty = safeDifficulty > 0 ? safeDifficulty : tacScore;
    const roundDifficultyBonus = (safeRound - 1) * 100;
    const aiTargetScore = baseDifficulty + roundDifficultyBonus;

    if (staminaModeEnabled) {
      let startYou = MAX_PLAYER_STAMINA;
      let startPartner = MAX_PLAYER_STAMINA;

      if (safeRound > 1) {
        const savedTourStamina = JSON.parse(localStorage.getItem("tacpadel_tour_stamina") || "{}");
        const prevStamina = savedTourStamina[tourId];

        if (prevStamina) {
          startYou = Math.min(MAX_PLAYER_STAMINA, prevStamina.you + STAMINA_REGEN_BETWEEN_ROUNDS);
          startPartner = Math.min(
            MAX_PLAYER_STAMINA,
            prevStamina.partner + STAMINA_REGEN_BETWEEN_ROUNDS
          );
        }
      } else {
        const savedTourStamina = JSON.parse(localStorage.getItem("tacpadel_tour_stamina") || "{}");
        delete savedTourStamina[tourId];
        localStorage.setItem("tacpadel_tour_stamina", JSON.stringify(savedTourStamina));
      }

      const startAiStamina = Math.floor(
        getAiMaxStamina(aiTargetScore) * selectedProfile.staminaMult
      );
      const nextStamina = {
        you: startYou,
        partner: startPartner,
        opp1: startAiStamina,
        opp2: startAiStamina,
      };
      staminaRef.current = nextStamina;
      setStamina(nextStamina);
    }

    resetForNextPoint(0, 0, 0, freshStats, true, false, selectedProfile);

    setPlayIntro(true);
    setIsIntroPlaying(true);

    let roundName = t("game_round_qf");
    if (safeRound === 2) roundName = t("game_round_sf");
    if (safeRound === 3) roundName = t("game_round_f");

    if (safeRound > 1 && staminaModeEnabled) {
      showFlash(
        `🏆 ${roundName} ${t("game_round_started")} ${t("game_stamina_regen_info")}`,
        "text-amber-400",
        3500
      );
    } else {
      showFlash(`🏆 ${roundName} ${t("game_round_started")}`, "text-orange-400", 3500);
    }

    scheduleTimeout(() => {
      const styleText =
        selectedProfile.style === "aggressive"
          ? t("game_style_aggressive")
          : selectedProfile.style === "defensive"
          ? t("game_style_defensive")
          : t("game_style_balanced");
      showFlash(
        `${t("game_opponent")}: ${selectedProfile.teamName} (${styleText})`,
        "text-cyan-400",
        4000
      );
    }, 3600);
  };

  const startNewGame = () => {
    clearAllTimeouts();
    setFlashMsg(null);
    setIsShotModalOpen(false);
    setShowResultOverlay(false);
    setActiveGearBoostMsg(null);

    refreshLoadoutAndPartner();
    activeTournamentIdRef.current = null;
    activeTournamentRoundRef.current = 1;
    activeTournamentDifficultyRef.current = 0;

    setActiveTournamentId(null);
    setActiveTournamentRound(1);
    setActiveTournamentDifficulty(0);

    const randomProfile = AI_PROFILES[Math.floor(Math.random() * AI_PROFILES.length)];
    activeAiProfileRef.current = randomProfile;
    setActiveAiProfile(randomProfile);

    const freshStats = createInitialStats();
    setPlayerScore(0);
    setAiScore(0);
    matchSecondsRef.current = 0;
    setMatchSeconds(0);
    setGameOver(false);
    setShowGameOverUI(false);
    setEarnedTP(0);
    setEarnedItemXp(0);
    rallyKeyframesRef.current = [];
    rallyStepsRef.current = [];
    setRallySaved(false);

    setMatchStats(freshStats);
    setAiShotHistory([]);

    if (staminaModeEnabled) {
      const startAiStamina = Math.floor(getAiMaxStamina(tacScore) * randomProfile.staminaMult);
      const nextStamina = {
        you: MAX_PLAYER_STAMINA,
        partner: MAX_PLAYER_STAMINA,
        opp1: startAiStamina,
        opp2: startAiStamina,
      };
      staminaRef.current = nextStamina;
      setStamina(nextStamina);
    }

    resetForNextPoint(0, 0, 0, freshStats, true, false, randomProfile);

    setPlayIntro(true);
    setIsIntroPlaying(true);

    scheduleTimeout(() => {
      const styleText =
        randomProfile.style === "aggressive"
          ? t("game_style_aggressive")
          : randomProfile.style === "defensive"
          ? t("game_style_defensive")
          : t("game_style_balanced");
      showFlash(
        `${t("game_opponent")}: ${randomProfile.teamName} (${styleText})`,
        "text-cyan-400",
        4000
      );
    }, 3500);
  };

  useEffect(() => {
    let tTimer: ReturnType<typeof setTimeout>;

    if (phase === "ai_prepare" && !isIntroPlaying) {
      const isAiServing = courtState.ball.type === "PREPARE_SERVE";
      const delay = isAiServing ? 2800 : 1500;

      tTimer = setTimeout(() => {
        const currentLoadout = calculateLoadoutStats();
        setActiveLoadout(currentLoadout);

        let currentAiHitter: "opp1" | "opp2" = "opp1";
        const { isRightCourt } = getServerInfo(totalPoints);
        const ballLandedAt = courtState.ball.zone;

        if (isAiServing) {
          currentAiHitter = serverId as "opp1" | "opp2";
        } else if (courtState.ball.type === "AUFSCHLAG") {
          currentAiHitter = isRightCourt ? "opp1" : "opp2";
        } else {
          const bCol = ballLandedAt[0];
          if (bCol === "A" || bCol === "B") currentAiHitter = "opp1";
          else if (bCol === "D" || bCol === "E") currentAiHitter = "opp2";
          else {
            const getRowIdx = (pos: string) => parseInt(pos[1]);
            const dist1 = Math.abs(getRowIdx(courtState.opp1) - getRowIdx(ballLandedAt));
            const dist2 = Math.abs(getRowIdx(courtState.opp2) - getRowIdx(ballLandedAt));
            if (dist1 < dist2) currentAiHitter = "opp1";
            else if (dist2 < dist1) currentAiHitter = "opp2";
            else currentAiHitter = "opp1";
          }
        }

        const brain = calculateSmartAITurn(
          ballLandedAt,
          courtState.you,
          courtState.partner,
          isAiServing,
          lastShotQuality,
          effectiveAiDifficulty,
          courtState.ball.type,
          aiShotHistory,
          serveNumber,
          staminaRef.current.you,
          staminaRef.current.partner,
          activeAiProfile.style
        );

        setAiShotHistory((prev) => [brain.shot, ...prev].slice(0, 3));

        let finalAiResult = brain.aiResult as TurnResult;
        let finalAiTitle = brain.aiTitle;
        let finalAiMessage = brain.aiMessage;

        if (staminaModeEnabled) {
          const currentAiStamina = staminaRef.current[currentAiHitter];
          if (currentAiStamina <= 0) {
            const aiName = currentAiHitter === "opp1" ? activeAiProfile.p1 : activeAiProfile.p2;
            if (finalAiResult === "perfect") {
              finalAiResult = "success";
            } else if (finalAiResult === "success") {
              finalAiResult = "recovery";
            } else if (
              finalAiResult === "recovery" ||
              (finalAiResult && !finalAiResult.startsWith("error"))
            ) {
              finalAiResult = "error_net";
              finalAiTitle = `🤖 ${aiName} ${t("game_ai_exhausted_title")}`;
              finalAiMessage = `${aiName} ${t("game_ai_exhausted_msg")}`;
            }
          }
        }

        // =========================================================================
        // 🛡️ CLUTCH DEFENSE-SAVE: Chance, einen verbleibenden KI-Winner per Reflex zu retten
        // =========================================================================
        const defSaveChance = Math.max(0, currentLoadout.matchModifiers.defenseSaveBonus * 0.5);
        if (finalAiResult === "perfect" && defSaveChance > 0 && Math.random() < defSaveChance) {
          finalAiResult = "success";
          finalAiTitle = `${t("game_reflex_save_title")} (${partnerName.toUpperCase()})!`;
          finalAiMessage = `${t("game_reflex_save_msg_1")} (${currentLoadout.stats.defense} DEF): ${partnerName} ${t("game_reflex_save_msg_2")}`;
          setActiveGearBoostMsg(`🛡️ DEFENSE SAVE (${currentLoadout.stats.defense} DEF)`);
        }

        const aiShotUpper = (brain.shot || "").toUpperCase();
        if (
          ["SMASH", "VIBORA", "BAJADA", "VOLLEY"].includes(aiShotUpper) ||
          finalAiResult === "perfect"
        ) {
          playSfx("hit_smash");
        } else if (["LOB", "BLOCK", "CHIQUITA"].includes(aiShotUpper)) {
          playSfx("hit_soft");
        } else {
          playSfx("hit_hard");
        }

        scheduleTimeout(() => {
          if (finalAiResult === "perfect") {
            playSfx("hit_smash");
            playSfx("crowd_gasp");
          } else if (finalAiResult === "error_net") {
            playSfx("error_net");
            playSfx("crowd_cheer");
          } else if (finalAiResult === "error_wall_direct" || finalAiResult === "error_out") {
            playSfx("bounce_glass");
            playSfx("crowd_cheer");
          } else if (brain.isWallHit) {
            playSfx("bounce_glass");
          }
        }, 450);

        setMatchStats((prev) => {
          const newAiStats = { ...prev.ai };
          newAiStats.totalShots += 1;
          if (finalAiResult === "perfect") newAiStats.shotsPerfect += 1;
          else if (finalAiResult === "recovery") newAiStats.shotsRecovery += 1;
          else if (finalAiResult?.startsWith("error")) newAiStats.shotsError += 1;
          else newAiStats.shotsSuccess += 1;
          return { ...prev, ai: newAiStats };
        });

        setAiHitterId(currentAiHitter);
        setValidInterceptZones(brain.interceptZones);
        setAiTarget(brain.target);

        // Scheiben-Sperre für den neuen Gegnerball sauber zurücksetzen
        hasGlassLockRef.current = false;
        setHasGlassLock(false);
        postGlassZonesRef.current = [];
        setPostGlassZones([]);

        const aiOutcome: MatchOutcome =
          finalAiResult === "perfect"
            ? "winner"
            : finalAiResult && finalAiResult.startsWith("error")
            ? "error"
            : "playable";

        const physicsFlightMs = getMatchFlightDurationMs({
          startSide: "right",
          startZone: ballLandedAt,
          targetZone: brain.target,
          shotType: brain.shot || "DRIVE",
          outcome: aiOutcome,
        });

        const LAUNCH_DELAY_MS = 280;
        let calcDuration = Math.round(physicsFlightMs * 2.0) + LAUNCH_DELAY_MS;

        if (
          activeAiProfile.style === "aggressive" &&
          finalAiResult !== "error_net" &&
          finalAiResult !== "error_out"
        ) {
          calcDuration = Math.round(calcDuration * 0.88);
        }
        if (
          activeAiProfile.style === "defensive" &&
          finalAiResult !== "error_net" &&
          finalAiResult !== "error_out"
        ) {
          calcDuration = Math.round(calcDuration * 1.12);
        }

        if (
          finalAiResult === "error_net" ||
          finalAiResult === "error_wall_direct" ||
          finalAiResult === "error_out"
        ) {
          calcDuration = 2500;
        } else if (finalAiResult === "perfect") {
          calcDuration = Math.max(2300, Math.round(physicsFlightMs * 1.15) + LAUNCH_DELAY_MS);
        } else {
          calcDuration = Math.max(calcDuration, physicsFlightMs + LAUNCH_DELAY_MS + 1200, 5400);
        }

        // ⚡ AGILITY-MODIFIKATOR: Gibt dir bis zu +12% mehr Reaktionszeit beim Timer
        const agilityTimeBonus =
          1 + Math.max(-0.04, Math.min(0.12, (currentLoadout.stats.agility - 50) * 0.008));
        if (finalAiResult !== "perfect" && !finalAiResult?.startsWith("error")) {
          calcDuration = Math.round(calcDuration * agilityTimeBonus);
        }

        // 🟢 ROOKIE-HILFE 3: +25% Reaktionszeit & automatische Vorauswahl des passenden Verteidigers
        if (isRookie && finalAiResult !== "perfect" && !finalAiResult?.startsWith("error")) {
          calcDuration = Math.round(calcDuration * 1.25);

          let suggestedDefender: "you" | "partner" = "you";
          if (isAiServing) {
            suggestedDefender = isRightCourt ? "partner" : "you";
          } else {
            const targetZ = brain.reboundZone || brain.target || "B1";
            const tCol = targetZ[0].toUpperCase();
            if (tCol === "D" || tCol === "E") suggestedDefender = "partner";
            else if (tCol === "A" || tCol === "B") suggestedDefender = "you";
            else {
              const dYou = getZoneDist(courtState.you, targetZ);
              const dPartner = getZoneDist(courtState.partner, targetZ);
              suggestedDefender = dPartner < dYou ? "partner" : "you";
            }
          }
          setActiveChar(suggestedDefender);
        }

        if (staminaModeEnabled && (staminaRef.current.you <= 0 || staminaRef.current.partner <= 0)) {
          if (finalAiResult !== "perfect" && !finalAiResult?.startsWith("error")) {
            calcDuration = Math.max(
              physicsFlightMs + LAUNCH_DELAY_MS,
              Math.round(calcDuration * 0.72)
            );
          }
        }

        setTimerDuration(calcDuration);

        setAiTrajectory({
          impactZone: brain.target,
          reboundZone: brain.reboundZone,
          isWallHit: brain.isWallHit,
        });

        let fColor = "text-red-400";
        if (finalAiResult?.startsWith("error")) fColor = "text-emerald-400";
        else if (finalAiResult === "recovery") fColor = "text-amber-400";
        else if (finalAiResult === "perfect") fColor = "text-red-600";
        else if (finalAiTitle.includes("REFLEX") || finalAiTitle.includes("SALVADA"))
          fColor = "text-cyan-400";

        showFlash(finalAiTitle, fColor, calcDuration + 800);

        let nextOpp1 = courtState.opp1;
        let nextOpp2 = courtState.opp2;

        if (isAiServing) {
          if (currentAiHitter === "opp1") nextOpp1 = "B4";
          else nextOpp2 = "D4";
        } else {
          if (currentAiHitter === "opp1") nextOpp1 = ballLandedAt;
          else nextOpp2 = ballLandedAt;

          const pId = currentAiHitter === "opp1" ? "opp2" : "opp1";
          let pTarget = brain.opp2Target || "C2";
          const targetRow = pTarget[1];
          const hitterCol = ballLandedAt[0];

          if (hitterCol === "A" || hitterCol === "B") pTarget = "D" + targetRow;
          else if (hitterCol === "D" || hitterCol === "E") pTarget = "B" + targetRow;
          else pTarget = pId === "opp1" ? "B" + targetRow : "D" + targetRow;

          if (pId === "opp1") nextOpp1 = pTarget;
          else nextOpp2 = pTarget;
        }

        // 📘 Rally-Rekorder: KI-Zug als Schritt fürs Playbook Studio mitschneiden
        const aiStartItems = buildBoardItemsFromCourt(
          courtState.you,
          courtState.partner,
          courtState.opp1,
          courtState.opp2,
          ballLandedAt,
          "right"
        );
        const aiStepDrawings: PlaybookStudioDrawing[] = [];
        const ballStartPt = zoneToBoardCoords(ballLandedAt, "right");
        const aiDestZone = brain.reboundZone || brain.target || "C2";
        const ballEndPt =
          finalAiResult === "error_net"
            ? {
                x: BOARD_V_WIDTH / 2 + 8,
                y: Math.round((ballStartPt.y + zoneToBoardCoords(aiDestZone, "left").y) / 2),
              }
            : zoneToBoardCoords(aiDestZone, "left");

        aiStepDrawings.push({
          id: `draw-ai-ball-${Date.now()}`,
          type: resolveBallArrowType(brain.shot, brain.isWallHit, finalAiResult),
          x1: ballStartPt.x,
          y1: ballStartPt.y,
          x2: ballEndPt.x,
          y2: ballEndPt.y,
          linkedItemId: "ball",
        });

        if (nextOpp1 !== courtState.opp1) {
          const fromO1 = zoneToBoardCoords(courtState.opp1, "right");
          const toO1 = zoneToBoardCoords(nextOpp1, "right");
          aiStepDrawings.push({
            id: `draw-o1-${Date.now()}`,
            type: "arrow_run",
            x1: fromO1.x,
            y1: fromO1.y,
            x2: toO1.x,
            y2: toO1.y,
            linkedItemId: "b1",
          });
        }
        if (nextOpp2 !== courtState.opp2) {
          const fromO2 = zoneToBoardCoords(courtState.opp2, "right");
          const toO2 = zoneToBoardCoords(nextOpp2, "right");
          aiStepDrawings.push({
            id: `draw-o2-${Date.now()}`,
            type: "arrow_run",
            x1: fromO2.x,
            y1: fromO2.y,
            x2: toO2.x,
            y2: toO2.y,
            linkedItemId: "b2",
          });
        }

        rallyKeyframesRef.current.push({
          id: `kf-ai-${Date.now()}-${rallyKeyframesRef.current.length}`,
          items: aiStartItems,
          drawings: aiStepDrawings,
        });

        // 🎬 Paralleler Zonen-Rekorder für animierte 3D-Replays
        rallyStepsRef.current.push({
          actor: currentAiHitter,
          shot: brain.shot || "DRIVE",
          fromZone: ballLandedAt,
          toZone: aiDestZone,
          ballSideBefore: "right",
          ballSideAfter: "left",
          youBefore: courtState.you,
          partnerBefore: courtState.partner,
          opp1Before: courtState.opp1,
          opp2Before: courtState.opp2,
          youAfter: courtState.you,
          partnerAfter: courtState.partner,
          opp1After: nextOpp1,
          opp2After: nextOpp2,
        });

        setCourtState((prev) => {
          const nextState = {
            ...prev,
            opp1: nextOpp1,
            opp2: nextOpp2,
            ball: { side: "right" as const, zone: ballLandedAt, type: brain.shot },
          };

          if (!isAiServing && staminaModeEnabled) {
            const opp1Dist = getZoneDist(prev.opp1, nextOpp1);
            const opp2Dist = getZoneDist(prev.opp2, nextOpp2);
            setStamina((s) => ({
              ...s,
              opp1: Math.max(0, s.opp1 - opp1Dist + (opp1Dist > 0 ? 1 : 0)),
              opp2: Math.max(0, s.opp2 - opp2Dist + (opp2Dist > 0 ? 1 : 0)),
            }));
          }

          return nextState;
        });

        const isAiWinnerOrError =
          finalAiResult === "perfect" || (finalAiResult && finalAiResult.startsWith("error"));
        if (isAiWinnerOrError) {
          setTurnResult(finalAiResult as TurnResult);
          setTurnTitle(finalAiTitle);
          setTurnMessage(finalAiMessage);

          setPhase("player_animating");
          scheduleTimeout(() => {
            setShowResultOverlay(true);
          }, calcDuration + 400);
          return;
        }

        setTurnResult(null);
        setLastShotQuality(finalAiResult as TurnResult);

        if (progressBarRef.current) {
          progressBarRef.current.style.width = "100%";
          progressBarRef.current.className = "h-full bg-emerald-500";
        }

        setCatchStatus("ok");
        setPhase("timer_running");
      }, delay);
    }
    return () => clearTimeout(tTimer);
  }, [
    phase,
    courtState.ball.zone,
    courtState.you,
    courtState.partner,
    courtState.opp1,
    courtState.opp2,
    serverId,
    lastShotQuality,
    totalPoints,
    isIntroPlaying,
    staminaModeEnabled,
    effectiveAiDifficulty,
    activeAiProfile,
    partnerName,
    isRookie,
    scheduleTimeout,
  ]);

  const interceptResolvedRef = useRef<boolean>(false);
  const finishInterceptRef = useRef<(interceptOverride?: BallInterceptPayload) => void>(() => {});

  const finishInterceptPhase = (interceptOverride?: BallInterceptPayload) => {
    if (interceptResolvedRef.current) return;
    interceptResolvedRef.current = true;

    if (
      turnResultRef.current === "perfect" ||
      (turnResultRef.current && turnResultRef.current.startsWith("error"))
    ) {
      setPhase("player_animating");
      scheduleTimeout(() => setShowResultOverlay(true), 1200);
      return;
    }

    const currentYouPos = courtStateRef.current.you;
    const currentPartnerPos = courtStateRef.current.partner;

    const interceptYouRun = commandsRef.current.you.run || currentYouPos;
    const interceptPartnerRun = commandsRef.current.partner.run || currentPartnerPos;

    // 📘 Rally-Rekorder: Spieler-Laufwege während des KI-Balls am letzten KI-Schritt ergänzen
    const lastRallyFrame = rallyKeyframesRef.current[rallyKeyframesRef.current.length - 1];
    if (lastRallyFrame) {
      if (interceptYouRun !== currentYouPos) {
        const fromY = zoneToBoardCoords(currentYouPos, "left");
        const toY = zoneToBoardCoords(interceptYouRun, "left");
        lastRallyFrame.drawings = [
          ...lastRallyFrame.drawings.filter(
            (d) => !(d.type === "arrow_run" && d.linkedItemId === "a1")
          ),
          {
            id: `draw-a1-int-${Date.now()}`,
            type: "arrow_run",
            x1: fromY.x,
            y1: fromY.y,
            x2: toY.x,
            y2: toY.y,
            linkedItemId: "a1",
          },
        ];
      }
      if (interceptPartnerRun !== currentPartnerPos) {
        const fromP = zoneToBoardCoords(currentPartnerPos, "left");
        const toP = zoneToBoardCoords(interceptPartnerRun, "left");
        lastRallyFrame.drawings = [
          ...lastRallyFrame.drawings.filter(
            (d) => !(d.type === "arrow_run" && d.linkedItemId === "a2")
          ),
          {
            id: `draw-a2-int-${Date.now()}`,
            type: "arrow_run",
            x1: fromP.x,
            y1: fromP.y,
            x2: toP.x,
            y2: toP.y,
            linkedItemId: "a2",
          },
        ];
      }
    }

    // 🎬 Parallelen ReplayStep mit den tatsächlichen Laufwegen nach dem Abfangen aktualisieren
    const lastReplayStep = rallyStepsRef.current[rallyStepsRef.current.length - 1];
    if (lastReplayStep) {
      lastReplayStep.youAfter = interceptYouRun;
      lastReplayStep.partnerAfter = interceptPartnerRun;
    }

    let isYouInZone = false;
    let isPartnerInZone = false;

    if (interceptOverride) {
      isYouInZone = interceptOverride.catcherId === "you";
      isPartnerInZone = interceptOverride.catcherId === "partner";
    } else {
      const glassLockedZones =
        postGlassZonesRef.current.length > 0
          ? postGlassZonesRef.current
          : aiTrajectoryRef.current.reboundZone
          ? [aiTrajectoryRef.current.reboundZone]
          : [];

      const activeAllowedZones =
        hasGlassLockRef.current && glassLockedZones.length > 0
          ? glassLockedZones
          : validInterceptZonesRef.current;

      isYouInZone = activeAllowedZones.includes(interceptYouRun);
      isPartnerInZone = activeAllowedZones.includes(interceptPartnerRun);
    }

    const { serverId: currentServer, isRightCourt: currentIsRight } = getServerInfo(totalPoints);
    if (
      courtStateRef.current.ball.type === "AUFSCHLAG" &&
      (currentServer === "opp1" || currentServer === "opp2")
    ) {
      const expectedReturner = currentIsRight ? "partner" : "you";
      if (expectedReturner === "you") {
        isPartnerInZone = false;
      } else {
        isYouInZone = false;
      }
    }

    let status: "ok" | "missed_time" | "wrong_zone" | "smash_over_head" = "ok";

    if (isYouInZone || isPartnerInZone) status = "ok";
    else if (!commandsRef.current.you.run && !commandsRef.current.partner.run)
      status = "missed_time";
    else status = courtStateRef.current.ball.type === "SMASH" ? "smash_over_head" : "wrong_zone";

    if (status === "ok") {
      let bestHitter = hitterId;
      if (
        interceptOverride &&
        (interceptOverride.catcherId === "you" ? isYouInZone : isPartnerInZone)
      ) {
        bestHitter = interceptOverride.catcherId;
      } else if (isYouInZone && !isPartnerInZone) {
        bestHitter = "you";
      } else if (isPartnerInZone && !isYouInZone) {
        bestHitter = "partner";
      } else {
        const actualBallPos = aiTrajectoryRef.current.reboundZone || aiTargetRef.current;
        const getColIdx = (col: string) => ["A", "B", "C", "D", "E"].indexOf(col[0]);
        const getRowIdx = (pos: string) => parseInt(pos[1]);
        const tCol = getColIdx(actualBallPos);
        const tRow = getRowIdx(actualBallPos);

        const distYou =
          Math.abs(getColIdx(interceptYouRun) - tCol) +
          Math.abs(getRowIdx(interceptYouRun) - tRow);
        const distPartner =
          Math.abs(getColIdx(interceptPartnerRun) - tCol) +
          Math.abs(getRowIdx(interceptPartnerRun) - tRow);

        if (distPartner < distYou) bestHitter = "partner";
        else if (distYou < distPartner) bestHitter = "you";
        else {
          if (commandsRef.current.partner.run && !commandsRef.current.you.run)
            bestHitter = "partner";
          else if (commandsRef.current.you.run && !commandsRef.current.partner.run)
            bestHitter = "you";
          else bestHitter = hitterId;
        }
      }

      const caughtAfterGlass = interceptOverride
        ? interceptOverride.isAfterGlass
        : hasGlassLockRef.current;
      lastInterceptContextRef.current = {
        isAfterGlass: caughtAfterGlass,
        isVolley: interceptOverride ? interceptOverride.isVolley : false,
        hitHeight: interceptOverride ? interceptOverride.hitHeight : caughtAfterGlass ? 1.15 : 0.95,
      };
      setLastBallContactType(caughtAfterGlass ? "after_glass" : "before_glass");

      // ⚡ AGILITY-MODIFIKATOR BEIM ANLAUFEN DES BALLS
      if (staminaModeEnabled) {
        const currentLoadout = calculateLoadoutStats();
        const drainMult = currentLoadout.matchModifiers.staminaDrainMultiplier;
        const rawYouDist = getZoneDist(currentYouPos, interceptYouRun);
        const rawPartnerDist = getZoneDist(currentPartnerPos, interceptPartnerRun);
        const youDist = Number((rawYouDist * drainMult).toFixed(1));
        const partnerDist = Number((rawPartnerDist * drainMult).toFixed(1));

        setStamina((s) => ({
          ...s,
          you: Math.max(0, Number((s.you - youDist).toFixed(1))),
          partner: Math.max(0, Number((s.partner - partnerDist).toFixed(1))),
        }));

        if (drainMult < 0.95 && (rawYouDist >= 3 || rawPartnerDist >= 3)) {
          setActiveGearBoostMsg(
            `${t("game_agility_save_badge")} (${currentLoadout.stats.agility} AGI)`
          );
        }
      }

      setHitterId(bestHitter);
      setActiveChar(bestHitter);
      setCatchStatus(status);

      const catcherZone = bestHitter === "you" ? interceptYouRun : interceptPartnerRun;

      setCourtState((prev) => ({
        ...prev,
        you: interceptYouRun,
        partner: interceptPartnerRun,
        ball: { side: "left", zone: catcherZone, type: prev.ball.type },
      }));

      playSfx("hit_soft");

      // 🟢 ROOKIE-HILFE: Setzt beim Übergang in die Planungsphase automatisch "C3" als provisorisches Schlagziel
      setCommands((prev) => ({
        you: {
          ...prev.you,
          run: null,
          target: isRookie && bestHitter === "you" ? "C3" : prev.you.target,
        },
        partner: {
          ...prev.partner,
          run: null,
          target: isRookie && bestHitter === "partner" ? "C3" : prev.partner.target,
        },
      }));
      setPhase("player_planning");
    } else {
      lastInterceptContextRef.current = null;
      setLastBallContactType(null);

      let errorResult: TurnResult = "error_net";
      let tTitle = "";
      let message = "";

      if (status === "smash_over_head") {
        errorResult = "error_smash_over_head";
        tTitle = t("game_err_lobbed_title");
        message = t("game_err_lobbed_msg");
      } else if (status === "missed_time") {
        errorResult = "error_net";
        tTitle = t("game_err_too_late_title");
        message = t("game_err_too_late_msg");
      } else {
        errorResult = "error_wrong_zone";
        tTitle = t("game_err_wrong_dir_title");
        message = t("game_err_wrong_dir_msg");
      }

      playSfx("error_net");
      playSfx("crowd_gasp");

      setTurnResult(errorResult);
      setTurnTitle(tTitle);
      setTurnMessage(message);
      setLastShotQuality(errorResult);

      setMatchStats((prev) => ({
        ...prev,
        player: {
          ...prev.player,
          totalShots: prev.player.totalShots + 1,
          shotsError: prev.player.shotsError + 1,
        },
      }));

      recordMatchDefenseError({
        userId: userIdRef.current,
        incomingShot: courtStateRef.current.ball.type,
        reason: status,
      });

      showFlash(tTitle, "text-red-500", 2500);

      const finalBallZone = aiTrajectoryRef.current.reboundZone || aiTargetRef.current;
      setCourtState((prev) => ({
        ...prev,
        you: interceptYouRun,
        partner: interceptPartnerRun,
        ball: { side: "left", zone: finalBallZone, type: prev.ball.type },
      }));

      setPhase("player_animating");
      scheduleTimeout(() => {
        setShowResultOverlay(true);
      }, 1500);
    }
  };

  finishInterceptRef.current = finishInterceptPhase;

  const handleBallIntercepted = useCallback((info: BallInterceptPayload) => {
    if (phaseRef.current !== "timer_running") return;
    finishInterceptRef.current(info);
  }, []);

  const handleGlassHit = useCallback(
    (info: { postGlassZones: string[]; wall: "back" | "side_left" | "side_right" }) => {
      if (phaseRef.current !== "timer_running") return;
      hasGlassLockRef.current = true;
      setHasGlassLock(true);
      postGlassZonesRef.current = info.postGlassZones;
      setPostGlassZones(info.postGlassZones);
    },
    []
  );

  // Fairer Timer: pausiert automatisch, wenn die App im Hintergrund ist
  useEffect(() => {
    if (phase !== "timer_running") return;
    interceptResolvedRef.current = false;
    let elapsedMs = 0;
    let lastTick = performance.now();
    let frameId: number;

    const tick = (now: number) => {
      if (interceptResolvedRef.current) return;
      const delta = now - lastTick;
      lastTick = now;

      if (isVisibleRef.current) {
        elapsedMs += Math.min(delta, 120);
      }

      const remaining = Math.max(0, timerDuration - elapsedMs);

      if (progressBarRef.current) {
        const percentage = (remaining / timerDuration) * 100;
        progressBarRef.current.style.width = `${percentage}%`;

        if (percentage > 50) progressBarRef.current.className = "h-full bg-emerald-500";
        else if (percentage > 25) progressBarRef.current.className = "h-full bg-amber-500";
        else progressBarRef.current.className = "h-full bg-red-500";
      }

      if (remaining > 0) {
        frameId = requestAnimationFrame(tick);
      } else {
        finishInterceptRef.current();
      }
    };
    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [phase, timerDuration, staminaModeEnabled, isRookie]);

  const updateCommand = (char: "you" | "partner", updates: Partial<Command>) => {
    setCommands((prev) => {
      const nextCharCmd = { ...prev[char], ...updates };
      const next = { ...prev, [char]: nextCharCmd };

      // 🟢 ROOKIE-HILFE 1: Partner-Position automatisch intelligent mitziehen (< 2000 TacScore)
      if (isRookie && phase === "player_planning" && char === hitterId) {
        const supp: "you" | "partner" = hitterId === "you" ? "partner" : "you";
        const isServeTurn = courtState.ball.type === "PREPARE_SERVE";
        const o1Row = parseInt(courtState.opp1[1] || "1", 10);
        const o2Row = parseInt(courtState.opp2[1] || "1", 10);
        const oppsAtNet = o1Row >= 3 || o2Row >= 3;

        const autoSuppZone = computeAutoPartnerRunZone(
          hitterId,
          courtState[hitterId],
          nextCharCmd.run,
          nextCharCmd.shot,
          courtState[supp],
          oppsAtNet,
          isServeTurn
        );
        next[supp] = { ...prev[supp], run: autoSuppZone };
      }

      return next;
    });
  };

  const handleBuySecondChance = async () => {
    const currentTourId = activeTournamentIdRef.current || activeTournamentId;
    const currentRoundNum =
      Number(activeTournamentRoundRef.current || activeTournamentRound) || 1;
    const currentDiff =
      Number(activeTournamentDifficultyRef.current || activeTournamentDifficulty) || 0;

    if (!currentTourId || isProcessingRetry) return;

    setIsProcessingRetry(true);
    const fee = getContinueFee(currentTourId, currentRoundNum);

    if (fee === null) {
      setIsProcessingRetry(false);
      return;
    }

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.user) throw new Error("Kein User gefunden");

      const newTacPoints = Math.max(0, currentTacPoints - fee);

      const { error: pointsError } = await supabase
        .from("user_stats")
        .update({ tac_points: newTacPoints })
        .eq("id", session.user.id);

      if (pointsError) throw pointsError;

      const { error: progressError } = await supabase
        .from("tour_progress")
        .update({ retry_used: true, status: "active", current_round: currentRoundNum })
        .eq("user_id", session.user.id)
        .eq("tournament_id", currentTourId);

      if (progressError) throw progressError;

      localStorage.setItem("tacpadel_tac_points", newTacPoints.toString());
      setCurrentTacPoints(newTacPoints);
      window.dispatchEvent(
        new CustomEvent("tacpadel-stats-updated", { detail: { tac_points: newTacPoints } })
      );
      setRetryUsed(true);
      setIsProcessingRetry(false);

      handleStartTournamentMatch(currentTourId, currentRoundNum, currentDiff, true);
    } catch (error) {
      console.error("Fehler beim Kauf der zweiten Chance:", error);
      setIsProcessingRetry(false);
    }
  };

  const handleSubmit = () => {
    const isPlayerServingTurn =
      courtState.ball.type === "PREPARE_SERVE" && (serverId === "you" || serverId === "partner");
    const isPlayerReturningTurn =
      courtState.ball.type === "AUFSCHLAG" && (serverId === "opp1" || serverId === "opp2");

    const hitFromPos = hitterId === "you" ? courtState.you : courtState.partner;
    const targetPos = commands[hitterId].target!;
    const chosenShot = commands[hitterId].shot!;

    // 🟢 ROOKIE-HILFE 4: Aufschlag-Leitplanke auf die 3. Linie (A3 / B3 bzw. D3 / E3)
    if (isRookie && isPlayerServingTurn) {
      const hCol = hitFromPos.charAt(0).toUpperCase();
      const tCol = targetPos.charAt(0).toUpperCase();
      const isHitRight = hCol === "D" || hCol === "E";
      const isHitLeft = hCol === "A" || hCol === "B";
      const isTargetRight = tCol === "D" || tCol === "E";
      const isTargetLeft = tCol === "A" || tCol === "B";
      const isWrongDiagonal =
        (isHitRight && isTargetRight) || (isHitLeft && isTargetLeft) || tCol === "C";

      if (isWrongDiagonal || chosenShot !== "AUFSCHLAG") {
        const suggestedTarget = isHitRight ? "A3 / B3" : "D3 / E3";
        const suggestedRun = isHitRight ? "D4" : "B4";
        const coachHint = t("game_rookie_serve_hint")
          .replace("{target}", suggestedTarget)
          .replace("{run}", suggestedRun);
        showFlash(coachHint, "text-amber-400", 3500);
        return;
      }
    }

    setPhase("player_animating");
    setActiveGearBoostMsg(null);

    const currentLoadout = calculateLoadoutStats();
    setActiveLoadout(currentLoadout);

    const focusShotType = getFocusShotType(currentLoadout.shot.id);
    const isUsingFocusShot = Boolean(focusShotType && chosenShot.toUpperCase() === focusShotType);

    const handleTurnResult = (result: TurnResult, shotType: string) => {
      if (["SMASH", "VIBORA", "BAJADA", "VOLLEY"].includes(shotType) || result === "perfect")
        playSfx("hit_smash");
      else if (["LOB", "BLOCK", "CHIQUITA"].includes(shotType)) playSfx("hit_soft");
      else playSfx("hit_hard");

      if (result === "perfect") {
        triggerPointWinHaptic();
      }

      scheduleTimeout(() => {
        if (result === "perfect") {
          playSfx("hit_smash");
          playSfx("crowd_cheer");
        } else if (result === "error_net") {
          playSfx("error_net");
          playSfx("crowd_gasp");
        } else if (result === "error_wall_direct") {
          playSfx("bounce_glass");
          playSfx("crowd_gasp");
        }
      }, 350);
    };

    const recoveryYouRun = commands.you.run || courtState.you;
    const recoveryPartnerRun = commands.partner.run || courtState.partner;

    // ⚡ AGILITY-MODIFIKATOR BEIM SCHLAGEN & VERSCHIEBEN
    if (staminaModeEnabled) {
      const drainMult = currentLoadout.matchModifiers.staminaDrainMultiplier;
      const staminaCostPerShot = Number((2 * drainMult).toFixed(1));
      const o1Row = parseInt(courtState.opp1[1]);
      const o2Row = parseInt(courtState.opp2[1]);
      const oppsAtNet = o1Row >= 3 || o2Row >= 3;

      const rawYouDist = getZoneDist(courtState.you, recoveryYouRun);
      const rawPartnerDist = getZoneDist(courtState.partner, recoveryPartnerRun);
      const youDist = Number((rawYouDist * drainMult).toFixed(1));
      const partnerDist = Number((rawPartnerDist * drainMult).toFixed(1));
      const youRegen = evalRunTactics(chosenShot, recoveryYouRun, oppsAtNet);
      const partnerRegen = evalRunTactics(chosenShot, recoveryPartnerRun, oppsAtNet);

      setStamina((s) => ({
        ...s,
        you: Math.max(
          0,
          Math.min(
            MAX_PLAYER_STAMINA,
            Number(
              (
                s.you -
                youDist +
                youRegen -
                (hitterId === "you" ? staminaCostPerShot : 0)
              ).toFixed(1)
            )
          )
        ),
        partner: Math.max(
          0,
          Math.min(
            MAX_PLAYER_STAMINA,
            Number(
              (
                s.partner -
                partnerDist +
                partnerRegen -
                (hitterId === "partner" ? staminaCostPerShot : 0)
              ).toFixed(1)
            )
          )
        ),
      }));

      if (drainMult < 0.95 && (rawYouDist >= 3 || rawPartnerDist >= 3)) {
        setActiveGearBoostMsg(
          `${t("game_agility_save_badge")} (${currentLoadout.stats.agility} AGI)`
        );
      }
    }

    setCourtState((prev) => ({
      ...prev,
      you: recoveryYouRun,
      partner: recoveryPartnerRun,
      ball: { ...prev.ball, type: chosenShot, zone: hitFromPos },
    }));

    const tookAfterGlass = Boolean(lastInterceptContextRef.current?.isAfterGlass);
    const isDugOut = Boolean(
      !tookAfterGlass &&
        !isPlayerReturningTurn &&
        aiTrajectoryRef.current.isWallHit &&
        aiTrajectoryRef.current.impactZone[1] === "1" &&
        aiTrajectoryRef.current.reboundZone &&
        aiTrajectoryRef.current.reboundZone !== aiTrajectoryRef.current.impactZone &&
        hitFromPos === aiTrajectoryRef.current.impactZone &&
        chosenShot !== "BAJADA"
    );

    let currentTurnResult: TurnResult = "success";
    let message = "";
    let tTitle = "";
    let isRuleError = false;

    if (isPlayerServingTurn && hitterId !== serverId) {
      currentTurnResult = "error_wrong_zone";
      tTitle = t("game_err_wrong_server_title");
      message =
        serverId === "you"
          ? t("game_err_wrong_server_you")
          : `${t("game_err_wrong_server_partner_1")} ${partnerName} ${t("game_err_wrong_server_partner_2")}`;
      isRuleError = true;
    } else if (isPlayerServingTurn) {
      const hCol = hitFromPos.charAt(0).toUpperCase();
      const tCol = targetPos.charAt(0).toUpperCase();

      const isHitRight = hCol === "D" || hCol === "E";
      const isHitLeft = hCol === "A" || hCol === "B";
      const isTargetRight = tCol === "D" || tCol === "E";
      const isTargetLeft = tCol === "A" || tCol === "B";

      if ((isHitRight && isTargetRight) || (isHitLeft && isTargetLeft)) {
        currentTurnResult = "error_out";
        tTitle = t("game_err_serve_diag_title");
        message = t("game_err_serve_diag_msg");
        isRuleError = true;
      }
    } else if (isPlayerReturningTurn) {
      const { isRightCourt: currentIsRightCourt } = getServerInfo(totalPoints);
      const expectedReturner = currentIsRightCourt ? "partner" : "you";

      if (hitterId !== expectedReturner) {
        currentTurnResult = "error_wrong_zone";
        tTitle = t("game_err_wrong_returner_title");
        message =
          expectedReturner === "you"
            ? t("game_err_wrong_returner_you")
            : `${t("game_err_wrong_returner_partner_1")} ${partnerName}${t("game_err_wrong_returner_partner_2")}`;
        isRuleError = true;
      }
    }

    if (!isRuleError) {
      const evalResult = evaluatePlayerShot(
        chosenShot,
        hitFromPos,
        targetPos,
        courtState.opp1,
        courtState.opp2,
        isPlayerServingTurn,
        isPlayerReturningTurn,
        isDugOut,
        activeScenario,
        lastShotQuality,
        tacScore,
        courtState.ball.type,
        shotHistory,
        serveNumber
      );
      currentTurnResult = evalResult.result;
      tTitle = evalResult.title;
      message = evalResult.message;

      // =======================================================================
      // 🎾 CLUTCH GEAR FEEDBACK: CONTROL & SMASH POWER + SPEZIAL-FOKUS SYNERGIE
      // =======================================================================
      const hitterStamina = staminaRef.current[hitterId];
      const isExhausted = staminaModeEnabled && hitterStamina <= 0;

      if (!isExhausted) {
        const controlBonusChance = Math.max(
          0,
          (1 - currentLoadout.matchModifiers.errorReductionFactor) * 0.5
        );
        const smashBonusChance = Math.max(
          0,
          (currentLoadout.matchModifiers.winnerChanceBonus + (isUsingFocusShot ? 0.04 : 0)) * 0.5
        );

        if (
          currentTurnResult === "perfect" &&
          (isUsingFocusShot || currentLoadout.stats.smash > 50)
        ) {
          setActiveGearBoostMsg(
            isUsingFocusShot
              ? `⚡ ${currentLoadout.shot.name}`
              : `💥 SMASH POWER (${currentLoadout.stats.smash} PWR)`
          );
        } else if (
          (currentTurnResult === "error_out" || currentTurnResult === "error_net") &&
          controlBonusChance > 0 &&
          Math.random() < controlBonusChance
        ) {
          currentTurnResult = "recovery";
          tTitle = `🎯 CONTROL SAVE (${currentLoadout.stats.control} CTRL)!`;
          setActiveGearBoostMsg(`🎯 CONTROL SAVE (${currentLoadout.racket.name})`);
        } else if (
          currentTurnResult === "recovery" &&
          controlBonusChance > 0 &&
          Math.random() < controlBonusChance * 1.15
        ) {
          currentTurnResult = "success";
          tTitle = `🎯 CONTROL BOOST (${currentLoadout.stats.control} CTRL)!`;
          setActiveGearBoostMsg(`🎯 CONTROL BOOST (${currentLoadout.stats.control} CTRL)`);
        } else if (
          currentTurnResult === "success" &&
          ["SMASH", "VIBORA", "BAJADA", "VOLLEY"].includes(chosenShot) &&
          smashBonusChance > 0 &&
          Math.random() < smashBonusChance
        ) {
          currentTurnResult = "perfect";
          tTitle = isUsingFocusShot
            ? `⚡ FOCUS WINNER (${currentLoadout.shot.name.toUpperCase()})!`
            : `💥 POWER WINNER (${currentLoadout.stats.smash} PWR)!`;
          setActiveGearBoostMsg(
            isUsingFocusShot
              ? `⚡ ${currentLoadout.shot.name}`
              : `💥 SMASH POWER (${currentLoadout.stats.smash} PWR)`
          );
        }
      }

      if (staminaModeEnabled) {
        const currentStamina = staminaRef.current[hitterId];
        if (currentStamina <= 0) {
          if (currentTurnResult === "success") {
            currentTurnResult = "recovery";
          } else if (currentTurnResult === "recovery") {
            currentTurnResult = "error_net";
            tTitle = t("game_exhausted_net_title");
          }
        }
      }
    }

    // 📘 Rally-Rekorder: Eigenen Spieler-Zug als Schritt fürs Playbook Studio mitschneiden
    const pStartItems = buildBoardItemsFromCourt(
      courtState.you,
      courtState.partner,
      courtState.opp1,
      courtState.opp2,
      hitFromPos,
      "left"
    );
    const pStepDrawings: PlaybookStudioDrawing[] = [];
    const pBallStart = zoneToBoardCoords(hitFromPos, "left");
    const pBallRawEnd = zoneToBoardCoords(targetPos, "right");
    const pBallEnd =
      currentTurnResult === "error_net"
        ? {
            x: BOARD_V_WIDTH / 2 - 8,
            y: Math.round((pBallStart.y + pBallRawEnd.y) / 2),
          }
        : pBallRawEnd;

    pStepDrawings.push({
      id: `draw-p-ball-${Date.now()}`,
      type: resolveBallArrowType(chosenShot, false, currentTurnResult),
      x1: pBallStart.x,
      y1: pBallStart.y,
      x2: pBallEnd.x,
      y2: pBallEnd.y,
      linkedItemId: "ball",
    });

    if (recoveryYouRun !== courtState.you) {
      const fromY = zoneToBoardCoords(courtState.you, "left");
      const toY = zoneToBoardCoords(recoveryYouRun, "left");
      pStepDrawings.push({
        id: `draw-p-a1-${Date.now()}`,
        type: "arrow_run",
        x1: fromY.x,
        y1: fromY.y,
        x2: toY.x,
        y2: toY.y,
        linkedItemId: "a1",
      });
    }
    if (recoveryPartnerRun !== courtState.partner) {
      const fromP = zoneToBoardCoords(courtState.partner, "left");
      const toP = zoneToBoardCoords(recoveryPartnerRun, "left");
      pStepDrawings.push({
        id: `draw-p-a2-${Date.now()}`,
        type: "arrow_run",
        x1: fromP.x,
        y1: fromP.y,
        x2: toP.x,
        y2: toP.y,
        linkedItemId: "a2",
      });
    }

    rallyKeyframesRef.current.push({
      id: `kf-p-${Date.now()}-${rallyKeyframesRef.current.length}`,
      items: pStartItems,
      drawings: pStepDrawings,
    });

    // 🎬 Paralleler Zonen-Rekorder für animierte 3D-Replays
    rallyStepsRef.current.push({
      actor: hitterId,
      shot: chosenShot,
      fromZone: hitFromPos,
      toZone: targetPos,
      ballSideBefore: "left",
      ballSideAfter: "right",
      youBefore: courtState.you,
      partnerBefore: courtState.partner,
      opp1Before: courtState.opp1,
      opp2Before: courtState.opp2,
      youAfter: recoveryYouRun,
      partnerAfter: recoveryPartnerRun,
      opp1After: courtState.opp1,
      opp2After: courtState.opp2,
    });

    setShotHistory((prev) => [chosenShot, ...prev].slice(0, 2));

    setMatchStats((prev) => {
      const pStats = { ...prev.player };
      pStats.totalShots += 1;
      if (currentTurnResult === "perfect") pStats.shotsPerfect += 1;
      else if (currentTurnResult === "recovery") pStats.shotsRecovery += 1;
      else if (currentTurnResult?.startsWith("error")) pStats.shotsError += 1;
      else pStats.shotsSuccess += 1;
      return { ...prev, player: pStats };
    });

    // 🎯 Coach-Tracking
    const coachOppsAtNet =
      parseInt(courtState.opp1[1] || "1", 10) >= 3 ||
      parseInt(courtState.opp2[1] || "1", 10) >= 3;
    const hitterRunZone = hitterId === "you" ? recoveryYouRun : recoveryPartnerRun;
    const suppRunZone = hitterId === "you" ? recoveryPartnerRun : recoveryYouRun;

    const coachEval = evaluateMatchTurnForCoach({
      chosenShot,
      hitFromPos,
      targetPos,
      hitterRun: hitterRunZone,
      suppRun: suppRunZone,
      oppsAtNet: coachOppsAtNet,
      isRuleError,
      isDugOut,
      isRookie,
      result: currentTurnResult,
    });

    recordMatchTurn({
      userId: userIdRef.current,
      shotType: chosenShot,
      ...coachEval,
    });

    setLastShotQuality(currentTurnResult);
    setTurnResult(currentTurnResult);
    setTurnTitle(tTitle);
    setTurnMessage(message);
    handleTurnResult(currentTurnResult, chosenShot);

    const playerOutcome: MatchOutcome =
      currentTurnResult === "perfect"
        ? "winner"
        : currentTurnResult && currentTurnResult.startsWith("error")
        ? "error"
        : "playable";

    let pFlightTime = 2500;
    if (currentTurnResult !== "error_net" && currentTurnResult !== "error_wall_direct") {
      const playerPhysicsMs = getMatchFlightDurationMs({
        startSide: "left",
        startZone: hitFromPos,
        targetZone: targetPos,
        shotType: chosenShot,
        outcome: playerOutcome,
      });
      pFlightTime = Math.max(2200, Math.round(playerPhysicsMs * 1.12) + 280);
    }

    setTimerDuration(pFlightTime);

    let fColor = "text-emerald-400";
    if (currentTurnResult?.startsWith("error")) fColor = "text-red-500";
    else if (currentTurnResult === "recovery") fColor = "text-amber-400";
    else if (currentTurnResult === "perfect") fColor = "text-cyan-400";

    showFlash(tTitle, fColor, 2500);
    scheduleTimeout(() => {
      setShowResultOverlay(true);
    }, pFlightTime + 300);
  };

  // --- AKTUELLEN BALLWECHSEL INS PLAYBOOK SPEICHERN ---
  const handleSaveRallyToPlaybook = () => {
    if (!entitlements.canSaveMatchRally || rallySaved) return;
    const rawFrames = rallyKeyframesRef.current;
    if (!rawFrames || rawFrames.length === 0) return;

    const isTimeout =
      turnMessage.includes("Time-Out") || turnMessage.includes("Tiempo agotado");
    const wasAiTurn = !commands[hitterId].shot && !isTimeout;
    const lastShotHit =
      (wasAiTurn || isTimeout ? courtState.ball.type : commands[hitterId].shot) || "DRIVE";

    const playerWonPoint =
      turnResult && turnResult.startsWith("error") ? wasAiTurn : !wasAiTurn;

    const scoreTag = playerWonPoint
      ? `${playerScore + 1}:${aiScore}`
      : `${playerScore}:${aiScore + 1}`;
    const shotLabel = formatShotName(lastShotHit, lang);
    const titlePrefix = playerWonPoint
      ? `🏆 ${t("game_pb_win_prefix")}`
      : `⚠️ ${t("game_pb_loss_prefix")}`;
    const playTitle = `${titlePrefix} (${shotLabel}) ${scoreTag}`;

    const clonedFrames: PlaybookKeyframe[] = rawFrames.map((f) => ({
      id: f.id,
      items: f.items.map((it) => ({ ...it })),
      drawings: f.drawings.map((dr) => ({ ...dr })),
    }));

    const oppsAtNet =
      parseInt(courtState.opp1[1] || "1", 10) >= 3 ||
      parseInt(courtState.opp2[1] || "1", 10) >= 3;

    const autoMarkAsDrill =
      !playerWonPoint &&
      clonedFrames.length === 1 &&
      entitlements.canCreateCustomDrills;

    const drillPrompt = `${t("game_pb_drill_prompt_prefix")} ${shotLabel} ${t(
      "game_pb_drill_prompt_suffix"
    )}`;

    const recordedSteps = rallyStepsRef.current.map((s) => ({ ...s }));
    const lastRecordedStep = recordedSteps[recordedSteps.length - 1];

    let builtReplayContext: ReplayContext;

    if (
      lastRecordedStep &&
      (lastRecordedStep.actor === "you" || lastRecordedStep.actor === "partner")
    ) {
      const introSteps = recordedSteps.slice(0, -1);
      const prevStep = introSteps[introSteps.length - 1];
      const isPartnerActor = lastRecordedStep.actor === "partner";
      const activeYouZone = isPartnerActor
        ? lastRecordedStep.partnerBefore
        : lastRecordedStep.youBefore;
      const activePartnerZone = isPartnerActor
        ? lastRecordedStep.youBefore
        : lastRecordedStep.partnerBefore;

      builtReplayContext = {
        you: activeYouZone,
        partner: activePartnerZone,
        opp1: lastRecordedStep.opp1Before,
        opp2: lastRecordedStep.opp2Before,
        ballZone: activeYouZone,
        ballSide: "left",
        incomingShot:
          prevStep?.shot ||
          (lastRecordedStep.shot === "AUFSCHLAG"
            ? "PREPARE_SERVE"
            : aiShotHistory[0] || "DRIVE"),
        note: turnMessage || turnTitle || undefined,
        steps: introSteps,
        actualLastMove: {
          actor: lastRecordedStep.actor,
          shot: lastRecordedStep.shot,
          targetZone: lastRecordedStep.toZone,
          runZone: isPartnerActor
            ? lastRecordedStep.partnerAfter
            : lastRecordedStep.youAfter,
          outcome: turnMessage || turnTitle || undefined,
        },
      };
    } else if (lastRecordedStep) {
      const distYou = getZoneDist(lastRecordedStep.youAfter, lastRecordedStep.toZone);
      const distPartner = getZoneDist(lastRecordedStep.partnerAfter, lastRecordedStep.toZone);
      const swapPartnerAsYou = distPartner < distYou;

      builtReplayContext = {
        you: swapPartnerAsYou ? lastRecordedStep.partnerAfter : lastRecordedStep.youAfter,
        partner: swapPartnerAsYou ? lastRecordedStep.youAfter : lastRecordedStep.partnerAfter,
        opp1: lastRecordedStep.opp1After,
        opp2: lastRecordedStep.opp2After,
        ballZone: lastRecordedStep.toZone,
        ballSide: "left",
        incomingShot: lastRecordedStep.shot || "DRIVE",
        note: turnMessage || turnTitle || undefined,
        steps: recordedSteps,
        actualLastMove: {
          actor: lastRecordedStep.actor,
          shot: lastRecordedStep.shot,
          targetZone: lastRecordedStep.toZone,
          outcome: turnMessage || turnTitle || undefined,
        },
      };
    } else {
      const replayYou = hitterId === "partner" ? courtState.partner : courtState.you;
      const replayPartner = hitterId === "partner" ? courtState.you : courtState.partner;
      builtReplayContext = {
        you: replayYou,
        partner: replayPartner,
        opp1: courtState.opp1,
        opp2: courtState.opp2,
        ballZone: replayYou,
        ballSide: "left",
        incomingShot:
          wasAiTurn || isTimeout
            ? courtState.ball.type || "DRIVE"
            : aiShotHistory[0] || "DRIVE",
        note: turnMessage || turnTitle || undefined,
      };
    }

    const newEntry: SavedPlay = {
      id: `match-play-${Date.now()}`,
      title: playTitle,
      updatedAt: Date.now(),
      items: clonedFrames[0].items.map((it) => ({ ...it })),
      drawings: clonedFrames[0].drawings.map((dr) => ({ ...dr })),
      keyframes: clonedFrames,
      source: "match",
      isDrill: autoMarkAsDrill,
      drillPrompt,
      drillExplanation: turnMessage || turnTitle || undefined,
      drillTargetDepth: oppsAtNet ? "back" : "net",
      replayContext: builtReplayContext,
    };

    const res = upsertPlaybookEntry(
      userIdRef.current,
      newEntry,
      entitlements.maxPlaybookSlots
    );

    if (res.limitReached) {
      showFlash(
        `📘 ${
          entitlements.isGuest || !userIdRef.current
            ? t("pb_guest_limit_reached")
            : t("pb_limit_reached").replace(
                /\{max\}/g,
                String(entitlements.maxPlaybookSlots)
              )
        }`,
        "text-amber-400",
        3500
      );
      return;
    }

    setRallySaved(true);
    showFlash(`📘 ${t("game_pb_saved_btn")}`, "text-cyan-400", 2000);
  };

  const handleNextTurn = () => {
    if (!showResultOverlay) return;

    setShowResultOverlay(false);
    setActiveGearBoostMsg(null);
    setRallySaved(false);

    let newPlayerScore = playerScore;
    let newAiScore = aiScore;

    const isTimeout =
      turnMessage.includes("Time-Out") || turnMessage.includes("Tiempo agotado");
    const wasAiTurn = !commands[hitterId].shot && !isTimeout;

    // Tiefe Kopie verhindert direkte State-Mutation (kein Doppelzählen bei StrictMode / Schnellklick)
    const newStats: MatchStatsState = {
      player: { ...matchStats.player },
      ai: { ...matchStats.ai },
    };

    const lastShotHit =
      wasAiTurn || isTimeout ? courtState.ball.type : commands[hitterId].shot;
    const isAce = lastShotHit === "AUFSCHLAG";

    const isServeError = isAce && turnResult && turnResult.startsWith("error") && !isTimeout;

    if (turnResult && turnResult.startsWith("error")) {
      if (isServeError && serveNumber === 1) {
        resetForNextPoint(
          newPlayerScore + newAiScore,
          newPlayerScore,
          newAiScore,
          newStats,
          false,
          true
        );
        return;
      }

      if (wasAiTurn) {
        newPlayerScore += 1;
        newStats.ai.unforcedErrors += 1;
      } else {
        newAiScore += 1;
        newStats.player.unforcedErrors += 1;
      }
      setActiveScenario(null);
    } else if (turnMessage.includes("PUNKT GEWONNEN") || turnResult === "perfect") {
      if (wasAiTurn) {
        newAiScore += 1;
        if (isAce) newStats.ai.aces += 1;
        else newStats.ai.winners += 1;
      } else {
        newPlayerScore += 1;
        if (isAce) newStats.player.aces += 1;
        else newStats.player.winners += 1;
      }
      setActiveScenario(null);
    } else {
      const chosenShot = commands[hitterId].shot || "DRIVE";
      const aimedTarget = commands[hitterId].target || "C4";
      const aiRead = resolveAiPadelIntercept({
        startZone: courtState.ball.zone,
        targetZone: aimedTarget,
        shotType: chosenShot,
        opp1Zone: courtState.opp1,
        opp2Zone: courtState.opp2,
        aiDifficulty: effectiveAiDifficulty,
      });
      const actualOppBallZone = aiRead?.interceptZone || aimedTarget;

      setActiveScenario(null);
      setCourtState((prev) => ({
        ...prev,
        ball: {
          side: "right",
          zone: actualOppBallZone,
          type: chosenShot,
        },
      }));
      resetSelections(hitterId, false);
      setPhase("ai_prepare");
      return;
    }

    if (newPlayerScore > playerScore) {
      triggerPointWinHaptic();
    }

    setPlayerScore(newPlayerScore);
    setAiScore(newAiScore);
    setMatchStats(newStats);

    const targetScore = currentTargetScore;

    if (
      (newPlayerScore >= targetScore && newPlayerScore - newAiScore >= 2) ||
      (newAiScore >= targetScore && newAiScore - newPlayerScore >= 2)
    ) {
      setMatchSeconds(matchSecondsRef.current);
      setGameOver(true);
      setPlayIntro(false);
      setIsIntroPlaying(false);
      setPhase("player_planning");

      // ⚡ RPG ITEM-XP VERGABE
      const xpResult = addMatchXpToEquippedLoadout(newPlayerScore);
      setEarnedItemXp(xpResult.xpGained);
      setActiveLoadout(calculateLoadoutStats());
      if (xpResult.newlyReadyToUpgrade.length > 0) {
        showFlash(`⚡ +${xpResult.xpGained} XP – ${t("rpg_ready_upgrade")}`, "text-amber-400", 3500);
      }

      scheduleTimeout(() => {
        setShowGameOverUI(true);
      }, 4000);

      if (newPlayerScore > newAiScore && shouldShowRatingPrompt()) {
        scheduleTimeout(() => {
          setShowRatingModal(true);
        }, 5200);
      }

      localStorage.removeItem("tacpadel_savegame");

      const playerWon = newPlayerScore > newAiScore;
      const diff = Math.abs(newPlayerScore - newAiScore);

      const currentTourId = activeTournamentIdRef.current || activeTournamentId;
      const currentRoundNum =
        Number(activeTournamentRoundRef.current || activeTournamentRound) || 1;

      if (currentTourId) {
        let scoreChange = 0;
        let tpReward = 0;
        const tour = ALL_TOURNAMENTS.find((tr) => tr.id === currentTourId);
        const totalReward = Number(tour?.tacPointsReward) || 0;

        if (playerWon) {
          if (currentRoundNum === 1) {
            scoreChange = 50;
            tpReward = Math.round(totalReward * 0.2);
          } else if (currentRoundNum === 2) {
            scoreChange = 75;
            tpReward = Math.round(totalReward * 0.3);
          } else if (currentRoundNum >= 3) {
            scoreChange = 100;
            tpReward = Math.round(totalReward * 0.5);
          }
        } else {
          scoreChange = -50;
        }

        setLastScoreChange(scoreChange);
        const finalScore = Math.max(0, tacScore + scoreChange);
        setTacScore(finalScore);
        if (userIdRef.current) {
          localStorage.setItem("tacpadel_score", finalScore.toString());
        }
        setEarnedTP(tpReward);

        (async () => {
          try {
            const {
              data: { session },
            } = await supabase.auth.getSession();
            if (session?.user) {
              const { data: statsData, error: fetchStatsErr } = await supabase
                .from("user_stats")
                .select("tac_points")
                .eq("id", session.user.id)
                .maybeSingle();

              if (fetchStatsErr) {
                console.error("Fehler beim Laden der TacPoints:", fetchStatsErr);
              }

              const localTp = parseInt(localStorage.getItem("tacpadel_tac_points") || "0", 10);
              const safeLocalTp = Number.isFinite(localTp) ? localTp : 0;
              const baseTp =
                typeof statsData?.tac_points === "number" &&
                Number.isFinite(statsData.tac_points)
                  ? statsData.tac_points
                  : safeLocalTp;

              const updatedTp = Math.max(0, Math.round(baseTp + tpReward));
              localStorage.setItem("tacpadel_tac_points", updatedTp.toString());
              setCurrentTacPoints(updatedTp);

              const { error: upsertStatsErr } = await supabase
                .from("user_stats")
                .upsert(
                  {
                    id: session.user.id,
                    email: session.user.email,
                    points: finalScore,
                    tac_points: updatedTp,
                  },
                  { onConflict: "id" }
                );

              if (upsertStatsErr) {
                console.error("Upsert user_stats fehlgeschlagen, Fallback auf Update:", upsertStatsErr);
                const { error: updateStatsErr } = await supabase
                  .from("user_stats")
                  .update({ points: finalScore, tac_points: updatedTp })
                  .eq("id", session.user.id);
                if (updateStatsErr) {
                  console.error("Update user_stats fehlgeschlagen:", updateStatsErr);
                }
              }

              window.dispatchEvent(
                new CustomEvent("tacpadel-stats-updated", {
                  detail: { points: finalScore, tac_points: updatedTp },
                })
              );

              const matchResult = playerWon ? "win" : "loss";

              if (playerWon) {
                if (currentRoundNum < 3 && staminaModeEnabled) {
                  const currentStamina = staminaRef.current;
                  const savedTourStamina = JSON.parse(
                    localStorage.getItem("tacpadel_tour_stamina") || "{}"
                  );
                  savedTourStamina[currentTourId] = {
                    you: currentStamina.you,
                    partner: currentStamina.partner,
                  };
                  localStorage.setItem("tacpadel_tour_stamina", JSON.stringify(savedTourStamina));
                }

                if (currentRoundNum >= 3) {
                  const savedTourStamina = JSON.parse(
                    localStorage.getItem("tacpadel_tour_stamina") || "{}"
                  );
                  if (savedTourStamina[currentTourId]) {
                    delete savedTourStamina[currentTourId];
                    localStorage.setItem(
                      "tacpadel_tour_stamina",
                      JSON.stringify(savedTourStamina)
                    );
                  }
                  const { error: tpWinErr } = await supabase
                    .from("tour_progress")
                    .update({ status: "won" })
                    .eq("user_id", session.user.id)
                    .eq("tournament_id", currentTourId);
                  if (tpWinErr) console.error("tour_progress win error:", tpWinErr);
                } else {
                  const { error: tpNextErr } = await supabase
                    .from("tour_progress")
                    .update({ current_round: currentRoundNum + 1, status: "active" })
                    .eq("user_id", session.user.id)
                    .eq("tournament_id", currentTourId);
                  if (tpNextErr) console.error("tour_progress next error:", tpNextErr);
                }
              } else {
                if (currentRoundNum >= 3 || retryUsed) {
                  const savedTourStamina = JSON.parse(
                    localStorage.getItem("tacpadel_tour_stamina") || "{}"
                  );
                  if (savedTourStamina[currentTourId]) {
                    delete savedTourStamina[currentTourId];
                    localStorage.setItem(
                      "tacpadel_tour_stamina",
                      JSON.stringify(savedTourStamina)
                    );
                  }
                }
              }

              const { error: histErr } = await supabase.from("match_history").insert({
                user_id: session.user.id,
                points: finalScore,
                result: matchResult,
                aces: newStats.player.aces,
                winners: newStats.player.winners,
                unforced_errors: newStats.player.unforcedErrors,
                total_shots: newStats.player.totalShots,
                shots_perfect: newStats.player.shotsPerfect,
                duration_seconds: matchSecondsRef.current,
                match_type: "tournament",
                tac_points: updatedTp,
              });
              if (histErr) console.error("match_history insert error:", histErr);

              supabase.auth
                .updateUser({ data: { item_progress: xpResult.progressMap } })
                .catch(() => {});
            }
          } catch (err) {
            console.error("Fehler beim Speichern des Turnier-Ergebnisses:", err);
          }
        })();
      } else {
        let scoreChange = 0;
        if (playerWon) scoreChange = 100 + diff * 15;
        else scoreChange = -50 - diff * 10;

        setLastScoreChange(scoreChange);

        const finalScore = Math.max(0, tacScore + scoreChange);
        setTacScore(finalScore);
        if (userIdRef.current) {
          localStorage.setItem("tacpadel_score", finalScore.toString());
        }
        setEarnedTP(0);

        (async () => {
          try {
            const {
              data: { session },
            } = await supabase.auth.getSession();
            if (session?.user) {
              await supabase
                .from("user_stats")
                .update({ points: finalScore })
                .eq("id", session.user.id);

              window.dispatchEvent(
                new CustomEvent("tacpadel-stats-updated", {
                  detail: { points: finalScore },
                })
              );

              const matchResult = playerWon ? "win" : "loss";

              await supabase.from("match_history").insert({
                user_id: session.user.id,
                points: finalScore,
                result: matchResult,
                aces: newStats.player.aces,
                winners: newStats.player.winners,
                unforced_errors: newStats.player.unforcedErrors,
                total_shots: newStats.player.totalShots,
                shots_perfect: newStats.player.shotsPerfect,
                duration_seconds: matchSecondsRef.current,
                match_type: "single",
              });

              supabase.auth
                .updateUser({ data: { item_progress: xpResult.progressMap } })
                .catch(() => {});
            }
          } catch (err) {
            console.error("Fehler beim Speichern des Match-Ergebnisses:", err);
          }
        })();
      }
    } else {
      resetForNextPoint(newPlayerScore + newAiScore, newPlayerScore, newAiScore, newStats);
    }
  };

  const resetSelections = (
    defaultHitter: "you" | "partner" = "you",
    isServeTurn: boolean = false
  ) => {
    const defaultTarget = isRookie ? "C3" : null;
    setCommands({
      you: {
        run: null,
        shot: isServeTurn && defaultHitter === "you" ? "AUFSCHLAG" : null,
        target: defaultHitter === "you" ? defaultTarget : null,
      },
      partner: {
        run: null,
        shot: isServeTurn && defaultHitter === "partner" ? "AUFSCHLAG" : null,
        target: defaultHitter === "partner" ? defaultTarget : null,
      },
    });
    setTurnResult(null);
    setTurnTitle("");
    setTurnMessage("");
    setActiveChar(defaultHitter);
    setHitterId(defaultHitter);
    setCatchStatus("ok");
    hasGlassLockRef.current = false;
    setHasGlassLock(false);
    postGlassZonesRef.current = [];
    setPostGlassZones([]);
    lastInterceptContextRef.current = null;
    setLastBallContactType(null);
  };

  const resetForNextPoint = (
    _total: number,
    newPScore?: number,
    newAScore?: number,
    newStats?: MatchStatsState,
    suppressFlash: boolean = false,
    isSecondServe: boolean = false,
    aiProfileOverride?: AiProfile
  ) => {
    rallyKeyframesRef.current = [];
    rallyStepsRef.current = [];
    setRallySaved(false);

    const pScore = newPScore ?? playerScore;
    const aScore = newAScore ?? aiScore;
    const stats = newStats ?? matchStats;
    const totalPointsForServe = pScore + aScore;
    const profileToUse = aiProfileOverride || activeAiProfileRef.current;

    const { serverId: nextServerId, isRightCourt } = getServerInfo(totalPointsForServe);
    const currentPartnerDisplay = resolvePartnerDisplayName();
    setPartnerName(currentPartnerDisplay);

    let pYou = "B1",
      pPartner = "D4",
      pOpp1 = "B1",
      pOpp2 = "D1";
    let ballZone = "B1",
      ballSide: "left" | "right" = "left";
    let nextPhase: GamePhase = "player_planning";
    let receiverId = "you";

    if (nextServerId === "you") {
      if (isRightCourt) {
        pYou = "D1";
        pPartner = "D4";
        pOpp1 = "B1";
        pOpp2 = "D2";
        ballZone = "D1";
      } else {
        pYou = "B1";
        pPartner = "D4";
        pOpp1 = "B2";
        pOpp2 = "D1";
        ballZone = "B1";
      }
      ballSide = "left";
      nextPhase = "player_planning";
      receiverId = "you";
      if (!suppressFlash)
        showFlash(
          isSecondServe
            ? t("game_2nd_serve_flash")
            : `${playerName.toUpperCase()} ${t("game_serves_flash")}`,
          isSecondServe ? "text-amber-400" : "text-purple-400",
          3000
        );
    } else if (nextServerId === "partner") {
      if (isRightCourt) {
        pPartner = "D1";
        pYou = "B4";
        pOpp1 = "B1";
        pOpp2 = "D2";
        ballZone = "D1";
      } else {
        pPartner = "B1";
        pYou = "B4";
        pOpp1 = "B2";
        pOpp2 = "D1";
        ballZone = "B1";
      }
      ballSide = "left";
      nextPhase = "player_planning";
      receiverId = "partner";
      if (!suppressFlash)
        showFlash(
          isSecondServe
            ? `${t("game_2nd_serve_flash")} (${currentPartnerDisplay.toUpperCase()})`
            : `${currentPartnerDisplay.toUpperCase()} ${t("game_serves_flash")}`,
          isSecondServe ? "text-amber-400" : "text-cyan-400",
          3000
        );
    } else if (nextServerId === "opp1") {
      if (isRightCourt) {
        pOpp1 = "B1";
        pOpp2 = "D4";
        pPartner = "D1";
        pYou = "B2";
        ballZone = "B1";
        receiverId = "partner";
      } else {
        pOpp1 = "D1";
        pOpp2 = "D4";
        pYou = "B1";
        pPartner = "D2";
        ballZone = "D1";
        receiverId = "you";
      }
      ballSide = "right";
      nextPhase = "ai_prepare";
      if (!suppressFlash)
        showFlash(
          isSecondServe ? t("game_ai_2nd_serve_flash") : t("game_opp_serves_flash"),
          isSecondServe ? "text-amber-400" : "text-red-400",
          3000
        );
    } else if (nextServerId === "opp2") {
      if (isRightCourt) {
        pOpp2 = "B1";
        pOpp1 = "B4";
        pPartner = "D1";
        pYou = "B2";
        ballZone = "B1";
        receiverId = "partner";
      } else {
        pOpp2 = "D1";
        pOpp1 = "B4";
        pYou = "B1";
        pPartner = "D2";
        ballZone = "D1";
        receiverId = "you";
      }
      ballSide = "right";
      nextPhase = "ai_prepare";
      if (!suppressFlash)
        showFlash(
          isSecondServe ? t("game_ai_2nd_serve_flash") : t("game_opp_serves_flash"),
          isSecondServe ? "text-amber-400" : "text-red-400",
          3000
        );
    }

    const initialHitter =
      nextServerId === "you" || nextServerId === "partner" ? nextServerId : receiverId;
    const isOurServe = nextServerId === "you" || nextServerId === "partner";

    resetSelections(initialHitter as "you" | "partner", isOurServe);
    setActiveScenario(null);
    setLastShotQuality(null);
    setShotHistory([]);
    setAiShotHistory([]);
    setServeNumber(isSecondServe ? 2 : 1);

    const nextCourt = {
      you: pYou,
      partner: pPartner,
      opp1: pOpp1,
      opp2: pOpp2,
      ball: { side: ballSide, zone: ballZone, type: "PREPARE_SERVE" as const },
    };

    setCourtState(nextCourt);
    setPhase(nextPhase);

    const curTourId = activeTournamentIdRef.current;
    const curTourRound = activeTournamentRoundRef.current;
    const curTourDiff = activeTournamentDifficultyRef.current;

    let newStamina = staminaRef.current;
    if (staminaModeEnabled) {
      const isNewMatch = totalPointsForServe === 0 && !isSecondServe;
      if (!isNewMatch) {
        const aiTargetScore = curTourId
          ? (curTourDiff > 0 ? curTourDiff : tacScore) + (curTourRound - 1) * 100
          : tacScore;
        const currentLoadout = calculateLoadoutStats();
        const playerRegenPerPoint = Number(
          (1 / currentLoadout.matchModifiers.staminaDrainMultiplier).toFixed(1)
        );
        const maxOppStamina = Math.floor(
          getAiMaxStamina(aiTargetScore) * profileToUse.staminaMult
        );
        newStamina = {
          you: Math.min(
            MAX_PLAYER_STAMINA,
            Number((staminaRef.current.you + playerRegenPerPoint).toFixed(1))
          ),
          partner: Math.min(
            MAX_PLAYER_STAMINA,
            Number((staminaRef.current.partner + playerRegenPerPoint).toFixed(1))
          ),
          opp1: Math.min(maxOppStamina, staminaRef.current.opp1 + 1),
          opp2: Math.min(maxOppStamina, staminaRef.current.opp2 + 1),
        };
        setStamina(newStamina);
      }
    }

    if (userIdRef.current) {
      let matchLockedLoadout = {
        partnerId: localStorage.getItem("tacpadel_partner_id") || "partner_rookie",
        racketId: localStorage.getItem("tacpadel_racket_id") || "racket_starter",
        shotId: normalizeShotId(localStorage.getItem("tacpadel_power_shot")),
      };
      if (totalPointsForServe > 0 || isSecondServe) {
        try {
          const prevSave = JSON.parse(localStorage.getItem("tacpadel_savegame") || "{}");
          if (prevSave?.lockedLoadout) matchLockedLoadout = prevSave.lockedLoadout;
        } catch {}
      }

      const gameStateToSave = {
        userId: userIdRef.current,
        playerScore: pScore,
        aiScore: aScore,
        courtState: nextCourt,
        phase: nextPhase,
        matchStats: stats,
        stamina: staminaModeEnabled ? newStamina : undefined,
        tournamentId: curTourId,
        tournamentRound: curTourRound,
        tournamentDifficulty: curTourDiff,
        activeAiProfile: profileToUse,
        matchSeconds: matchSecondsRef.current,
        lockedLoadout: matchLockedLoadout,
      };
      localStorage.setItem("tacpadel_savegame", JSON.stringify(gameStateToSave));
    } else {
      localStorage.removeItem("tacpadel_savegame");
    }
  };

  const suppId = hitterId === "you" ? "partner" : "you";
  const isHitterReady = Boolean(
    commands[hitterId].run && commands[hitterId].shot && commands[hitterId].target
  );
  const isSupporterReady = Boolean(commands[suppId].run) || isRookie;

  const needsSupporterConfirm =
    !isRookie && isHitterReady && !commands[suppId].run && phase === "player_planning";
  const canSubmit = isHitterReady && isSupporterReady && phase === "player_planning";

  const isTimerPhase = phase === "timer_running";
  const isAiActive =
    phase === "ai_prepare" ||
    phase === "timer_running" ||
    (phase === "player_animating" && courtState.ball.side === "right");
  const isAnimPhase = phase === "player_animating" || phase === "timer_running";

  const activeRadarZones =
    hasGlassLock && postGlassZones.length > 0 ? postGlassZones : validInterceptZones;

  let submitText = t("game_submit_move");
  if (!commands[hitterId].run) submitText = t("game_missing_run");
  else if (!commands[hitterId].shot) submitText = t("game_missing_shot");
  else if (!commands[hitterId].target) submitText = t("game_missing_target");
  else if (needsSupporterConfirm) submitText = t("game_confirm_partner_pos");

  const onMainButtonClick = () => {
    if (isTimerPhase) return;
    if (needsSupporterConfirm) updateCommand(suppId, { run: courtState[suppId] });
    else if (canSubmit) handleSubmit();
  };

  const overlayIsTimeout =
    turnMessage.includes("Time-Out") || turnMessage.includes("Tiempo agotado");
  const overlayWasAiTurn = !commands[hitterId].shot && !overlayIsTimeout;
  const overlayLastShot =
    overlayWasAiTurn || overlayIsTimeout ? courtState.ball.type : commands[hitterId].shot;
  const isFirstServeFaultOverlay =
    overlayLastShot === "AUFSCHLAG" &&
    Boolean(turnResult && turnResult.startsWith("error")) &&
    !overlayIsTimeout &&
    serveNumber === 1;
  const isPointEndedOverlay = Boolean(
    (turnResult && turnResult.startsWith("error")) ||
      turnResult === "perfect" ||
      turnMessage.includes("PUNKT GEWONNEN")
  );
  const canSaveRallyToPlaybook =
    entitlements.canSaveMatchRally &&
    isPointEndedOverlay &&
    !isFirstServeFaultOverlay &&
    rallyKeyframesRef.current.length > 0;

  const StatCell = ({
    val,
    total,
    noBorderTop,
  }: {
    val: number;
    total: number;
    noBorderTop?: boolean;
  }) => {
    const pct = total > 0 ? Math.round((val / total) * 100) : 0;
    return (
      <div
        className={`py-2 text-white text-sm sm:text-base font-black flex flex-col items-center justify-center gap-0.5 ${
          noBorderTop ? "" : "border-t border-slate-700/50"
        }`}
      >
        <span>{val}</span>
        {total > 0 && (
          <span className="text-[8px] sm:text-[9px] text-slate-500 font-bold leading-none">
            ({pct}%)
          </span>
        )}
      </div>
    );
  };

  const currentTour = activeTournamentId
    ? ALL_TOURNAMENTS.find((tr) => tr.id === activeTournamentId)
    : null;
  const currentArenaModel = currentTour?.arenaModel || "/TacPadel.glb";
  const focusShotType = getFocusShotType(activeLoadout.shot.id);

  const hitterCurrentZone = hitterId === "you" ? courtState.you : courtState.partner;
  const rookieShotGuide = getRookieShotOptions(
    hitterCurrentZone,
    courtState.ball.type,
    courtState.opp1,
    courtState.opp2,
    focusShotType
  );
  const displayedShots = isRookie ? rookieShotGuide.shots : SHOT_TYPES;

  // Savegame nur parsen, wenn das Hauptmenü offen ist
  const { hasValidSave, savedMatchSubtext } = useMemo(() => {
    if (!isMenuOpen || !userId) {
      return { hasValidSave: false, savedMatchSubtext: "" };
    }
    const savedGameStr = localStorage.getItem("tacpadel_savegame");
    if (!savedGameStr) {
      return { hasValidSave: false, savedMatchSubtext: "" };
    }
    try {
      const parsed = JSON.parse(savedGameStr);
      if (parsed.userId !== userId) {
        localStorage.removeItem("tacpadel_savegame");
        return { hasValidSave: false, savedMatchSubtext: "" };
      }

      let subtext = "";
      if (parsed.tournamentId) {
        const tour = ALL_TOURNAMENTS.find((tr) => tr.id === parsed.tournamentId);
        const rName =
          parsed.tournamentRound === 3
            ? t("game_round_f")
            : parsed.tournamentRound === 2
            ? t("game_round_sf")
            : t("game_round_qf");
        subtext = `🏆 ${tour?.name || t("game_tournament_word")} (${rName})`;
      } else {
        subtext = `🎾 ${t("game_single_vs")} ${parsed.activeAiProfile?.teamName || "AI"}`;
      }
      subtext += ` | Score: ${parsed.playerScore}:${parsed.aiScore}`;

      return { hasValidSave: true, savedMatchSubtext: subtext };
    } catch {
      localStorage.removeItem("tacpadel_savegame");
      return { hasValidSave: false, savedMatchSubtext: "" };
    }
  }, [isMenuOpen, userId, gameOver, lang, t]);

  // Ausdauer-Prozentwerte sauber begrenzt (0–100 %)
  const opp1Pct = Math.max(0, Math.min(100, (stamina.opp1 / aiMaxStamina) * 100));
  const opp2Pct = Math.max(0, Math.min(100, (stamina.opp2 / aiMaxStamina) * 100));
  const youPct = Math.max(0, Math.min(100, (stamina.you / MAX_PLAYER_STAMINA) * 100));
  const partnerPct = Math.max(0, Math.min(100, (stamina.partner / MAX_PLAYER_STAMINA) * 100));

  const isOpp1Low = stamina.opp1 <= aiMaxStamina * 0.3;
  const isOpp2Low = stamina.opp2 <= aiMaxStamina * 0.3;
  const isYouLow = stamina.you <= MAX_PLAYER_STAMINA * 0.3;
  const isPartnerLow = stamina.partner <= MAX_PLAYER_STAMINA * 0.3;

  const canSwitchPlayer = phase === "player_planning" || isTimerPhase;
  const isYouSelected = canSwitchPlayer && activeChar === "you";
  const isPartnerSelected = canSwitchPlayer && activeChar === "partner";

  if (showTutorial) {
    return <GameTutorial onComplete={handleTutorialComplete} />;
  }

  return (
    <div
      className="w-full flex-1 flex flex-col bg-[#050b18] rounded-2xl border border-slate-900 shadow-2xl select-none text-slate-200 relative overflow-hidden"
      style={{
        height: isIpadScreen ? "calc(100dvh - 150px)" : "calc(100dvh - 120px)",
        minHeight: isIpadScreen ? "calc(100dvh - 150px)" : "650px",
      }}
    >
      {/* --- SEPARATES IN-GAME SHOP MODAL --- */}
      <InGameShopModal
        isOpen={isShopOpen}
        onClose={() => setIsShopOpen(false)}
        userId={userId}
        onLoadoutChanged={() => refreshLoadoutAndPartner()}
      />

      {/* --- ABANDON WARNING MODAL --- */}
      <AnimatePresence>
        {abandonWarning && (
          <div className="fixed inset-0 z-[300] flex items-center justify-center p-4 bg-black/95 backdrop-blur-md pointer-events-auto">
            <motion.div
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.9 }}
              className="bg-[#050b18] border border-red-500/50 p-6 sm:p-8 rounded-2xl shadow-[0_0_50px_rgba(239,68,68,0.2)] max-w-lg w-full text-center relative overflow-hidden"
            >
              <div className="absolute top-0 left-0 w-full h-1 bg-red-600" />
              <span className="text-5xl mb-4 block">⚠️</span>
              <h2 className="text-2xl font-black text-white uppercase tracking-widest mb-2">
                {t("game_abandon_title")}
              </h2>
              <p className="text-slate-300 text-sm mb-6 leading-relaxed">
                {t("game_abandon_desc_1")}{" "}
                <b className="text-red-400">{t("game_abandon_desc_bold")}</b>{" "}
                {t("game_abandon_desc_2")}
              </p>

              <div className="flex flex-col gap-3">
                <button
                  onClick={confirmAbandon}
                  className="w-full py-4 bg-red-600/20 border border-red-500 text-red-400 hover:bg-red-600 hover:text-white rounded-xl font-black text-sm tracking-widest uppercase transition-all"
                >
                  {t("game_abandon_confirm")}
                </button>
                <button
                  onClick={() => setAbandonWarning(null)}
                  className="w-full py-4 bg-slate-800 text-white rounded-xl font-black text-sm tracking-widest uppercase hover:bg-slate-700 transition-all"
                >
                  {t("game_abandon_cancel")}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* =================================================== */}
      {/* HAUPTMENÜ OVERLAY                                   */}
      {/* =================================================== */}
      <AnimatePresence>
        {isMenuOpen && !isTourOpen && (
          <div className="absolute inset-0 z-[200] bg-[#050b18] rounded-2xl overflow-hidden pointer-events-auto">
            <button
              onClick={() => setShowTutorial(true)}
              title={t("game_tutorial_tooltip")}
              className="absolute top-4 right-4 z-50 w-10 h-10 bg-slate-800/80 hover:bg-cyan-600 border border-slate-700 hover:border-cyan-400 text-slate-400 hover:text-white rounded-full font-black text-xl flex items-center justify-center transition-all shadow-lg hover:scale-110 active:scale-95"
            >
              ?
            </button>

            <div className="absolute inset-0 pointer-events-none">
              <img
                src="/logo.png"
                alt="TacPadel Background"
                className="w-full h-full object-cover object-top -translate-y-6 sm:-translate-y-4 opacity-100"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-[#050b18] via-[#050b18]/35 to-transparent"></div>
            </div>

            <div
              className={`relative z-10 h-full flex flex-col items-center justify-end px-4 gap-2 sm:gap-2.5 w-full ${
                isIpadScreen ? "pb-10" : "pb-3 sm:pb-5"
              }`}
            >
              {/* KLICKBARE LOADOUT-BOX -> ÖFFNET DIREKT DEN IN-GAME SHOP */}
              <motion.div
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => setIsShopOpen(true)}
                className={`w-full ${
                  isIpadScreen ? "max-w-md" : "max-w-sm"
                } bg-[#030611]/90 hover:bg-[#060d20]/95 border border-cyan-500/40 hover:border-cyan-400 rounded-xl px-3 py-2 backdrop-blur-md shadow-[0_0_20px_rgba(6,182,212,0.15)] cursor-pointer transition-all flex flex-col gap-1.5 group`}
              >
                <div className="flex justify-between items-center text-[9px] font-black uppercase tracking-wider">
                  <span className="text-cyan-400 truncate max-w-[48%]">
                    🤝 {t("game_loadout_partner")} {partnerName}
                  </span>
                  <span className="text-amber-400 group-hover:text-amber-300 flex items-center gap-1 shrink-0">
                    {t("game_loadout_shop_hint")}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1.5 pt-1 border-t border-slate-800/90 text-center text-[9px] font-black">
                  <div className="bg-slate-900/90 rounded py-0.5 text-orange-400">
                    PWR {activeLoadout.stats.smash}
                  </div>
                  <div className="bg-slate-900/90 rounded py-0.5 text-cyan-400">
                    CTRL {activeLoadout.stats.control}
                  </div>
                  <div className="bg-slate-900/90 rounded py-0.5 text-emerald-400">
                    DEF {activeLoadout.stats.defense}
                  </div>
                  <div className="bg-slate-900/90 rounded py-0.5 text-purple-400">
                    AGI {activeLoadout.stats.agility}
                  </div>
                </div>
              </motion.div>

              {!userId && (
                <div
                  className={`w-full ${
                    isIpadScreen ? "max-w-md" : "max-w-sm"
                  } bg-amber-950/70 border border-amber-500/40 rounded-xl px-3 py-2 text-center backdrop-blur-md shadow-lg`}
                >
                  <p className="text-[10px] font-black text-amber-400 uppercase tracking-widest mb-0.5">
                    {t("game_guest_title")}
                  </p>
                  <p className="text-[9px] text-slate-300 leading-snug">{t("game_guest_desc")}</p>
                </div>
              )}

              {tacScore < 1500 ? (
                <button
                  disabled
                  className={`w-full ${
                    isIpadScreen ? "max-w-md" : "max-w-sm"
                  } py-2.5 bg-slate-800/80 border border-slate-700 text-slate-500 font-black tracking-widest uppercase rounded-xl shadow-lg cursor-not-allowed flex flex-col items-center justify-center gap-0.5`}
                >
                  <span className="text-xs sm:text-sm">{t("game_single_locked")}</span>
                  <span className="text-[9px] text-slate-500 normal-case tracking-normal">
                    {t("game_single_locked_sub")}
                  </span>
                </button>
              ) : (
                <button
                  onClick={attemptStartNewGame}
                  className={`w-full ${
                    isIpadScreen ? "max-w-md" : "max-w-sm"
                  } py-3 sm:py-3.5 bg-gradient-to-r from-orange-600 to-orange-500 hover:from-orange-500 hover:to-orange-400 text-white font-black text-sm tracking-widest uppercase rounded-xl shadow-[0_0_25px_rgba(255,119,0,0.4)] hover:scale-[1.02] active:scale-95 transition-all`}
                >
                  {t("game_new_single")}
                </button>
              )}

              {hasValidSave && (
                <button
                  onClick={() => {
                    if (loadGame()) setIsMenuOpen(false);
                  }}
                  className={`w-full ${
                    isIpadScreen ? "max-w-md" : "max-w-sm"
                  } py-2.5 bg-gradient-to-r from-emerald-600 to-green-600 hover:from-emerald-500 hover:to-green-500 text-white rounded-xl shadow-[0_0_25px_rgba(16,185,129,0.4)] hover:scale-[1.02] active:scale-95 transition-all flex flex-col items-center justify-center gap-1`}
                >
                  <span className="font-black tracking-widest uppercase text-sm">
                    {t("game_continue_match")}
                  </span>
                  <span className="text-[9px] font-bold text-emerald-100 uppercase tracking-widest bg-black/25 px-2 py-0.5 rounded border border-emerald-400/30 text-center">
                    {savedMatchSubtext}
                  </span>
                </button>
              )}

              <button
                onClick={() => setIsTourOpen(true)}
                className={`w-full ${
                  isIpadScreen ? "max-w-md" : "max-w-sm"
                } py-3 sm:py-3.5 bg-gradient-to-r from-fuchsia-600 to-purple-600 hover:from-fuchsia-500 hover:to-purple-500 text-white font-black text-sm tracking-widest uppercase rounded-xl shadow-[0_0_20px_rgba(217,70,239,0.4)] hover:scale-[1.02] active:scale-95 transition-all`}
              >
                {t("game_tour_events")}
              </button>
            </div>
          </div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {isTourOpen && (
          <motion.div
            initial={{ opacity: 0, y: 50 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 50 }}
            className="absolute inset-0 z-[250] bg-[#02050a] rounded-2xl overflow-hidden pointer-events-auto"
          >
            <TourScreen
              onClose={() => setIsTourOpen(false)}
              onStartMatch={attemptStartTournamentMatch}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* PROFI BANNER */}
      <AnimatePresence>
        {showProfiBanner && (
          <motion.div
            initial={{ x: -800, skewX: 20, opacity: 0 }}
            animate={{ x: 0, skewX: 0, opacity: 1 }}
            exit={{ x: -800, skewX: 20, opacity: 0 }}
            transition={{ type: "spring", stiffness: 450, damping: 25, mass: 0.8 }}
            className="absolute top-24 left-0 right-0 z-[140] pointer-events-none flex justify-center px-4"
          >
            <div
              className="p-[2px] bg-gradient-to-r from-purple-500 via-[#050b14] to-fuchsia-500 shadow-[0_10px_30px_rgba(168,85,247,0.4)]"
              style={{
                clipPath:
                  "polygon(16px 0, calc(100% - 16px) 0, 100% 16px, 100% calc(100% - 16px), calc(100% - 16px) 100%, 16px 100%, 0 calc(100% - 14px), 0 16px)",
              }}
            >
              <div
                className="bg-[#03060c] flex items-center px-6 py-3 sm:px-8 sm:py-4 gap-4 sm:gap-6 relative overflow-hidden"
                style={{
                  clipPath:
                    "polygon(14px 0, calc(100% - 14px) 0, 100% 14px, 100% calc(100% - 14px), calc(100% - 14px) 100%, 14px 100%, 0 calc(100% - 14px), 0 14px)",
                }}
              >
                <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.03)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.03)_1px,transparent_1px)] bg-[size:8px_8px] opacity-30"></div>
                <div className="relative flex items-center justify-center shrink-0">
                  <div className="absolute w-10 h-10 sm:w-12 sm:h-12 rounded-full border border-dashed border-white/30 animate-[spin_4s_linear_infinite]"></div>
                  <div className="absolute w-12 h-12 sm:w-14 sm:h-14 rounded-full border-y-2 border-purple-500 opacity-70"></div>
                  <span className="text-xl sm:text-2xl z-10 font-black text-purple-400 drop-shadow-[0_0_10px_rgba(168,85,247,0.8)]">
                    🔥
                  </span>
                </div>
                <div className="flex flex-col justify-center z-10 leading-tight">
                  <span className="text-lg sm:text-2xl font-black uppercase tracking-widest text-purple-400 drop-shadow-[0_0_8px_rgba(168,85,247,0.5)]">
                    {t("game_pro_league_active")}
                  </span>
                  <span className="text-sm sm:text-lg font-black uppercase tracking-widest text-fuchsia-400 drop-shadow-[0_0_8px_rgba(217,70,239,0.5)]">
                    {t("game_no_tactic_lines")}
                  </span>
                </div>
                <div className="absolute right-2 sm:right-3 top-1/2 -translate-y-1/2 flex flex-col gap-1.5 opacity-60">
                  <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-fuchsia-500 rounded-full shadow-[0_0_5px_rgba(217,70,239,1)]"></div>
                  <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-fuchsia-500 rounded-full shadow-[0_0_5px_rgba(217,70,239,1)]"></div>
                  <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-fuchsia-500 rounded-full shadow-[0_0_5px_rgba(217,70,239,1)]"></div>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ROOKIE BANNER */}
      <AnimatePresence>
        {showRookieBanner && (
          <motion.div
            initial={{ x: -800, skewX: 20, opacity: 0 }}
            animate={{ x: 0, skewX: 0, opacity: 1 }}
            exit={{ x: -800, skewX: 20, opacity: 0 }}
            transition={{ type: "spring", stiffness: 450, damping: 25, mass: 0.8 }}
            className="absolute top-24 left-0 right-0 z-[140] pointer-events-none flex justify-center px-4"
          >
            <div
              className="p-[2px] bg-gradient-to-r from-emerald-500 via-[#050b14] to-cyan-500 shadow-[0_10px_30px_rgba(16,185,129,0.35)]"
              style={{
                clipPath:
                  "polygon(16px 0, calc(100% - 16px) 0, 100% 16px, 100% calc(100% - 16px), calc(100% - 16px) 100%, 16px 100%, 0 calc(100% - 14px), 0 16px)",
              }}
            >
              <div
                className="bg-[#03060c] flex items-center px-6 py-3 sm:px-8 sm:py-4 gap-4 sm:gap-6 relative overflow-hidden"
                style={{
                  clipPath:
                    "polygon(14px 0, calc(100% - 14px) 0, 100% 14px, 100% calc(100% - 14px), calc(100% - 14px) 100%, 14px 100%, 0 calc(100% - 14px), 0 14px)",
                }}
              >
                <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.03)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.03)_1px,transparent_1px)] bg-[size:8px_8px] opacity-30"></div>
                <div className="relative flex items-center justify-center shrink-0">
                  <div className="absolute w-10 h-10 sm:w-12 sm:h-12 rounded-full border border-dashed border-white/30 animate-[spin_4s_linear_infinite]"></div>
                  <div className="absolute w-12 h-12 sm:w-14 sm:h-14 rounded-full border-y-2 border-emerald-400 opacity-70"></div>
                  <span className="text-xl sm:text-2xl z-10 font-black text-emerald-400 drop-shadow-[0_0_10px_rgba(16,185,129,0.8)]">
                    💡
                  </span>
                </div>
                <div className="flex flex-col justify-center z-10 leading-tight">
                  <span className="text-base sm:text-xl font-black uppercase tracking-widest text-emerald-400 drop-shadow-[0_0_8px_rgba(16,185,129,0.5)]">
                    {lang === "en"
                      ? "ROOKIE COACH ACTIVE"
                      : lang === "es"
                      ? "COACH ROOKIE ACTIVO"
                      : "ROOKIE-COACH AKTIV"}
                  </span>
                  <span className="text-xs sm:text-sm font-black uppercase tracking-widest text-cyan-400 drop-shadow-[0_0_8px_rgba(6,182,212,0.5)]">
                    {lang === "en"
                      ? "AUTO-PARTNER & SHOT GUIDE (< 2000 TS)"
                      : lang === "es"
                      ? "AUTO-COMPAÑERO Y GUÍA (< 2000 TS)"
                      : "PARTNER-AUTOMATIK & ZIELHILFE (< 2000 TS)"}
                  </span>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* TRON FLASH BANNER */}
      <AnimatePresence>
        {flashMsg &&
          !isMenuOpen &&
          (() => {
            let rawText = flashMsg.text;
            let icon = "✓";

            const firstChar = rawText.charAt(0);
            if (["⭐", "❌", "⚠️", "✓", "🏆", "💥", "🎯", "🛡️", "⚡", "💡", "📘"].includes(firstChar)) {
              icon = firstChar;
              rawText = rawText.slice(1).trim();
            } else if (
              rawText.includes("KI ") ||
              rawText.includes("Gegner:") ||
              rawText.includes("Opponent:") ||
              rawText.includes("Rival:")
            ) {
              icon = "🤖";
            }

            const words = rawText.split(" ");
            const mid = Math.ceil(words.length / 2);
            const line1 = words.slice(0, mid).join(" ");
            const line2 = words.slice(mid).join(" ");

            const isError = flashMsg.color.includes("red");
            const isWarning = flashMsg.color.includes("amber");

            let leftGlow = "from-[#00f0ff]";
            let iconColor = "text-[#00f0ff] drop-shadow-[0_0_10px_rgba(0,240,255,0.8)]";
            let line1Color = "text-[#00f0ff] drop-shadow-[0_0_8px_rgba(0,240,255,0.5)]";
            const rightGlow = "to-[#ff7700]";
            const line2Color = "text-[#ff7700] drop-shadow-[0_0_8px_rgba(255,119,0,0.5)]";

            if (isError) {
              leftGlow = "from-red-500";
              iconColor = "text-red-500 drop-shadow-[0_0_10px_rgba(239,68,68,0.8)]";
              line1Color = "text-red-400 drop-shadow-[0_0_8px_rgba(239,68,68,0.5)]";
            } else if (isWarning) {
              leftGlow = "from-amber-400";
              iconColor = "text-amber-400 drop-shadow-[0_0_10px_rgba(251,191,36,0.8)]";
              line1Color = "text-amber-300 drop-shadow-[0_0_8px_rgba(251,191,36,0.5)]";
            }

            return (
              <motion.div
                initial={{ x: 800, skewX: -20, opacity: 0 }}
                animate={{ x: 0, skewX: 0, opacity: 1 }}
                exit={{ x: -800, skewX: 20, opacity: 0 }}
                transition={{ type: "spring", stiffness: 450, damping: 25, mass: 0.8 }}
                className="absolute top-6 left-0 right-0 z-[150] pointer-events-none flex justify-center px-4"
              >
                <div
                  className={`p-[2px] bg-gradient-to-r ${leftGlow} via-[#050b14] ${rightGlow} shadow-[0_10px_30px_rgba(0,0,0,0.8)]`}
                  style={{
                    clipPath:
                      "polygon(16px 0, calc(100% - 16px) 0, 100% 16px, 100% calc(100% - 16px), calc(100% - 16px) 100%, 16px 100%, 0 calc(100% - 14px), 0 16px)",
                  }}
                >
                  <div
                    className="bg-[#03060c] flex items-center px-6 py-3 sm:px-8 sm:py-4 gap-4 sm:gap-6 relative overflow-hidden"
                    style={{
                      clipPath:
                        "polygon(14px 0, calc(100% - 14px) 0, 100% 14px, 100% calc(100% - 14px), calc(100% - 14px) 100%, 14px 100%, 0 calc(100% - 14px), 0 14px)",
                    }}
                  >
                    <div className="absolute inset-0 bg-[linear-gradient(rgba(255,255,255,0.03)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.03)_1px,transparent_1px)] bg-[size:8px_8px] opacity-30"></div>
                    <div className="relative flex items-center justify-center shrink-0">
                      <div className="absolute w-10 h-10 sm:w-12 sm:h-12 rounded-full border border-dashed border-white/30 animate-[spin_4s_linear_infinite]"></div>
                      <div
                        className={`absolute w-12 h-12 sm:w-14 sm:h-14 rounded-full border-y-2 ${
                          isError
                            ? "border-red-500"
                            : isWarning
                            ? "border-amber-400"
                            : "border-[#00f0ff]"
                        } opacity-70`}
                      ></div>
                      <span className={`text-xl sm:text-2xl z-10 font-black ${iconColor}`}>
                        {icon}
                      </span>
                    </div>
                    <div className="flex flex-col justify-center z-10 leading-tight">
                      <span
                        className={`text-lg sm:text-2xl font-black uppercase tracking-widest ${line1Color}`}
                      >
                        {line1}
                      </span>
                      {line2 && (
                        <span
                          className={`text-lg sm:text-2xl font-black uppercase tracking-widest ${line2Color}`}
                        >
                          {line2}
                        </span>
                      )}
                    </div>
                    <div className="absolute right-2 sm:right-3 top-1/2 -translate-y-1/2 flex flex-col gap-1.5 opacity-60">
                      <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-orange-500 rounded-full shadow-[0_0_5px_rgba(255,119,0,1)]"></div>
                      <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-orange-500 rounded-full shadow-[0_0_5px_rgba(255,119,0,1)]"></div>
                      <div className="w-1 h-1 sm:w-1.5 sm:h-1.5 bg-orange-500 rounded-full shadow-[0_0_5px_rgba(255,119,0,1)]"></div>
                    </div>
                  </div>
                </div>
              </motion.div>
            );
          })()}
      </AnimatePresence>

      {/* GAME OVER OVERLAY */}
      <AnimatePresence>
        {showGameOverUI && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-[100] bg-black/95 backdrop-blur-md rounded-2xl border border-orange-500/50 pointer-events-auto overflow-y-auto custom-scrollbar"
          >
            <div className="min-h-full flex flex-col p-4 sm:p-8">
              <div className="m-auto flex flex-col items-center w-full max-w-5xl space-y-6 sm:space-y-8 py-6">
                {activeTournamentId && (
                  <div className="bg-purple-900/50 border border-purple-500 px-6 py-2 rounded-full mb-[-1rem]">
                    <span className="text-purple-300 font-black uppercase tracking-widest text-xs">
                      {t("game_tournament_word")}{" "}
                      {activeTournamentRound === 3
                        ? t("game_round_f")
                        : activeTournamentRound === 2
                        ? t("game_round_sf")
                        : t("game_round_qf")}
                    </span>
                  </div>
                )}

                <div className="text-center">
                  <h2 className="text-4xl sm:text-5xl font-black mb-2 uppercase tracking-widest drop-shadow-[0_0_20px_rgba(255,255,255,0.5)]">
                    {playerScore > aiScore ? (
                      <span className="text-emerald-400">{t("game_you_win")}</span>
                    ) : (
                      <span className="text-red-500">
                        💀 {activeAiProfile.teamName} {t("game_ai_wins")}
                      </span>
                    )}
                  </h2>
                  <p className="text-slate-300 text-lg font-bold">
                    {t("game_final_score_tb")} {playerScore} : {aiScore}
                  </p>

                  <div className="mt-4 flex flex-wrap justify-center gap-3">
                    <div className="bg-slate-800/50 border border-slate-700/50 px-6 py-2 rounded-lg flex flex-col items-center shadow-lg">
                      <span className="text-[10px] text-slate-500 uppercase tracking-widest font-black">
                        {t("game_match_duration")}
                      </span>
                      <span className="text-xl text-white font-black tracking-wider">
                        ⏱️ {formatMatchTime(matchSeconds)}
                      </span>
                    </div>

                    {earnedItemXp > 0 && (
                      <div className="bg-cyan-950/40 border border-cyan-500/40 px-6 py-2 rounded-lg flex flex-col items-center shadow-lg">
                        <span className="text-[10px] text-cyan-400 uppercase tracking-widest font-black">
                          {t("rpg_xp_label")}
                        </span>
                        <span className="text-xl text-white font-black tracking-wider">
                          ⚡ +{earnedItemXp} XP
                        </span>
                      </div>
                    )}
                  </div>

                  {activeTournamentId &&
                    playerScore < aiScore &&
                    getContinueFee(activeTournamentId, activeTournamentRound) !== null &&
                    !retryUsed && (
                      <div className="mt-8 flex flex-col items-center w-full max-w-sm mx-auto">
                        <div className="w-full h-px bg-gradient-to-r from-transparent via-amber-500/50 to-transparent mb-4"></div>
                        <span className="text-amber-400 font-black uppercase tracking-widest text-sm mb-2 drop-shadow-[0_0_8px_rgba(245,158,11,0.5)]">
                          {t("game_second_chance_q")}
                        </span>
                        <p className="text-[10px] text-slate-400 text-center mb-4 leading-relaxed">
                          {t("game_second_chance_desc")}
                        </p>

                        <button
                          disabled={
                            currentTacPoints <
                              getContinueFee(activeTournamentId, activeTournamentRound)! ||
                            isProcessingRetry
                          }
                          onClick={handleBuySecondChance}
                          className={`w-full py-4 rounded-xl font-black uppercase tracking-widest transition-all ${
                            currentTacPoints >=
                              getContinueFee(activeTournamentId, activeTournamentRound)! &&
                            !isProcessingRetry
                              ? "bg-amber-500 hover:bg-amber-400 text-black shadow-[0_0_15px_rgba(245,158,11,0.5)] hover:scale-105 active:scale-95"
                              : "bg-slate-800 text-slate-500 cursor-not-allowed"
                          }`}
                        >
                          {isProcessingRetry
                            ? t("game_buying")
                            : currentTacPoints <
                              getContinueFee(activeTournamentId, activeTournamentRound)!
                            ? `${t("game_not_enough_tp")} (${getContinueFee(
                                activeTournamentId,
                                activeTournamentRound
                              )} ${t("game_needed")})`
                            : `${t("game_replay_match")} (${getContinueFee(
                                activeTournamentId,
                                activeTournamentRound
                              )} TP)`}
                        </button>
                      </div>
                    )}
                </div>

                <div className="flex flex-col lg:flex-row gap-4 sm:gap-6 items-stretch justify-center w-full mt-6">
                  <div className="flex-1 flex flex-col gap-4 w-full">
                    <div className="flex-1 flex flex-col items-center justify-center bg-[#050b14] border border-slate-700/50 p-6 rounded-2xl shadow-[inset_0_0_20px_rgba(0,0,0,0.8)] w-full">
                      <span className="text-slate-400 text-xs font-black uppercase tracking-widest mb-4">
                        {t("game_your_tacscore")}
                      </span>
                      <div className="flex flex-col items-center gap-3">
                        <span className="text-6xl font-black text-white drop-shadow-[0_0_15px_rgba(255,255,255,0.2)]">
                          {tacScore}
                        </span>
                        <div
                          className={`px-5 py-1.5 rounded-full border ${
                            lastScoreChange > 0
                              ? "bg-emerald-900/30 border-emerald-500/50 text-emerald-400"
                              : "bg-red-900/30 border-red-500/50 text-red-500"
                          }`}
                        >
                          <span className="text-lg font-black tracking-widest whitespace-nowrap">
                            {lastScoreChange > 0 ? `+${lastScoreChange}` : lastScoreChange}{" "}
                            {t("game_points_label")}
                          </span>
                        </div>
                      </div>
                    </div>

                    {activeTournamentId && (
                      <div className="flex-1 flex flex-col items-center justify-center bg-[#050b14] border border-amber-900/50 p-4 rounded-2xl shadow-[inset_0_0_20px_rgba(245,158,11,0.1)] w-full">
                        <span className="text-amber-500/70 text-[10px] font-black uppercase tracking-widest mb-2">
                          {t("game_prize_money")} {activeTournamentRound})
                        </span>
                        <div className="flex flex-col items-center gap-1">
                          <span className="text-4xl font-black text-amber-400 drop-shadow-[0_0_15px_rgba(245,158,11,0.4)]">
                            +{earnedTP}
                          </span>
                          <span className="text-[10px] text-amber-500 font-bold uppercase tracking-widest">
                            TacPoints
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="flex-[1.5] w-full bg-[#050b14] border border-slate-700/50 rounded-2xl overflow-hidden shadow-[inset_0_0_20px_rgba(0,0,0,0.8)] flex flex-col">
                    <div className="bg-slate-800/50 py-2.5 text-center border-b border-slate-700/50 shrink-0">
                      <span className="text-slate-300 text-[10px] font-black uppercase tracking-widest">
                        {t("game_match_outcome")}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 text-center divide-x divide-slate-700/50">
                      <div className="py-2 flex flex-col justify-center bg-slate-900/40">
                        <span className="text-[10px] font-black text-cyan-400 uppercase tracking-widest">
                          {userTeamName}
                        </span>
                      </div>
                      <div className="py-2 flex flex-col justify-center bg-slate-900/20">
                        <span className="text-[9px] font-bold text-slate-500 uppercase tracking-widest">
                          {t("game_metric")}
                        </span>
                      </div>
                      <div className="py-2 flex flex-col justify-center bg-slate-900/40">
                        <span className="text-[10px] font-black text-red-400 uppercase tracking-widest">
                          {activeAiProfile.teamName}
                        </span>
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.player.aces}
                      </div>
                      <div className="py-2.5 text-orange-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex items-center justify-center border-t border-slate-700/50">
                        {t("game_aces")}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.ai.aces}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.player.winners}
                      </div>
                      <div className="py-2.5 text-emerald-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex items-center justify-center border-t border-slate-700/50">
                        {t("game_winners")}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.ai.winners}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.player.unforcedErrors}
                      </div>
                      <div className="py-2.5 text-red-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex items-center justify-center border-t border-slate-700/50">
                        {t("game_errors")}
                      </div>
                      <div className="py-2.5 text-white text-base sm:text-lg font-black border-t border-slate-700/50 flex items-center justify-center">
                        {matchStats.ai.unforcedErrors}
                      </div>
                    </div>
                    <div className="bg-slate-800/80 py-2.5 text-center border-y border-slate-700/50 shrink-0 mt-2">
                      <span className="text-slate-300 text-[10px] font-black uppercase tracking-widest">
                        {t("game_all_shots")}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 text-center divide-x divide-slate-700/50 mb-2">
                      <div className="py-2 text-slate-300 text-sm font-black flex items-center justify-center">
                        {matchStats.player.totalShots}
                      </div>
                      <div className="py-2 text-slate-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex items-center justify-center">
                        {t("game_total")}
                      </div>
                      <div className="py-2 text-slate-300 text-sm font-black flex items-center justify-center">
                        {matchStats.ai.totalShots}
                      </div>
                      <StatCell
                        val={matchStats.player.shotsPerfect}
                        total={matchStats.player.totalShots}
                      />
                      <div className="py-2 text-cyan-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex flex-col items-center justify-center border-t border-slate-700/50">
                        <span>{t("game_perfect")}</span>
                        <span className="text-[7px] opacity-60">⭐</span>
                      </div>
                      <StatCell val={matchStats.ai.shotsPerfect} total={matchStats.ai.totalShots} />
                      <StatCell
                        val={matchStats.player.shotsSuccess}
                        total={matchStats.player.totalShots}
                      />
                      <div className="py-2 text-emerald-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex flex-col items-center justify-center border-t border-slate-700/50">
                        <span>{t("game_solid")}</span>
                        <span className="text-[7px] opacity-60">✓</span>
                      </div>
                      <StatCell val={matchStats.ai.shotsSuccess} total={matchStats.ai.totalShots} />
                      <StatCell
                        val={matchStats.player.shotsRecovery}
                        total={matchStats.player.totalShots}
                      />
                      <div className="py-2 text-amber-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex flex-col items-center justify-center border-t border-slate-700/50">
                        <span>{t("game_shaky")}</span>
                        <span className="text-[7px] opacity-60">⚠️</span>
                      </div>
                      <StatCell
                        val={matchStats.ai.shotsRecovery}
                        total={matchStats.ai.totalShots}
                      />
                      <StatCell
                        val={matchStats.player.shotsError}
                        total={matchStats.player.totalShots}
                      />
                      <div className="py-2 text-red-400 font-bold text-[9px] sm:text-[10px] uppercase tracking-widest bg-slate-900/20 flex flex-col items-center justify-center border-t border-slate-700/50">
                        <span>{t("game_miss")}</span>
                        <span className="text-[7px] opacity-60">❌</span>
                      </div>
                      <StatCell val={matchStats.ai.shotsError} total={matchStats.ai.totalShots} />
                    </div>
                  </div>
                </div>

                {/* MATCH-KARTE TEILEN BUTTON */}
                <button
                  onClick={() =>
                    setSharePayload({
                      mode: "match_result",
                      playerScore,
                      aiScore,
                      opponentTeam: activeAiProfile.teamName,
                      tacScore,
                      isWin: playerScore > aiScore,
                      userName: playerName,
                    })
                  }
                  className="w-full sm:w-auto px-8 py-4 bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/60 text-cyan-300 font-black tracking-widest uppercase text-xs rounded-xl shadow-[0_0_20px_rgba(6,182,212,0.2)] hover:scale-105 active:scale-95 transition-all shrink-0"
                >
                  {lang === "en"
                    ? "📤 Share Match Card"
                    : lang === "es"
                    ? "📤 Compartir Tarjeta"
                    : "📤 Match-Karte teilen"}
                </button>

                {activeTournamentId ? (
                  <button
                    onClick={() => {
                      clearAllTimeouts();
                      const tourIdToClean = activeTournamentId;
                      setIsTourOpen(true);
                      setShowGameOverUI(false);
                      setPlayIntro(false);
                      setIsIntroPlaying(false);
                      activeTournamentIdRef.current = null;
                      setActiveTournamentId(null);

                      if (playerScore < aiScore) {
                        const savedTourStamina = JSON.parse(
                          localStorage.getItem("tacpadel_tour_stamina") || "{}"
                        );
                        if (tourIdToClean && savedTourStamina[tourIdToClean]) {
                          delete savedTourStamina[tourIdToClean];
                          localStorage.setItem(
                            "tacpadel_tour_stamina",
                            JSON.stringify(savedTourStamina)
                          );
                        }

                        supabase.auth.getSession().then(({ data: { session } }) => {
                          if (session?.user) {
                            supabase
                              .from("tour_progress")
                              .update({ status: "eliminated" })
                              .eq("user_id", session.user.id)
                              .eq("tournament_id", tourIdToClean);
                          }
                        });
                      }
                    }}
                    className="w-full sm:w-auto px-8 sm:px-10 py-4 sm:py-5 bg-gradient-to-r from-purple-600 to-fuchsia-600 hover:from-purple-500 hover:to-fuchsia-500 text-white font-black tracking-widest uppercase rounded-xl shadow-[0_0_30px_rgba(217,70,239,0.4)] hover:scale-105 active:scale-95 transition-all shrink-0"
                  >
                    {playerScore < aiScore ? t("game_give_up_back_tour") : t("game_back_tour")}
                  </button>
                ) : (
                  <div className="flex flex-col sm:flex-row gap-4 w-full sm:w-auto justify-center">
                    {tacScore < 1500 ? (
                      <button
                        disabled
                        className="w-full sm:w-auto px-8 sm:px-10 py-3 bg-slate-800/80 border border-slate-700 text-slate-500 font-black tracking-widest uppercase rounded-xl shadow-lg cursor-not-allowed flex flex-col items-center justify-center gap-1 shrink-0"
                      >
                        <span className="text-sm">{t("game_match_locked_1500")}</span>
                        <span className="text-[8px] text-slate-500 normal-case tracking-normal">
                          {t("game_single_locked_sub")}
                        </span>
                      </button>
                    ) : (
                      <button
                        onClick={startNewGame}
                        className="w-full sm:w-auto px-8 sm:px-10 py-4 sm:py-5 bg-gradient-to-r from-orange-600 to-orange-500 hover:from-orange-500 hover:to-orange-400 text-white font-black tracking-widest uppercase rounded-xl shadow-[0_0_30px_rgba(255,119,0,0.4)] hover:scale-105 active:scale-95 transition-all shrink-0"
                      >
                        {t("game_new_match")}
                      </button>
                    )}
                    <button
                      onClick={() => {
                        clearAllTimeouts();
                        setShowGameOverUI(false);
                        setPlayIntro(false);
                        setIsIntroPlaying(false);
                        setIsMenuOpen(true);
                      }}
                      className="w-full sm:w-auto px-8 sm:px-10 py-4 sm:py-5 bg-slate-800 hover:bg-slate-700 text-white font-black tracking-widest uppercase rounded-xl border border-slate-700 shadow-lg hover:scale-105 active:scale-95 transition-all shrink-0"
                    >
                      {t("game_to_menu")}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* --- COURT BEREICH --- */}
      <div
        className={`relative w-full flex-1 ${
          isIpadScreen ? "min-h-[760px]" : "min-h-[400px] sm:min-h-[500px]"
        } overflow-hidden pointer-events-auto`}
      >
        {/* --- AUSDAUER & SPIELERWECHSEL HUD OVERLAY --- */}
        <AnimatePresence>
          {!isMenuOpen && !isIntroPlaying && !gameOver && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 z-30 pointer-events-none"
            >
              {staminaModeEnabled && (
                <>
                  <div className="absolute top-4 left-4 flex flex-col gap-1 w-24 sm:w-32 opacity-80">
                    <div className="flex justify-between items-end">
                      <span className="text-[9px] font-black text-red-400 uppercase tracking-widest drop-shadow-[0_0_5px_rgba(248,113,113,0.8)]">
                        {activeAiProfile.p1}
                      </span>
                      {isOpp1Low && (
                        <span className="text-[8px] text-red-500 font-black animate-pulse drop-shadow-[0_0_5px_rgba(239,68,68,0.8)]">
                          ⚠️ LOW
                        </span>
                      )}
                    </div>
                    <div
                      className={`h-1.5 w-full bg-slate-900/80 rounded-full border overflow-hidden shadow-[0_0_10px_rgba(0,0,0,0.5)] ${
                        isOpp1Low ? "border-red-500/80" : "border-slate-700"
                      }`}
                    >
                      <div
                        className={`h-full transition-[width] duration-500 ease-out ${
                          isOpp1Low
                            ? "bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.8)]"
                            : "bg-gradient-to-r from-red-600 to-red-400"
                        }`}
                        style={{ width: `${opp1Pct}%` }}
                      />
                    </div>
                  </div>

                  <div className="absolute top-4 right-4 flex flex-col gap-1 w-24 sm:w-32 opacity-80 items-end">
                    <div className="flex justify-between items-end w-full flex-row-reverse">
                      <span className="text-[9px] font-black text-red-400 uppercase tracking-widest drop-shadow-[0_0_5px_rgba(248,113,113,0.8)]">
                        {activeAiProfile.p2}
                      </span>
                      {isOpp2Low && (
                        <span className="text-[8px] text-red-500 font-black animate-pulse drop-shadow-[0_0_5px_rgba(239,68,68,0.8)]">
                          ⚠️ LOW
                        </span>
                      )}
                    </div>
                    <div
                      className={`h-1.5 w-full bg-slate-900/80 rounded-full border overflow-hidden shadow-[0_0_10px_rgba(0,0,0,0.5)] ${
                        isOpp2Low ? "border-red-500/80" : "border-slate-700"
                      }`}
                    >
                      <div
                        className={`h-full transition-[width] duration-500 ease-out ml-auto ${
                          isOpp2Low
                            ? "bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.8)]"
                            : "bg-gradient-to-l from-red-600 to-red-400"
                        }`}
                        style={{ width: `${opp2Pct}%` }}
                      />
                    </div>
                  </div>
                </>
              )}

              {/* KLICKBARE SPIELER-KARTE LINKS (DU) */}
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
                  <span
                    className={`text-[10px] font-black uppercase tracking-widest truncate ${
                      isYouSelected
                        ? "text-purple-200 drop-shadow-[0_0_8px_rgba(168,85,247,0.85)]"
                        : "text-purple-400/90"
                    }`}
                  >
                    {playerName}
                  </span>

                  {staminaModeEnabled && isYouLow ? (
                    <span className="text-[9px] text-red-400 font-black animate-pulse shrink-0">
                      ⚠️ LOW
                    </span>
                  ) : canSwitchPlayer && commands.you.run ? (
                    <span className="text-[8px] font-black px-1.5 py-0.5 rounded bg-purple-500/25 border border-purple-400/50 text-purple-200 shrink-0">
                      → {commands.you.run}
                    </span>
                  ) : isYouSelected ? (
                    <span className="w-2 h-2 rounded-full bg-purple-400 shadow-[0_0_8px_rgba(168,85,247,1)] shrink-0" />
                  ) : canSwitchPlayer ? (
                    <span className="text-[9px] font-black text-slate-400 shrink-0">⇄</span>
                  ) : null}
                </div>

                {staminaModeEnabled && (
                  <div
                    className={`h-2 w-full bg-slate-900/90 rounded-full border overflow-hidden shadow-[0_0_10px_rgba(0,0,0,0.8)] ${
                      isYouLow
                        ? "border-red-500/80"
                        : isYouSelected
                        ? "border-purple-400/60"
                        : "border-slate-700"
                    }`}
                  >
                    <div
                      className={`h-full transition-[width] duration-500 ease-out ${
                        isYouLow
                          ? "bg-red-500 shadow-[0_0_15px_rgba(239,68,68,1)] animate-pulse"
                          : "bg-gradient-to-r from-purple-600 to-purple-400 shadow-[0_0_10px_rgba(168,85,247,0.5)]"
                      }`}
                      style={{ width: `${youPct}%` }}
                    />
                  </div>
                )}
              </button>

              {/* KLICKBARE SPIELER-KARTE RECHTS (PARTNER) */}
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
                  <span
                    className={`text-[10px] font-black uppercase tracking-widest truncate ${
                      isPartnerSelected
                        ? "text-cyan-200 drop-shadow-[0_0_8px_rgba(6,182,212,0.85)]"
                        : "text-cyan-400/90"
                    }`}
                  >
                    {partnerName}
                  </span>

                  {staminaModeEnabled && isPartnerLow ? (
                    <span className="text-[9px] text-red-400 font-black animate-pulse shrink-0">
                      ⚠️ LOW
                    </span>
                  ) : canSwitchPlayer && commands.partner.run ? (
                    <span className="text-[8px] font-black px-1.5 py-0.5 rounded bg-cyan-500/25 border border-cyan-400/50 text-cyan-200 shrink-0">
                      → {commands.partner.run}
                    </span>
                  ) : isPartnerSelected ? (
                    <span className="w-2 h-2 rounded-full bg-cyan-400 shadow-[0_0_8px_rgba(6,182,212,1)] shrink-0" />
                  ) : canSwitchPlayer ? (
                    <span className="text-[9px] font-black text-slate-400 shrink-0">⇄</span>
                  ) : null}
                </div>

                {staminaModeEnabled && (
                  <div
                    className={`h-2 w-full bg-slate-900/90 rounded-full border overflow-hidden shadow-[0_0_10px_rgba(0,0,0,0.8)] ${
                      isPartnerLow
                        ? "border-red-500/80"
                        : isPartnerSelected
                        ? "border-cyan-400/60"
                        : "border-slate-700"
                    }`}
                  >
                    <div
                      className={`h-full transition-[width] duration-500 ease-out ml-auto ${
                        isPartnerLow
                          ? "bg-red-500 shadow-[0_0_15px_rgba(239,68,68,1)] animate-pulse"
                          : "bg-gradient-to-l from-cyan-600 to-cyan-400 shadow-[0_0_10px_rgba(6,182,212,0.5)]"
                      }`}
                      style={{ width: `${partnerPct}%` }}
                    />
                  </div>
                )}
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="absolute inset-0 z-10 w-full h-full">
          <ScenarioCourt3D
            arenaModel={currentArenaModel}
            partnerId={activeLoadout.partner.id}
            racketId={activeLoadout.racket.id}
            playIntro={playIntro}
            gameOver={gameOver}
            onIntroFinished={() => {
              setPlayIntro(false);
              setIsIntroPlaying(false);
              if (!isMenuOpen && !gameOver) {
                triggerProfiBanner();

                const info = getServerInfo(playerScore + aiScore);
                if (info.serverId === "you") {
                  showFlash(
                    `${playerName.toUpperCase()} ${t("game_serves_flash")}`,
                    "text-purple-400",
                    3000
                  );
                } else if (info.serverId === "partner") {
                  showFlash(
                    `${partnerName.toUpperCase()} ${t("game_serves_flash")}`,
                    "text-cyan-400",
                    3000
                  );
                } else {
                  showFlash(
                    `${activeAiProfile.teamName.toUpperCase()} ${t("game_serves_flash")}`,
                    "text-red-400",
                    3000
                  );
                }
              }
            }}
            level="Spielzug"
            positions={courtState}
            hasSubmitted={isAnimPhase}
            bestZones={activeScenario ? activeScenario.bestZones : []}
            acceptableZones={
              isRookie && isTimerPhase
                ? activeRadarZones
                : activeScenario
                ? [activeScenario.laufZone]
                : []
            }
            profiMode={isProfi}
            aiDifficulty={effectiveAiDifficulty}
            selectedZone={
              phase === "ai_prepare"
                ? null
                : isAiActive
                ? aiTarget
                : commands[hitterId].target || (isRookie ? "C3" : null)
            }
            selectedLaufZone={commands.you.run}
            selectedPartnerZone={commands.partner.run}
            activeChar={isAiActive ? aiHitterId : activeChar}
            hitterId={isAiActive ? aiHitterId : hitterId}
            isTimerActive={isTimerPhase}
            turnResult={turnResult}
            previewShot={
              phase === "player_planning"
                ? commands[hitterId].shot || (isRookie ? "DRIVE" : null)
                : null
            }
            timerDuration={timerDuration}
            validInterceptZones={validInterceptZones}
            aiTrajectory={aiTrajectory}
            onBallIntercepted={handleBallIntercepted}
            onGlassHit={handleGlassHit}
            onZoneClick={(id) => {
              if (phase === "player_planning" && activeChar === hitterId)
                updateCommand(activeChar, { target: id });
            }}
            onLaufZoneClick={(id) => {
              if (phase === "player_planning" || isTimerPhase)
                updateCommand(activeChar, { run: id });
            }}
            onPlayerClick={(char) => {
              if (phase === "player_planning" || isTimerPhase)
                setActiveChar(char as "you" | "partner");
            }}
            playerScore={playerScore}
            aiScore={aiScore}
            isAiActive={isAiActive}
            phase={phase}
            isTimerPhase={isTimerPhase}
            isPlayerTeamServe={isPlayerTeamServe}
            hidePlayerLabels={!showNameTags}
            userTeamName={userTeamName}
            activeAiProfile={activeAiProfile}
            targetScore={currentTargetScore}
            matchTitle={currentMatchTitle}
            showZoneLabels={isRookie}
            showCourtMarkings={isRookie}
          />
        </div>
      </div>

      {/* --- ACTION BAR (KONSTANTE HÖHE OHNE LAYOUT-SPRUNG) --- */}
      <div
        className={`w-full z-40 bg-[#050b18] border-t border-slate-700 p-2 sm:p-3 shadow-[0_-10px_30px_rgba(0,0,0,0.8)] flex flex-col gap-2 shrink-0 transition-opacity duration-700 ${
          isIntroPlaying || (gameOver && !showGameOverUI)
            ? "opacity-0 pointer-events-none"
            : "opacity-100"
        }`}
      >
        {phase === "ai_prepare" && (
          <div className="flex items-center justify-center gap-2 py-2">
            <div className="w-4 h-4 rounded-full border-t-2 border-red-500 animate-spin" />
            <h3 className="text-red-400 font-black tracking-widest uppercase text-[10px]">
              🤖 {activeAiProfile.teamName}{" "}
              {courtState.ball.type === "PREPARE_SERVE"
                ? t("game_ai_serving")
                : t("game_ai_checking_gaps")}
              ...
            </h3>
          </div>
        )}

        {phase === "player_animating" && !showResultOverlay && (
          <div className="flex items-center justify-center py-2">
            <h3 className="text-orange-400 font-black tracking-widest uppercase text-[10px] animate-pulse">
              {t("game_ball_in_flight")}
            </h3>
          </div>
        )}

        {(phase === "player_planning" || phase === "timer_running") && !gameOver && (
          <>
            <div className="flex items-center justify-between px-1 mb-1 mt-0.5 gap-2">
              <div className="flex items-center gap-2 truncate">
                <span
                  className={`text-[9px] font-black tracking-widest uppercase ${
                    activeChar === "you" ? "text-purple-400" : "text-cyan-400"
                  }`}
                >
                  {activeChar === "you" ? playerName.toUpperCase() : partnerName.toUpperCase()}{" "}
                  {hitterId === activeChar
                    ? courtState.ball.type === "PREPARE_SERVE"
                      ? `(${serveNumber}. ${t("game_serve_num")})`
                      : `(${t("game_hitter_role")})`
                    : `(${t("game_cover_role")})`}
                </span>

                {phase === "player_planning" &&
                  courtState.ball.type !== "PREPARE_SERVE" &&
                  lastBallContactType && (
                    <span
                      className={`text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded border shrink-0 ${
                        lastBallContactType === "after_glass"
                          ? "bg-orange-950/60 border-orange-500/60 text-orange-300"
                          : "bg-emerald-950/60 border-emerald-500/50 text-emerald-300"
                      }`}
                    >
                      {lastBallContactType === "after_glass"
                        ? lang === "en"
                          ? "🪟 AFTER GLASS"
                          : lang === "es"
                          ? "🪟 TRAS CRISTAL"
                          : "🪟 NACH SCHEIBE"
                        : lang === "en"
                        ? "⚡ BEFORE GLASS"
                        : lang === "es"
                        ? "⚡ ANTES CRISTAL"
                        : "⚡ VOR SCHEIBE"}
                    </span>
                  )}

                <span className="hidden sm:inline-block text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-400">
                  🎾 {activeLoadout.racket.name} • ⚡{" "}
                  {focusShotType ? formatShotName(focusShotType, lang) : activeLoadout.shot.badge}
                </span>
              </div>
              <div className="w-2/5 sm:w-1/2 bg-slate-900 rounded-full h-1.5 overflow-hidden border border-slate-800 shrink-0">
                <div
                  ref={progressBarRef}
                  className={`h-full ${isTimerPhase ? "bg-emerald-500 w-full" : "w-0 opacity-0"}`}
                />
              </div>
            </div>

            {/* 🟢 ROOKIE-HILFE 3: Abfang-Radar-Tipp während der Ball fliegt */}
            {isRookie && isTimerPhase && activeRadarZones.length > 0 && (
              <div
                className={`px-2.5 py-1 rounded-lg border text-[9px] font-black uppercase tracking-wider text-center animate-pulse ${
                  hasGlassLock
                    ? "bg-orange-950/50 border-orange-500/50 text-orange-300"
                    : "bg-emerald-950/50 border-emerald-500/40 text-emerald-300"
                }`}
              >
                {hasGlassLock
                  ? lang === "en"
                    ? `🪟 Off the glass! Catch rebound in zone ${activeRadarZones.slice(0, 2).join(" or ")}!`
                    : lang === "es"
                    ? `🪟 ¡Rebote en cristal! Atrápala en zona ${activeRadarZones.slice(0, 2).join(" o ")}!`
                    : `🪟 Scheiben-Abpraller! Fang den Ball in Zone ${activeRadarZones.slice(0, 2).join(" oder ")} ab!`
                  : lang === "en"
                  ? `🎯 Coach Radar: Move ${activeChar === "you" ? playerName : partnerName} to zone ${activeRadarZones.slice(0, 2).join(" or ")}!`
                  : lang === "es"
                  ? `🎯 Radar Coach: ¡Mueve a ${activeChar === "you" ? playerName : partnerName} a la zona ${activeRadarZones.slice(0, 2).join(" o ")}!`
                  : `🎯 Coach-Radar: Lauf mit ${activeChar === "you" ? playerName : partnerName} in Zone ${activeRadarZones.slice(0, 2).join(" oder ")}!`}
              </div>
            )}

            {isTimerPhase ? (
              <div
                className={`w-full mb-2 min-h-[42px] px-3 py-1.5 rounded-lg border flex items-center justify-between gap-2 transition-colors ${
                  hasGlassLock
                    ? "bg-orange-950/45 border-orange-500/60 shadow-[0_0_12px_rgba(249,115,22,0.2)]"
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
                      ? lang === "en"
                        ? "🪟 GLASS HIT — TAP ORANGE REBOUND ZONE"
                        : lang === "es"
                        ? "🪟 CRISTAL — TOCA ZONA NARANJA"
                        : "🪟 SCHEIBE — ORANGES FELD ANTIPPEN"
                      : lang === "en"
                      ? `⚡ TAP INTERCEPT ZONE (${activeChar === "you" ? playerName : partnerName})`
                      : lang === "es"
                      ? `⚡ TOCA ZONA DE DEFENSA (${activeChar === "you" ? playerName : partnerName})`
                      : `⚡ ABFANG-FELD ANTIPPEN (${activeChar === "you" ? playerName : partnerName})`}
                  </span>
                  <span className="text-[8px] font-bold text-slate-400 truncate">
                    {lang === "en"
                      ? "Switch player via the cards above"
                      : lang === "es"
                      ? "Cambia de jugador con las tarjetas de arriba"
                      : "Spielerwechsel über die Namenskarten oben"}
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
              <div className="grid grid-cols-3 gap-1.5 mb-2 min-h-[42px]">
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
                          ? commands[activeChar].shot === focusShotType
                            ? `⚡ ${formatShotName(commands[activeChar].shot!, lang)}`
                            : formatShotName(commands[activeChar].shot!, lang)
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
                      {hitterId === "you" ? playerName : partnerName} {t("game_has_ball")}
                    </span>
                  </div>
                )}
              </div>
            )}

            <button
              onClick={onMainButtonClick}
              disabled={(!canSubmit && !needsSupporterConfirm) || isTimerPhase}
              className={`w-full py-2.5 font-black text-[10px] tracking-widest uppercase rounded-lg border transition-all ${
                isTimerPhase
                  ? "bg-slate-900 text-slate-700 border-slate-800 cursor-not-allowed"
                  : canSubmit
                  ? "bg-gradient-to-r from-emerald-600 to-green-600 text-white border-emerald-400/50 shadow-[0_0_15px_rgba(16,185,129,0.3)]"
                  : needsSupporterConfirm
                  ? "bg-emerald-900/50 text-emerald-400 border-emerald-500/50 shadow-[0_0_15px_rgba(16,185,129,0.2)] animate-pulse"
                  : "bg-slate-800 text-slate-500 border-slate-700 cursor-not-allowed"
              }`}
            >
              {isTimerPhase ? t("game_time_running") : submitText}
            </button>
          </>
        )}
      </div>

      {/* SCHLAG-AUSWAHL MODAL */}
      <AnimatePresence>
        {isShotModalOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsShotModalOpen(false)}
              className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-sm pointer-events-auto"
            />
            <motion.div
              drag="y"
              dragConstraints={{ top: 0, bottom: 0 }}
              dragElastic={0.2}
              onDragEnd={(_, info) => {
                if (info.offset.y > 100) setIsShotModalOpen(false);
              }}
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              className={`fixed ${
                isIpadScreen ? "bottom-28" : "bottom-20 lg:bottom-6"
              } left-3 right-3 lg:left-1/2 lg:-translate-x-1/2 lg:w-full lg:max-w-2xl z-[70] bg-[#050b18] border border-orange-500/40 p-5 rounded-3xl shadow-[0_-20px_50px_rgba(0,0,0,0.95)] flex flex-col max-h-[75vh] touch-none pointer-events-auto`}
            >
              <div className="w-12 h-1.5 bg-slate-700 rounded-full mx-auto mb-4 cursor-grab active:cursor-grabbing" />
              <div className="flex justify-between items-center mb-3 gap-2">
                <h3 className="text-sm font-black tracking-widest text-orange-400 uppercase">
                  {t("game_which_shot_modal")}
                </h3>
                <span className="text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40">
                  ⚡ {t("game_focus_label")} {activeLoadout.shot.name}
                </span>
              </div>
              <div
                className={`grid ${
                  isRookie ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-3 sm:grid-cols-4"
                } gap-2 overflow-y-auto custom-scrollbar pb-2`}
              >
                {displayedShots.map((shot) => {
                  const isSelected = commands[activeChar].shot === shot;
                  const isFocusShot = shot === focusShotType;
                  const isCoachRecommended = isRookie && rookieShotGuide.recommended.includes(shot);
                  const btnStyle = isSelected
                    ? "bg-orange-600/20 border-orange-500 text-orange-300 shadow-[0_0_10px_rgba(255,119,0,0.2)]"
                    : isCoachRecommended
                    ? "bg-emerald-950/40 border-emerald-500/60 text-emerald-300 shadow-[0_0_10px_rgba(16,185,129,0.15)]"
                    : isFocusShot
                    ? "bg-amber-950/30 border-amber-500/50 text-amber-300 hover:bg-amber-900/40"
                    : "bg-slate-900/40 border-slate-800 text-slate-400 hover:bg-slate-800/60";
                  return (
                    <button
                      key={shot}
                      disabled={isAnimPhase}
                      onClick={() => {
                        updateCommand(activeChar, { shot });
                        setIsShotModalOpen(false);
                      }}
                      className={`w-full flex flex-col items-center justify-center py-3 px-1 rounded-lg border text-[9px] font-black tracking-wider uppercase transition-all duration-200 text-center ${btnStyle}`}
                    >
                      <span>{formatShotName(shot, lang)}</span>
                      {isCoachRecommended && (
                        <span className="text-[7px] text-emerald-400 font-black mt-0.5">
                          💡 COACH
                        </span>
                      )}
                      {isFocusShot && (
                        <span className="text-[7px] text-amber-400 font-black mt-0.5">
                          {t("game_focus_boost")}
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

      {/* ERGEBNIS-OVERLAY NACH SCHLAG / PUNKT */}
      <AnimatePresence>
        {phase === "player_animating" && showResultOverlay && !gameOver && (
          <motion.div
            initial={{ y: 100, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 100, opacity: 0 }}
            transition={{ type: "spring", stiffness: 200, damping: 25 }}
            className={`fixed ${
              isIpadScreen ? "bottom-28" : "bottom-24 lg:bottom-6"
            } left-4 right-4 lg:left-1/2 lg:-translate-x-1/2 lg:w-full lg:max-w-5xl z-50 bg-[#050b18]/95 backdrop-blur-xl border border-slate-700 p-4 sm:p-6 rounded-2xl shadow-[0_-10px_50px_rgba(0,0,0,0.9)] pointer-events-auto`}
          >
            <div
              className={`flex flex-col md:flex-row gap-4 sm:gap-6 items-center ${
                showExplanations ? "justify-between" : "justify-center"
              }`}
            >
              {showExplanations && (
                <div className="flex-1 text-center md:text-left flex flex-col justify-center gap-2">
                  {activeGearBoostMsg && (
                    <div className="inline-flex items-center self-center md:self-start gap-2 px-3 py-1 rounded-full bg-gradient-to-r from-amber-500/20 to-cyan-500/20 border border-amber-400/50 text-amber-300 text-[10px] font-black uppercase tracking-wider shadow-[0_0_15px_rgba(245,158,11,0.25)]">
                      <span>{activeGearBoostMsg}</span>
                    </div>
                  )}
                  <p className="text-slate-200 text-sm sm:text-base leading-relaxed max-w-3xl font-medium">
                    {turnMessage}
                  </p>
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-2.5 w-full md:w-auto items-stretch sm:items-center justify-center shrink-0">
                {canSaveRallyToPlaybook && (
                  <button
                    onClick={handleSaveRallyToPlaybook}
                    disabled={rallySaved}
                    className={`w-full sm:w-auto px-5 py-4 sm:py-5 font-black text-xs tracking-[0.14em] uppercase rounded-xl border transition-all whitespace-nowrap ${
                      rallySaved
                        ? "bg-emerald-950/60 border-emerald-500/50 text-emerald-300 cursor-default"
                        : "bg-cyan-950/60 hover:bg-cyan-900/80 border-cyan-500/50 text-cyan-300 hover:scale-105 active:scale-95 shadow-[0_0_15px_rgba(6,182,212,0.2)]"
                    }`}
                  >
                    {rallySaved ? t("game_pb_saved_btn") : t("game_pb_save_btn")}
                  </button>
                )}

                <button
                  onClick={handleNextTurn}
                  className={`w-full ${
                    showExplanations ? "sm:w-auto" : "max-w-md"
                  } px-10 py-5 bg-white hover:bg-slate-200 text-black font-black text-xs tracking-[0.2em] uppercase rounded-xl shadow-[0_0_20px_rgba(255,255,255,0.2)] hover:scale-105 active:scale-95 whitespace-nowrap`}
                >
                  {isFirstServeFaultOverlay
                    ? lang === "en"
                      ? "2ND SERVE →"
                      : lang === "es"
                      ? "2.º SAQUE →"
                      : "2. AUFSCHLAG →"
                    : turnResult && turnResult.startsWith("error")
                    ? t("game_next_point_btn")
                    : turnResult === "perfect"
                    ? t("game_point_won_btn")
                    : t("game_next_action_ai_btn")}
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* --- SHARE CARD & RATING MODALS --- */}
      <ShareCardModal payload={sharePayload} onClose={() => setSharePayload(null)} />
      <RatingPromptModal isOpen={showRatingModal} onClose={() => setShowRatingModal(false)} />
    </div>
  );
}
