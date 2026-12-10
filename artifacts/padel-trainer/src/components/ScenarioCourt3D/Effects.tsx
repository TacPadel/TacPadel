import React from 'react';
import { EffectComposer, Bloom, Vignette } from '@react-three/postprocessing';

export default function Effects({ lowQuality = false }: { lowQuality?: boolean }) {
  return (
    <EffectComposer
      disableNormalPass={true}
      multisampling={lowQuality ? 0 : 8}
    >
      <Bloom
        mipmapBlur={true}
        intensity={0.95}
        luminanceThreshold={1.0}
        luminanceSmoothing={0.18}
        radius={0.55}
      />

      {/* @ts-ignore - Behebt den falschen TypeScript-Fehler in der Postprocessing-Bibliothek */}
      <Vignette offset={0.22} darkness={0.38} />
    </EffectComposer>
  );
}
