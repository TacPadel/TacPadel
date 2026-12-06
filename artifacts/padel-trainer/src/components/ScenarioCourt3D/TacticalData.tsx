import React, { Suspense, useMemo, useRef, useEffect, useState, useCallback, memo } from "react";
import * as THREE from "three";
import { Plane, Html, QuadraticBezierLine, Ring, Edges, Text, useGLTF } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { Props } from "./ScenarioCourt3D";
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
import AnimatedPadelPlayer, {
  mapShotTypeToPlayerAction,
  preloadAnimatedPartner,
  preloadAnimatedRacket,
  type PlayerAction,
} from "../AnimatedPadelPlayer";

const LETTERS = ["A", "B", "C", "D", "E"];
const NUMBERS = [1, 2, 3, 4, 5];

/** Falls die GLBs in public/models/ liegen, hier "/models" eintragen */
const MODEL_BASE_PATH = "";

export const PLAYER_SELF_MODEL_URL = DEFAULT_SKIN_URL;
export const OPP1_MODEL_URL = `${MODEL_BASE_PATH}/meshy_opp1.glb`;
export const OPP2_MODEL_URL = `${MODEL_BASE_PATH}/meshy_opp2.glb`;

const COURT_PLAYER_SCALE = 1.25;
/** Laufgeschwindigkeit auf dem Court in m/s (gleichmäßiger Sprint statt schnellem Lerp-Rutschen) */
const COURT_RUN_SPEED_MPS = 5.0;
/** Ruhiges Einlaufen von B4/D4 auf die Startpositionen am Ende der Intro-Kamerafahrt */
const INTRO_WALK_SPEED_MPS = 3.6;
/** Treffpunkt-Verzögerung des Balls (Sekunden) passend zu SHOT_ANIMATION_SPEED = 2.0 */
const SHOT_IMPACT_DELAY_SEC = 0.28;
const LOB_IMPACT_DELAY_SEC = 0.34;
/** Halten am Schlagpunkt, damit der Ausschwung voll sichtbar bleibt bevor der Spieler losläuft */
const SHOT_RUN_RELEASE_SEC = 0.40;
const LOB_RUN_RELEASE_SEC = 0.48;
const SHOT_ANIMATION_SPEED = 2.0;
const RUN_ANIMATION_SPEED = 1.15;

type MoveMode = "none" | "walk" | "run" | "retreat_right" | "retreat_left";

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
  const x = -5 + (letterIdx * 2) + 1;
  let z = 0;
  if (side === "left") { z = 10 - (num * 2) + 1; }
  else { z = -10 + (num * 2) - 1; }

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

function getShotParameters(schlagTyp: string) {
  const sType = (schlagTyp || "").toUpperCase();

  if (sType.includes("LOB")) return { bogenHoehe: 9.0, powerMultiplier: 0.10, defaultColor: "#34d399" };
  if (sType.includes("CHIQUITA")) return { bogenHoehe: 3.0, powerMultiplier: 0.15, defaultColor: "#34d399" };
  if (sType.includes("SMASH")) return { bogenHoehe: 0.4, powerMultiplier: 1.0, defaultColor: "#ef4444" };
  if (sType.includes("BAJADA")) return { bogenHoehe: 0.4, powerMultiplier: 0.4, defaultColor: "#f97316" };
  if (sType.includes("VIBORA")) return { bogenHoehe: 0.5, powerMultiplier: 0.35, defaultColor: "#f97316" };
  if (sType.includes("BANDEJA")) return { bogenHoehe: 0.7, powerMultiplier: 0.25, defaultColor: "#f97316" };
  if (sType.includes("VOLLEY")) return { bogenHoehe: 0.5, powerMultiplier: 0.25, defaultColor: "#34d399" };
  if (sType.includes("BLOCK")) return { bogenHoehe: 0.5, powerMultiplier: 0.1, defaultColor: "#34d399" };
  if (sType.includes("DRIVE")) return { bogenHoehe: 1.2, powerMultiplier: 0.25, defaultColor: "#34d399" };
  if (sType.includes("AUFSCHLAG")) return { bogenHoehe: 1.5, powerMultiplier: 0.3, defaultColor: "#34d399" };

  return { bogenHoehe: 1.2, powerMultiplier: 0.25, defaultColor: "#ffffff" };
}

function calculatePreviewTrajectory(startPos: THREE.Vector3, targetPos: THREE.Vector3, schlagTyp: string) {
  const { bogenHoehe, powerMultiplier } = getShotParameters(schlagTyp);
  const sType = (schlagTyp || "").toUpperCase();
  const segments: { start: THREE.Vector3, mid: THREE.Vector3, end: THREE.Vector3 }[] = [];

  const pStart = new THREE.Vector3(startPos.x, 1.5, startPos.z);
  const p1stBounce = new THREE.Vector3(targetPos.x, 0.1, targetPos.z);

  const midY = Math.max(pStart.y, p1stBounce.y) + bogenHoehe;
  const mid1 = new THREE.Vector3((pStart.x + p1stBounce.x) / 2, midY, (pStart.z + p1stBounce.z) / 2);
  segments.push({ start: pStart, mid: mid1, end: p1stBounce });

  let dx = p1stBounce.x - pStart.x;
  let dz = p1stBounce.z - pStart.z;
  const distStartBounce = Math.sqrt(dx * dx + dz * dz);
  if (distStartBounce > 0) { dx /= distStartBounce; dz /= distStartBounce; }

  let remainingDist = distStartBounce * powerMultiplier;
  if (remainingDist < 1.5) remainingDist = 1.5;
  if (sType.includes("SMASH")) remainingDist += 2.0;

  let curX = p1stBounce.x;
  let curZ = p1stBounce.z;
  let curY = 0.1;
  let lastPoint = p1stBounce.clone();

  let safeGuard = 0;

  while (remainingDist > 0.05 && safeGuard < 3) {
    safeGuard++;
    let tX = Infinity, tZ = Infinity;

    if (dx > 0.001) tX = (4.95 - curX) / dx;
    else if (dx < -0.001) tX = (-4.95 - curX) / dx;

    if (dz > 0.001) tZ = (9.95 - curZ) / dz;
    else if (dz < -0.001) tZ = (-9.95 - curZ) / dz;

    let tMin = Math.min(tX, tZ);

    if (tMin < remainingDist && tMin > 0.01) {
      curX += tMin * dx; curZ += tMin * dz;
      curY = Math.min(3.5, curY + tMin * (sType.includes("SMASH") ? 0.7 : 0.3));

      let pWall = new THREE.Vector3(curX, curY, curZ);

      let dist = lastPoint.distanceTo(pWall);
      let mid = new THREE.Vector3((lastPoint.x + pWall.x) / 2, Math.max(lastPoint.y, pWall.y) + Math.min(0.2, dist * 0.1), (lastPoint.z + pWall.z) / 2);

      segments.push({ start: lastPoint.clone(), mid: mid.clone(), end: pWall.clone() });

      lastPoint = pWall;
      remainingDist -= tMin;

      if (tMin === tX) { dx = -dx; curX = curX > 0 ? 4.9 : -4.9; }
      if (tMin === tZ) { dz = -dz; curZ = curZ > 0 ? 9.9 : -9.9; }

      remainingDist *= 0.8;
    } else {
      curX += remainingDist * dx; curZ += remainingDist * dz; curY = 0.1;
      let pFloor = new THREE.Vector3(curX, curY, curZ);

      let dist = lastPoint.distanceTo(pFloor);
      let arcMidY = (lastPoint.y + pFloor.y) / 2;
      arcMidY += (lastPoint.y < 0.2) ? Math.min(0.6, dist * 0.3) : Math.min(0.3, dist * 0.15);

      let mid = new THREE.Vector3((lastPoint.x + pFloor.x) / 2, arcMidY, (lastPoint.z + pFloor.z) / 2);
      segments.push({ start: lastPoint.clone(), mid: mid.clone(), end: pFloor.clone() });

      lastPoint = pFloor;
      remainingDist = 0;
    }
  }

  if (lastPoint.y > 0.15) {
    let fallbackX = Math.max(-4.95, Math.min(4.95, lastPoint.x + dx * 1.5));
    let fallbackZ = Math.max(-9.95, Math.min(9.95, lastPoint.z + dz * 1.5));
    let pFloor = new THREE.Vector3(fallbackX, 0.1, fallbackZ);

    let dist = lastPoint.distanceTo(pFloor);
    let mid = new THREE.Vector3((lastPoint.x + pFloor.x) / 2, lastPoint.y + Math.min(0.3, dist * 0.2), (lastPoint.z + pFloor.z) / 2);
    segments.push({ start: lastPoint, mid: mid, end: pFloor });
  }

  return segments;
}

const AnimatedBall = memo(function AnimatedBall({
  startPos,
  targetPos,
  schlagTyp,
  isAnimating,
  isNetCrash,
  isWallDirectCrash,
  flightTimeMs,
  isCaughtInAir,
  isCinematicMode,
  launchDelaySec = 0,
}: {
  startPos: THREE.Vector3;
  targetPos: THREE.Vector3 | null;
  schlagTyp: string;
  isAnimating: boolean;
  isNetCrash?: boolean;
  isWallDirectCrash?: boolean;
  flightTimeMs?: number;
  isCaughtInAir?: boolean;
  isCinematicMode?: boolean;
  launchDelaySec?: number;
}) {
  const ballRef = useRef<THREE.Mesh>(null);
  const distanceRef = useRef(0);
  const delayTimer = useRef(0);

  React.useEffect(() => {
    distanceRef.current = 0;
    delayTimer.current = 0;
  }, [startPos.x, startPos.z, targetPos?.x, targetPos?.z, isAnimating]);

  const { curves, lengths, totalLength, effectiveLength } = useMemo(() => {
    if (!targetPos) return { curves: [], lengths: [], totalLength: 0, effectiveLength: 0 };

    const { bogenHoehe, powerMultiplier } = getShotParameters(schlagTyp);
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
    }
    else if (isWallDirectCrash) {
      const targetZ = startPos.z > 0 ? -10 : 10;
      const zDist = targetZ - startPos.z;
      const targetZDist = targetPos.z - startPos.z;
      const fraction = targetZDist !== 0 ? Math.abs(zDist / targetZDist) : 1;

      let wallX = startPos.x + (targetPos.x - startPos.x) * fraction;
      wallX = Math.max(-5, Math.min(5, wallX));

      const hitHeight = sType.includes("LOB") ? 3.5 : 1.2;
      const pStart = new THREE.Vector3(startPos.x, 1.5, startPos.z);
      const pWall = new THREE.Vector3(wallX, hitHeight, targetZ);
      const pFloor = new THREE.Vector3(wallX, 0.1, targetZ > 0 ? 8.5 : -8.5);

      const mid1 = new THREE.Vector3((pStart.x + pWall.x) / 2, Math.max(hitHeight, bogenHoehe), (pStart.z + pWall.z) / 2);
      resultCurves.push(new THREE.QuadraticBezierCurve3(pStart, mid1, pWall));
      const mid2 = new THREE.Vector3((pWall.x + pFloor.x) / 2, hitHeight / 2, (pWall.z + pFloor.z) / 2);
      resultCurves.push(new THREE.QuadraticBezierCurve3(pWall, mid2, pFloor));
    }
    else {
      const pStart = new THREE.Vector3(startPos.x, 1.5, startPos.z);
      const finalTargetY = isCaughtInAir ? 1.2 : 0.1;
      const p1stBounce = new THREE.Vector3(targetPos.x, finalTargetY, targetPos.z);

      const midY = Math.max(pStart.y, p1stBounce.y) + bogenHoehe;
      const mid1 = new THREE.Vector3((pStart.x + p1stBounce.x) / 2, midY, (pStart.z + p1stBounce.z) / 2);
      resultCurves.push(new THREE.QuadraticBezierCurve3(pStart, mid1, p1stBounce));

      if (!isCaughtInAir) {
        let dx = p1stBounce.x - pStart.x;
        let dz = p1stBounce.z - pStart.z;
        const distStartBounce = Math.sqrt(dx * dx + dz * dz);

        if (distStartBounce > 0) { dx /= distStartBounce; dz /= distStartBounce; }

        let remainingDist = distStartBounce * powerMultiplier;
        if (remainingDist < 1.5) remainingDist = 1.5;
        if (sType.includes("SMASH")) remainingDist += 2.0;

        let curX = p1stBounce.x;
        let curZ = p1stBounce.z;
        let curY = 0.1;
        let lastPoint = p1stBounce.clone();

        let safeGuard = 0;

        while (remainingDist > 0.05 && safeGuard < 3) {
          safeGuard++;
          let tX = Infinity, tZ = Infinity;
          if (dx > 0.001) tX = (4.95 - curX) / dx;
          else if (dx < -0.001) tX = (-4.95 - curX) / dx;
          if (dz > 0.001) tZ = (9.95 - curZ) / dz;
          else if (dz < -0.001) tZ = (-9.95 - curZ) / dz;

          let tMin = Math.min(tX, tZ);

          if (tMin < remainingDist && tMin > 0.01) {
            curX += tMin * dx; curZ += tMin * dz;
            curY = Math.min(3.5, curY + tMin * (sType.includes("SMASH") ? 0.7 : 0.3));

            let pWall = new THREE.Vector3(curX, curY, curZ);

            let dist = lastPoint.distanceTo(pWall);
            let mid = new THREE.Vector3((lastPoint.x + pWall.x) / 2, Math.max(lastPoint.y, pWall.y) + Math.min(0.2, dist * 0.1), (lastPoint.z + pWall.z) / 2);

            resultCurves.push(new THREE.QuadraticBezierCurve3(lastPoint, mid, pWall));

            lastPoint = pWall;
            remainingDist -= tMin;

            if (tMin === tX) { dx = -dx; curX = curX > 0 ? 4.9 : -4.9; }
            if (tMin === tZ) { dz = -dz; curZ = curZ > 0 ? 9.9 : -9.9; }

            remainingDist *= 0.8;
          } else {
            curX += remainingDist * dx; curZ += remainingDist * dz; curY = 0.1;
            let pFloor = new THREE.Vector3(curX, curY, curZ);

            let dist = lastPoint.distanceTo(pFloor);
            let arcMidY = (lastPoint.y + pFloor.y) / 2;
            arcMidY += (lastPoint.y < 0.2) ? Math.min(0.6, dist * 0.3) : Math.min(0.3, dist * 0.15);

            let mid = new THREE.Vector3((lastPoint.x + pFloor.x) / 2, arcMidY, (lastPoint.z + pFloor.z) / 2);

            resultCurves.push(new THREE.QuadraticBezierCurve3(lastPoint, mid, pFloor));

            lastPoint = pFloor;
            remainingDist = 0;
          }
        }

        if (lastPoint.y > 0.15) {
          let fallbackX = Math.max(-4.95, Math.min(4.95, lastPoint.x + dx * 1.5));
          let fallbackZ = Math.max(-9.95, Math.min(9.95, lastPoint.z + dz * 1.5));
          let pFloor = new THREE.Vector3(fallbackX, 0.1, fallbackZ);

          let dist = lastPoint.distanceTo(pFloor);
          let mid = new THREE.Vector3((lastPoint.x + pFloor.x) / 2, lastPoint.y + Math.min(0.3, dist * 0.2), (lastPoint.z + pFloor.z) / 2);
          resultCurves.push(new THREE.QuadraticBezierCurve3(lastPoint, mid, pFloor));
        }
      }
    }

    const friction = [1.0, 0.65, 0.45, 0.35];
    let effectiveLen = 0;

    const lens = resultCurves.map((c, idx) => {
      const l = c.getLength();
      effectiveLen += l / friction[Math.min(idx, 3)];
      return l;
    });

    const tLen = lens.reduce((sum, val) => sum + val, 0);

    return { curves: resultCurves, lengths: lens, totalLength: tLen, effectiveLength: effectiveLen };
  }, [startPos.x, startPos.z, targetPos?.x, targetPos?.z, schlagTyp, isNetCrash, isWallDirectCrash, isCaughtInAir]);

  useFrame((_, delta) => {
    if (!ballRef.current) return;
    const safeDelta = Math.min(delta, 0.1);

    if (isAnimating && curves.length > 0 && effectiveLength > 0) {
      const effectiveDelay = isCinematicMode ? 1.3 : launchDelaySec;
      if (effectiveDelay > 0 && delayTimer.current < effectiveDelay) {
        delayTimer.current += safeDelta;
        ballRef.current.position.set(startPos.x, 1.5, startPos.z);
        return;
      }

      const rawBaseTime = (flightTimeMs || 5000) / 1000;
      const adjustedBaseTime = Math.max(0.8, rawBaseTime - (isCinematicMode ? 0 : launchDelaySec));
      const timeInSeconds = Math.max(adjustedBaseTime, curves.length * 0.52);
      const baseSpeed = effectiveLength / timeInSeconds;

      let traveledForIndex = 0;
      let currentCurveIndex = 0;
      for (let i = 0; i < curves.length; i++) {
        if (distanceRef.current <= traveledForIndex + lengths[i] || i === curves.length - 1) {
          currentCurveIndex = i;
          break;
        }
        traveledForIndex += lengths[i];
      }

      const standardFriction = [1.0, 0.65, 0.45, 0.35];
      let currentFriction = standardFriction[Math.min(currentCurveIndex, 3)];

      if (isCinematicMode) {
        if (currentCurveIndex >= 2) currentFriction = 0.20;
        else if (currentCurveIndex === 1) currentFriction = 0.40;
      }

      const currentSpeed = baseSpeed * currentFriction;

      distanceRef.current += currentSpeed * safeDelta;
      let currentDist = distanceRef.current;

      if (currentDist >= totalLength) {
        currentDist = totalLength;
      }

      let traveledForPos = 0;
      for (let i = 0; i < curves.length; i++) {
        const curveLen = lengths[i];
        if (currentDist <= traveledForPos + curveLen || i === curves.length - 1) {
          let t = curveLen === 0 ? 1 : (currentDist - traveledForPos) / curveLen;
          t = Math.max(0, Math.min(1, t));

          const position = curves[i].getPointAt(t);
          ballRef.current.position.copy(position);
          break;
        }
        traveledForPos += curveLen;
      }
    } else {
      distanceRef.current = 0;
      delayTimer.current = 0;
      ballRef.current.position.set(startPos.x, 1.5, startPos.z);
    }
  });

  return (
    <mesh ref={ballRef} position={[startPos.x, 1.5, startPos.z]}>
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
  modelUrl,
  partnerId,
  racketId = "racket_starter",
  baseRotationY = 0,
  idleAction = "idle",
  isIntroWalk = false,
  shotAction,
  shotTriggerKey = 0,
  moveDelaySec = 0,
  moveSpeedMps = COURT_RUN_SPEED_MPS,
  snapImmediate = false,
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
  modelUrl?: string;
  partnerId?: string | null;
  racketId?: string | null;
  baseRotationY?: number;
  idleAction?: "idle" | "relaxed";
  isIntroWalk?: boolean;
  shotAction?: PlayerAction | null;
  shotTriggerKey?: number;
  moveDelaySec?: number;
  moveSpeedMps?: number;
  snapImmediate?: boolean;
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

  // Zielposition synchron aktualisieren, damit useFrame keinen Frame lang gegen das alte Ziel prüft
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

  useFrame((_, delta) => {
    const group = groupRef.current;
    if (!group) return;

    const safeDelta = Math.min(delta, 0.1);
    const target = targetPosRef.current;
    const dx = target.x - group.position.x;
    const dz = target.z - group.position.z;
    const dist = Math.hypot(dx, dz);

    // Phase 1: Hitter bleibt bis nach Treffpunkt & sichtbarem Ausschwung am Schlagort stehen
    if (shotHoldTimerRef.current > 0) {
      shotHoldTimerRef.current = Math.max(0, shotHoldTimerRef.current - safeDelta);
      updateMoveMode("none");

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
      return;
    }

    // Phase 2: Nach Ausschwung sofort in die passende Lauf-Animation wechseln
    if (dist > 0.12 && activeShotRef.current) {
      activeShotRef.current = null;
      setActiveShot(null);
    }

    const movingNow = dist > 0.04;
    let desiredYaw = baseRotationY;

    if (movingNow) {
      hasNotifiedArrivalRef.current = false;

      let nextMode: MoveMode = "run";
      if (isIntroWalk) {
        nextMode = "walk";
        desiredYaw = Math.atan2(dx, dz);
      } else {
        // Eigene Team-Sicht: vorwärts Richtung Netz (+), rückwärts Richtung Glaswand (-)
        const forwardDist = baseRotationY === 0 ? dz : -dz;
        const rightDist = baseRotationY === 0 ? -dx : dx;
        const isRetreating =
          forwardDist < -0.25 && Math.abs(forwardDist) > Math.abs(rightDist) * 0.45;

        if (isRetreating) {
          // Seitwärts-Rückwärts absetzen (~73° vom Netz aufgedreht, Blick bleibt beim Ball)
          nextMode = rightDist >= -0.15 ? "retreat_right" : "retreat_left";
          desiredYaw =
            nextMode === "retreat_right" ? baseRotationY - 1.28 : baseRotationY + 1.28;
        } else {
          nextMode = "run";
          desiredYaw = Math.atan2(dx, dz);
        }
      }

      updateMoveMode(nextMode);

      const step = moveSpeedMps * safeDelta;
      if (dist <= step) {
        group.position.set(target.x, 0, target.z);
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
      group.position.set(target.x, 0, target.z);
      updateMoveMode("none");
      if (!snapImmediate && !hasNotifiedArrivalRef.current) {
        hasNotifiedArrivalRef.current = true;
        onArrivedAtTarget?.();
      }
    }

    if (modelYawRef.current) {
      const targetYaw = !activeShotRef.current && movingNow ? desiredYaw : baseRotationY;
      let diff = targetYaw - modelYawRef.current.rotation.y;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      modelYawRef.current.rotation.y += diff * Math.min(1, 12 * safeDelta);
    }
  });

  const currentAction: PlayerAction =
    activeShot || (moveMode !== "none" ? moveMode : idleAction);
  const actionSpeed = activeShot
    ? SHOT_ANIMATION_SPEED
    : moveMode === "walk"
    ? 1.0
    : RUN_ANIMATION_SPEED;

  const isInteractive = onClick && !disabled;

  let baseColor = "#ef4444";
  if (type === "DU") baseColor = "#a855f7";
  if (type === "PTNER") baseColor = "#06b6d4";

  const auraColor = useMemo(() => new THREE.Color(baseColor), [baseColor]);

  const modelKey = modelUrl || partnerId || "default";

  return (
    <group
      ref={groupRef}
      onClick={(e) => {
        if (isInteractive) { e.stopPropagation(); onClick(); }
      }}
      onPointerOver={(e) => { if (isInteractive) { e.stopPropagation(); document.body.style.cursor = 'pointer'; } }}
      onPointerOut={(e) => { if (isInteractive) { e.stopPropagation(); document.body.style.cursor = 'default'; } }}
    >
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
              onActionFinished={() => {
                activeShotRef.current = null;
                setActiveShot(null);
              }}
            />
          </Suspense>
        </PlayerModelErrorBoundary>
      </group>

      <mesh position={[0, 1.6, 0]}>
        <cylinderGeometry args={[0.45, 0.45, 3.2, 8]} />
        <meshBasicMaterial transparent opacity={0} depthWrite={false} />
      </mesh>

      {!hidePlayerLabels && (
        <Html position={[0, 2.55, 0]} center style={{ pointerEvents: 'none' }}>
          <div className={`px-1.5 py-[1px] rounded border flex items-center justify-center whitespace-nowrap shadow-sm backdrop-blur-sm transition-all ${isGlowing ? 'scale-105 opacity-100' : 'scale-100 opacity-85'} ${
            type === "DU" ? "bg-purple-950/65 border-purple-500/80 text-purple-100" :
            type === "PTNER" ? "bg-cyan-950/65 border-cyan-500/80 text-cyan-100" :
            "bg-red-950/65 border-red-500/80 text-red-100"
          }`}>
            <span className="text-[7.5px] sm:text-[8.5px] leading-tight font-extrabold tracking-wider uppercase max-w-[68px] truncate drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
              {label}
            </span>
          </div>
        </Html>
      )}

      {!hidePlayerLabels && isHitter && !disabled && (
        <Html position={[0, 3.15, 0]} center style={{ pointerEvents: 'none' }}>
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
  }
) {
  const currentUserName = props.playerName || props.userName || "DU";
  const { t } = useTranslation();

  // Ball im Intro erst einblenden, sobald der Aufschläger (hitterId) seine Startposition erreicht hat
  const [introBallReady, setIntroBallReady] = useState<boolean>(() => !props.isIntroLineup);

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

  // Schlag-Animation beim Übergang hasSubmitted: false -> true für den aktiven Hitter auslösen
  const prevSubmittedRef = useRef<boolean>(props.hasSubmitted);
  const [shotTrigger, setShotTrigger] = useState<{
    hitter: "you" | "partner" | "opp1" | "opp2" | null;
    action: PlayerAction | null;
    key: number;
  }>({ hitter: null, action: null, key: 0 });

  useEffect(() => {
    const wasSubmitted = prevSubmittedRef.current;
    prevSubmittedRef.current = props.hasSubmitted;

    if (!wasSubmitted && props.hasSubmitted) {
      const rawShot = props.positions.ball.type || props.previewShot || "DRIVE";
      const mappedAction = mapShotTypeToPlayerAction(rawShot);
      setShotTrigger((prev) => ({
        hitter: props.hitterId,
        action: mappedAction,
        key: prev.key + 1,
      }));
    } else if (!props.hasSubmitted) {
      setShotTrigger((prev) =>
        prev.action ? { ...prev, hitter: null, action: null } : prev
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
      if (oppsAtNet) {
        return runRow <= 2;
      } else {
        return runRow >= 3;
      }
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

  // --- 0. INTRO-AUFSTELLUNG AUF B4 & D4 (Seiten-treu, damit sich beim Zurücklaufen niemand kreuzt) ---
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

  // --- 2. GEGNER: Laufen dem Ball entgegen, außer der Punkt ist direkt entschieden (Winner/Fehler) ---
  const isPointDecided = Boolean(
    props.turnResult === "perfect" ||
    (props.turnResult && props.turnResult.startsWith("error"))
  );

  const hasExactOpponents =
    props.positions.opp1.startsWith("EXACT_") ||
    props.positions.opp2.startsWith("EXACT_");

  const isPlayerShotInFlight = Boolean(
    !hasExactOpponents &&
    !props.isAiActive &&
    props.hasSubmitted &&
    props.selectedZone &&
    !props.selectedZone.startsWith("EXACT_") &&
    !isPointDecided
  );

  const isAiPreparingReturn = Boolean(
    !hasExactOpponents &&
    props.phase === "ai_prepare" &&
    props.positions.ball.side === "right" &&
    props.positions.ball.type !== "PREPARE_SERVE" &&
    props.positions.ball.zone &&
    !props.positions.ball.zone.startsWith("EXACT_") &&
    !isPointDecided
  );

  const oppChaseZone = isPlayerShotInFlight
    ? props.selectedZone!
    : isAiPreparingReturn
    ? props.positions.ball.zone
    : null;

  const chasingOpp = oppChaseZone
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

  const activeBallTypeUpper = (props.positions.ball.type || "").toUpperCase();
  const currentShotImpactDelay = activeBallTypeUpper.includes("LOB")
    ? LOB_IMPACT_DELAY_SEC
    : SHOT_IMPACT_DELAY_SEC;

  const opp1MoveDelay = !props.isIntroActive && isPlayerShotInFlight && chasingOpp === "opp1" ? currentShotImpactDelay : 0;
  const opp2MoveDelay = !props.isIntroActive && isPlayerShotInFlight && chasingOpp === "opp2" ? currentShotImpactDelay : 0;
  const playerMoveSpeed = props.isIntroActive ? INTRO_WALK_SPEED_MPS : COURT_RUN_SPEED_MPS;
  const playerIdleAction: "idle" | "relaxed" = props.isIntroLineup ? "relaxed" : "idle";
  const showBall = props.hasSubmitted || (!props.isIntroLineup && introBallReady);

  const youPos = useMemo(() => getZoneCenter3D("left", activeYouZone), [activeYouZone]);
  const partnerPos = useMemo(() => getZoneCenter3D("left", activePartnerZone), [activePartnerZone]);
  const opp1Pos = useMemo(() => getZoneCenter3D("right", activeOpp1Zone), [activeOpp1Zone]);
  const opp2Pos = useMemo(() => getZoneCenter3D("right", activeOpp2Zone), [activeOpp2Zone]);

  return (
    <group name="TacticalData">
      <Text position={[0, 0.03, 11]} rotation={[-Math.PI / 2, 0, 0]} fontSize={0.8} color="rgba(255,255,255,0.2)" letterSpacing={0.2} anchorX="center" anchorY="middle" fontWeight="bold">
        {t("court_your_side")}
      </Text>
      <Text position={[0, 0.03, -11]} rotation={[-Math.PI / 2, 0, Math.PI]} fontSize={0.8} color="rgba(255,255,255,0.2)" letterSpacing={0.2} anchorX="center" anchorY="middle" fontWeight="bold">
        {t("court_opp_side")}
      </Text>

      {allZoneIds.map((zoneId) => {
        const posLeft = getZoneCenter3D("left", zoneId);

        const isSelectedYou = !isLocked && props.selectedLaufZone === zoneId;
        const isSelectedPartner = !isLocked && props.selectedPartnerZone === zoneId;

        const isSelectedLeftAfterSubmit = isLocked && (props.selectedLaufZone === zoneId || props.selectedPartnerZone === zoneId);
        const isPerfectLeft = props.profiMode && isLocked && props.perfectLaufZone === zoneId;
        const isAcceptableLeft = props.profiMode && isLocked && (props.acceptableLaufZones || []).includes(zoneId);
        const isWrongLeft = props.profiMode && isLocked && isSelectedLeftAfterSubmit && !isPerfectLeft && !isAcceptableLeft;

        let colorLeft = "transparent"; let emissiveLeft = 0; let opLeft = 0;
        if (!isLocked) {
          if (isSelectedYou) { colorLeft = "#a855f7"; emissiveLeft = 2; opLeft = 0.25; }
          if (isSelectedPartner) { colorLeft = "#06b6d4"; emissiveLeft = 2; opLeft = 0.25; }
          if (isSelectedYou && isSelectedPartner) colorLeft = props.activeChar === "you" ? "#a855f7" : "#06b6d4";
        } else if (props.profiMode) {
          if (isPerfectLeft) { colorLeft = "#34d399"; emissiveLeft = 3; opLeft = 0.3; }
          else if (isAcceptableLeft) { colorLeft = "#f97316"; emissiveLeft = 2; opLeft = 0.3; }
          else if (isWrongLeft) { colorLeft = "#ef4444"; emissiveLeft = 3; opLeft = 0.3; }
        }

        const posRight = getZoneCenter3D("right", zoneId);
        const isSelectedRight = !props.isAiActive && props.selectedZone === zoneId;
        const isBestRight = !props.isAiActive && isLocked && props.bestZones.includes(zoneId);
        const isAcceptableRight = !props.isAiActive && isLocked && (props.acceptableZones || []).includes(zoneId);
        const isWrongRight = !props.isAiActive && isLocked && isSelectedRight && !isBestRight && !isAcceptableRight;

        let colorRight = "transparent"; let emissiveRight = 0; let opRight = 0;
        if (!isLocked && isSelectedRight) { colorRight = "#34d399"; emissiveRight = 2; opRight = 0.2; }
        else if (isLocked) {
          if (isBestRight) { colorRight = "#34d399"; emissiveRight = 3; opRight = 0.3; }
          else if (isAcceptableRight) { colorRight = "#f97316"; emissiveRight = 2; opRight = 0.3; }
          else if (isWrongRight) { colorRight = "#ef4444"; emissiveRight = 3; opRight = 0.3; }
        }

        const defaultEdgeColor = "#6dcefc";

        return (
          <React.Fragment key={`zones-${zoneId}`}>
            <group position={[posLeft.x, posLeft.y, posLeft.z]}>
              <Plane args={[1.95, 1.95]} rotation={[-Math.PI / 2, 0, 0]}
                onClick={(e) => { e.stopPropagation(); if (!isLocked && props.onLaufZoneClick) props.onLaufZoneClick(zoneId); }}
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
              <Plane args={[1.95, 1.95]} rotation={[-Math.PI / 2, 0, 0]}
                onClick={(e) => { e.stopPropagation(); if (props.level !== "Schlag" && !props.hasSubmitted && props.activeChar === props.hitterId) props.onZoneClick(zoneId); }}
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

      {/* Eigener Spieler ("Ich"): gewählter Kleiderschrank-Skin + ausgerüsteter Shop-Schläger */}
      <Real3DPlayer
        modelUrl={equippedSkinAsset.url}
        racketId={equippedRacketId}
        baseRotationY={Math.PI}
        position={youPos}
        type="DU"
        label={getPlayerDisplayLabel("you")}
        isGlowing={!props.isIntroActive && props.activeChar === "you"}
        isHitter={!props.isIntroActive && props.hitterId === "you"}
        idleAction={playerIdleAction}
        isIntroWalk={Boolean(props.isIntroActive)}
        shotAction={shotTrigger.hitter === "you" ? shotTrigger.action : null}
        shotTriggerKey={shotTrigger.hitter === "you" ? shotTrigger.key : 0}
        moveSpeedMps={playerMoveSpeed}
        snapImmediate={Boolean(props.isIntroLineup)}
        onArrivedAtTarget={props.hitterId === "you" ? handleHitterArrived : undefined}
        onClick={() => props.onPlayerClick && props.onPlayerClick("you")}
        disabled={isLocked || Boolean(props.isIntroActive)}
        hidePlayerLabels={props.hidePlayerLabels}
      />

      {/* KI-Partner: dynamisch aus loadout.ts (Leo / Diego / Sergio / Mateo / Lucas) */}
      <Real3DPlayer
        partnerId={equippedPartnerId}
        racketId="racket_starter"
        baseRotationY={Math.PI}
        position={partnerPos}
        type="PTNER"
        label={getPlayerDisplayLabel("partner")}
        isGlowing={!props.isIntroActive && props.activeChar === "partner"}
        isHitter={!props.isIntroActive && props.hitterId === "partner"}
        idleAction={playerIdleAction}
        isIntroWalk={Boolean(props.isIntroActive)}
        shotAction={shotTrigger.hitter === "partner" ? shotTrigger.action : null}
        shotTriggerKey={shotTrigger.hitter === "partner" ? shotTrigger.key : 0}
        moveSpeedMps={playerMoveSpeed}
        snapImmediate={Boolean(props.isIntroLineup)}
        onArrivedAtTarget={props.hitterId === "partner" ? handleHitterArrived : undefined}
        onClick={() => props.onPlayerClick && props.onPlayerClick("partner")}
        disabled={isLocked || Boolean(props.isIntroActive)}
        hidePlayerLabels={props.hidePlayerLabels}
      />

      {/* Gegner 1: meshy_opp1.glb */}
      <Real3DPlayer
        modelUrl={OPP1_MODEL_URL}
        racketId="racket_starter"
        baseRotationY={0}
        position={opp1Pos}
        type="GEG1"
        label={getPlayerDisplayLabel("opp1")}
        isGlowing={!props.isIntroActive && props.activeChar === "opp1"}
        isHitter={!props.isIntroActive && props.hitterId === "opp1"}
        idleAction={playerIdleAction}
        isIntroWalk={Boolean(props.isIntroActive)}
        shotAction={shotTrigger.hitter === "opp1" ? shotTrigger.action : null}
        shotTriggerKey={shotTrigger.hitter === "opp1" ? shotTrigger.key : 0}
        moveDelaySec={opp1MoveDelay}
        moveSpeedMps={playerMoveSpeed}
        snapImmediate={Boolean(props.isIntroLineup)}
        onArrivedAtTarget={props.hitterId === "opp1" ? handleHitterArrived : undefined}
        hidePlayerLabels={props.hidePlayerLabels}
      />

      {/* Gegner 2: meshy_opp2.glb */}
      <Real3DPlayer
        modelUrl={OPP2_MODEL_URL}
        racketId="racket_starter"
        baseRotationY={0}
        position={opp2Pos}
        type="GEG2"
        label={getPlayerDisplayLabel("opp2")}
        isGlowing={!props.isIntroActive && props.activeChar === "opp2"}
        isHitter={!props.isIntroActive && props.hitterId === "opp2"}
        idleAction={playerIdleAction}
        isIntroWalk={Boolean(props.isIntroActive)}
        shotAction={shotTrigger.hitter === "opp2" ? shotTrigger.action : null}
        shotTriggerKey={shotTrigger.hitter === "opp2" ? shotTrigger.key : 0}
        moveDelaySec={opp2MoveDelay}
        moveSpeedMps={playerMoveSpeed}
        snapImmediate={Boolean(props.isIntroLineup)}
        onArrivedAtTarget={props.hitterId === "opp2" ? handleHitterArrived : undefined}
        hidePlayerLabels={props.hidePlayerLabels}
      />

      {showBall && (() => {
        const startSide = props.positions.ball.side || "left";
        const targetSide = startSide === "left" ? "right" : "left";

        const ballPos = getFrontPos3D(startSide, props.positions.ball.zone);
        let ballTargetPos = null;
        let isAnimating = false;

        if (props.hasSubmitted && props.selectedZone) {
          ballTargetPos = getZoneCenter3D(targetSide, props.selectedZone);
          isAnimating = true;
        }

        return (
          <AnimatedBall
            startPos={ballPos}
            targetPos={ballTargetPos}
            schlagTyp={props.positions.ball.type || "Schlag"}
            isAnimating={isAnimating}
            isNetCrash={props.turnResult === "error_net"}
            isWallDirectCrash={props.turnResult === "error_wall_direct"}
            flightTimeMs={props.timerDuration}
            isCaughtInAir={false}
            isCinematicMode={props.isCinematicMode}
            launchDelaySec={currentShotImpactDelay}
          />
        );
      })()}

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

        return <QuadraticBezierLine start={[fromPos.x, 0.2, fromPos.z]} end={[targetPos.x, 0.2, targetPos.z]} mid={[midPoint.x, 0.1, midPoint.z]} color={lineColor} lineWidth={4} dashed dashScale={5} />;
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

        return <QuadraticBezierLine start={[fromPos.x, 0.2, fromPos.z]} end={[targetPos.x, 0.2, targetPos.z]} mid={[midPoint.x, 0.1, midPoint.z]} color={lineColor} lineWidth={4} dashed dashScale={5} />;
      })()}

      {(() => {
        const targetZoneId = (isLocked && props.bestZones && props.bestZones.length > 0)
          ? props.bestZones[0]
          : props.selectedZone;

        if (!targetZoneId) return null;

        const startSide = props.positions.ball.side || "left";
        const targetSide = startSide === "left" ? "right" : "left";

        const startZoneId = props.positions.ball.zone;
        const startPos = getFrontPos3D(startSide, startZoneId);
        const targetPos = getZoneCenter3D(targetSide, targetZoneId);

        const sType = props.previewShot || props.positions.ball.type || "Drive";
        const { defaultColor } = getShotParameters(sType);

        let lineColor = defaultColor;

        if (props.profiMode) {
          lineColor = "rgba(255, 255, 255, 0.6)";
        } else {
          const hitFromZoneId = isLocked
            ? (props.positions.ball.zone || props.positions[props.hitterId] || props.positions.you)
            : (props.positions[props.hitterId] || props.positions.you);

          const hRow = parseInt(hitFromZoneId[1]);
          const tCol = targetZoneId[0];
          const tRow = parseInt(targetZoneId[1]);
          const upperSType = sType.toUpperCase();

          const o1Row = parseInt(props.positions.opp1[1]);
          const o2Row = parseInt(props.positions.opp2[1]);
          const oppsAtNet = o1Row >= 3 || o2Row >= 3;

          if (["VOLLEY", "BLOCK", "SMASH"].includes(upperSType) && hRow <= 2) {
            lineColor = "#ef4444";
          }
          else if (["BANDEJA", "VIBORA"].includes(upperSType) && hRow <= 1) {
            lineColor = "#ef4444";
          }
          else if (["BANDEJA", "VIBORA"].includes(upperSType) && hRow >= 4) {
            lineColor = "#ef4444";
          }
          else if (upperSType === "BAJADA" && hRow >= 3) {
            lineColor = "#ef4444";
          }
          else if (upperSType === "DRIVE" && hRow >= 4) {
            lineColor = "#ef4444";
          }
          else {
            switch (upperSType) {
              case "AUFSCHLAG": {
                const isCross = (["A", "B"].includes(hitFromZoneId[0]) && ["C", "D", "E"].includes(tCol)) ||
                  (["D", "E"].includes(hitFromZoneId[0]) && ["A", "B", "C"].includes(tCol));
                if (!isCross || (tRow !== 2 && tRow !== 3)) {
                  lineColor = "#ef4444";
                } else if (tRow === 2 || ["A", "C", "E"].includes(tCol)) {
                  lineColor = "#f97316";
                } else {
                  lineColor = "#34d399";
                }
                break;
              }

              case "DRIVE":
                if (tRow >= 4 && oppsAtNet) {
                  lineColor = "#ef4444";
                } else {
                  lineColor = "#34d399";
                }
                break;

              case "VOLLEY":
                if (tRow >= 4) {
                  lineColor = oppsAtNet ? "#ef4444" : "#34d399";
                } else {
                  lineColor = "#34d399";
                }
                break;

              case "BLOCK":
                if (tRow <= 1) {
                  lineColor = "#ef4444";
                } else {
                  lineColor = "#34d399";
                }
                break;

              case "LOB":
                if (tRow >= 3) {
                  lineColor = "#ef4444";
                } else if (oppsAtNet) {
                  lineColor = "#34d399";
                } else {
                  lineColor = "#f97316";
                }
                break;

              case "CHIQUITA":
                if (tRow <= 3) {
                  lineColor = "#ef4444";
                } else if (hRow >= 4) {
                  lineColor = oppsAtNet ? "#ef4444" : "#34d399";
                } else if (oppsAtNet) {
                  lineColor = "#34d399";
                } else {
                  lineColor = "#f97316";
                }
                break;

              case "BAJADA":
                if (tRow >= 3) {
                  lineColor = "#ef4444";
                } else if (oppsAtNet) {
                  lineColor = "#f97316";
                } else {
                  lineColor = "#34d399";
                }
                break;

              case "BANDEJA":
                if (tRow >= 4) {
                  lineColor = "#ef4444";
                } else {
                  lineColor = "#34d399";
                }
                break;

              case "VIBORA":
                if (tRow >= 3) {
                  lineColor = "#ef4444";
                } else if (tCol === "C") {
                  lineColor = "#f97316";
                } else {
                  lineColor = "#34d399";
                }
                break;

              case "SMASH":
                if (tRow >= 4) {
                  lineColor = "#ef4444";
                } else {
                  lineColor = "#34d399";
                }
                break;
            }
          }
        }

        const segments = calculatePreviewTrajectory(startPos, targetPos, sType);

        return (
          <group key={`preview-${startPos.x}-${targetPos.x}-${sType}-${lineColor}`}>
            {segments.map((seg, idx) => (
              <QuadraticBezierLine
                key={`seg-${idx}`}
                start={[seg.start.x, seg.start.y, seg.start.z]}
                end={[seg.end.x, seg.end.y, seg.end.z]}
                mid={[seg.mid.x, seg.mid.y, seg.mid.z]}
                color={lineColor}
                lineWidth={props.previewShot ? (idx === 0 ? 4 : 2) : 2}
                dashed
                dashScale={props.previewShot ? 15 : 5}
                transparent={true}
                opacity={idx === 0 ? 1 : 0.4}
              />
            ))}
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
