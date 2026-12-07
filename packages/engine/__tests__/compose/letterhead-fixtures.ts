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

const chunk = (type: string, data: Uint8Array) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
};

const encodePng = (width: number, height: number, rgba: Uint8Array) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1)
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
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      for (const stroke of strokes) {
        const near = Math.min(
          ...stroke.segments.map((segment) => distance(x + 0.5, y + 0.5, segment)),
        );
        const alpha = Math.max(0, Math.min(1, stroke.radius - near + 0.5));
        if (alpha <= 0) continue;
        const at = (y * width + x) * 4;
        const previous = (rgba[at + 3] ?? 0) / 255;
        const total = alpha + previous * (1 - alpha);
        for (let channel = 0; channel < 3; channel += 1)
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
          Text("PROPOSTA COMERCIAL  ·  PREGÃO ELETRÔNICO Nº 90.014/2026", {
            fontSize: "caption",
            fontWeight: 700,
            letterSpacing: 1.1,
            color: "accent",
          }),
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

export const walk = (ops: Uint8Array) => {
  const view = new DataView(ops.buffer, ops.byteOffset, ops.byteLength);
  let offset = 0;
  let failed = false;
  const claim = (length: number) => {
    const at = offset;
    if (failed || at + length > ops.byteLength) {
      failed = true;
      offset = ops.byteLength;
      return undefined;
    }
    offset = at + length;
    return at;
  };
  const u8 = () => {
    const at = claim(1);
    return at === undefined ? 0 : view.getUint8(at);
  };
  const u32 = () => {
    const at = claim(4);
    return at === undefined ? 0 : view.getUint32(at, true);
  };
  const f32 = () => {
    const at = claim(4);
    return at === undefined ? 0 : view.getFloat32(at, true);
  };
  const colors: Array<readonly [number, number, number, number]> = [];
  const fills: Array<readonly [number, number, number, number]> = [];
  const thin: number[] = [];
  const shapes: Array<{
    readonly color: readonly [number, number, number, number];
    readonly width: number;
    readonly height: number;
    readonly at: number;
  }> = [];
  let textAt = -1;
  let strokeAt = -1;
  let imageAt = -1;
  let rotated = false;
  let fillColor: readonly [number, number, number, number] = [0, 0, 0, 0];
  let path: { readonly width: number; readonly height: number } | undefined;
  while (offset < ops.byteLength && !failed) {
    const code = u8();
    switch (code) {
      case 6:
        if (strokeAt < 0) strokeAt = offset;
        break;
      case 1:
      case 2:
      case 18:
        break;
      case 5:
      case 7:
      case 11:
      case 12:
      case 15:
        claim(1);
        if (code === 5 && path !== undefined) {
          fills.push(fillColor);
          shapes.push({ color: fillColor, ...path, at: offset });
          if (path.height > 0.2 && path.height < 4 && path.width > 20) thin.push(path.height);
        }
        break;
      case 8:
      case 9:
      case 10:
      case 13: {
        const at = claim(4);
        if (code === 8 && at !== undefined) {
          fillColor = [ops[at] ?? 0, ops[at + 1] ?? 0, ops[at + 2] ?? 0, ops[at + 3] ?? 0];
          colors.push(fillColor);
        }
        break;
      }
      case 3: {
        const matrix = [f32(), f32(), f32(), f32(), f32(), f32()];
        if (Math.abs(matrix[1] ?? 0) > 0.05 || Math.abs(matrix[2] ?? 0) > 0.05) rotated = true;
        break;
      }
      case 4: {
        const verbCount = u32();
        const verbsAt = claim(verbCount);
        const coordCount = u32();
        const coordsAt = claim(coordCount * 4);
        if (verbsAt === undefined || coordsAt === undefined) break;
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        let cursor = coordsAt;
        for (let index = 0; index < verbCount; index += 1) {
          const needed = VERB_COORDS[view.getUint8(verbsAt + index)] ?? 0;
          for (let pair = 0; pair < needed; pair += 2) {
            const x = view.getFloat32(cursor + pair * 4, true);
            const y = view.getFloat32(cursor + (pair + 1) * 4, true);
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
          }
          cursor += needed * 4;
        }
        path = { width: maxX - minX, height: maxY - minY };
        break;
      }
      case 16:
        u32();
        {
          const verbCount = u32();
          claim(verbCount);
          claim(u32() * 4);
        }
        break;
      case 17:
        claim(1 + 4 + 24);
        if (textAt < 0) textAt = offset;
        break;
      case 14:
        claim(u32() * 4 + 4);
        break;
      case 19: {
        if (textAt < 0) textAt = offset;
        claim(1 + 24 + 4);
        claim(u32());
        break;
      }
      case 20:
        if (imageAt < 0) imageAt = offset;
        claim(1 + 1 + 4 * 6 + 3 + 1);
        break;
      case 21: {
        claim(1 + 4 * 6);
        const count = u32();
        claim(count * 8);
        break;
      }
      case 22:
      case 23: {
        claim(1 + 4 * 6 + 24);
        const count = u32();
        claim(count * 8);
        break;
      }
      default:
        failed = true;
    }
  }
  return { colors, failed, fills, imageAt, rotated, shapes, strokeAt, textAt, thin };
};
