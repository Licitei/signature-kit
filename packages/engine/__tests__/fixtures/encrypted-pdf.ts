import { Buffer } from "node:buffer";

const id = "<31415926535897932384626433832795>";
export const encryptedTrailer = ` /Encrypt 7 0 R /ID [${id}${id}]`;
export const contents =
  "1 w 20 120 200 40 re S 120 120 m 120 160 l S 20 140 m 220 140 l S BT /F1 12 Tf 30 147 Td (Item) Tj 100 0 Td (Price) Tj -100 -20 Td (Book) Tj 100 0 Td (10) Tj ET";

export const stream = (data: Buffer, entries: string): string =>
  `<< /Length ${data.length}${entries} >>\nstream\n${data.toString("latin1")}\nendstream`;

export const link = (uri: string): string =>
  `<< /Type /Annot /Subtype /Link /Rect [0 0 40 40] /A << /S /URI /URI ${uri} >> >>`;

export const pageObjects = (content: Buffer, uri: string, streamFilters: string): Array<string> => [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 5 0 R /Resources << /Font << /F1 6 0 R >> >> /Annots [4 0 R] >>",
  link(uri),
  stream(content, streamFilters),
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
];

export const indirect = (number: number, body: string): string =>
  `${number} 0 obj\n${body}\nendobj\n`;

export const xrefTablePdf = (
  objects: ReadonlyArray<string>,
  trailer = "",
  omittedObject?: number,
): Buffer => {
  const header = "%PDF-1.7\n";
  const bodies = objects.map((body, index) => indirect(index + 1, body));
  const starts = bodies.reduce(
    (list, body) => {
      list.push((list.at(-1) ?? 0) + body.length);
      return list;
    },
    [header.length],
  );
  const offsets = bodies.map((_, index) =>
    index + 1 === omittedObject
      ? "0000000000 00000 f \n"
      : `${String(starts[index] ?? 0).padStart(10, "0")} 00000 n \n`,
  );
  const xref = starts.at(-1) ?? header.length;
  const size = objects.length + 1;
  return Buffer.from(
    `${header}${bodies.join("")}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${size} /Root 1 0 R${trailer} >>\nstartxref\n${xref}\n%%EOF\n`,
    "latin1",
  );
};

export const pdf = (
  content: Buffer,
  uri: string,
  encryption?: string,
  streamFilters = encryption === undefined ? "" : " /Filter /FlateDecode",
): Uint8Array => {
  const objects = pageObjects(content, uri, streamFilters);
  return encryption === undefined
    ? xrefTablePdf(objects)
    : xrefTablePdf([...objects, encryption], encryptedTrailer);
};

export const vectors = {
  r2: {
    uri: "<4f12a908a7b96b599b10915932d4073ff5d3d18d>",
    content:
      "d2a1b8340024ec0293a0f34da5092a93e2d573c1c005fc711b12c829745f092bdc101c0f37003b61e6fc65066568464ac60da87c26dc6ae398d214ad4f094a9c3018fa3ca26a43526b556b6742d28d8ba9d42e960ac929ac78df07ef103b46e3f7d82913cce35279c657d10d",
    dictionary:
      "<< /Filter /Standard /Length 40 /O <a0b130ed69fe55902dc33d8c602379c856fe7ed15e9d8e0bacd7367a5f67b6dc> /P -4 /R 2 /U <e0dcfef423e881eb379f48274cf2f6c4deb74ca157e4a2ed17813dfddf601617> /V 1 >>",
  },
  r3: {
    uri: "<b956856ecffda3e9323599147078a1acadd66a49>",
    content:
      "6d313e808b3f945ecc882a2eae297b0368d53b02d66a3b1b20d8ff9025c4d3c3ca233e4ce428e42f351e574c2d28d1267737040376cb694927b17ac3007056f6cc92e37452126263b23897656fee781d093f4616d3f65750a4f374aa8ce9dba896aa637f46d21b47f9f71918",
    dictionary:
      "<< /Filter /Standard /Length 128 /O <5a0c0b55deda723d6a1a77ca020e0bf91273d02733c4748c700d9eb9a6d68a09> /P -4 /R 3 /U <7556a3ea1d7266be2635f8b0c1eb48ab0021446990b9e4114071a4d9104984c1> /V 2 >>",
  },
  r4rc4: {
    uri: "<67c267d4b551c3b5a323c3c3b718e26febe5d152>",
    content:
      "e1ba820c5305fce67df8039af4da1b4a8a67965bdfb29ae0ec1fd09f7410efd65710e2aa7963408e4a3599da329c69e598fee68e7cc796b925b0f60cd704ac32dc29c59f7459158f00389781950bbb597ee681a90c7acbc6d0787c0113773c4f5d3dae616a55082396a65f5e",
    dictionary:
      "<< /CF << /StdCF << /AuthEvent /DocOpen /CFM /V2 /Length 16 >> >> /EncryptMetadata false /Filter /Standard /Length 128 /O <5a0c0b55deda723d6a1a77ca020e0bf91273d02733c4748c700d9eb9a6d68a09> /OE <> /P -4 /R 4 /StmF /StdCF /StrF /StdCF /U <62b93ce6d50b4f87ebceae9507cc498e0021446990b9e4114071a4d9104984c1> /UE <> /V 4 >>",
  },
  r4aes: {
    uri: "<0e1c2a38465462707e8c9aa8b6c4d2e0a855eb54e095518e6bd6fab9d7d7b3cf45e104d546d80485550b7a1191c6f9b7>",
    content:
      "0e1c2a38465462707e8c9aa8b6c4d2e0db4f7853f5e2f47456927395c5850459dc16dbf12c0700e5b5e30c8b22231a2914ff78041ed4395d7d81ae37daceea24e89aa7c7956d75bbb01217441266f7fdf150d7f98b37565da339833385cfca10134778a8af002791c98f3e4d2e6c6bc842bee258d6c96a605c69759782d0860e",
    dictionary:
      "<< /CF << /StdCF << /AuthEvent /DocOpen /CFM /AESV2 /Length 16 >> >> /Filter /Standard /Length 128 /O <5a0c0b55deda723d6a1a77ca020e0bf91273d02733c4748c700d9eb9a6d68a09> /OE <> /P -4 /R 4 /StmF /StdCF /StrF /StdCF /U <7556a3ea1d7266be2635f8b0c1eb48ab0021446990b9e4114071a4d9104984c1> /UE <> /V 4 >>",
  },
  r6: {
    uri: "<0e1c2a38465462707e8c9aa8b6c4d2e0f574471ad71c03252fbfd15cca1b48177ddfb44ba010148dc81c843e587df5e2>",
    content:
      "0e1c2a38465462707e8c9aa8b6c4d2e0b8158e0d9acc5f9cd66f93f324b37f3eb4ed93b0df59d66b8534c8a8bb8edebc5ffaf8ba04c8a518039e93e9648e11e002fe039f903900101df5f3c4129392806411b5b513cb10151eba1c20d959488ca8228385903f121e58c9c15941e2cd5f2ea1bc716df5d2a019bebfa7bf9f9c6d",
    dictionary:
      "<< /CF << /StdCF << /AuthEvent /DocOpen /CFM /AESV3 /Length 32 >> >> /Filter /Standard /Length 256 /O <cd8ccfac99ff5d10d94eef8e1cbab66598296ae05ee414353f05579cc3311fed28f256297c08efa7e9dff45fa79db51b> /OE <26fa174c0a1e845e28c06b58d64cfb33bcdbd15b21e8ae32694766b9bcca9228> /P -4 /Perms <de892da4b03480a1dcc2950c60917329> /R 6 /StmF /StdCF /StrF /StdCF /U <c0da6e8ec122099abc7562a19c9730d71e3cb985fbfd0b20fb6b658befe774b67bd82e31eee7d3951fe71609b7e2f8ec> /UE <6e12d7ab9b9a29204af44ad1e08fbbe3bd3af5dae16482175276a0f5da5684a1> /V 5 >>",
  },
  locked: {
    uri: "<0e1c2a38465462707e8c9aa8b6c4d2e02224c115a46ef184b602a239c2b0ef6458e7ae935e04ec7b3d1c3f89e54fac41>",
    content:
      "0e1c2a38465462707e8c9aa8b6c4d2e0377d2c81ecebd4c316598dd291c85c3778bb7ff33f88652138d599f1e6f52d9e82f706b80da41341b292b30be8200621d13e587fb9fff550c4b6dd2e40adfd3320e21dda05f4a35f002908d520cbb23a1a38af9da82cb54c5ba9f9013493fefefa21b30ceb3ade5215e61f832aee9d4a",
    dictionary:
      "<< /CF << /StdCF << /AuthEvent /DocOpen /CFM /AESV3 /Length 32 >> >> /Filter /Standard /Length 256 /O <a64e038da70c77fd9d839b4c440bfe1b8be021b4dc5b1b09bce46fdaf531cabf965b9750fb2f636c73e2f5a3ea00567a> /OE <c9f6dc0ecb65a73364ab4a4dd11a3f0490d2e897dd291530929b610d1969e3dd> /P -4 /Perms <536ffee20714c4475d8a2cfc47ae4314> /R 6 /StmF /StdCF /StrF /StdCF /U <5c492b5d3b64454a2e9c6dd6e308c1b29d014a5199c6174d933b01cf8ee28157662619bb909121463e6282a34b6d601d> /UE <972b11fb07a2929a3ded309d8f5a3a60927d8a2645c2d0f46042d3e9c175beee> /V 5 >>",
  },
};

export const fixture = (vector: (typeof vectors)[keyof typeof vectors]): Uint8Array =>
  pdf(Buffer.from(vector.content, "hex"), vector.uri, vector.dictionary);
