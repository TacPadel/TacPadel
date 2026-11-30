import {
  BOARD_V_WIDTH,
  BOARD_V_HEIGHT,
  PlaybookDraggableItem,
  PlaybookKeyframe,
  PlaybookStudioDrawing,
  ReplayContext,
  ReplayStep,
  SavedPlay,
  boardCoordsToZone,
} from "./playbook";
import {
  GAP_THRESHOLD,
  WIDE_GAP_THRESHOLD,
  DEPTH_GAP_THRESHOLD,
  DEEP_DEF_THRESHOLD,
} from "./tacticsMath";
import {
  Point2D,
  SplitCourtCalibration,
  projectVideoToBoard,
  isInsideCourtBounds,
  clampToBoard,
} from "./homography";
import type { EstimatedShotType } from "./videoAudioAnalyzer";

export type PlayerId = "a1" | "a2" | "b1" | "b2";
export type TeamSide = "A" | "B";

export interface NormalizedBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MediaPipeDetectionLike {
  boundingBox?: {
    originX: number;
    originY: number;
    width: number;
    height: number;
  };
  categories?: Array<{
    score?: number;
  }>;
}

export interface CourtPlayerCandidate {
  pt: Point2D;
  box: NormalizedBox;
  score: number;
  team: TeamSide;
}

export interface TrackedFramePlayers {
  positions: Record<PlayerId, Point2D>;
  boxes: Record<PlayerId, NormalizedBox | null>;
  detectedCount: number;
}

export interface MotionVerificationResult {
  isLikelyOnCourtHit: boolean;
  bestHitterId: PlayerId;
  bestMotionScore: number;
  motionByPlayer: Record<PlayerId, number>;
  reason: "strong_motion" | "team_alternation" | "rejected_background_noise";
}

export interface AnalyzedVideoFrame {
  id: string;
  timeSec: number;
  snapshotUrl: string;
  items: PlaybookDraggableItem[];
  hitterId: PlayerId;
  shotType: EstimatedShotType;
  detectedCount: number;
  audioConfidence: number;
  motionScore: number;
  verifiedByMotion: boolean;
}

export type TacticalIssueCategory =
  | "rubber_band_width"
  | "rubber_band_depth"
  | "no_mans_land"
  | "lob_vulnerable"
  | "compact_formation";

export interface TacticalMomentIssue {
  frameIndex: number;
  timeSec: number;
  severity: "critical" | "warning" | "good";
  category: TacticalIssueCategory;
  title: string;
  detail: string;
  recommendation: string;
  teamAGapMeters: number;
  teamADepthGapMeters: number;
}

export interface VideoTacticsReport {
  totalShots: number;
  verifiedHitRatio: number;
  rejectedNoisePeaks: number;
  avgTeamAGapMeters: number;
  maxTeamAGapMeters: number;
  netControlPercentA: number;
  score: number;
  headline: string;
  summary: string;
  issues: TacticalMomentIssue[];
  criticalFrameIndex: number;
  criticalReplayContext: ReplayContext | null;
}

const NET_X = BOARD_V_WIDTH / 2;
const PX_PER_METER_X = (BOARD_V_WIDTH - 20) / 20; // 740px = 20m Spielfeldlänge
const PX_PER_METER_Y = (BOARD_V_HEIGHT - 20) / 10; // 360px = 10m Spielfeldbreite

export function createDefaultBoardPositions(): Record<PlayerId, Point2D> {
  return {
    a1: { x: 130, y: 110 },
    a2: { x: 130, y: 270 },
    b1: { x: 630, y: 110 },
    b2: { x: 630, y: 270 },
  };
}

export function buildBoardItems(
  positions: Record<PlayerId, Point2D>,
  ballPos: Point2D
): PlaybookDraggableItem[] {
  const safeBall = clampToBoard(ballPos);
  return [
    { id: "a1", x: Math.round(positions.a1.x), y: Math.round(positions.a1.y), color: "#e74c3c", label: "A1", isPlayer: true },
    { id: "a2", x: Math.round(positions.a2.x), y: Math.round(positions.a2.y), color: "#e74c3c", label: "A2", isPlayer: true },
    { id: "b1", x: Math.round(positions.b1.x), y: Math.round(positions.b1.y), color: "#f1c40f", label: "B1", isPlayer: true },
    { id: "b2", x: Math.round(positions.b2.x), y: Math.round(positions.b2.y), color: "#f1c40f", label: "B2", isPlayer: true },
    { id: "ball", x: safeBall.x, y: safeBall.y, color: "#2ecc71", label: "●", isPlayer: false },
  ];
}

export function getBallPositionForHitter(
  hitterId: PlayerId,
  positions: Record<PlayerId, Point2D>
): Point2D {
  const p = positions[hitterId];
  const offsetX = hitterId.startsWith("a") ? 24 : -24;
  return clampToBoard({ x: p.x + offsetX, y: p.y });
}

/**
 * Filtert MediaPipe-Personen per 6-Punkte-Homographie auf dein eigenes Spielfeld
 * und trennt sie sauber in Team A (vorne) und Team B (hinten).
 */
export function extractCourtPlayersFromDetections(
  rawDetections: MediaPipeDetectionLike[],
  canvasWidth: number,
  canvasHeight: number,
  calibration: SplitCourtCalibration
): { teamA: CourtPlayerCandidate[]; teamB: CourtPlayerCandidate[] } {
  const teamA: CourtPlayerCandidate[] = [];
  const teamB: CourtPlayerCandidate[] = [];

  if (canvasWidth <= 0 || canvasHeight <= 0) {
    return { teamA, teamB };
  }

  for (const det of rawDetections) {
    const bbox = det.boundingBox;
    if (!bbox || bbox.width <= 0 || bbox.height <= 0) continue;

    const score = det.categories?.[0]?.score ?? 0.5;
    const normBox: NormalizedBox = {
      x: Math.max(0, Math.min(1, bbox.originX / canvasWidth)),
      y: Math.max(0, Math.min(1, bbox.originY / canvasHeight)),
      w: Math.max(0.01, Math.min(1, bbox.width / canvasWidth)),
      h: Math.max(0.01, Math.min(1, bbox.height / canvasHeight)),
    };

    // Fußpunkt = untere Mitte der Person-Box
    const footNorm: Point2D = {
      x: normBox.x + normBox.w * 0.5,
      y: Math.min(1, normBox.y + normBox.h * 0.97),
    };

    const projected = projectVideoToBoard(calibration, footNorm);
    if (!isInsideCourtBounds(projected, 55)) continue;

    const clamped = clampToBoard(projected);
    if (clamped.x <= NET_X) {
      teamA.push({
        pt: { x: Math.min(NET_X - 15, clamped.x), y: clamped.y },
        box: normBox,
        score,
        team: "A",
      });
    } else {
      teamB.push({
        pt: { x: Math.max(NET_X + 15, clamped.x), y: clamped.y },
        box: normBox,
        score,
        team: "B",
      });
    }
  }

  teamA.sort((a, b) => b.score - a.score);
  teamB.sort((a, b) => b.score - a.score);

  return {
    teamA: teamA.slice(0, 2),
    teamB: teamB.slice(0, 2),
  };
}

function dampTeleport(prev: Point2D, next: Point2D, isFirstFrame: boolean): Point2D {
  if (isFirstFrame) return next;
  const dist = Math.hypot(next.x - prev.x, next.y - prev.y);
  // Unrealistischer Einzelframe-Sprung (z. B. Glas-Reflexion) sanft abbremsen
  if (dist > 210) {
    return {
      x: Math.round(prev.x + (next.x - prev.x) * 0.45),
      y: Math.round(prev.y + (next.y - prev.y) * 0.45),
    };
  }
  return next;
}

function matchTeamPair(
  candidates: CourtPlayerCandidate[],
  prevFirst: Point2D,
  prevSecond: Point2D,
  isFirstFrame: boolean
): {
  firstPos: Point2D;
  secondPos: Point2D;
  firstBox: NormalizedBox | null;
  secondBox: NormalizedBox | null;
} {
  if (candidates.length === 0) {
    return {
      firstPos: prevFirst,
      secondPos: prevSecond,
      firstBox: null,
      secondBox: null,
    };
  }

  if (candidates.length === 1) {
    const c = candidates[0];
    const d1 = Math.hypot(c.pt.x - prevFirst.x, c.pt.y - prevFirst.y);
    const d2 = Math.hypot(c.pt.x - prevSecond.x, c.pt.y - prevSecond.y);
    if (d1 <= d2) {
      return {
        firstPos: dampTeleport(prevFirst, c.pt, isFirstFrame),
        secondPos: prevSecond,
        firstBox: c.box,
        secondBox: null,
      };
    }
    return {
      firstPos: prevFirst,
      secondPos: dampTeleport(prevSecond, c.pt, isFirstFrame),
      firstBox: null,
      secondBox: c.box,
    };
  }

  const [c0, c1] = candidates;
  if (isFirstFrame) {
    const ordered = c0.pt.y <= c1.pt.y ? [c0, c1] : [c1, c0];
    return {
      firstPos: ordered[0].pt,
      secondPos: ordered[1].pt,
      firstBox: ordered[0].box,
      secondBox: ordered[1].box,
    };
  }

  const costDirect =
    Math.hypot(c0.pt.x - prevFirst.x, c0.pt.y - prevFirst.y) +
    Math.hypot(c1.pt.x - prevSecond.x, c1.pt.y - prevSecond.y);
  const costSwapped =
    Math.hypot(c1.pt.x - prevFirst.x, c1.pt.y - prevFirst.y) +
    Math.hypot(c0.pt.x - prevSecond.x, c0.pt.y - prevSecond.y);

  const [m0, m1] = costDirect <= costSwapped ? [c0, c1] : [c1, c0];
  return {
    firstPos: dampTeleport(prevFirst, m0.pt, false),
    secondPos: dampTeleport(prevSecond, m1.pt, false),
    firstBox: m0.box,
    secondBox: m1.box,
  };
}

/** Ordnet erkannte Personen stabil a1, a2, b1, b2 samt Bounding-Boxes zu */
export function trackFramePlayers(
  rawDetections: MediaPipeDetectionLike[],
  canvasWidth: number,
  canvasHeight: number,
  calibration: SplitCourtCalibration,
  prevPositions: Record<PlayerId, Point2D>,
  isFirstFrame: boolean
): TrackedFramePlayers {
  const { teamA, teamB } = extractCourtPlayersFromDetections(
    rawDetections,
    canvasWidth,
    canvasHeight,
    calibration
  );

  const matchedA = matchTeamPair(
    teamA,
    prevPositions.a1,
    prevPositions.a2,
    isFirstFrame
  );
  const matchedB = matchTeamPair(
    teamB,
    prevPositions.b1,
    prevPositions.b2,
    isFirstFrame
  );

  return {
    positions: {
      a1: matchedA.firstPos,
      a2: matchedA.secondPos,
      b1: matchedB.firstPos,
      b2: matchedB.secondPos,
    },
    boxes: {
      a1: matchedA.firstBox,
      a2: matchedA.secondBox,
      b1: matchedB.firstBox,
      b2: matchedB.secondBox,
    },
    detectedCount: teamA.length + teamB.length,
  };
}

/**
 * Misst die lokale Pixel-Bewegung im Schläger-/Oberkörperbereich einer Spieler-Box
 * zwischen zwei kurz aufeinanderfolgenden Bildern (z. B. t - 0.12s und t + 0.10s).
 * Rückgabewert liegt normiert im Bereich 0..1.
 */
export function computeBoxMotionDelta(
  before: ImageData,
  after: ImageData,
  box: NormalizedBox | null
): number {
  if (!box || before.width !== after.width || before.height !== after.height) {
    return 0;
  }

  const w = before.width;
  const h = before.height;

  // Box leicht nach links/rechts & oben erweitern, um den Schläger-Schwung mitzunehmen
  const padX = box.w * 0.25;
  const padTop = box.h * 0.18;
  const x0 = Math.max(0, Math.floor((box.x - padX) * w));
  const x1 = Math.min(w - 1, Math.ceil((box.x + box.w + padX) * w));
  const y0 = Math.max(0, Math.floor((box.y - padTop) * h));
  // Obere 82 % der Box (Arme/Schläger/Torso) priorisieren
  const y1 = Math.min(h - 1, Math.ceil((box.y + box.h * 0.82) * h));

  if (x1 <= x0 + 2 || y1 <= y0 + 2) return 0;

  const dA = before.data;
  const dB = after.data;
  let changedPixels = 0;
  let totalDiff = 0;
  let samples = 0;

  for (let y = y0; y <= y1; y += 2) {
    const rowOffset = y * w;
    for (let x = x0; x <= x1; x += 2) {
      const idx = (rowOffset + x) * 4;
      const lumA = 0.299 * dA[idx] + 0.587 * dA[idx + 1] + 0.114 * dA[idx + 2];
      const lumB = 0.299 * dB[idx] + 0.587 * dB[idx + 1] + 0.114 * dB[idx + 2];
      const diff = Math.abs(lumA - lumB);

      totalDiff += diff;
      if (diff >= 24) changedPixels++;
      samples++;
    }
  }

  if (samples === 0) return 0;

  const changeRatio = changedPixels / samples;
  const avgDiffNorm = totalDiff / (samples * 85);
  return Number(Math.min(1, changeRatio * 0.65 + avgDiffNorm * 0.35).toFixed(3));
}

/**
 * Visueller Hallen-Gegenbeweis + automatische Schläger-Zuweisung:
 * Prüft, welcher der 4 Spieler auf deinem Feld zum Audio-Peak tatsächlich geschwungen hat.
 * Verwirft Nebenplatz-Geräusche, wenn sich auf dem eigenen Court fast nichts bewegt.
 */
export function verifyHitAndPickHitter(params: {
  beforeFrame: ImageData | null;
  afterFrame: ImageData | null;
  boxes: Record<PlayerId, NormalizedBox | null>;
  audioConfidence: number;
  lastHitterTeam: TeamSide | null;
  strictHallFilter: boolean;
}): MotionVerificationResult {
  const {
    beforeFrame,
    afterFrame,
    boxes,
    audioConfidence,
    lastHitterTeam,
    strictHallFilter,
  } = params;

  const ids: PlayerId[] = ["a1", "a2", "b1", "b2"];
  const motionByPlayer: Record<PlayerId, number> = {
    a1: 0,
    a2: 0,
    b1: 0,
    b2: 0,
  };

  if (beforeFrame && afterFrame) {
    for (const id of ids) {
      motionByPlayer[id] = computeBoxMotionDelta(
        beforeFrame,
        afterFrame,
        boxes[id]
      );
    }
  }

  const expectedTeam: TeamSide | null =
    lastHitterTeam === "A" ? "B" : lastHitterTeam === "B" ? "A" : null;

  let bestHitterId: PlayerId = expectedTeam === "B" ? "b1" : "a1";
  let bestWeighted = -1;
  let bestRawMotion = 0;

  for (const id of ids) {
    const raw = motionByPlayer[id];
    if (raw > bestRawMotion) bestRawMotion = raw;

    const team: TeamSide = id.startsWith("a") ? "A" : "B";
    // Im Padel wechseln die Teams fast immer ab -> sanfter Bonus für die Gegenseite
    const alternationFactor =
      expectedTeam === null ? 1.0 : team === expectedTeam ? 1.28 : 0.85;
    // Spieler hinten im Bild (Team B) sind kleiner -> leicht kompensieren
    const perspectiveFactor = team === "B" ? 1.12 : 1.0;

    const weighted = raw * alternationFactor * perspectiveFactor;
    if (weighted > bestWeighted) {
      bestWeighted = weighted;
      bestHitterId = id;
    }
  }

  // Schwelle gegen Nebenplatz-Geräusche: leiser/mittlerer Audio-Peak + kaum Bewegung = verwerfen
  const minMotionThreshold = strictHallFilter ? 0.068 : 0.045;
  const hasStrongAudio = audioConfidence >= 0.82;

  if (
    beforeFrame &&
    afterFrame &&
    bestRawMotion < minMotionThreshold &&
    !hasStrongAudio
  ) {
    return {
      isLikelyOnCourtHit: false,
      bestHitterId,
      bestMotionScore: bestRawMotion,
      motionByPlayer,
      reason: "rejected_background_noise",
    };
  }

  return {
    isLikelyOnCourtHit: true,
    bestHitterId,
    bestMotionScore: bestRawMotion,
    motionByPlayer,
    reason: bestRawMotion >= minMotionThreshold ? "strong_motion" : "team_alternation",
  };
}

/**
 * Glättet nach dem Scan die Ball-Flugbahn und verfeinert Lob- bzw. Scheiben-Schläge
 * anhand der Spielerpositionen und der Flugzeit zwischen zwei Schlägen.
 */
export function refineRallyBallAndShots(
  frames: AnalyzedVideoFrame[]
): AnalyzedVideoFrame[] {
  if (frames.length === 0) return frames;

  return frames.map((frame, idx) => {
    const next = frames[idx + 1];
    let shotType = frame.shotType;

    if (next) {
      const dt = next.timeSec - frame.timeSec;
      const hitterItem = frame.items.find((i) => i.id === frame.hitterId);
      const isTeamAHitting = frame.hitterId.startsWith("a");

      const opp1 = frame.items.find((i) => i.id === (isTeamAHitting ? "b1" : "a1"));
      const opp2 = frame.items.find((i) => i.id === (isTeamAHitting ? "b2" : "a2"));
      const nextBall = next.items.find((i) => i.id === "ball");

      if (hitterItem && opp1 && opp2 && nextBall) {
        const hitterDeep = isTeamAHitting
          ? hitterItem.x < 210
          : hitterItem.x > BOARD_V_WIDTH - 210;
        const oppAtNet = isTeamAHitting
          ? (opp1.x + opp2.x) / 2 < NET_X + 150
          : (opp1.x + opp2.x) / 2 > NET_X - 150;
        const landsDeep = isTeamAHitting
          ? nextBall.x > BOARD_V_WIDTH - 190
          : nextBall.x < 190;

        if (dt >= 1.35 && hitterDeep && oppAtNet && landsDeep) {
          shotType = "arrow_lob";
        } else if (
          shotType === "arrow_ball" &&
          (isTeamAHitting ? hitterItem.x < 115 : hitterItem.x > BOARD_V_WIDTH - 115) &&
          dt >= 0.85
        ) {
          shotType = "arrow_glass";
        }
      }
    }

    return {
      ...frame,
      shotType,
    };
  });
}

function getMetersBetween(a: Point2D, b: Point2D): {
  totalMeters: number;
  widthMeters: number;
  depthMeters: number;
} {
  const dxMeters = Math.abs(a.x - b.x) / PX_PER_METER_X;
  const dyMeters = Math.abs(a.y - b.y) / PX_PER_METER_Y;
  return {
    totalMeters: Number(Math.hypot(dxMeters, dyMeters).toFixed(1)),
    widthMeters: Number(dyMeters.toFixed(1)),
    depthMeters: Number(dxMeters.toFixed(1)),
  };
}

function formatSecLabel(sec: number): string {
  const mins = Math.floor(sec / 60);
  const rem = (sec - mins * 60).toFixed(1).padStart(4, "0");
  return `${mins}:${rem}`;
}

function buildCriticalReplayContext(
  frames: AnalyzedVideoFrame[],
  criticalIdx: number,
  note: string
): ReplayContext | null {
  if (frames.length === 0) return null;
  const safeIdx = Math.max(0, Math.min(frames.length - 1, criticalIdx));

  const getFrameZones = (f: AnalyzedVideoFrame) => {
    const a1 = f.items.find((i) => i.id === "a1") || { x: 130, y: 110 };
    const a2 = f.items.find((i) => i.id === "a2") || { x: 130, y: 270 };
    const b1 = f.items.find((i) => i.id === "b1") || { x: 630, y: 110 };
    const b2 = f.items.find((i) => i.id === "b2") || { x: 630, y: 270 };
    const ball = f.items.find((i) => i.id === "ball") || { x: a1.x, y: a1.y };
    const ballSide: "left" | "right" = ball.x <= NET_X ? "left" : "right";

    return {
      you: boardCoordsToZone(a1.x, a1.y, "left"),
      partner: boardCoordsToZone(a2.x, a2.y, "left"),
      opp1: boardCoordsToZone(b1.x, b1.y, "right"),
      opp2: boardCoordsToZone(b2.x, b2.y, "right"),
      ballZone: boardCoordsToZone(ball.x, ball.y, ballSide),
      ballSide,
    };
  };

  const mapShotName = (shotType: EstimatedShotType, hitterX: number, isTeamA: boolean): string => {
    if (shotType === "arrow_lob") return "LOB";
    if (shotType === "arrow_glass") return "BAJADA";
    const nearNet = isTeamA ? hitterX > NET_X - 140 : hitterX < NET_X + 140;
    return nearNet ? "VOLLEY" : "DRIVE";
  };

  const introSteps: ReplayStep[] = [];
  for (let i = 0; i < safeIdx; i++) {
    const cur = frames[i];
    const nxt = frames[i + 1];
    const zCur = getFrameZones(cur);
    const zNxt = getFrameZones(nxt);
    const hitterItem = cur.items.find((it) => it.id === cur.hitterId);
    const actorMap: Record<PlayerId, ReplayStep["actor"]> = {
      a1: "you",
      a2: "partner",
      b1: "opp1",
      b2: "opp2",
    };

    introSteps.push({
      actor: actorMap[cur.hitterId],
      shot: mapShotName(cur.shotType, hitterItem?.x ?? 180, cur.hitterId.startsWith("a")),
      fromZone: zCur.ballZone,
      toZone: zNxt.ballZone,
      ballSideBefore: zCur.ballSide,
      ballSideAfter: zNxt.ballSide,
      youBefore: zCur.you,
      partnerBefore: zCur.partner,
      opp1Before: zCur.opp1,
      opp2Before: zCur.opp2,
      youAfter: zNxt.you,
      partnerAfter: zNxt.partner,
      opp1After: zNxt.opp1,
      opp2After: zNxt.opp2,
    });
  }

  const targetFrame = frames[safeIdx];
  const zTarget = getFrameZones(targetFrame);
  const prevStep = introSteps[introSteps.length - 1];

  return {
    source: "studio",
    you: zTarget.you,
    partner: zTarget.partner,
    opp1: zTarget.opp1,
    opp2: zTarget.opp2,
    ballZone: zTarget.ballSide === "left" ? zTarget.ballZone : zTarget.you,
    ballSide: "left",
    incomingShot: prevStep?.shot || "DRIVE",
    note,
    steps: introSteps.slice(-12),
  };
}

/**
 * Erzeugt den automatischen Taktik-Report über den gesamten gescannten Ballwechsel
 * (Gummiband-Check, Tiefen-Riss, Niemandsland, Lob-Gefahr, Taktik-Score & kritischer Moment).
 */
export function generateVideoTacticsReport(
  frames: AnalyzedVideoFrame[],
  rejectedNoisePeaks: number = 0
): VideoTacticsReport {
  if (frames.length === 0) {
    return {
      totalShots: 0,
      verifiedHitRatio: 0,
      rejectedNoisePeaks,
      avgTeamAGapMeters: 0,
      maxTeamAGapMeters: 0,
      netControlPercentA: 0,
      score: 0,
      headline: "Keine Ballwechsel-Daten vorhanden",
      summary: "Scanne zuerst einen Clip oder erfasse einzelne Momente.",
      issues: [],
      criticalFrameIndex: 0,
      criticalReplayContext: null,
    };
  }

  const issues: TacticalMomentIssue[] = [];
  let gapSumMeters = 0;
  let maxGapMeters = 0;
  let netFramesA = 0;
  let verifiedCount = 0;
  let worstScorePenalty = -1;
  let criticalFrameIndex = 0;

  frames.forEach((frame, idx) => {
    if (frame.verifiedByMotion) verifiedCount++;

    const a1 = frame.items.find((i) => i.id === "a1");
    const a2 = frame.items.find((i) => i.id === "a2");
    const ball = frame.items.find((i) => i.id === "ball");
    if (!a1 || !a2 || !ball) return;

    const distPx = Math.hypot(a1.x - a2.x, a1.y - a2.y);
    const widthGapPx = Math.abs(a1.y - a2.y);
    const depthGapPx = Math.abs(a1.x - a2.x);
    const avgAx = (a1.x + a2.x) / 2;

    const meters = getMetersBetween(a1, a2);
    gapSumMeters += meters.totalMeters;
    if (meters.totalMeters > maxGapMeters) maxGapMeters = meters.totalMeters;
    if (avgAx >= NET_X - 145) netFramesA++;

    const isOpponentAttacking = frame.hitterId.startsWith("b") || ball.x > NET_X;
    let framePenalty = 0;

    // 1. Tiefen-Riss (ein Spieler vorn am Netz, Partner hinten -> Diagonale offen)
    if (depthGapPx > DEPTH_GAP_THRESHOLD) {
      framePenalty = 35 + meters.depthMeters * 3;
      issues.push({
        frameIndex: idx,
        timeSec: frame.timeSec,
        severity: "critical",
        category: "rubber_band_depth",
        title: `Tiefen-Riss bei ${formatSecLabel(frame.timeSec)}`,
        detail: `A1 und A2 stehen ${meters.depthMeters} m versetzt hintereinander — die Diagonale hinter dem Netzspieler ist weit offen.`,
        recommendation:
          "Beide gleichzeitig aufrücken oder gemeinsam hinter die Aufschlaglinie zurückfallen.",
        teamAGapMeters: meters.totalMeters,
        teamADepthGapMeters: meters.depthMeters,
      });
    }
    // 2. Breiten-Riss (Gummiband zu weit gedehnt -> Mitte offen)
    else if (distPx > WIDE_GAP_THRESHOLD || widthGapPx > GAP_THRESHOLD + 6) {
      framePenalty = 28 + meters.widthMeters * 2.5;
      issues.push({
        frameIndex: idx,
        timeSec: frame.timeSec,
        severity: isOpponentAttacking ? "critical" : "warning",
        category: "rubber_band_width",
        title: `Lücke in der Mitte bei ${formatSecLabel(frame.timeSec)}`,
        detail: `Euer Gummiband reißt auf ${meters.totalMeters} m auf — der Gegner kann leicht durch die Mitte durchspielen.`,
        recommendation:
          "Der ballferne Partner muss 1–2 Schritte zur Mittellinie einrücken (Scheibenwischer-Prinzip).",
        teamAGapMeters: meters.totalMeters,
        teamADepthGapMeters: meters.depthMeters,
      });
    }
    // 3. Niemandsland (Transition-Zone) während Gegner schlägt
    else if (isOpponentAttacking && avgAx > 185 && avgAx < 265) {
      framePenalty = 22;
      issues.push({
        frameIndex: idx,
        timeSec: frame.timeSec,
        severity: "warning",
        category: "no_mans_land",
        title: `Niemandsland bei ${formatSecLabel(frame.timeSec)}`,
        detail:
          "Team A steht beim gegnerischen Schlag genau zwischen Grundlinie und Netz — hohe Gefahr für Bälle vor die Füße.",
        recommendation:
          "Entweder nach tiefem Lob konsequent ans Netz durchlaufen oder einen Schritt hinter die Linie sichern.",
        teamAGapMeters: meters.totalMeters,
        teamADepthGapMeters: meters.depthMeters,
      });
    }
    // 4. Zu dicht am Netz bei gegnerischem Lob
    else if (
      frame.hitterId.startsWith("b") &&
      frame.shotType === "arrow_lob" &&
      avgAx > NET_X - DEEP_DEF_THRESHOLD
    ) {
      framePenalty = 26;
      issues.push({
        frameIndex: idx,
        timeSec: frame.timeSec,
        severity: "warning",
        category: "lob_vulnerable",
        title: `Lob-Gefahr bei ${formatSecLabel(frame.timeSec)}`,
        detail:
          "Team A klebt zu nah am Netz, während Team B zum Lob ausholt — schwer für Bandeja oder Vibora.",
        recommendation:
          "Frühzeitig 1,5 m vom Netz lösen, sobald der Gegner tief unter den Ball kommt.",
        teamAGapMeters: meters.totalMeters,
        teamADepthGapMeters: meters.depthMeters,
      });
    }

    if (framePenalty > worstScorePenalty) {
      worstScorePenalty = framePenalty;
      criticalFrameIndex = idx;
    }
  });

  const avgTeamAGapMeters = Number((gapSumMeters / frames.length).toFixed(1));
  const netControlPercentA = Math.round((netFramesA / frames.length) * 100);
  const verifiedHitRatio = Number((verifiedCount / frames.length).toFixed(2));

  const criticalCount = issues.filter((i) => i.severity === "critical").length;
  const warningCount = issues.filter((i) => i.severity === "warning").length;
  const rawScore = 96 - criticalCount * 15 - warningCount * 7;
  const score = Math.max(25, Math.min(99, rawScore));

  let headline = "Starke, kompakte Formation";
  let summary = `Euer Gummiband hält im Schnitt ${avgTeamAGapMeters} m Abstand bei ${netControlPercentA} % Netzpräsenz.`;

  if (issues.length === 0) {
    issues.push({
      frameIndex: Math.min(frames.length - 1, Math.floor(frames.length / 2)),
      timeSec: frames[Math.min(frames.length - 1, Math.floor(frames.length / 2))].timeSec,
      severity: "good",
      category: "compact_formation",
      title: "Sauberes Gummiband über den gesamten Ballwechsel",
      detail: `Keine kritischen Abstands- oder Tiefenrisse erkannt (Ø ${avgTeamAGapMeters} m Abstand).`,
      recommendation:
        "Öffne den Ballwechsel im Studio, um gezielt alternative Winkel oder Lobs zu testen.",
      teamAGapMeters: avgTeamAGapMeters,
      teamADepthGapMeters: 0,
    });
  } else {
    const topIssue = issues.find((i) => i.severity === "critical") || issues[0];
    criticalFrameIndex = topIssue.frameIndex;
    headline =
      criticalCount > 0
        ? `${criticalCount} kritische Lücke${criticalCount > 1 ? "n" : ""} erkannt`
        : `${warningCount} taktische Verbesserungschance${warningCount > 1 ? "n" : ""}`;
    summary = `${topIssue.title}: ${topIssue.detail}`;
  }

  const criticalNote =
    issues[0]?.recommendation ||
    "Spiele den kritischen Moment aus dem Video jetzt taktisch sauberer aus.";

  return {
    totalShots: frames.length,
    verifiedHitRatio,
    rejectedNoisePeaks,
    avgTeamAGapMeters,
    maxTeamAGapMeters: Number(maxGapMeters.toFixed(1)),
    netControlPercentA,
    score,
    headline,
    summary,
    issues: issues.slice(0, 8),
    criticalFrameIndex,
    criticalReplayContext: buildCriticalReplayContext(
      frames,
      criticalFrameIndex,
      criticalNote
    ),
  };
}

/**
 * Erzeugt aus den analysierten Frames + Report ein vollständiges SavedPlay
 * (inkl. Ball-Pfeilen, automatischen Spieler-Laufwegen & 3D-ReplayContext).
 */
export function buildSavedPlayFromVideoAnalysis(
  title: string,
  frames: AnalyzedVideoFrame[],
  report: VideoTacticsReport
): SavedPlay {
  const now = Date.now();
  const keyframes: PlaybookKeyframe[] = frames.map((frame, idx) => {
    const nextFrame = frames[idx + 1];
    const drawings: PlaybookStudioDrawing[] = [];

    if (nextFrame) {
      // 1. Ball-Flugpfeil zum nächsten Schlag
      const curBall = frame.items.find((i) => i.id === "ball");
      const nxtBall = nextFrame.items.find((i) => i.id === "ball");
      if (
        curBall &&
        nxtBall &&
        Math.hypot(nxtBall.x - curBall.x, nxtBall.y - curBall.y) > 16
      ) {
        drawings.push({
          id: `vid-ball-${idx}-${now}`,
          type: frame.shotType,
          x1: curBall.x,
          y1: curBall.y,
          x2: nxtBall.x,
          y2: nxtBall.y,
          linkedItemId: "ball",
        });
      }

      // 2. Automatische Laufpfeile für Spieler mit klarer Positionsänderung (> 38 px)
      (["a1", "a2", "b1", "b2"] as PlayerId[]).forEach((pid) => {
        const curP = frame.items.find((i) => i.id === pid);
        const nxtP = nextFrame.items.find((i) => i.id === pid);
        if (
          curP &&
          nxtP &&
          Math.hypot(nxtP.x - curP.x, nxtP.y - curP.y) > 38
        ) {
          drawings.push({
            id: `vid-run-${pid}-${idx}-${now}`,
            type: "arrow_run",
            x1: curP.x,
            y1: curP.y,
            x2: nxtP.x,
            y2: nxtP.y,
            linkedItemId: pid,
          });
        }
      });
    }

    return {
      id: frame.id,
      items: frame.items.map((i) => ({ ...i })),
      drawings,
    };
  });

  const topIssue = report.issues[0];

  return {
    id: `video-play-${now}`,
    title: (title || "Video-Analyse").trim(),
    updatedAt: now,
    items: keyframes[0]?.items.map((i) => ({ ...i })) || [],
    drawings: keyframes[0]?.drawings.map((d) => ({ ...d })) || [],
    keyframes,
    source: "studio",
    isDrill: false,
    drillPrompt: topIssue?.title,
    drillExplanation: topIssue?.recommendation || report.summary,
    replayContext: report.criticalReplayContext || undefined,
  };
}