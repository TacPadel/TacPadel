import React, { Suspense, useMemo, useRef, useEffect, useState, useCallback, memo } from "react";
import * as THREE from "three";
import { Plane, Html, QuadraticBezierLine, Line, Ring, Edges, Text, useGLTF } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { Props, BallFlightMeta } from "./ScenarioCourt3D";
import { useTranslation } from "../../lib/i18n";
import {
  DEFAULT_PARTNER_URL,
  DEFAULT_SKIN_URL,
  getEquippedPartnerId,
  getEquippedRacketId,
  getEquippedSkinId,
  resolvePartnerItem,
  resolveRacketItem,
  resolveSkinAsset,
} from "../../lib/loadout";
import {
  calculateMatchTrajectory,
  getPostGlassInterceptZones,
  resolveAiPadelIntercept,
  resolveMatchIntercept,
  sampleMatchTrajectoryAtTime,
  type MatchInterceptInfo,
  type MatchOutcome,
  type MatchTrajectoryResult,
} from "../../lib/glassPhysics";
import AnimatedPadelPlayer, {
  mapShotTypeToPlayerAction,
  preloadAnimatedPartner,
  preloadAnimatedRacket,
  type PlayerAction,
  type PlayerLookOffsets,
} from "../AnimatedPadelPlayer";

const LETTERS = ["A", "B", "C", "D", "E"];
const NUMBERS = [1, 2, 3, 4, 5];

/** Bis unter 3000 TacScore werden gültige Abfang-Felder beim Gegnerball farblich markiert (ab 3000 aus) */
const INTERCEPT_HINT_MAX_TACSCORE = 3000;

/** Falls die GLBs in public/models/ liegen, hier "/models" eintragen */
const MODEL_BASE_PATH = "";

export const PLAYER_SELF_MODEL_URL = DEFAULT_SKIN_URL;
export const OPP1_MODEL_URL = `${MODEL_BASE_PATH}/meshy_opp1.glb`;
export const OPP2_MODEL_URL = `${MODEL_BASE_PATH}/meshy_opp2.glb`;

const COURT_PLAYER_SCALE = 1.25;
/** Augenhöhe der skalierten Spielerfigur für realistisches Hoch-/Runterschauen zum Ball */
const PLAYER_EYE_HEIGHT_M = 1.95;
/** Laufgeschwindigkeit auf dem Court in m/s (gleichmäßiger Sprint statt schnellem Lerp-Rutschen) */
const COURT_RUN_SPEED_MPS = 5.0;
/** Ruhiges Einlaufen nach Intro-Kamera & nach Punktgewinn auf die neue Startposition */
const INTRO_WALK_SPEED_MPS = 3.6;
/** Treffpunkt-Verzögerung des Balls (Sekunden) passend zu SHOT_ANIMATION_SPEED = 2.0 */
const SHOT_IMPACT_DELAY_SEC = 0.28;
const LOB_IMPACT_DELAY_SEC = 0.34;
/** Halten am Schlagpunkt, damit der Ausschwung voll sichtbar bleibt bevor der Spieler losläuft */
const SHOT_RUN_RELEASE_SEC = 0.40;
const LOB_RUN_RELEASE_SEC = 0.48;
const SHOT_ANIMATION_SPEED = 2.0;
const RUN_ANIMATION_SPEED = 1.15;

type IdleStanceAction =
  | "idle"
  | "low_ready"
  | "overhead_ready"
  | "return_ready"
  | "serve_ready"
  | "net_ready"
  | "relaxed";

type MoveMode =
  | "none"
  | "walk"
  | "run"
  | "sidestep_right"
  | "sidestep_left"
  | "retreat_right"
  | "retreat_left";

function getZoneCenter3D(side: "left" | "right", zoneId: string): THREE.Vector3 {
  if (!zoneId || zoneId.length < 2) return new THREE.Vector3(0, 0, side === "left" ? 5 : -5);

  if (zoneId.startsWith("EXACT_")) {
    const parts = zoneId.split("_");
    const exactX = parseFloat(parts[1]);
    const exactZ = parseFloat(parts[2]);
    return new THREE.Vector3(exactX, 0.02, exactZ);
  }

  const letterIdx = LETTERS.indexOf(zoneId[0].toUpperCase());
  const num = parseInt(zoneId[1]);
  const x = -5 + letterIdx * 2 + 1;
  let z = 0;
  if (side === "left") {
    z = 10 - num * 2 + 1;
  } else {
    z = -10 + num * 2 - 1;
  }

  return new THREE.Vector3(x, 0.02, z);
}

function getFrontPos3D(side: "left" | "right", zoneId: string): THREE.Vector3 {
  const pos = getZoneCenter3D(side, zoneId);
  if (side === "left") {
    pos.z -= 0.7;
  } else {
    pos.z += 0.7;
  }
  return pos;
}

/** Ermittelt identisch zu GameScreen.tsx den zuständigen Gegner für die Landezone */
function getChasingOpponent(
  targetZone: string,
  opp1Zone: string,
  opp2Zone: string,
  shotType?: string | null
): "opp1" | "opp2" {
  const sType = (shotType || "").toUpperCase();
  const o1Row = parseInt(opp1Zone?.[1] || "2", 10);
  const o2Row = parseInt(opp2Zone?.[1] || "2", 10);

  if (sType === "AUFSCHLAG") {
    if (o1Row === 1 && o2Row !== 1) return "opp1";
    if (o2Row === 1 && o1Row !== 1) return "opp2";
  }

  const col = (targetZone?.[0] || "C").toUpperCase();
  if (col === "A" || col === "B") return "opp1";
  if (col === "D" || col === "E") return "opp2";

  const targetRow = parseInt(targetZone?.[1] || "2", 10);
  const dist1 = Math.abs(o1Row - targetRow);
  const dist2 = Math.abs(o2Row - targetRow);
  return dist2 < dist1 ? "opp2" : "opp1";
}

function getShotColor(schlagTyp: string): string {
  const sType = (schlagTyp || "").toUpperCase();
  if (sType.includes("SMASH")) return "#ef4444";
  if (sType.includes("BAJADA") || sType.includes("VIBORA") || sType.includes("BANDEJA")) {
    return "#f97316";
  }
  if (
    sType.includes("LOB") ||
    sType.includes("CHIQUITA") ||
    sType.includes("VOLLEY") ||
    sType.includes("BLOCK") ||
    sType.includes("DRIVE") ||
    sType.includes("AUFSCHLAG")
  ) {
    return "#34d399";
  }
  return "#ffffff";
}

/** Verteilt die Timer-Zeit beim Gegnerball gleichmäßig auf Netzflug, Boden->Scheibe und Rebound */
function getTimerSegmentScales(sim: MatchTrajectoryResult, availableSec: number) {
  const total = Math.max(0.05, sim.totalDuration);
  const tBounce = Math.max(0.05, Math.min(total - 0.05, sim.firstBounceTime));
  const hasGlass = sim.glassHits.length > 0;
  const tGlass = hasGlass
    ? Math.max(tBounce + 0.04, Math.min(total - 0.04, sim.glassHits[0].time))
    : total;

  if (!hasGlass) {
    const postDuration = Math.max(0.05, total - tBounce);
    const approachShare = Math.max(0.54, Math.min(0.64, tBounce / total));
    const approachRealSec = Math.max(0.5, availableSec * approachShare);
    const postRealSec = Math.max(0.4, availableSec * (1 - approachShare));
    return {
      approachScale: tBounce / approachRealSec,
      toGlassScale: postDuration / postRealSec,
      afterGlassScale: postDuration / postRealSec,
    };
  }

  const toGlassDuration = Math.max(0.04, tGlass - tBounce);
  const afterGlassDuration = Math.max(0.04, total - tGlass);

  // Gleichmäßige, gut lesbare Verteilung: ~48 % bis 1. Aufsprung, ~18 % bis Scheibe, ~34 % nach Scheibe
  const approachShare = Math.max(0.46, Math.min(0.56, tBounce / total));
  const remainingShare = 1 - approachShare;
  const toGlassShare = remainingShare * 0.34;
  const afterGlassShare = remainingShare * 0.66;

  return {
    approachScale: tBounce / Math.max(0.5, availableSec * approachShare),
    toGlassScale: toGlassDuration / Math.max(0.25, availableSec * toGlassShare),
    afterGlassScale: afterGlassDuration / Math.max(0.4, availableSec * afterGlassShare),
  };
}

const AnimatedBall = memo(function AnimatedBall({
  startPos,
  targetPos,
  schlagTyp,
  isAnimating,
  isNetCrash,
  isWallDirectCrash,
  flightTimeMs,
  isCinematicMode,
  launchDelaySec = 0,
  matchSim,
  interceptInfo,
  opponentInterceptInfo,
  isTimerPhase,
  ballSimTimeRef,
  ballWorldPosRef,
  onIntercepted,
  onGlassHit,
}: {
  startPos: THREE.Vector3;
  targetPos: THREE.Vector3 | null;
  schlagTyp: string;
  isAnimating: boolean;
  isNetCrash?: boolean;
  isWallDirectCrash?: boolean;
  flightTimeMs?: number;
  isCinematicMode?: boolean;
  launchDelaySec?: number;
  matchSim: MatchTrajectoryResult | null;
  interceptInfo: MatchInterceptInfo | null;
  opponentInterceptInfo?: { interceptTime: number; interceptPos: THREE.Vector3 } | null;
  isTimerPhase?: boolean;
  ballSimTimeRef: React.MutableRefObject<number>;
  ballWorldPosRef: React.MutableRefObject<THREE.Vector3>;
  onIntercepted?: (info: MatchInterceptInfo) => void;
  onGlassHit?: (wall: "back" | "side_left" | "side_right") => void;
}) {
  const ballRef = useRef<THREE.Mesh>(null);
  const errorProgressRef = useRef(0);
  const delayTimerRef = useRef(0);
  const hasInterceptedRef = useRef(false);
  const hasGlassHitRef = useRef(false);

  const interceptRef = useRef<MatchInterceptInfo | null>(interceptInfo);
  interceptRef.current = interceptInfo;
  const oppInterceptRef = useRef(opponentInterceptInfo);
  oppInterceptRef.current = opponentInterceptInfo;
  const onInterceptedRef = useRef(onIntercepted);
  onInterceptedRef.current = onIntercepted;
  const onGlassHitRef = useRef(onGlassHit);
  onGlassHitRef.current = onGlassHit;

  useEffect(() => {
    ballSimTimeRef.current = 0;
    errorProgressRef.current = 0;
    delayTimerRef.current = 0;
    hasInterceptedRef.current = false;
    hasGlassHitRef.current = false;
    ballWorldPosRef.current.set(startPos.x, 1.4, startPos.z);
  }, [
    startPos.x,
    startPos.z,
    targetPos?.x,
    targetPos?.z,
    schlagTyp,
    isAnimating,
    ballSimTimeRef,
    ballWorldPosRef,
  ]);

  const errorCurves = useMemo(() => {
    if (!targetPos || (!isNetCrash && !isWallDirectCrash)) return null;

    const sType = (schlagTyp || "").toUpperCase();
    const resultCurves: THREE.QuadraticBezierCurve3[] = [];

    if (isNetCrash) {
      const zDist = startPos.z - targetPos.z;
      const fraction = zDist !== 0 ? Math.abs(startPos.z) / Math.abs(zDist) : 0.5;
      const netX = startPos.x + (targetPos.x - startPos.x) * fraction;

      const pStart = new THREE.Vector3(startPos.x, 1.5, startPos.z);
      const pNet = new THREE.Vector3(netX, 0.6, 0);
      const pFloor = new THREE.Vector3(netX, 0.1, startPos.z > 0 ? 0.8 : -0.8);

      const mid1 = new THREE.Vector3((pStart.x + pNet.x) / 2, 1.0, (pStart.z + pNet.z) / 2);
      resultCurves.push(new THREE.QuadraticBezierCurve3(pStart, mid1, pNet));
      const mid2 = new THREE.Vector3((pNet.x + pFloor.x) / 2, 0.3, (pNet.z + pFloor.z) / 2);
      resultCurves.push(new THREE.QuadraticBezierCurve3(pNet, mid2, pFloor));
    } else if (isWallDirectCrash) {
      const targetZ = startPos.z > 0 ? -10 : 10;
      const zDist = targetZ - startPos.z;
      const targetZDist = targetPos.z - startPos.z;
      const fraction = targetZDist !== 0 ? Math.abs(zDist / targetZDist) : 1;

      let wallX = startPos.x + (targetPos.x - startPos.x) * fraction;
      wallX = Math.max(-5, Math.min(5, wallX));

      const hitHeight = sType.includes("LOB") ? 3.5 : 1.2;
      const bogen = sType.includes("LOB") ? 7.0 : 1.8;
      const pStart = new THREE.Vector3(startPos.x, 1.5, startPos.z);
      const pWall = new THREE.Vector3(wallX, hitHeight, targetZ);
      const pFloor = new THREE.Vector3(wallX, 0.1, targetZ > 0 ? 8.5 : -8.5);

      const mid1 = new THREE.Vector3(
        (pStart.x + pWall.x) / 2,
        Math.max(hitHeight, bogen),
        (pStart.z + pWall.z) / 2
      );
      resultCurves.push(new THREE.QuadraticBezierCurve3(pStart, mid1, pWall));
      const mid2 = new THREE.Vector3(
        (pWall.x + pFloor.x) / 2,
        hitHeight / 2,
        (pWall.z + pFloor.z) / 2
      );
      resultCurves.push(new THREE.QuadraticBezierCurve3(pWall, mid2, pFloor));
    }

    const lens = resultCurves.map((c) => c.getLength());
    const totalLen = lens.reduce((a, b) => a + b, 0);
    return { curves: resultCurves, lengths: lens, totalLen };
  }, [startPos.x, startPos.z, targetPos?.x, targetPos?.z, schlagTyp, isNetCrash, isWallDirectCrash]);

  useFrame((_, delta) => {
    if (!ballRef.current) return;
    const safeDelta = Math.min(delta, 0.1);

    if (!isAnimating || !targetPos) {
      ballSimTimeRef.current = 0;
      errorProgressRef.current = 0;
      delayTimerRef.current = 0;
      hasInterceptedRef.current = false;
      hasGlassHitRef.current = false;
      const restY = matchSim?.samples[0]?.pos.y ?? 1.4;
      ballRef.current.position.set(startPos.x, restY, startPos.z);
      ballWorldPosRef.current.copy(ballRef.current.position);
      return;
    }

    const effectiveDelay = isCinematicMode ? 1.3 : launchDelaySec;
    if (effectiveDelay > 0 && delayTimerRef.current < effectiveDelay) {
      delayTimerRef.current += safeDelta;
      const restY = matchSim?.samples[0]?.pos.y ?? 1.4;
      ballRef.current.position.set(startPos.x, restY, startPos.z);
      ballWorldPosRef.current.copy(ballRef.current.position);
      return;
    }

    if (errorCurves && errorCurves.totalLen > 0) {
      const durationSec = Math.max(1.4, (flightTimeMs || 3000) / 1000 - effectiveDelay);
      errorProgressRef.current = Math.min(
        errorCurves.totalLen,
        errorProgressRef.current + (errorCurves.totalLen / durationSec) * safeDelta
      );

      let acc = 0;
      for (let i = 0; i < errorCurves.curves.length; i++) {
        const l = errorCurves.lengths[i];
        if (errorProgressRef.current <= acc + l || i === errorCurves.curves.length - 1) {
          const t = l > 0 ? Math.max(0, Math.min(1, (errorProgressRef.current - acc) / l)) : 1;
          ballRef.current.position.copy(errorCurves.curves[i].getPointAt(t));
          break;
        }
        acc += l;
      }
      ballWorldPosRef.current.copy(ballRef.current.position);
      return;
    }

    if (!matchSim) {
      ballWorldPosRef.current.copy(ballRef.current.position);
      return;
    }

    const activeIntercept = interceptRef.current;

    const availableSec = Math.max(0.8, (flightTimeMs || 4800) / 1000 - effectiveDelay);
    const exactFitScale = matchSim.totalDuration / availableSec;

    let timeScale = exactFitScale;
    if (isCinematicMode) {
      timeScale = 0.55;
    } else if (isTimerPhase) {
      const { approachScale, toGlassScale, afterGlassScale } = getTimerSegmentScales(
        matchSim,
        availableSec
      );
      const tCur = ballSimTimeRef.current;
      const firstGlassTime =
        matchSim.glassHits.length > 0 ? matchSim.glassHits[0].time : Infinity;

      let baseSegScale = afterGlassScale;
      if (tCur < matchSim.firstBounceTime) {
        baseSegScale = approachScale;
      } else if (tCur < firstGlassTime) {
        baseSegScale = toGlassScale;
      }

      // Ruhiges, gleichmäßiges Tempo ohne hektisches Beschleunigen nach dem Klick
      timeScale = activeIntercept?.canIntercept ? baseSegScale * 1.08 : baseSegScale;
    }

    const nextSimTime = ballSimTimeRef.current + safeDelta * timeScale;

    if (
      isTimerPhase &&
      activeIntercept?.canIntercept &&
      !activeIntercept.isAfterGlass &&
      nextSimTime >= activeIntercept.interceptTime
    ) {
      ballSimTimeRef.current = activeIntercept.interceptTime;
      ballRef.current.position.copy(activeIntercept.interceptPos);
      ballWorldPosRef.current.copy(ballRef.current.position);

      if (!hasInterceptedRef.current) {
        hasInterceptedRef.current = true;
        onInterceptedRef.current?.(activeIntercept);
      }
      return;
    }

    if (
      isTimerPhase &&
      !hasGlassHitRef.current &&
      matchSim.glassHits.length > 0 &&
      nextSimTime >= matchSim.glassHits[0].time
    ) {
      hasGlassHitRef.current = true;
      onGlassHitRef.current?.(matchSim.glassHits[0].wall);
    }

    if (
      isTimerPhase &&
      activeIntercept?.canIntercept &&
      activeIntercept.isAfterGlass &&
      nextSimTime >= activeIntercept.interceptTime
    ) {
      ballSimTimeRef.current = activeIntercept.interceptTime;
      ballRef.current.position.copy(activeIntercept.interceptPos);
      ballWorldPosRef.current.copy(ballRef.current.position);

      if (!hasInterceptedRef.current) {
        hasInterceptedRef.current = true;
        onInterceptedRef.current?.(activeIntercept);
      }
      return;
    }

    const activeOppIntercept = oppInterceptRef.current;
    if (!isTimerPhase && activeOppIntercept && nextSimTime >= activeOppIntercept.interceptTime) {
      ballSimTimeRef.current = activeOppIntercept.interceptTime;
      ballRef.current.position.copy(activeOppIntercept.interceptPos);
      ballWorldPosRef.current.copy(ballRef.current.position);
      return;
    }

    ballSimTimeRef.current = Math.min(matchSim.totalDuration, nextSimTime);
    const sampled = sampleMatchTrajectoryAtTime(matchSim, ballSimTimeRef.current);
    ballRef.current.position.copy(sampled.pos);
    ballWorldPosRef.current.copy(ballRef.current.position);
  });

  return (
    <mesh ref={ballRef} position={[startPos.x, 1.4, startPos.z]}>
      <sphereGeometry args={[0.09, 16, 16]} />
      <meshStandardMaterial color="#ccff00" emissive="#ccff00" emissiveIntensity={5} />
      <pointLight color="#ccff00" intensity={1.4} distance={2.5} />
    </mesh>
  );
});

class PlayerModelErrorBoundary extends React.Component<
  { fallback: React.ReactNode; children: React.ReactNode },
  { hasError: boolean }
> {
  constructor(props: { fallback: React.ReactNode; children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

const Real3DPlayer = memo(function Real3DPlayer({
  position,
  type,
  label,
  isGlowing,
  isHitter,
  onClick,
  disabled,
  isTimerActive = false,
  modelUrl,
  partnerId,
  racketId = "racket_starter",
  baseRotationY = 0,
  idleAction = "idle",
  idlePhaseOffset = 0,
  isCalmWalk = false,
  shotAction,
  shotTriggerKey = 0,
  shotHitHeight = null,
  moveDelaySec = 0,
  moveSpeedMps = COURT_RUN_SPEED_MPS,
  snapImmediate = false,
  ballWorldPosRef,
  overrideLookTargetPos = null,
  trackBall = true,
  onArrivedAtTarget,
  hidePlayerLabels,
}: {
  position: THREE.Vector3;
  type: string;
  label: string;
  isGlowing?: boolean;
  isHitter?: boolean;
  onClick?: () => void;
  disabled?: boolean;
  isTimerActive?: boolean;
  modelUrl?: string;
  partnerId?: string | null;
  racketId?: string | null;
  baseRotationY?: number;
  idleAction?: IdleStanceAction;
  idlePhaseOffset?: number;
  isCalmWalk?: boolean;
  shotAction?: PlayerAction | null;
  shotTriggerKey?: number;
  shotHitHeight?: number | null;
  moveDelaySec?: number;
  moveSpeedMps?: number;
  snapImmediate?: boolean;
  ballWorldPosRef?: React.MutableRefObject<THREE.Vector3>;
  overrideLookTargetPos?: THREE.Vector3 | null;
  trackBall?: boolean;
  onArrivedAtTarget?: () => void;
  hidePlayerLabels?: boolean;
}) {
  const groupRef = useRef<THREE.Group>(null);
  const modelYawRef = useRef<THREE.Group>(null);
  const targetPosRef = useRef(new THREE.Vector3(position.x, 0, position.z));
  const prevTargetRef = useRef(new THREE.Vector3(position.x, 0, position.z));
  const moveModeRef = useRef<MoveMode>("none");
  const shotHoldTimerRef = useRef(0);
  const moveDelayTimerRef = useRef(0);
  const activeShotRef = useRef<PlayerAction | null>(null);
  const hasNotifiedArrivalRef = useRef(!snapImmediate);

  const shoulderSignRef = useRef<1 | -1>(1);
  const lookAtRef = useRef<PlayerLookOffsets>({
    spineYaw: 0,
    spinePitch: 0,
    neckYaw: 0,
    neckPitch: 0,
    headYaw: 0,
    headPitch: 0,
  });

  targetPosRef.current.set(position.x, 0, position.z);
  if (snapImmediate) {
    hasNotifiedArrivalRef.current = false;
  }

  const [moveMode, setMoveMode] = useState<MoveMode>("none");
  const [activeShot, setActiveShot] = useState<PlayerAction | null>(null);

  const updateMoveMode = (nextMode: MoveMode) => {
    if (moveModeRef.current !== nextMode) {
      moveModeRef.current = nextMode;
      setMoveMode(nextMode);
    }
  };

  useEffect(() => {
    if (snapImmediate && groupRef.current) {
      groupRef.current.position.set(position.x, 0, position.z);
      prevTargetRef.current.set(position.x, 0, position.z);
      moveDelayTimerRef.current = 0;
      hasNotifiedArrivalRef.current = false;
      updateMoveMode("none");
      if (modelYawRef.current) {
        modelYawRef.current.rotation.y = baseRotationY;
      }
      return;
    }

    const prev = prevTargetRef.current;
    const movedTarget = Math.hypot(position.x - prev.x, position.z - prev.z) > 0.05;
    prevTargetRef.current.set(position.x, 0, position.z);

    if (movedTarget) {
      hasNotifiedArrivalRef.current = false;
    }

    if (movedTarget && moveDelaySec > 0 && shotHoldTimerRef.current <= 0) {
      moveDelayTimerRef.current = moveDelaySec;
    } else if (moveDelaySec <= 0) {
      moveDelayTimerRef.current = 0;
    }
  }, [position.x, position.z, moveDelaySec, snapImmediate, baseRotationY]);

  useEffect(() => {
    if (groupRef.current) {
      groupRef.current.position.set(position.x, 0, position.z);
    }
    if (modelYawRef.current) {
      modelYawRef.current.rotation.y = baseRotationY;
    }
  }, []);

  useEffect(() => {
    if (shotTriggerKey > 0 && shotAction) {
      shotHoldTimerRef.current =
        shotAction === "lob" ? LOB_RUN_RELEASE_SEC : SHOT_RUN_RELEASE_SEC;
      moveDelayTimerRef.current = 0;
      activeShotRef.current = shotAction;
      setActiveShot(shotAction);
    } else if (!shotAction) {
      shotHoldTimerRef.current = 0;
      activeShotRef.current = null;
      setActiveShot(null);
    }
  }, [shotAction, shotTriggerKey]);

  const isPreparingOverhead = idleAction === "overhead_ready";

  useFrame((_, delta) => {
    const group = groupRef.current;
    if (!group) return;

    const safeDelta = Math.min(delta, 0.1);
    const look = lookAtRef.current;
    const lookAlpha = 1 - Math.exp(-safeDelta * 8.5);

    const dampLookToZero = () => {
      look.spineYaw = THREE.MathUtils.lerp(look.spineYaw, 0, lookAlpha);
      look.spinePitch = THREE.MathUtils.lerp(look.spinePitch, 0, lookAlpha);
      look.neckYaw = THREE.MathUtils.lerp(look.neckYaw, 0, lookAlpha);
      look.neckPitch = THREE.MathUtils.lerp(look.neckPitch, 0, lookAlpha);
      look.headYaw = THREE.MathUtils.lerp(look.headYaw, 0, lookAlpha);
      look.headPitch = THREE.MathUtils.lerp(look.headPitch, 0, lookAlpha);
    };

    const target = targetPosRef.current;
    const dx = target.x - group.position.x;
    const dz = target.z - group.position.z;
    const dist = Math.hypot(dx, dz);

    // Phase 1: Hitter bleibt bis nach Treffpunkt & sichtbarem Ausschwung am Schlagort stehen
    if (shotHoldTimerRef.current > 0) {
      shotHoldTimerRef.current = Math.max(0, shotHoldTimerRef.current - safeDelta);
      updateMoveMode("none");
      dampLookToZero();

      if (modelYawRef.current) {
        let diff = baseRotationY - modelYawRef.current.rotation.y;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        modelYawRef.current.rotation.y += diff * Math.min(1, 14 * safeDelta);
      }
      return;
    }

    // Phase 1b: Kurze Reaktionszeit für verteidigende Gegner bis zum Treffpunkt des Spielers
    if (moveDelayTimerRef.current > 0) {
      moveDelayTimerRef.current = Math.max(0, moveDelayTimerRef.current - safeDelta);
      updateMoveMode("none");
    }

    // Phase 2: Nach Ausschwung sofort in die passende Lauf-Animation wechseln
    if (dist > 0.12 && activeShotRef.current) {
      activeShotRef.current = null;
      setActiveShot(null);
    }

    const canMoveThisFrame = moveDelayTimerRef.current <= 0;
    const movingNow = canMoveThisFrame && dist > 0.04;
    let desiredYaw = baseRotationY;
    let currentMoveMode: MoveMode = "none";

    // Primäres Blickziel: beim Aufschlag-Setup ggf. Override (z. B. gegnerischer Returner), sonst 3D-Ball
    const lookTarget = overrideLookTargetPos || ballWorldPosRef?.current || null;
    const canTrackTarget = Boolean(
      trackBall && lookTarget && !activeShotRef.current && idleAction !== "relaxed"
    );

    let toBallX = 0;
    let toBallZ = 0;
    let toBallY = 1.4;
    let ballFwd = 1;
    let ballLeft = 0;
    let ballHorizDist = 1;

    if (canTrackTarget && lookTarget) {
      toBallX = lookTarget.x - group.position.x;
      toBallZ = lookTarget.z - group.position.z;
      toBallY = lookTarget.y;
      ballFwd = baseRotationY === 0 ? toBallZ : -toBallZ;
      ballLeft = baseRotationY === 0 ? toBallX : -toBallX;
      ballHorizDist = Math.hypot(toBallX, toBallZ);

      if (ballFwd >= -0.35) {
        if (Math.abs(ballLeft) > 0.22) {
          shoulderSignRef.current = ballLeft >= 0 ? 1 : -1;
        }
      } else if (Math.abs(ballLeft) > 0.85) {
        shoulderSignRef.current = ballLeft >= 0 ? 1 : -1;
      }
    }

    if (movingNow) {
      hasNotifiedArrivalRef.current = false;

      if (isCalmWalk) {
        currentMoveMode = "walk";
        desiredYaw = Math.atan2(dx, dz);
      } else {
        const forwardDist = baseRotationY === 0 ? dz : -dz;
        const rightDist = baseRotationY === 0 ? -dx : dx;
        const isSameRowSidestep =
          Math.abs(forwardDist) <= 0.45 && Math.abs(rightDist) > 0.04;
        const isRetreating =
          !isSameRowSidestep &&
          forwardDist < -0.40 &&
          Math.abs(forwardDist) > Math.abs(rightDist) * 0.42;

        if (isSameRowSidestep) {
          currentMoveMode = rightDist >= 0 ? "sidestep_right" : "sidestep_left";
          if (canTrackTarget && ballFwd > 0.3) {
            const relYaw = Math.atan2(ballLeft, ballFwd);
            desiredYaw = baseRotationY + THREE.MathUtils.clamp(relYaw * 0.24, -0.24, 0.24);
          } else {
            desiredYaw = baseRotationY;
          }
        } else if (isRetreating) {
          currentMoveMode =
            isPreparingOverhead || rightDist >= -0.25 ? "retreat_right" : "retreat_left";
          desiredYaw =
            currentMoveMode === "retreat_right" ? baseRotationY - 0.96 : baseRotationY + 0.96;
        } else {
          currentMoveMode = "run";
          desiredYaw = Math.atan2(dx, dz);
        }
      }

      updateMoveMode(currentMoveMode);

      const step = moveSpeedMps * safeDelta;
      if (dist <= step) {
        group.position.set(target.x, 0, target.z);
        currentMoveMode = "none";
        updateMoveMode("none");
        if (!snapImmediate && !hasNotifiedArrivalRef.current) {
          hasNotifiedArrivalRef.current = true;
          onArrivedAtTarget?.();
        }
      } else {
        group.position.x += (dx / dist) * step;
        group.position.z += (dz / dist) * step;
      }
    } else {
      if (canMoveThisFrame) {
        group.position.set(target.x, 0, target.z);
        if (!snapImmediate && !hasNotifiedArrivalRef.current) {
          hasNotifiedArrivalRef.current = true;
          onArrivedAtTarget?.();
        }
      }
      updateMoveMode("none");

      // Differenzierte Körper-Ausrichtung im Stand je nach Stance & Ballzone:
      if (idleAction === "serve_ready" || idleAction === "overhead_ready") {
        const relYaw = canTrackTarget && ballFwd > 0.3 ? Math.atan2(ballLeft, ballFwd) : 0;
        desiredYaw = baseRotationY + THREE.MathUtils.clamp(relYaw * 0.18, -0.22, 0.22);
      } else if (canTrackTarget && ballHorizDist > 0.35) {
        const relYaw = Math.atan2(ballLeft, ballFwd);
        if (ballFwd >= 0.6) {
          desiredYaw = baseRotationY + THREE.MathUtils.clamp(relYaw * 0.35, -0.42, 0.42);
        } else if (ballFwd >= -0.5) {
          desiredYaw = baseRotationY + THREE.MathUtils.clamp(relYaw * 0.26, -0.42, 0.42);
        } else if (toBallY >= 2.2) {
          const behindBlend = THREE.MathUtils.clamp((-ballFwd - 0.5) / 2.0, 0.55, 1.0);
          desiredYaw = baseRotationY + shoulderSignRef.current * 0.48 * behindBlend;
        } else {
          desiredYaw = baseRotationY + shoulderSignRef.current * 0.24;
        }
      } else {
        desiredYaw = baseRotationY;
      }
    }

    if (modelYawRef.current) {
      const targetYaw = activeShotRef.current ? baseRotationY : desiredYaw;
      const yawSpeed = movingNow ? 10.5 : 7.0;
      let diff = targetYaw - modelYawRef.current.rotation.y;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      modelYawRef.current.rotation.y += diff * Math.min(1, yawSpeed * safeDelta);
    }

    // Oberkörper-, Nacken- & Kopf-Tracking relativ zur aktuellen Körper-Drehung
    if (canTrackTarget && modelYawRef.current && ballHorizDist > 0.25) {
      const curYaw = modelYawRef.current.rotation.y;
      const bodyFwd = Math.sin(curYaw) * toBallX + Math.cos(curYaw) * toBallZ;
      const bodyLeft = Math.cos(curYaw) * toBallX - Math.sin(curYaw) * toBallZ;

      const isFlatBallBehind = !overrideLookTargetPos && ballFwd < -0.5 && toBallY < 2.2;
      let localYawRad = Math.atan2(bodyLeft, bodyFwd);
      if (Math.abs(localYawRad) > 1.85) {
        localYawRad = shoulderSignRef.current * Math.min(Math.abs(localYawRad), 2.05);
      }
      const localYawDeg = THREE.MathUtils.radToDeg(localYawRad);

      const eyeHeight =
        idleAction === "low_ready"
          ? PLAYER_EYE_HEIGHT_M - 0.22
          : idleAction === "return_ready"
          ? PLAYER_EYE_HEIGHT_M - 0.14
          : PLAYER_EYE_HEIGHT_M;
      const elevDeg = THREE.MathUtils.radToDeg(
        Math.atan2(toBallY - eyeHeight, Math.max(1.25, ballHorizDist))
      );
      const rawPitchDeg = -elevDeg;

      const isSprinting = currentMoveMode === "run" || currentMoveMode === "walk";
      const targetSpineYaw = isSprinting
        ? THREE.MathUtils.clamp(localYawDeg * 0.12, -10, 10)
        : isFlatBallBehind
        ? THREE.MathUtils.clamp(localYawDeg * 0.12, -12, 12)
        : THREE.MathUtils.clamp(localYawDeg * 0.24, -20, 20);
      const targetNeckYaw = isFlatBallBehind
        ? THREE.MathUtils.clamp(localYawDeg * 0.14, -14, 14)
        : THREE.MathUtils.clamp(localYawDeg * 0.24, -22, 22);
      const targetHeadYaw = isFlatBallBehind
        ? THREE.MathUtils.clamp(localYawDeg * 0.24, -26, 26)
        : THREE.MathUtils.clamp(localYawDeg * 0.42, -38, 38);

      const targetSpinePitch =
        rawPitchDeg < -8 ? THREE.MathUtils.clamp((rawPitchDeg + 8) * 0.25, -7, 0) : 0;
      const targetNeckPitch = THREE.MathUtils.clamp(rawPitchDeg * 0.28, -12, 6);
      const targetHeadPitch = THREE.MathUtils.clamp(rawPitchDeg * 0.68, -32, 14);

      look.spineYaw = THREE.MathUtils.lerp(look.spineYaw, targetSpineYaw, lookAlpha);
      look.spinePitch = THREE.MathUtils.lerp(look.spinePitch, targetSpinePitch, lookAlpha);
      look.neckYaw = THREE.MathUtils.lerp(look.neckYaw, targetNeckYaw, lookAlpha);
      look.neckPitch = THREE.MathUtils.lerp(look.neckPitch, targetNeckPitch, lookAlpha);
      look.headYaw = THREE.MathUtils.lerp(look.headYaw, targetHeadYaw, lookAlpha);
      look.headPitch = THREE.MathUtils.lerp(look.headPitch, targetHeadPitch, lookAlpha);
    } else {
      dampLookToZero();
    }
  });

  const currentAction: PlayerAction =
    activeShot || (moveMode !== "none" ? moveMode : idleAction);
  const actionSpeed = activeShot
    ? SHOT_ANIMATION_SPEED
    : moveMode === "walk"
    ? 1.0
    : moveSpeedMps < COURT_RUN_SPEED_MPS
    ? Math.max(0.85, (moveSpeedMps / COURT_RUN_SPEED_MPS) * RUN_ANIMATION_SPEED)
    : RUN_ANIMATION_SPEED;

  // In der Planungsphase: volle Hitbox + klickbares Namensschild für den inaktiven Partner.
  // Im schnellen Timer: gar keine 3D-Hitbox -> 100 % freie Kacheln, Wechsel über die HUD-Karten.
  const canSelectPlayer = Boolean(onClick && !disabled && !isGlowing && !isTimerActive);

  let baseColor = "#ef4444";
  if (type === "DU") baseColor = "#a855f7";
  if (type === "PTNER") baseColor = "#06b6d4";

  const auraColor = useMemo(() => new THREE.Color(baseColor), [baseColor]);
  const modelKey = modelUrl || partnerId || "default";

  return (
    <group ref={groupRef}>
      <Ring args={[0.45, 0.5, 24]} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.02, 0]}>
        <meshBasicMaterial color={baseColor} side={THREE.DoubleSide} transparent opacity={isGlowing ? 1 : 0.15} />
      </Ring>

      {isGlowing && (
        <group>
          <Ring args={[0.65, 0.68, 24]} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.02, 0]}>
            <meshBasicMaterial color={baseColor} side={THREE.DoubleSide} transparent opacity={0.7} />
          </Ring>

          <mesh position={[0, 0.6, 0]}>
            <cylinderGeometry args={[0.55, 0.65, 1.2, 16, 1, true]} />
            <shaderMaterial
              transparent
              depthWrite={false}
              blending={THREE.AdditiveBlending}
              side={THREE.DoubleSide}
              uniforms={{ glowColor: { value: auraColor } }}
              vertexShader={`
                varying vec2 vUv;
                void main() {
                  vUv = uv;
                  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
              `}
              fragmentShader={`
                varying vec2 vUv;
                uniform vec3 glowColor;
                void main() {
                  float intensity = 1.0 - vUv.y;
                  intensity = pow(intensity, 2.0);
                  intensity *= 0.6;
                  gl_FragColor = vec4(glowColor, intensity);
                }
              `}
            />
          </mesh>

          <pointLight color={baseColor} intensity={2.0} distance={2.0} position={[0, 1.0, 0.5]} />
        </group>
      )}

      <group ref={modelYawRef}>
        <PlayerModelErrorBoundary
          key={modelKey}
          fallback={
            <Suspense fallback={null}>
              <AnimatedPadelPlayer
                modelUrl={DEFAULT_PARTNER_URL}
                racketId={racketId}
                action={currentAction}
                triggerKey={shotTriggerKey}
                speed={actionSpeed}
                position={[0, 0, 0]}
                rotationY={0}
                scale={COURT_PLAYER_SCALE}
                showRacket
                idlePhaseOffset={idlePhaseOffset}
                prepareOverhead={isPreparingOverhead}
                targetHitHeight={activeShot ? shotHitHeight : null}
                lookAtRef={lookAtRef}
                onActionFinished={() => {
                  activeShotRef.current = null;
                  setActiveShot(null);
                }}
              />
            </Suspense>
          }
        >
          <Suspense fallback={null}>
            <AnimatedPadelPlayer
              modelUrl={modelUrl}
              partnerId={partnerId}
              racketId={racketId}
              action={currentAction}
              triggerKey={shotTriggerKey}
              speed={actionSpeed}
              position={[0, 0, 0]}
              rotationY={0}
              scale={COURT_PLAYER_SCALE}
              showRacket
              idlePhaseOffset={idlePhaseOffset}
              prepareOverhead={isPreparingOverhead}
              targetHitHeight={activeShot ? shotHitHeight : null}
              lookAtRef={lookAtRef}
              onActionFinished={() => {
                activeShotRef.current = null;
                setActiveShot(null);
              }}
            />
          </Suspense>
        </PlayerModelErrorBoundary>
      </group>

      {/* Volle Hitbox (Kopf bis Fuß) NUR in der Planungsphase für den inaktiven Mitspieler */}
      {canSelectPlayer && (
        <mesh
          position={[0, 1.25, 0]}
          onClick={(e) => {
            e.stopPropagation();
            document.body.style.cursor = "default";
            onClick?.();
          }}
          onPointerOver={(e) => {
            e.stopPropagation();
            document.body.style.cursor = "pointer";
          }}
          onPointerOut={(e) => {
            e.stopPropagation();
            document.body.style.cursor = "default";
          }}
        >
          <cylinderGeometry args={[0.45, 0.45, 2.5, 8]} />
          <meshBasicMaterial transparent opacity={0} depthWrite={false} />
        </mesh>
      )}

      {!hidePlayerLabels && (
        <Html
          position={[0, 2.55, 0]}
          center
          style={{ pointerEvents: canSelectPlayer ? "auto" : "none" }}
        >
          <div
            onClick={
              canSelectPlayer
                ? (e) => {
                    e.stopPropagation();
                    onClick?.();
                  }
                : undefined
            }
            className={`px-1.5 py-[1px] rounded border flex items-center justify-center gap-1 whitespace-nowrap shadow-sm backdrop-blur-sm transition-all ${
              canSelectPlayer ? "cursor-pointer hover:scale-110 active:scale-95" : ""
            } ${
              isGlowing ? "scale-105 opacity-100" : "scale-100 opacity-85"
            } ${
              type === "DU"
                ? "bg-purple-950/65 border-purple-500/80 text-purple-100"
                : type === "PTNER"
                ? "bg-cyan-950/65 border-cyan-500/80 text-cyan-100"
                : "bg-red-950/65 border-red-500/80 text-red-100"
            }`}
          >
            <span className="text-[7.5px] sm:text-[8.5px] leading-tight font-extrabold tracking-wider uppercase max-w-[68px] truncate drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
              {label}
            </span>
            {canSelectPlayer && <span className="text-[7px] opacity-80 leading-none">⇄</span>}
          </div>
        </Html>
      )}

      {!hidePlayerLabels && isHitter && !disabled && (
        <Html position={[0, 3.15, 0]} center style={{ pointerEvents: "none" }}>
          <div className="bg-orange-500 text-white font-black rounded-full w-4 h-4 flex items-center justify-center text-[9px] animate-bounce border border-white shadow-[0_0_10px_rgba(255,165,0,0.8)]">
            !
          </div>
        </Html>
      )}
    </group>
  );
});

export default function TacticalData(
  props: Props & {
    isCinematicMode?: boolean;
    hidePlayerLabels?: boolean;
    playerName?: string;
    userName?: string;
    partnerName?: string;
    partnerId?: string | null;
    racketId?: string | null;
    skinId?: string | null;
    isIntroLineup?: boolean;
    isIntroActive?: boolean;
    externalBallWorldPosRef?: React.MutableRefObject<THREE.Vector3>;
    ballFlightMetaRef?: React.MutableRefObject<BallFlightMeta>;
    onExitedCourtChange?: (exit: "por_3" | "por_4" | "return_over_net" | null) => void;
  }
) {
  const currentUserName = props.playerName || props.userName || "DU";
  const { t } = useTranslation();

  const [introBallReady, setIntroBallReady] = useState<boolean>(() => !props.isIntroLineup);
  const [hasBallHitGlass, setHasBallHitGlass] = useState<boolean>(false);
  const ballSimTimeRef = useRef<number>(0);
  const internalBallWorldPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 1.4, 0));
  const ballWorldPosRef = props.externalBallWorldPosRef || internalBallWorldPosRef;

  // Speichert die letzte reale Ball-Treffpunkthöhe aus glassPhysics (für tiefe Schlag-Hocke im Folgezug)
  const lastInterceptRef = useRef<{
    playerId: "you" | "partner" | "opp1" | "opp2" | null;
    hitHeight: number | null;
    isBajadaWindow: boolean;
    isAfterGlass: boolean;
  }>({ playerId: null, hitHeight: null, isBajadaWindow: false, isAfterGlass: false });

  const postPointWalkRef = useRef<boolean>(false);
  const serveAlreadyPlayedRef = useRef<boolean>(false);
  const lastScoreRef = useRef<{
    player: number | string | undefined;
    ai: number | string | undefined;
  }>({ player: props.playerScore, ai: props.aiScore });

  useEffect(() => {
    if (props.isIntroLineup) {
      setIntroBallReady(false);
    }
  }, [props.isIntroLineup]);

  const handleHitterArrived = useCallback(() => {
    setIntroBallReady(true);
  }, []);

  const equippedSkinAsset = useMemo(
    () => resolveSkinAsset(props.skinId || getEquippedSkinId()),
    [props.skinId]
  );

  const equippedPartnerId = useMemo(
    () => resolvePartnerItem(props.partnerId || getEquippedPartnerId()).id,
    [props.partnerId]
  );

  const equippedRacketId = useMemo(
    () => resolveRacketItem(props.racketId || getEquippedRacketId()).id,
    [props.racketId]
  );

  const partnerItem = useMemo(
    () => resolvePartnerItem(equippedPartnerId),
    [equippedPartnerId]
  );

  useEffect(() => {
    preloadAnimatedPartner(equippedPartnerId);
    preloadAnimatedRacket(equippedRacketId);
    preloadAnimatedRacket("racket_starter");
    useGLTF.preload(equippedSkinAsset.url, false, false);
    useGLTF.preload(OPP1_MODEL_URL, false, false);
    useGLTF.preload(OPP2_MODEL_URL, false, false);
  }, [equippedPartnerId, equippedRacketId, equippedSkinAsset.url]);

  const allZoneIds = useMemo(() => LETTERS.flatMap((l) => NUMBERS.map((n) => `${l}${n}`)), []);
  const isLocked = props.hasSubmitted && !props.isTimerActive;

  // Abfang-Feldhilfe nur unter 3000 TacScore, ab 3000 komplett aus
  const showInterceptHints = Boolean(
    !props.profiMode &&
      typeof props.aiDifficulty === "number" &&
      props.aiDifficulty < INTERCEPT_HINT_MAX_TACSCORE
  );

  // Schlag-Animation beim Übergang hasSubmitted: false -> true für den aktiven Hitter auslösen
  const prevSubmittedRef = useRef<boolean>(props.hasSubmitted);
  const [shotTrigger, setShotTrigger] = useState<{
    hitter: "you" | "partner" | "opp1" | "opp2" | null;
    action: PlayerAction | null;
    hitHeight: number | null;
    key: number;
  }>({ hitter: null, action: null, hitHeight: null, key: 0 });

  useEffect(() => {
    const wasSubmitted = prevSubmittedRef.current;
    prevSubmittedRef.current = props.hasSubmitted;

    if (!wasSubmitted && props.hasSubmitted) {
      const rawShot = props.positions.ball.type || props.previewShot || "DRIVE";
      const mappedAction = mapShotTypeToPlayerAction(rawShot);
      const cachedHit =
        lastInterceptRef.current.playerId === props.hitterId
          ? lastInterceptRef.current.hitHeight
          : null;
      setShotTrigger((prev) => ({
        hitter: props.hitterId,
        action: mappedAction,
        hitHeight: cachedHit,
        key: prev.key + 1,
      }));
    } else if (!props.hasSubmitted) {
      setShotTrigger((prev) =>
        prev.action ? { ...prev, hitter: null, action: null, hitHeight: null } : prev
      );
    }
  }, [props.hasSubmitted, props.hitterId, props.positions.ball.type, props.previewShot]);

  const runOriginsRef = useRef({ you: props.positions.you, partner: props.positions.partner });
  useEffect(() => {
    if (!isLocked) {
      runOriginsRef.current = { you: props.positions.you, partner: props.positions.partner };
    }
  }, [isLocked, props.positions.you, props.positions.partner]);

  const getRealtimeRunFeedback = (runZone: string) => {
    const validFromProps = props.acceptableLaufZones || [];
    if (validFromProps.length > 0) {
      return validFromProps.includes(runZone);
    }

    const shot = (props.previewShot || props.positions.ball.type || "").toUpperCase();
    if (!shot || !runZone) return null;

    const runRow = parseInt(runZone[1]);
    const o1Row = parseInt(props.positions.opp1[1]);
    const o2Row = parseInt(props.positions.opp2[1]);
    const oppsAtNet = o1Row >= 3 || o2Row >= 3;

    if (["LOB", "CHIQUITA", "AUFSCHLAG", "SMASH", "VOLLEY", "BANDEJA", "VIBORA", "BLOCK"].includes(shot)) {
      return runRow >= 3;
    }
    if (shot === "BAJADA") {
      return oppsAtNet ? runRow <= 2 : runRow >= 3;
    }
    if (["DRIVE"].includes(shot)) {
      return runRow <= 2;
    }
    return false;
  };

  const getPlayerDisplayLabel = (playerId: string) => {
    switch (playerId) {
      case "you":
        return currentUserName;
      case "partner":
        return props.partnerName ? props.partnerName : partnerItem.name;
      case "opp1":
        return props.activeAiProfile?.p1 ? props.activeAiProfile.p1 : "KI 1";
      case "opp2":
        return props.activeAiProfile?.p2 ? props.activeAiProfile.p2 : "KI 2";
      default:
        return playerId.toUpperCase();
    }
  };

  // --- 0. INTRO-AUFSTELLUNG AUF B4 & D4 ---
  const introLineupZones = useMemo(() => {
    const youStartX = getZoneCenter3D("left", props.positions.you).x;
    const partnerStartX = getZoneCenter3D("left", props.positions.partner).x;
    const opp1StartX = getZoneCenter3D("right", props.positions.opp1).x;
    const opp2StartX = getZoneCenter3D("right", props.positions.opp2).x;

    return {
      you: youStartX <= partnerStartX ? "B4" : "D4",
      partner: youStartX <= partnerStartX ? "D4" : "B4",
      opp1: opp1StartX <= opp2StartX ? "B4" : "D4",
      opp2: opp1StartX <= opp2StartX ? "D4" : "B4",
    };
  }, [props.positions.you, props.positions.partner, props.positions.opp1, props.positions.opp2]);

  // --- 1. EIGENES TEAM: Sofortiges Loslaufen beim Klick während des Gegner-Balls ---
  const shouldMoveToSelectedRun = Boolean(
    props.isTimerActive || (props.isAiActive && props.hasSubmitted)
  );

  const activeYouZone = props.isIntroLineup
    ? introLineupZones.you
    : shouldMoveToSelectedRun && props.selectedLaufZone
    ? props.selectedLaufZone
    : props.positions.you;

  const activePartnerZone = props.isIntroLineup
    ? introLineupZones.partner
    : shouldMoveToSelectedRun && props.selectedPartnerZone
    ? props.selectedPartnerZone
    : props.positions.partner;

  // --- 2. ZENTRALE 3D-GLASS-PHYSIK & STRIKTE AUFSCHLAG-ERKENNUNG ---
  const isPointDecided = Boolean(
    props.turnResult === "perfect" || (props.turnResult && props.turnResult.startsWith("error"))
  );

  const activeBallTypeUpper = (props.positions.ball.type || "").toUpperCase();
  const previewShotUpper = (props.previewShot || "").toUpperCase();
  const ballStartSide = props.positions.ball.side || "left";
  const ballTargetSide = ballStartSide === "left" ? "right" : "left";

  const scoreChanged =
    props.playerScore !== lastScoreRef.current.player ||
    props.aiScore !== lastScoreRef.current.ai;

  if (scoreChanged) {
    if (lastScoreRef.current.player !== undefined || lastScoreRef.current.ai !== undefined) {
      postPointWalkRef.current = true;
    }
    serveAlreadyPlayedRef.current = false;
    lastInterceptRef.current = {
      playerId: null,
      hitHeight: null,
      isBajadaWindow: false,
      isAfterGlass: false,
    };
    lastScoreRef.current = { player: props.playerScore, ai: props.aiScore };
  }

  if (props.isIntroLineup || isPointDecided || activeBallTypeUpper === "PREPARE_SERVE") {
    serveAlreadyPlayedRef.current = false;
  }

  const hitterIsPlayerTeam = props.hitterId === "you" || props.hitterId === "partner";
  const hitterMatchesBallSide =
    (hitterIsPlayerTeam && ballStartSide === "left") ||
    (!hitterIsPlayerTeam && ballStartSide === "right");

  const serveMatchesTeam =
    typeof props.isPlayerTeamServe === "boolean"
      ? props.isPlayerTeamServe
        ? hitterIsPlayerTeam && ballStartSide === "left" && !props.isAiActive
        : !hitterIsPlayerTeam && ballStartSide === "right"
      : hitterMatchesBallSide && props.phase !== "ai_prepare";

  if (
    typeof props.isPlayerTeamServe === "boolean" &&
    !props.isIntroLineup &&
    !isPointDecided &&
    !serveMatchesTeam
  ) {
    serveAlreadyPlayedRef.current = true;
  }

  const ballTypeIsServe =
    activeBallTypeUpper === "AUFSCHLAG" ||
    activeBallTypeUpper === "PREPARE_SERVE" ||
    activeBallTypeUpper === "SERVE";

  const previewAllowsServe =
    !previewShotUpper || previewShotUpper === "AUFSCHLAG" || previewShotUpper === "SERVE";

  const isServeSetup =
    !props.hasSubmitted &&
    !props.isTimerActive &&
    !isPointDecided &&
    !serveAlreadyPlayedRef.current &&
    ballTypeIsServe &&
    previewAllowsServe &&
    serveMatchesTeam;

  if (isPointDecided) {
    postPointWalkRef.current = true;
  } else if (props.hasSubmitted || props.isTimerActive) {
    postPointWalkRef.current = false;
  }

  const isCalmWalk = Boolean(
    props.isIntroActive ||
      isServeSetup ||
      (!props.hasSubmitted && !props.isTimerActive && postPointWalkRef.current)
  );

  const matchOutcome: MatchOutcome =
    props.turnResult === "perfect"
      ? "winner"
      : props.turnResult && props.turnResult.startsWith("error")
      ? "error"
      : "playable";

  const ballStartPos = useMemo(
    () => getFrontPos3D(ballStartSide, props.positions.ball.zone),
    [ballStartSide, props.positions.ball.zone]
  );
  const ballTargetPos = useMemo(
    () =>
      props.hasSubmitted && props.selectedZone
        ? getZoneCenter3D(ballTargetSide, props.selectedZone)
        : null,
    [props.hasSubmitted, props.selectedZone, ballTargetSide]
  );

  useEffect(() => {
    setHasBallHitGlass(false);
  }, [
    props.isTimerActive,
    ballStartPos.x,
    ballStartPos.z,
    ballTargetPos?.x,
    ballTargetPos?.z,
    props.positions.ball.type,
  ]);

  const activeMatchSim = useMemo(() => {
    if (!ballTargetPos) return null;
    return calculateMatchTrajectory({
      startPos: { x: ballStartPos.x, z: ballStartPos.z },
      bouncePos: { x: ballTargetPos.x, z: ballTargetPos.z },
      shotType: props.positions.ball.type || "DRIVE",
      outcome: matchOutcome,
    });
  }, [ballStartPos.x, ballStartPos.z, ballTargetPos?.x, ballTargetPos?.z, props.positions.ball.type, matchOutcome]);

  // Synchronisiert Por-3 / Por-4 Ausflug-Daten für Kamera-Tracking & LED-Tafel
  useEffect(() => {
    const nextExit = activeMatchSim?.exitedCourt ?? null;
    const nextPoint = activeMatchSim?.exitPoint ?? null;

    if (props.ballFlightMetaRef) {
      props.ballFlightMetaRef.current = {
        exitedCourt: nextExit,
        exitPoint: nextPoint,
      };
    }
    props.onExitedCourtChange?.(nextExit);
  }, [activeMatchSim, props.ballFlightMetaRef, props.onExitedCourtChange]);

  // --- 3. GEGNER: Laufen dem Ball entgegen (im PvP über disableOpponentAutoMove deaktiviert) ---
  const hasExactOpponents =
    props.positions.opp1.startsWith("EXACT_") || props.positions.opp2.startsWith("EXACT_");

  const isPlayerShotInFlight = Boolean(
    !props.disableOpponentAutoMove &&
      !hasExactOpponents &&
      !props.isAiActive &&
      props.hasSubmitted &&
      props.selectedZone &&
      !props.selectedZone.startsWith("EXACT_") &&
      !isPointDecided
  );

  const isAiPreparingReturn = Boolean(
    !props.disableOpponentAutoMove &&
      !hasExactOpponents &&
      props.phase === "ai_prepare" &&
      props.positions.ball.side === "right" &&
      props.positions.ball.type !== "PREPARE_SERVE" &&
      props.positions.ball.zone &&
      !props.positions.ball.zone.startsWith("EXACT_") &&
      !isPointDecided
  );

  const aiPadelIntercept = useMemo(() => {
    if (!isPlayerShotInFlight || props.isCinematicMode || !activeMatchSim || !props.selectedZone) {
      return null;
    }
    return resolveAiPadelIntercept({
      sim: activeMatchSim,
      startZone: props.positions.ball.zone,
      targetZone: props.selectedZone,
      shotType: props.positions.ball.type || "DRIVE",
      opp1Zone: props.positions.opp1,
      opp2Zone: props.positions.opp2,
      aiDifficulty: props.aiDifficulty ?? 0,
    });
  }, [
    isPlayerShotInFlight,
    props.isCinematicMode,
    activeMatchSim,
    props.positions.ball.zone,
    props.selectedZone,
    props.positions.ball.type,
    props.positions.opp1,
    props.positions.opp2,
    props.aiDifficulty,
  ]);

  // Gegner-Treffpunkthöhe für den nächsten KI-Schlag merken (damit auch KI bei tiefen Bällen in die Hocke geht)
  useEffect(() => {
    if (aiPadelIntercept) {
      lastInterceptRef.current = {
        playerId: aiPadelIntercept.chasingOpp,
        hitHeight: aiPadelIntercept.interceptPos.y,
        isBajadaWindow: Boolean(
          aiPadelIntercept.mode === "after_glass" && activeMatchSim?.isBajadaWindow
        ),
        isAfterGlass: aiPadelIntercept.mode === "after_glass",
      };
    }
  }, [aiPadelIntercept, activeMatchSim]);

  const oppChaseZone = isPlayerShotInFlight
    ? aiPadelIntercept?.interceptZone || props.selectedZone!
    : isAiPreparingReturn
    ? props.positions.ball.zone
    : null;

  const chasingOpp =
    isPlayerShotInFlight && aiPadelIntercept
      ? aiPadelIntercept.chasingOpp
      : oppChaseZone
      ? getChasingOpponent(
          oppChaseZone,
          props.positions.opp1,
          props.positions.opp2,
          props.positions.ball.type || props.previewShot
        )
      : null;

  const activeOpp1Zone = props.isIntroLineup
    ? introLineupZones.opp1
    : chasingOpp === "opp1" && oppChaseZone
    ? oppChaseZone
    : props.positions.opp1;

  const activeOpp2Zone = props.isIntroLineup
    ? introLineupZones.opp2
    : chasingOpp === "opp2" && oppChaseZone
    ? oppChaseZone
    : props.positions.opp2;

  const currentShotImpactDelay = activeBallTypeUpper.includes("LOB")
    ? LOB_IMPACT_DELAY_SEC
    : SHOT_IMPACT_DELAY_SEC;

  const opp1MoveDelay =
    !props.isIntroActive && isPlayerShotInFlight && chasingOpp === "opp1" ? currentShotImpactDelay : 0;
  const opp2MoveDelay =
    !props.isIntroActive && isPlayerShotInFlight && chasingOpp === "opp2" ? currentShotImpactDelay : 0;
  const basePlayerMoveSpeed = isCalmWalk ? INTRO_WALK_SPEED_MPS : COURT_RUN_SPEED_MPS;
  const showBall = props.hasSubmitted || (!props.isIntroLineup && introBallReady);
  const shouldTrackBall = Boolean(showBall && !props.isIntroActive && !props.gameOver);

  const youPos = useMemo(() => getZoneCenter3D("left", activeYouZone), [activeYouZone]);
  const partnerPos = useMemo(() => getZoneCenter3D("left", activePartnerZone), [activePartnerZone]);
  const opp1Pos = useMemo(() => getZoneCenter3D("right", activeOpp1Zone), [activeOpp1Zone]);
  const opp2Pos = useMemo(() => getZoneCenter3D("right", activeOpp2Zone), [activeOpp2Zone]);

  // --- 4. LIVE-INTERCEPT WÄHREND TIMER_RUNNING (SCHEIBEN-SPERRE + NULL-MAGNET) ---
  const interceptCalc = useMemo<{
    info: MatchInterceptInfo | null;
    catcherId: "you" | "partner" | null;
    interceptZone: string | null;
  }>(() => {
    if (!props.isTimerActive || !activeMatchSim) {
      return { info: null, catcherId: null, interceptZone: null };
    }

    const evaluateCandidate = (char: "you" | "partner", chosenZone: string | null) => {
      if (!chosenZone) return null;

      const startZone = char === "you" ? runOriginsRef.current.you : runOriginsRef.current.partner;
      const startVec = getZoneCenter3D("left", startZone);
      const targetVec = getZoneCenter3D("left", chosenZone);

      const info = resolveMatchIntercept({
        sim: activeMatchSim,
        playerStartPos: { x: startVec.x, z: startVec.z },
        targetZonePos: { x: targetVec.x, z: targetVec.z },
        targetZoneId: chosenZone,
        side: "left",
        currentBallTime: ballSimTimeRef.current,
        hasHitGlass: hasBallHitGlass,
        preferAfterGlass: hasBallHitGlass,
      });

      return { info, catcherId: char, interceptZone: chosenZone };
    };

    const youCand = evaluateCandidate("you", props.selectedLaufZone || null);
    const partnerCand = evaluateCandidate("partner", props.selectedPartnerZone || null);

    const candidates = [youCand, partnerCand].filter(
      (c): c is NonNullable<typeof c> => c !== null
    );
    if (candidates.length === 0) {
      return { info: null, catcherId: null, interceptZone: null };
    }

    const validCandidates = candidates.filter((c) => c.info.canIntercept);
    if (validCandidates.length === 1) {
      return validCandidates[0];
    }
    if (validCandidates.length > 1) {
      return validCandidates[0].info.interceptTime <= validCandidates[1].info.interceptTime
        ? validCandidates[0]
        : validCandidates[1];
    }

    return candidates[0];
  }, [
    props.isTimerActive,
    activeMatchSim,
    props.selectedLaufZone,
    props.selectedPartnerZone,
    hasBallHitGlass,
  ]);

  // --- 4a. DYNAMISCHE GLASS-PHYSICS-HALTUNGEN (HOCKE / ÜBERKOPF / RETURN / NETZ / AUFSCHLAG) ---
  const playerStances = useMemo(() => {
    const defaultResult = {
      youStance: (props.isIntroLineup ? "relaxed" : "idle") as IdleStanceAction,
      partnerStance: (props.isIntroLineup ? "relaxed" : "idle") as IdleStanceAction,
      opp1Stance: (props.isIntroLineup ? "relaxed" : "idle") as IdleStanceAction,
      opp2Stance: (props.isIntroLineup ? "relaxed" : "idle") as IdleStanceAction,
      youLookOverride: null as THREE.Vector3 | null,
      partnerLookOverride: null as THREE.Vector3 | null,
      opp1LookOverride: null as THREE.Vector3 | null,
      opp2LookOverride: null as THREE.Vector3 | null,
    };

    if (props.isIntroLineup) return defaultResult;

    if (isServeSetup) {
      const serverId = props.hitterId;
      const isPlayerTeamServing = serverId === "you" || serverId === "partner";

      if (isPlayerTeamServing) {
        const serverPos = serverId === "you" ? youPos : partnerPos;
        const distOpp1X = Math.abs(opp1Pos.x - serverPos.x);
        const distOpp2X = Math.abs(opp2Pos.x - serverPos.x);
        const oppReturner: "opp1" | "opp2" = distOpp2X >= distOpp1X ? "opp2" : "opp1";
        const returnerLookPt = (oppReturner === "opp1" ? opp1Pos : opp2Pos).clone();
        returnerLookPt.y = 1.3;

        return {
          youStance: (serverId === "you" ? "serve_ready" : "net_ready") as IdleStanceAction,
          partnerStance: (serverId === "partner" ? "serve_ready" : "net_ready") as IdleStanceAction,
          opp1Stance: (oppReturner === "opp1" ? "return_ready" : "idle") as IdleStanceAction,
          opp2Stance: (oppReturner === "opp2" ? "return_ready" : "idle") as IdleStanceAction,
          youLookOverride: returnerLookPt,
          partnerLookOverride: returnerLookPt,
          opp1LookOverride: null,
          opp2LookOverride: null,
        };
      } else {
        const serverPos = serverId === "opp1" ? opp1Pos : opp2Pos;
        const distYouX = Math.abs(youPos.x - serverPos.x);
        const distPartnerX = Math.abs(partnerPos.x - serverPos.x);
        const ownReturner: "you" | "partner" = distPartnerX > distYouX ? "partner" : "you";
        const returnerLookPt = (ownReturner === "you" ? youPos : partnerPos).clone();
        returnerLookPt.y = 1.3;

        return {
          youStance: (ownReturner === "you" ? "return_ready" : "idle") as IdleStanceAction,
          partnerStance: (ownReturner === "partner" ? "return_ready" : "idle") as IdleStanceAction,
          opp1Stance: (serverId === "opp1" ? "serve_ready" : "net_ready") as IdleStanceAction,
          opp2Stance: (serverId === "opp2" ? "serve_ready" : "net_ready") as IdleStanceAction,
          youLookOverride: null,
          partnerLookOverride: null,
          opp1LookOverride: returnerLookPt,
          opp2LookOverride: returnerLookPt,
        };
      }
    }

    const getRow = (zId: string) => parseInt(zId?.[1] || "2", 10);
    let youStance: IdleStanceAction = getRow(activeYouZone) >= 4 ? "net_ready" : "idle";
    let partnerStance: IdleStanceAction = getRow(activePartnerZone) >= 4 ? "net_ready" : "idle";
    let opp1Stance: IdleStanceAction = getRow(activeOpp1Zone) >= 4 ? "net_ready" : "idle";
    let opp2Stance: IdleStanceAction = getRow(activeOpp2Zone) >= 4 ? "net_ready" : "idle";

    if (props.isTimerActive && activeMatchSim) {
      const targetDefender: "you" | "partner" =
        interceptCalc.catcherId ||
        (Math.abs(partnerPos.x - activeMatchSim.sweetspot.x) <
        Math.abs(youPos.x - activeMatchSim.sweetspot.x)
          ? "partner"
          : "you");

      let defStance: IdleStanceAction = "return_ready";
      if (interceptCalc.info?.canIntercept) {
        const hitY = interceptCalc.info.interceptPos.y;
        if (interceptCalc.info.isBajadaWindow || (!ballTypeIsServe && hitY >= 1.55)) {
          defStance = "overhead_ready";
        } else if (hitY < 0.88) {
          defStance = "low_ready";
        } else if (interceptCalc.info.isVolley) {
          defStance = "net_ready";
        } else if (interceptCalc.info.isAfterGlass) {
          defStance = "return_ready";
        } else {
          defStance = "return_ready";
        }
      } else {
        const expectedY = activeMatchSim.sweetspot.y;
        if (activeMatchSim.isBajadaWindow || activeBallTypeUpper.includes("LOB")) {
          defStance = "overhead_ready";
        } else if (
          expectedY < 0.88 ||
          activeBallTypeUpper.includes("CHIQUITA") ||
          activeBallTypeUpper.includes("VIBORA")
        ) {
          defStance = "low_ready";
        } else if (activeMatchSim.glassHits.length > 0) {
          defStance = "return_ready";
        }
      }

      if (targetDefender === "you") youStance = defStance;
      else partnerStance = defStance;
    }

    if (!props.hasSubmitted && !props.isTimerActive && !props.isAiActive && hitterIsPlayerTeam) {
      let planStance: IdleStanceAction | null = null;
      if (previewShotUpper === "LOB" || previewShotUpper === "CHIQUITA") {
        planStance = "low_ready";
      } else if (
        previewShotUpper === "SMASH" ||
        previewShotUpper === "BANDEJA" ||
        previewShotUpper === "VIBORA" ||
        previewShotUpper === "BAJADA"
      ) {
        planStance = "overhead_ready";
      } else if (previewShotUpper === "VOLLEY" || previewShotUpper === "BLOCK") {
        planStance = "net_ready";
      } else if (
        lastInterceptRef.current.playerId === props.hitterId &&
        lastInterceptRef.current.hitHeight != null
      ) {
        if (
          lastInterceptRef.current.isBajadaWindow ||
          lastInterceptRef.current.hitHeight >= 1.55
        ) {
          planStance = "overhead_ready";
        } else if (lastInterceptRef.current.hitHeight < 0.88) {
          planStance = "low_ready";
        }
      }

      if (planStance) {
        if (props.hitterId === "you") youStance = planStance;
        else if (props.hitterId === "partner") partnerStance = planStance;
      }
    }

    if (isPlayerShotInFlight && aiPadelIntercept) {
      const oppHitY = aiPadelIntercept.interceptPos.y;
      let oppStance: IdleStanceAction = "return_ready";

      if (
        aiPadelIntercept.mode === "overhead" ||
        (aiPadelIntercept.mode === "after_glass" && activeMatchSim?.isBajadaWindow) ||
        oppHitY >= 1.55
      ) {
        oppStance = "overhead_ready";
      } else if (oppHitY < 0.88) {
        oppStance = "low_ready";
      } else if (aiPadelIntercept.mode === "volley") {
        oppStance = "net_ready";
      } else if (aiPadelIntercept.mode === "after_glass") {
        oppStance = "return_ready";
      }

      if (aiPadelIntercept.chasingOpp === "opp1") opp1Stance = oppStance;
      else opp2Stance = oppStance;
    } else if (isAiPreparingReturn && !hitterIsPlayerTeam) {
      let oppPrepStance: IdleStanceAction | null = null;
      if (
        lastInterceptRef.current.playerId === props.hitterId &&
        lastInterceptRef.current.hitHeight != null
      ) {
        if (
          lastInterceptRef.current.isBajadaWindow ||
          lastInterceptRef.current.hitHeight >= 1.55
        ) {
          oppPrepStance = "overhead_ready";
        } else if (lastInterceptRef.current.hitHeight < 0.88) {
          oppPrepStance = "low_ready";
        }
      }
      if (oppPrepStance) {
        if (props.hitterId === "opp1") opp1Stance = oppPrepStance;
        else if (props.hitterId === "opp2") opp2Stance = oppPrepStance;
      }
    }

    return {
      ...defaultResult,
      youStance,
      partnerStance,
      opp1Stance,
      opp2Stance,
    };
  }, [
    props.isIntroLineup,
    isServeSetup,
    props.hitterId,
    props.isTimerActive,
    props.hasSubmitted,
    props.isAiActive,
    hitterIsPlayerTeam,
    ballTypeIsServe,
    activeBallTypeUpper,
    previewShotUpper,
    isPlayerShotInFlight,
    isAiPreparingReturn,
    activeMatchSim,
    interceptCalc,
    aiPadelIntercept,
    activeYouZone,
    activePartnerZone,
    activeOpp1Zone,
    activeOpp2Zone,
    youPos,
    partnerPos,
    opp1Pos,
    opp2Pos,
  ]);

  // --- 4b. ABFANG-FELDHILFE FÜR ANFÄNGER (< 3000 TACSCORE, AB 3000 AUS) ---
  const interceptHintMap = useMemo(() => {
    const map = new Map<string, "before" | "after" | "both">();
    if (!showInterceptHints || !props.isTimerActive || !activeMatchSim) {
      return map;
    }

    const youOriginVec = getZoneCenter3D("left", runOriginsRef.current.you);
    const partnerOriginVec = getZoneCenter3D("left", runOriginsRef.current.partner);
    const postGlassList =
      activeMatchSim.glassHits.length > 0
        ? getPostGlassInterceptZones(activeMatchSim, "left")
        : [];

    for (const zId of allZoneIds) {
      const targetVec = getZoneCenter3D("left", zId);

      if (hasBallHitGlass) {
        if (!postGlassList.includes(zId)) continue;
        const hitAfter = resolveMatchIntercept({
          sim: activeMatchSim,
          playerStartPos: { x: youOriginVec.x, z: youOriginVec.z },
          targetZonePos: { x: targetVec.x, z: targetVec.z },
          targetZoneId: zId,
          side: "left",
          currentBallTime: activeMatchSim.glassHits[0]?.time ?? 0,
          hasHitGlass: true,
          preferAfterGlass: true,
        });
        if (hitAfter.canIntercept) {
          map.set(zId, "after");
        }
        continue;
      }

      const hitYouBefore = resolveMatchIntercept({
        sim: activeMatchSim,
        playerStartPos: { x: youOriginVec.x, z: youOriginVec.z },
        targetZonePos: { x: targetVec.x, z: targetVec.z },
        targetZoneId: zId,
        side: "left",
        currentBallTime: 0,
        hasHitGlass: false,
        preferAfterGlass: false,
      });
      const hitPartnerBefore = resolveMatchIntercept({
        sim: activeMatchSim,
        playerStartPos: { x: partnerOriginVec.x, z: partnerOriginVec.z },
        targetZonePos: { x: targetVec.x, z: targetVec.z },
        targetZoneId: zId,
        side: "left",
        currentBallTime: 0,
        hasHitGlass: false,
        preferAfterGlass: false,
      });

      const canBefore =
        (hitYouBefore.canIntercept && !hitYouBefore.isAfterGlass) ||
        (hitPartnerBefore.canIntercept && !hitPartnerBefore.isAfterGlass);
      const canAfter = postGlassList.includes(zId);

      if (canBefore && canAfter) {
        map.set(zId, "both");
      } else if (canBefore) {
        map.set(zId, "before");
      } else if (canAfter) {
        map.set(zId, "after");
      }
    }

    return map;
  }, [
    showInterceptHints,
    props.isTimerActive,
    activeMatchSim,
    allZoneIds,
    hasBallHitGlass,
    props.positions.you,
    props.positions.partner,
  ]);

  const opponentInterceptInfo = aiPadelIntercept
    ? {
        interceptTime: aiPadelIntercept.interceptTime,
        interceptPos: aiPadelIntercept.interceptPos,
      }
    : null;

  const handleBallIntercepted = useCallback(
    (info: MatchInterceptInfo) => {
      const catcherId = interceptCalc.catcherId || "you";
      const interceptZone =
        interceptCalc.interceptZone ||
        (catcherId === "you" ? props.positions.you : props.positions.partner);

      lastInterceptRef.current = {
        playerId: catcherId,
        hitHeight: info.interceptPos.y,
        isBajadaWindow: info.isBajadaWindow,
        isAfterGlass: info.isAfterGlass,
      };

      props.onBallIntercepted?.({
        segmentKind: info.segmentKind,
        hitHeight: info.interceptPos.y,
        isBajadaWindow: info.isBajadaWindow,
        isAfterGlass: info.isAfterGlass,
        isVolley: info.isVolley,
        hasGlassLock: info.hasGlassLock,
        catcherId,
        interceptZone,
      });
    },
    [
      interceptCalc.catcherId,
      interceptCalc.interceptZone,
      props.positions.you,
      props.positions.partner,
      props.onBallIntercepted,
    ]
  );

  const handleGlassHit = useCallback(
    (wall: "back" | "side_left" | "side_right") => {
      setHasBallHitGlass(true);
      if (!activeMatchSim) return;
      const postGlassZones = getPostGlassInterceptZones(activeMatchSim, "left");
      props.onGlassHit?.({ postGlassZones, wall });
    },
    [activeMatchSim, props.onGlassHit]
  );

  // --- 5. VORSCHAU-FLUGBAHN AUS DERSELBEN GLASS-PHYSIK ---
  const previewTargetZoneId =
    isLocked && props.bestZones && props.bestZones.length > 0
      ? props.bestZones[0]
      : props.selectedZone;

  const previewSim = useMemo(() => {
    if (!previewTargetZoneId) return null;
    const pStart = getFrontPos3D(ballStartSide, props.positions.ball.zone);
    const pTarget = getZoneCenter3D(ballTargetSide, previewTargetZoneId);
    const sType = props.previewShot || props.positions.ball.type || "DRIVE";
    const upperSType = sType.toUpperCase();

    let previewOutcome: MatchOutcome = props.isTimerActive ? "playable" : matchOutcome;
    if (!props.hasSubmitted && !props.isTimerActive && !props.isAiActive) {
      const hitFromZoneId = props.positions[props.hitterId] || props.positions.you;
      const hRow = parseInt(hitFromZoneId?.[1] || "1", 10);
      const tRow = parseInt(previewTargetZoneId?.[1] || "1", 10);

      const canShowSmashPotential =
        upperSType.includes("SMASH") && hRow >= 3 && tRow <= 3;
      const canShowChiquitaPotential =
        upperSType.includes("CHIQUITA") && tRow >= 4;

      if (canShowSmashPotential || canShowChiquitaPotential) {
        previewOutcome = "winner";
      }
    }

    return calculateMatchTrajectory({
      startPos: { x: pStart.x, z: pStart.z },
      bouncePos: { x: pTarget.x, z: pTarget.z },
      shotType: sType,
      outcome: previewOutcome,
    });
  }, [
    previewTargetZoneId,
    ballStartSide,
    ballTargetSide,
    props.positions.ball.zone,
    props.positions.you,
    props.positions.partner,
    props.hitterId,
    props.previewShot,
    props.positions.ball.type,
    props.hasSubmitted,
    props.isTimerActive,
    props.isAiActive,
    matchOutcome,
  ]);

  return (
    <group name="TacticalData">
      <Text
        position={[0, 0.03, 11]}
        rotation={[-Math.PI / 2, 0, 0]}
        fontSize={0.8}
        color="rgba(255,255,255,0.2)"
        letterSpacing={0.2}
        anchorX="center"
        anchorY="middle"
        fontWeight="bold"
      >
        {t("court_your_side")}
      </Text>
      <Text
        position={[0, 0.03, -11]}
        rotation={[-Math.PI / 2, 0, Math.PI]}
        fontSize={0.8}
        color="rgba(255,255,255,0.2)"
        letterSpacing={0.2}
        anchorX="center"
        anchorY="middle"
        fontWeight="bold"
      >
        {t("court_opp_side")}
      </Text>

      {allZoneIds.map((zoneId) => {
        const posLeft = getZoneCenter3D("left", zoneId);

        const isSelectedYou = !isLocked && props.selectedLaufZone === zoneId;
        const isSelectedPartner = !isLocked && props.selectedPartnerZone === zoneId;
        const hintStatus =
          showInterceptHints && props.isTimerActive
            ? interceptHintMap.get(zoneId) || null
            : null;

        const isSelectedLeftAfterSubmit =
          isLocked && (props.selectedLaufZone === zoneId || props.selectedPartnerZone === zoneId);
        const isPerfectLeft = props.profiMode && isLocked && props.perfectLaufZone === zoneId;
        const isAcceptableLeft =
          props.profiMode && isLocked && (props.acceptableLaufZones || []).includes(zoneId);
        const isWrongLeft =
          props.profiMode && isLocked && isSelectedLeftAfterSubmit && !isPerfectLeft && !isAcceptableLeft;

        let colorLeft = "transparent";
        let emissiveLeft = 0;
        let opLeft = 0;
        if (!isLocked) {
          if (hintStatus === "before") {
            colorLeft = "#22c55e";
            emissiveLeft = 2.0;
            opLeft = 0.24;
          } else if (hintStatus === "both") {
            colorLeft = "#eab308";
            emissiveLeft = 2.2;
            opLeft = 0.28;
          } else if (hintStatus === "after") {
            colorLeft = "#f97316";
            emissiveLeft = hasBallHitGlass ? 3.0 : 2.0;
            opLeft = hasBallHitGlass ? 0.36 : 0.24;
          }

          if (isSelectedYou) {
            colorLeft = "#a855f7";
            emissiveLeft = 2.2;
            opLeft = 0.3;
          }
          if (isSelectedPartner) {
            colorLeft = "#06b6d4";
            emissiveLeft = 2.2;
            opLeft = 0.3;
          }
          if (isSelectedYou && isSelectedPartner) {
            colorLeft = props.activeChar === "you" ? "#a855f7" : "#06b6d4";
          }
        } else if (props.profiMode) {
          if (isPerfectLeft) {
            colorLeft = "#34d399";
            emissiveLeft = 3;
            opLeft = 0.3;
          } else if (isAcceptableLeft) {
            colorLeft = "#f97316";
            emissiveLeft = 2;
            opLeft = 0.3;
          } else if (isWrongLeft) {
            colorLeft = "#ef4444";
            emissiveLeft = 3;
            opLeft = 0.3;
          }
        }

        const posRight = getZoneCenter3D("right", zoneId);
        const isSelectedRight = !props.isAiActive && props.selectedZone === zoneId;
        const isBestRight = !props.isAiActive && isLocked && props.bestZones.includes(zoneId);
        const isAcceptableRight =
          !props.isAiActive && isLocked && (props.acceptableZones || []).includes(zoneId);
        const isWrongRight =
          !props.isAiActive && isLocked && isSelectedRight && !isBestRight && !isAcceptableRight;

        let colorRight = "transparent";
        let emissiveRight = 0;
        let opRight = 0;
        if (!isLocked && isSelectedRight) {
          colorRight = "#34d399";
          emissiveRight = 2;
          opRight = 0.2;
        } else if (isLocked) {
          if (isBestRight) {
            colorRight = "#34d399";
            emissiveRight = 3;
            opRight = 0.3;
          } else if (isAcceptableRight) {
            colorRight = "#f97316";
            emissiveRight = 2;
            opRight = 0.3;
          } else if (isWrongRight) {
            colorRight = "#ef4444";
            emissiveRight = 3;
            opRight = 0.3;
          }
        }

        const defaultEdgeColor = "#6dcefc";

        return (
          <React.Fragment key={`zones-${zoneId}`}>
            <group position={[posLeft.x, posLeft.y, posLeft.z]}>
              <Plane
                args={[1.95, 1.95]}
                rotation={[-Math.PI / 2, 0, 0]}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!isLocked && props.onLaufZoneClick) props.onLaufZoneClick(zoneId);
                }}
              >
                <meshStandardMaterial
                  color={colorLeft}
                  emissive={colorLeft}
                  emissiveIntensity={emissiveLeft}
                  transparent
                  opacity={opLeft > 0 ? opLeft : 0.0}
                  depthWrite={false}
                />

                <Edges
                  linewidth={opLeft > 0 ? 2 : 1}
                  color={opLeft > 0 ? new THREE.Color(colorLeft).multiplyScalar(2) : defaultEdgeColor}
                  transparent
                  opacity={opLeft > 0 ? 1 : 0.2}
                />
              </Plane>
            </group>

            <group position={[posRight.x, posRight.y, posRight.z]}>
              <Plane
                args={[1.95, 1.95]}
                rotation={[-Math.PI / 2, 0, 0]}
                onClick={(e) => {
                  e.stopPropagation();
                  if (props.level !== "Schlag" && !props.hasSubmitted && props.activeChar === props.hitterId) {
                    props.onZoneClick(zoneId);
                  }
                }}
              >
                <meshStandardMaterial
                  color={colorRight}
                  emissive={colorRight}
                  emissiveIntensity={emissiveRight}
                  transparent
                  opacity={opRight > 0 ? opRight : 0.0}
                  depthWrite={false}
                />

                <Edges
                  linewidth={opRight > 0 ? 2 : 1}
                  color={opRight > 0 ? new THREE.Color(colorRight).multiplyScalar(2) : defaultEdgeColor}
                  transparent
                  opacity={opRight > 0 ? 1 : 0.2}
                />
              </Plane>
            </group>
          </React.Fragment>
        );
      })}

      {/* Eigener Spieler ("Ich") */}
      <Real3DPlayer
        modelUrl={equippedSkinAsset.url}
        racketId={equippedRacketId}
        baseRotationY={Math.PI}
        position={youPos}
        type="DU"
        label={getPlayerDisplayLabel("you")}
        isGlowing={!props.isIntroActive && props.activeChar === "you"}
        isHitter={!props.isIntroActive && props.hitterId === "you"}
        idleAction={playerStances.youStance}
        idlePhaseOffset={0.0}
        isCalmWalk={isCalmWalk}
        shotAction={shotTrigger.hitter === "you" ? shotTrigger.action : null}
        shotTriggerKey={shotTrigger.hitter === "you" ? shotTrigger.key : 0}
        shotHitHeight={shotTrigger.hitter === "you" ? shotTrigger.hitHeight : null}
        moveSpeedMps={basePlayerMoveSpeed}
        snapImmediate={Boolean(props.isIntroLineup)}
        ballWorldPosRef={ballWorldPosRef}
        overrideLookTargetPos={playerStances.youLookOverride}
        trackBall={shouldTrackBall}
        onArrivedAtTarget={props.hitterId === "you" ? handleHitterArrived : undefined}
        onClick={() => props.onPlayerClick && props.onPlayerClick("you")}
        disabled={isLocked || Boolean(props.isIntroActive)}
        isTimerActive={Boolean(props.isTimerActive)}
        hidePlayerLabels={props.hidePlayerLabels}
      />

      {/* KI-Partner */}
      <Real3DPlayer
        partnerId={equippedPartnerId}
        racketId="racket_starter"
        baseRotationY={Math.PI}
        position={partnerPos}
        type="PTNER"
        label={getPlayerDisplayLabel("partner")}
        isGlowing={!props.isIntroActive && props.activeChar === "partner"}
        isHitter={!props.isIntroActive && props.hitterId === "partner"}
        idleAction={playerStances.partnerStance}
        idlePhaseOffset={1.7}
        isCalmWalk={isCalmWalk}
        shotAction={shotTrigger.hitter === "partner" ? shotTrigger.action : null}
        shotTriggerKey={shotTrigger.hitter === "partner" ? shotTrigger.key : 0}
        shotHitHeight={shotTrigger.hitter === "partner" ? shotTrigger.hitHeight : null}
        moveSpeedMps={basePlayerMoveSpeed}
        snapImmediate={Boolean(props.isIntroLineup)}
        ballWorldPosRef={ballWorldPosRef}
        overrideLookTargetPos={playerStances.partnerLookOverride}
        trackBall={shouldTrackBall}
        onArrivedAtTarget={props.hitterId === "partner" ? handleHitterArrived : undefined}
        onClick={() => props.onPlayerClick && props.onPlayerClick("partner")}
        disabled={isLocked || Boolean(props.isIntroActive)}
        isTimerActive={Boolean(props.isTimerActive)}
        hidePlayerLabels={props.hidePlayerLabels}
      />

      {/* Gegner 1 */}
      <Real3DPlayer
        modelUrl={OPP1_MODEL_URL}
        racketId="racket_starter"
        baseRotationY={0}
        position={opp1Pos}
        type="GEG1"
        label={getPlayerDisplayLabel("opp1")}
        isGlowing={!props.isIntroActive && props.activeChar === "opp1"}
        isHitter={!props.isIntroActive && props.hitterId === "opp1"}
        idleAction={playerStances.opp1Stance}
        idlePhaseOffset={3.1}
        isCalmWalk={isCalmWalk}
        shotAction={shotTrigger.hitter === "opp1" ? shotTrigger.action : null}
        shotTriggerKey={shotTrigger.hitter === "opp1" ? shotTrigger.key : 0}
        shotHitHeight={shotTrigger.hitter === "opp1" ? shotTrigger.hitHeight : null}
        moveDelaySec={opp1MoveDelay}
        moveSpeedMps={basePlayerMoveSpeed}
        snapImmediate={Boolean(props.isIntroLineup)}
        ballWorldPosRef={ballWorldPosRef}
        overrideLookTargetPos={playerStances.opp1LookOverride}
        trackBall={shouldTrackBall}
        onArrivedAtTarget={props.hitterId === "opp1" ? handleHitterArrived : undefined}
        hidePlayerLabels={props.hidePlayerLabels}
      />

      {/* Gegner 2 */}
      <Real3DPlayer
        modelUrl={OPP2_MODEL_URL}
        racketId="racket_starter"
        baseRotationY={0}
        position={opp2Pos}
        type="GEG2"
        label={getPlayerDisplayLabel("opp2")}
        isGlowing={!props.isIntroActive && props.activeChar === "opp2"}
        isHitter={!props.isIntroActive && props.hitterId === "opp2"}
        idleAction={playerStances.opp2Stance}
        idlePhaseOffset={4.6}
        isCalmWalk={isCalmWalk}
        shotAction={shotTrigger.hitter === "opp2" ? shotTrigger.action : null}
        shotTriggerKey={shotTrigger.hitter === "opp2" ? shotTrigger.key : 0}
        shotHitHeight={shotTrigger.hitter === "opp2" ? shotTrigger.hitHeight : null}
        moveDelaySec={opp2MoveDelay}
        moveSpeedMps={basePlayerMoveSpeed}
        snapImmediate={Boolean(props.isIntroLineup)}
        ballWorldPosRef={ballWorldPosRef}
        overrideLookTargetPos={playerStances.opp2LookOverride}
        trackBall={shouldTrackBall}
        onArrivedAtTarget={props.hitterId === "opp2" ? handleHitterArrived : undefined}
        hidePlayerLabels={props.hidePlayerLabels}
      />

      {showBall && (
        <AnimatedBall
          startPos={ballStartPos}
          targetPos={ballTargetPos}
          schlagTyp={props.positions.ball.type || "DRIVE"}
          isAnimating={Boolean(props.hasSubmitted && ballTargetPos)}
          isNetCrash={props.turnResult === "error_net"}
          isWallDirectCrash={props.turnResult === "error_wall_direct"}
          flightTimeMs={props.timerDuration}
          isCinematicMode={props.isCinematicMode}
          launchDelaySec={currentShotImpactDelay}
          matchSim={activeMatchSim}
          interceptInfo={interceptCalc.info}
          opponentInterceptInfo={opponentInterceptInfo}
          isTimerPhase={props.isTimerActive}
          ballSimTimeRef={ballSimTimeRef}
          ballWorldPosRef={ballWorldPosRef}
          onIntercepted={handleBallIntercepted}
          onGlassHit={handleGlassHit}
        />
      )}

      {props.selectedLaufZone && (() => {
        const origin = isLocked ? runOriginsRef.current.you : props.positions.you;
        if (origin === props.selectedLaufZone) return null;

        const fromPos = getZoneCenter3D("left", origin);
        const targetPos = getZoneCenter3D("left", props.selectedLaufZone);
        const midPoint = new THREE.Vector3((fromPos.x + targetPos.x) / 2, 0.1, (fromPos.z + targetPos.z) / 2);

        let lineColor = "#a855f7";
        if (!props.profiMode && !props.isTimerActive && !props.isAiActive) {
          const feedback = getRealtimeRunFeedback(props.selectedLaufZone);
          if (feedback !== null) {
            lineColor = feedback ? "#34d399" : "#ef4444";
          }
        }

        return (
          <QuadraticBezierLine
            start={[fromPos.x, 0.2, fromPos.z]}
            end={[targetPos.x, 0.2, targetPos.z]}
            mid={[midPoint.x, 0.1, midPoint.z]}
            color={lineColor}
            lineWidth={4}
            dashed
            dashScale={5}
          />
        );
      })()}

      {props.selectedPartnerZone && (() => {
        const origin = isLocked ? runOriginsRef.current.partner : props.positions.partner;
        if (origin === props.selectedPartnerZone) return null;

        const fromPos = getZoneCenter3D("left", origin);
        const targetPos = getZoneCenter3D("left", props.selectedPartnerZone);
        const midPoint = new THREE.Vector3((fromPos.x + targetPos.x) / 2, 0.1, (fromPos.z + targetPos.z) / 2);

        let lineColor = "#06b6d4";
        if (!props.profiMode && !props.isTimerActive && !props.isAiActive) {
          const feedback = getRealtimeRunFeedback(props.selectedPartnerZone);
          if (feedback !== null) {
            lineColor = feedback ? "#34d399" : "#ef4444";
          }
        }

        return (
          <QuadraticBezierLine
            start={[fromPos.x, 0.2, fromPos.z]}
            end={[targetPos.x, 0.2, targetPos.z]}
            mid={[midPoint.x, 0.1, midPoint.z]}
            color={lineColor}
            lineWidth={4}
            dashed
            dashScale={5}
          />
        );
      })()}

      {previewTargetZoneId && previewSim && (() => {
        const sType = props.previewShot || props.positions.ball.type || "DRIVE";
        let lineColor = getShotColor(sType);
        const isNeutralPvpIncoming = Boolean(
          props.disableOpponentAutoMove && props.isTimerActive
        );

        if (props.profiMode || isNeutralPvpIncoming) {
          lineColor = "#cbd5e1";
        } else {
          const hitFromZoneId = isLocked
            ? props.positions.ball.zone || props.positions[props.hitterId] || props.positions.you
            : props.positions[props.hitterId] || props.positions.you;

          const hRow = parseInt(hitFromZoneId[1]);
          const tCol = previewTargetZoneId[0];
          const tRow = parseInt(previewTargetZoneId[1]);
          const upperSType = sType.toUpperCase();

          const o1Row = parseInt(props.positions.opp1[1]);
          const o2Row = parseInt(props.positions.opp2[1]);
          const oppsAtNet = o1Row >= 3 || o2Row >= 3;

          if (["VOLLEY", "BLOCK", "SMASH"].includes(upperSType) && hRow <= 2) {
            lineColor = "#ef4444";
          } else if (["BANDEJA", "VIBORA"].includes(upperSType) && (hRow <= 1 || hRow >= 4)) {
            lineColor = "#ef4444";
          } else if (upperSType === "BAJADA" && hRow >= 3) {
            lineColor = "#ef4444";
          } else if (upperSType === "DRIVE" && hRow >= 4) {
            lineColor = "#ef4444";
          } else {
            switch (upperSType) {
              case "AUFSCHLAG": {
                const isCross =
                  (["A", "B"].includes(hitFromZoneId[0]) && ["C", "D", "E"].includes(tCol)) ||
                  (["D", "E"].includes(hitFromZoneId[0]) && ["A", "B", "C"].includes(tCol));
                if (!isCross || (tRow !== 2 && tRow !== 3)) lineColor = "#ef4444";
                else if (tRow === 2 || ["A", "C", "E"].includes(tCol)) lineColor = "#f97316";
                else lineColor = "#34d399";
                break;
              }
              case "DRIVE":
              case "VOLLEY":
                lineColor = tRow >= 4 && oppsAtNet ? "#ef4444" : "#34d399";
                break;
              case "BLOCK":
                lineColor = tRow <= 1 ? "#ef4444" : "#34d399";
                break;
              case "LOB":
                lineColor = tRow >= 3 ? "#ef4444" : oppsAtNet ? "#34d399" : "#f97316";
                break;
              case "CHIQUITA":
                if (tRow <= 3) lineColor = "#ef4444";
                else if (hRow >= 4) lineColor = oppsAtNet ? "#ef4444" : "#34d399";
                else lineColor = oppsAtNet ? "#34d399" : "#f97316";
                break;
              case "BAJADA":
                lineColor = tRow >= 3 ? "#ef4444" : oppsAtNet ? "#f97316" : "#34d399";
                break;
              case "BANDEJA":
              case "SMASH":
                lineColor = tRow >= 4 ? "#ef4444" : "#34d399";
                break;
              case "VIBORA":
                lineColor = tRow >= 3 ? "#ef4444" : tCol === "C" ? "#f97316" : "#34d399";
                break;
            }
          }
        }

        const isPostGlassLocked = Boolean(props.isTimerActive && hasBallHitGlass);

        return (
          <group
            key={`preview-${previewTargetZoneId}-${sType}-${lineColor}-${isPostGlassLocked}-${isNeutralPvpIncoming}`}
          >
            {previewSim.segments.map((seg, idx) => {
              if (seg.points.length < 2) return null;
              const pts = seg.points.map((p) => [p.x, p.y, p.z] as [number, number, number]);
              const isPrimary = seg.kind === "approach";
              const isAfterGlassSeg = seg.kind === "after_glass";

              const segColor =
                !props.profiMode && !isNeutralPvpIncoming && seg.kind === "por_exit"
                  ? "#facc15"
                  : !props.profiMode &&
                    !isNeutralPvpIncoming &&
                    isAfterGlassSeg &&
                    props.isTimerActive
                  ? "#fb923c"
                  : lineColor;

              const segOpacity = isPostGlassLocked
                ? isAfterGlassSeg
                  ? props.profiMode || isNeutralPvpIncoming
                    ? 0.65
                    : 0.98
                  : 0.15
                : props.profiMode || isNeutralPvpIncoming
                ? isPrimary
                  ? 0.55
                  : 0.25
                : isPrimary
                ? 0.92
                : isAfterGlassSeg && props.isTimerActive
                ? 0.8
                : 0.48;

              const segWidth = isPostGlassLocked
                ? isAfterGlassSeg
                  ? 3.2
                  : 1.5
                : props.previewShot
                ? isPrimary
                  ? 3.5
                  : 2
                : isPrimary
                ? 2.5
                : 1.75;

              return (
                <Line
                  key={`seg-${seg.kind}-${idx}`}
                  points={pts}
                  color={segColor}
                  lineWidth={segWidth}
                  dashed
                  dashSize={0.32}
                  gapSize={0.2}
                  transparent
                  opacity={segOpacity}
                />
              );
            })}
          </group>
        );
      })()}
    </group>
  );
}

useGLTF.preload(DEFAULT_SKIN_URL, false, false);
useGLTF.preload(OPP1_MODEL_URL, false, false);
useGLTF.preload(OPP2_MODEL_URL, false, false);
useGLTF.preload(DEFAULT_PARTNER_URL, false, false);
