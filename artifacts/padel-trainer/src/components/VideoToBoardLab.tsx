import React, { useState, useRef, useEffect, useMemo, useCallback } from "react";
import { Capacitor } from "@capacitor/core";
import { Share } from "@capacitor/share";
import {
  BOARD_V_WIDTH,
  BOARD_V_HEIGHT,
  PlaybookDraggableItem,
  ReplayContext,
  upsertPlaybookEntry,
  createSharedReplayLink,
  extractReplayContext,
} from "../lib/playbook";
import { WIDE_GAP_THRESHOLD, DEPTH_GAP_THRESHOLD } from "../lib/tacticsMath";
import {
  Point2D,
  CourtPoints6,
  CameraPreset,
  DEFAULT_COURT_POINTS_6,
  computeSplitCalibration,
  projectVideoToBoard,
  applyHomography,
  estimateNetPostsFromCorners,
  autoDetectBlueCourtPoints,
  clampToBoard,
  loadCameraPresets,
  saveCameraPreset,
  deleteCameraPreset,
} from "../lib/homography";
import {
  AudioSensitivity,
  EstimatedShotType,
  AudioHitCandidate,
  detectAudioHitCandidates,
  findLastServeBeforeTime,
  buildIntervalFallbackTimestamps,
} from "../lib/videoAudioAnalyzer";
import {
  PlayerId,
  TeamSide,
  AnalyzedVideoFrame,
  createDefaultBoardPositions,
  buildBoardItems,
  getBallPositionForHitter,
  trackFramePlayers,
  verifyHitAndPickHitter,
  refineRallyBallAndShots,
  generateVideoTacticsReport,
  buildSavedPlayFromVideoAnalysis,
} from "../lib/videoTacticsReport";

interface VideoToBoardLabProps {
  userId?: string | null;
  maxPlaybookSlots?: number;
  onClose: () => void;
  onSavedAndOpenStudio: (playId: string) => void;
  onSavedAndOpenPlaybookReplay?: (replay: {
  title: string;
  context: ReplayContext;
  sourcePlayId?: string;
  isExternalShare?: boolean;
}) => void;
}

type EditTarget = "ball" | PlayerId;

const POINT_LABELS_6 = [
  "1: B-Links (oben)",
  "2: B-Rechts (oben)",
  "3: Netz Rechts",
  "4: A-Rechts (unten)",
  "5: A-Links (unten)",
  "6: Netz Links",
];

const MEDIAPIPE_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm";
const EFFICIENTDET_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/latest/efficientdet_lite0.tflite";

function formatTime(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, "0")}:${rem.toFixed(1).padStart(4, "0")}`;
}

function seekVideo(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve) => {
    const clamped = Math.max(0, Math.min(video.duration || timeSec, timeSec));
    if (Math.abs(video.currentTime - clamped) < 0.02 && video.readyState >= 2) {
      resolve();
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      video.removeEventListener("seeked", onSeeked);
      clearTimeout(timer);
      resolve();
    };
    const onSeeked = () => finish();
    const timer = window.setTimeout(finish, 2000);

    video.addEventListener("seeked", onSeeked, { once: true });
    video.currentTime = clamped;
  });
}

function extractPositionsFromItems(
  items: PlaybookDraggableItem[]
): Record<PlayerId, Point2D> {
  const fallback = createDefaultBoardPositions();
  const get = (id: PlayerId): Point2D => {
    const found = items.find((i) => i.id === id);
    return found ? { x: found.x, y: found.y } : fallback[id];
  };
  return {
    a1: get("a1"),
    a2: get("a2"),
    b1: get("b1"),
    b2: get("b2"),
  };
}

export default function VideoToBoardLab({
  userId,
  maxPlaybookSlots = 50,
  onClose,
  onSavedAndOpenStudio,
  onSavedAndOpenPlaybookReplay,
}: VideoToBoardLabProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const miniSvgRef = useRef<SVGSVGElement | null>(null);
  const detectorRef = useRef<any>(null);
  const videoUrlRef = useRef<string | null>(null);
  const hasAutoDetectedRef = useRef<boolean>(false);

  // Video & Transport
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoDuration, setVideoDuration] = useState<number>(0);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [isVideoPlaying, setIsVideoPlaying] = useState<boolean>(false);
  const [codecWarning, setCodecWarning] = useState<string | null>(null);

  // Clip-Einstellungen, Aufschlag-Merker & Hallen-Filter
  const [clipStart, setClipStart] = useState<number>(0);
  const [clipEnd, setClipEnd] = useState<number>(12);
  const [rememberedServeSec, setRememberedServeSec] = useState<number | null>(
    null
  );
  const [serveDetectBanner, setServeDetectBanner] = useState<string>("");
  const [audioSensitivity, setAudioSensitivity] =
    useState<AudioSensitivity>("hall");
  const [strictHallFilter, setStrictHallFilter] = useState<boolean>(true);
  const [playTitle, setPlayTitle] = useState<string>("Video-Analyse Ballwechsel");

  // 6-Punkte-Kalibrierung & Kamera-Presets
  const [presets, setPresets] = useState<CameraPreset[]>(() =>
    loadCameraPresets()
  );
  const [activePresetId, setActivePresetId] = useState<string | null>(() => {
    const loaded = loadCameraPresets();
    return loaded[0]?.id ?? null;
  });
  const [presetNameInput, setPresetNameInput] = useState<string>("");
  const [points6, setPoints6] = useState<CourtPoints6>(() => {
    const loaded = loadCameraPresets();
    return loaded[0]?.points ?? DEFAULT_COURT_POINTS_6;
  });
  const [activePointIdx, setActivePointIdx] = useState<number>(0);
  const [showCalibrationEditor, setShowCalibrationEditor] = useState<boolean>(
    () => loadCameraPresets().length === 0
  );
  const [calibrationStatus, setCalibrationStatus] = useState<string>("");

  // Analyse-Pipeline & Ergebnis
  const [phase, setPhase] = useState<"setup" | "scanning" | "review">("setup");
  const [scanStatus, setScanStatus] = useState<string>("");
  const [scanProgress, setScanProgress] = useState<number>(0);
  const [analysisModeInfo, setAnalysisModeInfo] = useState<string>("");
  const [rejectedNoisePeaks, setRejectedNoisePeaks] = useState<number>(0);
  const [isCapturingMoment, setIsCapturingMoment] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [saveToast, setSaveToast] = useState<string | null>(null);

  // Direktes Teilen des gesamten Punktes als 3D-Replay-Challenge
  const [isSharingLink, setIsSharingLink] = useState<boolean>(false);
  const [sharedPointUrl, setSharedPointUrl] = useState<string | null>(null);

  // Review & Live-Report
  const [frames, setFrames] = useState<AnalyzedVideoFrame[]>([]);
  const [selectedFrameIdx, setSelectedFrameIdx] = useState<number>(0);
  const [editTarget, setEditTarget] = useState<EditTarget>("ball");

  useEffect(() => {
    videoUrlRef.current = videoUrl;
  }, [videoUrl]);

  useEffect(() => {
    return () => {
      if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);
      if (detectorRef.current?.close) {
        try {
          detectorRef.current.close();
        } catch {}
      }
    };
  }, []);

  const calibration = useMemo(
    () => computeSplitCalibration(points6),
    [points6]
  );

  // Live-Taktik-Report: aktualisiert sich sofort bei jeder Korrektur im Review
  const report = useMemo(
    () => generateVideoTacticsReport(frames, rejectedNoisePeaks),
    [frames, rejectedNoisePeaks]
  );

  const projectedLines = useMemo(() => {
    if (!calibration) return null;
    const netX = BOARD_V_WIDTH / 2;
    const offsetX = 10 + (BOARD_V_WIDTH - 20) * 0.15;
    const mapA = (x: number, y: number) =>
      applyHomography(calibration.invTeamA, { x, y });
    const mapB = (x: number, y: number) =>
      applyHomography(calibration.invTeamB, { x, y });

    return {
      net: [points6[5], points6[2]],
      srvA: [mapA(offsetX, 10), mapA(offsetX, BOARD_V_HEIGHT - 10)],
      srvB: [
        mapB(BOARD_V_WIDTH - offsetX, 10),
        mapB(BOARD_V_WIDTH - offsetX, BOARD_V_HEIGHT - 10),
      ],
      centerA: [
        mapA(offsetX, BOARD_V_HEIGHT / 2),
        mapA(netX, BOARD_V_HEIGHT / 2),
      ],
      centerB: [
        mapB(netX, BOARD_V_HEIGHT / 2),
        mapB(BOARD_V_WIDTH - offsetX, BOARD_V_HEIGHT / 2),
      ],
    };
  }, [calibration, points6]);

  const handleVideoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);

    const nextUrl = URL.createObjectURL(file);
    hasAutoDetectedRef.current = false;
    setVideoFile(file);
    setVideoUrl(nextUrl);
    setFrames([]);
    setRejectedNoisePeaks(0);
    setAnalysisModeInfo("");
    setRememberedServeSec(null);
    setServeDetectBanner("");
    setSharedPointUrl(null);
    setPhase("setup");
    setErrorMsg(null);
    setSaveToast(null);
    setCodecWarning(null);
    setCalibrationStatus("");
    setIsVideoPlaying(false);
    setCurrentTime(0);

    const baseName = file.name.replace(/\.[^/.]+$/, "").slice(0, 32);
    if (baseName) setPlayTitle(`Video: ${baseName}`);
  };

  const handleVideoLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    const dur = Math.max(0.5, Number(v.duration) || 0);
    setVideoDuration(dur);
    setClipStart(0);
    setClipEnd(Number(Math.min(dur, 14).toFixed(1)));
    setCurrentTime(0);

    if (v.videoWidth === 0 || v.videoHeight === 0) {
      setCodecWarning(
        "Hinweis: Videobild bleibt schwarz (häufig 10-Bit HEVC von GoPro/DJI in Chrome). Teste die Datei in Edge/iOS oder nimm in H.264 (8-Bit) auf."
      );
    } else {
      setCodecWarning(null);
    }

    seekVideo(v, Math.min(0.25, dur * 0.05));
  };

  // Automatischer Blau-Rasen-Vorschlag beim Laden (wenn kein Preset aktiv ist)
  const handleVideoLoadedData = () => {
    const v = videoRef.current;
    if (!v || hasAutoDetectedRef.current) return;
    hasAutoDetectedRef.current = true;

    if (activePresetId) {
      const preset = presets.find((p) => p.id === activePresetId);
      if (preset) {
        setCalibrationStatus(`Kamera-Preset „${preset.name}“ geladen (0 Klicks).`);
        return;
      }
    }

    const detected = autoDetectBlueCourtPoints(v);
    if (detected) {
      setPoints6(detected);
      setCalibrationStatus(
        "Blauer Court automatisch erkannt — kurz prüfen oder direkt 1-Klick-Analyse starten."
      );
    }
  };

  const runBlueCourtAutoDetect = () => {
    const v = videoRef.current;
    if (!v) return;
    const detected = autoDetectBlueCourtPoints(v);
    if (detected) {
      setPoints6(detected);
      setActivePresetId(null);
      setCalibrationStatus("Blauer Court neu erkannt und Netzpfosten geschätzt.");
    } else {
      setCalibrationStatus(
        "Kein klarer blauer Kunstrasen gefunden — bitte die 6 Punkte kurz antippen."
      );
      setShowCalibrationEditor(true);
    }
  };

  // Kamera-Presets
  const handleSelectPreset = (preset: CameraPreset) => {
    setActivePresetId(preset.id);
    setPoints6(preset.points);
    setShowCalibrationEditor(false);
    setCalibrationStatus(`Preset „${preset.name}“ aktiv.`);
  };

  const handleSavePreset = () => {
    const name = presetNameInput.trim() || `Stammcourt ${presets.length + 1}`;
    const updated = saveCameraPreset(name, points6);
    setPresets(updated);
    setActivePresetId(updated[0]?.id ?? null);
    setPresetNameInput("");
    setShowCalibrationEditor(false);
    setCalibrationStatus(
      `Preset „${name}“ gespeichert — beim nächsten Clip dieser Halle sind 0 Klicks nötig.`
    );
  };

  const handleDeletePreset = (id: string) => {
    const updated = deleteCameraPreset(id);
    setPresets(updated);
    if (activePresetId === id) {
      setActivePresetId(null);
    }
  };

  // Video-Transport
  const togglePlayPause = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const jumpTime = (deltaSec: number) => {
    const v = videoRef.current;
    if (!v) return;
    if (!v.paused) v.pause();
    const target = Math.max(0, Math.min(videoDuration, v.currentTime + deltaSec));
    v.currentTime = target;
    setCurrentTime(target);
  };

  const handleScrub = (nextSec: number) => {
    const v = videoRef.current;
    if (!v) return;
    if (!v.paused) v.pause();
    v.currentTime = nextSec;
    setCurrentTime(nextSec);
  };

  const handleSetStartHere = () => {
    const t = Number(currentTime.toFixed(1));
    setClipStart(t);
    if (clipEnd <= t + 0.5) {
      setClipEnd(Number(Math.min(videoDuration, t + 10).toFixed(1)));
    }
  };

  const handleSetEndHere = () => {
    const t = Number(currentTime.toFixed(1));
    setClipEnd(t);
    if (clipStart >= t - 0.5) {
      setClipStart(Number(Math.max(0, t - 10).toFixed(1)));
    }
  };

  const handleRememberServeHere = () => {
    const t = Number(Math.max(0, currentTime - 0.6).toFixed(1));
    setRememberedServeSec(t);
    setClipStart(t);
    setServeDetectBanner(
      `Aufschlag manuell gemerkt bei ${formatTime(t)} — nach dem Punkt einfach „1-Klick Punkt“ drücken.`
    );
  };

  const handleCalibrationClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!showCalibrationEditor) return;
    const box = overlayRef.current?.getBoundingClientRect();
    if (!box || box.width === 0 || box.height === 0) return;

    const nx = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - box.top) / box.height));

    setActivePresetId(null);
    setPoints6((prev) => {
      const next = [...prev] as CourtPoints6;
      next[activePointIdx] = { x: nx, y: ny };
      return next;
    });
    setActivePointIdx((prev) => (prev + 1) % 6);
  };

  // Lädt MediaPipe ObjectDetector einmalig on-demand
  const ensureDetector = useCallback(async () => {
    if (detectorRef.current) return detectorRef.current;
    setScanStatus("Lade MediaPipe KI-Modell (ca. 7 MB, einmalig)...");
    const visionModule = await import("@mediapipe/tasks-vision");
    const vision = await visionModule.FilesetResolver.forVisionTasks(
      MEDIAPIPE_WASM_URL
    );
    const detector = await visionModule.ObjectDetector.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath: EFFICIENTDET_MODEL_URL,
      },
      runningMode: "IMAGE",
      scoreThreshold: 0.25,
      maxResults: 10,
      categoryAllowlist: ["person"],
    });
    detectorRef.current = detector;
    return detector;
  }, []);

  // =========================================================================
  // GEMEINSAME ANALYSE-PIPELINE (AUDIO-KANDIDATEN ODER INTERVALL + MEDIAPIPE)
  // =========================================================================
  const executeAnalysisRange = useCallback(
    async (params: {
      startSec: number;
      endSec: number;
      precomputedAudioHits?: AudioHitCandidate[] | null;
      overrideBanner?: string;
    }) => {
      const video = videoRef.current;
      if (!video || !videoFile || !calibration) {
        setErrorMsg("Bitte zuerst ein Video laden und die Court-Kalibrierung prüfen.");
        return;
      }
      if (video.videoWidth === 0) {
        setErrorMsg("Videobild kann nicht gelesen werden (Codec prüfen).");
        return;
      }

      if (!video.paused) video.pause();
      const start = Math.max(0, Math.min(params.startSec, videoDuration));
      const end = Math.max(start + 0.6, Math.min(params.endSec, videoDuration));

      setClipStart(Number(start.toFixed(1)));
      setClipEnd(Number(end.toFixed(1)));
      setErrorMsg(null);
      setSaveToast(null);
      setSharedPointUrl(null);
      if (params.overrideBanner !== undefined) {
        setServeDetectBanner(params.overrideBanner);
      }
      setPhase("scanning");
      setScanProgress(8);

      try {
        let usedAudio = false;
        let fallbackReason: string | undefined;
        let audioHits: AudioHitCandidate[] = [];

        if (params.precomputedAudioHits && params.precomputedAudioHits.length >= 2) {
          audioHits = params.precomputedAudioHits;
          usedAudio = true;
        } else {
          setScanStatus(
            "Analysiere Tonspur nach Padelschlägen (Bandpass + Hallen-Filter)..."
          );
          const audioRes = await detectAudioHitCandidates(videoFile, {
            clipStart: start,
            clipEnd: end,
            sensitivity: audioSensitivity,
            maxHits: 24,
          });
          if (!audioRes.usedFallback) {
            audioHits = audioRes.hits;
            usedAudio = true;
          } else {
            fallbackReason = audioRes.fallbackReason;
          }
        }

        const candidates: Array<{
          timeSec: number;
          confidence: number;
          estimatedShot: EstimatedShotType;
          fromAudio: boolean;
        }> = usedAudio
          ? audioHits.map((h) => ({
              timeSec: h.timeSec,
              confidence: h.confidence,
              estimatedShot: h.estimatedShot,
              fromAudio: true,
            }))
          : buildIntervalFallbackTimestamps(start, end, 0.85, 18).map((ts) => ({
              timeSec: ts,
              confidence: 0.5,
              estimatedShot: "arrow_ball",
              fromAudio: false,
            }));

        const fallbackHintMap: Record<string, string> = {
          file_too_large:
            "Datei über 180 MB (GoPro-Schutz): Intervall-Scan + Bewegungsanalyse genutzt.",
          no_audio_track: "Kein Ton im Video: Intervall-Scan + Bewegungsanalyse genutzt.",
          decode_failed: "Audio-Codec nicht decodierbar: Intervall-Scan genutzt.",
          too_few_hits:
            "Zu wenige eindeutige Audio-Schläge: Intervall-Scan als Sicherheitsnetz genutzt.",
        };

        setScanProgress(16);
        const detector = await ensureDetector();

        const canvas = document.createElement("canvas");
        const maxW = 640;
        const scale = Math.min(1, maxW / (video.videoWidth || 640));
        canvas.width = Math.max(160, Math.round((video.videoWidth || 640) * scale));
        canvas.height = Math.max(90, Math.round((video.videoHeight || 360) * scale));
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("Canvas-Kontext nicht verfügbar.");

        const acceptedFrames: AnalyzedVideoFrame[] = [];
        const fallbackBuffer: AnalyzedVideoFrame[] = [];
        let prevPositions = createDefaultBoardPositions();
        let lastHitterTeam: TeamSide | null = null;
        let rejectedCount = 0;

        for (let i = 0; i < candidates.length; i++) {
          const cand = candidates[i];
          setScanStatus(
            cand.fromAudio
              ? `Prüfe Schlag ${i + 1} / ${candidates.length} (${formatTime(cand.timeSec)})...`
              : `Analysiere Szene ${i + 1} / ${candidates.length} (${formatTime(cand.timeSec)})...`
          );
          setScanProgress(
            Math.min(95, 18 + Math.round(((i + 0.5) / candidates.length) * 77))
          );

          // A) Kurz vor dem Schlag für Bewegungs-Delta
          let beforeData: ImageData | null = null;
          if (cand.timeSec >= 0.12) {
            await seekVideo(video, Math.max(0, cand.timeSec - 0.12));
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            beforeData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          }

          // B) Exakter Schlag-Moment -> MediaPipe Personen-Erkennung + Snapshot
          await seekVideo(video, cand.timeSec);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const detectionResult = detector.detect(canvas);
          const snapshotUrl = canvas.toDataURL("image/jpeg", 0.72);

          const tracked = trackFramePlayers(
            detectionResult?.detections || [],
            canvas.width,
            canvas.height,
            calibration,
            prevPositions,
            acceptedFrames.length === 0 && fallbackBuffer.length === 0
          );

          // C) Kurz nach dem Schlag für Bewegungs-Delta
          let afterData: ImageData | null = null;
          if (cand.timeSec + 0.1 <= videoDuration) {
            await seekVideo(video, Math.min(videoDuration, cand.timeSec + 0.1));
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            afterData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          }

          // D) Visueller Hallen-Gegenbeweis & automatische Schläger-Zuweisung
          const verification = verifyHitAndPickHitter({
            beforeFrame: beforeData,
            afterFrame: afterData,
            boxes: tracked.boxes,
            audioConfidence: cand.confidence,
            lastHitterTeam,
            strictHallFilter: cand.fromAudio && strictHallFilter,
          });

          const hitterId = verification.bestHitterId;
          const ballPos = getBallPositionForHitter(hitterId, tracked.positions);
          const items = buildBoardItems(tracked.positions, ballPos);

          const frameObj: AnalyzedVideoFrame = {
            id: `vframe-${i}-${Date.now()}`,
            timeSec: cand.timeSec,
            snapshotUrl,
            items,
            hitterId,
            shotType: cand.estimatedShot,
            detectedCount: tracked.detectedCount,
            audioConfidence: cand.confidence,
            motionScore: verification.bestMotionScore,
            verifiedByMotion: verification.reason === "strong_motion",
          };

          fallbackBuffer.push(frameObj);
          prevPositions = tracked.positions;

          if (cand.fromAudio && !verification.isLikelyOnCourtHit) {
            rejectedCount++;
            continue;
          }

          acceptedFrames.push(frameObj);
          lastHitterTeam = hitterId.startsWith("a") ? "A" : "B";

          await new Promise((r) => setTimeout(r, 8));
        }

        const finalRawFrames =
          acceptedFrames.length >= 2 ? acceptedFrames : fallbackBuffer;

        const refined = refineRallyBallAndShots(finalRawFrames);
        setFrames(refined);
        setRejectedNoisePeaks(acceptedFrames.length >= 2 ? rejectedCount : 0);

        if (usedAudio) {
          setAnalysisModeInfo(
            acceptedFrames.length >= 2
              ? `Hybrid-Analyse: ${refined.length} Schläge bestätigt${
                  rejectedCount > 0
                    ? ` (${rejectedCount} Nebenplatz-Geräusche ausgefiltert)`
                    : ""
                }`
              : `Alle ${refined.length} Audio-Kandidaten übernommen (Bewegungs-Filter war zu streng).`
          );
        } else {
          setAnalysisModeInfo(
            fallbackHintMap[fallbackReason || "too_few_hits"] ||
              "Intervall-Analyse abgeschlossen."
          );
        }

        const initialReport = generateVideoTacticsReport(
          refined,
          acceptedFrames.length >= 2 ? rejectedCount : 0
        );
        setSelectedFrameIdx(initialReport.criticalFrameIndex);
        setScanProgress(100);
        setPhase("review");
      } catch (err: any) {
        console.error("VideoToBoardLab Auto-Analyse Fehler:", err);
        setErrorMsg(
          `Analyse fehlgeschlagen: ${err?.message || "MediaPipe konnte nicht geladen werden."}`
        );
        setPhase("setup");
      }
    },
    [
      videoFile,
      calibration,
      videoDuration,
      audioSensitivity,
      strictHallFilter,
      ensureDetector,
    ]
  );

  // =========================================================================
  // 1-KLICK-BUTTON: RÜCKWÄRTS DEN LETZTEN AUFSCHLAG FINDEN → KOMPLETTER PUNKT
  // =========================================================================
  const runServeToPointOneClick = async () => {
    const video = videoRef.current;
    if (!video || !videoFile || !calibration) {
      setErrorMsg("Bitte zuerst ein Video laden und die Court-Kalibrierung prüfen.");
      return;
    }

    if (!video.paused) video.pause();

    const pointEnd =
      video.currentTime >= 1.5
        ? Number(video.currentTime.toFixed(2))
        : Number(Math.min(videoDuration, Math.max(clipEnd, 8)).toFixed(2));

    // 1. Falls der Nutzer den Aufschlag manuell gemerkt hat und er vor dem Punktende liegt:
    if (
      rememberedServeSec !== null &&
      rememberedServeSec < pointEnd - 0.8 &&
      pointEnd - rememberedServeSec <= 75
    ) {
      const banner = `Gemerktes Aufschlag-Fenster genutzt: ${formatTime(
        rememberedServeSec
      )} → ${formatTime(pointEnd)} (${(pointEnd - rememberedServeSec).toFixed(1)}s)`;
      await executeAnalysisRange({
        startSec: rememberedServeSec,
        endSec: pointEnd,
        overrideBanner: banner,
      });
      return;
    }

    // 2. Automatische Rückwärts-Suche nach dem letzten Aufschlag vor `pointEnd`
    setErrorMsg(null);
    setPhase("scanning");
    setScanProgress(4);
    setScanStatus(
      `Suche letzten Aufschlag rückwärts ab ${formatTime(pointEnd)}...`
    );

    const serveLookup = await findLastServeBeforeTime(videoFile, pointEnd, {
      sensitivity: audioSensitivity,
      maxLookbackSec: 55,
      minPauseBeforeServeSec: 2.6,
      leadInSec: 1.0,
      fallbackDurationSec: 16,
    });

    let banner = "";
    if (serveLookup.found && !serveLookup.usedFallback) {
      const pauseText =
        serveLookup.pauseGapBeforeServeSec !== null
          ? ` (${serveLookup.pauseGapBeforeServeSec.toFixed(1)}s Pause davor)`
          : "";
      banner = `Aufschlag automatisch erkannt bei ${formatTime(
        serveLookup.serveTimeSec
      )}${pauseText} → Punktende ${formatTime(serveLookup.clipEndSec)}`;
    } else if (serveLookup.fallbackReason === "file_too_large") {
      banner = `Datei über 180 MB: letzte 16s analysiert (${formatTime(
        serveLookup.clipStartSec
      )} → ${formatTime(
        serveLookup.clipEndSec
      )}). Tipp: Bei GoPro-Dateien kurz „Aufschlag merken“ nutzen.`;
    } else {
      banner = `Kein eindeutiger Aufschlag im Hallen-Lärm erkannt — letzte ${Math.round(
        serveLookup.clipEndSec - serveLookup.clipStartSec
      )}s analysiert (${formatTime(serveLookup.clipStartSec)} → ${formatTime(
        serveLookup.clipEndSec
      )}).`;
    }

    await executeAnalysisRange({
      startSec: serveLookup.clipStartSec,
      endSec: serveLookup.clipEndSec,
      precomputedAudioHits:
        serveLookup.found && serveLookup.detectedRallyHits.length >= 2
          ? serveLookup.detectedRallyHits
          : null,
      overrideBanner: banner,
    });
  };

  // Startzeit im Review schnell um ±2s verschieben und direkt neu analysieren
  const handleShiftServeStart = async (deltaSec: number) => {
    const nextStart = Number(
      Math.max(0, Math.min(clipEnd - 1.0, clipStart + deltaSec)).toFixed(1)
    );
    await executeAnalysisRange({
      startSec: nextStart,
      endSec: clipEnd,
      overrideBanner: `Aufschlag-Start nachjustiert: ${formatTime(
        nextStart
      )} → ${formatTime(clipEnd)}`,
    });
  };

  // =========================================================================
  // MANUELLER GOPRO-MODUS: EINZELNEN SCHLAG-MOMENT AN AKTUELLER ZEIT ERFASSEN
  // =========================================================================
  const handleCaptureMoment = async () => {
    const video = videoRef.current;
    if (!video || !calibration) {
      setErrorMsg("Bitte zuerst ein Video laden und die Court-Kalibrierung prüfen.");
      return;
    }
    if (video.videoWidth === 0) {
      setErrorMsg("Videobild kann nicht gelesen werden (Codec prüfen).");
      return;
    }

    if (!video.paused) video.pause();
    setErrorMsg(null);
    setIsCapturingMoment(true);

    try {
      const detector = await ensureDetector();

      const canvas = document.createElement("canvas");
      const maxW = 640;
      const scale = Math.min(1, maxW / (video.videoWidth || 640));
      canvas.width = Math.max(160, Math.round((video.videoWidth || 640) * scale));
      canvas.height = Math.max(90, Math.round((video.videoHeight || 360) * scale));
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("Canvas-Kontext nicht verfügbar.");

      const ts = Number(video.currentTime.toFixed(2));

      let beforeData: ImageData | null = null;
      if (ts >= 0.12) {
        await seekVideo(video, Math.max(0, ts - 0.12));
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        beforeData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      }

      await seekVideo(video, ts);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const detectionResult = detector.detect(canvas);
      const snapshotUrl = canvas.toDataURL("image/jpeg", 0.72);

      const priorFrames = frames.filter((f) => f.timeSec < ts - 0.12);
      const prevFrame = priorFrames[priorFrames.length - 1];
      const prevPositions = prevFrame
        ? extractPositionsFromItems(prevFrame.items)
        : createDefaultBoardPositions();
      const lastTeam: TeamSide | null = prevFrame
        ? prevFrame.hitterId.startsWith("a")
          ? "A"
          : "B"
        : null;

      const tracked = trackFramePlayers(
        detectionResult?.detections || [],
        canvas.width,
        canvas.height,
        calibration,
        prevPositions,
        frames.length === 0
      );

      let afterData: ImageData | null = null;
      if (ts + 0.1 <= videoDuration) {
        await seekVideo(video, Math.min(videoDuration, ts + 0.1));
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        afterData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      }
      await seekVideo(video, ts);

      const verification = verifyHitAndPickHitter({
        beforeFrame: beforeData,
        afterFrame: afterData,
        boxes: tracked.boxes,
        audioConfidence: 0.9,
        lastHitterTeam: lastTeam,
        strictHallFilter: false,
      });

      const hitterId = verification.bestHitterId;
      const ballPos = getBallPositionForHitter(hitterId, tracked.positions);
      const items = buildBoardItems(tracked.positions, ballPos);

      const captured: AnalyzedVideoFrame = {
        id: `vframe-${Math.round(ts * 100)}-${Date.now()}`,
        timeSec: ts,
        snapshotUrl,
        items,
        hitterId,
        shotType: "arrow_ball",
        detectedCount: tracked.detectedCount,
        audioConfidence: 1,
        motionScore: verification.bestMotionScore,
        verifiedByMotion: true,
      };

      setFrames((prev) => {
        const deduped = prev.filter((f) => Math.abs(f.timeSec - ts) > 0.15);
        const sorted = [...deduped, captured]
          .sort((a, b) => a.timeSec - b.timeSec)
          .slice(0, 30);
        return refineRallyBallAndShots(sorted);
      });
      setAnalysisModeInfo("Manueller GoPro-Modus: ausgewählte Schlag-Momente.");
      setScanStatus("");
    } catch (err: any) {
      console.error("Moment-Erfassung fehlgeschlagen:", err);
      setErrorMsg(
        `Moment konnte nicht erfasst werden: ${err?.message || "MediaPipe-Fehler"}`
      );
    } finally {
      setIsCapturingMoment(false);
    }
  };

  // =========================================================================
  // REVIEW-FEINSCHLIFF (SCHLÄGER, BALL, SPIELER, SCHLAGART)
  // =========================================================================
  const updateTargetInSelectedFrame = useCallback(
    (boardPt: Point2D) => {
      const clamped = clampToBoard(boardPt);
      setFrames((prev) =>
        prev.map((frame, idx) => {
          if (idx !== selectedFrameIdx) return frame;
          return {
            ...frame,
            items: frame.items.map((item) => {
              if (item.id !== editTarget) return item;
              let nextX = clamped.x;
              if (item.id.startsWith("a")) {
                nextX = Math.min(BOARD_V_WIDTH / 2 - 15, nextX);
              } else if (item.id.startsWith("b") && item.id !== "ball") {
                nextX = Math.max(BOARD_V_WIDTH / 2 + 15, nextX);
              }
              return { ...item, x: Math.round(nextX), y: Math.round(clamped.y) };
            }),
          };
        })
      );
    },
    [selectedFrameIdx, editTarget]
  );

  const handleAssignHitterInFrame = (newHitter: PlayerId) => {
    setFrames((prev) =>
      prev.map((frame, idx) => {
        if (idx !== selectedFrameIdx) return frame;
        const pos = extractPositionsFromItems(frame.items);
        const newBall = getBallPositionForHitter(newHitter, pos);
        return {
          ...frame,
          hitterId: newHitter,
          items: buildBoardItems(pos, newBall),
        };
      })
    );
  };

  const handleSnapshotClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!calibration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const normPt: Point2D = {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
    const boardPt = projectVideoToBoard(calibration, normPt);
    updateTargetInSelectedFrame(boardPt);
  };

  const handleMiniBoardClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const svg = miniSvgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const vX = ((e.clientX - rect.left) / rect.width) * 420 - 20;
    const vY = ((e.clientY - rect.top) / rect.height) * 800 - 20;
    updateTargetInSelectedFrame({
      x: BOARD_V_WIDTH - vY,
      y: vX,
    });
  };

  const handleDeleteFrame = (idxToRemove: number) => {
    setFrames((prev) => {
      const next = prev.filter((_, i) => i !== idxToRemove);
      setSelectedFrameIdx((cur) => Math.max(0, Math.min(cur, next.length - 1)));
      if (next.length === 0) setPhase("setup");
      return next;
    });
  };

  // =========================================================================
  // SPEICHERN INS PLAYBOOK → DIREKT STUDIO + ANALYSE ODER 3D-REPLAY STARTEN
  // =========================================================================
  const persistAnalyzedPlay = (target: "studio" | "playbook_replay") => {
    if (frames.length === 0) return;

    const savedPlay = buildSavedPlayFromVideoAnalysis(playTitle, frames, report);
    const fullRallyCtx = extractReplayContext({
      ...savedPlay,
      replayContext: undefined,
    });
    const entryToSave = {
      ...savedPlay,
      replayContext: fullRallyCtx,
    };

    const res = upsertPlaybookEntry(userId, entryToSave, maxPlaybookSlots);
    if (!res.saved) {
      setErrorMsg(
        "Playbook-Limit erreicht — bitte erst einen alten Eintrag im Playbook löschen."
      );
      return;
    }

    window.dispatchEvent(new Event("tacpadel-playbook-updated"));

    if (target === "studio") {
      try {
        sessionStorage.setItem("tacpadel_open_play_id", entryToSave.id);
        sessionStorage.setItem("tacpadel_open_board_mode", "studio");
        sessionStorage.setItem("tacpadel_open_show_tactics", "1");
      } catch {}
      onSavedAndOpenStudio(entryToSave.id);
    } else {
      onSavedAndOpenPlaybookReplay?.({
  title: entryToSave.title,
  context: fullRallyCtx,
  sourcePlayId: entryToSave.id,
  isExternalShare: false,
});
    }
  };

  const handleShareFullPointChallenge = async () => {
    if (frames.length === 0 || isSharingLink) return;
    setIsSharingLink(true);
    setErrorMsg(null);

    try {
      const savedPlay = buildSavedPlayFromVideoAnalysis(playTitle, frames, report);
      const fullRallyCtx = extractReplayContext({
        ...savedPlay,
        replayContext: undefined,
      });

      const baseUrl = Capacitor.isNativePlatform()
        ? "https://tac-padel-api-server.vercel.app/"
        : `${window.location.origin}${window.location.pathname}`;

      const { url } = await createSharedReplayLink({
        title: savedPlay.title,
        context: fullRallyCtx,
        userId,
        baseUrl,
      });

      setSharedPointUrl(url);

      const shareText = `Schau dir unseren Padel-Ballwechsel „${savedPlay.title}“ vom Aufschlag bis zum Punkt in 3D an:`;

      if (Capacitor.isNativePlatform()) {
        await Share.share({
          title: savedPlay.title,
          text: shareText,
          url,
          dialogTitle: "Punkt teilen",
        });
      } else if (typeof navigator !== "undefined" && navigator.share) {
        try {
          await navigator.share({
            title: savedPlay.title,
            text: shareText,
            url,
          });
        } catch (shareErr: any) {
          if (shareErr?.name !== "AbortError") {
            await navigator.clipboard?.writeText(url).catch(() => {});
          }
        }
      } else if (typeof navigator !== "undefined" && navigator.clipboard) {
        await navigator.clipboard.writeText(url).catch(() => {});
      }

      setSaveToast("3D-Replay-Link für den kompletten Punkt erstellt & bereit zum Teilen!");
      setTimeout(() => setSaveToast(null), 4000);
    } catch (err: any) {
      if (err?.name !== "AbortError") {
        setErrorMsg(
          `Teilen fehlgeschlagen: ${err?.message || "Link konnte nicht erstellt werden."}`
        );
      }
    } finally {
      setIsSharingLink(false);
    }
  };

  const activeFrame = frames[selectedFrameIdx] || null;
  const nextFrame = frames[selectedFrameIdx + 1] || null;
  const netX = BOARD_V_WIDTH / 2;
  const offsetX = 10 + (BOARD_V_WIDTH - 20) * 0.15;

  const activeA1 = activeFrame?.items.find((i) => i.id === "a1");
  const activeA2 = activeFrame?.items.find((i) => i.id === "a2");
  const activeB1 = activeFrame?.items.find((i) => i.id === "b1");
  const activeB2 = activeFrame?.items.find((i) => i.id === "b2");
  const activeBall = activeFrame?.items.find((i) => i.id === "ball");
  const nextBall = nextFrame?.items.find((i) => i.id === "ball");

  const isTeamASplit =
    activeA1 && activeA2
      ? Math.hypot(activeA1.x - activeA2.x, activeA1.y - activeA2.y) >
          WIDE_GAP_THRESHOLD ||
        Math.abs(activeA1.x - activeA2.x) > DEPTH_GAP_THRESHOLD
      : false;

  const isTeamBSplit =
    activeB1 && activeB2
      ? Math.hypot(activeB1.x - activeB2.x, activeB1.y - activeB2.y) >
          WIDE_GAP_THRESHOLD ||
        Math.abs(activeB1.x - activeB2.x) > DEPTH_GAP_THRESHOLD
      : false;

  const scoreColorClass =
    report.score >= 80
      ? "text-emerald-300 border-emerald-500/50 bg-emerald-950/50"
      : report.score >= 60
      ? "text-amber-300 border-amber-500/50 bg-amber-950/50"
      : "text-red-300 border-red-500/50 bg-red-950/50";

  return (
    <div className="fixed inset-0 z-[290] bg-black/92 backdrop-blur-md overflow-y-auto p-3 sm:p-6 flex justify-center items-start">
      <div className="w-full max-w-5xl bg-[#040914] border border-cyan-500/40 rounded-2xl shadow-[0_0_50px_rgba(6,182,212,0.22)] p-4 sm:p-6 flex flex-col gap-4 my-4">
        {/* KOPFZEILE */}
        <div className="flex items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <span className="text-[9px] font-black uppercase tracking-widest text-pink-400 block">
              ADMIN LAB • AUFSCHLAG-RÜCKBLICK + MEDIAPIPE + 3D-REPLAY-EXPORT
            </span>
            <h2 className="text-lg font-black text-white tracking-wide">
              Video → TacticsBoard KI-Analyse
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-xl bg-slate-900 border border-slate-700 text-slate-300 hover:text-white font-black"
          >
            ✕
          </button>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-xl bg-red-950/50 border border-red-500/50 text-red-200 text-xs font-bold">
            {errorMsg}
          </div>
        )}

        {codecWarning && (
          <div className="p-3 rounded-xl bg-amber-950/50 border border-amber-500/50 text-amber-200 text-xs font-bold">
            {codecWarning}
          </div>
        )}

        {saveToast && (
          <div className="p-3 rounded-xl bg-emerald-950/50 border border-emerald-500/50 text-emerald-200 text-xs font-bold">
            {saveToast}
          </div>
        )}

        {/* ============================================================= */}
        {/* PHASE 1: VIDEO LADEN, PRESET/KALIBRIERUNG & 1-KLICK-ANALYSE   */}
        {/* ============================================================= */}
        {phase !== "review" && (
          <div className="flex flex-col gap-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="flex flex-col gap-1.5 bg-[#050b18] border border-dashed border-cyan-500/50 rounded-xl p-3.5 cursor-pointer hover:border-cyan-400 transition-colors">
                <span className="text-[10px] font-black uppercase tracking-widest text-cyan-300">
                  1. Padel-Video wählen (Handy, GoPro oder DJI)
                </span>
                <span className="text-[11px] text-slate-400">
                  Bleibt 100 % auf deinem Gerät — einfach abspielen &amp; nach einem guten Punkt den 1-Klick-Button drücken
                </span>
                <input
                  type="file"
                  accept="video/*"
                  onChange={handleVideoUpload}
                  className="text-xs text-slate-300 mt-1"
                />
              </label>

              <div className="flex flex-col gap-2 bg-[#050b18] border border-slate-800 rounded-xl p-3.5">
                <span className="text-[10px] font-black uppercase tracking-widest text-cyan-300">
                  Titel &amp; Hallen-Schutz
                </span>
                <input
                  type="text"
                  value={playTitle}
                  onChange={(e) => setPlayTitle(e.target.value)}
                  className="bg-[#030611] border border-slate-700 rounded-lg px-3 py-1.5 text-xs font-bold text-white outline-none focus:border-cyan-400"
                />
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-bold">
                  <div className="flex items-center gap-1">
                    <span className="text-slate-400 mr-1">Akustik:</span>
                    {(
                      [
                        { id: "quiet", label: "Ruhig" },
                        { id: "hall", label: "Halle" },
                        { id: "loud", label: "Sehr laut" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setAudioSensitivity(opt.id)}
                        className={`px-2 py-1 rounded border ${
                          audioSensitivity === opt.id
                            ? "bg-cyan-600/30 border-cyan-400 text-cyan-200"
                            : "bg-slate-900 border-slate-700 text-slate-400"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>

                  <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={strictHallFilter}
                      onChange={(e) => setStrictHallFilter(e.target.checked)}
                      className="rounded accent-cyan-400"
                    />
                    <span>Nebenplatz-Filter</span>
                  </label>
                </div>
              </div>
            </div>

            {videoUrl && (
              <>
                {/* KAMERA-PRESETS & KALIBRIERUNGS-LEISTE */}
                <div className="bg-[#050b18] border border-slate-800 rounded-xl p-3 flex flex-col gap-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[10px] font-black uppercase tracking-widest text-amber-300 mr-1">
                        Court-Kalibrierung:
                      </span>
                      {presets.map((preset) => (
                        <div
                          key={preset.id}
                          className={`flex items-center rounded-lg border text-[10px] font-bold ${
                            activePresetId === preset.id
                              ? "bg-emerald-950/60 border-emerald-400 text-emerald-200"
                              : "bg-slate-900 border-slate-700 text-slate-300"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => handleSelectPreset(preset)}
                            className="px-2 py-1 hover:text-white"
                          >
                            {preset.name}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeletePreset(preset.id)}
                            className="px-1.5 py-1 text-slate-500 hover:text-red-400 border-l border-slate-700/70"
                            title="Preset löschen"
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={runBlueCourtAutoDetect}
                        className="px-2.5 py-1 rounded-lg bg-cyan-950/60 hover:bg-cyan-800 border border-cyan-500/50 text-cyan-200 text-[10px] font-black"
                      >
                        Auto-Blau erkennen
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setShowCalibrationEditor((prev) => !prev)
                        }
                        className={`px-2.5 py-1 rounded-lg border text-[10px] font-black ${
                          showCalibrationEditor
                            ? "bg-amber-500/25 border-amber-400 text-amber-200"
                            : "bg-slate-900 border-slate-700 text-slate-300 hover:text-white"
                        }`}
                      >
                        {showCalibrationEditor
                          ? "6 Punkte fertig"
                          : "6 Punkte feinjustieren"}
                      </button>
                    </div>
                  </div>

                  {calibrationStatus && (
                    <p className="text-[11px] font-semibold text-cyan-300">
                      {calibrationStatus}
                    </p>
                  )}

                  {showCalibrationEditor && (
                    <div className="flex flex-col gap-2 pt-2 border-t border-slate-800/80">
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
                        {POINT_LABELS_6.map((lbl, idx) => {
                          const isNetPoint = idx === 2 || idx === 5;
                          return (
                            <button
                              key={lbl}
                              type="button"
                              onClick={() => setActivePointIdx(idx)}
                              className={`px-2 py-1.5 rounded-lg text-[10px] font-black border text-left transition-all ${
                                activePointIdx === idx
                                  ? "bg-amber-500/25 border-amber-400 text-amber-200"
                                  : isNetPoint
                                  ? "bg-yellow-950/25 border-yellow-500/40 text-yellow-200"
                                  : "bg-slate-900 border-slate-800 text-slate-400 hover:text-white"
                              }`}
                            >
                              {lbl}
                            </button>
                          );
                        })}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setPoints6((prev) =>
                              estimateNetPostsFromCorners(prev)
                            )
                          }
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] font-bold text-cyan-300"
                        >
                          Netz aus 4 Ecken schätzen
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setPoints6(DEFAULT_COURT_POINTS_6);
                            setActivePointIdx(0);
                            setActivePresetId(null);
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[10px] font-bold text-slate-400"
                        >
                          Reset
                        </button>

                        <div className="flex items-center gap-1.5 ml-auto">
                          <input
                            type="text"
                            value={presetNameInput}
                            onChange={(e) => setPresetNameInput(e.target.value)}
                            placeholder="z. B. Stammcourt Halle 2"
                            className="bg-[#030611] border border-slate-700 rounded-lg px-2.5 py-1 text-[11px] font-bold text-white outline-none focus:border-emerald-400 w-44"
                          />
                          <button
                            type="button"
                            onClick={handleSavePreset}
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-600/25 hover:bg-emerald-600 border border-emerald-500/50 text-emerald-200 hover:text-white text-[10px] font-black"
                          >
                            Als Preset sichern
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* VIDEO-VORSCHAU + LIVE-HOMOGRAPHIE-OVERLAY */}
                <div className="relative w-full bg-black rounded-xl overflow-hidden border border-slate-800 flex justify-center">
                  <div
                    ref={overlayRef}
                    onClick={handleCalibrationClick}
                    className={`relative inline-block max-h-[46vh] select-none ${
                      showCalibrationEditor ? "cursor-crosshair" : "cursor-default"
                    }`}
                  >
                    <video
                      ref={videoRef}
                      src={videoUrl}
                      controls={!showCalibrationEditor}
                      muted
                      playsInline
                      preload="auto"
                      onLoadedMetadata={handleVideoLoadedMetadata}
                      onLoadedData={handleVideoLoadedData}
                      onPlay={() => setIsVideoPlaying(true)}
                      onPause={() => setIsVideoPlaying(false)}
                      onTimeUpdate={() => {
                        if (videoRef.current) {
                          setCurrentTime(videoRef.current.currentTime);
                        }
                      }}
                      className="block max-h-[46vh] w-auto object-contain"
                    />

                    <svg
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      className="absolute inset-0 w-full h-full pointer-events-none"
                    >
                      <polygon
                        points={[points6[0], points6[1], points6[2], points6[5]]
                          .map((c) => `${c.x * 100},${c.y * 100}`)
                          .join(" ")}
                        fill="rgba(250, 204, 21, 0.08)"
                        stroke="#facc15"
                        strokeWidth="0.4"
                      />
                      <polygon
                        points={[points6[5], points6[2], points6[3], points6[4]]
                          .map((c) => `${c.x * 100},${c.y * 100}`)
                          .join(" ")}
                        fill="rgba(6, 182, 212, 0.10)"
                        stroke="#22d3ee"
                        strokeWidth="0.5"
                      />

                      {projectedLines && (
                        <>
                          <line
                            x1={projectedLines.net[0].x * 100}
                            y1={projectedLines.net[0].y * 100}
                            x2={projectedLines.net[1].x * 100}
                            y2={projectedLines.net[1].y * 100}
                            stroke="#facc15"
                            strokeWidth="0.75"
                            strokeDasharray="2 1"
                          />
                          <line
                            x1={projectedLines.srvA[0].x * 100}
                            y1={projectedLines.srvA[0].y * 100}
                            x2={projectedLines.srvA[1].x * 100}
                            y2={projectedLines.srvA[1].y * 100}
                            stroke="rgba(255,255,255,0.65)"
                            strokeWidth="0.35"
                          />
                          <line
                            x1={projectedLines.srvB[0].x * 100}
                            y1={projectedLines.srvB[0].y * 100}
                            x2={projectedLines.srvB[1].x * 100}
                            y2={projectedLines.srvB[1].y * 100}
                            stroke="rgba(255,255,255,0.65)"
                            strokeWidth="0.35"
                          />
                          <line
                            x1={projectedLines.centerA[0].x * 100}
                            y1={projectedLines.centerA[0].y * 100}
                            x2={projectedLines.centerA[1].x * 100}
                            y2={projectedLines.centerA[1].y * 100}
                            stroke="rgba(255,255,255,0.45)"
                            strokeWidth="0.3"
                          />
                          <line
                            x1={projectedLines.centerB[0].x * 100}
                            y1={projectedLines.centerB[0].y * 100}
                            x2={projectedLines.centerB[1].x * 100}
                            y2={projectedLines.centerB[1].y * 100}
                            stroke="rgba(255,255,255,0.45)"
                            strokeWidth="0.3"
                          />
                        </>
                      )}

                      {showCalibrationEditor &&
                        points6.map((c, idx) => {
                          const isNet = idx === 2 || idx === 5;
                          const isActive = activePointIdx === idx;
                          return (
                            <g key={idx}>
                              <circle
                                cx={c.x * 100}
                                cy={c.y * 100}
                                r={isActive ? 2.4 : 1.7}
                                fill={
                                  isActive
                                    ? "#f59e0b"
                                    : isNet
                                    ? "#eab308"
                                    : "#06b6d4"
                                }
                                stroke="#ffffff"
                                strokeWidth="0.45"
                              />
                              <text
                                x={c.x * 100 + 2.1}
                                y={c.y * 100 + 1}
                                fill="#ffffff"
                                fontSize="3.1"
                                fontWeight="bold"
                              >
                                {idx + 1}
                              </text>
                            </g>
                          );
                        })}
                    </svg>
                  </div>
                </div>

                {/* VIDEO-TRANSPORTLEISTE + AUFSCHLAG-MERKER */}
                {videoDuration > 0 && (
                  <div className="bg-[#050b18] border border-slate-800 rounded-xl p-3 flex flex-col gap-2.5">
                    <div className="flex items-center gap-3">
                      <span className="text-[11px] font-mono font-bold text-cyan-300 shrink-0">
                        {formatTime(currentTime)}
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={videoDuration}
                        step={0.05}
                        value={currentTime}
                        onChange={(e) => handleScrub(Number(e.target.value))}
                        className="w-full accent-cyan-400 cursor-pointer"
                      />
                      <span className="text-[11px] font-mono font-bold text-slate-400 shrink-0">
                        {formatTime(videoDuration)}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={togglePlayPause}
                          className="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-[11px] font-black uppercase tracking-wider"
                        >
                          {isVideoPlaying ? "Pause" : "Play"}
                        </button>
                        {([-5, -1, -0.2, 0.2, 1, 5] as const).map((delta) => (
                          <button
                            key={delta}
                            type="button"
                            onClick={() => jumpTime(delta)}
                            className="px-2 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[10px] font-bold text-slate-200"
                          >
                            {delta > 0 ? `+${delta}s` : `${delta}s`}
                          </button>
                        ))}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={handleRememberServeHere}
                          className={`px-2.5 py-1.5 rounded-lg border text-[10px] font-black transition-all ${
                            rememberedServeSec !== null
                              ? "bg-amber-500/25 border-amber-400 text-amber-200"
                              : "bg-slate-900 hover:bg-slate-800 border-amber-500/40 text-amber-300"
                          }`}
                        >
                          {rememberedServeSec !== null
                            ? `Aufschlag: ${formatTime(rememberedServeSec)}`
                            : "Aufschlag merken"}
                        </button>
                        {rememberedServeSec !== null && (
                          <button
                            type="button"
                            onClick={() => {
                              setRememberedServeSec(null);
                              setServeDetectBanner("");
                            }}
                            className="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-slate-400 hover:text-red-300 text-[10px] font-black"
                            title="Gemerkten Aufschlag löschen (wieder automatisch suchen)"
                          >
                            ✕
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleSetStartHere}
                          className="px-2.5 py-1.5 rounded-lg bg-indigo-950/60 hover:bg-indigo-800 border border-indigo-500/50 text-indigo-200 text-[10px] font-black"
                        >
                          Start: {formatTime(clipStart)}
                        </button>
                        <button
                          type="button"
                          onClick={handleSetEndHere}
                          className="px-2.5 py-1.5 rounded-lg bg-indigo-950/60 hover:bg-indigo-800 border border-indigo-500/50 text-indigo-200 text-[10px] font-black"
                        >
                          Ende: {formatTime(clipEnd)}
                        </button>
                      </div>
                    </div>

                    {serveDetectBanner && (
                      <p className="text-[11px] font-semibold text-amber-300">
                        {serveDetectBanner}
                      </p>
                    )}
                  </div>
                )}

                {/* HAUPT-AKTIONEN: 1-KLICK AUFSCHLAG→PUNKT + MANUELLER BEREICH / MOMENT */}
                {phase === "scanning" ? (
                  <div className="bg-[#050b18] border border-cyan-500/40 rounded-xl p-4 flex flex-col gap-2">
                    <div className="flex justify-between text-xs font-bold text-cyan-300">
                      <span>{scanStatus}</span>
                      <span>{scanProgress}%</span>
                    </div>
                    <div className="w-full h-2.5 bg-slate-900 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-cyan-500 via-emerald-400 to-pink-500 transition-all"
                        style={{ width: `${scanProgress}%` }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={runServeToPointOneClick}
                      disabled={!calibration || isCapturingMoment}
                      className="w-full py-4 px-5 rounded-xl bg-gradient-to-r from-amber-500 via-pink-600 to-purple-600 hover:from-amber-400 hover:via-pink-500 hover:to-purple-500 disabled:opacity-40 text-white font-black text-xs sm:text-sm uppercase tracking-widest shadow-[0_0_28px_rgba(236,72,153,0.38)] transition-all"
                    >
                      {rememberedServeSec !== null &&
                      rememberedServeSec < currentTime - 0.8
                        ? `⚡ Punkt ab gemerktem Aufschlag (${formatTime(
                            rememberedServeSec
                          )} → ${formatTime(currentTime)}) →`
                        : `⚡ Punkt ab letztem Aufschlag (1-Klick bis ${formatTime(
                            currentTime >= 1.5 ? currentTime : clipEnd
                          )}) →`}
                    </button>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          executeAnalysisRange({
                            startSec: clipStart,
                            endSec: clipEnd,
                            overrideBanner: `Gewählter Ausschnitt: ${formatTime(
                              clipStart
                            )} → ${formatTime(clipEnd)}`,
                          })
                        }
                        disabled={!calibration || isCapturingMoment}
                        className="py-3 px-4 rounded-xl bg-cyan-950/60 hover:bg-cyan-800 border border-cyan-500/40 disabled:opacity-40 text-cyan-200 hover:text-white font-black text-[11px] uppercase tracking-wider transition-all"
                      >
                        Ausschnitt analysieren ({formatTime(clipStart)} –{" "}
                        {formatTime(clipEnd)})
                      </button>

                      <button
                        type="button"
                        onClick={handleCaptureMoment}
                        disabled={!calibration || isCapturingMoment}
                        className="py-3 px-4 rounded-xl bg-emerald-950/50 hover:bg-emerald-700 border border-emerald-500/50 disabled:opacity-40 text-emerald-200 hover:text-white font-black text-[11px] uppercase tracking-wider transition-all"
                      >
                        {isCapturingMoment
                          ? "Scanne Bild..."
                          : `+ Einzelmoment erfassen (${formatTime(currentTime)})`}
                      </button>
                    </div>
                  </div>
                )}

                {/* GESAMMELTE MOMENTE IM MANUELLEN GOPRO-MODUS */}
                {frames.length > 0 && phase === "setup" && (
                  <div className="bg-[#050b18] border border-emerald-500/40 rounded-xl p-3 flex flex-col gap-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[10px] font-black uppercase tracking-widest text-emerald-300">
                        Erfasste Momente ({frames.length}/30)
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setFrames([])}
                          className="text-[10px] font-bold text-slate-400 hover:text-red-300"
                        >
                          Leeren
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedFrameIdx(report.criticalFrameIndex);
                            setPhase("review");
                          }}
                          className="px-3.5 py-1.5 rounded-lg bg-pink-600 hover:bg-pink-500 text-white text-[10px] font-black uppercase tracking-wider"
                        >
                          Zum Taktik-Report ({frames.length}) →
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {frames.map((f, idx) => (
                        <div
                          key={f.id}
                          className="flex items-center gap-1.5 bg-slate-900 border border-slate-700 rounded-lg px-2 py-1 text-[10px] font-bold text-slate-200"
                        >
                          <button
                            type="button"
                            onClick={() => handleScrub(f.timeSec)}
                            className="hover:text-cyan-300"
                          >
                            #{idx + 1} • {formatTime(f.timeSec)} ({f.hitterId.toUpperCase()})
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteFrame(idx)}
                            className="text-red-400 hover:text-red-300 font-black pl-1"
                          >
                            ✕
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ============================================================= */}
        {/* PHASE 2: WOAH-TAKTIK-REPORT, LIVE-VORSCHAU & WEITERLEITUNG    */}
        {/* ============================================================= */}
        {phase === "review" && activeFrame && (
          <div className="flex flex-col gap-4">
            {/* AUFSCHLAG-FENSTER & SCHNELLE ±2s NACHJUSTIERUNG */}
            {serveDetectBanner && (
              <div className="bg-amber-950/30 border border-amber-500/40 rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-amber-200">
                  {serveDetectBanner}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleShiftServeStart(-2)}
                    className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-amber-500/40 text-amber-200 text-[10px] font-black"
                  >
                    Start -2s
                  </button>
                  <button
                    type="button"
                    onClick={() => handleShiftServeStart(2)}
                    className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-amber-500/40 text-amber-200 text-[10px] font-black"
                  >
                    Start +2s
                  </button>
                </div>
              </div>
            )}

            {/* 1. AUTOMATISCHER TAKTIK-REPORT */}
            <div className="bg-gradient-to-br from-[#061124] via-[#050b18] to-[#0f0820] border border-cyan-500/40 rounded-2xl p-4 flex flex-col gap-3 shadow-[0_0_30px_rgba(6,182,212,0.14)]">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div
                    className={`w-14 h-14 rounded-2xl border-2 flex flex-col items-center justify-center shrink-0 ${scoreColorClass}`}
                  >
                    <span className="text-lg font-black leading-none">
                      {report.score}
                    </span>
                    <span className="text-[8px] font-black uppercase tracking-wider opacity-80">
                      Score
                    </span>
                  </div>
                  <div>
                    <span className="text-[9px] font-black uppercase tracking-widest text-cyan-400 block">
                      {analysisModeInfo || "Automatische Match-Auswertung"}
                    </span>
                    <h3 className="text-base font-black text-white">
                      {report.headline}
                    </h3>
                    <p className="text-xs text-slate-300 leading-snug mt-0.5">
                      {report.summary}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setPhase("setup")}
                  className="px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 text-[10px] font-black uppercase tracking-wider shrink-0"
                >
                  ← Zurück zum Video
                </button>
              </div>

              {/* 4 KPI-Kacheln */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <div className="bg-[#030611]/90 border border-slate-800 rounded-xl p-2.5">
                  <span className="text-[9px] font-bold uppercase text-slate-400 block">
                    Erkannte Schläge
                  </span>
                  <span className="text-sm font-black text-white">
                    {report.totalShots}
                    {report.rejectedNoisePeaks > 0 && (
                      <span className="text-[10px] font-bold text-emerald-400 ml-1.5">
                        (-{report.rejectedNoisePeaks} Hall)
                      </span>
                    )}
                  </span>
                </div>
                <div className="bg-[#030611]/90 border border-slate-800 rounded-xl p-2.5">
                  <span className="text-[9px] font-bold uppercase text-slate-400 block">
                    Ø Gummiband Team A
                  </span>
                  <span className="text-sm font-black text-cyan-300">
                    {report.avgTeamAGapMeters} m
                  </span>
                </div>
                <div className="bg-[#030611]/90 border border-slate-800 rounded-xl p-2.5">
                  <span className="text-[9px] font-bold uppercase text-slate-400 block">
                    Größte Lücke
                  </span>
                  <span className="text-sm font-black text-amber-300">
                    {report.maxTeamAGapMeters} m
                  </span>
                </div>
                <div className="bg-[#030611]/90 border border-slate-800 rounded-xl p-2.5">
                  <span className="text-[9px] font-bold uppercase text-slate-400 block">
                    Netzpräsenz Team A
                  </span>
                  <span className="text-sm font-black text-emerald-300">
                    {report.netControlPercentA} %
                  </span>
                </div>
              </div>

              {/* Klickbare Taktik-Diagnosen */}
              {report.issues.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-[9px] font-black uppercase tracking-widest text-slate-400">
                    Taktik-Momente (antippen zum direkten Anspringen):
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {report.issues.slice(0, 4).map((iss, idx) => {
                      const isSelected = selectedFrameIdx === iss.frameIndex;
                      const badgeCls =
                        iss.severity === "critical"
                          ? "border-red-500/50 bg-red-950/35 text-red-200"
                          : iss.severity === "warning"
                          ? "border-amber-500/50 bg-amber-950/35 text-amber-200"
                          : "border-emerald-500/50 bg-emerald-950/35 text-emerald-200";
                      return (
                        <button
                          key={`${iss.frameIndex}-${idx}`}
                          type="button"
                          onClick={() => setSelectedFrameIdx(iss.frameIndex)}
                          className={`text-left p-2.5 rounded-xl border transition-all ${badgeCls} ${
                            isSelected ? "ring-2 ring-cyan-400" : "hover:brightness-110"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-black">
                              {iss.title}
                            </span>
                            <span className="text-[9px] font-black uppercase px-1.5 py-0.5 rounded bg-black/40">
                              Schritt #{iss.frameIndex + 1}
                            </span>
                          </div>
                          <p className="text-[10px] opacity-90 mt-1 leading-snug">
                            {iss.recommendation}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* 2. SCHRITT-TIMELINE */}
            <div className="flex flex-wrap items-center gap-1.5 bg-[#050b18] p-2.5 rounded-xl border border-slate-800">
              {frames.map((f, idx) => {
                const isCritical = report.issues.some(
                  (iss) =>
                    iss.frameIndex === idx && iss.severity === "critical"
                );
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setSelectedFrameIdx(idx)}
                    className={`relative px-2.5 py-1.5 rounded-lg text-[10px] font-black border transition-all ${
                      selectedFrameIdx === idx
                        ? "bg-cyan-500 text-black border-cyan-300"
                        : "bg-slate-900 text-slate-300 border-slate-700 hover:border-cyan-500/50"
                    }`}
                  >
                    {idx === 0 ? "Aufschlag" : `#${idx + 1}`}{" "}
                    {formatTime(f.timeSec)} • {f.hitterId.toUpperCase()}
                    {isCritical && (
                      <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-red-500 border border-[#050b18]" />
                    )}
                  </button>
                );
              })}
            </div>

            {/* 3. OPTIONALER SCHNELL-FEINSCHLIFF */}
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[#050b18] p-3 rounded-xl border border-slate-800">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-black uppercase text-slate-400">
                  Schläger:
                </span>
                {(["a1", "a2", "b1", "b2"] as PlayerId[]).map((pid) => (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => handleAssignHitterInFrame(pid)}
                    className={`px-2 py-1 rounded-lg text-[10px] font-black border ${
                      activeFrame.hitterId === pid
                        ? "bg-emerald-500/25 border-emerald-400 text-emerald-200"
                        : "bg-slate-900 border-slate-800 text-slate-400"
                    }`}
                  >
                    {pid.toUpperCase()}
                  </button>
                ))}

                <span className="text-[10px] font-black uppercase text-slate-400 ml-2">
                  Klick setzt:
                </span>
                {(
                  [
                    { id: "ball", label: "● Ball" },
                    { id: "a1", label: "A1" },
                    { id: "a2", label: "A2" },
                    { id: "b1", label: "B1" },
                    { id: "b2", label: "B2" },
                  ] as const
                ).map((btn) => (
                  <button
                    key={btn.id}
                    type="button"
                    onClick={() => setEditTarget(btn.id)}
                    className={`px-2 py-1 rounded-lg text-[10px] font-black border ${
                      editTarget === btn.id
                        ? "bg-cyan-500/25 border-cyan-400 text-cyan-200"
                        : "bg-slate-900 border-slate-800 text-slate-400"
                    }`}
                  >
                    {btn.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-bold text-slate-400">
                  Schlagart:
                </span>
                {(
                  [
                    { id: "arrow_ball", label: "Drive" },
                    { id: "arrow_lob", label: "Lob" },
                    { id: "arrow_glass", label: "Scheibe" },
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() =>
                      setFrames((prev) =>
                        prev.map((f, i) =>
                          i === selectedFrameIdx ? { ...f, shotType: st.id } : f
                        )
                      )
                    }
                    className={`px-2 py-1 rounded text-[10px] font-black border ${
                      activeFrame.shotType === st.id
                        ? "bg-pink-500/25 border-pink-400 text-pink-200"
                        : "bg-slate-900 border-slate-800 text-slate-400"
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
                {frames.length > 1 && (
                  <button
                    type="button"
                    onClick={() => handleDeleteFrame(selectedFrameIdx)}
                    className="px-2 py-1 rounded bg-red-950/40 border border-red-500/40 text-red-300 text-[10px] font-black"
                    title="Diesen Schritt löschen"
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>

            {/* 4. SPLIT-ANSICHT: VIDEO-STANDBILD + LIVE-MINI-BOARD */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-center">
              <div className="flex flex-col gap-1.5">
                <span className="text-[10px] font-bold text-slate-400">
                  Standbild ({formatTime(activeFrame.timeSec)} •{" "}
                  {activeFrame.detectedCount} Spieler • Motion{" "}
                  {Math.round(activeFrame.motionScore * 100)} %) — optional per Klick korrigieren:
                </span>
                <div
                  onClick={handleSnapshotClick}
                  className="relative bg-black rounded-xl overflow-hidden border border-slate-700 cursor-crosshair"
                >
                  <img
                    src={activeFrame.snapshotUrl}
                    alt={`Frame ${selectedFrameIdx + 1}`}
                    className="w-full h-auto block select-none"
                    draggable={false}
                  />
                </div>
              </div>

              <div className="flex flex-col items-center gap-1.5">
                <span className="text-[10px] font-bold text-slate-400">
                  Live-TacticsBoard (Gummiband + Ball-Flug):
                </span>
                <svg
                  ref={miniSvgRef}
                  viewBox="-20 -20 420 800"
                  onClick={handleMiniBoardClick}
                  className="w-full max-w-[235px] h-auto rounded-xl border-2 border-cyan-500/40 bg-[#050505] cursor-crosshair"
                >
                  <g transform="matrix(0 -1 1 0 0 760)">
                    <rect
                      x={10}
                      y={10}
                      width={BOARD_V_WIDTH - 20}
                      height={BOARD_V_HEIGHT - 20}
                      fill="#1034A6"
                      stroke="#ffffff"
                      strokeWidth={3}
                    />
                    <line
                      x1={offsetX}
                      y1={10}
                      x2={offsetX}
                      y2={BOARD_V_HEIGHT - 10}
                      stroke="rgba(255,255,255,0.8)"
                      strokeWidth={2}
                    />
                    <line
                      x1={BOARD_V_WIDTH - offsetX}
                      y1={10}
                      x2={BOARD_V_WIDTH - offsetX}
                      y2={BOARD_V_HEIGHT - 10}
                      stroke="rgba(255,255,255,0.8)"
                      strokeWidth={2}
                    />
                    <line
                      x1={offsetX}
                      y1={BOARD_V_HEIGHT / 2}
                      x2={BOARD_V_WIDTH - offsetX}
                      y2={BOARD_V_HEIGHT / 2}
                      stroke="rgba(255,255,255,0.8)"
                      strokeWidth={2}
                    />
                    <line
                      x1={netX}
                      y1={10}
                      x2={netX}
                      y2={BOARD_V_HEIGHT - 10}
                      stroke="#ffffff"
                      strokeWidth={3}
                      strokeDasharray="6 4"
                    />

                    {/* Gummiband Team A & B */}
                    {activeA1 && activeA2 && (
                      <line
                        x1={activeA1.x}
                        y1={activeA1.y}
                        x2={activeA2.x}
                        y2={activeA2.y}
                        stroke={isTeamASplit ? "#ef4444" : "#22c55e"}
                        strokeWidth={5}
                      />
                    )}
                    {activeB1 && activeB2 && (
                      <line
                        x1={activeB1.x}
                        y1={activeB1.y}
                        x2={activeB2.x}
                        y2={activeB2.y}
                        stroke={isTeamBSplit ? "#ef4444" : "#22c55e"}
                        strokeWidth={5}
                      />
                    )}

                    {/* Nächster Ball-Flug */}
                    {activeBall && nextBall && (
                      <line
                        x1={activeBall.x}
                        y1={activeBall.y}
                        x2={nextBall.x}
                        y2={nextBall.y}
                        stroke={
                          activeFrame.shotType === "arrow_lob"
                            ? "#34d399"
                            : activeFrame.shotType === "arrow_glass"
                            ? "#c084fc"
                            : "#fbbf24"
                        }
                        strokeWidth={4}
                        strokeDasharray="8 5"
                      />
                    )}

                    {/* Spieler & Ball */}
                    {activeFrame.items.map((item) => (
                      <g key={item.id}>
                        <circle
                          cx={item.x}
                          cy={item.y}
                          r={item.isPlayer ? 17 : 11}
                          fill={item.color}
                          stroke={
                            editTarget === item.id
                              ? "#22d3ee"
                              : activeFrame.hitterId === item.id
                              ? "#34d399"
                              : "#ffffff"
                          }
                          strokeWidth={
                            editTarget === item.id ||
                            activeFrame.hitterId === item.id
                              ? 4
                              : 2
                          }
                        />
                        <text
                          x={item.x}
                          y={item.y}
                          transform={`rotate(90 ${item.x} ${item.y})`}
                          textAnchor="middle"
                          dominantBaseline="central"
                          fill={item.color === "#f1c40f" ? "#000" : "#fff"}
                          fontSize={item.isPlayer ? 12 : 11}
                          fontWeight="bold"
                        >
                          {item.label}
                        </text>
                      </g>
                    ))}
                  </g>
                </svg>
              </div>
            </div>

            {/* TEILBARER 3D-REPLAY-LINK (WENN ERSTELLT) */}
            {sharedPointUrl && (
              <div className="bg-emerald-950/35 border border-emerald-500/40 rounded-xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-mono text-emerald-200 truncate max-w-full sm:max-w-[70%]">
                  {sharedPointUrl}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(sharedPointUrl).catch(() => {});
                    setSaveToast("Link in die Zwischenablage kopiert!");
                    setTimeout(() => setSaveToast(null), 2200);
                  }}
                  className="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-black uppercase tracking-wider shrink-0"
                >
                  Link kopieren
                </button>
              </div>
            )}

            {/* 5. EXPORT- & WEITERLEITUNGS-AKTIONEN */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => persistAnalyzedPlay("studio")}
                className="py-3.5 px-4 rounded-xl bg-gradient-to-r from-pink-600 to-purple-600 hover:from-pink-500 hover:to-purple-500 text-white text-xs font-black uppercase tracking-wider shadow-[0_0_20px_rgba(236,72,153,0.35)] transition-all"
              >
                📋 Studio + Analyse öffnen
              </button>

              <button
                type="button"
                onClick={() => persistAnalyzedPlay("playbook_replay")}
                className="py-3.5 px-4 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white text-xs font-black uppercase tracking-wider shadow-[0_0_18px_rgba(6,182,212,0.35)] transition-all"
              >
                ▶ Playbook &amp; 3D-Replay
              </button>

              <button
                type="button"
                onClick={handleShareFullPointChallenge}
                disabled={isSharingLink}
                className="py-3.5 px-4 rounded-xl bg-emerald-950/50 hover:bg-emerald-700 border border-emerald-500/50 disabled:opacity-50 text-emerald-200 hover:text-white text-xs font-black uppercase tracking-wider transition-all"
              >
                {isSharingLink
                  ? "Erstelle Link..."
                  : "🔗 3D-Link teilen"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}