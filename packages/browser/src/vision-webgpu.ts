import { Context, Layer } from "effect";
import type { WebGpuProvider } from "./vision-wgsl.js";

const isWebGpuProvider = (value: unknown): value is WebGpuProvider =>
  typeof value === "object" &&
  value !== null &&
  "requestAdapter" in value &&
  typeof value.requestAdapter === "function";

const noAdapter: WebGpuProvider = { requestAdapter: () => Promise.resolve(null) };

const navigatorGpu = (): WebGpuProvider => {
  const nav: unknown = typeof navigator === "object" ? navigator : undefined;
  const candidate: unknown =
    typeof nav === "object" && nav !== null && "gpu" in nav ? nav.gpu : undefined;
  return isWebGpuProvider(candidate) ? candidate : noAdapter;
};

export class WebGpu extends Context.Service<WebGpu, WebGpuProvider>()(
  "@signature-kit/browser/WebGpu",
) {
  static readonly layer = (provider: WebGpuProvider): Layer.Layer<WebGpu> =>
    Layer.succeed(WebGpu, provider);
  static readonly layerNavigator: Layer.Layer<WebGpu> = Layer.sync(WebGpu, navigatorGpu);
}
