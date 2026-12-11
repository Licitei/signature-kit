export const GPU_BUFFER_USAGE_MAP_READ = 0x0001;
export const GPU_BUFFER_USAGE_COPY_SRC = 0x0004;
export const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
export const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
export const GPU_BUFFER_USAGE_STORAGE = 0x0080;
export const GPU_MAP_MODE_READ = 0x0001;

export const WGSL_FEATURE_PACKED_4X8_INTEGER_DOT_PRODUCT = "packed_4x8_integer_dot_product";

export type WebGpuFeatureSet = {
  readonly has: (feature: string) => boolean;
};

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
  readonly features?: WebGpuFeatureSet;
  readonly requestDevice: () => Promise<WebGpuDevice | null>;
};

export type WebGpuProvider = {
  readonly wgslLanguageFeatures?: WebGpuFeatureSet;
  readonly requestAdapter: () => Promise<WebGpuAdapter | null>;
};

export const dwconv3x3Wgsl = `
struct DwConvParams {
  in_h: u32,
  in_w: u32,
  out_h: u32,
  out_w: u32,
  channels: u32,
  stride_and_kernel: u32,
  activation: u32,
  residual_and_pad: u32,
};

@group(0) @binding(0) var<uniform> params: DwConvParams;
@group(0) @binding(1) var<storage, read> input_buf: array<f32>;
@group(0) @binding(2) var<storage, read> weights_buf: array<f32>;
@group(0) @binding(3) var<storage, read> scales_buf: array<f32>;
@group(0) @binding(4) var<storage, read> bias_buf: array<f32>;
@group(0) @binding(5) var<storage, read_write> output_buf: array<f32>;

fn apply_act(x: f32, act: u32) -> f32 {
  if (act == 1u) {
    return clamp(x, 0.0, 6.0);
  }
  if (act == 2u) {
    return 1.0 / (1.0 + exp(-x));
  }
  if (act == 3u) {
    return x * (clamp(x + 3.0, 0.0, 6.0) / 6.0);
  }
  if (act == 4u) {
    return clamp(x + 3.0, 0.0, 6.0) / 6.0;
  }
  if (act == 5u) {
    return x / (1.0 + exp(-x));
  }
  return x;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let ox = gid.x;
  let oy = gid.y;
  let c = gid.z;
  if (ox >= params.out_w || oy >= params.out_h || c >= params.channels) {
    return;
  }

  let stride_h = params.stride_and_kernel & 255u;
  let stride_w_raw = (params.stride_and_kernel >> 8u) & 255u;
  let stride_w = select(stride_w_raw, stride_h, stride_w_raw == 0u);
  let kh_raw = (params.stride_and_kernel >> 16u) & 255u;
  let kw_raw = (params.stride_and_kernel >> 24u) & 255u;
  let kh = select(kh_raw, 3u, kh_raw == 0u);
  let kw = select(kw_raw, 3u, kw_raw == 0u);

  let residual = params.residual_and_pad & 1u;
  let explicit_pad = (params.residual_and_pad >> 1u) & 1u;
  let pad_h = select(kh / 2u, (params.residual_and_pad >> 8u) & 255u, explicit_pad == 1u);
  let pad_w = select(kw / 2u, (params.residual_and_pad >> 16u) & 255u, explicit_pad == 1u);

  let scale_c = scales_buf[c];
  let w_base = c * kh * kw;
  let in_plane = c * params.in_h * params.in_w;
  var acc: f32 = 0.0;

  for (var ky: u32 = 0u; ky < kh; ky = ky + 1u) {
    let sy_pad = oy * stride_h + ky;
    if (sy_pad < pad_h) {
      continue;
    }
    let iy = sy_pad - pad_h;
    if (iy >= params.in_h) {
      continue;
    }
    let in_row = in_plane + iy * params.in_w;
    let k_row = w_base + ky * kw;
    for (var kx: u32 = 0u; kx < kw; kx = kx + 1u) {
      let sx_pad = ox * stride_w + kx;
      if (sx_pad < pad_w) {
        continue;
      }
      let ix = sx_pad - pad_w;
      if (ix >= params.in_w) {
        continue;
      }
      acc = acc + input_buf[in_row + ix] * (weights_buf[k_row + kx] * scale_c);
    }
  }

  var val = acc + bias_buf[c];
  if (residual == 1u) {
    val = val + input_buf[(c * params.in_h + oy) * params.in_w + ox];
  }
  output_buf[(c * params.out_h + oy) * params.out_w + ox] = apply_act(val, params.activation);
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

var<workgroup> tile_a: array<f32, 256>;
var<workgroup> tile_b: array<f32, 256>;

fn apply_act(x: f32, act: u32) -> f32 {
  if (act == 1u) {
    return clamp(x, 0.0, 6.0);
  }
  if (act == 2u) {
    return 1.0 / (1.0 + exp(-x));
  }
  if (act == 3u) {
    return x * (clamp(x + 3.0, 0.0, 6.0) / 6.0);
  }
  if (act == 4u) {
    return clamp(x + 3.0, 0.0, 6.0) / 6.0;
  }
  if (act == 5u) {
    return x / (1.0 + exp(-x));
  }
  return x;
}

@compute @workgroup_size(16, 16, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let pixel_idx = gid.x;
  let oc = gid.y;
  let out_plane = params.out_h * params.out_w;
  let in_plane = params.in_h * params.in_w;

  let oy = pixel_idx / params.out_w;
  let ox = pixel_idx % params.out_w;
  let iy = oy * params.stride;
  let ix = ox * params.stride;
  let in_pixel = iy * params.in_w + ix;
  let valid_pixel = pixel_idx < out_plane;
  let valid_oc = oc < params.out_c;

  let w_row_base = oc * params.in_c;
  var acc: f32 = 0.0;

  let num_tiles = (params.in_c + 15u) / 16u;
  for (var t: u32 = 0u; t < num_tiles; t = t + 1u) {
    let k_base = t * 16u;
    let k_a = k_base + lid.y;
    if (valid_pixel && k_a < params.in_c) {
      tile_a[lid.y * 16u + lid.x] = input_buf[k_a * in_plane + in_pixel];
    } else {
      tile_a[lid.y * 16u + lid.x] = 0.0;
    }

    let k_b = k_base + lid.x;
    if (valid_oc && k_b < params.in_c) {
      tile_b[lid.y * 16u + lid.x] = weights_buf[w_row_base + k_b];
    } else {
      tile_b[lid.y * 16u + lid.x] = 0.0;
    }

    workgroupBarrier();

    for (var k: u32 = 0u; k < 16u; k = k + 1u) {
      acc = acc + tile_a[k * 16u + lid.x] * tile_b[lid.y * 16u + k];
    }

    workgroupBarrier();
  }

  if (!valid_pixel || !valid_oc) {
    return;
  }

  var val = acc * scales_buf[oc] + bias_buf[oc];
  let residual = params.act_and_res & 1u;
  let activation = (params.act_and_res >> 8u) & 255u;
  if (residual == 1u) {
    val = val + input_buf[(oc * params.in_h + oy) * params.in_w + ox];
  }
  output_buf[oc * out_plane + pixel_idx] = apply_act(val, activation);
}
`;

export const pwconv1x1Dot4I8Wgsl = `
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
@group(0) @binding(2) var<storage, read> weights_packed_buf: array<u32>;
@group(0) @binding(3) var<storage, read> scales_buf: array<f32>;
@group(0) @binding(4) var<storage, read> bias_buf: array<f32>;
@group(0) @binding(5) var<storage, read_write> output_buf: array<f32>;

var<workgroup> tile_a_q: array<u32, 256>;
var<workgroup> tile_a_s: array<f32, 256>;
var<workgroup> tile_b_q: array<u32, 256>;

fn apply_act(x: f32, act: u32) -> f32 {
  if (act == 1u) {
    return clamp(x, 0.0, 6.0);
  }
  if (act == 2u) {
    return 1.0 / (1.0 + exp(-x));
  }
  if (act == 3u) {
    return x * (clamp(x + 3.0, 0.0, 6.0) / 6.0);
  }
  if (act == 4u) {
    return clamp(x + 3.0, 0.0, 6.0) / 6.0;
  }
  if (act == 5u) {
    return x / (1.0 + exp(-x));
  }
  return x;
}

@compute @workgroup_size(16, 16, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let pixel_idx = gid.x;
  let oc = gid.y;
  let out_plane = params.out_h * params.out_w;
  let in_plane = params.in_h * params.in_w;

  let oy = pixel_idx / params.out_w;
  let ox = pixel_idx % params.out_w;
  let iy = oy * params.stride;
  let ix = ox * params.stride;
  let in_pixel = iy * params.in_w + ix;
  let valid_pixel = pixel_idx < out_plane;
  let valid_oc = oc < params.out_c;

  let k_quads = (params.in_c + 3u) / 4u;
  let w_row_base = oc * k_quads;
  var acc: f32 = 0.0;

  let num_tiles = (k_quads + 15u) / 16u;
  for (var t: u32 = 0u; t < num_tiles; t = t + 1u) {
    let q_base = t * 16u;
    let q_a = q_base + lid.y;
    if (valid_pixel && q_a < k_quads) {
      let c0 = q_a * 4u;
      let v0 = select(0.0, input_buf[c0 * in_plane + in_pixel], c0 < params.in_c);
      let v1 = select(0.0, input_buf[(c0 + 1u) * in_plane + in_pixel], c0 + 1u < params.in_c);
      let v2 = select(0.0, input_buf[(c0 + 2u) * in_plane + in_pixel], c0 + 2u < params.in_c);
      let v3 = select(0.0, input_buf[(c0 + 3u) * in_plane + in_pixel], c0 + 3u < params.in_c);
      let max_v = max(max(abs(v0), abs(v1)), max(abs(v2), abs(v3)));
      let q_scale = max(max_v / 127.0, 1e-8);
      let inv_s = 1.0 / q_scale;
      let i0 = i32(round(clamp(v0 * inv_s, -127.0, 127.0)));
      let i1 = i32(round(clamp(v1 * inv_s, -127.0, 127.0)));
      let i2 = i32(round(clamp(v2 * inv_s, -127.0, 127.0)));
      let i3 = i32(round(clamp(v3 * inv_s, -127.0, 127.0)));
      tile_a_q[lid.y * 16u + lid.x] = pack4xI8(vec4<i32>(i0, i1, i2, i3));
      tile_a_s[lid.y * 16u + lid.x] = q_scale;
    } else {
      tile_a_q[lid.y * 16u + lid.x] = 0u;
      tile_a_s[lid.y * 16u + lid.x] = 0.0;
    }

    let q_b = q_base + lid.x;
    if (valid_oc && q_b < k_quads) {
      tile_b_q[lid.y * 16u + lid.x] = weights_packed_buf[w_row_base + q_b];
    } else {
      tile_b_q[lid.y * 16u + lid.x] = 0u;
    }

    workgroupBarrier();

    for (var k: u32 = 0u; k < 16u; k = k + 1u) {
      let dot_i = dot4I8Packed(tile_a_q[k * 16u + lid.x], tile_b_q[lid.y * 16u + k]);
      acc = acc + f32(dot_i) * tile_a_s[k * 16u + lid.x];
    }

    workgroupBarrier();
  }

  if (!valid_pixel || !valid_oc) {
    return;
  }

  var val = acc * scales_buf[oc] + bias_buf[oc];
  let residual = params.act_and_res & 1u;
  let activation = (params.act_and_res >> 8u) & 255u;
  if (residual == 1u) {
    val = val + input_buf[(oc * params.in_h + oy) * params.in_w + ox];
  }
  output_buf[oc * out_plane + pixel_idx] = apply_act(val, activation);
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

var<workgroup> pooled_tile: array<f32, 64>;

fn apply_act(x: f32, act: u32) -> f32 {
  if (act == 1u) {
    return clamp(x, 0.0, 6.0);
  }
  if (act == 2u) {
    return 1.0 / (1.0 + exp(-x));
  }
  if (act == 3u) {
    return x * (clamp(x + 3.0, 0.0, 6.0) / 6.0);
  }
  if (act == 4u) {
    return clamp(x + 3.0, 0.0, 6.0) / 6.0;
  }
  if (act == 5u) {
    return x / (1.0 + exp(-x));
  }
  return x;
}

@compute @workgroup_size(64, 1, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let oc = gid.x;
  let area = params.in_h * params.in_w;
  let inv_area = 1.0 / f32(area);
  let w_base = oc * params.in_c;
  let valid_oc = oc < params.out_c;
  var acc: f32 = 0.0;

  let num_chunks = (params.in_c + 63u) / 64u;
  for (var chunk: u32 = 0u; chunk < num_chunks; chunk = chunk + 1u) {
    let c_base = chunk * 64u;
    let ic = c_base + lid.x;
    if (ic < params.in_c) {
      let plane_off = ic * area;
      var sum: f32 = 0.0;
      for (var p: u32 = 0u; p < area; p = p + 1u) {
        sum = sum + input_buf[plane_off + p];
      }
      pooled_tile[lid.x] = sum * inv_area;
    } else {
      pooled_tile[lid.x] = 0.0;
    }

    workgroupBarrier();

    if (valid_oc) {
      let limit = min(64u, params.in_c - c_base);
      for (var k: u32 = 0u; k < limit; k = k + 1u) {
        acc = acc + pooled_tile[k] * weights_buf[w_base + c_base + k];
      }
    }

    workgroupBarrier();
  }

  if (!valid_oc) {
    return;
  }

  let val = acc * scales_buf[oc] + bias_buf[oc];
  output_buf[oc] = apply_act(val, params.activation);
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
  kernelH = 3,
  kernelW = 3,
  strideW = stride,
  padH?: number,
  padW?: number,
): Uint32Array<ArrayBuffer> => {
  const strideAndKernel =
    (stride & 255) | ((strideW & 255) << 8) | ((kernelH & 255) << 16) | ((kernelW & 255) << 24);
  const hasExplicitPad = padH !== undefined && padW !== undefined;
  const resAndPad =
    (residual ? 1 : 0) |
    (hasExplicitPad ? 2 : 0) |
    (((padH ?? 0) & 255) << 8) |
    (((padW ?? 0) & 255) << 16);
  return new Uint32Array([inH, inW, outH, outW, channels, strideAndKernel, activation, resAndPad]);
};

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

export const packInt8WeightsToU32 = (
  weights: Int8Array,
  outChannels: number,
  inChannels: number,
): Uint32Array<ArrayBuffer> => {
  const kQuads = Math.ceil(inChannels / 4);
  const out = new Uint32Array(new ArrayBuffer(outChannels * kQuads * 4));
  for (let oc = 0; oc < outChannels; oc += 1) {
    const srcRow = oc * inChannels;
    const dstRow = oc * kQuads;
    for (let q = 0; q < kQuads; q += 1) {
      const base = q * 4;
      const b0 = base < inChannels ? (weights[srcRow + base] ?? 0) & 0xff : 0;
      const b1 = base + 1 < inChannels ? (weights[srcRow + base + 1] ?? 0) & 0xff : 0;
      const b2 = base + 2 < inChannels ? (weights[srcRow + base + 2] ?? 0) & 0xff : 0;
      const b3 = base + 3 < inChannels ? (weights[srcRow + base + 3] ?? 0) & 0xff : 0;
      out[dstRow + q] = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
    }
  }
  return out;
};

export const ceilDivWorkgroup = (size: number, groupSize: number): number =>
  Math.max(1, Math.ceil(size / groupSize));
