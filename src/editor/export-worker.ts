import { bakePosterSvg, bakeSvgWithFidelity, type BakeFidelity, type BakeOptions } from '../export/bake.ts';
import { decodeRuntimeAsset } from '../runtime/asset.ts';

export interface SvgExportRequest { readonly source: string; readonly options: BakeOptions; readonly posterTime: number }
export interface SvgExportResult {
  readonly svg: string;
  readonly poster: string;
  readonly fidelity: BakeFidelity;
  readonly fixed?: { readonly bytes: number; readonly deviation: number } | { readonly error: string };
}
export type SvgExportResponse = SvgExportResult | { readonly error: string };

self.addEventListener('message', ({ data }: MessageEvent<SvgExportRequest>) => {
  try {
    const { source, options, posterTime } = data;
    const asset = decodeRuntimeAsset(source);
    const { svg, fidelity } = bakeSvgWithFidelity(asset, options);
    const poster = bakePosterSvg(asset, { ...options, time: posterTime });
    const { tolerance, ...fixedOptions } = options;
    let result: SvgExportResult = { svg, poster, fidelity };
    if (tolerance !== undefined) {
      try {
        const fixed = bakeSvgWithFidelity(asset, fixedOptions);
        result = { ...result, fixed: { bytes: new Blob([fixed.svg]).size, deviation: fixed.fidelity.maxDeviation } };
      } catch (error) {
        result = { ...result, fixed: { error: error instanceof Error ? error.message : String(error) } };
      }
    }
    self.postMessage(result satisfies SvgExportResponse);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies SvgExportResponse);
  }
});
