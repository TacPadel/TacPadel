import React, { useState, useRef, useEffect, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import ScenarioCourt3D from "../components/ScenarioCourt3D/ScenarioCourt3D";
import { AI_PROFILES } from "../engine/AiProfiles";
import { GamePhase, TurnResult } from "../engine/GameLogic";
import { useTranslation, formatShotName, AppLanguage } from "../lib/i18n";

interface GameTutorialProps {
  onComplete: () => void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const TUTORIAL_STEPS: Record<AppLanguage, { title: string; text: string }[]> = {
  de: [
    {
      title: "1. Aufschlag & Netz erobern",
      text: "Plane vor jedem Schlag 3 Dinge: Schlagtyp (Aufschlag), Zielzone diagonal (B3) und deinen Laufweg nach vorne ans Netz (D4).",
    },
    {
      title: "2. Aufschlag ausführen",
      text: "Der Ball fliegt diagonal ins gegnerische Feld, während du sofort ans Netz (D4) aufrückst. Jetzt bereitet die KI ihren Return vor.",
    },
    {
      title: "3. Scheibe lesen & Abfang-Felder",
      text: "Der gegnerische Drive fliegt tief ans Glas! Bis 3.000 TacScore helfen dir die farbigen Felder. Nach Scheibenkontakt zählen nur noch die orangen Rebound-Felder (E1).",
    },
    {
      title: "4. Konter nach der Scheibe planen",
      text: "Stark abgefangen – nach der Scheibe hast du alle Optionen (Lob, Drive, Chiquita). Wir spielen einen tiefen Lob nach A1 und rücken wieder ans Netz (D4) vor.",
    },
    {
      title: "5. Tiefer Lob & Netz zurückerobern",
      text: "Der Lob segelt über die Gegner hinweg ans Glas und ihr übernehmt wieder das Netz! Ab 3.000 TacScore liest die KI wie ein Profi und die Feldhilfe schaltet sich ab.",
    },
  ],
  en: [
    {
      title: "1. Plan Serve & Take the Net",
      text: "Before every stroke, pick 3 things: Shot type (Serve), diagonal target zone (B3), and your run forward to the net (D4).",
    },
    {
      title: "2. Execute Serve",
      text: "The ball travels diagonally into the service box while you move up to the net (D4). Now the AI prepares its return.",
    },
    {
      title: "3. Read the Glass & Intercept Zones",
      text: "The opponent drives deep to the glass! Below 3,000 TacScore, colored zones guide you. Once the ball hits the glass, only the orange rebound zones (E1) remain valid.",
    },
    {
      title: "4. Plan Counter Off the Glass",
      text: "Cleanly caught off the glass — now you have full control (Lob, Drive, Chiquita). We lift a deep Lob to A1 and retake the net (D4).",
    },
    {
      title: "5. Deep Lob & Retake the Net",
      text: "Your lob clears the opponents to the back glass and you reclaim the net! Above 3,000 TacScore, the AI plays smart padel and the zone guide turns off.",
    },
  ],
  es: [
    {
      title: "1. Planifica el saque y sube a la red",
      text: "Antes de golpear elige 3 cosas: tipo de golpe (Saque), zona diagonal (B3) y tu carrera hacia la red (D4).",
    },
    {
      title: "2. Ejecuta el saque",
      text: "La bola vuela en diagonal al cuadro rival mientras subes a la red (D4). Ahora la IA prepara su resto.",
    },
    {
      title: "3. Lee el cristal y las zonas de defensa",
      text: "¡El rival golpea profundo al cristal! Por debajo de 3.000 TacScore las zonas de colores te guían. Al tocar el cristal, solo valen las zonas naranjas de rebote (E1).",
    },
    {
      title: "4. Planifica tras el cristal",
      text: "Bien defendido tras el cristal: tienes todas las opciones (Globo, Drive, Chiquita). Jugamos un Globo profundo a A1 y recuperamos la red (D4).",
    },
    {
      title: "5. Globo profundo y red recuperada",
      text: "¡El globo supera a los rivales hacia el fondo y recuperáis la red! Desde 3.000 TacScore la IA lee el pádel como un pro y la ayuda visual se desactiva.",
    },
  ],
};

function InterceptColorLegend({
  lang,
  compact = false,
  glassLocked = false,
}: {
  lang: AppLanguage;
  compact?: boolean;
  glassLocked?: boolean;
}) {
  const labels =
    lang === "en"
      ? {
          title: "INTERCEPT ZONES (< 3,000 TS)",
          green: "Before glass",
          yellow: "Before & after",
          orange: "After glass",
          note: "Once the ball hits the glass, front zones lock — catch it on orange!",
        }
      : lang === "es"
      ? {
          title: "ZONAS DE DEFENSA (< 3.000 TS)",
          green: "Antes cristal",
          yellow: "Antes y después",
          orange: "Tras cristal",
          note: "Al tocar el cristal se bloquea delante: ¡atrápala en naranja!",
        }
      : {
          title: "ABFANG-FELDER (< 3.000 TS)",
          green: "Vor Scheibe",
          yellow: "Vor & nach Glas",
          orange: "Nach Scheibe",
          note: "Nach Scheibenkontakt sperren vordere Felder – nur noch Orange zählt!",
        };

  return (
    <div
      className={`w-full rounded-xl border transition-colors ${
        glassLocked
          ? "bg-orange-950/35 border-orange-500/60"
          : "bg-slate-900/70 border-slate-700/80"
      } ${compact ? "p-2" : "p-3"}`}
    >
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <span className="text-[9px] font-black uppercase tracking-widest text-cyan-300">
          🎨 {labels.title}
        </span>
        {glassLocked && (
          <span className="text-[8px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded bg-orange-500/20 border border-orange-400/60 text-orange-300 animate-pulse">
            {lang === "en"
              ? "🪟 GLASS LOCK!"
              : lang === "es"
              ? "🪟 ¡CRISTAL!"
              : "🪟 SCHEIBE BERÜHRT!"}
          </span>
        )}
      </div>

      <div className="grid grid-cols-3 gap-1.5 text-[9px] sm:text-[10px] font-bold">
        <div
          className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border transition-opacity ${
            glassLocked
              ? "bg-emerald-950/20 border-emerald-800/30 text-slate-500 opacity-45"
              : "bg-emerald-950/40 border-emerald-500/50 text-emerald-300"
          }`}
        >
          <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500 shrink-0 shadow-[0_0_6px_rgba(34,197,94,0.8)]" />
          <span className="truncate">{labels.green}</span>
        </div>

        <div
          className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border transition-opacity ${
            glassLocked
              ? "bg-amber-950/20 border-amber-800/30 text-slate-500 opacity-45"
              : "bg-yellow-950/40 border-yellow-500/50 text-yellow-300"
          }`}
        >
          <span className="w-2.5 h-2.5 rounded-sm bg-yellow-400 shrink-0 shadow-[0_0_6px_rgba(234,179,8,0.8)]" />
          <span className="truncate">{labels.yellow}</span>
        </div>

        <div
          className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border transition-all ${
            glassLocked
              ? "bg-orange-950/70 border-orange-400 text-orange-200 shadow-[0_0_10px_rgba(249,115,22,0.45)]"
              : "bg-orange-950/40 border-orange-500/50 text-orange-300"
          }`}
        >
          <span className="w-2.5 h-2.5 rounded-sm bg-orange-500 shrink-0 shadow-[0_0_6px_rgba(249,115,22,0.8)]" />
          <span className="truncate">{labels.orange}</span>
        </div>
      </div>

      {!compact && (
        <p className="text-[10px] text-slate-400 mt-1.5 leading-snug">{labels.note}</p>
      )}
    </div>
  );
}

export default function GameTutorial({ onComplete }: GameTutorialProps) {
  const { lang, t } = useTranslation();

  const [showIntroModal, setShowIntroModal] = useState(true);
  const [stepIndex, setStepIndex] = useState(0);
  const [isAnimating, setIsAnimating] = useState(false);
  const [hasHitGlass, setHasHitGlass] = useState(false);
  const [caughtAfterGlass, setCaughtAfterGlass] = useState(false);

  const runIdRef = useRef(0);
  const interceptWaiterRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      interceptWaiterRef.current = null;
    };
  }, []);

  const currentStepContent = (TUTORIAL_STEPS[lang] || TUTORIAL_STEPS.de)[stepIndex] ||
    TUTORIAL_STEPS.de[0];

  // --- FAKE ACTION BAR STATES ---
  const [mockUi, setMockUi] = useState({
    run: "D4" as string | null,
    target: "B3" as string | null,
    shot: "AUFSCHLAG" as string | null,
    showTimer: false,
  });

  // --- 3D COURT STATES ---
  const [phase, setPhase] = useState<GamePhase>("player_planning");
  const [turnResult, setTurnResult] = useState<TurnResult>(null);
  const [timerDuration, setTimerDuration] = useState(2500);

  const [tutZone, setTutZone] = useState<string | null>("B3");
  const [tutLauf, setTutLauf] = useState<string | null>("D4");
  const [tutShot, setTutShot] = useState<string | null>("AUFSCHLAG");

  // Initialer State: Du servierst von D1 diagonal auf B3 und rückst nach D4 ans Netz auf
  const [courtState, setCourtState] = useState({
    you: "D1",
    partner: "B4",
    opp1: "B1",
    opp2: "D2",
    ball: { side: "left" as "left" | "right", zone: "D1", type: "PREPARE_SERVE" },
  });

  const isTimerPhase = phase === "timer_running";
  const isAiActive = phase === "ai_prepare" || phase === "timer_running";
  const isAnimPhase = phase === "player_animating" || phase === "timer_running";

  const handleTutorialGlassHit = useCallback(() => {
    setHasHitGlass(true);
  }, []);

  const handleTutorialBallIntercepted = useCallback(() => {
    setCaughtAfterGlass(true);
    if (interceptWaiterRef.current) {
      const resolve = interceptWaiterRef.current;
      interceptWaiterRef.current = null;
      resolve();
    }
  }, []);

  // =========================================================================
  // DAS REGIE-SKRIPT: ZEIGT AUFSCHLAG, SCHEIBEN-SPERRE & KONTER NACH SCHEIBE
  // =========================================================================
  const runStepAnimation = async (nextStep: number) => {
    const myRunId = ++runIdRef.current;
    const isStale = () => runIdRef.current !== myRunId;

    setIsAnimating(true);
    setStepIndex(nextStep);

    // -------------------------------------------------------------------------
    // SCHRITT 2: AUFSCHLAG AUSFÜHREN (D1 -> B3, du läufst ans Netz nach D4)
    // -------------------------------------------------------------------------
    if (nextStep === 1) {
      setHasHitGlass(false);
      setCaughtAfterGlass(false);
      setTimerDuration(2400);
      setTurnResult("success");
      setPhase("player_animating");

      setCourtState({
        you: "D4",
        partner: "B4",
        opp1: "B1",
        opp2: "D2",
        ball: { side: "left", zone: "D1", type: "AUFSCHLAG" },
      });

      await sleep(2500);
      if (isStale()) return;

      setPhase("ai_prepare");
      setTurnResult(null);
      setTutZone(null);
      setTutLauf(null);
      setTutShot(null);
      setCourtState({
        you: "D4",
        partner: "B4",
        opp1: "B3",
        opp2: "D2",
        ball: { side: "right", zone: "B3", type: "AUFSCHLAG" },
      });
    }

    // -------------------------------------------------------------------------
    // SCHRITT 3: GEGNER-DRIVE ANS GLAS (B3 -> D1 -> Scheibe -> E1)
    // Zeigt live Grün / Gelb / Orange + Scheiben-Sperre + Abfangen nach der Scheibe!
    // -------------------------------------------------------------------------
    else if (nextStep === 2) {
      setHasHitGlass(false);
      setCaughtAfterGlass(false);
      setMockUi({ run: null, target: null, shot: null, showTimer: false });
      await sleep(250);
      if (isStale()) return;

      const demoDurationMs = 5400;
      setTimerDuration(demoDurationMs);
      setTutZone("D1");
      setTutLauf(null);
      setMockUi({ run: null, target: null, shot: null, showTimer: true });

      setCourtState({
        you: "D4",
        partner: "B4",
        opp1: "B3",
        opp2: "D3",
        ball: { side: "right", zone: "B3", type: "DRIVE" },
      });
      setPhase("timer_running");

      // Kurz warten, damit alle 3 Zonenfarben (Grün, Gelb, Orange) sichtbar sind
      await sleep(1450);
      if (isStale()) return;

      // Spieler wählt die orange Rebound-Zone E1 und läuft nach hinten
      setTutLauf("E1");
      setMockUi((prev) => ({ ...prev, run: "E1" }));

      // Warten bis der Ball real nach der Scheibe in E1 abgefangen wird (oder Fallback-Timer)
      await new Promise<void>((resolve) => {
        interceptWaiterRef.current = resolve;
        setTimeout(() => {
          if (interceptWaiterRef.current === resolve) {
            interceptWaiterRef.current = null;
            resolve();
          }
        }, 4200);
      });
      if (isStale()) return;

      setCaughtAfterGlass(true);
      setMockUi((prev) => ({ ...prev, showTimer: false }));
    }

    // -------------------------------------------------------------------------
    // SCHRITT 4: KONTER NACH DER SCHEIBE PLANEN (Aus E1 -> Lob nach A1, Lauf D4)
    // -------------------------------------------------------------------------
    else if (nextStep === 3) {
      setPhase("player_planning");
      setHasHitGlass(false);
      setCaughtAfterGlass(true);
      setMockUi({ run: null, target: null, shot: null, showTimer: false });
      setTutZone(null);
      setTutLauf(null);
      setTutShot(null);

      setCourtState({
        you: "E1",
        partner: "B4",
        opp1: "B3",
        opp2: "D3",
        ball: { side: "left", zone: "E1", type: "DRIVE" },
      });

      await sleep(550);
      if (isStale()) return;
      setMockUi((prev) => ({ ...prev, run: "D4" }));
      setTutLauf("D4");

      await sleep(550);
      if (isStale()) return;
      setMockUi((prev) => ({ ...prev, target: "A1" }));
      setTutZone("A1");

      await sleep(550);
      if (isStale()) return;
      setMockUi((prev) => ({ ...prev, shot: "LOB" }));
      setTutShot("LOB");

      await sleep(350);
    }

    // -------------------------------------------------------------------------
    // SCHRITT 5: TIEFEN LOB AUSFÜHREN (E1 -> A1, du eroberst das Netz D4 zurück!)
    // -------------------------------------------------------------------------
    else if (nextStep === 4) {
      setTimerDuration(2800);
      setTurnResult("perfect");
      setPhase("player_animating");

      setCourtState({
        you: "D4",
        partner: "B4",
        opp1: "B3",
        opp2: "D3",
        ball: { side: "left", zone: "E1", type: "LOB" },
      });

      await sleep(2700);
    }

    if (!isStale()) {
      setIsAnimating(false);
    }
  };

  const handleNextClick = () => {
    if (stepIndex < 4) {
      runStepAnimation(stepIndex + 1);
    } else {
      onComplete();
    }
  };

  return (
    <div
      className="w-full flex-1 flex flex-col bg-[#050b18] rounded-2xl border border-slate-900 shadow-2xl select-none relative overflow-hidden"
      style={{ height: "calc(100dvh - 150px)", minHeight: "600px" }}
    >
      {/* =================================================== */}
      {/* 0. INTRO MODAL (INKL. FARB-LEGENDE FÜR ABFANG-FELDER) */}
      {/* =================================================== */}
      <AnimatePresence>
        {showIntroModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-[100] flex items-center justify-center p-4 bg-black/90 backdrop-blur-md pointer-events-auto overflow-y-auto"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 20 }}
              className="bg-[#050b18] border border-orange-500/50 p-5 sm:p-7 rounded-2xl shadow-[0_0_50px_rgba(255,119,0,0.2)] max-w-lg w-full flex flex-col gap-4 relative overflow-hidden my-auto"
            >
              <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-orange-500 to-red-500" />

              <div className="text-center">
                <span className="inline-block px-3 py-1 mb-2 rounded-full bg-orange-500/10 border border-orange-500/30 text-[10px] font-black text-orange-400 uppercase tracking-widest">
                  {t("gtut_badge")}
                </span>
                <h2 className="text-xl sm:text-2xl font-black text-white uppercase tracking-widest">
                  {t("gtut_intro_title")}
                </h2>
                <p className="text-orange-400 text-xs sm:text-sm font-bold tracking-wider mt-1">
                  {t("gtut_intro_sub")}
                </p>
              </div>

              <div className="flex flex-col gap-2.5 text-sm text-slate-300">
                <div className="flex gap-3.5 items-start bg-slate-900/50 p-2.5 sm:p-3 rounded-xl border border-slate-800">
                  <div className="w-7 h-7 rounded-full bg-slate-800 flex items-center justify-center shrink-0 font-black text-white text-xs">
                    1
                  </div>
                  <div>
                    <p className="font-bold text-white text-xs sm:text-sm mb-0.5">
                      {t("gtut_intro_s1_title")}
                    </p>
                    <p className="leading-snug text-[11px] sm:text-xs text-slate-300">
                      {t("gtut_intro_s1_desc")}
                    </p>
                  </div>
                </div>

                <div className="flex gap-3.5 items-start bg-slate-900/50 p-2.5 sm:p-3 rounded-xl border border-slate-800">
                  <div className="w-7 h-7 rounded-full bg-slate-800 flex items-center justify-center shrink-0 font-black text-white text-xs">
                    2
                  </div>
                  <div>
                    <p className="font-bold text-white text-xs sm:text-sm mb-0.5">
                      {t("gtut_intro_s2_title")}
                    </p>
                    <p className="leading-snug text-[11px] sm:text-xs text-slate-300">
                      {t("gtut_intro_s2_desc")}
                    </p>
                  </div>
                </div>

                <div className="flex gap-3.5 items-start bg-slate-900/50 p-2.5 sm:p-3 rounded-xl border border-slate-800">
                  <div className="w-7 h-7 rounded-full bg-slate-800 flex items-center justify-center shrink-0 font-black text-white text-xs">
                    3
                  </div>
                  <div>
                    <p className="font-bold text-white text-xs sm:text-sm mb-0.5">
                      {t("gtut_intro_s3_title")}
                    </p>
                    <p className="leading-snug text-[11px] sm:text-xs text-slate-300">
                      {t("gtut_intro_s3_desc")}
                    </p>
                  </div>
                </div>

                {/* Kompakte Farb-Legende für die Abfang-Felder (< 3.000 TacScore) */}
                <InterceptColorLegend lang={lang} />
              </div>

              <div className="flex flex-col gap-2 mt-0.5">
                <button
                  onClick={() => setShowIntroModal(false)}
                  className="w-full py-3.5 bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-500 hover:to-red-500 text-white rounded-xl font-black text-xs sm:text-sm tracking-[0.15em] uppercase shadow-[0_0_20px_rgba(255,119,0,0.3)] hover:scale-[1.02] active:scale-95 transition-all"
                >
                  {t("gtut_btn_watch")}
                </button>
                <button
                  onClick={onComplete}
                  className="w-full py-2 text-slate-500 hover:text-slate-300 font-bold text-[10px] uppercase tracking-widest transition-colors"
                >
                  {t("gtut_btn_skip")}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ========================================= */}
      {/* 1. OBERER BEREICH: 3D COURT (FLEX-1)      */}
      {/* ========================================= */}
      <div className="relative w-full flex-1 overflow-hidden pointer-events-none bg-[#030611]">
        {/* Kleines Banner oben am Rand */}
        <div className="absolute top-3 left-3 right-3 z-30 flex justify-between items-center pointer-events-auto">
          <div className="bg-cyan-950/80 backdrop-blur-md border border-cyan-500/40 px-3 py-1 rounded-full flex items-center gap-2 shadow-lg">
            <span className="text-xs">🎓</span>
            <span className="text-[10px] font-black text-cyan-300 uppercase tracking-widest">
              {t("gtut_top_badge")}
            </span>
          </div>
          <button
            onClick={onComplete}
            className="bg-slate-900/80 hover:bg-slate-800 backdrop-blur-md border border-slate-700 px-3 py-1 rounded-full text-[9px] font-bold text-slate-400 hover:text-white uppercase tracking-wider transition-all"
          >
            {t("gtut_btn_exit")}
          </button>
        </div>

        <div className="absolute inset-0 z-10">
          <ScenarioCourt3D
            key="tutorial-court-static"
            arenaModel="/TacPadel.glb"
            playIntro={false}
            gameOver={false}
            level="Spielzug"
            positions={courtState as any}
            hasSubmitted={isAnimPhase}
            bestZones={[]}
            acceptableZones={[]}
            profiMode={false}
            aiDifficulty={1500}
            selectedZone={phase === "ai_prepare" ? null : tutZone}
            selectedLaufZone={tutLauf}
            selectedPartnerZone={null}
            activeChar={isAiActive ? "opp1" : "you"}
            hitterId={isAiActive ? "opp1" : "you"}
            isTimerActive={isTimerPhase}
            turnResult={turnResult}
            previewShot={phase === "player_planning" ? tutShot : null}
            timerDuration={timerDuration}
            onGlassHit={handleTutorialGlassHit}
            onBallIntercepted={handleTutorialBallIntercepted}
            onZoneClick={() => {}}
            onLaufZoneClick={() => {}}
            onPlayerClick={() => {}}
            playerScore={0}
            aiScore={0}
            isAiActive={isAiActive}
            phase={phase}
            isTimerPhase={isTimerPhase}
            isPlayerTeamServe={true}
            hidePlayerLabels={false}
            showZoneLabels={true}
            showCourtMarkings={true}
            userTeamName={t("gtut_team_name")}
            activeAiProfile={AI_PROFILES[0]}
          />
        </div>
      </div>

      {/* ========================================= */}
      {/* 2. MITTLERER BEREICH: ACTION BAR          */}
      {/* ========================================= */}
      <div className="w-full z-40 bg-[#050b18] border-t border-slate-700 p-2 sm:p-3 shrink-0 shadow-[0_-10px_30px_rgba(0,0,0,0.8)] pointer-events-none">
        <div className="max-w-2xl mx-auto flex flex-col gap-2">
          {/* Fake Timer Header inkl. Live-Badge nach Scheibenkontakt */}
          <div className="flex items-center justify-between px-1 mb-0.5 mt-0.5 gap-2">
            <div className="flex items-center gap-2 truncate">
              <span className="text-[9px] font-black tracking-widest uppercase text-purple-400">
                {isTimerPhase ? t("gtut_react_incoming") : t("gtut_you_hitter")}
              </span>
              {caughtAfterGlass && stepIndex >= 2 && stepIndex <= 3 && (
                <span className="text-[8px] font-black uppercase tracking-wider px-2 py-0.5 rounded border bg-orange-950/60 border-orange-500/60 text-orange-300 shrink-0">
                  {lang === "en"
                    ? "🪟 AFTER GLASS"
                    : lang === "es"
                    ? "🪟 TRAS CRISTAL"
                    : "🪟 NACH SCHEIBE"}
                </span>
              )}
            </div>
            <div className="w-2/5 sm:w-1/2 bg-slate-900 rounded-full h-1.5 overflow-hidden border border-slate-800 shrink-0">
              <motion.div
                key={`timer-${mockUi.showTimer}-${stepIndex}`}
                initial={{ width: "100%" }}
                animate={{ width: mockUi.showTimer ? "0%" : "100%" }}
                transition={{
                  duration: mockUi.showTimer ? timerDuration / 1000 : 0,
                  ease: "linear",
                }}
                className={`h-full ${
                  mockUi.showTimer
                    ? hasHitGlass
                      ? "bg-orange-500"
                      : "bg-emerald-500"
                    : "bg-slate-700 opacity-30"
                }`}
              />
            </div>
          </div>

          {/* Fake Auswahl-Buttons */}
          <div className="grid grid-cols-3 gap-1.5 mb-1">
            <div
              className={`p-1.5 rounded border text-center transition-colors duration-300 ${
                mockUi.run
                  ? "border-purple-500 bg-purple-950/40 shadow-[0_0_10px_rgba(168,85,247,0.3)]"
                  : "border-slate-800 bg-slate-900/40"
              }`}
            >
              <div className="text-[7px] font-black uppercase text-purple-400">
                {t("game_run_zone")}
              </div>
              <div className="text-[9px] font-bold text-white truncate">{mockUi.run || "-"}</div>
            </div>
            <div
              className={`p-1.5 rounded border text-center transition-colors duration-300 ${
                mockUi.target
                  ? "border-emerald-500 bg-emerald-950/40 shadow-[0_0_10px_rgba(16,185,129,0.3)]"
                  : "border-slate-800 bg-slate-900/40"
              }`}
            >
              <div className="text-[7px] font-black text-emerald-400 uppercase">
                {t("game_shot_target")}
              </div>
              <div className="text-[9px] font-bold text-white truncate">
                {mockUi.target || "-"}
              </div>
            </div>
            <div
              className={`p-1.5 rounded border text-center transition-colors duration-300 ${
                mockUi.shot
                  ? "border-orange-500 bg-orange-950/40 shadow-[0_0_10px_rgba(249,115,22,0.3)]"
                  : "border-slate-800 bg-slate-900/40"
              }`}
            >
              <div className="text-[7px] font-black text-orange-400 uppercase">
                {t("game_shot_label")}
              </div>
              <div className="text-[9px] font-bold text-white truncate">
                {mockUi.shot ? formatShotName(mockUi.shot, lang) : "-"}
              </div>
            </div>
          </div>

          {/* Fake Submit Button */}
          <button
            disabled
            className={`w-full py-2 font-black text-[10px] tracking-widest uppercase rounded-lg border transition-all ${
              isTimerPhase
                ? hasHitGlass
                  ? "bg-orange-950/50 text-orange-300 border-orange-500/60 animate-pulse"
                  : "bg-amber-950/40 text-amber-400 border-amber-500/50 animate-pulse"
                : phase === "player_animating"
                ? "bg-emerald-900/50 text-emerald-400 border-emerald-500/50"
                : "bg-gradient-to-r from-emerald-600 to-green-600 text-white border-emerald-400/50 shadow-[0_0_15px_rgba(16,185,129,0.3)]"
            }`}
          >
            {isTimerPhase
              ? t("gtut_choose_run_timer")
              : phase === "player_animating"
              ? t("gtut_ball_flying_short")
              : t("game_submit_move")}
          </button>
        </div>
      </div>

      {/* ========================================= */}
      {/* 3. UNTERER BEREICH: INFO TEXTBOX          */}
      {/* ========================================= */}
      <div className="w-full bg-[#030611] p-3.5 sm:p-5 shrink-0 border-t border-cyan-500/30 z-50">
        <AnimatePresence mode="wait">
          <motion.div
            key={stepIndex}
            initial={{ opacity: 0, x: -10 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 10 }}
            transition={{ duration: 0.2 }}
            className="w-full max-w-2xl mx-auto flex flex-col gap-2"
          >
            <div className="flex justify-between items-center mb-0.5">
              <span className="text-[9px] font-black text-cyan-400 uppercase tracking-widest bg-cyan-950/50 px-2 py-1 rounded border border-cyan-900/50">
                {t("gtut_step_word")} {stepIndex + 1} / 5
              </span>
            </div>

            <h2 className="text-sm sm:text-lg font-black text-white uppercase tracking-widest drop-shadow-[0_0_8px_rgba(255,255,255,0.2)]">
              {currentStepContent.title}
            </h2>

            <p className="text-slate-300 text-xs sm:text-sm leading-relaxed font-medium">
              {currentStepContent.text}
            </p>

            {/* Live-Farblegende direkt in Schritt 3, synchron zum Scheibenkontakt */}
            {stepIndex === 2 && (
              <InterceptColorLegend lang={lang} compact glassLocked={hasHitGlass} />
            )}

            <div className="flex justify-end pt-2 mt-0.5 border-t border-slate-800">
              <button
                onClick={handleNextClick}
                disabled={isAnimating}
                className={`w-full sm:w-auto px-6 py-3 font-black text-[10px] sm:text-xs tracking-[0.2em] uppercase rounded-xl transition-all ${
                  isAnimating
                    ? "bg-slate-800 text-slate-500 cursor-not-allowed"
                    : "bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white shadow-[0_0_15px_rgba(6,182,212,0.4)] hover:scale-105 active:scale-95"
                }`}
              >
                {isAnimating
                  ? t("gtut_anim_running")
                  : stepIndex === 4
                  ? t("gtut_finish_btn")
                  : t("gtut_next_btn")}
              </button>
            </div>
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
