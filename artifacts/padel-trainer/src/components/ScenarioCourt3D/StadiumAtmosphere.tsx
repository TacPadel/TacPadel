import React, { useMemo, useRef, useEffect } from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber";

// =========================================================================
// ZENTRALE ATMOSPHÄREN-STEUERUNG (Hier einfach testen, drehen & an/aus schalten)
// =========================================================================
export const ATMOSPHERE_CONFIG = {
  /** Ferner Hallen-Dunst: startet erst HINTER Court & LED-Wand (~34,5 m) */
  fog: {
    enabled: true,
    color: "#040d26",
    near: 36,
    far: 92,
  },

  /** Tiefblauer Premier-Padel-Hallenhorizont statt reinem Schwarz im Hintergrund */
  arenaBackdrop: {
    enabled: true,
    baseColor: "#020614",
    glowColor: "#0d2b7a",
    intensity: 0.72, // 0.3 = sehr dezent, 1.0 = kräftiges Hallenblau
  },

  /** 4 weiche Scheinwerfer-Halos direkt an den Strahler-Köpfen */
  floodlights: {
    enabled: true,
    coreScale: 2.4,
    haloScale: 5.6,
    coreOpacity: 0.42,
    haloOpacity: 0.22,
    positions: [
      [-5.35, 6.15, -8.8],
      [5.35, 6.15, -8.8],
      [-5.35, 6.15, 8.8],
      [5.35, 6.15, 8.8],
    ] as [number, number, number][],
  },

  /** Dezente Kamera-Blitze auf den abgedunkelten Tribünen (Welle bei Punkt/Winner) */
  crowdFlashes: {
    enabled: true,
    count: 20,
    idleRate: 0.35, // Blitze pro Sekunde im normalen Spielverlauf
    size: 26,
  },

  /** Feine schwebende Lichtpartikel in der oberen Hallenluft (im Eco-Modus aus) */
  airMotes: {
    enabled: true,
    count: 65,
    opacity: 0.16,
    size: 9,
  },
};

export interface StadiumAtmosphereProps {
  /** Eco-Modus aus ScenarioCourt3D */
  lowQuality?: boolean;
  /** Löst bei Punktänderung eine kurze Kamera-Blitz-Welle im Publikum aus */
  playerScore?: number | string;
  aiScore?: number | string;
  /** Löst bei Winner ("perfect") eine zusätzliche Blitz-Welle aus */
  turnResult?: string | null;
  /** Im Taktik-Trainer ohne Zuschauer auf true setzen */
  hideCrowdFlashes?: boolean;
}

const NO_RAYCAST = () => null;

// Erzeugt eine weiche Radial-Textur für die Flutlicht-Halos (einmalig im Speicher)
function createRadialGlowTexture(innerRgba: string, midRgba: string, outerRgba: string) {
  if (typeof document === "undefined") return null;
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const half = size / 2;
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
  grad.addColorStop(0.0, innerRgba);
  grad.addColorStop(0.28, midRgba);
  grad.addColorStop(1.0, outerRgba);

  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

// --- 1. TIEFBLAUER HALLEN-HORIZONT (VERTIKALER VERLAUF + DEZENTE DECKEN-LICHTSTREIFEN) ---
const ArenaBlueBackdrop = React.memo(function ArenaBlueBackdrop() {
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
        toneMapped: true,
        uniforms: {
          uBaseColor: { value: new THREE.Color(ATMOSPHERE_CONFIG.arenaBackdrop.baseColor) },
          uGlowColor: { value: new THREE.Color(ATMOSPHERE_CONFIG.arenaBackdrop.glowColor) },
          uIntensity: { value: ATMOSPHERE_CONFIG.arenaBackdrop.intensity },
        },
        vertexShader: `
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          varying vec2 vUv;
          uniform vec3 uBaseColor;
          uniform vec3 uGlowColor;
          uniform float uIntensity;

          void main() {
            // Weiches blaues Band auf Höhe der oberen Hallenränge & Hallendecke
            float band = exp(-pow((vUv.y - 0.56) * 4.2, 2.0));
            // Dezente vertikale Hallenscheinwerfer-Schimmer entlang des Rings
            float rays = 0.78 + 0.22 * sin(vUv.x * 62.8318);
            float mixAmt = clamp(band * rays * uIntensity, 0.0, 0.9);
            vec3 col = mix(uBaseColor, uGlowColor, mixAmt);
            gl_FragColor = vec4(col, 1.0);
          }
        `,
      }),
    []
  );

  useEffect(() => {
    return () => {
      material.dispose();
    };
  }, [material]);

  return (
    <mesh position={[0, 10, 0]} material={material} raycast={NO_RAYCAST}>
      <cylinderGeometry args={[38, 38, 28, 36, 1, true]} />
    </mesh>
  );
});

// --- 2. KOMPAKTE FLUTLICHT-HALOS AN DEN 4 MASTEN ---
const FloodlightHalos = React.memo(function FloodlightHalos({
  lowQuality,
}: {
  lowQuality: boolean;
}) {
  const { coreTex, haloTex } = useMemo(
    () => ({
      coreTex: createRadialGlowTexture(
        "rgba(240, 249, 255, 1.0)",
        "rgba(186, 230, 253, 0.45)",
        "rgba(56, 189, 248, 0.0)"
      ),
      haloTex: createRadialGlowTexture(
        "rgba(96, 165, 250, 0.65)",
        "rgba(37, 99, 235, 0.22)",
        "rgba(15, 23, 42, 0.0)"
      ),
    }),
    []
  );

  useEffect(() => {
    return () => {
      coreTex?.dispose();
      haloTex?.dispose();
    };
  }, [coreTex, haloTex]);

  if (!coreTex || !haloTex) return null;

  const cfg = ATMOSPHERE_CONFIG.floodlights;
  const opacityMult = lowQuality ? 0.7 : 1.0;

  return (
    <group name="FloodlightHalos">
      {cfg.positions.map((pos, idx) => (
        <group key={`fl-halo-${idx}`} position={pos}>
          {/* Breiter, tiefblauer Hallen-Schimmer */}
          <sprite scale={[cfg.haloScale, cfg.haloScale, 1]} raycast={NO_RAYCAST}>
            <spriteMaterial
              map={haloTex}
              transparent
              opacity={cfg.haloOpacity * opacityMult}
              blending={THREE.AdditiveBlending}
              depthWrite={false}
              toneMapped={true}
            />
          </sprite>
          {/* Helles, kompaktes Scheinwerfer-Zentrum */}
          <sprite scale={[cfg.coreScale, cfg.coreScale, 1]} raycast={NO_RAYCAST}>
            <spriteMaterial
              map={coreTex}
              transparent
              opacity={cfg.coreOpacity * opacityMult}
              blending={THREE.AdditiveBlending}
              depthWrite={false}
              toneMapped={true}
            />
          </sprite>
        </group>
      ))}
    </group>
  );
});

// --- 3. DEZENTE KAMERA-BLITZE IM PUBLIKUM (1 DRAW-CALL) ---
function CrowdCameraFlashes({
  playerScore,
  aiScore,
  turnResult,
  lowQuality,
}: {
  playerScore?: number | string;
  aiScore?: number | string;
  turnResult?: string | null;
  lowQuality: boolean;
}) {
  const count = lowQuality
    ? Math.max(8, Math.floor(ATMOSPHERE_CONFIG.crowdFlashes.count * 0.5))
    : ATMOSPHERE_CONFIG.crowdFlashes.count;

  const burstTimerRef = useRef(0);
  const prevScoreRef = useRef(`${playerScore}-${aiScore}`);
  const prevResultRef = useRef(turnResult);

  // Blitz-Welle bei Punkt oder Winner auslösen
  useEffect(() => {
    const key = `${playerScore}-${aiScore}`;
    if (key !== prevScoreRef.current) {
      prevScoreRef.current = key;
      burstTimerRef.current = 1.6;
    }
  }, [playerScore, aiScore]);

  useEffect(() => {
    if (turnResult === "perfect" && prevResultRef.current !== "perfect") {
      burstTimerRef.current = 1.8;
    }
    prevResultRef.current = turnResult;
  }, [turnResult]);

  const { geometry, lifetimes, maxLifetimes } = useMemo(() => {
    const positions = new Float32Array(count * 3);
    const intensities = new Float32Array(count);
    const lts = new Float32Array(count);
    const maxLts = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      const stand = i % 3;
      const row = Math.random() * 4.2;
      const y = 0.25 + row * 0.32 + Math.random() * 0.25;

      let x = 0;
      let z = 0;
      if (stand === 0) {
        // Linke Tribüne
        x = -(11.8 + row * 0.6);
        z = -6.0 + Math.random() * 15.0;
      } else if (stand === 1) {
        // Rechte Tribüne
        x = 11.8 + row * 0.6;
        z = -6.0 + Math.random() * 15.0;
      } else {
        // Hintere Tribüne
        x = -8.0 + Math.random() * 15.5;
        z = 18.4 + row * 0.58;
      }

      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;
      intensities[i] = 0;
      lts[i] = -1;
      maxLts[i] = 0.16;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("aIntensity", new THREE.BufferAttribute(intensities, 1));
    return { geometry: geo, lifetimes: lts, maxLifetimes: maxLts };
  }, [count]);

  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        fog: false,
        toneMapped: true,
        uniforms: {
          uBaseSize: { value: ATMOSPHERE_CONFIG.crowdFlashes.size },
        },
        vertexShader: `
          attribute float aIntensity;
          varying float vIntensity;
          uniform float uBaseSize;
          void main() {
            vIntensity = aIntensity;
            vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
            float distScale = clamp(24.0 / max(8.0, -mvPosition.z), 0.45, 1.6);
            gl_PointSize = aIntensity > 0.01 ? uBaseSize * distScale * (0.65 + 0.5 * aIntensity) : 0.0;
            gl_Position = projectionMatrix * mvPosition;
          }
        `,
        fragmentShader: `
          varying float vIntensity;
          void main() {
            if (vIntensity <= 0.01) discard;
            vec2 uv = gl_PointCoord - 0.5;
            float d = length(uv);
            float core = exp(-d * 11.0);
            float glintX = exp(-abs(uv.y) * 26.0) * exp(-abs(uv.x) * 5.5);
            float glintY = exp(-abs(uv.x) * 26.0) * exp(-abs(uv.y) * 5.5);
            float alpha = clamp(core + (glintX + glintY) * 0.45, 0.0, 1.0) * vIntensity * 0.85;
            gl_FragColor = vec4(0.92, 0.96, 1.0, alpha);
          }
        `,
      }),
    []
  );

  useEffect(() => {
    return () => {
      geometry.dispose();
      material.dispose();
    };
  }, [geometry, material]);

  useFrame((_, delta) => {
    const safeDelta = Math.min(delta, 0.1);
    if (burstTimerRef.current > 0) {
      burstTimerRef.current = Math.max(0, burstTimerRef.current - safeDelta);
    }

    const attr = geometry.getAttribute("aIntensity") as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    const rate =
      burstTimerRef.current > 0
        ? ATMOSPHERE_CONFIG.crowdFlashes.idleRate * 9.5
        : ATMOSPHERE_CONFIG.crowdFlashes.idleRate;
    const triggerProb = (rate * safeDelta) / count;
    let dirty = false;

    for (let i = 0; i < count; i++) {
      if (lifetimes[i] >= 0) {
        lifetimes[i] += safeDelta;
        const p = lifetimes[i] / maxLifetimes[i];
        if (p >= 1) {
          lifetimes[i] = -1;
          arr[i] = 0;
        } else {
          // Schnelles Aufblitzen, weiches Ausklingen
          arr[i] = p < 0.2 ? p / 0.2 : Math.pow(1 - (p - 0.2) / 0.8, 2.2);
        }
        dirty = true;
      } else if (Math.random() < triggerProb) {
        lifetimes[i] = 0;
        maxLifetimes[i] = 0.13 + Math.random() * 0.1;
        arr[i] = 0.2;
        dirty = true;
      }
    }

    if (dirty) {
      attr.needsUpdate = true;
    }
  });

  return <points geometry={geometry} material={material} raycast={NO_RAYCAST} />;
}

// --- 4. FEINE LICHTPARTIKEL IN DER HALLENLUFT (IM ECO-MODUS AUS) ---
function ArenaAirMotes() {
  const count = ATMOSPHERE_CONFIG.airMotes.count;
  const pointsRef = useRef<THREE.Points>(null);

  const geometry = useMemo(() => {
    const positions = new Float32Array(count * 3);
    const phases = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 14.0;
      positions[i * 3 + 1] = 2.6 + Math.random() * 6.8;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 20.0;
      phases[i] = Math.random() * Math.PI * 2;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));
    return geo;
  }, [count]);

  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        fog: true,
        toneMapped: true,
        uniforms: {
          uTime: { value: 0 },
          uOpacity: { value: ATMOSPHERE_CONFIG.airMotes.opacity },
          uSize: { value: ATMOSPHERE_CONFIG.airMotes.size },
        },
        vertexShader: `
          attribute float aPhase;
          uniform float uTime;
          uniform float uSize;
          varying float vAlpha;

          void main() {
            vec3 p = position;
            p.x += sin(uTime * 0.25 + aPhase) * 0.35;
            p.y += cos(uTime * 0.18 + aPhase * 1.3) * 0.22;
            vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
            float distScale = clamp(20.0 / max(6.0, -mvPosition.z), 0.4, 1.5);
            gl_PointSize = uSize * distScale;
            vAlpha = 0.55 + 0.45 * sin(uTime * 0.7 + aPhase * 2.0);
            gl_Position = projectionMatrix * mvPosition;
          }
        `,
        fragmentShader: `
          uniform float uOpacity;
          varying float vAlpha;
          void main() {
            float d = length(gl_PointCoord - 0.5);
            float alpha = smoothstep(0.5, 0.08, d) * uOpacity * vAlpha;
            gl_FragColor = vec4(0.75, 0.88, 1.0, alpha);
          }
        `,
      }),
    []
  );

  useEffect(() => {
    return () => {
      geometry.dispose();
      material.dispose();
    };
  }, [geometry, material]);

  useFrame(({ clock }) => {
    material.uniforms.uTime.value = clock.getElapsedTime();
  });

  return <points ref={pointsRef} geometry={geometry} material={material} raycast={NO_RAYCAST} />;
}

// =========================================================================
// HAUPTKOMPONENTE: EINFACH ALS 1 ZEILE IN <Canvas> LEGEN
// =========================================================================
const StadiumAtmosphere = React.memo(function StadiumAtmosphere({
  lowQuality = false,
  playerScore,
  aiScore,
  turnResult,
  hideCrowdFlashes = false,
}: StadiumAtmosphereProps) {
  return (
    <group name="StadiumAtmosphere">
      {ATMOSPHERE_CONFIG.fog.enabled && (
        <fog
          attach="fog"
          args={[
            ATMOSPHERE_CONFIG.fog.color,
            ATMOSPHERE_CONFIG.fog.near,
            ATMOSPHERE_CONFIG.fog.far,
          ]}
        />
      )}

      {ATMOSPHERE_CONFIG.arenaBackdrop.enabled && <ArenaBlueBackdrop />}

      {ATMOSPHERE_CONFIG.floodlights.enabled && <FloodlightHalos lowQuality={lowQuality} />}

      {ATMOSPHERE_CONFIG.crowdFlashes.enabled && !hideCrowdFlashes && (
        <CrowdCameraFlashes
          playerScore={playerScore}
          aiScore={aiScore}
          turnResult={turnResult}
          lowQuality={lowQuality}
        />
      )}

      {ATMOSPHERE_CONFIG.airMotes.enabled && !lowQuality && <ArenaAirMotes />}
    </group>
  );
});

export default StadiumAtmosphere;