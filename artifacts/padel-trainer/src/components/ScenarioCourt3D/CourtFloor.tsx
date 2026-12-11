import React, { useRef, useEffect, useMemo, useState } from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber";
import { useGLTF, Text } from "@react-three/drei";

import { AiProfile } from "../../engine/AiProfiles";
import { useTranslation, formatShotName, AppLanguage } from "../../lib/i18n";

// Standard-Positionen der 4 Flutlicht-Masten als Fallback (falls Arena keine separaten Lampen-Meshes hat)
const DEFAULT_FLOODLIGHT_POSITIONS: [number, number, number][] = [
  [-5.35, 6.1, -8.8],
  [5.35, 6.1, -8.8],
  [-5.35, 6.1, 8.8],
  [5.35, 6.1, 8.8],
];

// =========================================================
// HILFSFUNKTION: Schwache / Ältere Geräte erkennen
// =========================================================
const detectLowEndDevice = (): boolean => {
  try {
    const manualSetting = localStorage.getItem("tacpadel_low_perf");
    if (manualSetting === "true") return true;
    if (manualSetting === "false") return false;

    const nav = navigator as any;
    if (nav.deviceMemory && nav.deviceMemory <= 4) return true;
    if (nav.hardwareConcurrency && nav.hardwareConcurrency <= 4) return true;
  } catch (e) {}
  return false;
};

// --- LEICHTGEWICHTIGES FLUTLICHT-RIG (4 VOLUMETRISCHE KEGEL + 2 ECO-GESCHÜTZTE COURT-LICHTER) ---
const StadiumFloodlights = React.memo(function StadiumFloodlights({
  positions,
  lowQuality,
}: {
  positions: [number, number, number][];
  lowQuality: boolean;
}) {
  const coneGeo = useMemo(() => {
    const geo = new THREE.ConeGeometry(1, 1, 20, 1, true);
    // Spitze auf (0, 0, 0), offene Basis auf (0, -1, 0)
    geo.translate(0, -0.5, 0);
    return geo;
  }, []);

  const beamMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.FrontSide,
        toneMapped: true,
        uniforms: {
          uColor: { value: new THREE.Color("#dbeafe") },
          uOpacity: { value: lowQuality ? 0.08 : 0.14 },
        },
        vertexShader: `
          varying vec2 vUv;
          varying vec3 vNormalView;
          varying vec3 vViewPos;
          void main() {
            vUv = uv;
            vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
            vViewPos = -mvPosition.xyz;
            vNormalView = normalize(normalMatrix * normal);
            gl_Position = projectionMatrix * mvPosition;
          }
        `,
        fragmentShader: `
          varying vec2 vUv;
          varying vec3 vNormalView;
          varying vec3 vViewPos;
          uniform vec3 uColor;
          uniform float uOpacity;
          void main() {
            float verticalFade = pow(clamp(vUv.y, 0.0, 1.0), 1.85) * smoothstep(1.0, 0.86, vUv.y);
            float facing = abs(dot(normalize(vNormalView), normalize(vViewPos)));
            float edgeFade = pow(facing, 1.65);
            float alpha = verticalFade * edgeFade * uOpacity;
            gl_FragColor = vec4(uColor, alpha);
          }
        `,
      }),
    [lowQuality]
  );

  useEffect(() => {
    return () => {
      coneGeo.dispose();
      beamMaterial.dispose();
    };
  }, [coneGeo, beamMaterial]);

  const beams = useMemo(() => {
    const downAxis = new THREE.Vector3(0, -1, 0);

    return positions.map((pos, idx) => {
      const origin = new THREE.Vector3(pos[0], pos[1], pos[2]);
      // Zielt schräg nach innen auf das jeweilige Court-Viertel
      const target = new THREE.Vector3(pos[0] * 0.22, 0.0, pos[2] * 0.45);
      const dir = target.clone().sub(origin);
      const dist = dir.length();
      dir.normalize();

      const quat = new THREE.Quaternion().setFromUnitVectors(downAxis, dir);
      const length = Math.min(8.4, dist * 0.92);
      const radius = Math.max(2.6, length * 0.42);

      return { key: `beam-${idx}`, pos, quat, length, radius };
    });
  }, [positions]);

  return (
    <group name="StadiumFloodlights">
      {/* 4 weiche Lichtkegel direkt unter den Strahlern (kein Bloom-Nebel) */}
      {beams.map((beam) => (
        <mesh
          key={beam.key}
          position={beam.pos}
          quaternion={beam.quat}
          scale={[beam.radius, beam.length, beam.radius]}
          geometry={coneGeo}
          material={beamMaterial}
          raycast={() => null}
        />
      ))}

      {/* 2 seitliche Flutlicht-Quellen für knackige Glanzlichter auf Court & Spielern (im Eco-Modus aus) */}
      {!lowQuality && (
        <>
          <pointLight
            position={[-5.2, 6.6, 0]}
            color="#f0f7ff"
            intensity={6.5}
            distance={24}
            decay={1}
          />
          <pointLight
            position={[5.2, 6.6, 0]}
            color="#f0f7ff"
            intensity={6.5}
            distance={24}
            decay={1}
          />
        </>
      )}
    </group>
  );
});

// --- Die offiziellen weißen Padel-Linien als 3D-Objekte (Geometrie & Material geteilt) ---
const OfficialCourtLines = React.memo(function OfficialCourtLines() {
  const thickness = 0.05;
  const height = 0.025;

  const lineMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: "#ffffff",
        emissive: "#ffffff",
        emissiveIntensity: 1.25,
      }),
    []
  );

  return (
    <group position={[0, height, 0]}>
      {/* Außenlinien */}
      <mesh position={[0, 0, 9.975]} material={lineMaterial}>
        <boxGeometry args={[10, thickness, thickness]} />
      </mesh>
      <mesh position={[0, 0, -9.975]} material={lineMaterial}>
        <boxGeometry args={[10, thickness, thickness]} />
      </mesh>
      <mesh position={[4.975, 0, 0]} material={lineMaterial}>
        <boxGeometry args={[thickness, thickness, 20]} />
      </mesh>
      <mesh position={[-4.975, 0, 0]} material={lineMaterial}>
        <boxGeometry args={[thickness, thickness, 20]} />
      </mesh>

      {/* Aufschlaglinien */}
      <mesh position={[0, 0, 6.95]} material={lineMaterial}>
        <boxGeometry args={[10, thickness, thickness]} />
      </mesh>
      <mesh position={[0, 0, -6.95]} material={lineMaterial}>
        <boxGeometry args={[10, thickness, thickness]} />
      </mesh>

      {/* Mittellinie */}
      <mesh position={[0, 0, 0]} material={lineMaterial}>
        <boxGeometry args={[thickness, thickness, 13.9]} />
      </mesh>
    </group>
  );
});

// --- DER OVALE, DREHENDE HOLOGRAMM-BANNER ---
const HologramBanner = React.memo(function HologramBanner({ lowQuality }: { lowQuality: boolean }) {
  const groupRef = useRef<THREE.Group>(null);

  useFrame((_, delta) => {
    if (groupRef.current) {
      groupRef.current.rotation.y += Math.min(delta, 0.1) * 0.15;
    }
  });

  const radius = 14;
  const textCount = lowQuality ? 4 : 6;

  return (
    <group position={[0, 9, 5]} rotation={[0, 0, 0]} scale={[1.1, 1, 1.3]}>
      <group ref={groupRef}>
        <mesh>
          <cylinderGeometry args={[radius, radius, 1.5, lowQuality ? 32 : 64, 1, true]} />
          <meshStandardMaterial
            color="#00f0ff"
            emissive="#00f0ff"
            emissiveIntensity={0.2}
            transparent
            opacity={0.06}
            side={THREE.DoubleSide}
            depthWrite={false}
          />
        </mesh>

        {Array.from({ length: textCount }).map((_, i) => {
          const angle = (i / textCount) * Math.PI * 2;
          const x = Math.sin(angle) * radius;
          const z = Math.cos(angle) * radius;

          return (
            <group key={i} position={[x, 0, z]} rotation={[0, angle + Math.PI, 0]}>
              <Text
                position={[-0.05, 0, 0]}
                anchorX="right"
                fontSize={1.2}
                fontWeight="bold"
                letterSpacing={0.1}
                fillOpacity={0}
                strokeWidth={0.04}
                strokeColor="#00f0ff"
                material-toneMapped={false}
              >
                TAC
              </Text>
              <Text
                position={[0.05, 0, 0]}
                anchorX="left"
                fontSize={1.2}
                fontWeight="bold"
                letterSpacing={0.1}
                fillOpacity={0}
                strokeWidth={0.04}
                strokeColor="#f97316"
                material-toneMapped={false}
              >
                PADEL
              </Text>
            </group>
          );
        })}
      </group>
    </group>
  );
});

// --- DIE SCHWEBENDEN TRIBÜNEN-BANNER (Mit Team-Name) ---
const TribuneBanners = React.memo(function TribuneBanners({
  userTeamName = "TEAM",
  aiTeamName = "TEAM AI",
}: {
  userTeamName?: string;
  aiTeamName?: string;
}) {
  const leftRef = useRef<THREE.Group>(null);
  const rightRef = useRef<THREE.Group>(null);

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    if (leftRef.current) leftRef.current.position.y = 4 + Math.sin(t * 2) * 0.1;
    if (rightRef.current) rightRef.current.position.y = 4 + Math.sin(t * 2 + Math.PI) * 0.1;
  });

  return (
    <group>
      {/* LINKES BANNER (DEIN TEAM-NAME) */}
      <group ref={leftRef} position={[-14, 5.5, 2]} rotation={[0, Math.PI / 2, 0]}>
        <Text
          fontSize={1.2}
          fontWeight="bold"
          letterSpacing={0.1}
          fillOpacity={0}
          strokeWidth={0.03}
          strokeColor="#f97316"
          material-toneMapped={false}
        >
          {userTeamName.toUpperCase()}
        </Text>
      </group>

      {/* RECHTES BANNER (GEGNER TEAM) */}
      <group ref={rightRef} position={[14, 5.5, 2]} rotation={[0, -Math.PI / 2, 0]}>
        <Text
          fontSize={1.2}
          fontWeight="bold"
          letterSpacing={0.1}
          fillOpacity={0}
          strokeWidth={0.03}
          strokeColor="#00f0ff"
          material-toneMapped={false}
        >
          {aiTeamName.toUpperCase()}
        </Text>
      </group>
    </group>
  );
});

// --- HOCHOPTIMIERTE 3D-MEEPLE-ZUSCHAUER ---
function SpectatorCrowd({
  playerScore,
  aiScore,
  lowQuality,
}: {
  playerScore: number | string;
  aiScore: number | string;
  lowQuality: boolean;
}) {
  const count = lowQuality ? 180 : 450;

  const headRef = useRef<THREE.InstancedMesh>(null);
  const torsoRef = useRef<THREE.InstancedMesh>(null);
  const lArmRef = useRef<THREE.InstancedMesh>(null);
  const rArmRef = useRef<THREE.InstancedMesh>(null);
  const lLegRef = useRef<THREE.InstancedMesh>(null);
  const rLegRef = useRef<THREE.InstancedMesh>(null);

  const cheerIntensity = useRef(2.5);
  const prevPlayerScore = useRef(playerScore);
  const prevAiScore = useRef(aiScore);
  const staticPlacedRef = useRef(false);

  useEffect(() => {
    if (playerScore !== prevPlayerScore.current || aiScore !== prevAiScore.current) {
      cheerIntensity.current = 1.5;
      prevPlayerScore.current = playerScore;
      prevAiScore.current = aiScore;
    }
  }, [playerScore, aiScore]);

  const crowdData = useMemo(() => {
    const data = [];
    const rowsCount = 4.5;
    const startOffset = 11.6;
    const stepDepth = 0.6;
    const startY = -0.6;
    const stepY = 0.3;
    const fansPerStand = count / 3;
    const tempObj = new THREE.Object3D();

    for (let i = 0; i < count; i++) {
      const rowIndex = Math.floor(Math.random() * rowsCount);
      const exactY = startY + rowIndex * stepY;
      const y = exactY + 0.6 + Math.random() * 0.15;

      let x,
        z,
        baseColor,
        isBackStand = false;

      if (i < fansPerStand) {
        const exactX = startOffset + rowIndex * stepDepth;
        x = -(exactX + (Math.random() - 0.5) * 0.2);
        z = -6.5 + Math.random() * 16;
        baseColor = "#f97316";
      } else if (i < fansPerStand * 2) {
        const exactX = startOffset + rowIndex * stepDepth;
        x = exactX + (Math.random() - 0.5) * 0.2;
        z = -6.5 + Math.random() * 16;
        baseColor = "#00f0ff";
      } else {
        const startOffsetBack = 18.3;
        const exactZ = startOffsetBack + rowIndex * stepDepth;
        z = exactZ + (Math.random() - 0.5) * 0.2;
        x = -8.5 + Math.random() * 16;
        baseColor = Math.random() > 0.5 ? "#f97316" : "#00f0ff";
        isBackStand = true;
      }

      const scale = 0.8 + Math.random() * 0.2;
      const randomYaw = (Math.random() - 0.5) * 0.4;

      tempObj.position.set(x, y, z);
      if (isBackStand) {
        tempObj.lookAt(x, y, 0);
      } else {
        tempObj.lookAt(0, y, z);
      }
      const finalRotY = tempObj.rotation.y + randomYaw;

      data.push({ x, y, z, scale, finalRotY, baseColor });
    }
    return data;
  }, [count]);

  const dummyParts = useMemo(() => {
    const group = new THREE.Group();
    const head = new THREE.Object3D();
    head.position.set(0, 0.55, 0);
    const torso = new THREE.Object3D();
    torso.position.set(0, 0.1, 0);
    const lArm = new THREE.Object3D();
    lArm.position.set(-0.22, 0.05, 0);
    const rArm = new THREE.Object3D();
    rArm.position.set(0.22, 0.05, 0);
    const lLeg = new THREE.Object3D();
    lLeg.position.set(-0.08, -0.35, 0);
    const rLeg = new THREE.Object3D();
    rLeg.position.set(0.08, -0.35, 0);
    group.add(head, torso, lArm, rArm, lLeg, rLeg);
    return { group, head, torso, lArm, rArm, lLeg, rLeg };
  }, []);

  useEffect(() => {
    const refs = [headRef, torsoRef, lArmRef, rArmRef, lLegRef, rLegRef];
    if (refs.some((ref) => !ref.current)) return;

    const color = new THREE.Color();
    for (let i = 0; i < count; i++) {
      color.set(crowdData[i].baseColor).multiplyScalar(0.4 + Math.random() * 0.6);
      refs.forEach((ref) => ref.current!.setColorAt(i, color));
    }
    refs.forEach((ref) => {
      if (ref.current!.instanceColor) ref.current!.instanceColor.needsUpdate = true;
    });
    staticPlacedRef.current = false;
  }, [crowdData, count]);

  useFrame((state, delta) => {
    if (
      !headRef.current ||
      !torsoRef.current ||
      !lArmRef.current ||
      !rArmRef.current ||
      !lLegRef.current ||
      !rLegRef.current
    )
      return;

    if (lowQuality && cheerIntensity.current === 0 && staticPlacedRef.current) {
      return;
    }

    const safeDelta = Math.min(delta, 0.1);
    if (cheerIntensity.current > 0.01) {
      cheerIntensity.current -= safeDelta * 0.3;
    } else {
      cheerIntensity.current = 0;
      staticPlacedRef.current = true;
    }

    const t = state.clock.elapsedTime;
    const isCheering = cheerIntensity.current > 0;
    const cheerFactor = Math.min(1, cheerIntensity.current);
    const { group, head, torso, lArm, rArm, lLeg, rLeg } = dummyParts;

    for (let i = 0; i < count; i++) {
      const data = crowdData[i];
      const idle = lowQuality ? 0 : Math.sin(t * 2 + i) * 0.02;
      const jump = isCheering ? Math.max(0, Math.sin(t * 15 + i)) * 0.25 * cheerFactor : 0;

      group.position.set(data.x, data.y + idle + jump, data.z);
      group.rotation.set(0, data.finalRotY, 0);
      group.scale.setScalar(data.scale);

      const armRaise = isCheering
        ? (Math.sin(t * 12 + i) * 0.5 + 0.5) * Math.PI * 0.8 * cheerFactor
        : 0;

      lArm.rotation.x = -armRaise;
      rArm.rotation.x = -armRaise;
      lArm.rotation.z = armRaise * 0.15;
      rArm.rotation.z = -armRaise * 0.15;

      group.updateMatrixWorld(true);

      headRef.current.setMatrixAt(i, head.matrixWorld);
      torsoRef.current.setMatrixAt(i, torso.matrixWorld);
      lArmRef.current.setMatrixAt(i, lArm.matrixWorld);
      rArmRef.current.setMatrixAt(i, rArm.matrixWorld);
      lLegRef.current.setMatrixAt(i, lLeg.matrixWorld);
      rLegRef.current.setMatrixAt(i, rLeg.matrixWorld);
    }

    headRef.current.instanceMatrix.needsUpdate = true;
    torsoRef.current.instanceMatrix.needsUpdate = true;
    lArmRef.current.instanceMatrix.needsUpdate = true;
    rArmRef.current.instanceMatrix.needsUpdate = true;
    lLegRef.current.instanceMatrix.needsUpdate = true;
    rLegRef.current.instanceMatrix.needsUpdate = true;
  });

  const sphereSegs = lowQuality ? 8 : 12;
  const capSegs = lowQuality ? 4 : 8;

  return (
    <group>
      <instancedMesh ref={headRef} args={[undefined, undefined, count]} frustumCulled={false}>
        <sphereGeometry args={[0.15, sphereSegs, sphereSegs]} />
        <meshStandardMaterial transparent opacity={0.8} toneMapped={false} />
      </instancedMesh>
      <instancedMesh ref={torsoRef} args={[undefined, undefined, count]} frustumCulled={false}>
        <capsuleGeometry args={[0.12, 0.3, 2, capSegs]} />
        <meshStandardMaterial transparent opacity={0.8} toneMapped={false} />
      </instancedMesh>
      <instancedMesh ref={lArmRef} args={[undefined, undefined, count]} frustumCulled={false}>
        <capsuleGeometry args={[0.06, 0.25, 2, capSegs]} />
        <meshStandardMaterial transparent opacity={0.8} toneMapped={false} />
      </instancedMesh>
      <instancedMesh ref={rArmRef} args={[undefined, undefined, count]} frustumCulled={false}>
        <capsuleGeometry args={[0.06, 0.25, 2, capSegs]} />
        <meshStandardMaterial transparent opacity={0.8} toneMapped={false} />
      </instancedMesh>
      <instancedMesh ref={lLegRef} args={[undefined, undefined, count]} frustumCulled={false}>
        <capsuleGeometry args={[0.06, 0.25, 2, capSegs]} />
        <meshStandardMaterial transparent opacity={0.8} toneMapped={false} />
      </instancedMesh>
      <instancedMesh ref={rLegRef} args={[undefined, undefined, count]} frustumCulled={false}>
        <capsuleGeometry args={[0.06, 0.25, 2, capSegs]} />
        <meshStandardMaterial transparent opacity={0.8} toneMapped={false} />
      </instancedMesh>
    </group>
  );
}

// --- SCHARFE 3D-LED-ANZEIGETAFEL (SCOREBOARD + WINNER-BLINK + MATCH-ENDE SIEG/NIEDERLAGE) ---
const Sharp3DScoreboard = React.memo(function Sharp3DScoreboard({
  lang,
  isSimulationMode,
  simLabel,
  userTeamName,
  aiTeamName,
  playerScore,
  aiScore,
  isPlayerTeamServe,
  serverSubLeft,
  serverSubRight,
  statusText,
  isAiActive,
  matchTitle,
  targetSubText,
  turnResult,
  shotType,
  exitedCourt,
  isPlayerWinner,
  gameOver,
}: {
  lang: AppLanguage;
  isSimulationMode: boolean;
  simLabel: string;
  userTeamName: string;
  aiTeamName: string;
  playerScore: number | string;
  aiScore: number | string;
  isPlayerTeamServe: boolean;
  serverSubLeft: string;
  serverSubRight: string;
  statusText: string;
  isAiActive: boolean;
  matchTitle: string;
  targetSubText: string;
  turnResult?: string | null;
  shotType?: string;
  exitedCourt?: "por_3" | "por_4" | "return_over_net" | null;
  isPlayerWinner: boolean;
  gameOver?: boolean;
}) {
  const boardW = 7.6;
  const boardH = 3.8;

  const isMatchOver = !isSimulationMode && Boolean(gameOver);
  const didPlayerWinMatch = (Number(playerScore) || 0) > (Number(aiScore) || 0);
  const isWinnerFlash = !isSimulationMode && !isMatchOver && turnResult === "perfect";
  const isSpecialBanner = isMatchOver || isWinnerFlash;

  const sUpper = (shotType || "").toUpperCase();
  const isAce = sUpper === "AUFSCHLAG";
  const isPor3 = exitedCourt === "por_3";
  const isPor4 = exitedCourt === "por_4";

  const matchOverAccent = didPlayerWinMatch ? "#34d399" : "#ef4444";
  const matchOverBorder = didPlayerWinMatch ? "#facc15" : "#ef4444";
  const matchOverHeadline = didPlayerWinMatch
    ? lang === "en"
      ? "VICTORY!"
      : lang === "es"
      ? "¡VICTORIA!"
      : "GEWONNEN!"
    : lang === "en"
    ? "DEFEAT"
    : lang === "es"
    ? "DERROTA"
    : "NIEDERLAGE";
  const matchOverTopLabel = `${(didPlayerWinMatch ? userTeamName : aiTeamName).toUpperCase()}  •  ${matchTitle.toUpperCase()}`;
  const matchOverFinalLabel =
    lang === "en" ? "FINAL SCORE" : lang === "es" ? "RESULTADO FINAL" : "ENDSTAND";

  const winnerAccent =
    isPor3 || isPor4 ? "#facc15" : isPlayerWinner ? "#34d399" : "#ef4444";

  const winnerHeadline = isPor3
    ? lang === "es"
      ? "GANADOR POR 3!"
      : "POR 3 WINNER!"
    : isPor4
    ? lang === "es"
      ? "GANADOR POR 4!"
      : "POR 4 WINNER!"
    : isAce
    ? lang === "de"
      ? "ASS!"
      : "ACE!"
    : lang === "es"
    ? "GANADOR!"
    : "WINNER!";

  const winnerTeamLabel = (isPlayerWinner ? userTeamName : aiTeamName).toUpperCase();
  const winnerSubLabel = isPor3
    ? lang === "en"
      ? "OUT OVER 3M WALL"
      : lang === "es"
      ? "SALE POR EL LATERAL"
      : "ÜBER DIE 3M-WAND"
    : isPor4
    ? lang === "en"
      ? "OVER 4M BACK GLASS"
      : lang === "es"
      ? "POR ENCIMA DEL FONDO"
      : "ÜBER DIE 4M-WAND"
    : sUpper
    ? formatShotName(sUpper, lang).toUpperCase()
    : "";

  const activeBgAccent = isMatchOver ? matchOverAccent : winnerAccent;
  const frameColor = isMatchOver
    ? matchOverBorder
    : isWinnerFlash
    ? winnerAccent
    : "#06b6d4";
  const sideFrameColor = isMatchOver
    ? matchOverAccent
    : isWinnerFlash
    ? winnerAccent
    : "#0e7490";

  const flashBgMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const borderTopMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const borderBottomMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const borderLeftMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const borderRightMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const winnerGroupRef = useRef<THREE.Group>(null);
  const winnerHeadlineRef = useRef<any>(null);
  const matchOverGroupRef = useRef<THREE.Group>(null);
  const matchOverHeadlineRef = useRef<any>(null);

  useFrame(({ clock }) => {
    if (!isSpecialBanner) {
      if (borderTopMatRef.current) borderTopMatRef.current.opacity = 1;
      if (borderBottomMatRef.current) borderBottomMatRef.current.opacity = 1;
      if (borderLeftMatRef.current) borderLeftMatRef.current.opacity = 1;
      if (borderRightMatRef.current) borderRightMatRef.current.opacity = 1;
      return;
    }

    const t = clock.getElapsedTime();

    if (isMatchOver) {
      const freq = didPlayerWinMatch ? 9.5 : 4.2;
      const wave = 0.5 + 0.5 * Math.sin(t * freq);
      const borderPulse = didPlayerWinMatch
        ? wave > 0.35
          ? 1.0
          : 0.3
        : 0.35 + wave * 0.65;

      if (flashBgMatRef.current) {
        flashBgMatRef.current.opacity = didPlayerWinMatch
          ? 0.1 + wave * 0.22
          : 0.08 + wave * 0.16;
      }
      if (borderTopMatRef.current) borderTopMatRef.current.opacity = borderPulse;
      if (borderBottomMatRef.current) borderBottomMatRef.current.opacity = borderPulse;
      if (borderLeftMatRef.current) borderLeftMatRef.current.opacity = borderPulse;
      if (borderRightMatRef.current) borderRightMatRef.current.opacity = borderPulse;

      if (matchOverGroupRef.current) {
        const s = didPlayerWinMatch ? 1.0 + wave * 0.055 : 1.0;
        matchOverGroupRef.current.scale.set(s, s, 1);
      }
      if (matchOverHeadlineRef.current) {
        matchOverHeadlineRef.current.fillOpacity = didPlayerWinMatch
          ? 0.6 + wave * 0.4
          : 0.65 + wave * 0.35;
      }
      return;
    }

    const wave = 0.5 + 0.5 * Math.sin(t * 14);
    const pulseOn = wave > 0.32 ? 1.0 : 0.22;

    if (flashBgMatRef.current) {
      flashBgMatRef.current.opacity = 0.08 + wave * 0.24;
    }
    if (borderTopMatRef.current) borderTopMatRef.current.opacity = pulseOn;
    if (borderBottomMatRef.current) borderBottomMatRef.current.opacity = pulseOn;
    if (borderLeftMatRef.current) borderLeftMatRef.current.opacity = pulseOn;
    if (borderRightMatRef.current) borderRightMatRef.current.opacity = pulseOn;

    if (winnerGroupRef.current) {
      const s = 1.0 + wave * 0.065;
      winnerGroupRef.current.scale.set(s, s, 1);
    }
    if (winnerHeadlineRef.current) {
      winnerHeadlineRef.current.fillOpacity = 0.45 + wave * 0.55;
    }
  });

  return (
    <group position={[0, 0, 0.06]}>
      {/* Tiefschwarzer LED-Hintergrund */}
      <mesh position={[0, 0, 0]}>
        <planeGeometry args={[boardW, boardH]} />
        <meshBasicMaterial color="#030712" toneMapped={false} />
      </mesh>

      {/* Blinkende Farbschicht bei Match-Ende oder Winner */}
      {isSpecialBanner && (
        <mesh position={[0, 0, 0.005]}>
          <planeGeometry args={[boardW - 0.08, boardH - 0.08]} />
          <meshBasicMaterial
            ref={flashBgMatRef}
            color={activeBgAccent}
            transparent
            opacity={0.2}
            toneMapped={false}
          />
        </mesh>
      )}

      {/* LED-Rahmen */}
      <mesh position={[0, boardH / 2 - 0.03, 0.01]}>
        <planeGeometry args={[boardW, isSpecialBanner ? 0.08 : 0.045]} />
        <meshBasicMaterial
          ref={borderTopMatRef}
          color={frameColor}
          transparent
          opacity={1}
          toneMapped={false}
        />
      </mesh>
      <mesh position={[0, -boardH / 2 + 0.03, 0.01]}>
        <planeGeometry args={[boardW, isSpecialBanner ? 0.08 : 0.03]} />
        <meshBasicMaterial
          ref={borderBottomMatRef}
          color={sideFrameColor}
          transparent
          opacity={1}
          toneMapped={false}
        />
      </mesh>
      <mesh position={[-boardW / 2 + 0.03, 0, 0.01]}>
        <planeGeometry args={[isSpecialBanner ? 0.08 : 0.03, boardH]} />
        <meshBasicMaterial
          ref={borderLeftMatRef}
          color={sideFrameColor}
          transparent
          opacity={1}
          toneMapped={false}
        />
      </mesh>
      <mesh position={[boardW / 2 - 0.03, 0, 0.01]}>
        <planeGeometry args={[isSpecialBanner ? 0.08 : 0.03, boardH]} />
        <meshBasicMaterial
          ref={borderRightMatRef}
          color={sideFrameColor}
          transparent
          opacity={1}
          toneMapped={false}
        />
      </mesh>

      {isSimulationMode ? (
        <group position={[0, 0, 0.03]}>
          <Text
            position={[0, 0.35, 0]}
            fontSize={0.95}
            fontWeight="bold"
            letterSpacing={0.16}
            color="#38bdf8"
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            TACPADEL
          </Text>
          <Text
            position={[0, -0.58, 0]}
            fontSize={0.34}
            fontWeight="bold"
            letterSpacing={0.26}
            color="#fb923c"
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {simLabel.toUpperCase()}
          </Text>
        </group>
      ) : isMatchOver ? (
        <group ref={matchOverGroupRef} position={[0, 0, 0.03]}>
          <Text
            position={[0, 1.24, 0]}
            fontSize={0.26}
            fontWeight="bold"
            letterSpacing={0.14}
            maxWidth={6.8}
            textAlign="center"
            color={didPlayerWinMatch ? "#fde047" : "#fca5a5"}
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {matchOverTopLabel}
          </Text>
          <Text
            ref={matchOverHeadlineRef}
            position={[0, 0.32, 0]}
            fontSize={0.9}
            fontWeight="bold"
            letterSpacing={0.12}
            maxWidth={7.0}
            textAlign="center"
            color={matchOverAccent}
            outlineWidth={0.025}
            outlineColor="#000000"
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {matchOverHeadline}
          </Text>
          <Text
            position={[0, -0.66, 0]}
            fontSize={0.8}
            fontWeight="bold"
            letterSpacing={0.08}
            color="#ffffff"
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {`${playerScore}  :  ${aiScore}`}
          </Text>
          <Text
            position={[0, -1.34, 0]}
            fontSize={0.22}
            fontWeight="bold"
            letterSpacing={0.22}
            color="#94a3b8"
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {matchOverFinalLabel}
          </Text>
        </group>
      ) : isWinnerFlash ? (
        <group ref={winnerGroupRef} position={[0, 0, 0.03]}>
          <Text
            position={[0, 1.05, 0]}
            fontSize={0.3}
            fontWeight="bold"
            letterSpacing={0.14}
            maxWidth={6.8}
            textAlign="center"
            color="#e2e8f0"
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {winnerTeamLabel}
          </Text>
          <Text
            ref={winnerHeadlineRef}
            position={[0, 0.05, 0]}
            fontSize={isPor3 || isPor4 ? 0.86 : 1.08}
            fontWeight="bold"
            letterSpacing={0.12}
            maxWidth={7.0}
            textAlign="center"
            color={winnerAccent}
            outlineWidth={0.02}
            outlineColor="#000000"
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {winnerHeadline}
          </Text>
          {winnerSubLabel && (
            <Text
              position={[0, -0.95, 0]}
              fontSize={0.32}
              fontWeight="bold"
              letterSpacing={0.18}
              maxWidth={6.8}
              textAlign="center"
              color="#ffffff"
              anchorX="center"
              anchorY="middle"
              material-toneMapped={false}
            >
              {winnerSubLabel}
            </Text>
          )}
        </group>
      ) : (
        <group position={[0, 0, 0.03]}>
          {/* Trennlinien links & rechts vom Mittelblock */}
          <mesh position={[-1.35, 0, -0.01]}>
            <planeGeometry args={[0.025, 2.85]} />
            <meshBasicMaterial color="#1e293b" toneMapped={false} />
          </mesh>
          <mesh position={[1.35, 0, -0.01]}>
            <planeGeometry args={[0.025, 2.85]} />
            <meshBasicMaterial color="#1e293b" toneMapped={false} />
          </mesh>

          {/* LINKE SEITE: DEIN TEAM */}
          <group position={[-2.55, 0, 0]}>
            {isPlayerTeamServe && (
              <mesh position={[0, 1.48, 0]}>
                <circleGeometry args={[0.11, 16]} />
                <meshBasicMaterial color="#ccff00" toneMapped={false} />
              </mesh>
            )}
            <Text
              position={[0, 1.08, 0]}
              fontSize={0.24}
              fontWeight="bold"
              letterSpacing={0.08}
              maxWidth={2.2}
              textAlign="center"
              color="#fb923c"
              anchorX="center"
              anchorY="middle"
              material-toneMapped={false}
            >
              {userTeamName.toUpperCase()}
            </Text>
            {serverSubLeft && (
              <Text
                position={[0, 0.66, 0]}
                fontSize={0.2}
                fontWeight="bold"
                maxWidth={2.2}
                textAlign="center"
                color="#d8b4fe"
                anchorX="center"
                anchorY="middle"
                material-toneMapped={false}
              >
                {serverSubLeft}
              </Text>
            )}
            <Text
              position={[0, -0.48, 0]}
              fontSize={1.45}
              fontWeight="bold"
              color="#ffffff"
              anchorX="center"
              anchorY="middle"
              material-toneMapped={false}
            >
              {String(playerScore)}
            </Text>
          </group>

          {/* MITTE: STATUS & MATCH-TITEL */}
          <group position={[0, 0, 0]}>
            <Text
              position={[0, 0.85, 0]}
              fontSize={0.27}
              fontWeight="bold"
              letterSpacing={0.1}
              maxWidth={2.45}
              textAlign="center"
              color={isAiActive ? "#f87171" : "#34d399"}
              anchorX="center"
              anchorY="middle"
              material-toneMapped={false}
            >
              {statusText.toUpperCase()}
            </Text>
            <Text
              position={[0, -0.05, 0]}
              fontSize={0.34}
              fontWeight="bold"
              maxWidth={2.45}
              textAlign="center"
              color="#e2e8f0"
              anchorX="center"
              anchorY="middle"
              material-toneMapped={false}
            >
              {matchTitle}
            </Text>
            <Text
              position={[0, -0.64, 0]}
              fontSize={0.22}
              maxWidth={2.45}
              textAlign="center"
              color="#94a3b8"
              anchorX="center"
              anchorY="middle"
              material-toneMapped={false}
            >
              {targetSubText}
            </Text>
          </group>

          {/* RECHTE SEITE: GEGNER-TEAM */}
          <group position={[2.55, 0, 0]}>
            {!isPlayerTeamServe && (
              <mesh position={[0, 1.48, 0]}>
                <circleGeometry args={[0.11, 16]} />
                <meshBasicMaterial color="#ccff00" toneMapped={false} />
              </mesh>
            )}
            <Text
              position={[0, 1.08, 0]}
              fontSize={0.24}
              fontWeight="bold"
              letterSpacing={0.08}
              maxWidth={2.2}
              textAlign="center"
              color="#cbd5e1"
              anchorX="center"
              anchorY="middle"
              material-toneMapped={false}
            >
              {aiTeamName.toUpperCase()}
            </Text>
            {serverSubRight && (
              <Text
                position={[0, 0.66, 0]}
                fontSize={0.2}
                fontWeight="bold"
                maxWidth={2.2}
                textAlign="center"
                color="#67e8f9"
                anchorX="center"
                anchorY="middle"
                material-toneMapped={false}
              >
                {serverSubRight}
              </Text>
            )}
            <Text
              position={[0, -0.48, 0]}
              fontSize={1.45}
              fontWeight="bold"
              color="#ffffff"
              anchorX="center"
              anchorY="middle"
              material-toneMapped={false}
            >
              {String(aiScore)}
            </Text>
          </group>
        </group>
      )}
    </group>
  );
});

export interface ScoreboardProps {
  serverId?: string;
  playerScore?: number | string;
  aiScore?: number | string;
  isAiActive?: boolean;
  phase?: string;
  isTimerPhase?: boolean;
  isPlayerTeamServe?: boolean;
  playerName?: string;
  partnerName?: string;
  userTeamName?: string;
  isSimulationMode?: boolean;
  activeAiProfile?: AiProfile;
  targetScore?: number;
  matchTitle?: string;
  arenaModel?: string;
  hideCrowd?: boolean;
  hideScoreboard?: boolean;
  turnResult?: string | null;
  shotType?: string;
  exitedCourt?: "por_3" | "por_4" | "return_over_net" | null;
  gameOver?: boolean;
}

const CourtFloor = React.memo(function CourtFloor(props: ScoreboardProps) {
  const { lang, t } = useTranslation();

  const {
    serverId = "you",
    playerScore = 0,
    aiScore = 0,
    isAiActive = false,
    phase = "player_turn",
    isTimerPhase = false,
    isPlayerTeamServe = true,
    playerName,
    partnerName = "Partner",
    userTeamName,
    isSimulationMode = false,
    activeAiProfile,
    targetScore = 7,
    matchTitle,
    arenaModel = "/TacPadel.glb",
    hideCrowd,
    hideScoreboard = false,
    turnResult = null,
    shotType,
    exitedCourt = null,
    gameOver = false,
  } = props;

  const resolvedUserTeamName =
    !userTeamName || userTeamName === "Dein Team"
      ? t("court_default_user_team")
      : userTeamName;
  const resolvedMatchTitle = matchTitle || t("game_tiebreak");

  const [lowQuality] = useState<boolean>(() => detectLowEndDevice());
  const [floodlightPositions, setFloodlightPositions] = useState<[number, number, number][]>(
    DEFAULT_FLOODLIGHT_POSITIONS
  );
  const arenaGroupRef = useRef<THREE.Group>(null);

  const shouldHideCrowd = hideCrowd ?? (isSimulationMode || props.partnerName === undefined);

  const { scene } = useGLTF(arenaModel);

  useEffect(() => {
    const quadrants = [
      { x: 0, y: 0, z: 0, n: 0 },
      { x: 0, y: 0, z: 0, n: 0 },
      { x: 0, y: 0, z: 0, n: 0 },
      { x: 0, y: 0, z: 0, n: 0 },
    ];
    const tmpVec = new THREE.Vector3();

    if (arenaGroupRef.current) {
      arenaGroupRef.current.updateMatrixWorld(true);
    }

    scene.traverse((child: any) => {
      if (!child.isMesh || !child.material) return;

      const name = child.name.toLowerCase();
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      const primaryMat = mats[0];

      const isCourt =
        name.includes("zone") ||
        name.includes("court") ||
        name.includes("floor") ||
        name.includes("grass") ||
        name.includes("feld");
      const isGlass =
        name.includes("glass") ||
        name.includes("glas") ||
        name.includes("scheibe") ||
        Boolean(primaryMat?.transparent);

      const hasWhiteEmissive = Boolean(
        primaryMat?.emissive &&
          primaryMat.emissive.r > 0.6 &&
          primaryMat.emissive.g > 0.6 &&
          primaryMat.emissive.b > 0.6 &&
          Math.abs(primaryMat.emissive.r - primaryMat.emissive.b) < 0.25 &&
          (primaryMat.emissiveIntensity ?? 1) > 0.4
      );
      const isLamp =
        !isCourt &&
        !isGlass &&
        (name.includes("lamp") ||
          name.includes("light") ||
          name.includes("licht") ||
          name.includes("strahler") ||
          name.includes("flood") ||
          name.includes("spot") ||
          name.includes("bulb") ||
          hasWhiteEmissive);

      // Strahler-Koordinaten pro Court-Quadrant automatisch erfassen
      if (isLamp && child.geometry?.attributes?.position) {
        const posAttr = child.geometry.attributes.position;
        const step = Math.max(1, Math.floor(posAttr.count / 120));
        for (let i = 0; i < posAttr.count; i += step) {
          tmpVec.fromBufferAttribute(posAttr, i).applyMatrix4(child.matrixWorld);
          if (
            tmpVec.y >= 4.2 &&
            tmpVec.y <= 9.2 &&
            Math.abs(tmpVec.x) >= 3.8 &&
            Math.abs(tmpVec.x) <= 9.0 &&
            Math.abs(tmpVec.z) <= 12.5
          ) {
            const qIdx = (tmpVec.x < 0 ? 0 : 1) + (tmpVec.z < 0 ? 0 : 2);
            quadrants[qIdx].x += tmpVec.x;
            quadrants[qIdx].y += tmpVec.y;
            quadrants[qIdx].z += tmpVec.z;
            quadrants[qIdx].n += 1;
          }
        }
      }

      if (arenaModel === "/TacPadel.glb") {
        mats.forEach((mat: any) => {
          if (!mat) return;
          if (isLamp) {
            if (mat.emissive) {
              mat.emissiveIntensity = Math.min(Math.max(mat.emissiveIntensity ?? 1.4, 1.4), 1.75);
            }
          } else if (isGlass) {
            mat.envMapIntensity = 0.45;
          } else if (!isCourt) {
            mat.color = new THREE.Color("#0c1322");
            mat.roughness = 0.25;
            mat.metalness = 0.72;
            mat.envMapIntensity = 1.4;
          } else {
            mat.roughness = 0.28;
            mat.metalness = 0.1;
            mat.envMapIntensity = 1.05;
          }
        });
      }
    });

    if (quadrants.every((q) => q.n > 0)) {
      setFloodlightPositions(
        quadrants.map((q) => [q.x / q.n, q.y / q.n, q.z / q.n] as [number, number, number])
      );
    } else {
      setFloodlightPositions(DEFAULT_FLOODLIGHT_POSITIONS);
    }

    return () => {
      if (arenaModel !== "/TacPadel.glb") {
        useGLTF.clear(arenaModel);
      }
    };
  }, [scene, arenaModel]);

  const aiTeamName = activeAiProfile?.teamName || "TACPADEL AI";
  const opp1Name = activeAiProfile?.p1 || t("court_ai_1");
  const opp2Name = activeAiProfile?.p2 || t("court_ai_2");

  const serverSubLeft =
    serverId === "you"
      ? `(${playerName || t("home_you_tag")})`
      : serverId === "partner"
      ? `(${partnerName})`
      : "";

  const serverSubRight =
    serverId === "opp1"
      ? `(${opp1Name})`
      : serverId === "opp2"
      ? `(${opp2Name})`
      : "";

  const statusText =
    phase === "ai_prepare"
      ? t("court_ai_prep")
      : isTimerPhase
      ? t("court_ball_flying")
      : t("court_your_turn");

  const targetSubText = `(${t("court_up_to")} ${targetScore} ${t("game_points_label")})`;
  const isPlayerWinner = serverId === "you" || serverId === "partner";

  return (
    <group name="Environment">
      <group ref={arenaGroupRef}>
        <primitive object={scene} rotation={[0, Math.PI / 2, 0]} />
      </group>
      <StadiumFloodlights positions={floodlightPositions} lowQuality={lowQuality} />
      <OfficialCourtLines />
      <HologramBanner lowQuality={lowQuality} />
      <TribuneBanners userTeamName={resolvedUserTeamName} aiTeamName={aiTeamName} />

      {!shouldHideCrowd && (
        <SpectatorCrowd playerScore={playerScore} aiScore={aiScore} lowQuality={lowQuality} />
      )}

      {/* DIE GROSSE LED-SCOREBOARD-WAND IM HINTERGRUND */}
      <group position={[0.25, 6.38, -11.7]} rotation={[0, 0, 0]}>
        <mesh position={[0, 0, -0.05]}>
          <boxGeometry args={[3.1, 1.6, 0.1]} />
          <meshStandardMaterial color="#020308" roughness={0.8} />
        </mesh>

        {!hideScoreboard && (
          <Sharp3DScoreboard
            lang={lang}
            isSimulationMode={isSimulationMode}
            simLabel={t("court_sim_label")}
            userTeamName={resolvedUserTeamName}
            aiTeamName={aiTeamName}
            playerScore={playerScore}
            aiScore={aiScore}
            isPlayerTeamServe={isPlayerTeamServe}
            serverSubLeft={serverSubLeft}
            serverSubRight={serverSubRight}
            statusText={statusText}
            isAiActive={isAiActive}
            matchTitle={resolvedMatchTitle}
            targetSubText={targetSubText}
            turnResult={turnResult}
            shotType={shotType}
            exitedCourt={exitedCourt}
            isPlayerWinner={isPlayerWinner}
            gameOver={gameOver}
          />
        )}
      </group>
    </group>
  );
});

export default CourtFloor;

useGLTF.preload("/TacPadel.glb");
