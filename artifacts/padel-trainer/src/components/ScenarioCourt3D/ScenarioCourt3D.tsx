import React, { Suspense, useState, useEffect, useRef, useMemo } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { OrbitControls, Html, Environment, Lightformer, Text } from "@react-three/drei";
import * as THREE from "three";

import { supabase } from "../../lib/supabase";

import Effects from "./Effects";
import CourtFloor from "./CourtFloor";
import TacticalData from "./TacticalData";
import StadiumAtmosphere from "./StadiumAtmosphere";
import { AiProfile, AI_PROFILES } from "../../engine/AiProfiles";
import {
  SHOP_PARTNERS,
  getActiveMatchLockedLoadout,
  getEquippedPartnerId,
  getEquippedRacketId,
  resolvePartnerItem,
  resolveRacketItem,
} from "../../lib/loadout";
import { useTranslation } from "../../lib/i18n";

// =========================================================
// ZENTRALE KAMERA-KONSTANTEN (Näher am Court & klarer Fokus)
// =========================================================
const DEFAULT_CAM_POS = new THREE.Vector3(0, 12.6, 22.2);
const DEFAULT_LOOK_AT = new THREE.Vector3(0, 0.0, -2.0);
/** Zeitpunkt im Kamerapfad (0..1), ab dem die Spieler von B4/D4 zu ihren Startpositionen laufen */
const INTRO_BREAK_LINEUP_PROGRESS = 0.68;

export type BallFlightMeta = {
  exitedCourt: "por_3" | "por_4" | "return_over_net" | null;
  exitPoint: THREE.Vector3 | null;
};

// =========================================================
// FELDKENNZEICHNUNGEN (Nur im Rookie-Modus < 2000 TS sichtbar)
// =========================================================
const MARKING_LETTERS = ["A", "B", "C", "D", "E"];
const MARKING_ROWS = [1, 2, 3, 4, 5];

const getMarkingPosition = (zoneId: string, side: "left" | "right"): [number, number, number] => {
  const letter = zoneId[0].toUpperCase();
  const num = parseInt(zoneId[1], 10);
  const letterIdx = MARKING_LETTERS.indexOf(letter);

  const baseX = -5 + letterIdx * 2 + 1;
  const baseZ = side === "left" ? 10 - num * 2 + 1 : -10 + num * 2 - 1;

  // Dezenter Versatz in die Kästchen-Ecke, damit Spielerfiguren die Schrift nicht verdecken
  const offsetX = -0.55;
  const offsetZ = side === "left" ? 0.55 : -0.55;

  return [baseX + offsetX, 0.03, baseZ + offsetZ];
};

function StaticCourtMarkings() {
  const zones = useMemo(() => {
    const list: string[] = [];
    for (const l of MARKING_LETTERS) {
      for (const r of MARKING_ROWS) {
        list.push(`${l}${r}`);
      }
    }
    return list;
  }, []);

  return (
    <group>
      {/* Gegnerseite (oben / hinten) */}
      {zones.map((zone) => (
        <Text
          key={`opp-mark-${zone}`}
          position={getMarkingPosition(zone, "right")}
          rotation={[-Math.PI / 2, 0, 0]}
          fontSize={0.42}
          color="#ffffff"
          fillOpacity={0.55}
          anchorX="center"
          anchorY="middle"
          material-toneMapped={false}
        >
          {zone}
        </Text>
      ))}

      {/* Eigene Seite (unten / vorne) */}
      {zones.map((zone) => (
        <Text
          key={`own-mark-${zone}`}
          position={getMarkingPosition(zone, "left")}
          rotation={[-Math.PI / 2, 0, 0]}
          fontSize={0.38}
          color="#ffffff"
          fillOpacity={0.45}
          anchorX="center"
          anchorY="middle"
          material-toneMapped={false}
        >
          {zone}
        </Text>
      ))}
    </group>
  );
}

// =========================================================
// HILFSFUNKTION: Prüft, ob der Eco-Modus im Profil aktiv ist
// =========================================================
const isEcoModeEnabled = (): boolean => {
  try {
    const manualSetting = localStorage.getItem("tacpadel_low_perf");
    if (manualSetting === "true") return true;
    if (manualSetting === "false") return false;

    const nav = navigator as any;
    if (nav.deviceMemory && nav.deviceMemory <= 2) return true;
  } catch (e) {}
  return false;
};

// Löst eine Partner-ID (Shop oder altes KI-Profil) sauber in den Anzeigenamen auf
const resolvePartnerNameFromId = (rawId?: string | null): string => {
  const pId = rawId || getEquippedPartnerId();
  const shopPartner = SHOP_PARTNERS.find((p) => p.id === pId);
  if (shopPartner) {
    return shopPartner.name.split(" (")[0];
  }
  if (pId.includes("-")) {
    const [baseId, pNum] = pId.split("-");
    const prof = AI_PROFILES.find((p) => p.id === baseId);
    if (prof) return pNum === "1" ? prof.p1 : prof.p2;
  }
  return SHOP_PARTNERS[0].name.split(" (")[0];
};

// =========================================================
// 1. CINEMATIC INTRO KAMERA (Endet exakt auf DEFAULT_CAM_POS)
// =========================================================
function IntroCamera({
  onBreakLineup,
  onFinished,
}: {
  onBreakLineup: () => void;
  onFinished: () => void;
}) {
  const progressRef = useRef(0);
  const finishedRef = useRef(false);
  const brokenLineupRef = useRef(false);
  const delayTimer = useRef(0);

  const cameraPath = useMemo(
    () =>
      new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 0.5, -15),
        new THREE.Vector3(0, 4.0, -7),
        new THREE.Vector3(0, 1.5, 0),
        new THREE.Vector3(0, 6.5, 10),
        new THREE.Vector3(7, 10.2, 16.5),
        DEFAULT_CAM_POS.clone(),
      ]),
    []
  );

  const lookAtPath = useMemo(
    () =>
      new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(0, 1, 5),
        new THREE.Vector3(0, 3, 10),
        new THREE.Vector3(0, 1, 4),
        new THREE.Vector3(0, 0, 0),
        DEFAULT_LOOK_AT.clone(),
      ]),
    []
  );

  useFrame((state, delta) => {
    if (finishedRef.current) return;

    const safeDelta = Math.min(delta, 0.1);
    delayTimer.current += safeDelta;

    if (delayTimer.current < 1.2) {
      state.camera.position.copy(cameraPath.getPointAt(0));
      state.camera.lookAt(lookAtPath.getPointAt(0));
      return;
    }

    const speed = 0.15;
    progressRef.current += safeDelta * speed;

    if (progressRef.current >= INTRO_BREAK_LINEUP_PROGRESS && !brokenLineupRef.current) {
      brokenLineupRef.current = true;
      onBreakLineup();
    }

    if (progressRef.current >= 1) {
      progressRef.current = 1;
      finishedRef.current = true;
      if (!brokenLineupRef.current) {
        brokenLineupRef.current = true;
        onBreakLineup();
      }
      state.camera.position.copy(DEFAULT_CAM_POS);
      state.camera.lookAt(DEFAULT_LOOK_AT);
      onFinished();
      return;
    }

    const camPos = cameraPath.getPointAt(progressRef.current);
    const lookTarget = lookAtPath.getPointAt(progressRef.current);

    state.camera.position.copy(camPos);
    state.camera.lookAt(lookTarget);
  });

  return null;
}

// =========================================================
// 1b. CINEMATIC OUTRO KAMERA (Startet exakt auf DEFAULT_CAM_POS)
// =========================================================
function OutroCamera({ onCrash }: { onCrash: () => void }) {
  const progressRef = useRef(0);
  const hasCrashed = useRef(false);

  const cameraPath = useMemo(
    () =>
      new THREE.CatmullRomCurve3([
        DEFAULT_CAM_POS.clone(),
        new THREE.Vector3(0, 7.5, 6),
        new THREE.Vector3(0.5, 6.23, -6),
        new THREE.Vector3(0.5, 6.23, -11),
      ]),
    []
  );

  const lookAtPath = useMemo(
    () =>
      new THREE.CatmullRomCurve3([
        DEFAULT_LOOK_AT.clone(),
        new THREE.Vector3(0.5, 6.23, -11),
        new THREE.Vector3(0.5, 6.23, -11.5),
        new THREE.Vector3(0.5, 6.23, -11.7),
      ]),
    []
  );

  useFrame((state, delta) => {
    const safeDelta = Math.min(delta, 0.1);
    const speed = 0.35;
    progressRef.current += safeDelta * speed;

    if (progressRef.current >= 0.9 && !hasCrashed.current) {
      hasCrashed.current = true;
      onCrash();
    }

    if (progressRef.current >= 1) {
      progressRef.current = 1;
    }

    const camPos = cameraPath.getPointAt(progressRef.current);
    const lookTarget = lookAtPath.getPointAt(progressRef.current);

    state.camera.position.copy(camPos);
    state.camera.lookAt(lookTarget);
  });

  return null;
}

// =========================================================
// 2. DYNAMISCHE ACTION-KAMERA (V6 - Por-3 Ball-Tracking & Ruhiges Ass)
// =========================================================
function DynamicActionCamera({
  hasSubmitted,
  shotType,
  turnResult,
  controlsRef,
  hitterId,
  selectedZone,
  ballWorldPosRef,
  ballFlightMetaRef,
}: {
  hasSubmitted: boolean;
  shotType?: string;
  turnResult?: string | null;
  controlsRef: React.MutableRefObject<any>;
  hitterId: string;
  selectedZone: string | null;
  ballWorldPosRef: React.MutableRefObject<THREE.Vector3>;
  ballFlightMetaRef: React.MutableRefObject<BallFlightMeta>;
}) {
  const { camera } = useThree();
  const targetPos = useRef(DEFAULT_CAM_POS.clone());
  const targetLook = useRef(DEFAULT_LOOK_AT.clone());
  const currentLook = useRef(DEFAULT_LOOK_AT.clone());

  const timeSinceSubmit = useRef(0);

  useEffect(() => {
    if (!hasSubmitted) {
      timeSinceSubmit.current = 0;
      targetPos.current.copy(DEFAULT_CAM_POS);
      targetLook.current.copy(DEFAULT_LOOK_AT);
      currentLook.current.copy(DEFAULT_LOOK_AT);

      camera.position.copy(DEFAULT_CAM_POS);
      camera.lookAt(DEFAULT_LOOK_AT);

      requestAnimationFrame(() => {
        if (controlsRef.current) {
          controlsRef.current.target.copy(DEFAULT_LOOK_AT);
          controlsRef.current.update();
        }
      });
    }
  }, [hasSubmitted, camera, controlsRef]);

  useFrame((_, delta) => {
    if (!hasSubmitted) return;

    const safeDelta = Math.min(delta, 0.1);
    timeSinceSubmit.current += safeDelta;

    const sType = shotType?.toUpperCase() || "";
    const isPerfect = turnResult === "perfect";
    const isError = turnResult?.includes("error");
    const isOpponent = hitterId === "opp1" || hitterId === "opp2";
    const isAce = sType === "AUFSCHLAG";
    const hitToRight =
      selectedZone?.toUpperCase().startsWith("C") ||
      selectedZone?.toUpperCase().startsWith("D") ||
      selectedZone?.toUpperCase().startsWith("E");

    const meta = ballFlightMetaRef.current;
    const isPorExitWinner =
      isPerfect &&
      !isAce &&
      (meta.exitedCourt === "por_3" ||
        meta.exitedCourt === "por_4" ||
        meta.exitedCourt === "return_over_net");
    const isSmashWinner = isPerfect && sType.includes("SMASH");
    const isBallTrackWinner = isPorExitWinner || isSmashWinner;

    const powerShots = ["VIBORA", "BAJADA", "VOLLEY"];
    const isFinisher = powerShots.includes(sType) && isPerfect;

    let posSpeed = 2.4;
    let lookSpeed = 2.6;

    // 1. ASS: Ruhige Standard-Kamera reicht vollkommen (LED-Tafel bleibt klar im Blick)
    if (isAce) {
      targetPos.current.copy(DEFAULT_CAM_POS);
      targetLook.current.copy(DEFAULT_LOOK_AT);
      posSpeed = 2.0;
      lookSpeed = 2.2;
    }
    // 2. POR-3 / POR-4 / SMASH WINNER: Kamera schwenkt ein und guckt dem Ball live hinterher
    else if (isBallTrackWinner) {
      const ball = ballWorldPosRef.current;
      const exitX = meta.exitPoint ? meta.exitPoint.x : ball.x;
      const exitSign = Math.abs(exitX) > 0.4 ? Math.sign(exitX) : hitToRight ? 1 : -1;

      if (!isOpponent) {
        const camX = -exitSign * 3.8;
        const camY = meta.exitedCourt === "por_3" ? 9.2 : 9.8;
        const camZ = 16.4;
        targetPos.current.set(camX, camY, camZ);
      } else {
        targetPos.current.set(-exitSign * 3.0, 11.4, 21.4);
      }

      if (timeSinceSubmit.current < 0.34) {
        targetLook.current.set(0, 0.4, -2.5);
        lookSpeed = 3.2;
      } else {
        const clampedLookX = THREE.MathUtils.clamp(ball.x * 0.92, -7.8, 7.8);
        const clampedLookY = THREE.MathUtils.clamp(ball.y * 0.88 + 0.35, 0.8, 6.2);
        const clampedLookZ = THREE.MathUtils.clamp(ball.z * 0.9, -11.5, 11.0);
        targetLook.current.set(clampedLookX, clampedLookY, clampedLookZ);
        lookSpeed = 5.8;
      }
      posSpeed = 2.2;
    }
    // 3. ANDERE POWER-WINNER (Volley, Víbora, Bajada): Punch-In + Impact-Shake
    else if (isFinisher) {
      const panX = hitToRight ? -1.8 : 1.8;
      targetPos.current.set(panX, 10.2, 18.4);
      targetLook.current.set(0, 0.2, -3.2);
      posSpeed = 1.9;
      lookSpeed = 2.2;
    }
    // 4. GEGNER-BALL IM TIMER: Feste Standard-Kamera für beste Übersicht beim Laufen
    else if (isOpponent && !isPerfect && !isError) {
      targetPos.current.copy(DEFAULT_CAM_POS);
      targetLook.current.copy(DEFAULT_LOOK_AT);
    }
    // 5. LOB: Leicht höher & minimal weiter für die volle Flugkurve
    else if (sType === "LOB") {
      targetPos.current.set(0, 15.6, 24.8);
      targetLook.current.set(0, 0.6, -2.0);
      posSpeed = 2.0;
      lookSpeed = 2.2;
    }
    // 6. NORMALE FEHLER / GEGNER-WINNER: Dezenter Fokus
    else if (isPerfect || isError) {
      targetPos.current.set(0, 11.4, 20.6);
      targetLook.current.set(0, 0.2, -2.6);
    }
    // 7. NORMALER SPIELZUG: Sanfter Schwenk in Schlagrichtung
    else {
      const panX = hitToRight ? -2.2 : 2.2;
      targetPos.current.set(panX, 11.8, 20.8);
      targetLook.current.set(0, 0.0, -2.2);
    }

    camera.position.lerp(targetPos.current, Math.min(1, posSpeed * safeDelta));
    currentLook.current.lerp(targetLook.current, Math.min(1, lookSpeed * safeDelta));
    camera.lookAt(currentLook.current);

    if ((isBallTrackWinner || isFinisher) && timeSinceSubmit.current > 0.32) {
      const shakeDuration = isBallTrackWinner ? 0.28 : 0.22;
      const shakeProgress = (timeSinceSubmit.current - 0.32) / shakeDuration;

      if (shakeProgress >= 0 && shakeProgress <= 1) {
        const intensity = (isBallTrackWinner ? 0.32 : 0.22) * (1 - shakeProgress);
        camera.position.x += (Math.random() - 0.5) * intensity;
        camera.position.y += (Math.random() - 0.5) * intensity;
        currentLook.current.y += (Math.random() - 0.5) * (intensity * 0.45);
      }
    }

    if (controlsRef.current) {
      controlsRef.current.target.copy(currentLook.current);
      controlsRef.current.update();
    }
  });

  return null;
}

export interface PlayerPositions {
  you: string;
  partner: string;
  opp1: string;
  opp2: string;
  ball: {
    side: "left" | "right";
    zone: string;
    type?: string;
  };
}

export interface Props {
  level: "Schlag" | "Schlagrichtung" | "Laufrichtung" | "Spielzug";
  positions: PlayerPositions;
  selectedZone: string | null;
  hasSubmitted: boolean;
  bestZones: string[];
  acceptableZones?: string[];
  onZoneClick: (id: string) => void;
  profiMode?: boolean;
  aiDifficulty?: number;
  selectedLaufZone?: string | null;
  perfectLaufZone?: string | null;
  acceptableLaufZones?: string[];
  onLaufZoneClick?: (id: string) => void;
  previewShot?: string | null;
  userTeamName?: string;

  activeChar: "you" | "partner" | "opp1" | "opp2";
  hitterId: "you" | "partner" | "opp1" | "opp2";
  selectedPartnerZone?: string | null;
  onPlayerClick?: (char: "you" | "partner") => void;

  isTimerActive?: boolean;
  turnResult?: string | null;

  playerScore?: number | string;
  aiScore?: number | string;
  isAiActive?: boolean;
  phase?: string;
  isTimerPhase?: boolean;
  isPlayerTeamServe?: boolean;
  hidePlayerLabels?: boolean;
  /** PvP-Modus: verhindert, dass Gegner-Figuren beim eigenen Schlag automatisch zum Ziel laufen */
  disableOpponentAutoMove?: boolean;

  courtState?: any;
  gameOver?: boolean;
  showResultOverlay?: boolean;
  catchStatus?: string;
  activeScenario?: boolean;
  timeLeft?: number;
  timerDuration?: number;
  playIntro?: boolean;
  onIntroFinished?: () => void;

  activeAiProfile?: AiProfile;
  targetScore?: number;
  matchTitle?: string;

  arenaModel?: string;
  showZoneLabels?: boolean;
  showCourtMarkings?: boolean;

  partnerId?: string | null;
  racketId?: string | null;

  validInterceptZones?: string[];
  aiTrajectory?: {
    impactZone: string;
    reboundZone: string | null;
    isWallHit: boolean;
  };
  onBallIntercepted?: (info: {
    segmentKind: "approach" | "to_glass" | "after_glass" | "por_exit";
    hitHeight: number;
    isBajadaWindow: boolean;
    isAfterGlass: boolean;
    isVolley: boolean;
    hasGlassLock: boolean;
    catcherId: "you" | "partner";
    interceptZone: string;
  }) => void;
  onGlassHit?: (info: {
    postGlassZones: string[];
    wall: "back" | "side_left" | "side_right";
  }) => void;
}

export default function ScenarioCourt3D(props: Props) {
  const { t } = useTranslation();

  const [introFinished, setIntroFinished] = useState(() => !props.playIntro);
  const [isIntroLineup, setIsIntroLineup] = useState(() => Boolean(props.playIntro));
  const [playerName, setPlayerName] = useState(() => t("guest_name"));
  const [equippedPartnerId, setEquippedPartnerId] = useState<string>(() =>
    resolvePartnerItem(props.partnerId || getEquippedPartnerId()).id
  );
  const [equippedRacketId, setEquippedRacketId] = useState<string>(() =>
    resolveRacketItem(props.racketId || getEquippedRacketId()).id
  );
  const [partnerName, setPartnerName] = useState(() =>
    resolvePartnerNameFromId(props.partnerId || getEquippedPartnerId())
  );
  const [blackout, setBlackout] = useState(false);
  const [ecoMode, setEcoMode] = useState<boolean>(() => isEcoModeEnabled());
  const [porExitType, setPorExitType] = useState<"por_3" | "por_4" | "return_over_net" | null>(
    null
  );

  const controlsRef = useRef<any>(null);
  const ballWorldPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 1.4, 0));
  const ballFlightMetaRef = useRef<BallFlightMeta>({
    exitedCourt: null,
    exitPoint: null,
  });

  useEffect(() => {
    setIntroFinished(!props.playIntro);
    setIsIntroLineup(Boolean(props.playIntro));
    if (!props.playIntro && props.onIntroFinished) {
      props.onIntroFinished();
    }
  }, [props.playIntro]);

  // Setzt die Schlussblende sauber zurück, wenn ein neues Match ohne Canvas-Remount startet
  useEffect(() => {
    if (!props.gameOver) {
      setBlackout(false);
    }
  }, [props.gameOver]);

  useEffect(() => {
    if (props.partnerId) {
      const resolvedId = resolvePartnerItem(props.partnerId).id;
      setEquippedPartnerId(resolvedId);
      setPartnerName(resolvePartnerNameFromId(resolvedId));
    }
  }, [props.partnerId]);

  useEffect(() => {
    if (props.racketId) {
      setEquippedRacketId(resolveRacketItem(props.racketId).id);
    }
  }, [props.racketId]);

  useEffect(() => {
    const fetchUserData = async () => {
      const locked = getActiveMatchLockedLoadout();
      const initialPartnerId = resolvePartnerItem(props.partnerId || getEquippedPartnerId()).id;
      const initialRacketId = resolveRacketItem(props.racketId || getEquippedRacketId()).id;

      setEquippedPartnerId(initialPartnerId);
      setEquippedRacketId(initialRacketId);
      setPartnerName(resolvePartnerNameFromId(initialPartnerId));

      try {
        // Offline-sicher: liest Session lokal statt getUser()-Netzwerkzwang
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const user = session?.user;

        if (!user) {
          setPlayerName(t("guest_name"));
          return;
        }

        let name =
          localStorage.getItem("tacpadel_display_name") ||
          user.user_metadata?.display_name ||
          user.user_metadata?.full_name ||
          user.email?.split("@")[0] ||
          t("guest_name");
        let resolvedPartnerId = initialPartnerId;
        let resolvedRacketId = initialRacketId;

        if (navigator.onLine) {
          const { data: profileData } = await supabase
            .from("user_stats")
            .select("display_name, partner_id, equipped_racket")
            .eq("id", user.id)
            .maybeSingle();

          if (profileData) {
            if (profileData.display_name) {
              name = profileData.display_name;
              localStorage.setItem("tacpadel_display_name", name);
            }
            if (!locked && !props.partnerId && profileData.partner_id) {
              resolvedPartnerId = resolvePartnerItem(profileData.partner_id).id;
            }
            if (!locked && !props.racketId && profileData.equipped_racket) {
              resolvedRacketId = resolveRacketItem(profileData.equipped_racket).id;
            }
          }
        }

        setPlayerName(name);
        setEquippedPartnerId(resolvedPartnerId);
        setEquippedRacketId(resolvedRacketId);
        setPartnerName(resolvePartnerNameFromId(resolvedPartnerId));
      } catch (error) {
        console.error("Fehler beim Laden der Profildaten:", error);
      }
    };
    fetchUserData();
  }, [t, props.partnerId, props.racketId]);

  return (
    <div className="relative w-full h-full bg-[#060913] overflow-hidden select-none">
      {/* 3D CANVAS-SCHICHT */}
      <div className="absolute inset-0 w-full h-full z-0 pointer-events-auto min-h-[250px]">
        <Canvas
          dpr={ecoMode ? 1.0 : [1, 1.5]}
          camera={{ position: [DEFAULT_CAM_POS.x, DEFAULT_CAM_POS.y, DEFAULT_CAM_POS.z], fov: 48 }}
          gl={{
            antialias: true,
            toneMapping: THREE.ACESFilmicToneMapping,
            toneMappingExposure: 1.15,
            powerPreference: "high-performance",
          }}
          onCreated={({ gl }) => {
            gl.domElement.addEventListener(
              "webglcontextlost",
              (e) => {
                e.preventDefault();
                setEcoMode(true);
              },
              false
            );
          }}
          className="w-full h-full cursor-crosshair"
        >
          <color attach="background" args={["#020614"]} />

          {/* Spiegelungsfreies Nacht-Stadion-Setup (100 % lokal ohne externes HDR-CDN) */}
          <ambientLight intensity={0.16} color="#1e3a8a" />
          <hemisphereLight args={["#e0f2fe", "#081226", ecoMode ? 0.5 : 0.36]} />
          <directionalLight
            position={[3, 14, 14]}
            intensity={ecoMode ? 1.45 : 0.95}
            color="#ffffff"
            castShadow={false}
          />
          <Environment resolution={128} frames={1} environmentIntensity={0.25}>
            <Lightformer
              form="rect"
              intensity={2.2}
              color="#dbeafe"
              position={[0, 12, 0]}
              rotation={[Math.PI / 2, 0, 0]}
              scale={[20, 30, 1]}
            />
            <Lightformer
              form="rect"
              intensity={1.1}
              color="#1d4ed8"
              position={[0, 4, -18]}
              scale={[30, 10, 1]}
            />
            <Lightformer
              form="rect"
              intensity={0.9}
              color="#0f172a"
              position={[0, -6, 0]}
              rotation={[-Math.PI / 2, 0, 0]}
              scale={[30, 30, 1]}
            />
          </Environment>

          <Suspense
            fallback={
              <Html center className="text-white font-bold tracking-widest uppercase">
                {t("court_loading_arena")}
              </Html>
            }
          >
            {/* 1. INTRO KAMERA */}
            {!introFinished && !props.gameOver && (
              <IntroCamera
                onBreakLineup={() => setIsIntroLineup(false)}
                onFinished={() => {
                  setIsIntroLineup(false);
                  setIntroFinished(true);
                  if (props.onIntroFinished) props.onIntroFinished();
                }}
              />
            )}

            {/* 2. SPIEL KAMERA (inkl. Por-3 Ball-Tracking) */}
            {introFinished && !props.gameOver && (
              <DynamicActionCamera
                hasSubmitted={props.hasSubmitted}
                shotType={props.positions.ball.type}
                turnResult={props.turnResult}
                controlsRef={controlsRef}
                hitterId={props.hitterId}
                selectedZone={props.selectedZone}
                ballWorldPosRef={ballWorldPosRef}
                ballFlightMetaRef={ballFlightMetaRef}
              />
            )}

            {/* 3. MAUS-STEUERUNG */}
            {introFinished && !props.gameOver && (
              <OrbitControls
                ref={controlsRef}
                enabled={!props.hasSubmitted}
                enablePan={true}
                enableZoom={true}
                enableDamping={true}
                dampingFactor={0.05}
                minDistance={7}
                maxDistance={32}
                screenSpacePanning={false}
                maxPolarAngle={Math.PI / 2.2}
                minPolarAngle={0.1}
                minAzimuthAngle={-Math.PI / 2.5}
                maxAzimuthAngle={Math.PI / 2.5}
                target={[DEFAULT_LOOK_AT.x, DEFAULT_LOOK_AT.y, DEFAULT_LOOK_AT.z]}
              />
            )}

            {/* 4. OUTRO KAMERA */}
            {props.gameOver && <OutroCamera onCrash={() => setBlackout(true)} />}

            {/* Bloom, Vignette & Stadion-Atmosphäre */}
            <Effects lowQuality={ecoMode} />
            <StadiumAtmosphere
              lowQuality={ecoMode}
              playerScore={props.playerScore}
              aiScore={props.aiScore}
              turnResult={props.turnResult}
            />

            <CourtFloor
              serverId={props.hitterId}
              playerScore={props.playerScore}
              aiScore={props.aiScore}
              isAiActive={props.isAiActive}
              phase={props.phase}
              isTimerPhase={props.isTimerPhase}
              isPlayerTeamServe={props.isPlayerTeamServe}
              playerName={playerName}
              partnerName={partnerName}
              userTeamName={props.userTeamName}
              activeAiProfile={props.activeAiProfile}
              targetScore={props.targetScore}
              matchTitle={props.matchTitle}
              arenaModel={props.arenaModel}
              turnResult={props.turnResult}
              shotType={props.positions.ball.type}
              exitedCourt={porExitType}
              gameOver={props.gameOver}
            />

            {/* FELDKENNZEICHNUNGEN (A1-E5): Nur im Rookie-Modus (< 2000 TacScore) sichtbar */}
            {(props.showZoneLabels || props.showCourtMarkings) &&
              introFinished &&
              !props.gameOver && <StaticCourtMarkings />}

            <TacticalData
              {...props}
              playerName={playerName}
              partnerName={partnerName}
              partnerId={equippedPartnerId}
              racketId={equippedRacketId}
              isIntroLineup={isIntroLineup && !props.gameOver}
              isIntroActive={!introFinished && !props.gameOver}
              externalBallWorldPosRef={ballWorldPosRef}
              ballFlightMetaRef={ballFlightMetaRef}
              onExitedCourtChange={setPorExitType}
            />
          </Suspense>
        </Canvas>
      </div>

      {/* HTML OVERLAY: SCHWARZER BLENDE-EFFEKT */}
      {props.gameOver && (
        <div
          className={`absolute inset-0 z-40 bg-black pointer-events-none transition-opacity duration-[400ms] ${
            blackout ? "opacity-100" : "opacity-0"
          }`}
        />
      )}
    </div>
  );
}
