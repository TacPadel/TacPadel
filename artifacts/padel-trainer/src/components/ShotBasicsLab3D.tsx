import React, { useState, useEffect, useRef, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Canvas } from "@react-three/fiber";
import { OrbitControls, AdaptiveDpr } from "@react-three/drei";
import AnimatedPadelPlayer, { PlayerAction } from "./AnimatedPadelPlayer";
import { getEquippedSkinId, resolveSkinAsset } from "../lib/loadout";
import { useTranslation } from "../lib/i18n";

type LocalizedText = {
  de: string;
  en: string;
  es: string;
};

type ShotCategory = "basics" | "footwork" | "baseline" | "net";
type TimeoutHandle = ReturnType<typeof setTimeout>;

export type ShotGuideId =
  | "idle"
  | "return_ready"
  | "low_ready"
  | "net_ready"
  | "overhead_ready"
  | "serve"
  | "sidestep_right"
  | "retreat_right"
  | "run"
  | "forehand"
  | "backhand"
  | "lob"
  | "chiquita"
  | "bajada"
  | "volley"
  | "block"
  | "bandeja"
  | "vibora"
  | "smash";

interface ShotGuideEntry {
  id: ShotGuideId;
  category: ShotCategory;
  name: LocalizedText;
  level: LocalizedText;
  when: LocalizedText;
  technique: LocalizedText;
  tactic: LocalizedText;
  mistake: LocalizedText;
}

const CONTINUOUS_GUIDE_IDS = new Set<ShotGuideId>([
  "idle",
  "return_ready",
  "low_ready",
  "net_ready",
  "overhead_ready",
  "sidestep_right",
  "retreat_right",
  "run",
]);

const DIRECTIONAL_GUIDE_IDS = new Set<ShotGuideId>([
  "sidestep_right",
  "retreat_right",
]);

const LOW_ADAPTABLE_SHOTS = new Set<ShotGuideId>([
  "forehand",
  "backhand",
  "volley",
  "block",
  "lob",
  "chiquita",
]);

const SHOT_GUIDES: ShotGuideEntry[] = [
  // --- BASIS & HALTUNGEN ---
  {
    id: "idle",
    category: "basics",
    name: { de: "Grundstellung", en: "Ready Stance", es: "Posición base" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Vor jedem gegnerischen Schlag - sowohl an der Grundlinie als auch im Halbfeld.",
      en: "Before every opponent shot - both at the baseline and in mid-court.",
      es: "Antes de cada golpe rival, tanto en el fondo como en media pista.",
    },
    technique: {
      de: "Knie leicht gebeugt, aktiver Stand auf den Fußballen, Schläger im Continental-Griff hochkant vor der Brust, freie Hand stützt am Schlägerherz.",
      en: "Knees slightly bent, active stance on the balls of your feet, racket vertical in Continental grip at chest height, free hand supporting the throat.",
      es: "Rodillas flexionadas, apoyo activo en las puntas, pala de canto delante del pecho en empuñadura continental y mano libre en el corazón.",
    },
    tactic: {
      de: "Verkürzt die Reaktionszeit für Vorhand, Rückhand und schnelle Richtungswechsel gleichermaßen.",
      en: "Cuts reaction time equally for forehand, backhand, and rapid direction changes.",
      es: "Reduce el tiempo de reacción por igual para derecha, revés y cambios rápidos de dirección.",
    },
    mistake: {
      de: "Schläger zu tief neben der Hüfte hängen lassen oder zu aufrecht auf den Fersen stehen.",
      en: "Dropping the racket down by the hip or standing upright on your heels.",
      es: "Dejar caer la pala junto a la cadera o quedarse rígido sobre los talones.",
    },
  },
  {
    id: "return_ready",
    category: "basics",
    name: { de: "Return-Hocke", en: "Return Stance", es: "Posición de resto" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Bei der Aufschlagannahme oder wenn du einen kontrollierten Abpraller von der Scheibe erwartest.",
      en: "When receiving serve or reading a controlled rebound off the glass.",
      es: "Al restar un saque o al esperar un rebote controlado en el cristal.",
    },
    technique: {
      de: "Breiter Stand, Schwerpunkt deutlich tiefer als in der Grundstellung, leicht nach vorne gelehnt mit wachem Federn aus den Knien.",
      en: "Wide base, center of gravity noticeably lower than normal ready stance, slight forward lean with active knee spring.",
      es: "Base amplia, centro de gravedad más bajo que en la posición base, ligera inclinación adelante y flexión activa.",
    },
    tactic: {
      de: "Ermöglicht einen explosiven ersten Schritt zur Seitenscheibe oder nach vorne gegen kurze Aufschläge.",
      en: "Enables an explosive first step toward the side glass or forward against short serves.",
      es: "Permite un primer paso explosivo hacia el cristal lateral o hacia adelante ante saques cortos.",
    },
    mistake: {
      de: "Zu steif warten und erst reagieren, wenn der Ball schon abgesprungen ist.",
      en: "Waiting too stiffly and reacting only after the ball has already bounced.",
      es: "Esperar demasiado rígido y reaccionar solo después de que la bola haya botado.",
    },
  },
  {
    id: "low_ready",
    category: "basics",
    name: { de: "Tiefe Hocke", en: "Low Defense", es: "Defensa baja" },
    level: { de: "Fortgeschritten", en: "Intermediate", es: "Intermedio" },
    when: {
      de: "Bei sehr flachen Bällen unter Kniehöhe - etwa nach einer Víbora, einem abfallenden Slice aus der Scheibe oder vor einer Chiquita.",
      en: "For very low balls below knee height - such as a Víbora, a dropping slice off the glass, or setting up a Chiquita.",
      es: "Para bolas muy bajas por debajo de la rodilla, como una víbora, un cortado tras el cristal o al preparar una chiquita.",
    },
    technique: {
      de: "Tief aus den Beinen beugen statt nur den Rücken zu krümmen, Schlägerkopf ruhig und tief vor dem Körper führen.",
      en: "Drop deeply through your legs rather than hunching your back, keeping the racket head calm and low in front.",
      es: "Flexiona a fondo las piernas sin encorvar la espalda, manteniendo la cabeza de la pala baja y firme delante.",
    },
    tactic: {
      de: "Nur wenn du unter den Ball kommst, kannst du trotz Druck noch sauber lobben oder flach gegenkontern.",
      en: "Getting underneath the ball is the only way to lift a clean lob or soft counter under pressure.",
      es: "Solo metiéndote por debajo de la bola podrás levantar un globo limpio o contragolpear bajo presión.",
    },
    mistake: {
      de: "Mit gestreckten Beinen nach unten greifen und den Ball aus dem Handgelenk ins Netz schaufeln.",
      en: "Reaching down with straight legs and scooping the ball into the net with the wrist.",
      es: "Agacharse con las piernas estiradas y meter la bola en la red de muñeca.",
    },
  },
  {
    id: "net_ready",
    category: "basics",
    name: { de: "Netz-Stance", en: "Net Ready", es: "Guardia en red" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Sobald dein Team das Netz erobert hat oder du als Partner des Aufschlägers vorne stehst.",
      en: "Whenever your team controls the net or when you stand up front as the server's partner.",
      es: "Siempre que tu pareja domine la red o estés delante como compañero del sacador.",
    },
    technique: {
      de: "Kompakter, stabiler Stand mit etwas höherem Schlägerkopf vor der Brust und beiden Händen eng am Griff.",
      en: "Compact, balanced stance with the racket head held higher in front of the chest and both hands close.",
      es: "Postura compacta y equilibrada con la pala más alta delante del pecho y ambas manos juntas.",
    },
    tactic: {
      de: "Hält dich blitzschnell bereit für direkte Volleys und Reflex-Blocks auf Körperhöhe.",
      en: "Keeps you instantly ready for punch volleys and chest-height reflex blocks.",
      es: "Te mantiene listo al instante para voleas firmes y bloqueos reflejos al cuerpo.",
    },
    mistake: {
      de: "Am Netz den Schläger zu tief tragen und dadurch von harten Bällen auf die Brust überrascht werden.",
      en: "Carrying the racket too low at the net and getting jammed by fast chest-high shots.",
      es: "Llevar la pala demasiado baja en la red y verse sorprendido por bolas rápidas al pecho.",
    },
  },
  {
    id: "overhead_ready",
    category: "basics",
    name: { de: "Überkopf-Setup", en: "Overhead Prep", es: "Armado aéreo" },
    level: { de: "Fortgeschritten", en: "Intermediate", es: "Intermedio" },
    when: {
      de: "Sofort sobald ein gegnerischer Lob steigt oder ein hoher Rückscheiben-Rebound ein Bajada-Fenster öffnet.",
      en: "The instant an opponent lob rises or a high back-glass rebound opens a Bajada window.",
      es: "En cuanto sube un globo rival o un rebote alto en el cristal abre ventana de bajada.",
    },
    technique: {
      de: "Sofort seitlich aufdrehen, Schläger hoch hinter die Schulter heben und mit der linken Hand aktiv zum Ball zeigen.",
      en: "Turn sideways immediately, lift the racket high behind your shoulder, and point actively at the ball with your free hand.",
      es: "Gírate de lado al instante, sube la pala detrás del hombro y señala activamente la bola con la mano libre.",
    },
    tactic: {
      de: "Durch das frühe Laden behältst du bis zuletzt alle Optionen offen: Bandeja, Víbora, Smash oder Bajada.",
      en: "Early loading keeps all options disguised until contact: Bandeja, Víbora, Smash, or Bajada.",
      es: "El armado temprano mantiene ocultas todas tus opciones: bandeja, víbora, remate o bajada.",
    },
    mistake: {
      de: "Frontal unter den Ball laufen und erst ausholen, wenn der Ball schon zu tief fällt.",
      en: "Running square underneath the ball and loading only after it has dropped too low.",
      es: "Correr de frente bajo la bola y armar tarde cuando ya ha caído demasiado.",
    },
  },
  {
    id: "serve",
    category: "basics",
    name: { de: "Aufschlag", en: "Serve", es: "Saque" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Zu Beginn jedes Punktes diagonal ins gegnerische Aufschlagfeld.",
      en: "At the start of every point diagonally into the opponent service box.",
      es: "Al inicio de cada punto en diagonal hacia el cuadro de saque rival.",
    },
    technique: {
      de: "Seitlich stehen, Ball locker vor dem Körper fallen lassen und nach dem Aufsprung unter Hüfthöhe mit leichtem Slice treffen.",
      en: "Stand sideways, drop the ball cleanly in front of your body, and strike below waist height with light slice after the bounce.",
      es: "Colócate de lado, deja caer la bola delante y golpea por debajo de la cintura con ligero efecto cortado.",
    },
    tactic: {
      de: "Ersten Aufschlag sicher an die Seitenscheibe oder T-Linie platzieren und sofort ans Netz vorrücken.",
      en: "Place the first serve reliably toward the side glass or T-line and advance immediately to the net.",
      es: "Dirige el primer saque al cristal lateral o a la T y sube de inmediato a la red.",
    },
    mistake: {
      de: "Ball aktiv nach oben werfen statt fallen lassen oder über Hüfthöhe schlagen.",
      en: "Tossing the ball upward instead of dropping it, or contacting above waist height.",
      es: "Lanzar la bola hacia arriba en vez de soltarla o impactar por encima de la cintura.",
    },
  },

  // --- BEINARBEIT ---
  {
    id: "sidestep_right",
    category: "footwork",
    name: { de: "Seitwärtsschritt", en: "Sidestep", es: "Paso lateral" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Wenn du in derselben Reihe seitlich verschiebst - etwa um am Netz die Mitte zu schließen oder außen abzudecken.",
      en: "When shifting laterally along the same line - closing the center gap or covering the sideline at the net.",
      es: "Al desplazarte lateralmente en la misma línea, cerrando el centro o cubriendo el paralelo en la red.",
    },
    technique: {
      de: "Tief im Schwerpunkt bleiben, schnelle Chassé-Schritte ohne die Beine zu überkreuzen, Blick und Schläger bleiben voll zum Netz gerichtet.",
      en: "Stay low with quick shuffle steps without crossing your feet, keeping eyes and racket square toward the net.",
      es: "Mantén el centro de gravedad bajo con pasos laterales rápidos sin cruzar los pies, mirando siempre a la red.",
    },
    tactic: {
      de: "Erlaubt blitzschnelles Abstoppen und sauberes Blocken, falls der Gegner überraschend auf deine alte Position spielt.",
      en: "Lets you brake instantly and react cleanly if the opponent hits behind your movement.",
      es: "Permite frenar al instante y reaccionar si el rival golpea a contrapié.",
    },
    mistake: {
      de: "Sich seitlich komplett wegdrehen und dadurch die Schlägerbereitschaft vor dem Körper verlieren.",
      en: "Turning fully sideways away from the net and losing ready racket position.",
      es: "Girarse por completo de lado perdiendo la posición preparada de la pala.",
    },
  },
  {
    id: "retreat_right",
    category: "footwork",
    name: { de: "Seitwärts-Rückzug", en: "Sideways Retreat", es: "Retroceso lateral" },
    level: { de: "Fortgeschritten", en: "Intermediate", es: "Intermedio" },
    when: {
      de: "Wenn du nach einem gegnerischen Lob vom Netz zurückweichst, um eine Bandeja, Víbora oder einen Scheibenball zu spielen.",
      en: "When retreating from the net against a lob to set up a Bandeja, Víbora, or back-glass defense.",
      es: "Al retroceder desde la red ante un globo para preparar una bandeja, víbora o defensa de cristal.",
    },
    technique: {
      de: "Schultern seitlich aufdrehen und mit schnellen Seitwärts-Rückschritten absetzen, während Kopf und Augen permanent am Ball bleiben.",
      en: "Open your shoulders sideways and backpedal with quick lateral steps while keeping head and eyes locked on the ball.",
      es: "Abre los hombros de lado y retrocede con pasos laterales rápidos sin quitar la vista de la bola.",
    },
    tactic: {
      de: "Verhindert unkontrolliertes Rückwärtsstolpern und bringt dich direkt in eine schlagbereite Seitenstellung.",
      en: "Prevents off-balance backpedaling and lands you straight into a sideways hitting stance.",
      es: "Evita perder el equilibrio hacia atrás y te deja ya perfilado para golpear.",
    },
    mistake: {
      de: "Mit dem Rücken zum Netz weglaufen und den Ball erst im letzten Moment wiederfinden.",
      en: "Turning your back completely to the net and losing track of the ball.",
      es: "Dar la espalda por completo a la red perdiendo de vista la bola.",
    },
  },
  {
    id: "run",
    category: "footwork",
    name: { de: "Sprint & Tragegriff", en: "Court Sprint", es: "Carrera en pista" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Für weite Wege nach vorne ans Netz (z. B. nach Aufschlag oder Lob) oder beim schnellen Ablaufen langer diagonaler Bälle.",
      en: "For covering longer distances forward to the net (after a serve or lob) or chasing down wide balls.",
      es: "Para cubrir distancias largas hacia la red (tras saque o globo) o llegar a bolas abiertas.",
    },
    technique: {
      de: "Aktive Vorlage, kraftvoller Abdruck aus den Beinen und den Schläger kompakt schräg nach innen vor dem Körper tragen.",
      en: "Active forward lean, explosive leg drive, carrying the racket compactly angled inward in front of the torso.",
      es: "Inclinación activa hacia adelante, impulso firme de piernas y pala recogida en diagonal delante del cuerpo.",
    },
    tactic: {
      de: "Spart wertvolle Zehntelsekunden und lässt dich am Ziel direkt ohne Umweg in den Split-Step bremsen.",
      en: "Saves crucial tenths of a second and lets you brake straight into a balanced split-step.",
      es: "Ahorra décimas clave y permite frenar directamente en un split-step equilibrado.",
    },
    mistake: {
      de: "Den Schläger flach wie ein Tablett vor sich herschieben oder wild neben dem Körper schlenkern.",
      en: "Holding the racket flat like a tray or swinging it loosely out to the side while sprinting.",
      es: "Llevar la pala plana como una bandeja o balancearla suelta al correr.",
    },
  },

  // --- GRUNDLINIE ---
  {
    id: "forehand",
    category: "baseline",
    name: { de: "Vorhand", en: "Forehand", es: "Derecha" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Standardschlag von der Grundlinie oder nach einem kontrollierten Scheibenabpraller.",
      en: "Standard groundstroke from the baseline or after a controlled glass rebound.",
      es: "Golpe base desde el fondo de pista o tras un rebote controlado en el cristal.",
    },
    technique: {
      de: "Früh seitlich drehen, kompakt ausholen, Ball vor der vorderen Hüfte treffen und bei tiefen Bällen aktiv aus den Knien mitgehen.",
      en: "Turn sideways early, keep the backswing compact, strike in front of your lead hip, and bend deeper on low balls.",
      es: "Gira pronto de lado, preparación corta, impacta delante de la cadera y flexiona más en bolas bajas.",
    },
    tactic: {
      de: "Druck rausnehmen, flach über das Netz spielen und den Gegner in unkomfortable Positionen zwingen.",
      en: "Keep the ball low over the net and force opponents into awkward defensive positions.",
      es: "Mantén la bola baja sobre la red y obliga a los rivales a defender incómodos.",
    },
    mistake: {
      de: "Zu weit wie im Tennis ausholen, wodurch der Treffpunkt zu spät hinter dem Körper liegt.",
      en: "Taking a huge tennis-style backswing, causing late contact behind the body.",
      es: "Hacer una preparación demasiado larga tipo tenis, impactando tarde detrás del cuerpo.",
    },
  },
  {
    id: "backhand",
    category: "baseline",
    name: { de: "Rückhand", en: "Backhand", es: "Revés" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Für Bälle auf deine schwache Seite an der Grundlinie oder beim Verteidigen aus der Ecke.",
      en: "For balls to your non-dominant side at the baseline or defending out of the corner.",
      es: "Para bolas hacia tu lado débil en el fondo o defendiendo desde la esquina.",
    },
    technique: {
      de: "Schultern deutlich eindrehen, linke Hand führt den Schläger beim Ausholen mit, beim Treffpunkt nach vorne schieben und links ausbalancieren.",
      en: "Rotate shoulders sideways, guide the backswing with your free hand, extend forward through contact, and counter-balance with the free arm.",
      es: "Gira bien los hombros, lleva la pala atrás con la mano libre, empuja adelante y equilibra atrás con el brazo libre.",
    },
    tactic: {
      de: "Ruhig cross über das niedrige Netz spielen, um Fehler zu vermeiden und Zeit für die Rückkehr zu gewinnen.",
      en: "Play calmly cross-court over the lower center of the net to avoid errors and buy recovery time.",
      es: "Juega cruzado con control sobre la parte baja de la red para ganar tiempo y evitar errores.",
    },
    mistake: {
      de: "Frontal zum Netz stehen bleiben und nur aus dem Handgelenk schlagen.",
      en: "Staying square to the net and flicking only with the wrist.",
      es: "Quedarse de frente a la red y golpear solo de muñeca.",
    },
  },
  {
    id: "lob",
    category: "baseline",
    name: { de: "Lob", en: "Lob", es: "Globo" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Wenn die Gegner dominant am Netz stehen und du Zeit hast, den Ball kontrolliert unter dem Ball anzusetzen.",
      en: "When opponents control the net and you have time to get underneath the ball.",
      es: "Cuando los rivales dominan la red y tienes tiempo para meterte debajo de la bola.",
    },
    technique: {
      de: "Tief in die Knie gehen, Schlägerfläche leicht öffnen und den Ball mit langem, ruhigem Zug von unten nach oben heben.",
      en: "Bend deeply at the knees, open the racket face slightly, and lift smoothly from low to high using your legs.",
      es: "Flexiona mucho las rodillas, abre ligeramente la cara y acompaña largo de abajo hacia arriba con las piernas.",
    },
    tactic: {
      de: "Wichtigster Schlag im Padel: drängt die Gegner vom Netz weg und ermöglicht dir den eigenen Netzangriff.",
      en: "The most important shot in padel: pushes opponents off the net so your team can take over.",
      es: "El golpe clave del pádel: desplaza a los rivales al fondo para recuperar la red.",
    },
    mistake: {
      de: "Zu kurz oder zu flach spielen - das serviert den Gegnern einen direkten Smash.",
      en: "Hitting too short or flat, handing the opponents an easy overhead smash.",
      es: "Quedarse corto o demasiado bajo, regalando un remate fácil.",
    },
  },
  {
    id: "chiquita",
    category: "baseline",
    name: { de: "Chiquita", en: "Chiquita", es: "Chiquita" },
    level: { de: "Fortgeschritten", en: "Intermediate", es: "Intermedio" },
    when: {
      de: "Wenn Gegner am Netz auf einen Lob warten und etwas zu weit von der Netzkante entfernt stehen.",
      en: "When net players anticipate a lob and stand slightly too far back from the net.",
      es: "Cuando los rivales esperan un globo y se separan ligeramente de la red.",
    },
    technique: {
      de: "Tief stehen, kurze Bewegung ohne Schwung, Ball gefühlvoll mit leicht offener Fläche knapp über das Netz schieben.",
      en: "Stay low with a short compact motion and gently guide the ball just over the net with a slightly open face.",
      es: "Posición baja, gesto muy corto y toque suave para pasar la bola rozando la red.",
    },
    tactic: {
      de: "Zwingt den Netzspieler zu einem tiefen Volley von unten nach oben und eröffnet Konter oder Netzübernahme.",
      en: "Forces an upward defensive volley from below net height and opens up a counterattack.",
      es: "Obliga a volear por debajo de la red y abre la puerta a contraatacar o subir.",
    },
    mistake: {
      de: "Zu hoch ansetzen, sodass der Gegner den Ball bequem über Netzkantenhöhe attackieren kann.",
      en: "Floating the ball too high so the opponent attacks comfortably above net height.",
      es: "Levantarla demasiado, permitiendo al rival atacar cómodamente por encima de la red.",
    },
  },
  {
    id: "bajada",
    category: "baseline",
    name: { de: "Bajada", en: "Bajada", es: "Bajada de pared" },
    level: { de: "Fortgeschritten", en: "Intermediate", es: "Intermedio" },
    when: {
      de: "Nach einem hohen Abpraller von der eigenen Rückscheibe, wenn du den Ball deutlich über Netzkantenhöhe treffen kannst.",
      en: "After a high rebound off your back glass when you can strike clearly above net height.",
      es: "Tras un rebote alto en tu cristal de fondo cuando puedes golpear por encima de la red.",
    },
    technique: {
      de: "Schnell hinter den Ball kommen, Schläger hoch hinter der Schulter laden und aktiv von oben nach vorne durchbeschleunigen.",
      en: "Get behind the ball quickly, load the racket high behind your shoulder, and accelerate aggressively forward and down.",
      es: "Colócate rápido detrás de la bola, arma alto y acelera de arriba hacia adelante.",
    },
    tactic: {
      de: "Verwandelt eine Verteidigungssituation in einen direkten Angriff auf Körper, Füße oder Lücken der Gegner.",
      en: "Turns defense into instant offense aimed at the opponents' body, feet, or open gaps.",
      es: "Convierte una defensa en ataque directo al cuerpo, a los pies o a los huecos.",
    },
    mistake: {
      de: "Aus zu tiefer Position draufhauen oder nicht weit genug hinter dem Ball stehen.",
      en: "Swinging hard when the ball has already dropped too low, or hitting off the back foot.",
      es: "Acelerar cuando la bola ya ha caído demasiado o golpear desequilibrado hacia atrás.",
    },
  },

  // --- NETZSPIEL ---
  {
    id: "volley",
    category: "net",
    name: { de: "Volley", en: "Volley", es: "Volea" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Deine Hauptwaffe am Netz, um Bälle direkt aus der Luft vor dem Aufsprung zu spielen.",
      en: "Your primary net weapon to strike balls out of the air before they bounce.",
      es: "Tu arma principal en la red para golpear la bola en el aire antes del bote.",
    },
    technique: {
      de: "Minimal ausholen, Schlägerkopf stabil über Handgelenkshöhe halten und mit einem Schritt nach vorne kurz blockend durchdrücken.",
      en: "Minimal backswing, keep the racket head above wrist height, and punch forward cleanly while stepping into the ball.",
      es: "Preparación mínima, cabeza de la pala firme por encima de la muñeca y empuje corto dando un paso adelante.",
    },
    tactic: {
      de: "Tiefe und flachen Absprung erzwingen, bevorzugt auf Füße, Mitte oder Richtung Seitenglas.",
      en: "Create depth and a low bounce, targeting the feet, center gap, or side glass.",
      es: "Busca profundidad y bote bajo hacia los pies, el centro o el cristal lateral.",
    },
    mistake: {
      de: "Zu weit hinter die Schulter ausholen und den Ball unkontrolliert ins Glas prallen lassen.",
      en: "Swinging back behind the shoulder and blasting the ball straight into the back glass.",
      es: "Llevar la pala detrás del hombro y mandar la bola directa al cristal de fondo.",
    },
  },
  {
    id: "block",
    category: "net",
    name: { de: "Block", en: "Block", es: "Bloqueo" },
    level: { de: "Basis", en: "Basic", es: "Básico" },
    when: {
      de: "Gegen sehr harte gegnerische Schläge oder schnelle Bajadas, wenn keine Zeit zum Ausholen bleibt.",
      en: "Against very fast opponent drives or bajadas when there is no time to swing.",
      es: "Ante golpes muy rápidos o bajadas potentes cuando no hay tiempo de armar.",
    },
    technique: {
      de: "Tief stehen, Handgelenk fest halten, Schläger wie eine ruhige Wand vor den Körper stellen und die Energie des Gegners nutzen.",
      en: "Stay low, lock your wrist, present the racket as a calm wall in front of you, and redirect the opponent's pace.",
      es: "Baja el centro de gravedad, muñeca firme y presenta la pala delante usando la fuerza del rival.",
    },
    tactic: {
      de: "Tempo aus dem Ball nehmen, Fehler vermeiden und die eigene Netzposition stabilisieren.",
      en: "Absorb pace, prevent unforced errors, and keep control of the net position.",
      es: "Quita velocidad a la bola, evita errores no forzados y conserva la red.",
    },
    mistake: {
      de: "Gegen einen harten Ball selbst noch aktiv gegenschlagen - der Ball fliegt meist ins Aus.",
      en: "Swinging back hard against a fast ball, which usually sends it straight into the glass.",
      es: "Hacer swing contra una bola rápida, enviándola directa al cristal.",
    },
  },
  {
    id: "bandeja",
    category: "net",
    name: { de: "Bandeja", en: "Bandeja", es: "Bandeja" },
    level: { de: "Fortgeschritten", en: "Intermediate", es: "Intermedio" },
    when: {
      de: "Gegen einen mittellangen Lob, der für einen direkten Smash zu tief im Feld liegt.",
      en: "Against a medium-deep lob that is too far back for a winning smash.",
      es: "Contra un globo medio-profundo que queda demasiado atrás para rematar.",
    },
    technique: {
      de: "Sofort seitlich drehen, freie Hand zeigt zum Ball, Schläger auf Augenhöhe seitlich offen führen und mit kontrolliertem Slice tief ins Eck schieben.",
      en: "Turn sideways immediately, point at the ball with your free hand, contact outside at eye height with controlled slice.",
      es: "Gírate de lado al instante, señala con la mano libre e impacta al costado a la altura de los ojos con efecto cortado.",
    },
    tactic: {
      de: "Kein Gewinnschlag, sondern ein Kontrollschlag: Ball bleibt flach hinten, damit du das Netz nicht verlierst.",
      en: "Not a winner but a control shot: keeps the ball low in the back corner so you hold the net.",
      es: "Golpe de control para mantener la bola baja al fondo y no perder la red.",
    },
    mistake: {
      de: "Zu hart schlagen - der Ball springt hoch von der Rückscheibe ab und lädt zum Konter ein.",
      en: "Hitting too hard, causing a high rebound off the back glass that invites a counterattack.",
      es: "Pegarle demasiado fuerte, levantando el rebote en el cristal para el contraataque rival.",
    },
  },
  {
    id: "vibora",
    category: "net",
    name: { de: "Víbora", en: "Víbora", es: "Víbora" },
    level: { de: "Profi", en: "Pro", es: "Pro" },
    when: {
      de: "Gegen einen etwas kürzeren Lob, wenn du offensiv Druck mit starkem Seitenschnitt aufbauen willst.",
      en: "Against a slightly shorter lob when you want offensive pressure with heavy sidespin.",
      es: "Ante un globo algo más corto cuando buscas presión ofensiva con efecto lateral.",
    },
    technique: {
      de: "Seitlich laden, Schläger enger hinter den Kopf führen und seitlich auf Ohrhöhe mit schneller Peitschenbewegung um den Ball wischen.",
      en: "Coil sideways, tuck the racket behind your head, and whip rapidly around the outside of the ball at ear height.",
      es: "Arma de lado con la pala detrás de la cabeza y envuelve la bola por el exterior con un latigazo rápido.",
    },
    tactic: {
      de: "Der Ball taucht nach der Scheibe flach und seitlich weg und macht dem Verteidiger die Ecke extrem schwer.",
      en: "The ball skids low and sideways off the glass, making corner defense extremely difficult.",
      es: "La bola sale baja y rápida tras el cristal, dificultando al máximo la defensa en la esquina.",
    },
    mistake: {
      de: "Ball zu weit hinter dem Kopf treffen oder ohne Körperrotation nur aus dem Arm reißen.",
      en: "Contacting behind the head or pulling only with the arm without torso rotation.",
      es: "Impactar detrás de la cabeza o tirar solo de brazo sin rotación de tronco.",
    },
  },
  {
    id: "smash",
    category: "net",
    name: { de: "Smash", en: "Smash", es: "Remate" },
    level: { de: "Profi", en: "Pro", es: "Pro" },
    when: {
      de: "Nur gegen einen kurzen, zu flachen Lob nahe am Netz, um den Punkt direkt zu beenden.",
      en: "Only against a short lob close to the net to finish the point directly.",
      es: "Solo ante un globo corto cerca de la red para definir el punto.",
    },
    technique: {
      de: "Seitliche Trophy-Pose mit tiefer Beinladung, maximale Streckung über dem Kopf und explosiver Durchschwung Richtung linke Hüfte.",
      en: "Sideways trophy load with bent legs, full extension overhead, and explosive follow-through across the left hip.",
      es: "Posición lateral cargando piernas, máxima extensión arriba y terminación explosiva hacia la cadera izquierda.",
    },
    tactic: {
      de: "Entweder flach aufs eigene Feld zurückholen oder mit Topspin als Por 3 über die 3m-Seitenwand spielen.",
      en: "Either bring the ball back to your side or kick it with topspin Por 3 over the 3m side wall.",
      es: "Traerla a tu campo o sacarla por 3 metros por el lateral con efecto liftado.",
    },
    mistake: {
      de: "Zu weit hinten im Feld smashen - der Ball bleibt im Feld und der Gegner übernimmt sofort das Netz.",
      en: "Smashing from too far back, leaving a high rebound that lets opponents steal the net.",
      es: "Rematar desde demasiado atrás dejando un rebote alto que cede la red al rival.",
    },
  },
];

const CATEGORY_DOT: Record<ShotCategory, string> = {
  basics: "bg-emerald-400",
  footwork: "bg-purple-400",
  baseline: "bg-cyan-400",
  net: "bg-orange-400",
};

interface LabBoundaryProps {
  children: React.ReactNode;
}

class LabBoundary extends React.Component<LabBoundaryProps, { hasError: boolean }> {
  constructor(props: LabBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return null;
    }
    return this.props.children;
  }
}

export interface ShotBasicsLab3DProps {
  racketId?: string | null;
  lowPerfMode?: boolean;
  initialShotId?: ShotGuideId;
  playRequestKey?: number;
}

export default function ShotBasicsLab3D({
  racketId,
  lowPerfMode = false,
  initialShotId = "forehand",
  playRequestKey = 0,
}: ShotBasicsLab3DProps) {
  const { lang } = useTranslation();

  const tr = (text: LocalizedText) =>
    lang === "en" ? text.en : lang === "es" ? text.es : text.de;

  const ui = (de: string, en: string, es: string) =>
    lang === "en" ? en : lang === "es" ? es : de;

  const [categoryFilter, setCategoryFilter] = useState<"all" | ShotCategory>("all");
  const [selectedId, setSelectedId] = useState<ShotGuideId>(
    playRequestKey > 0 ? initialShotId : "idle"
  );
  const [expandedId, setExpandedId] = useState<ShotGuideId | null>(
    playRequestKey > 0 ? initialShotId : null
  );
  const [activeAnim, setActiveAnim] = useState<PlayerAction>(
    playRequestKey > 0 ? initialShotId : "idle"
  );
  const [triggerKey, setTriggerKey] = useState<number>(1);
  const [speed, setSpeed] = useState<0.35 | 1>(1);
  const [loopEnabled, setLoopEnabled] = useState<boolean>(false);
  const [autoRotate, setAutoRotate] = useState<boolean>(false);
  const [lowBallMode, setLowBallMode] = useState<boolean>(false);
  const [directionSide, setDirectionSide] = useState<"right" | "left">("right");

  const loopTimerRef = useRef<TimeoutHandle | null>(null);

  const equippedRacketId =
    racketId ||
    (typeof window !== "undefined"
      ? localStorage.getItem("tacpadel_racket_id") || "racket_starter"
      : "racket_starter");

  const equippedSkinUrl = useMemo(() => {
    try {
      return resolveSkinAsset(getEquippedSkinId()).url;
    } catch {
      return "/meshy_player.glb";
    }
  }, []);

  const visibleGuides = useMemo(
    () =>
      categoryFilter === "all"
        ? SHOT_GUIDES
        : SHOT_GUIDES.filter((g) => g.category === categoryFilter),
    [categoryFilter]
  );

  const activeGuide =
    SHOT_GUIDES.find((g) => g.id === selectedId) || SHOT_GUIDES[0];
  const expandedGuide = expandedId
    ? SHOT_GUIDES.find((g) => g.id === expandedId) || null
    : null;

  const isContinuousSelected = CONTINUOUS_GUIDE_IDS.has(selectedId);
  const isDirectionalSelected = DIRECTIONAL_GUIDE_IDS.has(selectedId);
  const isLowAdaptableSelected = LOW_ADAPTABLE_SHOTS.has(selectedId);

  const resolveAnimForGuide = (
    guideId: ShotGuideId,
    dir: "right" | "left"
  ): PlayerAction => {
    if (guideId === "sidestep_right") {
      return dir === "left" ? "sidestep_left" : "sidestep_right";
    }
    if (guideId === "retreat_right") {
      return dir === "left" ? "retreat_left" : "retreat_right";
    }
    return guideId;
  };

  const clearLoopTimer = () => {
    if (loopTimerRef.current) {
      clearTimeout(loopTimerRef.current);
      loopTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearLoopTimer();
    };
  }, []);

  useEffect(() => {
    if (playRequestKey > 0) {
      clearLoopTimer();
      setCategoryFilter("all");
      setSelectedId(initialShotId);
      setExpandedId(initialShotId);
      setActiveAnim(resolveAnimForGuide(initialShotId, directionSide));
      setTriggerKey((k) => k + 1);
    }
  }, [initialShotId, playRequestKey]);

  const replayShot = (shotId: ShotGuideId, dir: "right" | "left" = directionSide) => {
    clearLoopTimer();
    setSelectedId(shotId);
    setActiveAnim(resolveAnimForGuide(shotId, dir));
    setTriggerKey((k) => k + 1);
  };

  const handleShotButtonClick = (shotId: ShotGuideId) => {
    if (expandedId === shotId) {
      clearLoopTimer();
      setExpandedId(null);
      setSelectedId("idle");
      setActiveAnim("idle");
      return;
    }

    clearLoopTimer();
    setSelectedId(shotId);
    setExpandedId(shotId);
    if (!LOW_ADAPTABLE_SHOTS.has(shotId)) {
      setLowBallMode(false);
    }
    setActiveAnim(resolveAnimForGuide(shotId, directionSide));
    setTriggerKey((k) => k + 1);
  };

  const handleToggleDirection = () => {
    const nextDir: "right" | "left" = directionSide === "right" ? "left" : "right";
    setDirectionSide(nextDir);
    if (isDirectionalSelected) {
      setActiveAnim(resolveAnimForGuide(selectedId, nextDir));
      setTriggerKey((k) => k + 1);
    }
  };

  const handleToggleLowBall = () => {
    const nextLow = !lowBallMode;
    setLowBallMode(nextLow);
    if (isLowAdaptableSelected) {
      replayShot(selectedId);
    }
  };

  const handleActionFinished = () => {
    if (CONTINUOUS_GUIDE_IDS.has(selectedId)) return;
    if (loopEnabled && expandedId === selectedId) {
      clearLoopTimer();
      loopTimerRef.current = setTimeout(() => {
        setActiveAnim(resolveAnimForGuide(selectedId, directionSide));
        setTriggerKey((k) => k + 1);
      }, 450);
    } else {
      setActiveAnim("idle");
    }
  };

  return (
    <div className="w-full bg-[#050b14] border border-cyan-500/30 rounded-2xl p-3 sm:p-4 shadow-2xl flex flex-col gap-3">
      {/* Kompakte Kopfzeile */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-black uppercase tracking-[0.2em] text-cyan-400">
            {ui("3D Schlag- & Bewegungs-Labor", "3D Shot & Footwork Lab", "Laboratorio 3D")}
          </span>
          <span className="text-[9px] text-slate-400 font-bold hidden sm:inline">
            {ui(
              "Haltung, Beinarbeit oder Schlag für Demo wählen",
              "Tap a stance, footwork or shot for demo",
              "Elige postura, pasos o golpe para demo"
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            onClick={() => setSpeed((s) => (s === 1 ? 0.35 : 1))}
            className={`px-2 py-1 rounded-lg text-[9px] font-black uppercase tracking-wider border transition-all ${
              speed === 0.35
                ? "bg-amber-500/25 border-amber-400 text-amber-300"
                : "bg-slate-900 border-slate-700 text-slate-300 hover:text-white"
            }`}
          >
            {speed === 0.35 ? "0.35x" : "1x"}
          </button>

          <button
            onClick={() => {
              const next = !loopEnabled;
              setLoopEnabled(next);
              if (next && expandedId && !CONTINUOUS_GUIDE_IDS.has(expandedId)) {
                replayShot(expandedId);
              } else {
                clearLoopTimer();
              }
            }}
            className={`px-2 py-1 rounded-lg text-[9px] font-black uppercase tracking-wider border transition-all ${
              loopEnabled
                ? "bg-cyan-500/25 border-cyan-400 text-cyan-300"
                : "bg-slate-900 border-slate-700 text-slate-300 hover:text-white"
            }`}
          >
            {ui("Schleife", "Loop", "Bucle")}
          </button>

          <button
            onClick={() => setAutoRotate((v) => !v)}
            className={`px-2 py-1 rounded-lg text-[9px] font-black uppercase tracking-wider border transition-all ${
              autoRotate
                ? "bg-purple-500/25 border-purple-400 text-purple-300"
                : "bg-slate-900 border-slate-700 text-slate-300 hover:text-white"
            }`}
          >
            {ui("Drehen", "Rotate", "Girar")}
          </button>
        </div>
      </div>

      {/* 1. 3D-ANIMATIONSBOX (kompakt & sticky, bleibt beim Lesen im Fenster sichtbar) */}
      <div className="sticky top-2 z-20">
        <div className="w-full h-56 sm:h-72 bg-[#020408] rounded-xl border border-slate-800 shadow-[0_8px_24px_rgba(0,0,0,0.75)] relative overflow-hidden cursor-grab active:cursor-grabbing">
          {/* Aktiver Eintrag oben links */}
          <div className="absolute top-2.5 left-2.5 z-10 pointer-events-none flex items-center gap-1.5 flex-wrap max-w-[80%]">
            <span className="px-2 py-0.5 rounded-md bg-[#050b18]/90 border border-cyan-500/40 text-[9px] font-black uppercase tracking-widest text-cyan-300">
              {tr(activeGuide.name)}
            </span>
            <span className="px-1.5 py-0.5 rounded-md bg-[#050b18]/85 border border-slate-700 text-[8px] font-bold uppercase tracking-wider text-slate-300">
              {tr(activeGuide.level)}
            </span>
            {isLowAdaptableSelected && lowBallMode && (
              <span className="px-1.5 py-0.5 rounded-md bg-amber-950/90 border border-amber-500/50 text-[8px] font-black uppercase tracking-wider text-amber-300">
                {ui("Tiefe Hocke", "Low Crouch", "Baja")}
              </span>
            )}
          </div>

          {/* Hinweis unten links */}
          <div className="absolute bottom-2 left-2.5 z-10 pointer-events-none hidden sm:block">
            <span className="text-[8px] font-bold uppercase tracking-wider text-slate-400">
              {ui("Ziehen zum Drehen | Zoomen möglich", "Drag to rotate | Zoom enabled", "Arrastra para girar | Zoom activo")}
            </span>
          </div>

          {/* Kontext-Steuerung unten rechts (Tiefer Ball / L-R / Abspielen) */}
          <div className="absolute bottom-2 right-2.5 z-10 flex items-center gap-1.5">
            {isDirectionalSelected && (
              <button
                onClick={handleToggleDirection}
                className="px-2.5 py-1 rounded-lg bg-purple-600/85 hover:bg-purple-500 border border-purple-400/60 text-white text-[9px] font-black uppercase tracking-widest shadow-md transition-all"
              >
                {directionSide === "right"
                  ? ui("Richtung: Rechts ↔", "Dir: Right ↔", "Dir: Derecha ↔")
                  : ui("Richtung: Links ↔", "Dir: Left ↔", "Dir: Izquierda ↔")}
              </button>
            )}

            {isLowAdaptableSelected && (
              <button
                onClick={handleToggleLowBall}
                className={`px-2.5 py-1 rounded-lg border text-[9px] font-black uppercase tracking-widest shadow-md transition-all ${
                  lowBallMode
                    ? "bg-amber-500 text-black border-amber-300"
                    : "bg-slate-900/90 hover:bg-slate-800 border-amber-500/50 text-amber-300"
                }`}
              >
                {lowBallMode
                  ? ui("Tiefer Ball: AN", "Low Ball: ON", "Bola baja: SÍ")
                  : ui("Tiefer Ball", "Low Ball", "Bola baja")}
              </button>
            )}

            {!isContinuousSelected && (
              <button
                onClick={() => replayShot(selectedId)}
                className="px-2.5 py-1 rounded-lg bg-cyan-600/90 hover:bg-cyan-500 border border-cyan-400/60 text-white text-[9px] font-black uppercase tracking-widest shadow-md transition-all"
              >
                {ui("Abspielen", "Replay", "Repetir")}
              </button>
            )}
          </div>

          <Canvas
            dpr={lowPerfMode ? 0.8 : 1.25}
            camera={{ position: [0, 1.15, 3.65], fov: 44 }}
            gl={{
              antialias: !lowPerfMode,
              powerPreference: "high-performance",
              precision: lowPerfMode ? "mediump" : "highp",
            }}
          >
            <AdaptiveDpr pixelated />
            <ambientLight intensity={2.4} />
            <directionalLight position={[1.5, 2.5, 3]} intensity={2.3} color="#ffffff" />
            {!lowPerfMode && (
              <>
                <pointLight position={[-1.8, 1.6, 1.4]} intensity={12} color="#00f0ff" distance={9} />
                <pointLight position={[1.8, 1.4, 1.2]} intensity={10} color="#f97316" distance={9} />
              </>
            )}

            <LabBoundary>
              <React.Suspense fallback={null}>
                <AnimatedPadelPlayer
                  modelUrl={equippedSkinUrl}
                  racketId={equippedRacketId}
                  action={activeAnim}
                  triggerKey={triggerKey}
                  speed={speed}
                  showRacket={true}
                  targetHitHeight={isLowAdaptableSelected && lowBallMode ? 0.55 : null}
                  position={[0, -0.92, 0]}
                  scale={1.12}
                  onActionFinished={handleActionFinished}
                />
              </React.Suspense>
            </LabBoundary>

            <OrbitControls
              enableZoom={true}
              minDistance={2.1}
              maxDistance={5.2}
              enablePan={false}
              autoRotate={autoRotate}
              autoRotateSpeed={0.9}
              minPolarAngle={Math.PI / 3.2}
              maxPolarAngle={Math.PI / 1.85}
            />
          </Canvas>
        </div>
      </div>

      {/* 2. KATEGORIE-FILTER & SCHLAG-/HALTUNGS-AUSWAHL */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", label: ui("Alle", "All", "Todos"), dot: null },
                { id: "basics", label: ui("Haltungen", "Stances", "Posturas"), dot: CATEGORY_DOT.basics },
                { id: "footwork", label: ui("Beinarbeit", "Footwork", "Pasos"), dot: CATEGORY_DOT.footwork },
                { id: "baseline", label: ui("Grundlinie", "Baseline", "Fondo"), dot: CATEGORY_DOT.baseline },
                { id: "net", label: ui("Netz", "Net", "Red"), dot: CATEGORY_DOT.net },
              ] as const
            ).map((cat) => {
              const active = categoryFilter === cat.id;
              return (
                <button
                  key={cat.id}
                  onClick={() => setCategoryFilter(cat.id)}
                  className={`px-2 py-1 rounded-md text-[8.5px] font-black uppercase tracking-wider border transition-all flex items-center gap-1 ${
                    active
                      ? "bg-cyan-600/30 border-cyan-400 text-white"
                      : "bg-slate-900/70 border-slate-800 text-slate-300 hover:text-white hover:border-slate-600"
                  }`}
                >
                  {cat.dot && <span className={`w-1.5 h-1.5 rounded-full ${cat.dot}`} />}
                  <span>{cat.label}</span>
                </button>
              );
            })}
          </div>

          <span className="text-[8px] font-bold uppercase tracking-widest text-slate-400 hidden md:inline">
            {ui("Antippen zum Abspielen & Aufklappen", "Tap to play & expand", "Pulsa para ver y desplegar")}
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-1.5">
          {visibleGuides.map((item) => {
            const isOpen = expandedId === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleShotButtonClick(item.id)}
                className={`py-1.5 px-2 rounded-lg text-[9px] font-black uppercase tracking-wider border transition-all flex items-center justify-between gap-1 ${
                  isOpen
                    ? "bg-gradient-to-r from-cyan-600 to-blue-600 border-cyan-400 text-white shadow-[0_0_10px_rgba(6,182,212,0.35)]"
                    : "bg-slate-900/90 border-slate-800 text-slate-200 hover:border-cyan-500/50 hover:text-white"
                }`}
              >
                <span className="flex items-center gap-1.5 truncate">
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${CATEGORY_DOT[item.category]}`} />
                  <span className="truncate">{tr(item.name)}</span>
                </span>
                <span className={`text-[10px] leading-none shrink-0 ${isOpen ? "text-white" : "text-slate-400"}`}>
                  {isOpen ? "-" : "+"}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 3. AUFKLAPPBARE ERKLÄRUNG (NUR SICHTBAR WENN EIN EINTRAG AKTIV AUFGEKLAPPT IST) */}
      <AnimatePresence initial={false}>
        {expandedGuide && (
          <motion.div
            key={expandedGuide.id}
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18 }}
            className="overflow-hidden"
          >
            <div className="bg-[#030611] border border-cyan-500/30 rounded-xl p-3.5 sm:p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-2">
                <div className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${CATEGORY_DOT[expandedGuide.category]}`} />
                  <h4 className="text-xs sm:text-sm font-black uppercase tracking-wider text-white">
                    {tr(expandedGuide.name)}
                  </h4>
                  <span className="text-[8px] font-black uppercase tracking-widest px-2 py-0.5 rounded bg-cyan-950/60 border border-cyan-500/40 text-cyan-300">
                    {tr(expandedGuide.level)}
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  {!CONTINUOUS_GUIDE_IDS.has(expandedGuide.id) && (
                    <button
                      onClick={() => replayShot(expandedGuide.id)}
                      className="px-2.5 py-1 rounded-md bg-cyan-600/20 hover:bg-cyan-600 border border-cyan-500/40 text-cyan-300 hover:text-white text-[9px] font-black uppercase tracking-wider transition-all"
                    >
                      {ui("Nochmal", "Replay", "Repetir")}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      clearLoopTimer();
                      setExpandedId(null);
                      setSelectedId("idle");
                      setActiveAnim("idle");
                    }}
                    className="px-2.5 py-1 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 hover:text-white text-[9px] font-black uppercase tracking-wider transition-all"
                  >
                    {ui("Schließen", "Close", "Cerrar")}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="flex flex-col gap-1">
                  <span className="text-[9px] font-black uppercase tracking-widest text-cyan-400">
                    {ui("Wann einsetzen", "When to use", "Cuándo usarlo")}
                  </span>
                  <p className="text-xs text-slate-200 leading-relaxed">
                    {tr(expandedGuide.when)}
                  </p>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[9px] font-black uppercase tracking-widest text-emerald-400">
                    {ui("Technik und Haltung", "Technique and posture", "Técnica y postura")}
                  </span>
                  <p className="text-xs text-slate-200 leading-relaxed">
                    {tr(expandedGuide.technique)}
                  </p>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-[9px] font-black uppercase tracking-widest text-purple-400">
                    {ui("Taktisches Ziel", "Tactical goal", "Objetivo táctico")}
                  </span>
                  <p className="text-xs text-slate-200 leading-relaxed">
                    {tr(expandedGuide.tactic)}
                  </p>
                </div>

                <div className="bg-red-950/20 border border-red-500/30 rounded-lg p-2.5 flex flex-col gap-1">
                  <span className="text-[9px] font-black uppercase tracking-widest text-red-400">
                    {ui("Typischer Fehler", "Common mistake", "Error común")}
                  </span>
                  <p className="text-[11px] text-slate-300 leading-relaxed">
                    {tr(expandedGuide.mistake)}
                  </p>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
