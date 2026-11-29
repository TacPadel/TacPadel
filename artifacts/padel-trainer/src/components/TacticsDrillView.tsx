import React, { useRef, useState, useCallback, useMemo, useEffect } from "react";
import { useTranslation } from "../lib/i18n";
import { recordBoardDrill } from "../lib/tacticStats";
import {
  BOARD_V_WIDTH,
  BOARD_V_HEIGHT,
  PlaybookDraggableItem,
  SavedPlay,
} from "../lib/playbook";
import {
  STANDARD_DRILL_IDS,
  StandardDrillId,
  GeneratedDrill,
  generateStandardDrill,
  buildPlaybookDrill,
} from "../lib/drillGenerator";
import {
  GAP_THRESHOLD,
  WIDE_GAP_THRESHOLD,
  DEPTH_GAP_THRESHOLD,
  getDangerAngleCone,
  getLobControlPoint,
  getGlassBouncePoint,
} from "../lib/tacticsMath";

type DrillCategory = "all" | "standard" | "playbook";

type DrillPoolItem =
  | { source: "standard"; key: string; stdId: StandardDrillId }
  | { source: "playbook"; key: string; play: SavedPlay };

interface DrillCheck {
  label: string;
  ok: boolean;
}

interface DrillEvaluationResult {
  passed: boolean;
  checks: DrillCheck[];
}

interface TacticsDrillViewProps {
  userId: string | null;
  playbook: SavedPlay[];
  canCreateCustomDrills: boolean;
  hasAdvancedOverlays: boolean;
  onCreateInStudio: () => void;
}

const SVG_VIEW_X = -60;
const SVG_VIEW_Y = -60;
const SVG_VIEW_W = 500;
const SVG_VIEW_H = 880;
const AUTO_NEXT_DELAY_MS = 2800;

function isTargetOrComboTitle(title: string): boolean {
  const lower = title.toLowerCase();
  return (
    lower.includes("ziel") ||
    lower.includes("target") ||
    lower.includes("objetivo") ||
    lower.includes("chiquita") ||
    lower.includes("lob") ||
    lower.includes("globo")
  );
}

export default function TacticsDrillView({
  userId,
  playbook,
  canCreateCustomDrills,
  hasAdvancedOverlays,
  onCreateInStudio,
}: TacticsDrillViewProps) {
  const { lang, t } = useTranslation();
  const tr = useCallback(
    (de: string, en: string, es: string) =>
      lang === "en" ? en : lang === "es" ? es : de,
    [lang]
  );

  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<{ id: string; ox: number; oy: number } | null>(null);
  const lastDrillKeyRef = useRef<string | null>(null);
  const autoNextTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [category, setCategory] = useState<DrillCategory>("all");
  const [activeDrill, setActiveDrill] = useState<GeneratedDrill | null>(null);
  const [items, setItems] = useState<PlaybookDraggableItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [result, setResult] = useState<DrillEvaluationResult | null>(null);
  const [showSolution, setShowSolution] = useState<boolean>(false);
  const [autoNextPending, setAutoNextPending] = useState<boolean>(false);

  const clearAutoNext = useCallback(() => {
    if (autoNextTimerRef.current) {
      clearTimeout(autoNextTimerRef.current);
      autoNextTimerRef.current = null;
    }
    setAutoNextPending(false);
  }, []);

  useEffect(() => () => clearAutoNext(), [clearAutoNext]);

  useEffect(() => {
    if (!canCreateCustomDrills && category === "playbook") {
      setCategory("all");
    }
  }, [canCreateCustomDrills, category]);

  const playbookDrills = useMemo(() => {
    if (!canCreateCustomDrills) return [];
    return playbook.filter((p) => Boolean(p.isDrill));
  }, [playbook, canCreateCustomDrills]);

  const drillPool: DrillPoolItem[] = useMemo(() => {
    const stdPool: DrillPoolItem[] = STANDARD_DRILL_IDS.map((stdId) => ({
      source: "standard",
      key: `std_${stdId}`,
      stdId,
    }));
    const pbPool: DrillPoolItem[] = playbookDrills.map((play) => ({
      source: "playbook",
      key: `pb_${play.id}`,
      play,
    }));

    if (!canCreateCustomDrills) return stdPool;
    if (category === "standard") return stdPool;
    if (category === "playbook") return pbPool;
    return [...pbPool, ...stdPool];
  }, [category, playbookDrills, canCreateCustomDrills]);

  const loadNextRandomDrill = useCallback(() => {
    clearAutoNext();
    if (drillPool.length === 0) {
      setActiveDrill(null);
      setItems([]);
      setResult(null);
      setShowSolution(false);
      return;
    }

    const candidates =
      drillPool.length > 1 && lastDrillKeyRef.current
        ? drillPool.filter((entry) => entry.key !== lastDrillKeyRef.current)
        : drillPool;

    const chosen = candidates[Math.floor(Math.random() * candidates.length)];
    lastDrillKeyRef.current = chosen.key;

    const generated =
      chosen.source === "standard"
        ? generateStandardDrill(chosen.stdId, lang)
        : buildPlaybookDrill(chosen.play, lang, { remix: true });

    setActiveDrill(generated);
    setItems(generated.startItems.map((i) => ({ ...i })));
    setResult(null);
    setShowSolution(false);
  }, [drillPool, lang, clearAutoNext]);

  // Nur starten, wenn noch kein Drill geladen ist oder Kategorie/Sprache gewechselt wurde
  const prevInitKeyRef = useRef<string>("");
  useEffect(() => {
    const initKey = `${category}__${lang}__${drillPool.length > 0 ? "has" : "empty"}`;
    if (prevInitKeyRef.current !== initKey) {
      prevInitKeyRef.current = initKey;
      loadNextRandomDrill();
    }
  }, [category, lang, drillPool.length, loadNextRandomDrill]);

  const netX = BOARD_V_WIDTH / 2;
  const offsetX = 10 + (BOARD_V_WIDTH - 20) * 0.15;

  const allowsBallMove = useMemo(() => {
    if (!activeDrill) return false;
    const solBall = activeDrill.solutionItems?.find((i) => i.id === "ball");
    const startBall = activeDrill.startItems.find((i) => i.id === "ball");
    const ballMovedInSolution = Boolean(
      solBall && startBall && Math.hypot(solBall.x - startBall.x, solBall.y - startBall.y) > 25
    );
    return (
      ballMovedInSolution ||
      activeDrill.id.includes("target") ||
      activeDrill.id.includes("chiquita") ||
      activeDrill.id.includes("lob") ||
      isTargetOrComboTitle(activeDrill.title)
    );
  }, [activeDrill]);

  const isItemMovable = useCallback(
    (id: string) => {
      if (id === "a1" || id === "a2") return true;
      if (id === "ball") return allowsBallMove;
      return false;
    },
    [allowsBallMove]
  );

  const getPoint = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();

    let clientX = 0;
    let clientY = 0;
    if ("touches" in e) {
      const touch = e.touches[0] || e.changedTouches[0];
      if (touch) {
        clientX = touch.clientX;
        clientY = touch.clientY;
      }
    } else {
      clientX = e.clientX;
      clientY = e.clientY;
    }

    const vX = ((clientX - rect.left) / rect.width) * SVG_VIEW_W + SVG_VIEW_X;
    const vY = ((clientY - rect.top) / rect.height) * SVG_VIEW_H + SVG_VIEW_Y;

    return {
      x: BOARD_V_WIDTH - vY,
      y: vX,
    };
  }, []);

  const handleCourtPointerDown = useCallback(
    (e: React.MouseEvent | React.TouchEvent) => {
      if (!allowsBallMove) return;
      const pt = getPoint(e);
      if (pt.x <= netX + 12) return;

      if (e.cancelable) e.preventDefault();
      clearAutoNext();
      setResult(null);
      setShowSolution(false);

      const clampedX = Math.max(netX + 14, Math.min(BOARD_V_WIDTH - 16, pt.x));
      const clampedY = Math.max(16, Math.min(BOARD_V_HEIGHT - 16, pt.y));

      setItems((prev) =>
        prev.map((it) =>
          it.id === "ball" ? { ...it, x: clampedX, y: clampedY } : it
        )
      );
      dragRef.current = { id: "ball", ox: 0, oy: 0 };
      setActiveId("ball");
    },
    [allowsBallMove, getPoint, netX, clearAutoNext]
  );

  const onItemPointerDown = useCallback(
    (id: string, e: React.MouseEvent | React.TouchEvent) => {
      if (!isItemMovable(id)) return;
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();

      clearAutoNext();
      const pt = getPoint(e);
      const item = items.find((i) => i.id === id);
      if (!item) return;

      dragRef.current = { id, ox: pt.x - item.x, oy: pt.y - item.y };
      setActiveId(id);
      setResult(null);
      setShowSolution(false);
    },
    [isItemMovable, getPoint, items, clearAutoNext]
  );

  const onPointerMove = useCallback(
    (e: React.MouseEvent | React.TouchEvent) => {
      if (!dragRef.current) return;
      if (e.cancelable) e.preventDefault();

      const pt = getPoint(e);
      const { id, ox, oy } = dragRef.current;

      setItems((prev) =>
        prev.map((item) => {
          if (item.id !== id) return item;
          const minX = id === "ball" && allowsBallMove ? netX + 14 : 16;
          const maxX = id.startsWith("a") ? netX - 15 : BOARD_V_WIDTH - 16;
          const newX = Math.max(minX, Math.min(maxX, pt.x - ox));
          const newY = Math.max(16, Math.min(BOARD_V_HEIGHT - 16, pt.y - oy));
          return { ...item, x: newX, y: newY };
        })
      );
    },
    [getPoint, netX, allowsBallMove]
  );

  const onPointerUp = useCallback(() => {
    dragRef.current = null;
    setActiveId(null);
  }, []);

  const handleEvaluate = () => {
    if (!activeDrill) return;
    clearAutoNext();

    const a1 = items.find((i) => i.id === "a1");
    const a2 = items.find((i) => i.id === "a2");
    const b1 = items.find((i) => i.id === "b1");
    const b2 = items.find((i) => i.id === "b2");
    const ball = items.find((i) => i.id === "ball");
    if (!a1 || !a2 || !ball) return;

    const lateralGap = Math.abs(a1.y - a2.y);
    const depthGap = Math.abs(a1.x - a2.x);
    const avgX = (a1.x + a2.x) / 2;
    const avgY = (a1.y + a2.y) / 2;

    const solA1 = activeDrill.solutionItems?.find((i) => i.id === "a1");
    const solA2 = activeDrill.solutionItems?.find((i) => i.id === "a2");
    const solBall = activeDrill.solutionItems?.find((i) => i.id === "ball");
    const startBall = activeDrill.startItems.find((i) => i.id === "ball");

    const hasBallGoal = Boolean(
      allowsBallMove &&
        solBall &&
        startBall &&
        Math.hypot(solBall.x - startBall.x, solBall.y - startBall.y) > 25
    );

    const checks: DrillCheck[] = [];

    if (hasBallGoal && solBall) {
      const overNet = ball.x >= netX + 18;
      const distGoal = Math.hypot(ball.x - solBall.x, ball.y - solBall.y);
      const goalOk = overNet && distGoal <= 88;
      const oppDist =
        b1 && b2
          ? Math.min(
              Math.hypot(ball.x - b1.x, ball.y - b1.y),
              Math.hypot(ball.x - b2.x, ball.y - b2.y)
            )
          : 999;

      checks.push({
        label: tr("Schlagziel erreicht", "Shot target reached", "Objetivo alcanzado"),
        ok: goalOk,
      });
      checks.push({
        label: tr("Freie Lücke genutzt", "Open gap used", "Hueco libre usado"),
        ok: overNet && oppDist >= 52,
      });
    }

    if (solA1 && solA2) {
      const distA1 = Math.hypot(a1.x - solA1.x, a1.y - solA1.y);
      const distA2 = Math.hypot(a2.x - solA2.x, a2.y - solA2.y);
      checks.push({ label: t("tb_drill_chk_a1_pos"), ok: distA1 <= 68 });
      checks.push({ label: t("tb_drill_chk_a2_pos"), ok: distA2 <= 68 });
    } else {
      const cone = getDangerAngleCone(ball);
      const depthOk =
        activeDrill.targetDepth === "back"
          ? avgX <= 178
          : activeDrill.targetDepth === "net"
          ? avgX >= 242
          : avgX >= 145 && avgX <= 265;
      const angleTol = activeDrill.id === "drill_net_shift_right" ? 62 : 80;

      checks.push({
        label: t("tb_drill_chk_middle"),
        ok: lateralGap >= 80 && lateralGap <= 178,
      });
      checks.push({
        label: t("tb_drill_chk_parallel"),
        ok: depthGap <= 76,
      });
      checks.push({
        label:
          activeDrill.targetDepth === "net"
            ? t("tb_drill_chk_net")
            : activeDrill.targetDepth === "mid"
            ? t("tb_drill_chk_mid")
            : t("tb_drill_chk_back"),
        ok: depthOk,
      });
      checks.push({
        label: t("tb_drill_chk_angle"),
        ok: Math.abs(avgY - cone.bisectorY) <= angleTol,
      });
    }

    const passedCount = checks.filter((c) => c.ok).length;
    const passed = passedCount >= Math.max(1, checks.length - 1);
    const scorePct = Math.round((passedCount / Math.max(1, checks.length)) * 100);

    setResult({ passed, checks });

    if (!passed) {
      setShowSolution(true);
    } else {
      setAutoNextPending(true);
      autoNextTimerRef.current = setTimeout(() => {
        loadNextRandomDrill();
      }, AUTO_NEXT_DELAY_MS);
    }

    recordBoardDrill({
      userId,
      scorePct,
      passed,
    });
  };

  const handleResetDrill = () => {
    if (!activeDrill) return;
    clearAutoNext();
    setItems(activeDrill.startItems.map((i) => ({ ...i })));
    setResult(null);
    setShowSolution(false);
  };

  const ballItem = items.find((i) => i.id === "ball");
  const startBallItem = activeDrill?.startItems.find((i) => i.id === "ball");
  const solBallItem = activeDrill?.solutionItems?.find((i) => i.id === "ball");
  const hasSolutionBallTarget = Boolean(
    solBallItem &&
      startBallItem &&
      Math.hypot(solBallItem.x - startBallItem.x, solBallItem.y - startBallItem.y) > 25
  );

  const showBallShotLine = Boolean(
    allowsBallMove &&
      ballItem &&
      startBallItem &&
      Math.hypot(ballItem.x - startBallItem.x, ballItem.y - startBallItem.y) > 14
  );

  const showDefensiveCone = Boolean(hasAdvancedOverlays && activeDrill && ballItem);
  const angleCone = showDefensiveCone && ballItem ? getDangerAngleCone(ballItem) : null;

  return (
    <>
      <div className="w-full max-w-[600px] px-3 flex flex-col gap-2.5 animate-in fade-in">
        {canCreateCustomDrills && (
          <div className="bg-[#050b18] border border-slate-800 rounded-xl p-1 grid grid-cols-3 gap-1">
            {(
              [
                { id: "all" as DrillCategory, label: t("tb_drill_cat_all") },
                { id: "standard" as DrillCategory, label: t("tb_drill_cat_standard") },
                { id: "playbook" as DrillCategory, label: t("tb_drill_cat_playbook") },
              ]
            ).map((cat) => (
              <button
                key={cat.id}
                onClick={() => setCategory(cat.id)}
                className={`py-1.5 px-2 rounded-lg text-[10px] font-black uppercase tracking-wider transition-all truncate ${
                  category === cat.id
                    ? "bg-orange-500/25 border border-orange-400/70 text-orange-300"
                    : "text-slate-400 hover:text-white border border-transparent"
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        )}

        {!activeDrill ? (
          <div className="bg-[#050b18] border border-slate-800 rounded-2xl p-5 text-center flex flex-col items-center gap-3">
            <h4 className="text-sm font-black text-white uppercase tracking-wider">
              {t("tb_drill_empty_pb_title")}
            </h4>
            <p className="text-xs text-slate-400 max-w-sm leading-relaxed">
              {t("tb_drill_empty_pb_desc")}
            </p>
            <button
              onClick={onCreateInStudio}
              className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-pink-600 to-purple-600 hover:from-pink-500 hover:to-purple-500 text-white font-black text-xs uppercase tracking-wider transition-all"
            >
              {t("tb_drill_create_in_studio")}
            </button>
          </div>
        ) : (
          <div className="bg-[#050b18] border border-orange-500/50 rounded-2xl p-4 shadow-[0_0_25px_rgba(249,115,22,0.18)] flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span
                  className={`text-[9px] font-black uppercase tracking-[0.2em] block ${
                    activeDrill.source === "playbook" ? "text-cyan-400" : "text-orange-400"
                  }`}
                >
                  {activeDrill.source === "playbook"
                    ? t("tb_drill_custom_badge")
                    : t("tb_drill_badge")}
                </span>
                <h4 className="text-base sm:text-lg font-black text-white truncate">
                  {activeDrill.title}
                </h4>
              </div>

              <button
                onClick={loadNextRandomDrill}
                className="px-3 h-8 rounded-lg bg-cyan-950/60 hover:bg-cyan-600 border border-cyan-500/50 text-cyan-300 hover:text-white font-black text-[10px] uppercase tracking-wider transition-all whitespace-nowrap shrink-0"
              >
                {t("tb_drill_shuffle_btn")}
              </button>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">{activeDrill.prompt}</p>

            {result ? (
              <div className="bg-[#030611] border border-slate-800 rounded-xl p-3 flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`text-xs font-black uppercase tracking-wider ${
                      result.passed ? "text-emerald-400" : "text-amber-400"
                    }`}
                  >
                    {result.passed ? t("tb_drill_passed") : t("tb_drill_failed")}
                  </span>
                  {autoNextPending && (
                    <span className="text-[10px] font-bold text-cyan-300 animate-pulse">
                      {tr("Nächster Drill startet…", "Next drill starting…", "Siguiente drill…")}
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                  {result.checks.map((c, idx) => (
                    <div
                      key={idx}
                      className={`px-2.5 py-1.5 rounded-lg border font-bold ${
                        c.ok
                          ? "bg-emerald-950/40 border-emerald-500/40 text-emerald-300"
                          : "bg-red-950/40 border-red-500/40 text-red-300"
                      }`}
                    >
                      {c.ok ? "✓" : "✗"} {c.label}
                    </div>
                  ))}
                </div>

                <p className="text-[11px] text-slate-400 leading-snug pt-1 border-t border-slate-800/80">
                  {activeDrill.explanation}
                </p>

                <div className="flex flex-wrap gap-2">
                  {(activeDrill.solutionItems || activeDrill.solutionDrawings) && (
                    <button
                      onClick={() => {
                        clearAutoNext();
                        setShowSolution((prev) => !prev);
                      }}
                      className={`px-3 py-2.5 rounded-xl text-[10px] font-black uppercase tracking-wider border transition-all ${
                        showSolution
                          ? "bg-emerald-500/20 border-emerald-400 text-emerald-300"
                          : "bg-slate-900 border-slate-700 text-slate-300 hover:text-white"
                      }`}
                    >
                      {showSolution ? t("tb_drill_hide_sol") : t("tb_drill_show_sol")}
                    </button>
                  )}

                  {autoNextPending && (
                    <button
                      onClick={clearAutoNext}
                      className="px-3 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 font-black text-[10px] uppercase tracking-wider"
                    >
                      {tr("Ansehen", "Inspect", "Revisar")}
                    </button>
                  )}

                  <button
                    onClick={loadNextRandomDrill}
                    className="flex-1 py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-black text-[11px] uppercase tracking-wider"
                  >
                    {t("tb_drill_next_btn")}
                  </button>

                  {!result.passed && (
                    <button
                      onClick={() => {
                        setResult(null);
                        setShowSolution(false);
                      }}
                      className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-black text-[11px] uppercase tracking-wider"
                    >
                      {t("tb_drill_retry_btn")}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <button
                onClick={handleEvaluate}
                className="w-full py-2.5 rounded-xl bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-400 hover:to-amber-400 text-black font-black text-xs uppercase tracking-widest transition-all"
              >
                {t("tb_drill_check_btn")}
              </button>
            )}
          </div>
        )}
      </div>

      {activeDrill && (
        <div className="w-full max-w-[600px] mx-auto px-3 flex-1 flex flex-col items-center justify-center min-h-[300px]">
          <svg
            ref={svgRef}
            viewBox={`${SVG_VIEW_X} ${SVG_VIEW_Y} ${SVG_VIEW_W} ${SVG_VIEW_H}`}
            className="rounded-xl shadow-2xl border-4 border-orange-500/70 shadow-[0_0_20px_rgba(249,115,22,0.3)] w-full h-auto max-h-[75vh] touch-none select-none overflow-hidden"
            style={{
              background: "#050505",
              display: "block",
              touchAction: "none",
              cursor: allowsBallMove ? "crosshair" : "default",
            }}
            onMouseDown={handleCourtPointerDown}
            onMouseMove={onPointerMove}
            onMouseUp={onPointerUp}
            onMouseLeave={onPointerUp}
            onTouchStart={handleCourtPointerDown}
            onTouchMove={onPointerMove}
            onTouchEnd={onPointerUp}
            onTouchCancel={onPointerUp}
          >
            <g transform={`matrix(0 -1 1 0 0 ${BOARD_V_WIDTH})`}>
              <rect x={10} y={10} width={BOARD_V_WIDTH - 20} height={BOARD_V_HEIGHT - 20} fill="#1034A6" />
              <rect x={10} y={10} width={BOARD_V_WIDTH - 20} height={BOARD_V_HEIGHT - 20} fill="none" stroke="#ffffff" strokeWidth={3} opacity={0.9} />
              <line x1={offsetX} y1={10} x2={offsetX} y2={BOARD_V_HEIGHT - 10} stroke="#ffffff" strokeWidth={2} opacity={0.8} />
              <line x1={BOARD_V_WIDTH - offsetX} y1={10} x2={BOARD_V_WIDTH - offsetX} y2={BOARD_V_HEIGHT - 10} stroke="#ffffff" strokeWidth={2} opacity={0.8} />
              <line x1={offsetX} y1={BOARD_V_HEIGHT / 2} x2={BOARD_V_WIDTH - offsetX} y2={BOARD_V_HEIGHT / 2} stroke="#ffffff" strokeWidth={2} opacity={0.8} />
              <rect x={netX - 2} y={10} width={4} height={BOARD_V_HEIGHT - 20} fill="#111" />
              <line x1={netX} y1={10} x2={netX} y2={BOARD_V_HEIGHT - 10} stroke="#ffffff" strokeWidth={2} strokeDasharray="6 4" opacity={0.85} />

              <text x={netX} y={BOARD_V_HEIGHT / 2} transform={`rotate(90 ${netX} ${BOARD_V_HEIGHT / 2})`} textAnchor="middle" dominantBaseline="middle" fill="white" fillOpacity={0.25} fontSize={16} fontWeight="bold" letterSpacing="4">
                {t("tb_court_net")}
              </text>
              <text x={offsetX / 2 + 5} y={BOARD_V_HEIGHT - 18} transform={`rotate(90 ${offsetX / 2 + 5} ${BOARD_V_HEIGHT - 18})`} textAnchor="middle" fill="white" fillOpacity={0.5} fontSize={12} fontWeight="bold">
                {t("tb_court_team_a")}
              </text>
              <text x={BOARD_V_WIDTH - offsetX / 2 - 5} y={BOARD_V_HEIGHT - 18} transform={`rotate(90 ${BOARD_V_WIDTH - offsetX / 2 - 5} ${BOARD_V_HEIGHT - 18})`} textAnchor="middle" fill="white" fillOpacity={0.5} fontSize={12} fontWeight="bold">
                {t("tb_court_team_b")}
              </text>

              {angleCone && ballItem && (
                <g style={{ pointerEvents: "none" }}>
                  <polygon
                    points={angleCone.points}
                    fill="rgba(250, 204, 21, 0.12)"
                    stroke="rgba(250, 204, 21, 0.35)"
                    strokeWidth="2"
                    strokeDasharray="6 4"
                  />
                  <line
                    x1={ballItem.x}
                    y1={ballItem.y}
                    x2={angleCone.farX}
                    y2={angleCone.bisectorY}
                    stroke="rgba(34, 211, 238, 0.5)"
                    strokeWidth="2"
                    strokeDasharray="4 4"
                  />
                </g>
              )}

              {(() => {
                const a1 = items.find((i) => i.id === "a1");
                const a2 = items.find((i) => i.id === "a2");
                if (!a1 || !a2) return null;
                const dist = Math.hypot(a1.x - a2.x, a1.y - a2.y);
                const depGap = Math.abs(a1.x - a2.x);
                const split = dist > WIDE_GAP_THRESHOLD || depGap > DEPTH_GAP_THRESHOLD;
                return (
                  <line
                    x1={a1.x}
                    y1={a1.y}
                    x2={a2.x}
                    y2={a2.y}
                    stroke={split ? "#e74c3c" : "#2ecc71"}
                    strokeWidth={4}
                    style={{ pointerEvents: "none" }}
                  />
                );
              })()}

              {(() => {
                const b1 = items.find((i) => i.id === "b1");
                const b2 = items.find((i) => i.id === "b2");
                if (!b1 || !b2) return null;
                const dist = Math.hypot(b1.x - b2.x, b1.y - b2.y);
                const depGap = Math.abs(b1.x - b2.x);
                const split = dist > WIDE_GAP_THRESHOLD || depGap > DEPTH_GAP_THRESHOLD;
                const gap = Math.abs(b1.y - b2.y);
                return (
                  <g style={{ pointerEvents: "none" }}>
                    <line
                      x1={b1.x}
                      y1={b1.y}
                      x2={b2.x}
                      y2={b2.y}
                      stroke={split ? "#e74c3c" : "#2ecc71"}
                      strokeWidth={3}
                      opacity={0.75}
                    />
                    {showSolution && (gap > GAP_THRESHOLD + 2 || depGap > DEPTH_GAP_THRESHOLD) && (
                      <rect
                        x={(b1.x + b2.x) / 2 - 26}
                        y={(b1.y + b2.y) / 2 - 65}
                        width={52}
                        height={130}
                        fill="rgba(239, 68, 68, 0.2)"
                        rx="8"
                      />
                    )}
                  </g>
                );
              })()}

              {showBallShotLine && startBallItem && ballItem && (
                <g style={{ pointerEvents: "none" }}>
                  <circle
                    cx={startBallItem.x}
                    cy={startBallItem.y}
                    r="6"
                    fill="rgba(250, 204, 21, 0.45)"
                    stroke="#facc15"
                    strokeWidth="2"
                  />
                  {activeDrill.id.includes("lob") ? (
                    (() => {
                      const { cx, cy } = getLobControlPoint(
                        startBallItem.x,
                        startBallItem.y,
                        ballItem.x,
                        ballItem.y
                      );
                      return (
                        <path
                          d={`M ${startBallItem.x} ${startBallItem.y} Q ${cx} ${cy} ${ballItem.x} ${ballItem.y}`}
                          fill="none"
                          stroke="#34d399"
                          strokeWidth="4"
                          strokeDasharray="9 5"
                        />
                      );
                    })()
                  ) : (
                    <line
                      x1={startBallItem.x}
                      y1={startBallItem.y}
                      x2={ballItem.x}
                      y2={ballItem.y}
                      stroke="#facc15"
                      strokeWidth="4"
                      strokeDasharray="8 4"
                    />
                  )}
                </g>
              )}

              {showSolution && (
                <g style={{ pointerEvents: "none" }}>
                  {activeDrill.solutionItems &&
                    ["a1", "a2"].map((pid) => {
                      const sol = activeDrill.solutionItems?.find((i) => i.id === pid);
                      if (!sol) return null;
                      return (
                        <g key={`sol-${pid}`}>
                          <circle
                            cx={sol.x}
                            cy={sol.y}
                            r="22"
                            fill="rgba(52, 211, 153, 0.2)"
                            stroke="#34d399"
                            strokeWidth="3"
                            strokeDasharray="5 3"
                          />
                          <text
                            x={sol.x}
                            y={sol.y}
                            transform={`rotate(90 ${sol.x} ${sol.y})`}
                            textAnchor="middle"
                            dominantBaseline="central"
                            fill="#a7f3d0"
                            fontSize="10"
                            fontWeight="bold"
                          >
                            {sol.label}
                          </text>
                        </g>
                      );
                    })}

                  {hasSolutionBallTarget && solBallItem && (
                    <circle
                      cx={solBallItem.x}
                      cy={solBallItem.y}
                      r="34"
                      fill="rgba(16, 185, 129, 0.2)"
                      stroke="#34d399"
                      strokeWidth="3"
                      strokeDasharray="6 4"
                    />
                  )}

                  {activeDrill.solutionDrawings?.map((d) => {
                    if (d.type === "zone_circle") {
                      const rad = Math.max(18, Math.hypot(d.x2 - d.x1, d.y2 - d.y1));
                      return (
                        <circle
                          key={d.id}
                          cx={d.x1}
                          cy={d.y1}
                          r={rad}
                          fill="rgba(52, 211, 153, 0.16)"
                          stroke="#34d399"
                          strokeWidth="2.5"
                          strokeDasharray="5 4"
                        />
                      );
                    }
                    if (d.type === "arrow_lob") {
                      const { cx, cy } = getLobControlPoint(d.x1, d.y1, d.x2, d.y2);
                      return (
                        <path
                          key={d.id}
                          d={`M ${d.x1} ${d.y1} Q ${cx} ${cy} ${d.x2} ${d.y2}`}
                          fill="none"
                          stroke="#34d399"
                          strokeWidth="3"
                          strokeDasharray="8 4"
                        />
                      );
                    }
                    if (d.type === "arrow_glass") {
                      const { bx, by } = getGlassBouncePoint(d.x1, d.y1, d.x2, d.y2);
                      return (
                        <polyline
                          key={d.id}
                          points={`${d.x1},${d.y1} ${bx},${by} ${d.x2},${d.y2}`}
                          fill="none"
                          stroke="#c084fc"
                          strokeWidth="3"
                          strokeDasharray="6 4"
                        />
                      );
                    }
                    return (
                      <line
                        key={d.id}
                        x1={d.x1}
                        y1={d.y1}
                        x2={d.x2}
                        y2={d.y2}
                        stroke={d.type === "arrow_run" ? "#00f0ff" : "#fbbf24"}
                        strokeWidth="3"
                        strokeDasharray="6 4"
                      />
                    );
                  })}
                </g>
              )}

              {items.map((item) => {
                const movable = isItemMovable(item.id);
                const isDragging = activeId === item.id;
                const r = isDragging ? (item.isPlayer ? 18 : 12) : item.isPlayer ? 16 : 10;

                return (
                  <g
                    key={item.id}
                    style={{
                      cursor: !movable ? "default" : isDragging ? "grabbing" : "grab",
                      opacity: !movable ? 0.88 : 1,
                    }}
                    onMouseDown={(e) => onItemPointerDown(item.id, e)}
                    onTouchStart={(e) => onItemPointerDown(item.id, e)}
                  >
                    <circle cx={item.x} cy={item.y} r={r + 14} fill="transparent" />
                    <circle
                      cx={item.x}
                      cy={item.y}
                      r={r}
                      fill={item.color}
                      stroke="white"
                      strokeWidth={movable ? 3 : 2}
                    />
                    <text
                      x={item.x}
                      y={item.y}
                      transform={`rotate(90 ${item.x} ${item.y})`}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fill={item.color === "#f1c40f" ? "black" : "white"}
                      fontSize={item.isPlayer ? 11 : 12}
                      fontWeight="bold"
                      style={{ pointerEvents: "none", userSelect: "none" }}
                    >
                      {item.label}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        </div>
      )}

      {activeDrill && (
        <div className="flex gap-2 sm:gap-3 flex-wrap justify-center px-3 mb-6 w-full">
          <button
            onClick={handleResetDrill}
            className="px-4 py-2 bg-red-600 text-white text-xs sm:text-sm font-bold rounded-lg hover:bg-red-700 active:scale-95 transition-all shadow-md"
          >
            {t("tb_btn_reset_pos")}
          </button>
        </div>
      )}
    </>
  );
}