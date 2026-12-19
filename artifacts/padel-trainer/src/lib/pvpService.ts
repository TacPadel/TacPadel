import { supabase } from "./supabase";
import {
  PVP_MAX_ACTIVE_MATCHES,
  PVP_MIN_TACSCORE,
  type PvpDeadlineHours,
} from "./pvpBalance";
import {
  type PvpCourtState,
  type PvpMatchMode,
  type PvpMatchRecord,
  type PvpMovePayload,
  type PvpRole,
  type PvpSettings,
  type PvpStaminaState,
  type PvpStatsRecord,
  applyPointEndStaminaRegen,
  buildInitialPointCourtState,
  computeDeadlineIso,
  createInitialPvpStamina,
  generatePvpInviteCode,
  getOppositeRole,
  getPvpServerInfo,
  isMatchWon,
} from "./pvpEngine";

export type PvpServiceErrorCode =
  | "AUTH_REQUIRED"
  | "OFFLINE"
  | "MIN_TACSCORE_2000"
  | "MAX_ACTIVE_MATCHES"
  | "MATCH_NOT_FOUND"
  | "MATCH_ALREADY_FULL"
  | "CANNOT_JOIN_OWN_MATCH"
  | "STALE_TURN"
  | "UNKNOWN";

export class PvpServiceError extends Error {
  code: PvpServiceErrorCode;
  constructor(code: PvpServiceErrorCode, message?: string) {
    super(message || code);
    this.name = "PvpServiceError";
    this.code = code;
  }
}

function mapSupabaseRpcError(err: any): PvpServiceError {
  const raw = String(err?.message || err?.details || "").toUpperCase();
  if (raw.includes("AUTH_REQUIRED")) return new PvpServiceError("AUTH_REQUIRED");
  if (raw.includes("MIN_TACSCORE_2000")) return new PvpServiceError("MIN_TACSCORE_2000");
  if (raw.includes("MAX_ACTIVE_MATCHES")) return new PvpServiceError("MAX_ACTIVE_MATCHES");
  if (raw.includes("MATCH_NOT_FOUND")) return new PvpServiceError("MATCH_NOT_FOUND");
  if (raw.includes("MATCH_ALREADY_FULL")) return new PvpServiceError("MATCH_ALREADY_FULL");
  if (raw.includes("CANNOT_JOIN_OWN_MATCH")) return new PvpServiceError("CANNOT_JOIN_OWN_MATCH");
  return new PvpServiceError("UNKNOWN", err?.message || "Unbekannter PvP-Fehler");
}

function assertOnline() {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    throw new PvpServiceError("OFFLINE", "Keine Internetverbindung.");
  }
}

// ============================================================================
// 1. LESEN: MATCHES, OFFENE DUELLE & PVP-BILANZ
// ============================================================================

export async function fetchMyPvpMatches(userId: string): Promise<PvpMatchRecord[]> {
  assertOnline();

  const { data, error } = await supabase
    .from("pvp_matches")
    .select("*")
    .or(`host_id.eq.${userId},guest_id.eq.${userId}`)
    .order("updated_at", { ascending: false })
    .limit(25);

  if (error) throw mapSupabaseRpcError(error);
  return (data || []) as PvpMatchRecord[];
}

export async function fetchOpenPvpMatches(
  userId: string,
  deadlineFilter?: PvpDeadlineHours | "all"
): Promise<PvpMatchRecord[]> {
  assertOnline();

  const { data, error } = await supabase
    .from("pvp_matches")
    .select("*")
    .eq("status", "waiting")
    .eq("mode", "open")
    .neq("host_id", userId)
    .order("created_at", { ascending: false })
    .limit(20);

  if (error) throw mapSupabaseRpcError(error);
  const rows = (data || []) as PvpMatchRecord[];

  if (deadlineFilter && deadlineFilter !== "all") {
    return rows.filter((m) => m.settings?.deadlineHours === deadlineFilter);
  }
  return rows;
}

export async function fetchPvpMatchById(matchId: string): Promise<PvpMatchRecord | null> {
  assertOnline();

  const { data, error } = await supabase
    .from("pvp_matches")
    .select("*")
    .eq("id", matchId)
    .maybeSingle();

  if (error) throw mapSupabaseRpcError(error);
  return (data as PvpMatchRecord) || null;
}

export async function fetchPvpStats(userId: string): Promise<PvpStatsRecord> {
  const empty: PvpStatsRecord = {
    user_id: userId,
    matches_played: 0,
    wins: 0,
    losses: 0,
    current_streak: 0,
    best_streak: 0,
    updated_at: new Date().toISOString(),
  };

  if (typeof navigator !== "undefined" && !navigator.onLine) return empty;

  const { data, error } = await supabase
    .from("pvp_stats")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (error || !data) return empty;
  return data as PvpStatsRecord;
}

/** Zählt alle aktiven Matches, in denen der Spieler aktuell am Zug ist (für Header-/Menü-Badge) */
export function countMyPendingPvpTurns(matches: PvpMatchRecord[], userId: string): number {
  return matches.filter((m) => {
    if (m.status !== "active") return false;
    const myRole: PvpRole | null =
      m.host_id === userId ? "host" : m.guest_id === userId ? "guest" : null;
    return myRole !== null && m.turn_owner === myRole;
  }).length;
}

export function formatRemainingDeadline(
  deadlineIso: string,
  lang: "de" | "en" | "es" = "de"
): { label: string; isExpired: boolean; isUrgent: boolean } {
  const diffMs = new Date(deadlineIso).getTime() - Date.now();
  if (isNaN(diffMs) || diffMs <= 0) {
    return {
      label: lang === "en" ? "Expired" : lang === "es" ? "Expirado" : "Abgelaufen",
      isExpired: true,
      isUrgent: true,
    };
  }

  const totalMin = Math.ceil(diffMs / 60000);
  const isUrgent = totalMin <= 15;

  if (totalMin < 60) {
    return {
      label: `${totalMin} min`,
      isExpired: false,
      isUrgent,
    };
  }

  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  const hUnit = lang === "en" ? "h" : lang === "es" ? "h" : "Std.";
  return {
    label: mins > 0 && hours < 3 ? `${hours}${hUnit} ${mins}m` : `${hours} ${hUnit}`,
    isExpired: false,
    isUrgent: false,
  };
}

// ============================================================================
// 2. MATCH ERSTELLEN, BEITRETEN & ABBRECHEN
// ============================================================================

export async function createPvpMatch(params: {
  userId: string;
  userName: string;
  userAvatar?: string | null;
  userTacScore: number;
  mode: PvpMatchMode;
  settings: PvpSettings;
}): Promise<PvpMatchRecord> {
  assertOnline();

  if (params.userTacScore < PVP_MIN_TACSCORE) {
    throw new PvpServiceError("MIN_TACSCORE_2000");
  }

  // Prüft das Limit von max. 5 laufenden/wartenden Matches
  const { count, error: countErr } = await supabase
    .from("pvp_matches")
    .select("id", { count: "exact", head: true })
    .or(`host_id.eq.${params.userId},guest_id.eq.${params.userId}`)
    .in("status", ["waiting", "active"]);

  if (countErr) throw mapSupabaseRpcError(countErr);
  if ((count || 0) >= PVP_MAX_ACTIVE_MATCHES) {
    throw new PvpServiceError("MAX_ACTIVE_MATCHES");
  }

  const normalizedSettings: PvpSettings = {
    targetScore: params.settings.targetScore === 10 ? 10 : 7,
    deadlineHours: params.settings.deadlineHours === 1 ? 1 : 24,
    profiMode: Boolean(params.settings.profiMode),
    staminaEnabled: params.settings.staminaEnabled !== false,
    // Stufe 1 (friendly/open): Stats immer angeglichen; erst ab Ranked (Stufe 2) zählt Equipment
    equalizedGear: params.mode === "ranked" ? false : true,
  };

  const initialCourt = buildInitialPointCourtState(0);
  const initialStamina = createInitialPvpStamina();
  const initialDeadline = computeDeadlineIso(normalizedSettings.deadlineHours);

  // Bis zu 5 Versuche falls ein 4-stelliger Zufallscode bereits belegt ist
  for (let attempt = 0; attempt < 5; attempt++) {
    const inviteCode = generatePvpInviteCode();
    const { data, error } = await supabase
      .from("pvp_matches")
      .insert({
        invite_code: inviteCode,
        mode: params.mode,
        status: "waiting",
        host_id: params.userId,
        host_name: params.userName.trim() || "Spieler 1",
        host_avatar: params.userAvatar || null,
        turn_owner: "host",
        turn_phase: "planning",
        turn_number: 1,
        score_host: 0,
        score_guest: 0,
        serve_number: 1,
        settings: normalizedSettings,
        court_state: initialCourt,
        stamina_state: initialStamina,
        last_move: null,
        turn_deadline_at: initialDeadline,
      })
      .select("*")
      .single();

    if (!error && data) {
      return data as PvpMatchRecord;
    }

    if (error?.code !== "23505") {
      throw mapSupabaseRpcError(error);
    }
  }

  throw new PvpServiceError("UNKNOWN", "Konnte keinen freien Einladungs-Code erzeugen.");
}

export async function joinPvpMatchByCode(params: {
  inviteCode: string;
  guestName: string;
  guestAvatar?: string | null;
}): Promise<PvpMatchRecord> {
  assertOnline();

  const { data, error } = await supabase.rpc("join_pvp_match", {
    p_invite_code: params.inviteCode.trim().toUpperCase(),
    p_guest_name: params.guestName.trim() || "Spieler 2",
    p_guest_avatar: params.guestAvatar || null,
  });

  if (error) throw mapSupabaseRpcError(error);
  return data as PvpMatchRecord;
}

export async function cancelWaitingPvpMatch(matchId: string): Promise<void> {
  assertOnline();
  const { error } = await supabase
    .from("pvp_matches")
    .delete()
    .eq("id", matchId)
    .eq("status", "waiting");

  if (error) throw mapSupabaseRpcError(error);
}

// ============================================================================
// 3. SPIELZÜGE, ANTI-RELOAD-LOCK & PUNKT-ABSCHLUSS
// ============================================================================

/**
 * Speichert den Schlag des aktuellen Angreifers:
 * - 1. Aufschlagfehler -> gleicher Spieler, 2. Aufschlag, kein Zugwechsel
 * - Direkter Fehler (Netz / Aus / Doppelfehler) -> Punkt für Gegner, nächster Punkt startet
 * - Regulärer Ball oder Por-3-Crit -> Ball fliegt durch, Zug wechselt auf Gegner (`awaiting_intercept`)
 */
export async function submitPvpAttackMove(params: {
  match: PvpMatchRecord;
  actorRole: PvpRole;
  move: PvpMovePayload;
  updatedStamina: PvpStaminaState;
}): Promise<PvpMatchRecord> {
  assertOnline();

  const { match, actorRole, move, updatedStamina } = params;
  const oppRole = getOppositeRole(actorRole);
  const deadlineHours = match.settings?.deadlineHours || 24;
  const nextTurnNumber = match.turn_number + 1;

  const isError = Boolean(move.turnResult && move.turnResult.startsWith("error"));
  const isFirstServeFault = isError && move.shot === "AUFSCHLAG" && match.serve_number === 1;

  // Fall A: 1. Aufschlagfehler -> sofort 2. Aufschlag durch denselben Spieler
  if (isFirstServeFault) {
    const totalPts = match.score_host + match.score_guest;
    const resetCourt = buildInitialPointCourtState(totalPts);

    const { data, error } = await supabase
      .from("pvp_matches")
      .update({
        serve_number: 2,
        turn_owner: actorRole,
        turn_phase: "planning",
        turn_number: nextTurnNumber,
        court_state: resetCourt,
        stamina_state: updatedStamina,
        last_move: move,
        turn_deadline_at: computeDeadlineIso(deadlineHours),
      })
      .eq("id", match.id)
      .eq("turn_number", match.turn_number)
      .select("*")
      .single();

    if (error) throw mapSupabaseRpcError(error);
    return data as PvpMatchRecord;
  }

  // Fall B: Direkter Fehler (kein 1. Aufschlagfehler) -> Punkt an den Gegner
  if (isError) {
    const newHostScore = match.score_host + (oppRole === "host" ? 1 : 0);
    const newGuestScore = match.score_guest + (oppRole === "guest" ? 1 : 0);
    const targetScore = match.settings?.targetScore || 7;

    const hostWon = isMatchWon(newHostScore, newGuestScore, targetScore);
    const guestWon = isMatchWon(newGuestScore, newHostScore, targetScore);
    const matchFinished = hostWon || guestWon;

    const nextTotal = newHostScore + newGuestScore;
    const nextServer = getPvpServerInfo(nextTotal);
    const nextCourt = buildInitialPointCourtState(nextTotal);
    const nextStamina = match.settings?.staminaEnabled
      ? applyPointEndStaminaRegen(updatedStamina)
      : updatedStamina;

    const { data, error } = await supabase
      .from("pvp_matches")
      .update({
        score_host: newHostScore,
        score_guest: newGuestScore,
        serve_number: 1,
        status: matchFinished ? "finished" : "active",
        winner_role: hostWon ? "host" : guestWon ? "guest" : null,
        end_reason: matchFinished ? "score" : null,
        turn_owner: nextServer.serverRole,
        turn_phase: "planning",
        turn_number: nextTurnNumber,
        court_state: nextCourt,
        stamina_state: nextStamina,
        last_move: move,
        turn_deadline_at: computeDeadlineIso(deadlineHours),
      })
      .eq("id", match.id)
      .eq("turn_number", match.turn_number)
      .select("*")
      .single();

    if (error) throw mapSupabaseRpcError(error);
    return data as PvpMatchRecord;
  }

  // Fall C: Ball im Spiel (inkl. Por-3-Crit – fliegt real durch, ohne vorab zu blockieren)
  const nextCourt: PvpCourtState = {
    ...match.court_state,
    ...(actorRole === "host"
      ? { hostYou: move.actorYouRun, hostPartner: move.actorPartnerRun }
      : { guestYou: move.actorYouRun, guestPartner: move.actorPartnerRun }),
    ballOwner: actorRole,
    ballZone: move.fromZone,
    ballType: move.shot,
  };

  const { data, error } = await supabase
    .from("pvp_matches")
    .update({
      turn_owner: oppRole,
      turn_phase: "awaiting_intercept",
      turn_number: nextTurnNumber,
      court_state: nextCourt,
      stamina_state: updatedStamina,
      last_move: { ...move, interceptStartedAt: null },
      turn_deadline_at: computeDeadlineIso(deadlineHours),
    })
    .eq("id", match.id)
    .eq("turn_number", match.turn_number)
    .select("*")
    .single();

  if (error) throw mapSupabaseRpcError(error);
  return data as PvpMatchRecord;
}

/**
 * Anti-Reload-Schutz: Setzt `interceptStartedAt`, sobald der Ball beim Verteidiger losfliegt.
 * Schließt der Spieler mitten im Flug die App, wird der Ball beim nächsten Öffnen als verpasst gewertet.
 */
export async function markPvpInterceptStarted(match: PvpMatchRecord): Promise<PvpMatchRecord> {
  assertOnline();
  if (!match.last_move || match.last_move.interceptStartedAt) {
    return match;
  }

  const updatedMove: PvpMovePayload = {
    ...match.last_move,
    interceptStartedAt: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from("pvp_matches")
    .update({ last_move: updatedMove })
    .eq("id", match.id)
    .eq("turn_number", match.turn_number)
    .select("*")
    .single();

  if (error) throw mapSupabaseRpcError(error);
  return data as PvpMatchRecord;
}

/**
 * Sichert ein erfolgreiches Abfangen sofort in der DB (`turn_phase = 'planning'`).
 * So kann der Spieler nach dem Fangen auch kurz pausieren, ohne dass Anti-Reload auslöst.
 */
export async function confirmPvpInterceptSuccess(params: {
  match: PvpMatchRecord;
  defenderRole: PvpRole;
  defenderYouZone: string;
  defenderPartnerZone: string;
  catcherZone: string;
  updatedStamina: PvpStaminaState;
}): Promise<PvpMatchRecord> {
  assertOnline();

  const { match, defenderRole, defenderYouZone, defenderPartnerZone, catcherZone, updatedStamina } =
    params;

  const nextCourt: PvpCourtState = {
    ...match.court_state,
    ...(defenderRole === "host"
      ? { hostYou: defenderYouZone, hostPartner: defenderPartnerZone }
      : { guestYou: defenderYouZone, guestPartner: defenderPartnerZone }),
    ballOwner: defenderRole,
    ballZone: catcherZone,
    ballType: match.last_move?.shot || match.court_state.ballType || "DRIVE",
  };

  const clearedMove: PvpMovePayload | null = match.last_move
    ? { ...match.last_move, interceptStartedAt: null }
    : null;

  const { data, error } = await supabase
    .from("pvp_matches")
    .update({
      turn_phase: "planning",
      court_state: nextCourt,
      stamina_state: updatedStamina,
      last_move: clearedMove,
    })
    .eq("id", match.id)
    .eq("turn_number", match.turn_number)
    .select("*")
    .single();

  if (error) throw mapSupabaseRpcError(error);
  return data as PvpMatchRecord;
}

/**
 * Wertet einen Punkt für den Angreifer, wenn der Verteidiger den Ball nicht erlaufen konnte
 * (oder ein Por-3-Crit unhaltbar über die 3m-Wand flog / Anti-Reload abgelaufen ist).
 */
export async function resolvePvpPointAfterFailedDefense(params: {
  match: PvpMatchRecord;
  defenderRole: PvpRole;
  reason: "missed_time" | "wrong_zone" | "smash_over_head" | "por3_crit" | "reload_expired";
}): Promise<PvpMatchRecord> {
  assertOnline();

  const { match, defenderRole, reason } = params;
  const attackerRole = getOppositeRole(defenderRole);
  const deadlineHours = match.settings?.deadlineHours || 24;
  const targetScore = match.settings?.targetScore || 7;

  const newHostScore = match.score_host + (attackerRole === "host" ? 1 : 0);
  const newGuestScore = match.score_guest + (attackerRole === "guest" ? 1 : 0);

  const hostWon = isMatchWon(newHostScore, newGuestScore, targetScore);
  const guestWon = isMatchWon(newGuestScore, newHostScore, targetScore);
  const matchFinished = hostWon || guestWon;

  const nextTotal = newHostScore + newGuestScore;
  const nextServer = getPvpServerInfo(nextTotal);
  const nextCourt = buildInitialPointCourtState(nextTotal);
  const nextStamina = match.settings?.staminaEnabled
    ? applyPointEndStaminaRegen(match.stamina_state)
    : match.stamina_state;

  const resolvedTitle =
    reason === "por3_crit"
      ? "💥 CRIT POR 3 WINNER!"
      : reason === "reload_expired"
      ? "⏱️ ZEIT ABGELAUFEN"
      : reason === "missed_time"
      ? "⏱️ BALL VERPASST"
      : "🎯 PUNKT FÜR GEGNER";

  const updatedMove: PvpMovePayload | null = match.last_move
    ? {
        ...match.last_move,
        title: resolvedTitle,
        interceptStartedAt: null,
      }
    : null;

  const { data, error } = await supabase
    .from("pvp_matches")
    .update({
      score_host: newHostScore,
      score_guest: newGuestScore,
      serve_number: 1,
      status: matchFinished ? "finished" : "active",
      winner_role: hostWon ? "host" : guestWon ? "guest" : null,
      end_reason: matchFinished ? "score" : null,
      turn_owner: nextServer.serverRole,
      turn_phase: "planning",
      turn_number: match.turn_number + 1,
      court_state: nextCourt,
      stamina_state: nextStamina,
      last_move: updatedMove,
      turn_deadline_at: computeDeadlineIso(deadlineHours),
    })
    .eq("id", match.id)
    .eq("turn_number", match.turn_number)
    .select("*")
    .single();

  if (error) throw mapSupabaseRpcError(error);
  return data as PvpMatchRecord;
}

export async function sendPvpEmote(
  match: PvpMatchRecord,
  emoteId: "vamos" | "nice_shot" | "glass_magic" | "gg"
): Promise<void> {
  if (typeof navigator !== "undefined" && !navigator.onLine) return;
  if (!match.last_move) return;

  const updatedMove: PvpMovePayload = {
    ...match.last_move,
    emoteId,
  };

  await supabase.from("pvp_matches").update({ last_move: updatedMove }).eq("id", match.id);
}

export async function forfeitPvpMatch(
  match: PvpMatchRecord,
  myRole: PvpRole
): Promise<PvpMatchRecord> {
  assertOnline();
  const winnerRole = getOppositeRole(myRole);

  const { data, error } = await supabase
    .from("pvp_matches")
    .update({
      status: "abandoned",
      winner_role: winnerRole,
      end_reason: "forfeit",
    })
    .eq("id", match.id)
    .eq("status", "active")
    .select("*")
    .single();

  if (error) throw mapSupabaseRpcError(error);
  return data as PvpMatchRecord;
}

export async function claimPvpTimeout(matchId: string): Promise<PvpMatchRecord> {
  assertOnline();
  const { data, error } = await supabase.rpc("claim_pvp_timeout", {
    p_match_id: matchId,
  });

  if (error) throw mapSupabaseRpcError(error);
  return data as PvpMatchRecord;
}

// ============================================================================
// 4. REALTIME-ABOS & LIVE ONLINE-STATUS (SUPABASE PRESENCE)
// ============================================================================

let pvpChannelSeq = 0;

export function subscribeToPvpMatch(
  matchId: string,
  onMatchUpdated: (match: PvpMatchRecord) => void
): () => void {
  const channelName = `pvp-match-${matchId}-${++pvpChannelSeq}`;
  const channel = supabase
    .channel(channelName)
    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "pvp_matches",
        filter: `id=eq.${matchId}`,
      },
      (payload) => {
        if (payload.new) {
          onMatchUpdated(payload.new as PvpMatchRecord);
        }
      }
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
}

/** Hört auf alle Änderungen an eigenen Matches (für Lobby-Refresh & "Du bist dran"-Badge) */
export function subscribeToMyPvpMatches(
  userId: string,
  onAnyChange: () => void
): () => void {
  const channelName = `pvp-user-matches-${userId}-${++pvpChannelSeq}`;
  const channel = supabase
    .channel(channelName)
    .on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "pvp_matches",
        filter: `host_id=eq.${userId}`,
      },
      () => onAnyChange()
    )
    .on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "pvp_matches",
        filter: `guest_id=eq.${userId}`,
      },
      () => onAnyChange()
    )
    .subscribe();

  return () => {
    supabase.removeChannel(channel);
  };
}

export interface OnlinePlayerPresence {
  userId: string;
  userName: string;
  activeMatchId: string | null;
  onlineAt: string;
}

type PresenceSyncCallback = (onlineMap: Map<string, OnlinePlayerPresence>) => void;

let sharedPresenceChannel: ReturnType<typeof supabase.channel> | null = null;
let sharedPresenceSubscribed = false;
let sharedPresenceUserId: string | null = null;
let sharedPresencePayload: OnlinePlayerPresence | null = null;
let latestPresenceMap = new Map<string, OnlinePlayerPresence>();
let presenceCleanupTimer: ReturnType<typeof setTimeout> | null = null;
const presenceListeners = new Set<PresenceSyncCallback>();

function emitPresenceSync() {
  if (!sharedPresenceChannel) return;
  const state = sharedPresenceChannel.presenceState<OnlinePlayerPresence>();
  const map = new Map<string, OnlinePlayerPresence>();

  Object.entries(state).forEach(([key, entries]) => {
    const latest = entries[entries.length - 1];
    if (latest) {
      map.set(key, {
        userId: latest.userId || key,
        userName: latest.userName || "",
        activeMatchId: latest.activeMatchId || null,
        onlineAt: latest.onlineAt || new Date().toISOString(),
      });
    }
  });

  latestPresenceMap = map;
  presenceListeners.forEach((cb) => cb(new Map(map)));
}

/**
 * Live-Online-Status via Supabase Presence:
 * Teilt sich sauber einen einzigen Channel pro Browser-Tab, damit beim Wechsel
 * zwischen Lobby und Match keine doppelten Subscriptions kollidieren.
 */
export function subscribeToPvpPresence(params: {
  userId: string;
  userName: string;
  activeMatchId?: string | null;
  onSync: PresenceSyncCallback;
}): {
  updateActiveMatch: (matchId: string | null) => Promise<void>;
  unsubscribe: () => void;
} {
  if (presenceCleanupTimer) {
    clearTimeout(presenceCleanupTimer);
    presenceCleanupTimer = null;
  }

  presenceListeners.add(params.onSync);

  sharedPresencePayload = {
    userId: params.userId,
    userName: params.userName,
    activeMatchId: params.activeMatchId || null,
    onlineAt: new Date().toISOString(),
  };

  if (sharedPresenceChannel && sharedPresenceUserId !== params.userId) {
    const oldChannel = sharedPresenceChannel;
    sharedPresenceChannel = null;
    sharedPresenceSubscribed = false;
    supabase.removeChannel(oldChannel);
  }

  if (!sharedPresenceChannel) {
    sharedPresenceUserId = params.userId;
    const channel = supabase.channel("tacpadel-pvp-presence", {
      config: {
        presence: {
          key: params.userId,
        },
      },
    });

    sharedPresenceChannel = channel;
    sharedPresenceSubscribed = false;

    channel
      .on("presence", { event: "sync" }, emitPresenceSync)
      .on("presence", { event: "join" }, emitPresenceSync)
      .on("presence", { event: "leave" }, emitPresenceSync)
      .subscribe(async (status) => {
        if (status === "SUBSCRIBED" && sharedPresenceChannel === channel) {
          sharedPresenceSubscribed = true;
          if (sharedPresencePayload) {
            try {
              await channel.track(sharedPresencePayload);
            } catch {}
          }
        }
      });
  } else {
    params.onSync(new Map(latestPresenceMap));
    if (sharedPresenceSubscribed && sharedPresencePayload) {
      sharedPresenceChannel.track(sharedPresencePayload).catch(() => {});
    }
  }

  return {
    updateActiveMatch: async (matchId: string | null) => {
      sharedPresencePayload = {
        userId: params.userId,
        userName: params.userName,
        activeMatchId: matchId,
        onlineAt: new Date().toISOString(),
      };
      if (sharedPresenceChannel && sharedPresenceSubscribed) {
        try {
          await sharedPresenceChannel.track(sharedPresencePayload);
        } catch {}
      }
    },
    unsubscribe: () => {
      presenceListeners.delete(params.onSync);
      if (presenceListeners.size === 0 && sharedPresenceChannel) {
        presenceCleanupTimer = setTimeout(() => {
          presenceCleanupTimer = null;
          if (presenceListeners.size === 0 && sharedPresenceChannel) {
            const toRemove = sharedPresenceChannel;
            sharedPresenceChannel = null;
            sharedPresenceSubscribed = false;
            sharedPresenceUserId = null;
            latestPresenceMap = new Map();
            supabase.removeChannel(toRemove);
          }
        }, 300);
      }
    },
  };
}