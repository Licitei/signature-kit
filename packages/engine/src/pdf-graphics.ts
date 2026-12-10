import type { Style } from "./composition/schemas.js";
import * as Graphics from "./graphics.js";
import type {
  BarcodeOptions,
  ChartSpec,
  KpiSpec,
  QrCodeOptions,
  SparklineSpec,
} from "./graphics.js";
import type { H } from "./pdf-ui.js";

export const Chart = <M>(h: H<M>, spec: ChartSpec) => h.fragment.nodes([Graphics.Chart(spec)]);

export const Sparkline = <M>(h: H<M>, spec: SparklineSpec, style: Style = {}) =>
  h.fragment.nodes([Graphics.Sparkline(spec, style)]);

export const KpiTile = <M>(h: H<M>, spec: KpiSpec, style: Style = {}) =>
  h.fragment.nodes([Graphics.KpiTile(spec, style)]);

export const QrCode = <M>(h: H<M>, data: string, options: QrCodeOptions = {}) =>
  h.fragment.nodes([Graphics.QrCode(data, options)]);

export const Barcode = <M>(h: H<M>, data: string, options: BarcodeOptions = {}) =>
  h.fragment.nodes([Graphics.Barcode(data, options)]);
