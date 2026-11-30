import { BOARD_V_WIDTH, BOARD_V_HEIGHT } from "./playbook";

export interface Point2D {
  x: number;
  y: number;
}

/** 3x3-Homographie-Matrix in Zeilen-Reihenfolge (h8 = 1) */
export type HomographyMatrix = [
  number, number, number,
  number, number, number,
  number, number, number
];

/**
 * 6 Kalibrierpunkte im Uhrzeigersinn rund um den Court (normalisiert 0..1):
 * 0: Oben Links   (Team B hinten links)
 * 1: Oben Rechts  (Team B hinten rechts)
 * 2: Netz Rechts  (Netzpfosten rechts)
 * 3: Unten Rechts (Team A hinten rechts)
 * 4: Unten Links  (Team A hinten links)
 * 5: Netz Links   (Netzpfosten links)
 */
export type CourtPoints6 = [
  Point2D,
  Point2D,
  Point2D,
  Point2D,
  Point2D,
  Point2D
];

export interface SplitCourtCalibration {
  hTeamA: HomographyMatrix;
  hTeamB: HomographyMatrix;
  invTeamA: HomographyMatrix;
  invTeamB: HomographyMatrix;
  netLeft: Point2D;
  netRight: Point2D;
  teamASideSign: number;
}

export interface CameraPreset {
  id: string;
  name: string;
  points: CourtPoints6;
  updatedAt: number;
}

const NET_X = BOARD_V_WIDTH / 2;
const CAMERA_PRESETS_KEY = "tacpadel_video_camera_presets_v1";

export const DEFAULT_COURT_POINTS_6: CourtPoints6 = [
  { x: 0.27, y: 0.22 },
  { x: 0.73, y: 0.22 },
  { x: 0.81, y: 0.48 },
  { x: 0.90, y: 0.86 },
  { x: 0.10, y: 0.86 },
  { x: 0.19, y: 0.48 },
];

export const BOARD_COURT_CORNERS: [Point2D, Point2D, Point2D, Point2D] = [
  { x: BOARD_V_WIDTH - 10, y: 10 },
  { x: BOARD_V_WIDTH - 10, y: BOARD_V_HEIGHT - 10 },
  { x: 10, y: BOARD_V_HEIGHT - 10 },
  { x: 10, y: 10 },
];

const BOARD_HALF_B: [Point2D, Point2D, Point2D, Point2D] = [
  { x: BOARD_V_WIDTH - 10, y: 10 },
  { x: BOARD_V_WIDTH - 10, y: BOARD_V_HEIGHT - 10 },
  { x: NET_X, y: BOARD_V_HEIGHT - 10 },
  { x: NET_X, y: 10 },
];

const BOARD_HALF_A: [Point2D, Point2D, Point2D, Point2D] = [
  { x: NET_X, y: 10 },
  { x: NET_X, y: BOARD_V_HEIGHT - 10 },
  { x: 10, y: BOARD_V_HEIGHT - 10 },
  { x: 10, y: 10 },
];

/** Löst A * x = b per Gauß-Elimination mit Spalten-Pivotisierung */
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(M[row][col]);
      if (val > maxVal) {
        maxVal = val;
        pivotRow = row;
      }
    }

    if (maxVal < 1e-10) return null;

    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) {
      M[col][j] /= pivot;
    }

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = M[row][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        M[row][j] -= factor * M[col][j];
      }
    }
  }

  return M.map((row) => row[n]);
}

/** Berechnet die projektive 3x3-Homographie von 4 Quellpunkten auf 4 Zielpunkte */
export function computeHomography(
  src: [Point2D, Point2D, Point2D, Point2D],
  dst: [Point2D, Point2D, Point2D, Point2D]
): HomographyMatrix | null {
  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];

    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);

    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }

  const h = solveLinearSystem(A, b);
  if (!h) return null;

  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

/** Projiziert einen Punkt mit einer 3x3-Homographie-Matrix */
export function applyHomography(H: HomographyMatrix, p: Point2D): Point2D {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  if (Math.abs(w) < 1e-9) {
    return { x: NET_X, y: BOARD_V_HEIGHT / 2 };
  }
  return {
    x: (H[0] * p.x + H[1] * p.y + H[2]) / w,
    y: (H[3] * p.x + H[4] * p.y + H[5]) / w,
  };
}

function signedLineSide(a: Point2D, b: Point2D, p: Point2D): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

/** Berechnet die geteilte 6-Punkte-Kalibrierung (Team A + Team B separat am Netz) */
export function computeSplitCalibration(
  pts: CourtPoints6
): SplitCourtCalibration | null {
  const videoHalfB: [Point2D, Point2D, Point2D, Point2D] = [
    pts[0],
    pts[1],
    pts[2],
    pts[5],
  ];
  const videoHalfA: [Point2D, Point2D, Point2D, Point2D] = [
    pts[5],
    pts[2],
    pts[3],
    pts[4],
  ];

  const hTeamB = computeHomography(videoHalfB, BOARD_HALF_B);
  const hTeamA = computeHomography(videoHalfA, BOARD_HALF_A);
  const invTeamB = computeHomography(BOARD_HALF_B, videoHalfB);
  const invTeamA = computeHomography(BOARD_HALF_A, videoHalfA);

  if (!hTeamA || !hTeamB || !invTeamA || !invTeamB) return null;

  const teamAMid: Point2D = {
    x: (pts[3].x + pts[4].x) / 2,
    y: (pts[3].y + pts[4].y) / 2,
  };
  const sideVal = signedLineSide(pts[5], pts[2], teamAMid);
  const teamASideSign = sideVal >= 0 ? 1 : -1;

  return {
    hTeamA,
    hTeamB,
    invTeamA,
    invTeamB,
    netLeft: pts[5],
    netRight: pts[2],
    teamASideSign,
  };
}

/** Rechnet einen normalisierten Video-Punkt [0..1] per Split-Homographie ins Board um */
export function projectVideoToBoard(
  cal: SplitCourtCalibration,
  videoPt: Point2D
): Point2D {
  const isTeamASide =
    signedLineSide(cal.netLeft, cal.netRight, videoPt) * cal.teamASideSign >= 0;
  return applyHomography(isTeamASide ? cal.hTeamA : cal.hTeamB, videoPt);
}

/** Schätzt die beiden Netzpfosten (Index 2 & 5) projektiv aus den 4 äußeren Ecken */
export function estimateNetPostsFromCorners(pts: CourtPoints6): CourtPoints6 {
  const invOuter = computeHomography(BOARD_COURT_CORNERS, [
    pts[0],
    pts[1],
    pts[3],
    pts[4],
  ]);
  if (!invOuter) return pts;

  const netRight = applyHomography(invOuter, {
    x: NET_X,
    y: BOARD_V_HEIGHT - 10,
  });
  const netLeft = applyHomography(invOuter, {
    x: NET_X,
    y: 10,
  });

  return [pts[0], pts[1], netRight, pts[3], pts[4], netLeft];
}

/** Prüft, ob ein projizierter Board-Punkt innerhalb des Courts (+ Randpuffer) liegt */
export function isInsideCourtBounds(p: Point2D, margin: number = 45): boolean {
  return (
    p.x >= 10 - margin &&
    p.x <= BOARD_V_WIDTH - 10 + margin &&
    p.y >= 10 - margin &&
    p.y <= BOARD_V_HEIGHT - 10 + margin
  );
}

/** Klemmt Koordinaten sauber ins spielbare TacticsBoard-Rechteck */
export function clampToBoard(p: Point2D): Point2D {
  return {
    x: Math.round(Math.max(18, Math.min(BOARD_V_WIDTH - 18, p.x))),
    y: Math.round(Math.max(18, Math.min(BOARD_V_HEIGHT - 18, p.y))),
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(
    0,
    Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  );
  return sorted[idx];
}

/**
 * Erkennt blauen Padel-Kunstrasen auf einem Video-Standbild und schlägt direkt
 * passende 6 Kalibrierpunkte (4 Ecken + 2 Netzpfosten) vor.
 */
export function autoDetectBlueCourtPoints(
  video: HTMLVideoElement
): CourtPoints6 | null {
  if (!video.videoWidth || !video.videoHeight) return null;

  const w = 160;
  const h = Math.max(90, Math.round((video.videoHeight / video.videoWidth) * w));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  ctx.drawImage(video, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  const bluePts: Point2D[] = [];
  const startY = Math.floor(h * 0.12);
  const endY = Math.floor(h * 0.98);

  for (let y = startY; y < endY; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];

      // Typischer blauer Padel-Kunstrasen (tolerant gegenüber Hallenlicht & Schatten)
      const isPadelBlue =
        b >= 80 &&
        b > r * 1.32 &&
        b > g * 1.04 &&
        b - r >= 28 &&
        r < 165;

      if (isPadelBlue) {
        bluePts.push({ x: x / w, y: y / h });
      }
    }
  }

  if (bluePts.length < 180) return null;

  const ys = bluePts.map((p) => p.y).sort((a, b) => a - b);
  const yTop = percentile(ys, 0.03);
  const yBottom = percentile(ys, 0.97);
  const spanY = yBottom - yTop;
  if (spanY < 0.22) return null;

  const topBand = bluePts
    .filter((p) => p.y >= yTop && p.y <= yTop + spanY * 0.14)
    .map((p) => p.x)
    .sort((a, b) => a - b);
  const botBand = bluePts
    .filter((p) => p.y >= yBottom - spanY * 0.18 && p.y <= yBottom)
    .map((p) => p.x)
    .sort((a, b) => a - b);

  if (topBand.length < 12 || botBand.length < 12) return null;

  const topLeftX = percentile(topBand, 0.04);
  const topRightX = percentile(topBand, 0.96);
  const botLeftX = percentile(botBand, 0.03);
  const botRightX = percentile(botBand, 0.97);

  if (topRightX - topLeftX < 0.15 || botRightX - botLeftX < 0.22) {
    return null;
  }

  const raw6: CourtPoints6 = [
    { x: topLeftX, y: yTop },
    { x: topRightX, y: yTop },
    { x: (topRightX + botRightX) / 2, y: (yTop + yBottom) / 2 },
    { x: botRightX, y: yBottom },
    { x: botLeftX, y: yBottom },
    { x: (topLeftX + botLeftX) / 2, y: (yTop + yBottom) / 2 },
  ];

  return estimateNetPostsFromCorners(raw6);
}

// =========================================================================
// KAMERA-PRESETS (EINMAL PRO HALLE / STATIV SPEICHERN)
// =========================================================================
export function loadCameraPresets(): CameraPreset[] {
  try {
    const raw = localStorage.getItem(CAMERA_PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p: any) =>
        p &&
        typeof p.id === "string" &&
        typeof p.name === "string" &&
        Array.isArray(p.points) &&
        p.points.length === 6
    );
  } catch {
    return [];
  }
}

export function saveCameraPreset(
  name: string,
  points: CourtPoints6
): CameraPreset[] {
  const cleanName = name.trim() || "Stammcourt";
  const current = loadCameraPresets();
  const existing = current.find(
    (p) => p.name.toLowerCase() === cleanName.toLowerCase()
  );

  const entry: CameraPreset = {
    id: existing ? existing.id : `cam-${Date.now()}`,
    name: cleanName,
    points: points.map((pt) => ({ x: pt.x, y: pt.y })) as CourtPoints6,
    updatedAt: Date.now(),
  };

  const next = [entry, ...current.filter((p) => p.id !== entry.id)].slice(0, 12);
  try {
    localStorage.setItem(CAMERA_PRESETS_KEY, JSON.stringify(next));
  } catch {}
  return next;
}

export function deleteCameraPreset(id: string): CameraPreset[] {
  const next = loadCameraPresets().filter((p) => p.id !== id);
  try {
    localStorage.setItem(CAMERA_PRESETS_KEY, JSON.stringify(next));
  } catch {}
  return next;
}