import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { motion } from "framer-motion";
import { useTranslation } from "../lib/i18n";
import { useOnlineStatus } from "../lib/useOnlineStatus";
import {
  PVP_DAILY_TURN_LIMIT_SEC,
  PVP_LIVE_TURN_LIMIT_SEC,
  PVP_MAX_ACTIVE_MATCHES,
  PVP_MIN_TACSCORE,
  PVP_PACE_OPTIONS,
  PVP_TARGET_SCORE_OPTIONS,
  type PvpPace,
  type PvpTargetScore,
} from "../lib/pvpBalance";
import {
  type PvpMatchMode,
  type PvpMatchRecord,
  type PvpStatsRecord,
  getViewerRole,
  isLivePvpMatch,
} from "../lib/pvpEngine";
import {
  type OnlinePlayerPresence,
  PvpServiceError,
  applyLiveTimeoutStrike,
  cancelWaitingPvpMatch,
  claimPvpTimeout,
  createPvpMatch,
  fetchMyPvpMatches,
  fetchOpenPvpMatches,
  fetchPvpStats,
  formatRemainingDeadline,
  isLiveClaimBufferPassed,
  joinPvpMatchByCode,
  subscribeToMyPvpMatches,
  subscribeToPvpPresence,
} from "../lib/pvpService";

interface PvpLobbyModalProps {
  onClose: () => void;
  userId: string | null;
  userName: string;
  userAvatar?: string | null;
  tacScore: number;
  initialJoinCode?: string | null;
  onOpenMatch: (match: PvpMatchRecord) => void;
}

type LobbyTab = "matches" | "create" | "join";
type OnlinePresenceMap = Map<string, OnlinePlayerPresence>;

function paceLabel(pace: PvpPace, lang: "de" | "en" | "es"): string {
  if (pace === "live") {
    return lang === "en"
      ? "Live (45s)"
      : lang === "es"
      ? "En vivo (45s)"
      : "Live (45s)";
  }
  return lang === "en" ? "24h Duel" : lang === "es" ? "Duelo 24h" : "24h-Duell";
}

function paceShortBadge(isLive: boolean): string {
  return isLive ? "⚡ LIVE 45s" : "☀️ 24h";
}

export default function PvpLobbyModal({
  onClose,
  userId,
  userName,
  userAvatar = null,
  tacScore,
  initialJoinCode = null,
  onOpenMatch,
}: PvpLobbyModalProps) {
  const { lang, t } = useTranslation();
  const isOnline = useOnlineStatus();

  const [tab, setTab] = useState<LobbyTab>(initialJoinCode ? "join" : "matches");
  const [myMatches, setMyMatches] = useState<PvpMatchRecord[]>([]);
  const [openMatches, setOpenMatches] = useState<PvpMatchRecord[]>([]);
  const [pvpStats, setPvpStats] = useState<PvpStatsRecord | null>(null);
  const [onlineMap, setOnlineMap] = useState<OnlinePresenceMap>(() => new Map());

  const [loading, setLoading] = useState<boolean>(false);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  // Create-Formular
  const [createMode, setCreateMode] = useState<PvpMatchMode>("friendly");
  const [pace, setPace] = useState<PvpPace>("live");
  const [targetScore, setTargetScore] = useState<PvpTargetScore>(7);
  const [profiMode, setProfiMode] = useState<boolean>(false);
  const [staminaEnabled, setStaminaEnabled] = useState<boolean>(true);
  const [isCreating, setIsCreating] = useState<boolean>(false);

  // Join-Formular
  const [joinCode, setJoinCode] = useState<string>(initialJoinCode || "");
  const [isJoining, setIsJoining] = useState<boolean>(false);
  const [openFilter, setOpenFilter] = useState<"all" | PvpPace>("all");

  // Im Live-Modus sekundengenauer Re-Render, sonst 1× pro Minute
  const hasActiveLiveMatch = useMemo(
    () => myMatches.some((m) => m.status === "active" && isLivePvpMatch(m.settings)),
    [myMatches]
  );
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const interval = setInterval(
      () => setClockTick((n) => n + 1),
      hasActiveLiveMatch ? 1000 : 60000
    );
    return () => clearInterval(interval);
  }, [hasActiveLiveMatch]);

  // Stabile Ref für t verhindert Endlos-Re-Fetches bei wechselnder Funktions-Referenz
  const tRef = useRef(t);
  tRef.current = t;

  const translateError = useCallback((err: unknown): string => {
    const tr = tRef.current;
    if (err instanceof PvpServiceError) {
      switch (err.code) {
        case "AUTH_REQUIRED":
          return tr("pvp_err_auth");
        case "OFFLINE":
          return tr("pvp_err_offline");
        case "MIN_TACSCORE_2000":
          return tr("pvp_err_min_score");
        case "MAX_ACTIVE_MATCHES":
          return tr("pvp_err_max_matches");
        case "MATCH_NOT_FOUND":
          return tr("pvp_err_not_found");
        case "MATCH_ALREADY_FULL":
          return tr("pvp_err_full");
        case "CANNOT_JOIN_OWN_MATCH":
          return tr("pvp_err_own");
        default:
          return tr("pvp_err_unknown");
      }
    }
    return tr("pvp_err_unknown");
  }, []);

  const isEligible = Boolean(userId && tacScore >= PVP_MIN_TACSCORE);

  const loadLobbyData = useCallback(async () => {
    if (!userId || !isOnline || tacScore < PVP_MIN_TACSCORE) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const [mine, stats, open] = await Promise.all([
        fetchMyPvpMatches(userId),
        fetchPvpStats(userId),
        fetchOpenPvpMatches(userId, openFilter),
      ]);
      setMyMatches(mine);
      setPvpStats(stats);
      setOpenMatches(open);
    } catch (err) {
      setErrorMsg(translateError(err));
    } finally {
      setLoading(false);
    }
  }, [userId, isOnline, tacScore, openFilter, translateError]);

  const loadLobbyDataRef = useRef(loadLobbyData);
  loadLobbyDataRef.current = loadLobbyData;

  useEffect(() => {
    loadLobbyData();
  }, [loadLobbyData]);

  // Realtime-Refresh & Live-Online-Status (Supabase Presence)
  useEffect(() => {
    if (!userId || !isOnline || tacScore < PVP_MIN_TACSCORE) return;

    const unsubMatches = subscribeToMyPvpMatches(userId, () => {
      loadLobbyDataRef.current();
    });

    const presence = subscribeToPvpPresence({
      userId,
      userName,
      activeMatchId: null,
      onSync: (map) => setOnlineMap(new Map(map)),
    });

    return () => {
      unsubMatches();
      presence.unsubscribe();
    };
  }, [userId, userName, isOnline, tacScore]);

  // Gruppierung der eigenen Matches
  const {
    yourTurnMatches,
    waitingOppMatches,
    waitingGuestMatches,
    finishedMatches,
    activeCount,
  } = useMemo(() => {
    const yourTurn: PvpMatchRecord[] = [];
    const waitingOpp: PvpMatchRecord[] = [];
    const waitingGuest: PvpMatchRecord[] = [];
    const finished: PvpMatchRecord[] = [];

    for (const m of myMatches) {
      if (m.status === "waiting") {
        waitingGuest.push(m);
      } else if (m.status === "active") {
        const role = getViewerRole(m, userId);
        if (role && m.turn_owner === role) {
          yourTurn.push(m);
        } else {
          waitingOpp.push(m);
        }
      } else {
        finished.push(m);
      }
    }

    return {
      yourTurnMatches: yourTurn,
      waitingOppMatches: waitingOpp,
      waitingGuestMatches: waitingGuest,
      finishedMatches: finished.slice(0, 6),
      activeCount: yourTurn.length + waitingOpp.length + waitingGuest.length,
    };
  }, [myMatches, userId]);

  const buildInviteLink = (code: string) => {
    const base =
      typeof window !== "undefined" && window.location.origin.startsWith("http")
        ? window.location.origin
        : "https://tacpadel.app";
    return `${base}/?pvp=${encodeURIComponent(code)}`;
  };

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      setTimeout(() => setCopiedCode((prev) => (prev === code ? null : prev)), 2200);
    } catch {}
  };

  const handleShareInvite = async (code: string) => {
    const url = buildInviteLink(code);
    const text = t("pvp_share_text").replace("{code}", code);
    try {
      if (typeof navigator !== "undefined" && navigator.share) {
        await navigator.share({
          title: `TacPadel ${t("pvp_title")}`,
          text,
          url,
        });
        return;
      }
      await navigator.clipboard.writeText(`${text} ${url}`);
      setCopiedCode(code);
      setTimeout(() => setCopiedCode((prev) => (prev === code ? null : prev)), 2200);
    } catch {}
  };

  const handleCreate = async () => {
    if (!userId || isCreating) return;
    setIsCreating(true);
    setErrorMsg(null);
    try {
      const created = await createPvpMatch({
        userId,
        userName,
        userAvatar,
        userTacScore: tacScore,
        mode: createMode,
        settings: {
          targetScore,
          deadlineHours: pace === "live" ? 1 : 24,
          pace,
          turnLimitSec: pace === "live" ? PVP_LIVE_TURN_LIMIT_SEC : PVP_DAILY_TURN_LIMIT_SEC,
          profiMode,
          staminaEnabled,
          equalizedGear: true,
        },
      });
      await loadLobbyData();
      setTab("matches");
      if (createMode === "friendly") {
        handleShareInvite(created.invite_code);
      }
    } catch (err) {
      setErrorMsg(translateError(err));
    } finally {
      setIsCreating(false);
    }
  };

  const handleJoinCode = async (codeToJoin: string) => {
    const clean = codeToJoin.trim().toUpperCase();
    if (!clean || isJoining) return;
    setIsJoining(true);
    setErrorMsg(null);
    try {
      const joined = await joinPvpMatchByCode({
        inviteCode: clean,
        guestName: userName,
        guestAvatar: userAvatar,
      });
      setJoinCode("");
      onOpenMatch(joined);
    } catch (err) {
      setErrorMsg(translateError(err));
    } finally {
      setIsJoining(false);
    }
  };

  const handleCancelWaiting = async (matchId: string) => {
    setBusyActionId(matchId);
    setErrorMsg(null);
    try {
      await cancelWaitingPvpMatch(matchId);
      await loadLobbyData();
    } catch (err) {
      setErrorMsg(translateError(err));
    } finally {
      setBusyActionId(null);
    }
  };

  const handleClaimTimeout = async (m: PvpMatchRecord) => {
    setBusyActionId(m.id);
    setErrorMsg(null);
    try {
      if (isLivePvpMatch(m.settings)) {
        await applyLiveTimeoutStrike({ match: m, timedOutRole: m.turn_owner });
      } else {
        await claimPvpTimeout(m.id);
      }
      await loadLobbyData();
    } catch (err) {
      setErrorMsg(translateError(err));
    } finally {
      setBusyActionId(null);
    }
  };

  const renderOpponentPresenceBadge = (oppId: string | null, matchId: string) => {
    if (!oppId) return null;
    const presence = onlineMap.get(oppId);
    if (presence?.activeMatchId === matchId) {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-cyan-500/20 border border-cyan-400/60 text-[8px] font-black uppercase tracking-wider text-cyan-300">
          <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 animate-ping" />
          {t("pvp_status_live_match")}
        </span>
      );
    }
    if (presence) {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-[8px] font-black uppercase tracking-wider text-emerald-300">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
          {t("pvp_status_online")}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800/80 border border-slate-700 text-[8px] font-bold uppercase tracking-wider text-slate-400">
        <span className="w-1.5 h-1.5 rounded-full bg-slate-500" />
        {t("pvp_status_offline")}
      </span>
    );
  };

  const renderActiveMatchCard = (m: PvpMatchRecord, isMyTurn: boolean) => {
    const myRole = getViewerRole(m, userId) || "host";
    const oppId = myRole === "host" ? m.guest_id : m.host_id;
    const oppName = myRole === "host" ? m.guest_name || "..." : m.host_name;
    const myScore = myRole === "host" ? m.score_host : m.score_guest;
    const oppScore = myRole === "host" ? m.score_guest : m.score_host;
    const isLive = isLivePvpMatch(m.settings);
    const deadline = formatRemainingDeadline(m.turn_deadline_at, lang, isLive);
    const canClaimOppTimeout =
      !isMyTurn && (isLive ? isLiveClaimBufferPassed(m.turn_deadline_at) : deadline.isExpired);

    return (
      <div
        key={m.id}
        className={`rounded-xl border p-3 flex flex-col gap-2.5 transition-all ${
          isMyTurn
            ? isLive
              ? "bg-amber-950/30 border-amber-400/60 shadow-[0_0_18px_rgba(245,158,11,0.18)]"
              : "bg-cyan-950/35 border-cyan-500/60 shadow-[0_0_18px_rgba(6,182,212,0.16)]"
            : "bg-[#070f21] border-slate-800"
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-col gap-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs sm:text-sm font-black text-white truncate max-w-[150px]">
                vs. {oppName}
              </span>
              <span
                className={`px-1.5 py-0.5 rounded border text-[8px] font-black uppercase tracking-wider ${
                  isLive
                    ? "bg-amber-500/20 border-amber-400/60 text-amber-300"
                    : "bg-slate-800/80 border-slate-700 text-slate-300"
                }`}
              >
                {paceShortBadge(isLive)}
              </span>
              {renderOpponentPresenceBadge(oppId, m.id)}
            </div>
            <div className="flex items-center gap-2 text-[9px] font-bold text-slate-400 uppercase tracking-wider flex-wrap">
              <span>{m.settings?.targetScore || 7}P</span>
              <span>•</span>
              <span>{m.settings?.profiMode ? t("pvp_rule_profi") : t("pvp_rule_classic")}</span>
              <span>•</span>
              <span
                className={
                  deadline.isUrgent
                    ? "text-red-400 font-black animate-pulse"
                    : "text-amber-300"
                }
              >
                ⏱️ {deadline.label}
              </span>
            </div>
          </div>

          <div className="flex flex-col items-end shrink-0">
            <span className="text-lg font-black text-white leading-none tracking-wider">
              {myScore} : {oppScore}
            </span>
            <span
              className={`mt-1 text-[8px] font-black uppercase tracking-widest px-1.5 py-0.5 rounded border ${
                isMyTurn
                  ? m.turn_phase === "awaiting_intercept"
                    ? "bg-orange-500/20 border-orange-400/60 text-orange-300"
                    : "bg-emerald-500/20 border-emerald-400/60 text-emerald-300"
                  : "bg-slate-800 border-slate-700 text-slate-400"
              }`}
            >
              {isMyTurn
                ? m.turn_phase === "awaiting_intercept"
                  ? t("pvp_badge_accept_ball")
                  : t("pvp_badge_your_turn")
                : t("pvp_badge_opp_turn")}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => onOpenMatch(m)}
            className={`flex-1 py-2.5 rounded-lg font-black text-[10px] tracking-[0.16em] uppercase transition-all active:scale-95 ${
              isMyTurn
                ? "bg-gradient-to-r from-cyan-500 to-emerald-500 text-black shadow-[0_0_15px_rgba(6,182,212,0.35)] hover:brightness-110"
                : "bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
            }`}
          >
            {isMyTurn ? t("pvp_btn_play") : t("pvp_btn_watch")}
          </button>

          {canClaimOppTimeout && (
            <button
              disabled={busyActionId === m.id}
              onClick={() => handleClaimTimeout(m)}
              className="px-3 py-2.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/60 text-amber-300 font-black text-[9px] uppercase tracking-wider transition-all active:scale-95 disabled:opacity-50"
            >
              {isLive
                ? lang === "en"
                  ? "⏱️ Claim Strike"
                  : lang === "es"
                  ? "⏱️ Reclamar punto"
                  : "⏱️ Punkt fordern"
                : t("pvp_btn_claim_timeout")}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: 24 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 24 }}
      className="h-full w-full flex flex-col bg-[#030712] text-slate-200 overflow-hidden"
    >
      {/* HEADER */}
      <div className="px-4 py-3 bg-[#050b18] border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
        <div className="flex flex-col min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-base sm:text-lg font-black uppercase tracking-widest text-cyan-400 truncate">
              ⚔️ {t("pvp_title")}
            </span>
          </div>
          <span className="text-[10px] font-bold text-slate-400 truncate">
            {t("pvp_subtitle")}
          </span>
        </div>

        <button
          onClick={onClose}
          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] font-black uppercase tracking-widest text-slate-200 transition-all active:scale-95 shrink-0"
        >
          ✕ {t("pvp_close")}
        </button>
      </div>

      {/* ZUGANGS- & OFFLINE-PRÜFUNG */}
      {!isOnline ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
          <span className="text-4xl">📡</span>
          <h3 className="text-lg font-black uppercase tracking-widest text-amber-400">
            {t("pvp_offline_title")}
          </h3>
          <p className="text-xs text-slate-400 max-w-xs leading-relaxed">{t("pvp_offline_desc")}</p>
        </div>
      ) : !userId ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
          <span className="text-4xl">🔐</span>
          <h3 className="text-lg font-black uppercase tracking-widest text-white">
            {t("pvp_lock_login_title")}
          </h3>
          <p className="text-xs text-slate-400 max-w-xs leading-relaxed">
            {t("pvp_lock_login_desc")}
          </p>
        </div>
      ) : !isEligible ? (
        <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-4">
          <span className="text-4xl">🔒</span>
          <h3 className="text-lg font-black uppercase tracking-widest text-orange-400">
            {t("pvp_lock_score_title")}
          </h3>
          <p className="text-xs text-slate-300 max-w-xs leading-relaxed">
            {t("pvp_lock_score_desc")}
          </p>
          <div className="w-full max-w-xs bg-[#070f21] border border-slate-800 rounded-xl p-3 flex flex-col gap-2">
            <div className="flex justify-between text-[10px] font-black uppercase tracking-widest">
              <span className="text-slate-400">TacScore</span>
              <span className="text-cyan-400">
                {tacScore} / {PVP_MIN_TACSCORE}
              </span>
            </div>
            <div className="w-full h-2 bg-slate-900 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-orange-500 to-cyan-400"
                style={{ width: `${Math.min(100, Math.round((tacScore / PVP_MIN_TACSCORE) * 100))}%` }}
              />
            </div>
          </div>
        </div>
      ) : (
        <>
          {/* PVP-BILANZ LEISTE */}
          <div className="px-4 py-2.5 bg-[#040a17] border-b border-slate-800/80 grid grid-cols-4 gap-2 text-center shrink-0">
            <div className="bg-slate-900/70 rounded-lg py-1.5 border border-slate-800">
              <div className="text-[8px] font-black uppercase tracking-widest text-slate-400">
                {t("pvp_stats_wins")}
              </div>
              <div className="text-sm font-black text-emerald-400">{pvpStats?.wins ?? 0}</div>
            </div>
            <div className="bg-slate-900/70 rounded-lg py-1.5 border border-slate-800">
              <div className="text-[8px] font-black uppercase tracking-widest text-slate-400">
                {t("pvp_stats_losses")}
              </div>
              <div className="text-sm font-black text-red-400">{pvpStats?.losses ?? 0}</div>
            </div>
            <div className="bg-slate-900/70 rounded-lg py-1.5 border border-slate-800">
              <div className="text-[8px] font-black uppercase tracking-widest text-slate-400">
                {t("pvp_stats_streak")}
              </div>
              <div className="text-sm font-black text-amber-400">
                🔥 {pvpStats?.current_streak ?? 0}
              </div>
            </div>
            <div className="bg-slate-900/70 rounded-lg py-1.5 border border-slate-800">
              <div className="text-[8px] font-black uppercase tracking-widest text-slate-400">
                {t("pvp_stats_best")}
              </div>
              <div className="text-sm font-black text-cyan-400">{pvpStats?.best_streak ?? 0}</div>
            </div>
          </div>

          {/* TABS */}
          <div className="px-4 pt-3 pb-2 flex gap-2 shrink-0">
            <button
              onClick={() => setTab("matches")}
              className={`flex-1 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider border transition-all flex items-center justify-center gap-1.5 ${
                tab === "matches"
                  ? "bg-cyan-600/25 border-cyan-400 text-cyan-200 shadow-[0_0_12px_rgba(6,182,212,0.2)]"
                  : "bg-slate-900/60 border-slate-800 text-slate-400 hover:text-white"
              }`}
            >
              <span>{t("pvp_tab_matches")}</span>
              {yourTurnMatches.length > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-emerald-500 text-black text-[9px] font-black leading-none">
                  {yourTurnMatches.length}
                </span>
              )}
            </button>

            <button
              onClick={() => setTab("create")}
              className={`flex-1 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider border transition-all ${
                tab === "create"
                  ? "bg-purple-600/25 border-purple-400 text-purple-200 shadow-[0_0_12px_rgba(168,85,247,0.2)]"
                  : "bg-slate-900/60 border-slate-800 text-slate-400 hover:text-white"
              }`}
            >
              + {t("pvp_tab_create")}
            </button>

            <button
              onClick={() => setTab("join")}
              className={`flex-1 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider border transition-all ${
                tab === "join"
                  ? "bg-orange-600/25 border-orange-400 text-orange-200 shadow-[0_0_12px_rgba(249,115,22,0.2)]"
                  : "bg-slate-900/60 border-slate-800 text-slate-400 hover:text-white"
              }`}
            >
              🔑 {t("pvp_tab_join")}
            </button>
          </div>

          {errorMsg && (
            <div className="mx-4 mb-2 px-3 py-2 rounded-lg bg-red-950/60 border border-red-500/50 text-red-300 text-[11px] font-bold text-center shrink-0">
              ⚠️ {errorMsg}
            </div>
          )}

          {/* SCROLLBARER INHALT */}
          <div className="flex-1 overflow-y-auto custom-scrollbar px-4 pb-6 pt-1 flex flex-col gap-4">
            {/* TAB 1: MEINE DUELLE */}
            {tab === "matches" && (
              <>
                <div className="flex items-center justify-between text-[10px] font-bold text-slate-400">
                  <span>
                    {t("pvp_active_limit_info")
                      .replace("{count}", String(activeCount))
                      .replace("{max}", String(PVP_MAX_ACTIVE_MATCHES))}
                  </span>
                  <button
                    onClick={loadLobbyData}
                    disabled={loading}
                    className="text-cyan-400 hover:text-cyan-300 font-black uppercase tracking-wider disabled:opacity-50"
                  >
                    ↻ {t("pvp_btn_refresh")}
                  </button>
                </div>

                {myMatches.length === 0 && !loading && (
                  <div className="bg-[#070f21] border border-slate-800 rounded-2xl p-6 text-center flex flex-col items-center gap-3">
                    <span className="text-3xl">⚔️</span>
                    <p className="text-xs text-slate-300 leading-relaxed max-w-xs">
                      {t("pvp_empty_matches")}
                    </p>
                    <button
                      onClick={() => setTab("create")}
                      className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 text-white font-black text-[10px] uppercase tracking-widest"
                    >
                      + {t("pvp_btn_create_match")}
                    </button>
                  </div>
                )}

                {yourTurnMatches.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <h4 className="text-[10px] font-black uppercase tracking-[0.18em] text-emerald-400">
                      ⚡ {t("pvp_section_your_turn")} ({yourTurnMatches.length})
                    </h4>
                    {yourTurnMatches.map((m) => renderActiveMatchCard(m, true))}
                  </div>
                )}

                {waitingOppMatches.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <h4 className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-400">
                      ⏳ {t("pvp_section_waiting_opp")} ({waitingOppMatches.length})
                    </h4>
                    {waitingOppMatches.map((m) => renderActiveMatchCard(m, false))}
                  </div>
                )}

                {waitingGuestMatches.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <h4 className="text-[10px] font-black uppercase tracking-[0.18em] text-purple-400">
                      📨 {t("pvp_section_waiting_guest")} ({waitingGuestMatches.length})
                    </h4>
                    {waitingGuestMatches.map((m) => {
                      const isLive = isLivePvpMatch(m.settings);
                      return (
                        <div
                          key={m.id}
                          className="rounded-xl border border-purple-500/40 bg-purple-950/20 p-3 flex flex-col gap-2.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex flex-col">
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-black tracking-[0.2em] text-purple-200">
                                  {m.invite_code}
                                </span>
                                <span
                                  className={`px-1.5 py-0.5 rounded border text-[8px] font-black uppercase tracking-wider ${
                                    isLive
                                      ? "bg-amber-500/20 border-amber-400/60 text-amber-300"
                                      : "bg-slate-800/80 border-slate-700 text-slate-300"
                                  }`}
                                >
                                  {paceShortBadge(isLive)}
                                </span>
                              </div>
                              <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider mt-0.5">
                                {m.mode === "open" ? t("pvp_mode_open") : t("pvp_mode_friendly")} •{" "}
                                {m.settings?.targetScore || 7}P •{" "}
                                {m.settings?.profiMode
                                  ? t("pvp_rule_profi")
                                  : t("pvp_rule_classic")}
                              </span>
                            </div>
                            <span className="text-[8px] font-black uppercase tracking-widest px-2 py-0.5 rounded bg-purple-500/20 border border-purple-400/50 text-purple-200">
                              {t("pvp_badge_waiting_guest")}
                            </span>
                          </div>

                          <div className="flex gap-2">
                            <button
                              onClick={() => onOpenMatch(m)}
                              className="px-3 py-2 rounded-lg bg-cyan-600/25 hover:bg-cyan-600/40 border border-cyan-400/60 text-cyan-200 font-black text-[10px] uppercase tracking-wider transition-all active:scale-95"
                            >
                              {lang === "en"
                                ? "Court"
                                : lang === "es"
                                ? "Pista"
                                : "Court"}
                            </button>
                            <button
                              onClick={() => handleShareInvite(m.invite_code)}
                              className="flex-1 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white font-black text-[10px] uppercase tracking-wider transition-all active:scale-95"
                            >
                              📤 {t("pvp_btn_share")}
                            </button>
                            <button
                              onClick={() => handleCopyCode(m.invite_code)}
                              className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-black text-[10px] uppercase tracking-wider transition-all active:scale-95"
                            >
                              {copiedCode === m.invite_code
                                ? t("pvp_btn_copied")
                                : t("pvp_btn_copy_code")}
                            </button>
                            <button
                              disabled={busyActionId === m.id}
                              onClick={() => handleCancelWaiting(m.id)}
                              className="px-2.5 py-2 rounded-lg bg-red-950/40 hover:bg-red-900/60 border border-red-500/40 text-red-300 font-black text-[10px] uppercase tracking-wider transition-all disabled:opacity-50"
                              title={t("pvp_btn_cancel_room")}
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {finishedMatches.length > 0 && (
                  <div className="flex flex-col gap-2 pt-1">
                    <h4 className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-500">
                      🏁 {t("pvp_section_finished")}
                    </h4>
                    {finishedMatches.map((m) => {
                      const myRole = getViewerRole(m, userId) || "host";
                      const oppName = myRole === "host" ? m.guest_name || "-" : m.host_name;
                      const myScore = myRole === "host" ? m.score_host : m.score_guest;
                      const oppScore = myRole === "host" ? m.score_guest : m.score_host;
                      const didWin = m.winner_role === myRole;
                      const isLive = isLivePvpMatch(m.settings);
                      return (
                        <div
                          key={m.id}
                          className="rounded-xl border border-slate-800/80 bg-[#060c1b] px-3 py-2 flex items-center justify-between gap-2"
                        >
                          <div className="flex flex-col min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-bold text-slate-200 truncate">
                                vs. {oppName}
                              </span>
                              <span className="text-[8px] font-bold text-slate-500 uppercase">
                                {isLive ? "⚡" : "☀️"}
                              </span>
                            </div>
                            {m.end_reason && m.end_reason !== "score" && (
                              <span className="text-[9px] text-slate-500 font-bold uppercase">
                                {m.end_reason === "timeout"
                                  ? t("pvp_reason_timeout")
                                  : t("pvp_reason_forfeit")}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-sm font-black text-white">
                              {myScore} : {oppScore}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded text-[8px] font-black uppercase tracking-wider border ${
                                didWin
                                  ? "bg-emerald-950/60 border-emerald-500/50 text-emerald-300"
                                  : "bg-red-950/60 border-red-500/50 text-red-300"
                              }`}
                            >
                              {didWin ? t("pvp_result_win") : t("pvp_result_loss")}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}

            {/* TAB 2: NEUES DUELL ERSTELLEN */}
            {tab === "create" && (
              <div className="flex flex-col gap-4">
                <div className="flex flex-col gap-1.5">
                  <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                    {t("pvp_create_mode_label")}
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    {(["friendly", "open"] as const).map((modeOpt) => (
                      <button
                        key={modeOpt}
                        onClick={() => setCreateMode(modeOpt)}
                        className={`py-3 px-2 rounded-xl border text-[10px] font-black uppercase tracking-wider transition-all ${
                          createMode === modeOpt
                            ? "bg-purple-600/25 border-purple-400 text-purple-200"
                            : "bg-slate-900/70 border-slate-800 text-slate-400 hover:text-white"
                        }`}
                      >
                        {modeOpt === "friendly"
                          ? `🤝 ${t("pvp_mode_friendly")}`
                          : `🌍 ${t("pvp_mode_open")}`}
                      </button>
                    ))}
                  </div>
                </div>

                {/* SPIELTEMPO: LIVE (45s) VS 24H-DUELL */}
                <div className="flex flex-col gap-1.5">
                  <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                    {lang === "en"
                      ? "MATCH PACE"
                      : lang === "es"
                      ? "RITMO DEL PARTIDO"
                      : "SPIELTEMPO"}
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    {PVP_PACE_OPTIONS.map((paceOpt) => {
                      const isLiveOpt = paceOpt === "live";
                      const isActive = pace === paceOpt;
                      return (
                        <button
                          key={paceOpt}
                          onClick={() => setPace(paceOpt)}
                          className={`py-2.5 px-2 rounded-xl border text-center transition-all flex flex-col items-center gap-0.5 ${
                            isActive
                              ? isLiveOpt
                                ? "bg-amber-500/20 border-amber-400 text-amber-200 shadow-[0_0_14px_rgba(245,158,11,0.18)]"
                                : "bg-cyan-600/25 border-cyan-400 text-cyan-200"
                              : "bg-slate-900/70 border-slate-800 text-slate-400 hover:text-white"
                          }`}
                        >
                          <span className="text-[10px] font-black uppercase tracking-wider">
                            {isLiveOpt ? "⚡ " : "☀️ "}
                            {paceLabel(paceOpt, lang)}
                          </span>
                          <span className="text-[8px] font-bold opacity-75">
                            {isLiveOpt
                              ? lang === "en"
                                ? "Fast match • 2-Strike"
                                : lang === "es"
                                ? "Rápido • 2 avisos"
                                : "Am Stück • 2-Strike"
                              : lang === "en"
                              ? "Turn by turn all day"
                              : lang === "es"
                              ? "Por turnos todo el día"
                              : "Entspannt über den Tag"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                    {t("pvp_create_target_label")}
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    {PVP_TARGET_SCORE_OPTIONS.map((pts) => (
                      <button
                        key={pts}
                        onClick={() => setTargetScore(pts)}
                        className={`py-3 px-2 rounded-xl border text-[10px] font-black uppercase tracking-wider transition-all ${
                          targetScore === pts
                            ? "bg-emerald-600/25 border-emerald-400 text-emerald-200"
                            : "bg-slate-900/70 border-slate-800 text-slate-400 hover:text-white"
                        }`}
                      >
                        🎾 {pts === 7 ? t("pvp_target_7") : t("pvp_target_10")}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                    {t("pvp_create_rules_label")}
                  </span>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() => setProfiMode((v) => !v)}
                      className={`py-2.5 px-2 rounded-xl border text-[10px] font-black uppercase tracking-wider transition-all ${
                        profiMode
                          ? "bg-fuchsia-600/25 border-fuchsia-400 text-fuchsia-200"
                          : "bg-slate-900/70 border-slate-700 text-slate-200"
                      }`}
                    >
                      {profiMode ? `🔥 ${t("pvp_rule_profi")}` : `🧭 ${t("pvp_rule_classic")}`}
                    </button>
                    <button
                      onClick={() => setStaminaEnabled((v) => !v)}
                      className={`py-2.5 px-2 rounded-xl border text-[10px] font-black uppercase tracking-wider transition-all ${
                        staminaEnabled
                          ? "bg-emerald-600/20 border-emerald-500/60 text-emerald-200"
                          : "bg-slate-900/70 border-slate-800 text-slate-400"
                      }`}
                    >
                      ⚡ {staminaEnabled ? t("pvp_rule_stamina_on") : t("pvp_rule_stamina_off")}
                    </button>
                  </div>
                </div>

                <div className="rounded-xl bg-cyan-950/30 border border-cyan-500/30 px-3 py-2.5 text-[10px] text-cyan-200 leading-relaxed">
                  {pace === "live"
                    ? lang === "en"
                      ? "⚡ Live Duel: 45s shot clock per turn. 1st timeout costs 1 point (fair for short network hiccups), 2nd timeout loses the match."
                      : lang === "es"
                      ? "⚡ Duelo en vivo: 45s por turno. El 1.º aviso cuesta 1 punto, el 2.º pierde el partido."
                      : "⚡ Live-Duell: 45s Shot-Clock pro Zug. 1. Zeitablauf kostet nur 1 Punkt (fair bei Netz-Hängern), erst beim 2. Mal geht das Match verloren."
                    : `⚖️ ${t("pvp_equalized_hint")}`}
                </div>

                <button
                  disabled={isCreating || activeCount >= PVP_MAX_ACTIVE_MATCHES}
                  onClick={handleCreate}
                  className="w-full py-3.5 rounded-xl bg-gradient-to-r from-purple-600 to-cyan-600 hover:from-purple-500 hover:to-cyan-500 text-white font-black text-xs uppercase tracking-[0.18em] shadow-[0_0_20px_rgba(6,182,212,0.3)] transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isCreating ? t("pvp_creating") : `⚔️ ${t("pvp_btn_create_match")}`}
                </button>
              </div>
            )}

            {/* TAB 3: BEITRETEN & OFFENE DUELLE */}
            {tab === "join" && (
              <div className="flex flex-col gap-4">
                <div className="bg-[#070f21] border border-slate-800 rounded-xl p-3.5 flex flex-col gap-2.5">
                  <span className="text-[10px] font-black uppercase tracking-widest text-orange-400">
                    🔑 {t("pvp_join_code_label")}
                  </span>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={joinCode}
                      onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                      placeholder={t("pvp_join_code_placeholder")}
                      maxLength={8}
                      onKeyDown={(e) => e.key === "Enter" && handleJoinCode(joinCode)}
                      className="flex-1 bg-[#030611] border border-slate-700 focus:border-orange-400 rounded-lg px-3 py-2.5 text-sm font-black uppercase tracking-[0.18em] text-white outline-none"
                    />
                    <button
                      disabled={!joinCode.trim() || isJoining}
                      onClick={() => handleJoinCode(joinCode)}
                      className="px-4 py-2.5 rounded-lg bg-gradient-to-r from-orange-600 to-amber-500 hover:from-orange-500 hover:to-amber-400 text-black font-black text-[10px] uppercase tracking-widest transition-all active:scale-95 disabled:opacity-50"
                    >
                      {isJoining ? t("pvp_joining") : t("pvp_btn_join_code")}
                    </button>
                  </div>
                </div>

                {/* OFFENE HERAUSFORDERUNGEN */}
                <div className="flex flex-col gap-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-black uppercase tracking-widest text-slate-300">
                      🌍 {t("pvp_open_pool_title")}
                    </span>
                    <div className="flex items-center gap-1">
                      {(["all", "live", "daily"] as const).map((f) => (
                        <button
                          key={f}
                          onClick={() => setOpenFilter(f)}
                          className={`px-2 py-1 rounded-md text-[9px] font-black uppercase border transition-all ${
                            openFilter === f
                              ? f === "live"
                                ? "bg-amber-500/25 border-amber-400 text-amber-200"
                                : "bg-cyan-600/30 border-cyan-400 text-cyan-200"
                              : "bg-slate-900 border-slate-800 text-slate-400 hover:text-white"
                          }`}
                        >
                          {f === "all"
                            ? t("pvp_filter_all")
                            : f === "live"
                            ? "⚡ 45s"
                            : "☀️ 24h"}
                        </button>
                      ))}
                    </div>
                  </div>

                  {openMatches.length === 0 ? (
                    <div className="rounded-xl border border-slate-800 bg-[#060c1b] p-5 text-center text-xs text-slate-400">
                      {t("pvp_open_pool_empty")}
                    </div>
                  ) : (
                    openMatches.map((m) => {
                      const isLive = isLivePvpMatch(m.settings);
                      return (
                        <div
                          key={m.id}
                          className="rounded-xl border border-slate-800 bg-[#070f21] p-3 flex items-center justify-between gap-2"
                        >
                          <div className="flex flex-col gap-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-xs font-black text-white truncate">
                                {m.host_name}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[8px] font-black uppercase tracking-wider ${
                                  isLive
                                    ? "bg-amber-500/20 border-amber-400/60 text-amber-300"
                                    : "bg-slate-800/80 border-slate-700 text-slate-300"
                                }`}
                              >
                                {paceShortBadge(isLive)}
                              </span>
                              {renderOpponentPresenceBadge(m.host_id, m.id)}
                            </div>
                            <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">
                              {m.settings?.targetScore || 7}P •{" "}
                              {m.settings?.profiMode
                                ? t("pvp_rule_profi")
                                : t("pvp_rule_classic")}
                            </span>
                          </div>

                          <button
                            disabled={isJoining}
                            onClick={() => handleJoinCode(m.invite_code)}
                            className="px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-black text-[10px] uppercase tracking-wider transition-all active:scale-95 shrink-0 disabled:opacity-50"
                          >
                            {t("pvp_btn_accept_challenge")}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </motion.div>
  );
}
