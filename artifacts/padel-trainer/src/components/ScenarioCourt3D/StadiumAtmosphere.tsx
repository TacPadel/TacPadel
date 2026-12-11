import React, { useMemo, useRef, useEffect } from "react";
import * as THREE from "three";
import { useFrame } from "@react-three/fiber";

// =========================================================================
// ZENTRALE ATMOSPHÄREN-STEUERUNG (Kein Schnee, reine Finals-Hallen-Optik)
// =========================================================================
export const ATMOSPHERE_CONFIG = {
  /** Ferner Hallen-Dunst: greift erst HINTER Court & LED-Wand */
  fog: {
    enabled: true,
    color: "#030b20",
    near: 38,
    far: 96,
  },

  /** Tiefblauer Hallen-Horizont statt flachem Schwarz an den Rändern */
  arenaBackdrop: {
    enabled: true,
    baseColor: "#020614",
    glowColor: "#0c2569",
    intensity: 0.65,
  },

  /** Feste Hallen-Deckenstrahler hoch oben an der Traverse (Broadcast-Optik) */
  overheadRig: {
    enabled: true,
    opacity: 0.52,
    flareWidth: 5.4,
    flareHeight: 1.5,
  },

  /** Langsame Event-Lichtstrahlen weit HINTER der LED-Wand (reagieren auf Punkte/Winner) */
  stadiumBeams: {
    enabled: true,
    baseOpacity: 0.085,
    celebrationOpacity: 0.17,
    swaySpeed: 0.35,
  },

  /** Sanfter blauer Licht-Überlauf des beleuchteten Courts auf den dunklen Hallenboden */
  courtFloorSpill: {
    enabled: true,
    color: "#1d4ed8",
    opacity: 0.22,
  },
};

export interface StadiumAtmosphereProps {
  lowQuality?: boolean;
  playerScore?: number | string;
  aiScore?: number | string;
  turnResult?: string | null;
  hideCrowdFlashes?: boolean;
}

const NO_RAYCAST = () => null;

// Erzeugt eine horizontale Broadcast-Scheinwerfer-Textur (wie echte Stadionkameras)
function createAnamorphicFlareTexture(coreColor: string, midColor: string, outerColor: string) {
  if (typeof document === "undefined") return null;
  const w = 256;
  const h = 128;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const cx = w / 2;
  const cy = h / 2;

  // Breiter, weicher horizontaler Lichtstreifen
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(1.0, 0.28);
  const streakGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, w * 0.48);
  streakGrad.addColorStop(0.0, coreColor);
  streakGrad.addColorStop(0.22, midColor);
  streakGrad.addColorStop(0.6, outerColor);
  streakGrad.addColorStop(1.0, "rgba(0,0,0,0)");
  ctx.fillStyle = streakGrad;
  ctx.fillRect(-w / 2, -w / 2, w, w);
  ctx.restore();

  // Kompakter heller Lampenkern in der Mitte
  const coreGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, h * 0.42);
  coreGrad.addColorStop(0.0, "rgba(255, 255, 255, 0.95)");
  coreGrad.addColorStop(0.28, midColor);
  coreGrad.addColorStop(1.0, "rgba(0,0,0,0)");
  ctx.fillStyle = coreGrad;
  ctx.fillRect(0, 0, w, h);

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

// --- 1. TIEFBLAUER HALLEN-HORIZONT ---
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
            float upperBand = exp(-pow((vUv.y - 0.58) * 4.4, 2.0));
            float mixAmt = clamp(upperBand * uIntensity, 0.0, 0.85);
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

// --- 2. FESTE STADION-DECKENTRAVERSE (PREMIER-PADEL-SCHEINWERFERKRANZ OBEN) ---
const OverheadStadiumRig = React.memo(function OverheadStadiumRig({
  lowQuality,
}: {
  lowQuality: boolean;
}) {
  const { blueFlare, cyanFlare } = useMemo(
    () => ({
      blueFlare: createAnamorphicFlareTexture(
        "rgba(224, 242, 254, 0.95)",
        "rgba(59, 130, 246, 0.55)",
        "rgba(29, 78, 216, 0.14)"
      ),
      cyanFlare: createAnamorphicFlareTexture(
        "rgba(236, 254, 255, 0.95)",
        "rgba(56, 189, 248, 0.5)",
        "rgba(14, 116, 144, 0.12)"
      ),
    }),
    []
  );

  useEffect(() => {
    return () => {
      blueFlare?.dispose();
      cyanFlare?.dispose();
    };
  }, [blueFlare, cyanFlare]);

  const lights = useMemo(() => {
    const items: { pos: [number, number, number]; variant: "blue" | "cyan"; scale: number }[] = [
      // Obere Traverse weit hinter der LED-Wand (links & rechts symmetrisch)
      { pos: [-11.5, 10.6, -15.2], variant: "blue", scale: 1.0 },
      { pos: [-7.8, 10.9, -15.5], variant: "cyan", scale: 1.1 },
      { pos: [-4.2, 11.1, -15.6], variant: "blue", scale: 0.95 },
      { pos: [4.2, 11.1, -15.6], variant: "blue", scale: 0.95 },
      { pos: [7.8, 10.9, -15.5], variant: "cyan", scale: 1.1 },
      { pos: [11.5, 10.6, -15.2], variant: "blue", scale: 1.0 },
      // Seitliche Hallen-Traversen hoch über den Tribünen
      { pos: [-16.2, 9.8, -6.5], variant: "blue", scale: 0.85 },
      { pos: [-16.2, 9.8, 2.5], variant: "blue", scale: 0.85 },
      { pos: [16.2, 9.8, -6.5], variant: "blue", scale: 0.85 },
      { pos: [16.2, 9.8, 2.5], variant: "blue", scale: 0.85 },
    ];
    return lowQuality ? items.slice(0, 6) : items;
  }, [lowQuality]);

  if (!blueFlare || !cyanFlare) return null;

  const cfg = ATMOSPHERE_CONFIG.overheadRig;

  return (
    <group name="OverheadStadiumRig">
      {lights.map((light, idx) => (
        <sprite
          key={`rig-${idx}`}
          position={light.pos}
          scale={[cfg.flareWidth * light.scale, cfg.flareHeight * light.scale, 1]}
          raycast={NO_RAYCAST}
        >
          <spriteMaterial
            map={light.variant === "cyan" ? cyanFlare : blueFlare}
            transparent
            opacity={cfg.opacity}
            blending={THREE.AdditiveBlending}
            depthWrite={false}
            toneMapped={true}
          />
        </sprite>
      ))}
    </group>
  );
});

// --- 3. LANGSAME EVENT-LICHTSÄULEN HINTER DER LED-WAND (KEINE KANTEN, KEIN COURT-OVERLAP) ---
function BackgroundStadiumBeams({
  playerScore,
  aiScore,
  turnResult,
}: {
  playerScore?: number | string;
  aiScore?: number | string;
  turnResult?: string | null;
}) {
  const beamRefs = useRef<(THREE.Mesh | null)[]>([]);
  const celebrateRef = useRef(0);
  const prevScoreRef = useRef(`${playerScore}-${aiScore}`);
  const prevResultRef = useRef(turnResult);

  useEffect(() => {
    const key = `${playerScore}-${aiScore}`;
    if (key !== prevScoreRef.current) {
      prevScoreRef.current = key;
      celebrateRef.current = 1.0;
    }
  }, [playerScore, aiScore]);

  useEffect(() => {
    if (turnResult === "perfect" && prevResultRef.current !== "perfect") {
      celebrateRef.current = 1.0;
    }
    prevResultRef.current = turnResult;
  }, [turnResult]);

  const beamGeo = useMemo(() => {
    // Basis unten bei y=0, öffnet sich weich nach oben in die Hallendecke
    const geo = new THREE.CylinderGeometry(2.6, 0.22, 16, 18, 1, true);
    geo.translate(0, 8, 0);
    return geo;
  }, []);

  const beamSpecs = useMemo(
    () => [
      { pos: [-11.0, 0.2, -14.8] as [number, number, number], baseTiltZ: -0.26, phase: 0.0, color: "#2563eb" },
      { pos: [-6.8, 0.2, -15.4] as [number, number, number], baseTiltZ: -0.14, phase: 1.6, color: "#0284c7" },
      { pos: [6.8, 0.2, -15.4] as [number, number, number], baseTiltZ: 0.14, phase: 3.1, color: "#0284c7" },
      { pos: [11.0, 0.2, -14.8] as [number, number, number], baseTiltZ: 0.26, phase: 4.7, color: "#2563eb" },
    ],
    []
  );

  const materials = useMemo(
    () =>
      beamSpecs.map(
        (spec) =>
          new THREE.ShaderMaterial({
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            side: THREE.FrontSide,
            fog: false,
            toneMapped: true,
            uniforms: {
              uColor: { value: new THREE.Color(spec.color) },
              uOpacity: { value: ATMOSPHERE_CONFIG.stadiumBeams.baseOpacity },
            },
            vertexShader: `
              varying vec2 vUv;
              varying vec3 vNormalView;
              varying vec3 vViewDir;
              void main() {
                vUv = uv;
                vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
                vViewDir = normalize(-mvPosition.xyz);
                vNormalView = normalize(normalMatrix * normal);
                gl_Position = projectionMatrix * mvPosition;
              }
            `,
            fragmentShader: `
              varying vec2 vUv;
              varying vec3 vNormalView;
              varying vec3 vViewDir;
              uniform vec3 uColor;
              uniform float uOpacity;

              void main() {
                // Weicher Verlauf unten und oben -> keinerlei harte Kanten
                float vertical = smoothstep(0.0, 0.18, vUv.y) * smoothstep(1.0, 0.15, vUv.y);
                float fresnel = pow(abs(dot(normalize(vNormalView), normalize(vViewDir))), 2.2);
                float alpha = vertical * fresnel * uOpacity;
                gl_FragColor = vec4(uColor, alpha);
              }
            `,
          })
      ),
    [beamSpecs]
  );

  useEffect(() => {
    return () => {
      beamGeo.dispose();
      materials.forEach((m) => m.dispose());
    };
  }, [beamGeo, materials]);

  useFrame(({ clock }, delta) => {
    const safeDelta = Math.min(delta, 0.1);
    if (celebrateRef.current > 0) {
      celebrateRef.current = Math.max(0, celebrateRef.current - safeDelta * 0.45);
    }

    const t = clock.getElapsedTime();
    const boost = celebrateRef.current;
    const speed = ATMOSPHERE_CONFIG.stadiumBeams.swaySpeed * (1 + boost * 1.4);
    const targetOpacity = THREE.MathUtils.lerp(
      ATMOSPHERE_CONFIG.stadiumBeams.baseOpacity,
      ATMOSPHERE_CONFIG.stadiumBeams.celebrationOpacity,
      boost
    );

    beamSpecs.forEach((spec, idx) => {
      const mesh = beamRefs.current[idx];
      if (mesh) {
        mesh.rotation.z = spec.baseTiltZ + Math.sin(t * speed + spec.phase) * (0.1 + boost * 0.08);
        mesh.rotation.x = 0.08 + Math.cos(t * speed * 0.7 + spec.phase) * 0.05;
      }
      materials[idx].uniforms.uOpacity.value = targetOpacity;
    });
  });

  return (
    <group name="BackgroundStadiumBeams">
      {beamSpecs.map((spec, idx) => (
        <mesh
          key={`st-beam-${idx}`}
          ref={(el) => {
            beamRefs.current[idx] = el;
          }}
          position={spec.pos}
          geometry={beamGeo}
          material={materials[idx]}
          raycast={NO_RAYCAST}
        />
      ))}
    </group>
  );
}

// --- 4. WEICHER BLAUER LICHT-ÜBERLAUF AM COURT-RAND (KEIN GLANZ, KEIN OVERLAP AUF DEM RASEN) ---
const CourtPerimeterSpill = React.memo(function CourtPerimeterSpill() {
  const material = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        toneMapped: true,
        uniforms: {
          uColor: { value: new THREE.Color(ATMOSPHERE_CONFIG.courtFloorSpill.color) },
          uOpacity: { value: ATMOSPHERE_CONFIG.courtFloorSpill.opacity },
        },
        vertexShader: `
          varying vec2 vLocalPos;
          void main() {
            vLocalPos = position.xy;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          varying vec2 vLocalPos;
          uniform vec3 uColor;
          uniform float uOpacity;

          void main() {
            // Exakte Rechteck-Distanz um das 10m x 20m Spielfeld (innerhalb = 0)
            vec2 halfCourt = vec2(5.05, 10.05);
            vec2 q = abs(vLocalPos) - halfCourt;
            float distOutside = length(max(q, 0.0));

            if (distOutside <= 0.001) discard;

            float falloff = exp(-distOutside * 0.42) * smoothstep(0.0, 0.35, distOutside);
            float alpha = falloff * uOpacity;
            gl_FragColor = vec4(uColor, alpha);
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
    <mesh
      position={[0, 0.012, 0]}
      rotation={[-Math.PI / 2, 0, 0]}
      material={material}
      raycast={NO_RAYCAST}
    >
      <planeGeometry args={[24, 34]} />
    </mesh>
  );
});

// =========================================================================
// HAUPTKOMPONENTE
// =========================================================================
const StadiumAtmosphere = React.memo(function StadiumAtmosphere({
  lowQuality = false,
  playerScore,
  aiScore,
  turnResult,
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

      {ATMOSPHERE_CONFIG.overheadRig.enabled && <OverheadStadiumRig lowQuality={lowQuality} />}

      {ATMOSPHERE_CONFIG.stadiumBeams.enabled && !lowQuality && (
        <BackgroundStadiumBeams
          playerScore={playerScore}
          aiScore={aiScore}
          turnResult={turnResult}
        />
      )}

      {ATMOSPHERE_CONFIG.courtFloorSpill.enabled && <CourtPerimeterSpill />}
    </group>
  );
});

export default StadiumAtmosphere;