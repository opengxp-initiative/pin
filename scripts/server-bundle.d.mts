import type { BuildOptions, Metafile } from 'esbuild';

export const forbiddenParsers: string[];
export const serverBuildOptions: BuildOptions & { metafile: true };
export function parserImports(metafile: Metafile): string[];
