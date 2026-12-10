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
        intensity={0.75}
        luminanceThreshold={1.08}
        luminanceSmoothing={0.15}
        radius={0.48}
      />

      {/* @ts-ignore - Behebt den falschen TypeScript-Fehler in der Postprocessing-Bibliothek */}
      <Vignette offset={0.1} darkness={0.6} />
    </EffectComposer>
  );
}
