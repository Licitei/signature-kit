import { crc32, deflateSync } from "node:zlib";
import {
  Heading,
  KeepTogether,
  Paragraph,
  Row,
  Rule,
  SignatureField,
  Span,
  Stack,
  Table,
  Text,
} from "../../dist/compose.js";
import type { ComposeNode } from "../../dist/compose.js";
import type { Brand } from "../../dist/letterheads.js";
import { DisplayListReader } from "../display-list-reader.js";

const chunk = (type: string, data: Uint8Array) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
};

const range = (length: number): ReadonlyArray<number> =>
  Array.from({ length }, (_, index) => index);

const encodePng = (width: number, height: number, rgba: Uint8Array) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (const y of range(height))
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw, { level: 9 })),
      chunk("IEND", new Uint8Array()),
    ]),
  );
};

type Segment = readonly [number, number, number, number];
const distance = (x: number, y: number, [ax, ay, bx, by]: Segment) => {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
};
const glyphs: Record<string, readonly Segment[]> = {
  A: [
    [0, 1, 0.5, 0],
    [0.5, 0, 1, 1],
    [0.22, 0.62, 0.78, 0.62],
  ],
  X: [
    [0, 0, 1, 1],
    [1, 0, 0, 1],
  ],
  E: [
    [0, 0, 0, 1],
    [0, 0, 0.9, 0],
    [0, 0.5, 0.75, 0.5],
    [0, 1, 0.9, 1],
  ],
  N: [
    [0, 1, 0, 0],
    [0, 0, 1, 1],
    [1, 1, 1, 0],
  ],
};

const paint = (
  width: number,
  height: number,
  strokes: ReadonlyArray<{
    readonly segments: readonly Segment[];
    readonly radius: number;
    readonly color: readonly [number, number, number];
  }>,
) => {
  const rgba = new Uint8Array(width * height * 4);
  for (const y of range(height))
    for (const x of range(width)) {
      for (const stroke of strokes) {
        const near = Math.min(
          ...stroke.segments.map((segment) => distance(x + 0.5, y + 0.5, segment)),
        );
        const alpha = Math.max(0, Math.min(1, stroke.radius - near + 0.5));
        if (alpha <= 0) continue;
        const at = (y * width + x) * 4;
        const previous = (rgba[at + 3] ?? 0) / 255;
        const total = alpha + previous * (1 - alpha);
        for (const channel of range(3))
          rgba[at + channel] = Math.round(
            ((stroke.color[channel] ?? 0) * alpha +
              (rgba[at + channel] ?? 0) * previous * (1 - alpha)) /
              total,
          );
        rgba[at + 3] = Math.round(total * 255);
      }
    }
  return encodePng(width, height, rgba);
};

const word = (text: string, left: number, top: number, size: number, advance: number) =>
  text
    .split("")
    .flatMap((letter, index) =>
      (glyphs[letter] ?? []).map(([ax, ay, bx, by]): Segment => [
        left + index * advance + ax * size * 0.78,
        top + ay * size,
        left + index * advance + bx * size * 0.78,
        top + by * size,
      ]),
    );

export const wideLogo = (() => {
  const width = 720;
  const height = 200;
  const ink: readonly [number, number, number] = [16, 52, 74];
  const accent: readonly [number, number, number] = [214, 108, 38];
  return {
    width,
    height,
    bytes: paint(width, height, [
      {
        segments: [
          [30, 170, 95, 30],
          [95, 30, 160, 170],
        ],
        radius: 15,
        color: ink,
      },
      { segments: [[62, 122, 128, 122]], radius: 11, color: accent },
      { segments: word("AXEN", 210, 52, 96, 118), radius: 10, color: ink },
    ]),
  };
})();

export const squareLogo = (() => {
  const size = 240;
  return {
    width: size,
    height: size,
    bytes: paint(size, size, [
      {
        segments: Array.from({ length: 48 }, (_, index): Segment => {
          const from = (index / 48) * Math.PI * 2;
          const to = ((index + 1) / 48) * Math.PI * 2;
          return [
            120 + Math.cos(from) * 100,
            120 + Math.sin(from) * 100,
            120 + Math.cos(to) * 100,
            120 + Math.sin(to) * 100,
          ];
        }),
        radius: 9,
        color: [120, 28, 40],
      },
      {
        segments: [
          [72, 160, 120, 70],
          [120, 70, 168, 160],
          [94, 130, 146, 130],
        ],
        radius: 10,
        color: [120, 28, 40],
      },
    ]),
  };
})();

const base = {
  cnpj: "11.222.333/0001-81",
  address: "Av. Paulista, 1578, 12º andar — Bela Vista, São Paulo/SP — CEP 01310-200",
  contact: {
    phone: "+55 11 3456-7890",
    email: "licitacoes@axen.com.br",
    site: "www.axen.com.br",
  },
};

export const brands = {
  logo: {
    ...base,
    name: "Axen Engenharia e Construções Ltda.",
    tagline: "Obras públicas, saneamento e infraestrutura urbana",
    logo: wideLogo,
    colors: { primary: "#10344a", secondary: "#d66c26" },
    typography: { heading: "Plex Serif" },
  },
  noLogo: {
    ...base,
    name: "Horizonte Serviços de Manutenção Predial Ltda.",
    cnpj: "12.ABC.345/01DE-35",
    tagline: "Manutenção predial e facilities desde 1998",
    colors: { primary: "#1f5f4a", neutral: "#5a6660" },
  },
  longName: {
    ...base,
    name: "Consórcio Intermunicipal de Desenvolvimento Sustentável, Saneamento Básico e Gestão Integrada de Resíduos Sólidos do Vale do Paraíba Paulista",
    tagline: "Gestão integrada para 14 municípios associados",
    logo: squareLogo,
    colors: { primary: "#78202b" },
  },
  dark: {
    ...base,
    name: "Nordeste Tecnologia em Saúde S.A.",
    tagline: "Equipamentos hospitalares e manutenção clínica",
    colors: { primary: "#0b1320", secondary: "#c9a227", neutral: "#4c5561" },
    typography: { heading: "Geist", body: "Geist" },
  },
  light: {
    ...base,
    name: "Solar Clean Energia Renovável Ltda. ME",
    tagline: "Usinas fotovoltaicas para o setor público",
    logo: wideLogo,
    colors: { primary: "#f6c445", secondary: "#2b6cb0" },
  },
  nameOnly: { name: "Ateliê Lume Arquitetura" },
} satisfies Record<string, Brand>;

export const declaration = (): readonly ComposeNode[] => [
  Stack(
    [
      Heading("Declaração de inexistência de fato impeditivo", {
        fontSize: 15,
        textAlign: "center",
        margin: [0, 0, 18, 0],
      }),
      ...[
        "A empresa acima qualificada, por intermédio de seu representante legal, declara, sob as penas da lei, que até a presente data inexistem fatos impeditivos para sua habilitação no presente processo licitatório, ciente da obrigatoriedade de declarar ocorrências posteriores.",
        "Declara, ainda, que não emprega menor de dezoito anos em trabalho noturno, perigoso ou insalubre e não emprega menor de dezesseis anos, salvo na condição de aprendiz, a partir de quatorze anos, nos termos do art. 7º, XXXIII, da Constituição Federal.",
        "Por ser expressão da verdade, firma a presente declaração para que produza seus efeitos legais.",
      ].map((body) => Paragraph(body, { textAlign: "justify", textIndent: 36, lineHeight: 1.6 })),
      KeepTogether(
        [
          Text("São Paulo, 30 de novembro de 2026", {
            color: "muted",
            fontSize: 9.5,
            textAlign: "center",
          }),
          SignatureField("assinatura-declarante", { height: 46, width: 240 }),
          Rule({ width: 240, background: "muted", height: 0.6 }),
          Text("Representante legal", { fontSize: 9, color: "muted", textAlign: "center" }),
        ],
        { gap: 6, margin: [28, 0, 0, 0], align: "center" },
      ),
    ],
    { gap: 10 },
  ),
];

const clause = (number: string, title: string, body: string): ComposeNode =>
  KeepTogether(
    [
      Row(
        [
          Text(number, {
            width: 28,
            shrink: 0,
            color: "accent",
            fontWeight: 700,
          }),
          Heading(title, { fontSize: 12, grow: 1 }),
        ],
        { align: "baseline" },
      ),
      Paragraph(body, { textAlign: "justify", margin: [0, 0, 0, 28] }),
    ],
    { gap: 4 },
  );

const items = (page: number) =>
  Table(
    [
      Row(
        ["Item", "Descrição", "Qtd.", "Valor (R$)"].map((label, index) =>
          Text(label, {
            fontSize: "caption",
            fontWeight: 700,
            color: "muted",
            letterSpacing: 0.6,
            width: [36, 260, 48, 90][index],
            grow: index === 1 ? 1 : 0,
            textAlign: index > 1 ? "right" : "left",
          }),
        ),
        { gap: 8, padding: [0, 0, 5, 0] },
      ),
      Rule({ background: "ink", height: 0.6 }),
    ],
    Array.from({ length: 6 }, (_, row) =>
      Stack([
        Row(
          [
            `${page}.${row + 1}`,
            `Serviço de manutenção preventiva e corretiva — lote ${row + 1}`,
            String(4 + row),
            `${(12_480 + row * 1_215).toLocaleString("pt-BR")},00`,
          ].map((value, index) =>
            Text(value, {
              fontSize: 9.5,
              width: [36, 260, 48, 90][index],
              grow: index === 1 ? 1 : 0,
              textAlign: index > 1 ? "right" : "left",
            }),
          ),
          { gap: 8, padding: [5, 0, 5, 0] },
        ),
        Rule(),
      ]),
    ),
    { gap: 0 },
  );

export const proposal = (pages: number): readonly ComposeNode[] => [
  Stack(
    [
      Stack(
        [
          Heading("Proposta de preços", { fontSize: 22 }),
          Paragraph(
            [
              Span("À Prefeitura Municipal de São José dos Campos", {
                fontWeight: 700,
              }),
              " — Comissão Permanente de Licitação. Apresentamos nossa proposta para a contratação de serviços continuados de manutenção predial, nos termos do edital e seus anexos.",
            ],
            { color: "muted" },
          ),
        ],
        { gap: 6 },
      ),
      ...Array.from({ length: pages }, (_, page) =>
        Stack(
          [
            clause(
              String(page * 3 + 1).padStart(2, "0"),
              "Objeto e escopo",
              "A proponente executará os serviços descritos no Termo de Referência, com equipe técnica própria, fornecimento de materiais e ferramental, observando as normas técnicas aplicáveis e as condições de segurança do trabalho exigidas pelo órgão contratante.",
            ),
            items(page + 1),
            clause(
              String(page * 3 + 2).padStart(2, "0"),
              "Prazo e condições de execução",
              "O prazo de vigência é de doze meses, contados da assinatura do contrato, prorrogável na forma da lei. As ordens de serviço serão atendidas em até 48 horas, e os chamados emergenciais em até 4 horas, inclusive aos finais de semana e feriados.",
            ),
            clause(
              String(page * 3 + 3).padStart(2, "0"),
              "Validade e declarações",
              "Esta proposta tem validade de 60 dias. Declaramos que nos preços estão incluídos todos os custos diretos e indiretos, tributos, encargos sociais e trabalhistas, seguros e quaisquer despesas necessárias ao cumprimento integral do objeto.",
            ),
          ],
          { gap: 16 },
        ),
      ),
      KeepTogether(
        [
          Text("São Paulo, 30 de novembro de 2026", {
            color: "muted",
            fontSize: 9.5,
          }),
          SignatureField("assinatura-representante", {
            height: 46,
            width: 240,
          }),
          Rule({ width: 240, background: "muted", height: 0.6 }),
          Text("Representante legal", { fontSize: 9, color: "muted" }),
        ],
        { gap: 6 },
      ),
    ],
    { gap: 20 },
  ),
];

const VERB_COORDS = [2, 2, 6, 0, 4];

type Rgba = readonly [number, number, number, number];

type WalkOp =
  | { readonly kind: "none" }
  | { readonly kind: "stroke"; readonly at: number }
  | { readonly kind: "fill"; readonly at: number }
  | { readonly kind: "color"; readonly color: Rgba }
  | { readonly kind: "rotated" }
  | { readonly kind: "path"; readonly width: number; readonly height: number }
  | { readonly kind: "text"; readonly at: number }
  | { readonly kind: "image"; readonly at: number };

const none: WalkOp = { kind: "none" };

const pathBounds = (view: DataView, verbsAt: number, verbCount: number, coordsAt: number) => {
  const needs = Array.from(
    { length: verbCount },
    (_, index) => VERB_COORDS[view.getUint8(verbsAt + index)] ?? 0,
  );
  const points = needs.reduce<{ readonly at: number; readonly points: Array<[number, number]> }>(
    ({ at, points: found }, needed) => {
      found.push(
        ...Array.from({ length: needed / 2 }, (_, pair): [number, number] => [
          view.getFloat32(at + pair * 2 * 4, true),
          view.getFloat32(at + (pair * 2 + 1) * 4, true),
        ]),
      );
      return { at: at + needed * 4, points: found };
    },
    { at: coordsAt, points: [] },
  ).points;
  const bounds = points.reduce(
    (box, [x, y]) => ({
      minX: Math.min(box.minX, x),
      minY: Math.min(box.minY, y),
      maxX: Math.max(box.maxX, x),
      maxY: Math.max(box.maxY, y),
    }),
    {
      minX: Number.POSITIVE_INFINITY,
      minY: Number.POSITIVE_INFINITY,
      maxX: Number.NEGATIVE_INFINITY,
      maxY: Number.NEGATIVE_INFINITY,
    },
  );
  return { width: bounds.maxX - bounds.minX, height: bounds.maxY - bounds.minY };
};

const readOp = (reader: DisplayListReader, ops: Uint8Array, view: DataView): WalkOp => {
  const code = reader.u8();
  switch (code) {
    case 6:
      return { kind: "stroke", at: reader.offset };
    case 1:
    case 2:
    case 18:
      return none;
    case 5:
    case 7:
    case 11:
    case 12:
    case 15:
      reader.claim(1);
      return code === 5 ? { kind: "fill", at: reader.offset } : none;
    case 8:
    case 9:
    case 10:
    case 13: {
      const at = reader.claim(4);
      return code === 8 && at !== undefined
        ? {
            kind: "color",
            color: [ops[at] ?? 0, ops[at + 1] ?? 0, ops[at + 2] ?? 0, ops[at + 3] ?? 0],
          }
        : none;
    }
    case 3: {
      const matrix = [
        reader.f32(),
        reader.f32(),
        reader.f32(),
        reader.f32(),
        reader.f32(),
        reader.f32(),
      ];
      return Math.abs(matrix[1] ?? 0) > 0.05 || Math.abs(matrix[2] ?? 0) > 0.05
        ? { kind: "rotated" }
        : none;
    }
    case 4: {
      const verbCount = reader.u32();
      const verbsAt = reader.claim(verbCount);
      const coordCount = reader.u32();
      const coordsAt = reader.claim(coordCount * 4);
      if (verbsAt === undefined || coordsAt === undefined) return none;
      return { kind: "path", ...pathBounds(view, verbsAt, verbCount, coordsAt) };
    }
    case 16: {
      reader.u32();
      const verbCount = reader.u32();
      reader.claim(verbCount);
      reader.claim(reader.u32() * 4);
      return none;
    }
    case 17:
      reader.claim(1 + 4 + 24);
      return { kind: "text", at: reader.offset };
    case 14:
      reader.claim(reader.u32() * 4 + 4);
      return none;
    case 19: {
      const at = reader.offset;
      reader.claim(1 + 24 + 4);
      reader.claim(reader.u32());
      return { kind: "text", at };
    }
    case 20: {
      const at = reader.offset;
      reader.claim(1 + 1 + 4 * 6 + 3 + 1);
      return { kind: "image", at };
    }
    case 21: {
      reader.claim(1 + 4 * 6);
      reader.claim(reader.u32() * 8);
      return none;
    }
    case 22:
    case 23: {
      reader.claim(1 + 4 * 6 + 24);
      reader.claim(reader.u32() * 8);
      return none;
    }
    default:
      reader.fail();
      return none;
  }
};

const firstAt = (ops: ReadonlyArray<WalkOp>, kind: "stroke" | "text" | "image"): number => {
  const found = ops.find((op) => op.kind === kind);
  return found !== undefined && "at" in found ? found.at : -1;
};

export const walk = (ops: Uint8Array) => {
  const view = new DataView(ops.buffer, ops.byteOffset, ops.byteLength);
  const reader = new DisplayListReader(ops);
  const decoded: WalkOp[] = [];
  while (!reader.done) decoded.push(readOp(reader, ops, view));
  const colors = decoded.flatMap((op) => (op.kind === "color" ? [op.color] : []));
  const painted = decoded.reduce<{
    readonly fillColor: Rgba;
    readonly path: { readonly width: number; readonly height: number } | undefined;
    readonly shapes: Array<{
      readonly color: Rgba;
      readonly width: number;
      readonly height: number;
      readonly at: number;
    }>;
  }>(
    (state, op) => {
      if (op.kind === "color") return { ...state, fillColor: op.color };
      if (op.kind === "path") return { ...state, path: { width: op.width, height: op.height } };
      if (op.kind === "fill" && state.path !== undefined) {
        state.shapes.push({ color: state.fillColor, ...state.path, at: op.at });
      }
      return state;
    },
    { fillColor: [0, 0, 0, 0], path: undefined, shapes: [] },
  );
  const shapes = painted.shapes;
  return {
    colors,
    failed: reader.failed,
    fills: shapes.map(({ color }) => color),
    imageAt: firstAt(decoded, "image"),
    rotated: decoded.some((op) => op.kind === "rotated"),
    shapes,
    strokeAt: firstAt(decoded, "stroke"),
    textAt: firstAt(decoded, "text"),
    thin: shapes
      .filter(({ width, height }) => height > 0.2 && height < 4 && width > 20)
      .map(({ height }) => height),
  };
};
