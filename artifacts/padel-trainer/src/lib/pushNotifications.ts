import { Capacitor, type PluginListenerHandle } from "@capacitor/core";
import {
  PushNotifications,
  type ActionPerformed,
  type PushNotificationSchema,
  type Token,
} from "@capacitor/push-notifications";
import { supabase } from "./supabase";

const STORAGE_PUSH_TOKEN_KEY = "tacpadel_push_token";
const PENDING_PUSH_MATCH_KEY = "tacpadel_pending_push_match_id";

let initializedForUserId: string | null = null;
let listenerHandles: PluginListenerHandle[] = [];

async function savePushToken(userId: string, token: string): Promise<void> {
  const platform = Capacitor.getPlatform();
  const safePlatform = platform === "ios" ? "ios" : platform === "android" ? "android" : "web";

  try {
    localStorage.setItem(STORAGE_PUSH_TOKEN_KEY, token);
  } catch {}

  const { error } = await supabase.from("user_push_tokens").upsert(
    {
      user_id: userId,
      token,
      platform: safePlatform,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,token" }
  );

  if (error) {
    console.warn("Push-Token konnte nicht gespeichert werden:", error.message);
  }
}

function dispatchOpenPvpMatch(matchId: string): void {
  if (!matchId) return;
  try {
    sessionStorage.setItem(PENDING_PUSH_MATCH_KEY, matchId);
  } catch {}

  window.dispatchEvent(
    new CustomEvent("tacpadel-open-pvp-match", {
      detail: { matchId },
    })
  );
}

/** Holt eine evtl. vor dem App-Mount eingegangene Push-Match-ID ab (Kaltstart-Schutz) */
export function consumePendingPushMatchId(): string | null {
  try {
    const id = sessionStorage.getItem(PENDING_PUSH_MATCH_KEY);
    if (id) {
      sessionStorage.removeItem(PENDING_PUSH_MATCH_KEY);
      return id;
    }
  } catch {}
  return null;
}

/** Initialisiert System-Push auf Android/iOS und speichert das Geräte-Token in Supabase */
export async function initPushNotifications(userId: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  if (!userId || initializedForUserId === userId) return;

  // Alte Listener vor Neu-Registrierung sauber entfernen
  await teardownPushListeners();
  initializedForUserId = userId;

  try {
    // Android 8+: Kanal mit hoher Priorität für sofortige Banner + Ton anlegen
    if (Capacitor.getPlatform() === "android") {
      await PushNotifications.createChannel({
        id: "pvp_turns",
        name: "TacPadel PvP",
        description: "Benachrichtigungen für PvP-Züge und Herausforderungen",
        importance: 4,
        visibility: 1,
        vibration: true,
        sound: "default",
      }).catch(() => {});
    }

    let permStatus = await PushNotifications.checkPermissions();
    if (permStatus.receive === "prompt") {
      permStatus = await PushNotifications.requestPermissions();
    }

    if (permStatus.receive !== "granted") {
      initializedForUserId = null;
      return;
    }

    const regHandle = await PushNotifications.addListener("registration", (token: Token) => {
      if (token?.value) {
        savePushToken(userId, token.value);
      }
    });

    const errHandle = await PushNotifications.addListener("registrationError", (err) => {
      console.warn("Push-Registrierungsfehler:", err);
    });

    // App ist bereits im Vordergrund -> Realtime-Banner übernimmt, kein störendes Popup nötig
    const fgHandle = await PushNotifications.addListener(
      "pushNotificationReceived",
      (_notification: PushNotificationSchema) => {
        // Bewusst still: In-App-Banner & Live-Match reagieren bereits über Supabase Realtime
      }
    );

    // Nutzer tippt auf die Push-Benachrichtigung -> direkt ins Match springen
    const tapHandle = await PushNotifications.addListener(
      "pushNotificationActionPerformed",
      (action: ActionPerformed) => {
        const matchId = action?.notification?.data?.pvpMatchId;
        if (typeof matchId === "string" && matchId.trim()) {
          dispatchOpenPvpMatch(matchId.trim());
        }
      }
    );

    listenerHandles = [regHandle, errHandle, fgHandle, tapHandle];

    await PushNotifications.register();
  } catch (err) {
    console.warn("Push-Initialisierung fehlgeschlagen:", err);
    initializedForUserId = null;
  }
}

export async function teardownPushListeners(): Promise<void> {
  for (const handle of listenerHandles) {
    try {
      await handle.remove();
    } catch {}
  }
  listenerHandles = [];
  initializedForUserId = null;
}

/** Entfernt das Geräte-Token beim Logout, damit kein anderer Account auf demselben Handy Pushes bekommt */
export async function unregisterPushToken(userId?: string | null): Promise<void> {
  try {
    const savedToken = localStorage.getItem(STORAGE_PUSH_TOKEN_KEY);
    if (userId && savedToken && navigator.onLine) {
      await supabase
        .from("user_push_tokens")
        .delete()
        .eq("user_id", userId)
        .eq("token", savedToken);
    }
    localStorage.removeItem(STORAGE_PUSH_TOKEN_KEY);
  } catch {}

  if (Capacitor.isNativePlatform()) {
    await teardownPushListeners();
  }
}