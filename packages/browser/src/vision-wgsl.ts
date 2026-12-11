export const GPU_BUFFER_USAGE_MAP_READ = 0x0001;
export const GPU_BUFFER_USAGE_COPY_SRC = 0x0004;
export const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
export const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
export const GPU_BUFFER_USAGE_STORAGE = 0x0080;
export const GPU_MAP_MODE_READ = 0x0001;

export type WebGpuBuffer = {
  readonly size: number;
  readonly destroy: () => void;
  readonly mapAsync: (mode: number) => Promise<void>;
  readonly getMappedRange: (offset?: number, size?: number) => ArrayBuffer;
  readonly unmap: () => void;
};

export type WebGpuShaderModule = object;
export type WebGpuBindGroupLayout = object;
export type WebGpuBindGroup = object;

export type WebGpuComputePipeline = {
  readonly getBindGroupLayout: (index: number) => WebGpuBindGroupLayout;
};

export type WebGpuComputePassEncoder = {
  readonly setPipeline: (pipeline: WebGpuComputePipeline) => void;
  readonly setBindGroup: (index: number, bindGroup: WebGpuBindGroup) => void;
  readonly dispatchWorkgroups: (x: number, y?: number, z?: number) => void;
  readonly end: () => void;
};

export type WebGpuCommandEncoder = {
  readonly beginComputePass: () => WebGpuComputePassEncoder;
  readonly copyBufferToBuffer: (
    source: WebGpuBuffer,
    sourceOffset: number,
    destination: WebGpuBuffer,
    destinationOffset: number,
    size: number,
  ) => void;
  readonly finish: () => object;
};

export type WebGpuQueue = {
  readonly writeBuffer: (
    buffer: WebGpuBuffer,
    bufferOffset: number,
    data: BufferSource,
    dataOffset?: number,
    size?: number,
  ) => void;
  readonly submit: (commandBuffers: ReadonlyArray<object>) => void;
  readonly onSubmittedWorkDone: () => Promise<void>;
};

export type WebGpuDevice = {
  readonly queue: WebGpuQueue;
  readonly createShaderModule: (descriptor: { readonly code: string }) => WebGpuShaderModule;
  readonly createComputePipeline: (descriptor: {
    readonly layout: "auto";
    readonly compute: {
      readonly module: WebGpuShaderModule;
      readonly entryPoint: string;
    };
  }) => WebGpuComputePipeline;
  readonly createBuffer: (descriptor: {
    readonly size: number;
    readonly usage: number;
    readonly mappedAtCreation?: boolean;
  }) => WebGpuBuffer;
  readonly createBindGroup: (descriptor: {
    readonly layout: WebGpuBindGroupLayout;
    readonly entries: ReadonlyArray<{
      readonly binding: number;
      readonly resource: { readonly buffer: WebGpuBuffer };
    }>;
  }) => WebGpuBindGroup;
  readonly createCommandEncoder: () => WebGpuCommandEncoder;
  readonly destroy: () => void;
};

export type WebGpuAdapter = {
  readonly requestDevice: () => Promise<WebGpuDevice | null>;
};

export type WebGpuProvider = {
  readonly requestAdapter: () => Promise<WebGpuAdapter | null>;
};

export const dwconv3x3Wgsl = `
struct DwConvParams {
  in_h: u32,
  in_w: u32,
  out_h: u32,
  out_w: u32,
  channels: u32,
  stride: u32,
  activation: u32,
  residual: u32,
};

@group(0) @binding(0) var<uniform> params: DwConvParams;
@group(0) @binding(1) var<storage, read> input_buf: array<f32>;
@group(0) @binding(2) var<storage, read> weights_buf: array<f32>;
@group(0) @binding(3) var<storage, read> scales_buf: array<f32>;
@group(0) @binding(4) var<storage, read> bias_buf: array<f32>;
@group(0) @binding(5) var<storage, read_write> output_buf: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ox = gid.x;
  let oy = gid.y;
  let c = gid.z;
  if (ox >= params.out_w || oy >= params.out_h || c >= params.channels) {
    return;
  }

  let scale_c = scales_buf[c];
  let w_base = c * 9u;
  let in_plane = c * params.in_h * params.in_w;
  var acc: f32 = 0.0;

  for (var ky: u32 = 0u; ky < 3u; ky = ky + 1u) {
    let sy_p1 = oy * params.stride + ky;
    if (sy_p1 == 0u || sy_p1 > params.in_h) {
      continue;
    }
    let iy = sy_p1 - 1u;
    let in_row = in_plane + iy * params.in_w;
    let k_row = w_base + ky * 3u;
    for (var kx: u32 = 0u; kx < 3u; kx = kx + 1u) {
      let sx_p1 = ox * params.stride + kx;
      if (sx_p1 == 0u || sx_p1 > params.in_w) {
        continue;
      }
      let ix = sx_p1 - 1u;
      acc = acc + input_buf[in_row + ix] * (weights_buf[k_row + kx] * scale_c);
    }
  }

  var val = acc + bias_buf[c];
  if (params.residual == 1u) {
    val = val + input_buf[(c * params.in_h + oy) * params.in_w + ox];
  }
  if (params.activation == 1u) {
    val = clamp(val, 0.0, 6.0);
  } else if (params.activation == 2u) {
    val = 1.0 / (1.0 + exp(-val));
  }
  output_buf[(c * params.out_h + oy) * params.out_w + ox] = val;
}
`;

export const pwconv1x1Wgsl = `
struct PwConvParams {
  in_h: u32,
  in_w: u32,
  out_h: u32,
  out_w: u32,
  in_c: u32,
  out_c: u32,
  stride: u32,
  act_and_res: u32,
};

@group(0) @binding(0) var<uniform> params: PwConvParams;
@group(0) @binding(1) var<storage, read> input_buf: array<f32>;
@group(0) @binding(2) var<storage, read> weights_buf: array<f32>;
@group(0) @binding(3) var<storage, read> scales_buf: array<f32>;
@group(0) @binding(4) var<storage, read> bias_buf: array<f32>;
@group(0) @binding(5) var<storage, read_write> output_buf: array<f32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ox = gid.x;
  let oy = gid.y;
  let oc = gid.z;
  if (ox >= params.out_w || oy >= params.out_h || oc >= params.out_c) {
    return;
  }

  let iy = oy * params.stride;
  let ix = ox * params.stride;
  let in_plane_len = params.in_h * params.in_w;
  let pixel_off = iy * params.in_w + ix;
  let w_base = oc * params.in_c;
  let scale_oc = scales_buf[oc];
  var acc: f32 = 0.0;

  for (var ic: u32 = 0u; ic < params.in_c; ic = ic + 1u) {
    let wf = weights_buf[w_base + ic] * scale_oc;
    acc = acc + input_buf[ic * in_plane_len + pixel_off] * wf;
  }

  var val = acc + bias_buf[oc];
  let residual = params.act_and_res & 1u;
  let activation = (params.act_and_res >> 8u) & 255u;
  if (residual == 1u) {
    val = val + input_buf[(oc * params.in_h + oy) * params.in_w + ox];
  }
  if (activation == 1u) {
    val = clamp(val, 0.0, 6.0);
  } else if (activation == 2u) {
    val = 1.0 / (1.0 + exp(-val));
  }
  output_buf[(oc * params.out_h + oy) * params.out_w + ox] = val;
}
`;

export const gapLinearWgsl = `
struct GapLinearParams {
  in_h: u32,
  in_w: u32,
  in_c: u32,
  out_c: u32,
  activation: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
};

@group(0) @binding(0) var<uniform> params: GapLinearParams;
@group(0) @binding(1) var<storage, read> input_buf: array<f32>;
@group(0) @binding(2) var<storage, read> weights_buf: array<f32>;
@group(0) @binding(3) var<storage, read> scales_buf: array<f32>;
@group(0) @binding(4) var<storage, read> bias_buf: array<f32>;
@group(0) @binding(5) var<storage, read_write> output_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let oc = gid.x;
  if (oc >= params.out_c) {
    return;
  }

  let area = params.in_h * params.in_w;
  let inv_area = 1.0 / f32(area);
  let w_base = oc * params.in_c;
  let scale_oc = scales_buf[oc];
  var acc: f32 = 0.0;

  for (var ic: u32 = 0u; ic < params.in_c; ic = ic + 1u) {
    let plane_off = ic * area;
    var sum: f32 = 0.0;
    for (var p: u32 = 0u; p < area; p = p + 1u) {
      sum = sum + input_buf[plane_off + p];
    }
    let gap_v = sum * inv_area;
    acc = acc + gap_v * (weights_buf[w_base + ic] * scale_oc);
  }

  var val = acc + bias_buf[oc];
  if (params.activation == 1u) {
    val = clamp(val, 0.0, 6.0);
  } else if (params.activation == 2u) {
    val = 1.0 / (1.0 + exp(-val));
  }
  output_buf[oc] = val;
}
`;

export const headDecodeWgsl = `
struct HeadDecodeParams {
  grid_h: u32,
  grid_w: u32,
  num_classes: u32,
  threshold_bits: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  pad3: u32,
};

@group(0) @binding(0) var<uniform> params: HeadDecodeParams;
@group(0) @binding(1) var<storage, read> det_map: array<f32>;
@group(0) @binding(2) var<storage, read_write> decoded_out: array<f32>;

fn sigmoid(x: f32) -> f32 {
  return 1.0 / (1.0 + exp(-x));
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let gx = gid.x;
  let gy = gid.y;
  let cls = gid.z;
  if (gx >= params.grid_w || gy >= params.grid_h || cls >= params.num_classes) {
    return;
  }

  let plane_len = params.grid_h * params.grid_w;
  let cell = gy * params.grid_w + gx;
  let out_base = (cls * plane_len + cell) * 5u;
  let plane_off = cls * plane_len;
  let logit = det_map[plane_off + cell];
  let score = sigmoid(logit);
  let threshold = bitcast<f32>(params.threshold_bits);

  if (score < threshold) {
    decoded_out[out_base] = 0.0;
    decoded_out[out_base + 1u] = 0.0;
    decoded_out[out_base + 2u] = 0.0;
    decoded_out[out_base + 3u] = 0.0;
    decoded_out[out_base + 4u] = 0.0;
    return;
  }

  let y_start = select(gy - 1u, 0u, gy == 0u);
  let y_end = min(gy + 1u, params.grid_h - 1u);
  let x_start = select(gx - 1u, 0u, gx == 0u);
  let x_end = min(gx + 1u, params.grid_w - 1u);

  for (var ny: u32 = y_start; ny <= y_end; ny = ny + 1u) {
    let row_off = plane_off + ny * params.grid_w;
    for (var nx: u32 = x_start; nx <= x_end; nx = nx + 1u) {
      if (ny == gy && nx == gx) {
        continue;
      }
      if (det_map[row_off + nx] > logit) {
        decoded_out[out_base] = 0.0;
        decoded_out[out_base + 1u] = 0.0;
        decoded_out[out_base + 2u] = 0.0;
        decoded_out[out_base + 3u] = 0.0;
        decoded_out[out_base + 4u] = 0.0;
        return;
      }
    }
  }

  let dx = sigmoid(det_map[params.num_classes * plane_len + cell]);
  let dy = sigmoid(det_map[(params.num_classes + 1u) * plane_len + cell]);
  let rw = sigmoid(det_map[(params.num_classes + 2u) * plane_len + cell]);
  let rh = sigmoid(det_map[(params.num_classes + 3u) * plane_len + cell]);

  let cx = (f32(gx) + dx) / f32(params.grid_w);
  let cy = (f32(gy) + dy) / f32(params.grid_h);
  let x0 = clamp(cx - rw * 0.5, 0.0, 1.0);
  let y0 = clamp(cy - rh * 0.5, 0.0, 1.0);
  let x1 = clamp(cx + rw * 0.5, 0.0, 1.0);
  let y1 = clamp(cy + rh * 0.5, 0.0, 1.0);

  if (x1 <= x0 || y1 <= y0) {
    decoded_out[out_base] = 0.0;
    decoded_out[out_base + 1u] = 0.0;
    decoded_out[out_base + 2u] = 0.0;
    decoded_out[out_base + 3u] = 0.0;
    decoded_out[out_base + 4u] = 0.0;
    return;
  }

  decoded_out[out_base] = score;
  decoded_out[out_base + 1u] = x0;
  decoded_out[out_base + 2u] = y0;
  decoded_out[out_base + 3u] = x1;
  decoded_out[out_base + 4u] = y1;
}
`;

export const packDwConvUniforms = (
  inH: number,
  inW: number,
  outH: number,
  outW: number,
  channels: number,
  stride: number,
  activation: number,
  residual: boolean,
): Uint32Array<ArrayBuffer> =>
  new Uint32Array([inH, inW, outH, outW, channels, stride, activation, residual ? 1 : 0]);

export const packPwConvUniforms = (
  inH: number,
  inW: number,
  outH: number,
  outW: number,
  inC: number,
  outC: number,
  stride: number,
  activation: number,
  residual: boolean,
): Uint32Array<ArrayBuffer> =>
  new Uint32Array([
    inH,
    inW,
    outH,
    outW,
    inC,
    outC,
    stride,
    (residual ? 1 : 0) | ((activation & 255) << 8),
  ]);

export const packGapLinearUniforms = (
  inH: number,
  inW: number,
  inC: number,
  outC: number,
  activation: number,
): Uint32Array<ArrayBuffer> => new Uint32Array([inH, inW, inC, outC, activation, 0, 0, 0]);

export const packHeadDecodeUniforms = (
  gridH: number,
  gridW: number,
  numClasses: number,
  scoreThreshold: number,
): Uint32Array<ArrayBuffer> => {
  const scratch = new ArrayBuffer(4);
  const view = new DataView(scratch);
  view.setFloat32(0, scoreThreshold, true);
  return new Uint32Array([gridH, gridW, numClasses, view.getUint32(0, true), 0, 0, 0, 0]);
};

export const ceilDivWorkgroup = (size: number, groupSize: number): number =>
  Math.max(1, Math.ceil(size / groupSize));
