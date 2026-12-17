import React, { Suspense, useState, useEffect, useRef } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Html, Environment, Lightformer, Text } from "@react-three/drei";
import * as THREE from "three";

import { supabase } from "../lib/supabase";
import Effects from "../components/ScenarioCourt3D/Effects";
import CourtFloor from "../components/ScenarioCourt3D/CourtFloor";
import TacticalData from "../components/ScenarioCourt3D/TacticalData";
import { useTranslation, formatLevelName, TranslationKey } from "../lib/i18n";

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
  level: "Schlag" | "Schlagrichtung" | "Laufrichtung" | "Spielzug" | "Strategie";
  positions: PlayerPositions;
  selectedZone: string | null;
  hasSubmitted: boolean;
  bestZones: string[];
  acceptableZones?: string[];
  onZoneClick: (id: string) => void;
  profiMode?: boolean;
  selectedLaufZone?: string | null;
  perfectLaufZone?: string | null;
  acceptableLaufZones?: string[];
  onLaufZoneClick?: (id: string) => void;
  previewShot?: string | null;

  feedbackMsg?: string | null;
  isCorrect?: boolean;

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

  courtState?: any;
  gameOver?: boolean;
  showResultOverlay?: boolean;
  catchStatus?: string;
  activeScenario?: boolean;
  timeLeft?: number;
  timerDuration?: number;
  playIntro?: boolean;
  onIntroFinished?: () => void;
}

const isEcoModeEnabled = (): boolean => {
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

const MOTIVATION_KEYS: TranslationKey[] = [
  "sc25_mot_1",
  "sc25_mot_2",
  "sc25_mot_3",
  "sc25_mot_4",
  "sc25_mot_5",
  "sc25_mot_6",
  "sc25_mot_7",
];

// ==========================================
// 1. VORGEFERTIGTE ZONEN-KOORDINATEN (KEINE RE-ALLOKATION PRO RENDER)
// ==========================================
const MARKING_LETTERS = ["A", "B", "C", "D", "E"] as const;

const computeMarkingTuple = (
  zoneId: string,
  side: "left" | "right",
  y: number
): [number, number, number] => {
  const letter = zoneId[0].toUpperCase();
  const num = parseInt(zoneId[1], 10);

  let x = 0;
  if (letter === "A") x = -4.0;
  else if (letter === "B") x = -2.0;
  else if (letter === "D") x = 2.0;
  else if (letter === "E") x = 4.0;

  let z = 0;
  if (num === 1) z = 9.0;
  else if (num === 2) z = 7.0;
  else if (num === 3) z = 5.0;
  else if (num === 4) z = 3.0;
  else if (num === 5) z = 1.0;

  if (side === "left") z = -z;

  let offsetX = 0;
  if (letter === "A") offsetX = -0.35;
  else if (letter === "B") offsetX = -0.15;
  else if (letter === "D") offsetX = 0.15;
  else if (letter === "E") offsetX = 0.35;

  let offsetZ = 0;
  if (num === 1) offsetZ = 0.35;
  else if (num === 2) offsetZ = 0.15;
  else if (num === 4) offsetZ = -0.15;
  else if (num === 5) offsetZ = -0.35;

  if (side === "left") offsetZ = -offsetZ;

  return [x + offsetX, y, z + offsetZ];
};

const PRECOMPUTED_MARKINGS = MARKING_LETTERS.flatMap((letter) =>
  [1, 2, 3, 4, 5].map((num) => {
    const zone = `${letter}${num}`;
    return {
      zone,
      rightPos: computeMarkingTuple(zone, "right", 0.02),
      leftPos: computeMarkingTuple(zone, "left", 0.03),
    };
  })
);

const StaticCourtMarkings = React.memo(function StaticCourtMarkings({
  level,
  profiMode,
}: {
  level: string;
  profiMode?: boolean;
}) {
  const showPlayerSide = level === "Schlag" || Boolean(profiMode);
  const showOpponentSide = level !== "Schlag";

  return (
    <group>
      {showPlayerSide &&
        PRECOMPUTED_MARKINGS.map(({ zone, rightPos }) => (
          <Text
            key={`right-${zone}`}
            position={rightPos}
            rotation={[-Math.PI / 2, 0, 0]}
            fontSize={0.45}
            color="#ffffff"
            fillOpacity={0.65}
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {zone}
          </Text>
        ))}
      {showOpponentSide &&
        PRECOMPUTED_MARKINGS.map(({ zone, leftPos }) => (
          <Text
            key={`left-${zone}`}
            position={leftPos}
            rotation={[-Math.PI / 2, 0, 0]}
            fontSize={0.4}
            color="#ffffff"
            fillOpacity={0.75}
            anchorX="center"
            anchorY="middle"
            material-toneMapped={false}
          >
            {zone}
          </Text>
        ))}
    </group>
  );
});

// Fixe Trainer-Kamera ohne laufende OrbitControls-Listener
function StaticTrainerCamera() {
  const { camera } = useThree();
  useEffect(() => {
    camera.position.set(0, 15.0, 20.0);
    camera.lookAt(0, 0, -2);
    camera.updateProjectionMatrix();
  }, [camera]);
  return null;
}

// ==========================================
// 2. SCHWEBENDE HOLOGRAMM-TEXTE
// ==========================================
const FloatingPrompts = React.memo(function FloatingPrompts({
  level,
  profiMode,
  selectedZone,
  selectedLaufZone,
  hasSubmitted,
}: Pick<Props, "level" | "profiMode" | "selectedZone" | "selectedLaufZone" | "hasSubmitted">) {
  const { t } = useTranslation();
  const zielZoneRef = useRef<any>(null);
  const laufZoneRef = useRef<any>(null);

  const showZielzone =
    !selectedZone && !hasSubmitted && level !== "Schlag" && level !== "Laufrichtung";
  const showLaufziel = Boolean(profiMode && !selectedLaufZone && !hasSubmitted);

  useFrame(({ clock }) => {
    if (!showZielzone && !showLaufziel) return;
    const elapsed = clock.getElapsedTime();
    const pulseOpacity = 0.6 + Math.sin(elapsed * 3) * 0.25;

    if (zielZoneRef.current) zielZoneRef.current.fillOpacity = pulseOpacity;
    if (laufZoneRef.current) laufZoneRef.current.fillOpacity = pulseOpacity;
  });

  if (!showZielzone && !showLaufziel) return null;

  return (
    <group>
      {showZielzone && (
        <Text
          ref={zielZoneRef}
          position={[0, 1.0, -4.5]}
          rotation={[-Math.PI / 4, 0, 0]}
          fontSize={0.6}
          color="#38bdf8"
          anchorX="center"
          anchorY="middle"
          letterSpacing={0.15}
          fontWeight="bold"
          material-toneMapped={false}
        >
          {t("sc25_select_target_zone")}
        </Text>
      )}

      {showLaufziel && (
        <Text
          ref={laufZoneRef}
          position={[0, 1.0, 4.5]}
          rotation={[-Math.PI / 4, 0, 0]}
          fontSize={0.6}
          color="#c084fc"
          anchorX="center"
          anchorY="middle"
          letterSpacing={0.15}
          fontWeight="bold"
          material-toneMapped={false}
        >
          {t("sc25_select_run_zone")}
        </Text>
      )}
    </group>
  );
});

// ==========================================
// 3. LED-PANEL (ABSOLUT SYNCHRON ZUR UI)
// ==========================================
function StadiumLEDScreen(props: Props) {
  const { lang, t } = useTranslation();
  const [motivationKey, setMotivationKey] = useState<TranslationKey>("sc25_mot_1");
  const [domSuccess, setDomSuccess] = useState<boolean | null>(null);

  useEffect(() => {
    if (props.hasSubmitted) {
      setMotivationKey(MOTIVATION_KEYS[Math.floor(Math.random() * MOTIVATION_KEYS.length)]);

      if (typeof props.isCorrect === "boolean") {
        setDomSuccess(props.isCorrect);
        return undefined;
      }

      const checkDOM = () => {
        const text = document.body.textContent?.toUpperCase() || "";
        if (
          text.includes("AUFGABE GELÖST") ||
          text.includes("TASK SOLVED") ||
          text.includes("TAREA COMPLETADA") ||
          text.includes("MISSION ERFOLGREICH") ||
          text.includes("MISSION ACCOMPLISHED") ||
          text.includes("MISIÓN CUMPLIDA") ||
          text.includes("PERFEKTER SPIELZUG") ||
          text.includes("PERFECT PLAY") ||
          text.includes("JUGADA PERFECTA") ||
          text.includes("TAGES-CHALLENGE GEMEISTERT") ||
          text.includes("DAILY CHALLENGE MASTERED") ||
          text.includes("RETO DIARIO SUPERADO") ||
          text.includes("NÄCHSTER SCHRITT") ||
          text.includes("NEXT STEP") ||
          text.includes("SIGUIENTE PASO")
        ) {
          setDomSuccess(true);
        }
      };

      checkDOM();
      const timer1 = setTimeout(checkDOM, 100);
      const timer2 = setTimeout(checkDOM, 2000);
      return () => {
        clearTimeout(timer1);
        clearTimeout(timer2);
      };
    } else {
      setDomSuccess(null);
      return undefined;
    }
  }, [props.hasSubmitted, props.turnResult, props.isCorrect]);

  const localizedLevel =
    props.level === "Strategie"
      ? t("sc25_lvl_strategy")
      : formatLevelName(props.level, lang).toUpperCase();

  let screenText = localizedLevel;
  let textColor = "text-white";
  let glowColor = "drop-shadow-[0_0_15px_rgba(14,165,233,0.6)]";

  let subText = t("trainer_title").toUpperCase();
  let subTextColor = "text-sky-400";
  let textSize = "text-3xl";
  let textTransform = "uppercase";

  if (props.feedbackMsg) {
    screenText = props.feedbackMsg;
    glowColor = "drop-shadow-[0_0_20px_rgba(239,68,68,0.8)]";
    subText = t("sc25_tactic_correction");
    subTextColor = "text-red-400";
    textSize = screenText.length > 20 ? "text-[1.1rem] px-4 leading-relaxed" : "text-3xl";
    textTransform = "normal-case";
  } else if (props.hasSubmitted) {
    let isSuccess = false;

    if (typeof props.isCorrect === "boolean") {
      isSuccess = props.isCorrect;
    } else {
      const selZone = (props.selectedZone || "").trim().toUpperCase();
      const selLauf = (props.selectedLaufZone || "").trim().toUpperCase();
      const best = (props.bestZones || []).map((z) => z.trim().toUpperCase());
      const accept = (props.acceptableZones || []).map((z) => z.trim().toUpperCase());
      const perfLauf = (props.perfectLaufZone || "").trim().toUpperCase();
      const acceptLauf = (props.acceptableLaufZones || []).map((z) => z.trim().toUpperCase());
      const currentLevel = (props.level || "").trim().toLowerCase();

      if (currentLevel === "laufrichtung") {
        isSuccess = perfLauf === selLauf || acceptLauf.includes(selLauf);
      } else if (props.profiMode) {
        const needsTarget = best.length > 0 || accept.length > 0;
        const needsLauf = perfLauf !== "" || acceptLauf.length > 0;
        const targetOk = !needsTarget || best.includes(selZone) || accept.includes(selZone);
        const laufOk = !needsLauf || perfLauf === selLauf || acceptLauf.includes(selLauf);
        isSuccess = targetOk && laufOk;
      } else if (currentLevel === "schlag") {
        if (selZone && (best.includes(selZone) || accept.includes(selZone))) {
          isSuccess = true;
        } else {
          const res = (props.turnResult || "").toLowerCase();
          const hasError =
            res.startsWith("falsch") ||
            res.startsWith("leider") ||
            res.startsWith("schade") ||
            res.includes("falsche wahl") ||
            res.includes("nicht optimal");
          isSuccess = !hasError && res.length > 0;
        }
      } else {
        isSuccess = best.includes(selZone) || accept.includes(selZone);
      }

      if (domSuccess === true) {
        isSuccess = true;
      }
    }

    if (isSuccess) {
      screenText = t(motivationKey);
      glowColor = "drop-shadow-[0_0_20px_rgba(52,211,153,0.8)]";
      subText = t("sc25_right_choice");
      subTextColor = "text-emerald-400";
      textSize = "text-4xl";
    } else {
      screenText = props.turnResult ? props.turnResult : t("sc25_wrong_choice");
      glowColor = "drop-shadow-[0_0_20px_rgba(239,68,68,0.8)]";
      subText = t("sc25_tactic_correction");
      subTextColor = "text-red-400";
      textSize = screenText.length > 20 ? "text-[1.1rem] px-4 leading-relaxed" : "text-3xl";
      textTransform = screenText.length > 20 ? "normal-case" : "uppercase";
    }
  }

  return (
    <group position={[0.25, 6.38, -11.7]} rotation={[0, 0, 0]}>
      <Html transform scale={0.78} className="pointer-events-none select-none taktik-screen">
        <div className="w-[400px] h-[200px] flex flex-col justify-center items-center bg-[#040914] border border-cyan-900/50 p-2 rounded-xl shadow-[0_10px_30px_rgba(0,0,0,0.5)] relative overflow-hidden">
          <div className="absolute top-0 left-0 w-full h-[1px] bg-gradient-to-r from-transparent via-cyan-500/80 to-transparent" />
          <p className={`text-sm font-bold tracking-[0.2em] uppercase mb-3 ${subTextColor}`}>
            {subText}
          </p>
          <h2 className={`${textSize} font-black text-center ${textColor} ${glowColor} ${textTransform}`}>
            {screenText}
          </h2>
        </div>
      </Html>
    </group>
  );
}

// ==========================================
// 4. HAUPTKOMPONENTE
// ==========================================
export default function ScenarioCourt25(props: Props) {
  const { t } = useTranslation();
  const [playerName, setPlayerName] = useState(
    () => localStorage.getItem("tacpadel_display_name") || t("guest_name")
  );
  const [ecoMode, setEcoMode] = useState<boolean>(() => isEcoModeEnabled());

  useEffect(() => {
    const fetchName = async () => {
      try {
        // Offline-sicher: Session lokal auslesen statt Netzwerk-Call via getUser()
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

        if (navigator.onLine) {
          const { data: profileData } = await supabase
            .from("user_stats")
            .select("display_name")
            .eq("id", user.id)
            .maybeSingle();

          if (profileData?.display_name) {
            name = profileData.display_name;
            localStorage.setItem("tacpadel_display_name", name);
          }
        }

        setPlayerName(name);
      } catch (error) {
        console.error("Fehler beim Laden des Spielernamens:", error);
      }
    };
    fetchName();
  }, [t]);

  return (
    <div className="relative w-full h-full bg-[#060913] overflow-hidden select-none tactical-25-container">
      <div className="absolute inset-0 w-full h-full z-0 pointer-events-auto min-h-[250px]">
        <Canvas
          dpr={ecoMode ? 1.0 : [1, 1.5]}
          camera={{ position: [0, 15.0, 20.0], fov: 52 }}
          gl={{
            antialias: false,
            toneMapping: THREE.ACESFilmicToneMapping,
            toneMappingExposure: 1.0,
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
          className="w-full h-full"
        >
          <color attach="background" args={["#010205"]} />
          <StaticTrainerCamera />

          <ambientLight intensity={0.1} color="#080d1e" />
          <directionalLight position={[0, 20, -10]} intensity={1.2} color="#ffffff" castShadow={false} />

          {/* Lokales Environment ohne externes HDR-CDN (erhält den helleren Trainer-Look) */}
          <Environment resolution={128} frames={1} environmentIntensity={0.5}>
            <Lightformer
              form="rect"
              intensity={2.4}
              color="#f8fafc"
              position={[0, 14, 2]}
              rotation={[Math.PI / 2, 0, 0]}
              scale={[24, 32, 1]}
            />
            <Lightformer
              form="rect"
              intensity={1.4}
              color="#bae6fd"
              position={[-14, 6, -4]}
              rotation={[0, Math.PI / 2, 0]}
              scale={[22, 10, 1]}
            />
            <Lightformer
              form="rect"
              intensity={1.4}
              color="#fde68a"
              position={[14, 6, -4]}
              rotation={[0, -Math.PI / 2, 0]}
              scale={[22, 10, 1]}
            />
            <Lightformer
              form="rect"
              intensity={0.9}
              color="#1e293b"
              position={[0, -6, 0]}
              rotation={[-Math.PI / 2, 0, 0]}
              scale={[32, 32, 1]}
            />
          </Environment>

          <Suspense
            fallback={
              <Html center className="text-white text-xs font-bold tracking-widest uppercase">
                {t("court_loading_arena")}
              </Html>
            }
          >
            <Effects lowQuality={ecoMode} />
            <CourtFloor
              serverId={props.hitterId}
              playerScore={props.playerScore}
              aiScore={props.aiScore}
              isAiActive={props.isAiActive}
              phase={props.phase}
              isTimerPhase={props.isTimerPhase}
              isPlayerTeamServe={props.isPlayerTeamServe}
              playerName={playerName}
              hideCrowd={true}
              hideScoreboard={true}
            />

            <StaticCourtMarkings level={props.level} profiMode={props.profiMode} />

            <FloatingPrompts
              level={props.level}
              profiMode={props.profiMode}
              selectedZone={props.selectedZone}
              selectedLaufZone={props.selectedLaufZone}
              hasSubmitted={props.hasSubmitted}
            />

            <StadiumLEDScreen {...props} />

            <TacticalData {...(props as any)} hidePlayerLabels={true} />
          </Suspense>
        </Canvas>
      </div>
    </div>
  );
}
