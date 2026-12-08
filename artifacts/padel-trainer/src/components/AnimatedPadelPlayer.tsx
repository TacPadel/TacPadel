import React, { useEffect, useMemo, useRef } from "react";
import { useFrame } from "@react-three/fiber";
import { useGLTF } from "@react-three/drei";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as THREE from "three";
import {
  DEFAULT_PARTNER_URL as LOADOUT_DEFAULT_PARTNER_URL,
  DEFAULT_RACKET_URL as LOADOUT_DEFAULT_RACKET_URL,
  SHOP_PARTNERS,
  SHOP_RACKETS,
  resolvePartnerAsset,
  resolveRacketAsset,
  type RacketTransform,
} from "../lib/loadout";

export type PlayerAction =
  | "a_pose"
  | "idle"
  | "low_ready"
  | "overhead_ready"
  | "return_ready"
  | "serve_ready"
  | "net_ready"
  | "relaxed"
  | "walk"
  | "run"
  | "sidestep_right"
  | "sidestep_left"
  | "retreat_right"
  | "retreat_left"
  | "serve"
  | "forehand"
  | "backhand"
  | "volley"
  | "bandeja"
  | "vibora"
  | "bajada"
  | "smash"
  | "lob"
  | "chiquita"
  | "block";

export interface PlayerLookOffsets {
  spineYaw: number;
  spinePitch: number;
  neckYaw: number;
  neckPitch: number;
  headYaw: number;
  headPitch: number;
}

type ShotAction = Exclude<
  PlayerAction,
  | "a_pose"
  | "idle"
  | "low_ready"
  | "overhead_ready"
  | "return_ready"
  | "serve_ready"
  | "net_ready"
  | "relaxed"
  | "walk"
  | "run"
  | "sidestep_right"
  | "sidestep_left"
  | "retreat_right"
  | "retreat_left"
>;
type DegVec3 = [number, number, number];
type BoneRotationMap = Record<string, DegVec3 | undefined>;
type RacketLoadPromise = Promise<THREE.Group>;

interface HandAlignData {
  foreArmFixChar: THREE.Quaternion;
  foreArmFixCharInv: THREE.Quaternion;
  handFixChar: THREE.Quaternion;
  handBasisLocalQuat: THREE.Quaternion;
}

export const DEFAULT_PARTNER_URL = LOADOUT_DEFAULT_PARTNER_URL;
export const DEFAULT_RACKET_URL = LOADOUT_DEFAULT_RACKET_URL;

// Zuordnung Shop-ID -> 3D-Partnerdatei direkt aus loadout.ts (Single Source of Truth)
export const PARTNER_MODEL_MAP: Record<string, string> = Object.fromEntries(
  SHOP_PARTNERS.map((p) => [p.id, p.modelUrl])
);

// Zuordnung Shop-ID -> 3D-Schlägerdatei direkt aus loadout.ts (Single Source of Truth)
export const RACKET_MODEL_MAP: Record<string, string> = Object.fromEntries(
  SHOP_RACKETS.map((r) => [r.id, r.modelUrl])
);

export function resolvePartnerModelUrl(
  partnerId?: string | null,
  customUrl?: string
): string {
  if (customUrl) return customUrl;
  return resolvePartnerAsset(partnerId).url;
}

export function resolveRacketModelUrl(
  racketId?: string | null,
  customUrl?: string
): string {
  if (customUrl) return customUrl;
  return resolveRacketAsset(racketId).url;
}

/** Wärmt den useGLTF-Cache für einen Partner vor (sofortiger Wechsel im Shop/Profil) */
export function preloadAnimatedPartner(partnerId?: string | null): void {
  const { url } = resolvePartnerAsset(partnerId);
  useGLTF.preload(url, false, false);
}

export function preloadAllAnimatedPartners(): void {
  SHOP_PARTNERS.forEach((p) => {
    useGLTF.preload(p.modelUrl, false, false);
  });
}

// Hilfsfunktion zur direkten Zuordnung von GameLogic-Schlagnamen auf Animationen
export function mapShotTypeToPlayerAction(shotType?: string | null): PlayerAction {
  const s = (shotType || "").toUpperCase();
  if (s.includes("AUFSCHLAG") || s.includes("SERVE") || s.includes("SAQUE")) {
    return "serve";
  }
  if (s.includes("SMASH") || s.includes("REMATE")) return "smash";
  if (s.includes("VIBORA")) return "vibora";
  if (s.includes("BANDEJA")) return "bandeja";
  if (s.includes("BAJADA")) return "bajada";
  if (s.includes("VOLLEY") || s.includes("VOLEA")) return "volley";
  if (s.includes("LOB") || s.includes("GLOBO")) return "lob";
  if (s.includes("CHIQUITA")) return "chiquita";
  if (s.includes("BLOCK") || s.includes("BLOQUEO")) return "block";
  if (s.includes("RUECKHAND") || s.includes("BACKHAND") || s.includes("REVES")) {
    return "backhand";
  }
  return "forehand";
}

const gltfRacketLoader = new GLTFLoader();
const glbRacketCache = new Map<string, RacketLoadPromise>();

function loadCachedRacketGlb(url: string): RacketLoadPromise {
  const existing = glbRacketCache.get(url);
  if (existing) return existing;

  const promise: RacketLoadPromise = new Promise((resolve, reject) => {
    gltfRacketLoader.load(
      url,
      (gltf) => {
        resolve(gltf.scene);
      },
      undefined,
      (err) => {
        glbRacketCache.delete(url);
        reject(err);
      }
    );
  });

  glbRacketCache.set(url, promise);
  return promise;
}

/** Wärmt den GLTFLoader-Cache für einen Schläger vor (sofortiger Wechsel im Spind) */
export function preloadAnimatedRacket(racketId?: string | null): void {
  const { url } = resolveRacketAsset(racketId);
  loadCachedRacketGlb(url).catch(() => {});
}

export function preloadAllAnimatedRackets(): void {
  SHOP_RACKETS.forEach((r) => {
    loadCachedRacketGlb(r.modelUrl).catch(() => {});
  });
}

interface BonePoseSpec {
  hipsY?: number;
  bones: BoneRotationMap;
}

interface ShotKeyframe {
  at: number;
  pose: BonePoseSpec;
}

interface ShotAnimationDef {
  duration: number;
  frames: ShotKeyframe[];
}

// --- 1. GRUNDSTELLUNG (CONTINENTAL-GRIFF: SCHLÄGERKANTE HOCHKANT VOR DER KÖRPERMITTE) ---
const IDLE_POSE: BonePoseSpec = {
  hipsY: -0.07,
  bones: {
    Hips: [6, 0, 0],
    Spine: [10, 0, 0],
    Spine1: [6, 0, 0],
    Spine2: [2, 0, 0],
    Neck: [-6, 0, 0],
    Head: [-6, 0, 0],
    LeftUpLeg: [-22, 0, 6],
    LeftLeg: [38, 0, 0],
    LeftFoot: [-14, 0, 0],
    RightUpLeg: [-22, 0, -6],
    RightLeg: [38, 0, 0],
    RightFoot: [-14, 0, 0],
    RightArm: [-41, 49, 0],
    RightForeArm: [12, 52, -40],
    RightHand: [18, 0, 4],
    LeftArm: [-48, -50, -6],
    LeftForeArm: [6, -54, 48],
    LeftHand: [14, 0, -6],
  },
};

// --- 2. TIEFE DEFENSIV-HOCKE (AUFRECHTERER RÜCKEN, TIEFE BEINE, HÄNDE KOMPAKT AM SCHLÄGERHERZ) ---
const LOW_READY_POSE: BonePoseSpec = {
  hipsY: -0.22,
  bones: {
    Hips: [10, 0, 0],
    Spine: [10, 0, 0],
    Spine1: [6, 0, 0],
    Spine2: [2, 0, 0],
    Neck: [-8, 0, 0],
    Head: [-12, 0, 0],
    LeftUpLeg: [-44, 0, 14],
    LeftLeg: [74, 0, 0],
    LeftFoot: [-28, 0, 0],
    RightUpLeg: [-44, 0, -14],
    RightLeg: [74, 0, 0],
    RightFoot: [-28, 0, 0],
    RightArm: [-36, 48, 2],
    RightForeArm: [10, 50, -34],
    RightHand: [16, 2, 6],
    LeftArm: [-42, -48, -6],
    LeftForeArm: [6, -52, 42],
    LeftHand: [14, 0, -6],
  },
};

// --- 3. ÜBERKOPF- & BAJADA-SETUP (SEITLICH AUFGEDREHT, SCHLÄGER FREI NEBEN RECHTER SCHULTER, LINKE HAND ZEIGT ZUM BALL) ---
const OVERHEAD_READY_POSE: BonePoseSpec = {
  hipsY: -0.09,
  bones: {
    Hips: [4, -40, 0],
    Spine: [4, -18, 2],
    Spine1: [-2, -10, 2],
    Spine2: [0, 0, 0],
    Neck: [-4, 20, 0],
    Head: [-10, 42, 0],
    LeftUpLeg: [-24, 6, 10],
    LeftLeg: [40, 0, 0],
    LeftFoot: [-14, 0, 0],
    RightUpLeg: [-22, -8, -10],
    RightLeg: [38, 0, 0],
    RightFoot: [-14, 0, 0],
    RightArm: [-68, 16, -68],
    RightForeArm: [-76, 12, -14],
    RightHand: [10, 0, 8],
    LeftArm: [-16, -20, 105],
    LeftForeArm: [-22, -10, 12],
    LeftHand: [4, 0, -2],
  },
};

// --- 4. RETURN-HOCKE (ATHLETISCHE AUFSCHLAGANNAHME & SCHEIBEN-LESEN) ---
const RETURN_READY_POSE: BonePoseSpec = {
  hipsY: -0.16,
  bones: {
    Hips: [11, 0, 0],
    Spine: [13, 0, 0],
    Spine1: [8, 0, 0],
    Spine2: [3, 0, 0],
    Neck: [-9, 0, 0],
    Head: [-13, 0, 0],
    LeftUpLeg: [-35, 0, 12],
    LeftLeg: [60, 0, 0],
    LeftFoot: [-23, 0, 0],
    RightUpLeg: [-35, 0, -12],
    RightLeg: [60, 0, 0],
    RightFoot: [-23, 0, 0],
    RightArm: [-48, 47, 1],
    RightForeArm: [15, 53, -37],
    RightHand: [19, 3, 4],
    LeftArm: [-52, -48, -7],
    LeftForeArm: [9, -54, 46],
    LeftHand: [14, 0, -6],
  },
};

// --- AUFSCHLAG-BEREITSCHAFT (KONZENTRIERT, LEICHT SEITLICH AUFGEDREHT) ---
const SERVE_READY_POSE: BonePoseSpec = {
  hipsY: -0.04,
  bones: {
    Hips: [4, -22, 0],
    Spine: [6, -12, 0],
    Spine1: [4, -6, 0],
    Spine2: [2, 0, 0],
    Neck: [-2, 10, 0],
    Head: [-4, 24, 0],
    LeftUpLeg: [-14, 8, 6],
    LeftLeg: [22, 0, 0],
    LeftFoot: [-8, 0, 0],
    RightUpLeg: [-12, -10, -6],
    RightLeg: [20, 0, 0],
    RightFoot: [-8, 0, 0],
    RightArm: [-20, 32, 8],
    RightForeArm: [8, 48, -28],
    RightHand: [10, 12, -4],
    LeftArm: [-36, -24, 12],
    LeftForeArm: [-26, -38, 38],
    LeftHand: [8, 0, -4],
  },
};

// --- 5. NETZ-STANCE (KLAR HÖHERER SCHLÄGER VOR BRUST/SCHULTER, KOMPAKTER VOLLEY-STAND) ---
const NET_READY_POSE: BonePoseSpec = {
  hipsY: -0.10,
  bones: {
    Hips: [6, 0, 0],
    Spine: [8, 0, 0],
    Spine1: [5, 0, 0],
    Spine2: [2, 0, 0],
    Neck: [-6, 0, 0],
    Head: [-6, 0, 0],
    LeftUpLeg: [-28, 0, 10],
    LeftLeg: [46, 0, 0],
    LeftFoot: [-18, 0, 0],
    RightUpLeg: [-28, 0, -10],
    RightLeg: [46, 0, 0],
    RightFoot: [-18, 0, 0],
    RightArm: [-56, 52, -8],
    RightForeArm: [24, 54, -46],
    RightHand: [22, 0, 4],
    LeftArm: [-60, -52, 4],
    LeftForeArm: [18, -54, 50],
    LeftHand: [14, 0, -6],
  },
};

// --- LOCKERER STAND (FÜR INTRO-AUFSTELLUNG: ARME LEICHT SEITLICH, SCHLÄGER SCHRÄG NACH INNEN) ---
const RELAXED_POSE: BonePoseSpec = {
  hipsY: -0.01,
  bones: {
    Hips: [1, -3, 0],
    Spine: [2, 2, 0],
    Spine1: [1, 1, 0],
    Spine2: [0, 0, 0],
    Neck: [0, 0, 0],
    Head: [-2, 0, 0],
    LeftUpLeg: [-4, 3, 4],
    LeftLeg: [8, 0, 0],
    LeftFoot: [-4, 0, 0],
    RightUpLeg: [-5, -3, -4],
    RightLeg: [10, 0, 0],
    RightFoot: [-5, 0, 0],
    RightArm: [-14, 28, 10],
    RightForeArm: [8, 62, -22],
    RightHand: [10, 20, -6],
    LeftArm: [-8, -10, -14],
    LeftForeArm: [-8, -14, 12],
    LeftHand: [4, 0, -4],
  },
};

// --- ALLE PADEL-SCHLÄGE IM CHARAKTERRAUM (EINSTIEG WIRD LIVE AUS AKTUELLER POSE GEBLENDET) ---
export const SHOT_ANIMATIONS: Record<ShotAction, ShotAnimationDef> = {
  serve: {
    duration: 1.2,
    frames: [
      { at: 0.0, pose: SERVE_READY_POSE },
      {
        at: 0.34,
        pose: {
          hipsY: -0.06,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [8, -38, 0],
            Spine: [10, -20, 0],
            Spine1: [6, -12, 0],
            Head: [-4, 46, 0],
            RightArm: [-11, 14, -7],
            RightForeArm: [5, 16, -18],
            RightHand: [-22, 12, -14],
            LeftArm: [-12, 13, 23],
            LeftForeArm: [-35, -45, 55],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.58,
        pose: {
          hipsY: -0.07,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [10, -6, 0],
            Spine: [10, 4, 0],
            Spine1: [6, 6, 0],
            Head: [-6, 4, 0],
            RightArm: [-55, 22, 6],
            RightForeArm: [-2, 4, 12],
            RightHand: [26, -13, 1],
            LeftArm: [-12, -19, 8],
            LeftForeArm: [-38, -47, 41],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.82,
        pose: {
          hipsY: -0.04,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [6, 24, 0],
            Spine: [6, 18, 0],
            Spine1: [4, 12, 0],
            Head: [-4, -26, 0],
            RightArm: [-61, 30, -28],
            RightForeArm: [-68, 2, 44],
            RightHand: [2, 5, 8],
            LeftArm: [-40, 22, -21],
            LeftForeArm: [-22, -10, 40],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: IDLE_POSE },
    ],
  },

  forehand: {
    duration: 1.05,
    frames: [
      { at: 0.0, pose: IDLE_POSE },
      {
        at: 0.34,
        pose: {
          hipsY: -0.1,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [8, -36, 0],
            Spine: [10, -24, 0],
            Spine1: [6, -16, 0],
            Head: [-6, 44, 0],
            RightArm: [24, -10, -24],
            RightForeArm: [-42, 62, 0],
            RightHand: [0, 0, -10],
            LeftArm: [-44, -32, -16],
            LeftForeArm: [-72, -55, 0],
          },
        },
      },
      {
        at: 0.58,
        pose: {
          hipsY: -0.05,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [6, 12, 0],
            Spine: [8, 16, 0],
            Spine1: [4, 12, 0],
            Head: [-4, -22, 0],
            RightArm: [-56, 26, -16],
            RightForeArm: [-24, 58, -18],
            RightHand: [10, 0, 0],
            LeftArm: [-12, 15, 10],
            LeftForeArm: [-95, -50, 0],
          },
        },
      },
      {
        at: 0.8,
        pose: {
          hipsY: -0.04,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [4, 34, 0],
            Spine: [4, 24, 0],
            Spine1: [2, 16, 0],
            Head: [-4, -40, 0],
            RightArm: [-88, 44, 32],
            RightForeArm: [-94, 78, 14],
            RightHand: [0, 0, 8],
            LeftArm: [14, 22, 8],
            LeftForeArm: [-95, -40, 0],
          },
        },
      },
      { at: 1.0, pose: IDLE_POSE },
    ],
  },

  backhand: {
    duration: 1.05,
    frames: [
      { at: 0.0, pose: IDLE_POSE },
      {
        at: 0.32,
        pose: {
          hipsY: -0.09,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [8, 34, 0],
            Spine: [10, 22, 0],
            Spine1: [6, 16, 0],
            Head: [-6, -42, 0],
            RightArm: [-14, 42, -35],
            RightForeArm: [-22, 69, -48],
            RightHand: [0, 10, 2],
            LeftArm: [-51, -95, 19],
            LeftForeArm: [-19, -46, 37],
            LeftHand: [6, 0, 0],
          },
        },
      },
      {
        at: 0.56,
        pose: {
          hipsY: -0.05,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [6, 4, 0],
            Spine: [8, 4, 0],
            Spine1: [4, 0, 0],
            Head: [-4, -6, 0],
            RightArm: [-24, 77, -50],
            RightForeArm: [35, -3, 23],
            RightHand: [30, -25, 12],
            LeftArm: [28, -22, 18],
            LeftForeArm: [-35, -35, 10],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.8,
        pose: {
          hipsY: -0.05,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [4, -18, 0],
            Spine: [4, -14, 0],
            Spine1: [2, -10, 0],
            Head: [-4, 24, 0],
            RightArm: [-23, 76, -49],
            RightForeArm: [15, -2, 5],
            RightHand: [3, 1, 11],
            LeftArm: [48, 0, 32],
            LeftForeArm: [-28, -25, 5],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: IDLE_POSE },
    ],
  },

  volley: {
    duration: 0.72,
    frames: [
      { at: 0.0, pose: NET_READY_POSE },
      {
        at: 0.28,
        pose: {
          hipsY: -0.10,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [8, -16, 0],
            Spine: [10, -12, 0],
            Spine1: [6, -8, 0],
            Head: [-6, 20, 0],
            RightArm: [-54, 85, -1],
            RightForeArm: [25, -25, -55],
            RightHand: [30, -9, 7],
            LeftArm: [-19, -8, 27],
            LeftForeArm: [-42, -59, 55],
            LeftHand: [4, 0, 0],
          },
        },
      },
      {
        at: 0.56,
        pose: {
          hipsY: -0.11,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [10, 4, 0],
            Spine: [12, 4, 0],
            Spine1: [6, 2, 0],
            Head: [-6, -6, 0],
            LeftUpLeg: [-32, 0, 8],
            LeftLeg: [50, 0, 0],
            RightArm: [-61, 73, 16],
            RightForeArm: [35, -49, -55],
            RightHand: [30, 0, -7],
            LeftArm: [-3, -16, 19],
            LeftForeArm: [-45, -54, 47],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: NET_READY_POSE },
    ],
  },

  bandeja: {
    duration: 1.25,
    frames: [
      { at: 0.0, pose: OVERHEAD_READY_POSE },
      {
        at: 0.34,
        pose: {
          hipsY: -0.09,
          bones: {
            ...OVERHEAD_READY_POSE.bones,
            Hips: [4, -46, 0],
            Spine: [4, -20, 4],
            Spine1: [-2, -14, 4],
            Head: [-12, 50, 0],
            RightArm: [-77, 75, -20],
            RightForeArm: [6, 11, -6],
            RightHand: [14, -1, 19],
            LeftArm: [-114, -48, 74],
            LeftForeArm: [16, -14, 14],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.58,
        pose: {
          hipsY: -0.06,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [6, -12, 0],
            Spine: [6, -4, -4],
            Spine1: [4, 2, 0],
            Head: [-8, 12, 0],
            RightArm: [-79, 92, -18],
            RightForeArm: [35, 6, 21],
            RightHand: [30, -11, 29],
            LeftArm: [-28, -42, 4],
            LeftForeArm: [-25, -45, 25],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.82,
        pose: {
          hipsY: -0.08,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [8, 22, 0],
            Spine: [10, 16, 0],
            Spine1: [4, 10, 0],
            Head: [-6, -24, 0],
            RightArm: [-21, 53, -13],
            RightForeArm: [-46, 38, -13],
            RightHand: [4, -1, 12],
            LeftArm: [-12, -32, 10],
            LeftForeArm: [-30, -40, 20],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: NET_READY_POSE },
    ],
  },

  vibora: {
    duration: 1.15,
    frames: [
      { at: 0.0, pose: OVERHEAD_READY_POSE },
      {
        at: 0.34,
        pose: {
          hipsY: -0.09,
          bones: {
            ...OVERHEAD_READY_POSE.bones,
            Hips: [4, -52, 0],
            Spine: [2, -24, 6],
            Spine1: [-4, -16, 4],
            Head: [-12, 56, 0],
            RightArm: [-76, 70, -9],
            RightForeArm: [4, 8, -38],
            RightHand: [6, -2, -2],
            LeftArm: [-114, -43, 73],
            LeftForeArm: [14, -12, 18],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.56,
        pose: {
          hipsY: -0.05,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [6, -4, 0],
            Spine: [8, 6, -6],
            Spine1: [4, 8, -4],
            Head: [-8, 2, 0],
            RightArm: [-74, 52, -51],
            RightForeArm: [35, 33, 25],
            RightHand: [24, 4, 15],
            LeftArm: [-26, -40, 6],
            LeftForeArm: [-28, -42, 24],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.8,
        pose: {
          hipsY: -0.08,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [10, 30, 0],
            Spine: [12, 22, -4],
            Spine1: [6, 14, 0],
            Head: [-6, -30, 0],
            RightArm: [-44, 38, -62],
            RightForeArm: [-78, -8, 52],
            RightHand: [-4, 0, 0],
            LeftArm: [22, -24, 14],
            LeftForeArm: [-36, -30, 10],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: NET_READY_POSE },
    ],
  },

  bajada: {
    duration: 1.15,
    frames: [
      { at: 0.0, pose: OVERHEAD_READY_POSE },
      {
        at: 0.34,
        pose: {
          hipsY: -0.06,
          bones: {
            ...OVERHEAD_READY_POSE.bones,
            Hips: [4, -48, 0],
            Spine: [0, -22, 6],
            Spine1: [-4, -14, 4],
            Head: [-10, 50, 0],
            RightArm: [-72, 73, -27],
            RightForeArm: [16, 18, -14],
            RightHand: [2, 5, 12],
            LeftArm: [-72, 5, 88],
            LeftForeArm: [-3, -23, 29],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.56,
        pose: {
          hipsY: -0.08,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [10, 8, 0],
            Spine: [12, 12, -4],
            Spine1: [8, 10, 0],
            Head: [-8, -14, 0],
            RightArm: [11, 32, -69],
            RightForeArm: [35, -26, -55],
            RightHand: [30, 21, 27],
            LeftArm: [14, -26, 12],
            LeftForeArm: [-34, -36, 14],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.8,
        pose: {
          hipsY: -0.1,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [14, 32, 0],
            Spine: [16, 22, -4],
            Spine1: [10, 14, 0],
            Head: [-10, -34, 0],
            RightArm: [36, 89, -45],
            RightForeArm: [35, -36, -55],
            RightHand: [0, 21, 18],
            LeftArm: [26, -24, 14],
            LeftForeArm: [-38, -30, 10],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: IDLE_POSE },
    ],
  },

  smash: {
    duration: 1.2,
    frames: [
      { at: 0.0, pose: OVERHEAD_READY_POSE },
      {
        at: 0.34,
        pose: {
          hipsY: -0.1,
          bones: {
            ...OVERHEAD_READY_POSE.bones,
            Hips: [2, -48, 0],
            Spine: [-4, -22, 6],
            Spine1: [-8, -14, 6],
            Head: [-16, 52, 0],
            LeftUpLeg: [-28, 0, 6],
            LeftLeg: [46, 0, 0],
            RightUpLeg: [-28, 0, -6],
            RightLeg: [46, 0, 0],
            RightArm: [-75, 69, -18],
            RightForeArm: [5, 12, -27],
            RightHand: [2, 1, 6],
            LeftArm: [-102, -38, 69],
            LeftForeArm: [15, -14, 15],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.56,
        pose: {
          hipsY: 0.05,
          bones: {
            Hips: [-2, 6, 0],
            Spine: [-4, 8, -6],
            Spine1: [-2, 6, -4],
            Head: [-14, -6, 0],
            LeftUpLeg: [-6, 0, 4],
            LeftLeg: [12, 0, 0],
            RightUpLeg: [-8, 0, -4],
            RightLeg: [16, 0, 0],
            RightArm: [-3, 34, -95],
            RightForeArm: [35, 27, -34],
            RightHand: [27, 24, 14],
            LeftArm: [-34, -47, -2],
            LeftForeArm: [-7, -17, -16],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.8,
        pose: {
          hipsY: -0.08,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [12, 28, 0],
            Spine: [14, 20, -6],
            Spine1: [8, 12, 0],
            Head: [-8, -28, 0],
            RightArm: [1, 44, -70],
            RightForeArm: [-61, -17, 52],
            RightHand: [5, -3, 6],
            LeftArm: [26, -24, 14],
            LeftForeArm: [-38, -30, 10],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: NET_READY_POSE },
    ],
  },

  lob: {
    duration: 1.15,
    frames: [
      { at: 0.0, pose: LOW_READY_POSE },
      {
        at: 0.36,
        pose: {
          hipsY: -0.20,
          bones: {
            ...LOW_READY_POSE.bones,
            Hips: [14, -26, 0],
            Spine: [14, -14, 0],
            Spine1: [10, -10, 0],
            Head: [-14, 28, 0],
            LeftUpLeg: [-44, 0, 10],
            LeftLeg: [74, 0, 0],
            LeftFoot: [-28, 0, 0],
            RightUpLeg: [-44, 0, -10],
            RightLeg: [74, 0, 0],
            RightFoot: [-28, 0, 0],
            RightArm: [-60, 50, 10],
            RightForeArm: [-34, 7, 27],
            RightHand: [4, -4, 18],
            LeftArm: [-7, 41, 27],
            LeftForeArm: [-64, -66, 55],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.72,
        pose: {
          hipsY: 0.01,
          bones: {
            Hips: [0, 18, 0],
            Spine: [-2, 14, 0],
            Spine1: [-2, 10, 0],
            Head: [-12, -18, 0],
            LeftUpLeg: [-6, 0, 4],
            LeftLeg: [12, 0, 0],
            RightUpLeg: [-6, 0, -4],
            RightLeg: [12, 0, 0],
            RightArm: [-95, -10, 11],
            RightForeArm: [-14, -55, 55],
            RightHand: [30, -9, 30],
            LeftArm: [18, -25, 18],
            LeftForeArm: [-32, -35, 12],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: IDLE_POSE },
    ],
  },

  chiquita: {
    duration: 0.95,
    frames: [
      { at: 0.0, pose: LOW_READY_POSE },
      {
        at: 0.34,
        pose: {
          hipsY: -0.21,
          bones: {
            ...LOW_READY_POSE.bones,
            Hips: [14, -20, 0],
            Spine: [14, -12, 0],
            Spine1: [10, -8, 0],
            Head: [-14, 24, 0],
            LeftUpLeg: [-44, 0, 10],
            LeftLeg: [74, 0, 0],
            LeftFoot: [-28, 0, 0],
            RightUpLeg: [-44, 0, -10],
            RightLeg: [74, 0, 0],
            RightFoot: [-28, 0, 0],
            RightArm: [-68, 43, 28],
            RightForeArm: [-23, 22, 2],
            RightHand: [28, -10, 15],
            LeftArm: [-14, 11, 23],
            LeftForeArm: [-57, -65, 55],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.64,
        pose: {
          hipsY: -0.15,
          bones: {
            ...IDLE_POSE.bones,
            Hips: [13, 8, 0],
            Spine: [13, 8, 0],
            Spine1: [9, 6, 0],
            Head: [-11, -10, 0],
            LeftUpLeg: [-36, 0, 8],
            LeftLeg: [60, 0, 0],
            LeftFoot: [-22, 0, 0],
            RightUpLeg: [-36, 0, -8],
            RightLeg: [60, 0, 0],
            RightFoot: [-22, 0, 0],
            RightArm: [-48, 41, -27],
            RightForeArm: [-65, -40, 35],
            RightHand: [25, -20, 25],
            LeftArm: [-17, -40, 13],
            LeftForeArm: [-43, -55, 35],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: IDLE_POSE },
    ],
  },

  block: {
    duration: 0.65,
    frames: [
      { at: 0.0, pose: NET_READY_POSE },
      {
        at: 0.28,
        pose: {
          hipsY: -0.14,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [11, -10, 0],
            Spine: [13, -8, 0],
            Spine1: [9, -4, 0],
            Head: [-11, 10, 0],
            LeftUpLeg: [-34, 0, 10],
            LeftLeg: [58, 0, 0],
            LeftFoot: [-22, 0, 0],
            RightUpLeg: [-34, 0, -10],
            RightLeg: [58, 0, 0],
            RightFoot: [-22, 0, 0],
            RightArm: [-35, 95, -14],
            RightForeArm: [35, -41, -55],
            RightHand: [30, -6, 1],
            LeftArm: [-23, -20, 16],
            LeftForeArm: [-43, -59, 55],
            LeftHand: [0, 0, 0],
          },
        },
      },
      {
        at: 0.58,
        pose: {
          hipsY: -0.15,
          bones: {
            ...NET_READY_POSE.bones,
            Hips: [13, 2, 0],
            Spine: [13, 2, 0],
            Spine1: [9, 2, 0],
            Head: [-11, -2, 0],
            LeftUpLeg: [-36, 0, 10],
            LeftLeg: [62, 0, 0],
            LeftFoot: [-24, 0, 0],
            RightUpLeg: [-36, 0, -10],
            RightLeg: [62, 0, 0],
            RightFoot: [-24, 0, 0],
            RightArm: [-41, 83, -9],
            RightForeArm: [35, -61, -55],
            RightHand: [30, 0, -20],
            LeftArm: [-17, -36, 20],
            LeftForeArm: [-47, -58, 49],
            LeftHand: [0, 0, 0],
          },
        },
      },
      { at: 1.0, pose: NET_READY_POSE },
    ],
  },
};

interface FingerSpec {
  hand: "RightHand" | "LeftHand";
  axis: [number, number, number];
  deg: number;
}

const HAND_FINGER_SPECS: Record<string, FingerSpec> = {
  RightHandIndex1: { hand: "RightHand", axis: [1, 0, 0], deg: 62 },
  RightHandIndex2: { hand: "RightHand", axis: [1, 0, 0], deg: 74 },
  RightHandIndex3: { hand: "RightHand", axis: [1, 0, 0], deg: 52 },
  RightHandMiddle1: { hand: "RightHand", axis: [1, 0, 0], deg: 68 },
  RightHandMiddle2: { hand: "RightHand", axis: [1, 0, 0], deg: 78 },
  RightHandMiddle3: { hand: "RightHand", axis: [1, 0, 0], deg: 54 },
  RightHandRing1: { hand: "RightHand", axis: [1, 0, 0], deg: 70 },
  RightHandRing2: { hand: "RightHand", axis: [1, 0, 0], deg: 78 },
  RightHandRing3: { hand: "RightHand", axis: [1, 0, 0], deg: 54 },
  RightHandPinky1: { hand: "RightHand", axis: [1, 0, 0], deg: 70 },
  RightHandPinky2: { hand: "RightHand", axis: [1, 0, 0], deg: 76 },
  RightHandPinky3: { hand: "RightHand", axis: [1, 0, 0], deg: 52 },
  RightHandThumb1: { hand: "RightHand", axis: [0, 1, 0.5], deg: -36 },
  RightHandThumb2: { hand: "RightHand", axis: [0, 0.3, 1], deg: 34 },
  RightHandThumb3: { hand: "RightHand", axis: [0, 0.2, 1], deg: 28 },

  LeftHandIndex1: { hand: "LeftHand", axis: [1, 0, 0], deg: 24 },
  LeftHandIndex2: { hand: "LeftHand", axis: [1, 0, 0], deg: 28 },
  LeftHandMiddle1: { hand: "LeftHand", axis: [1, 0, 0], deg: 28 },
  LeftHandMiddle2: { hand: "LeftHand", axis: [1, 0, 0], deg: 32 },
  LeftHandRing1: { hand: "LeftHand", axis: [1, 0, 0], deg: 32 },
  LeftHandRing2: { hand: "LeftHand", axis: [1, 0, 0], deg: 34 },
  LeftHandPinky1: { hand: "LeftHand", axis: [1, 0, 0], deg: 34 },
  LeftHandPinky2: { hand: "LeftHand", axis: [1, 0, 0], deg: 34 },
  LeftHandThumb1: { hand: "LeftHand", axis: [0, 1, -0.5], deg: 28 },
  LeftHandThumb2: { hand: "LeftHand", axis: [0, 0.2, -1], deg: 22 },
};

function normalizeBoneKey(rawName: string): string {
  return rawName.replace(/^mixamorig:?/i, "").replace(/^Armature\|/i, "");
}

function buildFallbackRacketGroup(): THREE.Group {
  const racket = new THREE.Group();
  racket.name = "FallbackPadelRacket";
  racket.userData.isProceduralFallback = true;

  const grip = new THREE.Mesh(
    new THREE.CylinderGeometry(0.016, 0.018, 0.125, 12),
    new THREE.MeshStandardMaterial({ color: "#111827", roughness: 0.9 })
  );
  grip.position.set(0, 0.062, 0);
  racket.add(grip);

  const shape = new THREE.Shape();
  shape.moveTo(-0.017, 0.124);
  shape.bezierCurveTo(-0.042, 0.155, -0.098, 0.215, -0.118, 0.295);
  shape.bezierCurveTo(-0.125, 0.365, -0.088, 0.432, 0.0, 0.442);
  shape.bezierCurveTo(0.088, 0.432, 0.125, 0.365, 0.118, 0.295);
  shape.bezierCurveTo(0.098, 0.215, 0.042, 0.155, 0.017, 0.124);
  shape.closePath();

  const bodyGeo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.03,
    bevelEnabled: true,
    bevelThickness: 0.004,
    bevelSize: 0.004,
    bevelSegments: 2,
    curveSegments: 16,
  });
  bodyGeo.translate(0, 0, -0.015);

  const body = new THREE.Mesh(bodyGeo, [
    new THREE.MeshStandardMaterial({
      color: "#0b1120",
      roughness: 0.45,
      metalness: 0.5,
    }),
    new THREE.MeshStandardMaterial({
      color: "#0ea5e9",
      roughness: 0.35,
      metalness: 0.7,
    }),
  ]);
  racket.add(body);

  return racket;
}

function clearRacketMount(mount: THREE.Group) {
  while (mount.children.length > 0) {
    const child = mount.children[0];
    mount.remove(child);
    if (child.userData?.isProceduralFallback) {
      child.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        if (Array.isArray(mesh.material)) {
          mesh.material.forEach((m) => m.dispose());
        } else if (mesh.material) {
          mesh.material.dispose();
        }
      });
    }
  }
}

function getRestCharQuaternion(
  obj: THREE.Object3D,
  rootObj: THREE.Object3D
): THREE.Quaternion {
  const chain: THREE.Object3D[] = [];
  let cur: THREE.Object3D | null = obj;
  while (cur && cur !== rootObj) {
    chain.push(cur);
    cur = cur.parent;
  }
  const q = new THREE.Quaternion();
  for (let i = chain.length - 1; i >= 0; i--) {
    q.multiply(chain[i].quaternion);
  }
  return q;
}

export interface AnimatedPadelPlayerProps {
  partnerId?: string | null;
  modelUrl?: string;
  racketId?: string | null;
  racketUrl?: string;
  action?: PlayerAction;
  triggerKey?: number;
  speed?: number;
  position?: [number, number, number];
  rotationY?: number;
  scale?: number;
  showRacket?: boolean;
  idlePhaseOffset?: number;
  /** Beim Seitwärts-Rückzug gegen Lob/Bajada direkt den Schläger hinter der Schulter laden */
  prepareOverhead?: boolean;
  /** Reale Treffpunkthöhe aus glassPhysics (m): unter 0,95 m gehen Spieler beim Schlag extra in die Hocke */
  targetHitHeight?: number | null;
  lookAtRef?: React.MutableRefObject<PlayerLookOffsets | null>;
  onActionFinished?: () => void;
}

const WALK_FALLBACK_TIME_SCALE = 0.82;

export default function AnimatedPadelPlayer({
  partnerId = "partner_rookie",
  modelUrl,
  racketId = "racket_starter",
  racketUrl,
  action = "idle",
  triggerKey = 0,
  speed = 1,
  position = [0, -0.9, 0],
  rotationY = 0,
  scale = 1.15,
  showRacket = true,
  idlePhaseOffset = 0,
  prepareOverhead = false,
  targetHitHeight = null,
  lookAtRef,
  onActionFinished,
}: AnimatedPadelPlayerProps) {
  const resolvedPartnerAsset = useMemo(() => {
    if (modelUrl) {
      return {
        url: modelUrl,
        hasWalkingClip: true,
        racketOffset: undefined as RacketTransform | undefined,
      };
    }
    const asset = resolvePartnerAsset(partnerId);
    return {
      url: asset.url,
      hasWalkingClip: asset.hasWalkingClip,
      racketOffset: asset.racketOffset,
    };
  }, [partnerId, modelUrl]);

  const { scene, animations } = useGLTF(resolvedPartnerAsset.url, false, false);
  const clonedScene = useMemo(() => cloneSkinned(scene), [scene]);

  const bonesMapRef = useRef(new Map<string, THREE.Bone>());
  const restLocalQuatRef = useRef(new Map<string, THREE.Quaternion>());
  const restCharQuatRef = useRef(new Map<string, THREE.Quaternion>());
  const restCharQuatInvRef = useRef(new Map<string, THREE.Quaternion>());
  const fingerGripQuatRef = useRef(new Map<string, THREE.Quaternion>());
  const handAlignRef = useRef<{
    right: HandAlignData | null;
    left: HandAlignData | null;
  }>({ right: null, left: null });

  const restHipsPosRef = useRef<THREE.Vector3>(new THREE.Vector3(0, 0.97, 0));
  const racketMountRef = useRef<THREE.Group | null>(null);
  const mixerRef = useRef<THREE.AnimationMixer | null>(null);
  const walkActionRef = useRef<THREE.AnimationAction | null>(null);
  const runActionRef = useRef<THREE.AnimationAction | null>(null);
  const walkClipTimeScaleRef = useRef<number>(1);

  const shotElapsedRef = useRef<number>(0);
  const shotDoneRef = useRef<boolean>(false);
  // Live-Snapshot der aktuellen Pose beim Schlag-Start -> verhindert hartes Zurückzucken auf IDLE_POSE
  const shotStartQuatsRef = useRef(new Map<string, THREE.Quaternion>());
  const shotStartHipsYOffsetRef = useRef<number>(0);
  const hasCapturedShotStartRef = useRef<boolean>(false);

  const tmpEuler = useMemo(() => new THREE.Euler(0, 0, 0, "XYZ"), []);
  const tmpCharDelta = useMemo(() => new THREE.Quaternion(), []);
  const tmpLocalDelta = useMemo(() => new THREE.Quaternion(), []);
  const tmpQuatA = useMemo(() => new THREE.Quaternion(), []);
  const tmpQuatB = useMemo(() => new THREE.Quaternion(), []);
  const tmpTargetQuat = useMemo(() => new THREE.Quaternion(), []);
  const tmpModDeg = useMemo<DegVec3>(() => [0, 0, 0], []);
  const tmpShotDegA = useMemo<DegVec3>(() => [0, 0, 0], []);
  const tmpShotDegB = useMemo<DegVec3>(() => [0, 0, 0], []);

  const resolvedRacketAsset = useMemo(() => {
    if (racketUrl) {
      return { url: racketUrl, offset: undefined as RacketTransform | undefined };
    }
    const asset = resolveRacketAsset(racketId);
    return { url: asset.url, offset: asset.offset };
  }, [racketId, racketUrl]);

  // 1. Bind-Pose erfassen, Hand-Ausrichtung prüfen, Charakterraum-Quaternionen & Schläger-Mount an RightHand anlegen
  useEffect(() => {
    const bonesMap = new Map<string, THREE.Bone>();
    const restLocal = new Map<string, THREE.Quaternion>();
    const restChar = new Map<string, THREE.Quaternion>();
    const restCharInv = new Map<string, THREE.Quaternion>();
    const fingerGrip = new Map<string, THREE.Quaternion>();

    clonedScene.traverse((obj) => {
      const skinned = obj as THREE.SkinnedMesh;
      if (skinned.isSkinnedMesh && skinned.skeleton) {
        skinned.skeleton.pose();
      }
    });
    clonedScene.updateMatrixWorld(true);

    clonedScene.traverse((obj) => {
      if ((obj as THREE.Bone).isBone) {
        const bone = obj as THREE.Bone;
        const key = normalizeBoneKey(bone.name);
        bonesMap.set(key, bone);
        restLocal.set(key, bone.quaternion.clone());

        const qChar = getRestCharQuaternion(bone, clonedScene);
        restChar.set(key, qChar);
        restCharInv.set(key, qChar.clone().invert());

        if (key === "Hips") {
          restHipsPosRef.current.copy(bone.position);
        }
      }
    });

    const invRootMat = clonedScene.matrixWorld.clone().invert();
    const getPosChar = (bone: THREE.Bone) =>
      new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld).applyMatrix4(invRootMat);

    const computeHandAlign = (side: "Right" | "Left"): HandAlignData | null => {
      const foreArmBone = bonesMap.get(`${side}ForeArm`);
      const handBone = bonesMap.get(`${side}Hand`);
      const indexBone = bonesMap.get(`${side}HandIndex1`);
      const middleBone = bonesMap.get(`${side}HandMiddle1`);
      const pinkyBone = bonesMap.get(`${side}HandPinky1`);
      if (!foreArmBone || !handBone || !indexBone || !middleBone || !pinkyBone) {
        return null;
      }

      const pForeArm = getPosChar(foreArmBone);
      const pHand = getPosChar(handBone);
      const pIndex = getPosChar(indexBone);
      const pMiddle = getPosChar(middleBone);
      const pPinky = getPosChar(pinkyBone);

      const vForeArmChar = pHand.clone().sub(pForeArm);
      const vFingersChar = pMiddle.clone().sub(pHand);
      const vThumbChar = pIndex.clone().sub(pPinky);
      if (
        vForeArmChar.lengthSq() < 1e-8 ||
        vFingersChar.lengthSq() < 1e-8 ||
        vThumbChar.lengthSq() < 1e-8
      ) {
        return null;
      }
      vForeArmChar.normalize();
      vFingersChar.normalize();
      vThumbChar.addScaledVector(vFingersChar, -vThumbChar.dot(vFingersChar)).normalize();

      const vPalmChar =
        side === "Right"
          ? new THREE.Vector3().crossVectors(vThumbChar, vFingersChar).normalize()
          : new THREE.Vector3().crossVectors(vFingersChar, vThumbChar).normalize();

      const targetPalm = new THREE.Vector3(0, 0, 1);
      targetPalm.addScaledVector(vFingersChar, -targetPalm.dot(vFingersChar));
      if (targetPalm.lengthSq() < 1e-6) return null;
      targetPalm.normalize();

      const cosA = THREE.MathUtils.clamp(vPalmChar.dot(targetPalm), -1, 1);
      const sinA = vFingersChar.dot(new THREE.Vector3().crossVectors(vPalmChar, targetPalm));
      let rollRad = Math.atan2(sinA, cosA);

      if (Math.abs(rollRad) < THREE.MathUtils.degToRad(25)) {
        return null;
      }

      if (Math.abs(rollRad) > THREE.MathUtils.degToRad(150)) {
        rollRad = side === "Right" ? Math.abs(rollRad) : -Math.abs(rollRad);
      }

      const foreArmFixChar = new THREE.Quaternion().setFromAxisAngle(
        vForeArmChar,
        rollRad * 0.7
      );
      const foreArmFixCharInv = foreArmFixChar.clone().invert();
      const handFixChar = new THREE.Quaternion().setFromAxisAngle(
        vFingersChar,
        rollRad * 0.3
      );

      const invHandMat = handBone.matrixWorld.clone().invert();
      const getPosHandLocal = (bone: THREE.Bone) =>
        new THREE.Vector3().setFromMatrixPosition(bone.matrixWorld).applyMatrix4(invHandMat);

      const uFingers = getPosHandLocal(middleBone).normalize();
      const uThumb = getPosHandLocal(indexBone).sub(getPosHandLocal(pinkyBone));
      uThumb.addScaledVector(uFingers, -uThumb.dot(uFingers)).normalize();
      const uPalm =
        side === "Right"
          ? new THREE.Vector3().crossVectors(uThumb, uFingers).normalize()
          : new THREE.Vector3().crossVectors(uFingers, uThumb).normalize();

      const basisX = side === "Right" ? uThumb : uThumb.clone().negate();
      const basisMat = new THREE.Matrix4().makeBasis(basisX, uFingers, uPalm);
      const handBasisLocalQuat = new THREE.Quaternion().setFromRotationMatrix(basisMat);

      return {
        foreArmFixChar,
        foreArmFixCharInv,
        handFixChar,
        handBasisLocalQuat,
      };
    };

    const rightAlign = computeHandAlign("Right");
    const leftAlign = computeHandAlign("Left");
    handAlignRef.current = { right: rightAlign, left: leftAlign };

    Object.entries(HAND_FINGER_SPECS).forEach(([fKey, spec]) => {
      const qHandChar = restChar.get(spec.hand);
      const qFChar = restChar.get(fKey);
      const qFLocal = restLocal.get(fKey);
      if (!qHandChar || !qFChar || !qFLocal) return;

      const qInHand = qHandChar.clone().invert().multiply(qFChar);
      const qInHandInv = qInHand.clone().invert();
      const axisVec = new THREE.Vector3(
        spec.axis[0],
        spec.axis[1],
        spec.axis[2]
      ).normalize();

      const alignForHand = spec.hand === "RightHand" ? rightAlign : leftAlign;
      if (alignForHand) {
        axisVec.applyQuaternion(alignForHand.handBasisLocalQuat);
      }

      const qCurlHand = new THREE.Quaternion().setFromAxisAngle(
        axisVec,
        THREE.MathUtils.degToRad(spec.deg)
      );
      const qCurlLocal = qInHandInv.multiply(qCurlHand).multiply(qInHand);
      fingerGrip.set(fKey, qFLocal.clone().multiply(qCurlLocal));
    });

    bonesMapRef.current = bonesMap;
    restLocalQuatRef.current = restLocal;
    restCharQuatRef.current = restChar;
    restCharQuatInvRef.current = restCharInv;
    fingerGripQuatRef.current = fingerGrip;
    shotStartQuatsRef.current.clear();
    hasCapturedShotStartRef.current = false;

    const mixer = new THREE.AnimationMixer(clonedScene);
    mixerRef.current = mixer;

    const exactWalkClip = animations.find((clip) => /walk/i.test(clip.name)) || null;
    const exactRunClip = animations.find((clip) => /run|sprint|jog/i.test(clip.name)) || null;

    const walkClip = exactWalkClip || exactRunClip || animations[0] || null;
    walkActionRef.current = walkClip ? mixer.clipAction(walkClip) : null;
    walkClipTimeScaleRef.current =
      exactWalkClip && resolvedPartnerAsset.hasWalkingClip
        ? 1.15
        : WALK_FALLBACK_TIME_SCALE;

    runActionRef.current = exactRunClip ? mixer.clipAction(exactRunClip) : null;

    const rightHandBone = bonesMap.get("RightHand");
    let mount: THREE.Group | null = null;
    let handBasisGroup: THREE.Group | null = null;
    if (rightHandBone) {
      const partnerOffset = resolvedPartnerAsset.racketOffset;
      const pPos = partnerOffset?.position;
      const pRot = partnerOffset?.rotation;
      const pScale = partnerOffset?.scale;

      mount = new THREE.Group();
      mount.name = "PadelRacketMount";
      mount.position.set(
        0.0 + (pPos ? pPos[0] : 0),
        0.078 + (pPos ? pPos[1] : 0),
        0.026 + (pPos ? pPos[2] : 0)
      );
      mount.rotation.set(
        pRot ? pRot[0] : 0,
        pRot ? pRot[1] : 0,
        THREE.MathUtils.degToRad(-56) + (pRot ? pRot[2] : 0)
      );
      if (typeof pScale === "number") {
        mount.scale.setScalar(pScale);
      } else if (pScale) {
        mount.scale.set(pScale[0], pScale[1], pScale[2]);
      }
      mount.visible = showRacket;

      if (rightAlign) {
        handBasisGroup = new THREE.Group();
        handBasisGroup.name = "PadelRacketHandBasis";
        handBasisGroup.quaternion.copy(rightAlign.handBasisLocalQuat);
        handBasisGroup.add(mount);
        rightHandBone.add(handBasisGroup);
      } else {
        rightHandBone.add(mount);
      }
      racketMountRef.current = mount;
    }

    return () => {
      mixer.stopAllAction();
      mixer.uncacheRoot(clonedScene);
      mixerRef.current = null;
      walkActionRef.current = null;
      runActionRef.current = null;
      handAlignRef.current = { right: null, left: null };

      if (rightHandBone) {
        if (mount) clearRacketMount(mount);
        if (handBasisGroup) {
          rightHandBone.remove(handBasisGroup);
        } else if (mount) {
          rightHandBone.remove(mount);
        }
      }
      racketMountRef.current = null;
    };
  }, [clonedScene, animations, resolvedPartnerAsset.hasWalkingClip, resolvedPartnerAsset.racketOffset]);

  // 2. Echten 3D-Schläger (.glb) asynchron & gecacht in den Griff-Mount laden
  useEffect(() => {
    const mount = racketMountRef.current;
    if (!mount) return undefined;

    let cancelled = false;
    const { url, offset } = resolvedRacketAsset;

    const attachSceneToMount = (
      loadedScene: THREE.Group,
      applyOffset?: RacketTransform
    ) => {
      if (cancelled || !racketMountRef.current) return;
      clearRacketMount(racketMountRef.current);

      const clone = loadedScene.clone(true);
      const pos = applyOffset?.position;
      const rot = applyOffset?.rotation;
      const scl = applyOffset?.scale;

      clone.position.set(
        pos ? pos[0] : 0,
        -0.032 + (pos ? pos[1] : 0),
        pos ? pos[2] : 0
      );

      if (rot) {
        clone.rotation.set(rot[0], rot[1], rot[2]);
      }

      if (typeof scl === "number") {
        clone.scale.setScalar(scl);
      } else if (scl) {
        clone.scale.set(scl[0], scl[1], scl[2]);
      } else {
        clone.scale.setScalar(1);
      }

      racketMountRef.current.add(clone);
    };

    const attachProceduralFallback = () => {
      if (!cancelled && racketMountRef.current) {
        clearRacketMount(racketMountRef.current);
        const fb = buildFallbackRacketGroup();
        fb.position.set(0, -0.032, 0);
        racketMountRef.current.add(fb);
      }
    };

    loadCachedRacketGlb(url)
      .then((loaded) => attachSceneToMount(loaded, offset))
      .catch(() => {
        if (url !== DEFAULT_RACKET_URL) {
          const fallbackOffset = resolveRacketAsset().offset;
          loadCachedRacketGlb(DEFAULT_RACKET_URL)
            .then((loaded) => attachSceneToMount(loaded, fallbackOffset))
            .catch(attachProceduralFallback);
        } else {
          attachProceduralFallback();
        }
      });

    return () => {
      cancelled = true;
    };
  }, [resolvedRacketAsset, clonedScene]);

  useEffect(() => {
    if (racketMountRef.current) {
      racketMountRef.current.visible = showRacket;
    }
  }, [showRacket]);

  // 3. Eingebettete Walk/Run-Clips sauber starten oder für prozedurale Posen/Schläge stoppen
  useEffect(() => {
    shotElapsedRef.current = 0;
    shotDoneRef.current = false;
    hasCapturedShotStartRef.current = false;

    const walkAction = walkActionRef.current;
    const runAction = runActionRef.current;

    if (action === "walk") {
      if (runAction && runAction !== walkAction) runAction.stop();
      if (walkAction) {
        walkAction.reset();
        walkAction.setEffectiveTimeScale(walkClipTimeScaleRef.current);
        walkAction.setLoop(THREE.LoopRepeat, Infinity);
        walkAction.play();
      }
    } else if (action === "run") {
      if (walkAction && walkAction !== runAction) walkAction.stop();
      if (runAction) {
        runAction.reset();
        runAction.setEffectiveTimeScale(1.05);
        runAction.setLoop(THREE.LoopRepeat, Infinity);
        runAction.play();
      }
    } else {
      if (walkAction) walkAction.stop();
      if (runAction) runAction.stop();
    }
  }, [action, triggerKey, clonedScene]);

  // 4. Render-Loop: Walk/Run-Mixer, prozedurale Posen/Laufschritte/Schläge + dynamischer Ball-Blick
  useFrame((state, delta) => {
    const safeDelta = Math.min(delta, 0.05);
    const bonesMap = bonesMapRef.current;
    const restLocal = restLocalQuatRef.current;
    const restChar = restCharQuatRef.current;
    const restCharInv = restCharQuatInvRef.current;
    const fingerGrip = fingerGripQuatRef.current;
    if (bonesMap.size === 0) return;

    const look = lookAtRef?.current || null;
    const tClock = state.clock.elapsedTime;
    const tPersonal = tClock + idlePhaseOffset;

    const computeTargetBoneQuat = (
      key: string,
      deg: DegVec3 | undefined,
      out: THREE.Quaternion,
      useGrip: boolean,
      applyHandAlign: boolean
    ) => {
      if (useGrip) {
        const isRightFinger = key.startsWith("RightHand");
        if (!isRightFinger || showRacket) {
          const gripQ = fingerGrip.get(key);
          if (gripQ) {
            out.copy(gripQ);
            return;
          }
        }
      }

      const qRestLocal = restLocal.get(key);
      if (!qRestLocal) return;

      const qChar = restChar.get(key);
      const qCharInv = restCharInv.get(key);
      if (!qChar || !qCharInv) {
        out.copy(qRestLocal);
        return;
      }

      const align = applyHandAlign ? handAlignRef.current : null;
      const rightAlign = align?.right;
      const leftAlign = align?.left;

      const isAlignedBone =
        (key === "RightForeArm" && !!rightAlign) ||
        (key === "RightHand" && !!rightAlign) ||
        (key === "LeftForeArm" && !!leftAlign) ||
        (key === "LeftHand" && !!leftAlign);

      if (!deg && !isAlignedBone) {
        out.copy(qRestLocal);
        return;
      }

      if (deg) {
        tmpEuler.set(
          THREE.MathUtils.degToRad(deg[0]),
          THREE.MathUtils.degToRad(deg[1]),
          THREE.MathUtils.degToRad(deg[2]),
          "XYZ"
        );
        tmpCharDelta.setFromEuler(tmpEuler);
      } else {
        tmpCharDelta.identity();
      }

      if (key === "RightForeArm" && rightAlign) {
        tmpCharDelta.multiply(rightAlign.foreArmFixChar);
      } else if (key === "RightHand" && rightAlign) {
        tmpCharDelta
          .premultiply(rightAlign.foreArmFixCharInv)
          .multiply(rightAlign.foreArmFixChar)
          .multiply(rightAlign.handFixChar);
      } else if (key === "LeftForeArm" && leftAlign) {
        tmpCharDelta.multiply(leftAlign.foreArmFixChar);
      } else if (key === "LeftHand" && leftAlign) {
        tmpCharDelta
          .premultiply(leftAlign.foreArmFixCharInv)
          .multiply(leftAlign.foreArmFixChar)
          .multiply(leftAlign.handFixChar);
      }

      tmpLocalDelta.copy(qCharInv).multiply(tmpCharDelta).multiply(qChar);
      out.copy(qRestLocal).multiply(tmpLocalDelta);
    };

    // Weicheres Tragegriff-Overlay beim Gehen/Sprinten: Schulter atmet mit, Schläger bleibt schräg nach innen
    const applyRacketCarryOverlay = (isRunning: boolean) => {
      if (!showRacket) return;
      const swingPhase = tClock * (isRunning ? 11.5 : 7.0) * speed;
      const swing = Math.sin(swingPhase);
      const armAmp = isRunning ? 8 : 4;

      const rightArmBone = bonesMap.get("RightArm");
      if (rightArmBone) {
        tmpModDeg[0] = -24 + swing * armAmp;
        tmpModDeg[1] = 40 - swing * (isRunning ? 4 : 2);
        tmpModDeg[2] = 8;
        computeTargetBoneQuat("RightArm", tmpModDeg, tmpTargetQuat, false, true);
        rightArmBone.quaternion.slerp(tmpTargetQuat, isRunning ? 0.62 : 0.68);
      }

      const rightForeArmBone = bonesMap.get("RightForeArm");
      if (rightForeArmBone) {
        tmpModDeg[0] = 10 - swing * (isRunning ? 4 : 2);
        tmpModDeg[1] = 58;
        tmpModDeg[2] = -26;
        computeTargetBoneQuat("RightForeArm", tmpModDeg, tmpTargetQuat, false, true);
        rightForeArmBone.quaternion.slerp(tmpTargetQuat, 0.78);
      }

      const rightHandBone = bonesMap.get("RightHand");
      if (rightHandBone) {
        tmpModDeg[0] = 14;
        tmpModDeg[1] = 18;
        tmpModDeg[2] = -6;
        computeTargetBoneQuat("RightHand", tmpModDeg, tmpTargetQuat, false, true);
        rightHandBone.quaternion.slerp(tmpTargetQuat, 0.88);
      }

      fingerGrip.forEach((gripQ, fKey) => {
        if (!fKey.startsWith("RightHand")) return;
        const fBone = bonesMap.get(fKey);
        if (fBone) fBone.quaternion.copy(gripQ);
      });
    };

    const applyMixerHeadLookOverlay = () => {
      if (!look) return;
      const mag =
        Math.abs(look.neckYaw) +
        Math.abs(look.neckPitch) +
        Math.abs(look.headYaw) +
        Math.abs(look.headPitch);
      if (mag < 0.4) return;

      const neckBone = bonesMap.get("Neck");
      if (neckBone) {
        tmpModDeg[0] = look.neckPitch;
        tmpModDeg[1] = look.neckYaw;
        tmpModDeg[2] = 0;
        computeTargetBoneQuat("Neck", tmpModDeg, tmpTargetQuat, false, false);
        neckBone.quaternion.slerp(tmpTargetQuat, 0.72);
      }

      const headBone = bonesMap.get("Head");
      if (headBone) {
        tmpModDeg[0] = look.headPitch;
        tmpModDeg[1] = look.headYaw;
        tmpModDeg[2] = 0;
        computeTargetBoneQuat("Head", tmpModDeg, tmpTargetQuat, false, false);
        headBone.quaternion.slerp(tmpTargetQuat, 0.78);
      }
    };

    const blendAlpha = 1 - Math.exp(-safeDelta * 13);

    type BreatheMode =
      | false
      | "ready"
      | "low_ready"
      | "overhead_ready"
      | "return_ready"
      | "serve_ready"
      | "net_ready"
      | "relaxed";

    const applyPose = (
      pose: BonePoseSpec,
      breathe: BreatheMode,
      useGrip: boolean,
      applyHandAlign: boolean,
      customAlpha?: number,
      lookYawWeight: number = 0,
      lookPitchWeight: number = 0
    ) => {
      const alpha = customAlpha ?? blendAlpha;

      // Physikalisch korrektes Knie-Federn ohne Wippen: Füße bleiben flach & fest auf dem Court
      let dip = 0;
      let microReady = 0;
      let hipBobY = 0;
      let kneeAmp = 0;

      if (breathe === "ready") {
        dip = Math.sin(tPersonal * 2.6);
        microReady = Math.sin(tPersonal * 1.3);
        kneeAmp = 0.85;
        hipBobY = -dip * 0.011 * kneeAmp;
      } else if (breathe === "low_ready") {
        dip = Math.sin(tPersonal * 3.0);
        microReady = Math.sin(tPersonal * 1.5);
        kneeAmp = 0.65;
        hipBobY = -dip * 0.008 * kneeAmp;
      } else if (breathe === "overhead_ready") {
        dip = Math.sin(tPersonal * 2.6);
        microReady = Math.sin(tPersonal * 1.3);
        kneeAmp = 0.70;
        hipBobY = -dip * 0.009 * kneeAmp;
      } else if (breathe === "return_ready") {
        dip = Math.sin(tPersonal * 3.3);
        microReady = Math.sin(tPersonal * 1.65);
        kneeAmp = 1.1;
        hipBobY = -dip * 0.012 * kneeAmp;
      } else if (breathe === "net_ready") {
        dip = Math.sin(tPersonal * 3.0);
        microReady = Math.sin(tPersonal * 1.5);
        kneeAmp = 0.95;
        hipBobY = -dip * 0.011 * kneeAmp;
      } else if (breathe === "serve_ready") {
        dip = Math.sin(tPersonal * 1.8) * 0.45;
        microReady = Math.sin(tPersonal * 0.9) * 0.5;
        kneeAmp = 0.35;
        hipBobY = -dip * 0.006;
      } else if (breathe === "relaxed") {
        hipBobY = Math.sin(tPersonal * 1.8) * 0.005;
      }

      const hips = bonesMap.get("Hips");
      if (hips) {
        const restHips = restHipsPosRef.current;
        hips.position.x = THREE.MathUtils.lerp(hips.position.x, restHips.x, alpha);
        hips.position.y = THREE.MathUtils.lerp(
          hips.position.y,
          restHips.y + (pose.hipsY ?? 0) + hipBobY,
          alpha
        );
        hips.position.z = THREE.MathUtils.lerp(hips.position.z, restHips.z, alpha);
      }

      const isDynamicStance =
        breathe === "ready" ||
        breathe === "low_ready" ||
        breathe === "overhead_ready" ||
        breathe === "return_ready" ||
        breathe === "net_ready";

      bonesMap.forEach((bone, key) => {
        const baseDeg = pose.bones[key];
        let addX = 0;
        let addY = 0;
        let addZ = 0;

        if (isDynamicStance) {
          if (key === "LeftUpLeg" || key === "RightUpLeg") {
            addX += -dip * 2.0 * kneeAmp;
          } else if (key === "LeftLeg" || key === "RightLeg") {
            addX += dip * 4.0 * kneeAmp;
          } else if (key === "LeftFoot" || key === "RightFoot") {
            addX += -dip * 2.0 * kneeAmp;
          } else if (key === "Spine") {
            addX += dip * 0.7 * kneeAmp;
            addY += microReady * 1.2 * kneeAmp;
          } else if (key === "RightArm" || key === "LeftArm") {
            addX += -dip * 1.2 * kneeAmp;
            addY += microReady * 1.0 * kneeAmp;
          } else if (key === "RightForeArm" || key === "LeftForeArm") {
            addX += dip * 1.0 * kneeAmp;
          }
        } else if (breathe === "serve_ready") {
          if (key === "Spine") {
            addX += -dip * 0.8;
          } else if (key === "RightArm" || key === "LeftArm") {
            addX += -dip * 1.4;
          }
        }

        if (look && (lookYawWeight !== 0 || lookPitchWeight !== 0)) {
          if (key === "Spine") {
            addX += look.spinePitch * 0.4 * lookPitchWeight;
            addY += look.spineYaw * 0.6 * lookYawWeight;
          } else if (key === "Spine1") {
            addX += look.spinePitch * 0.6 * lookPitchWeight;
            addY += look.spineYaw * 0.4 * lookYawWeight;
          } else if (key === "Neck") {
            addX += look.neckPitch * lookPitchWeight;
            addY += look.neckYaw * lookYawWeight;
          } else if (key === "Head") {
            addX += look.headPitch * lookPitchWeight;
            addY += look.headYaw * lookYawWeight;
          }
        }

        let effDeg = baseDeg;
        if (Math.abs(addX) > 0.04 || Math.abs(addY) > 0.04 || Math.abs(addZ) > 0.04) {
          tmpModDeg[0] = (baseDeg ? baseDeg[0] : 0) + addX;
          tmpModDeg[1] = (baseDeg ? baseDeg[1] : 0) + addY;
          tmpModDeg[2] = (baseDeg ? baseDeg[2] : 0) + addZ;
          effDeg = tmpModDeg;
        }

        computeTargetBoneQuat(key, effDeg, tmpTargetQuat, useGrip, applyHandAlign);
        bone.quaternion.slerp(tmpTargetQuat, alpha);
      });
    };

    // --- 1. ENTSPANNTES GEHEN (Intro-Einlauf, nach Punktgewinn & Shop-Vorschau) ---
    if (action === "walk") {
      if (walkActionRef.current && mixerRef.current) {
        mixerRef.current.update(safeDelta * speed);
        applyRacketCarryOverlay(false);
        applyMixerHeadLookOverlay();
        return;
      }

      const phase = tClock * 7.5 * speed;
      const s = Math.sin(phase);
      const c = Math.cos(phase);
      const walkPose: BonePoseSpec = {
        hipsY: -0.02 + Math.abs(c) * 0.025,
        bones: {
          Hips: [4, s * 6, 0],
          Spine: [4, -s * 6, 0],
          Spine1: [2, -s * 4, 0],
          Neck: [-2, 0, 0],
          Head: [-2, 0, 0],
          LeftUpLeg: [-10 + s * 22, 0, 4],
          LeftLeg: [14 + Math.max(0, -c) * 28, 0, 0],
          LeftFoot: [-6 - s * 10, 0, 0],
          RightUpLeg: [-10 - s * 22, 0, -4],
          RightLeg: [14 + Math.max(0, c) * 28, 0, 0],
          RightFoot: [-6 + s * 10, 0, 0],
          LeftArm: [-12 - s * 18, -14, 10],
          LeftForeArm: [-22, -18, 16],
          LeftHand: [6, 0, -4],
          RightArm: [-24 + s * 6, 40 - s * 2, 8],
          RightForeArm: [10 - s * 2, 58, -26],
          RightHand: [14, 18, -6],
        },
      };
      applyPose(walkPose, false, true, true, 1 - Math.exp(-safeDelta * 20), 0.7, 0.7);
      return;
    }

    // --- 2. AKTIVES RENNEN IM BALLWECHSEL ---
    if (action === "run") {
      if (runActionRef.current && mixerRef.current) {
        mixerRef.current.update(safeDelta * speed);
        applyRacketCarryOverlay(true);
        applyMixerHeadLookOverlay();
        return;
      }

      const phase = tClock * 13.0 * speed;
      const s = Math.sin(phase);
      const c = Math.cos(phase);
      const runPose: BonePoseSpec = {
        hipsY: -0.08 + Math.abs(c) * 0.065,
        bones: {
          Hips: [14, s * 12, 0],
          Spine: [12, -s * 12, 0],
          Spine1: [6, -s * 8, 0],
          Neck: [-8, 0, 0],
          Head: [-8, 0, 0],
          LeftUpLeg: [-24 + s * 48, 0, 4],
          LeftLeg: [28 + Math.max(0, -c) * 64, 0, 0],
          LeftFoot: [-10 - s * 18, 0, 0],
          RightUpLeg: [-24 - s * 48, 0, -4],
          RightLeg: [28 + Math.max(0, c) * 64, 0, 0],
          RightFoot: [-10 + s * 18, 0, 0],
          LeftArm: [-28 - s * 42, -18, 14],
          LeftForeArm: [-58, -32, 34],
          LeftHand: [10, 0, -4],
          RightArm: [-24 + s * 10, 40 - s * 4, 8],
          RightForeArm: [10 - s * 4, 58, -26],
          RightHand: [14, 18, -6],
        },
      };
      applyPose(runPose, false, true, true, 1 - Math.exp(-safeDelta * 22), 0.85, 0.9);
      return;
    }

    // --- 3. FLÜSSIGER SEITWÄRTSSCHRITT / CHASSÉ IN DER GLEICHEN REIHE ---
    if (action === "sidestep_right" || action === "sidestep_left") {
      const movingRight = action === "sidestep_right";
      const leanSign = movingRight ? 1 : -1;
      const phase = tClock * 11.5 * speed;
      const openT = (Math.sin(phase) + 1) * 0.5;
      const leadLift = Math.pow(Math.max(0, Math.cos(phase)), 1.3);
      const trailLift = Math.pow(Math.max(0, -Math.cos(phase)), 1.3);
      const armSpring = Math.sin(phase);

      const leadSpread = 9 + openT * 20;
      const trailSpread = 6 + openT * 15;
      const rightSpread = movingRight ? leadSpread : trailSpread;
      const leftSpread = movingRight ? trailSpread : leadSpread;

      const rightLift = movingRight ? leadLift : trailLift;
      const leftLift = movingRight ? trailLift : leadLift;

      const sidestepPose: BonePoseSpec = {
        hipsY: -0.14 + (1 - openT) * 0.045,
        bones: {
          Hips: [8, leanSign * -3 + armSpring * 3, leanSign * 2],
          Spine: [9, leanSign * 4 - armSpring * 2, leanSign * (2.5 + openT * 2)],
          Spine1: [5, 0, leanSign * 1.5],
          Spine2: [2, 0, 0],
          Neck: [-6, 0, leanSign * -2],
          Head: [-6, 0, leanSign * -3],
          RightUpLeg: [-26 - rightLift * 16, 0, -rightSpread],
          RightLeg: [44 + rightLift * 24, 0, 0],
          RightFoot: [-16 - rightLift * 6, 0, rightSpread * 0.45],
          LeftUpLeg: [-26 - leftLift * 16, 0, leftSpread],
          LeftLeg: [44 + leftLift * 24, 0, 0],
          LeftFoot: [-16 - leftLift * 6, 0, -leftSpread * 0.45],
          RightArm: [-46 + armSpring * 3.5, 50, -3 + leanSign * 2],
          RightForeArm: [16 - armSpring * 2.5, 52, -42],
          RightHand: [20, 0, 4],
          LeftArm: [-52 + armSpring * 3.5, -50, -2 - openT * 4],
          LeftForeArm: [10 - armSpring * 2.5, -54, 48],
          LeftHand: [14, 0, -6],
        },
      };
      applyPose(sidestepPose, false, true, true, 1 - Math.exp(-safeDelta * 22), 1.0, 1.0);
      return;
    }

    // --- 4. ATHLETISCHER SEITWÄRTS-RÜCKZUG (SAUBERE SEITENSTELLUNG + DIREKTES LOB-LADEN) ---
    if (action === "retreat_right" || action === "retreat_left") {
      const lookSign = action === "retreat_right" ? 1 : -1;
      const phase = tClock * 11.0 * speed;
      const s = Math.sin(phase);
      const c = Math.cos(phase);
      const rightKneeLift = Math.max(0, c);
      const leftKneeLift = Math.max(0, -c);

      // Beim Rückzug gegen Lob/Bajada lädt der Oberkörper direkt in die Überkopf-Vorbereitung
      const upperArmBones: BoneRotationMap = prepareOverhead
        ? {
            RightArm: [-66 + s * 4, 18, -66],
            RightForeArm: [-74, 12, -14],
            RightHand: [10, 0, 8],
            LeftArm: [-18 - s * 4, -22, 102],
            LeftForeArm: [-22, -10, 12],
            LeftHand: [4, 0, -2],
          }
        : {
            RightArm: [-34 + s * 7, 42, 4],
            RightForeArm: [12 - s * 3, 54, -30],
            RightHand: [16, 10, -2],
            LeftArm: [-30 - s * 11, -34, 18],
            LeftForeArm: [-24, -26, 26],
            LeftHand: [8, 0, -4],
          };

      const retreatPose: BonePoseSpec = {
        hipsY: -0.11 + Math.abs(c) * 0.042,
        bones: {
          Hips: [7, lookSign * 6 + s * 7, 0],
          Spine: [6, lookSign * 12 - s * 4, 0],
          Spine1: [3, lookSign * 8, 0],
          Spine2: [1, 0, 0],
          Neck: [-4, lookSign * 10, 0],
          Head: [prepareOverhead ? -10 : -5, lookSign * 22, 0],
          RightUpLeg: [-20 + s * 28, lookSign * -5, -9 - Math.max(0, s) * 10],
          RightLeg: [32 + rightKneeLift * 40, 0, 0],
          RightFoot: [-12 - s * 10, 0, 4],
          LeftUpLeg: [-20 - s * 28, lookSign * -5, 9 + Math.max(0, -s) * 10],
          LeftLeg: [32 + leftKneeLift * 40, 0, 0],
          LeftFoot: [-12 + s * 10, 0, -4],
          ...upperArmBones,
        },
      };
      applyPose(
        retreatPose,
        false,
        true,
        true,
        1 - Math.exp(-safeDelta * 22),
        prepareOverhead ? 0.2 : 0.3,
        1.0
      );
      return;
    }

    if (action === "a_pose") {
      applyPose({ hipsY: 0, bones: {} }, false, false, true);
      return;
    }

    if (action === "relaxed") {
      applyPose(RELAXED_POSE, "relaxed", true, true);
      return;
    }

    if (action === "low_ready") {
      applyPose(LOW_READY_POSE, "low_ready", true, true, undefined, 1.0, 1.0);
      return;
    }

    if (action === "overhead_ready") {
      applyPose(OVERHEAD_READY_POSE, "overhead_ready", true, true, undefined, 0.35, 0.9);
      return;
    }

    if (action === "return_ready") {
      applyPose(RETURN_READY_POSE, "return_ready", true, true, undefined, 1.0, 1.0);
      return;
    }

    if (action === "serve_ready") {
      applyPose(SERVE_READY_POSE, "serve_ready", true, true, undefined, 0.28, 0.35);
      return;
    }

    if (action === "net_ready") {
      applyPose(NET_READY_POSE, "net_ready", true, true, undefined, 1.0, 1.0);
      return;
    }

    if (action === "idle") {
      applyPose(IDLE_POSE, "ready", true, true, undefined, 1.0, 1.0);
      return;
    }

    const shotDef = SHOT_ANIMATIONS[action];
    if (!shotDef) {
      applyPose(IDLE_POSE, "ready", true, true, undefined, 1.0, 1.0);
      return;
    }

    // Live-Ausgangspose beim ersten Frame des Schlags sichern -> nahtloser Einstieg aus jeder Haltung/Laufbewegung
    if (!hasCapturedShotStartRef.current) {
      const startMap = shotStartQuatsRef.current;
      bonesMap.forEach((bone, key) => {
        const existing = startMap.get(key);
        if (existing) {
          existing.copy(bone.quaternion);
        } else {
          startMap.set(key, bone.quaternion.clone());
        }
      });
      const hips = bonesMap.get("Hips");
      shotStartHipsYOffsetRef.current = hips
        ? hips.position.y - restHipsPosRef.current.y
        : 0;
      hasCapturedShotStartRef.current = true;
    }

    shotElapsedRef.current += safeDelta * speed;
    const progress = Math.min(1, shotElapsedRef.current / shotDef.duration);

    if (progress >= 1 && !shotDoneRef.current) {
      shotDoneRef.current = true;
      if (onActionFinished) onActionFinished();
    }

    const frames = shotDef.frames;
    let prevFrame = frames[0];
    let nextFrame = frames[frames.length - 1];
    for (let i = 0; i < frames.length - 1; i++) {
      if (progress >= frames[i].at && progress <= frames[i + 1].at) {
        prevFrame = frames[i];
        nextFrame = frames[i + 1];
        break;
      }
    }

    const isEntrySegment = prevFrame === frames[0];
    const segSpan = Math.max(0.0001, nextFrame.at - prevFrame.at);
    const rawT = THREE.MathUtils.clamp((progress - prevFrame.at) / segSpan, 0, 1);
    const smoothT = rawT * rawT * (3 - 2 * rawT);

    // Dynamische Extra-Hocke bei tiefen Bällen aus glassPhysics (z. B. Slice-Drop / Chiquita / tiefer Volley)
    const isLowAdaptableShot =
      action === "forehand" ||
      action === "backhand" ||
      action === "volley" ||
      action === "block" ||
      action === "lob" ||
      action === "chiquita";
    const lowRaw =
      isLowAdaptableShot && targetHitHeight != null && targetHitHeight < 0.95
        ? THREE.MathUtils.clamp((0.95 - targetHitHeight) / 0.5, 0, 1)
        : 0;
    const lowEnvelope = lowRaw > 0 ? lowRaw * Math.sin(progress * Math.PI) : 0;

    const fastBlend = 1 - Math.exp(-safeDelta * 26);
    const hips = bonesMap.get("Hips");
    if (hips) {
      const restHips = restHipsPosRef.current;
      const yA = isEntrySegment ? shotStartHipsYOffsetRef.current : (prevFrame.pose.hipsY ?? 0);
      const yB = nextFrame.pose.hipsY ?? 0;
      const extraHipsDrop = -lowEnvelope * 0.11;
      const finalHipsOffsetY = Math.max(
        -0.27,
        THREE.MathUtils.lerp(yA, yB, smoothT) + extraHipsDrop
      );

      hips.position.x = THREE.MathUtils.lerp(hips.position.x, restHips.x, fastBlend);
      hips.position.y = THREE.MathUtils.lerp(hips.position.y, restHips.y + finalHipsOffsetY, fastBlend);
      hips.position.z = THREE.MathUtils.lerp(hips.position.z, restHips.z, fastBlend);
    }

    const addLowCrouchOffset = (
      key: string,
      baseDeg: DegVec3 | undefined,
      outDeg: DegVec3
    ): DegVec3 | undefined => {
      if (lowEnvelope <= 0.01) return baseDeg;
      let addX = 0;
      let addZ = 0;
      if (key === "LeftUpLeg") {
        addX = -14 * lowEnvelope;
        addZ = 5 * lowEnvelope;
      } else if (key === "RightUpLeg") {
        addX = -14 * lowEnvelope;
        addZ = -5 * lowEnvelope;
      } else if (key === "LeftLeg" || key === "RightLeg") {
        addX = 28 * lowEnvelope;
      } else if (key === "LeftFoot" || key === "RightFoot") {
        addX = -14 * lowEnvelope;
      } else if (key === "Spine") {
        addX = 6 * lowEnvelope;
      } else if (key === "Head") {
        addX = -5 * lowEnvelope;
      } else if (key === "RightArm") {
        addX = -7 * lowEnvelope;
      } else {
        return baseDeg;
      }

      outDeg[0] = (baseDeg ? baseDeg[0] : 0) + addX;
      outDeg[1] = baseDeg ? baseDeg[1] : 0;
      outDeg[2] = (baseDeg ? baseDeg[2] : 0) + addZ;
      return outDeg;
    };

    bonesMap.forEach((bone, key) => {
      if (isEntrySegment) {
        const capturedQ = shotStartQuatsRef.current.get(key);
        if (capturedQ) {
          tmpQuatA.copy(capturedQ);
        } else {
          const degA = addLowCrouchOffset(key, prevFrame.pose.bones[key], tmpShotDegA);
          computeTargetBoneQuat(key, degA, tmpQuatA, true, true);
        }
      } else {
        const degA = addLowCrouchOffset(key, prevFrame.pose.bones[key], tmpShotDegA);
        computeTargetBoneQuat(key, degA, tmpQuatA, true, true);
      }

      const degB = addLowCrouchOffset(key, nextFrame.pose.bones[key], tmpShotDegB);
      computeTargetBoneQuat(key, degB, tmpQuatB, true, true);
      tmpTargetQuat.copy(tmpQuatA).slerp(tmpQuatB, smoothT);
      bone.quaternion.slerp(tmpTargetQuat, fastBlend);
    });
  });

  return (
    <group position={position} rotation={[0, rotationY, 0]} scale={scale}>
      <primitive object={clonedScene} />
    </group>
  );
}
