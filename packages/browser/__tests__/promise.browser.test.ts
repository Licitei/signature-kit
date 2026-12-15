import { createViewerController } from "@signature-kit/browser/viewer";
import { Document, Page, Rubric, SignatureField, Text } from "@signature-kit/engine/compose";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import {
  createSharedClient,
  openViewer,
  paintThumbnail,
  openClient,
  openSigningClient,
  mountPage,
  paintPageToCanvas,
} from "@signature-kit/browser/promise";
import type { SignatureKitEvent } from "@signature-kit/browser/promise";
import { pdfObjects } from "../../../tooling/testing/fixtures/local/pdf.js";
import personUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?inline";
import companyUrl from "../../../tooling/testing/fixtures/cosign/ecnpj.p12?inline";
import contractUrl from "../../../tooling/testing/fixtures/cosign/contract.pdf?url";

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const blob = async (url: string) => (await fetch(url)).blob();

it("composes, mounts, signs, co-signs and validates on the default worker without exposing the document in events", async () => {
  const events: SignatureKitEvent[] = [];
  const subscribed: SignatureKitEvent[] = [];
  await using client = await openClient({
    createWorker,
    prewarmOnIdle: true,
    onEvent: (event) => events.push(event),
    telemetry: { sampleRate: 1, appVersion: "1.2.3" },
  });
  expect(client.offscreenCanvas).toBe(true);
  expect(client.onlineValidation).toBe(false);
  expect(client.persistence).toBe(false);
  const unsubscribe = client.onEvent((event) => subscribed.push(event));
  const person = new File([await blob(personUrl)], "confidential.p12");
  await expect(client.openA1(person, "wrong")).rejects.toMatchObject({ code: "wrongPassword" });
  await using first = await client.openA1({
    pfx: person,
    password: "changeit",
    validateValidity: true,
  });
  const details = await first.details();
  expect(details.serialNumber).toBeTruthy();
  expect(details.cpf).toBeTruthy();
  expect(details).not.toHaveProperty("key");
  const secondPfx = await blob(companyUrl);
  await using pdf = await client.composeDocument({
    markdown: "Licitação confidencial\n\n[Detalhes](https://example.org/)",
    letterhead: {
      design: "minimal",
      brand: { name: "Exemplo", typography: { body: "Plex Serif" } },
    },
    signatories: [
      { id: "one", name: "Primeiro" },
      { id: "two", name: "Segundo" },
    ],
  });
  expect((await pdf.inspect()).pageCount).toBeGreaterThan(0);
  const container = document.createElement("div");
  await using mounted = await mountPage(container, pdf, {
    pageIndex: 0,
    rotation: 90,
    zoom: 1.5,
    devicePixelRatio: 2,
  });
  expect(mounted.viewport.rotation).toBe(90);
  expect(mounted.search("licitacao", { accentInsensitive: false })).toHaveLength(0);
  expect(mounted.search("licitação", { caseInsensitive: false })).toHaveLength(0);
  const matches = mounted.search("licitacao", { activeIndex: 0 });
  expect(matches[0]?.text).toBe("Licitação");
  expect(container.querySelectorAll(".sk-search-highlight-active")).toHaveLength(
    matches[0]?.rects.length ?? 0,
  );
  expect(container.querySelector("span")?.style.transform).toContain("rotate(90deg)");
  const link = container.querySelector("a");
  expect(link?.style.pointerEvents).toBe("auto");
  expect(link?.parentElement?.style.pointerEvents).toBe("none");
  await mounted.close();
  expect(container.childNodes).toHaveLength(0);
  await using preparation = await pdf.prepare({
    session: first,
    signatoryId: "one",
    appearance: {
      kind: "stampConfig",
      config: { layout: "horizontal", fields: ["name", "time", "document"] },
    },
  });
  expect((await preparation.preview.export()).length).toBeGreaterThan(pdf.revision.byteLength);
  await using signed = await preparation.confirm();
  await using second = await client.openA1(secondPfx, "changeit");
  await first.close();
  expect((await second.details()).cnpj).toBeTruthy();
  await expect(first.details()).rejects.toMatchObject({ code: "staleGeneration" });
  await using cosigned = await signed.sign({
    session: second,
    signatoryId: "two",
    stamp: "classic",
  });
  const verified = await cosigned.verify();
  expect(verified.signatures.map((s) => s.integrity)).toEqual(["valid", "valid"]);
  const report = await cosigned.validate();
  expect(report.signatures).toHaveLength(2);
  const bytes = await client.validationReportPdf(report);
  await using reportPdf = await client.openDocument(bytes);
  expect((await reportPdf.inspect()).pageCount).toBeGreaterThan(0);
  unsubscribe();
  const count = subscribed.length;
  expect((await client.extractText(await pdf.export())).text).toContain("Licitação");
  expect(subscribed).toHaveLength(count);
  expect(events.map((e) => e.type)).toEqual(
    expect.arrayContaining([
      "worker.ready",
      "a1.failed",
      "a1.opened",
      "pdf.composed",
      "pdf.rendered",
      "pdf.signed",
      "pdf.validated",
      "parser.parsed",
    ]),
  );
  expect(
    events.every(
      (e) =>
        e.schemaVersion === 1 && e.engineVersion && e.browserVersion && e.appVersion === "1.2.3",
    ),
  ).toBe(true);
  const serialized = JSON.stringify(events);
  for (const privateValue of [
    details.cpf,
    details.subjectName,
    details.fingerprintSha256,
    "confidential.p12",
    "changeit",
    "Licitação",
    "confidencial",
    "example.org",
    pdf.revision.handle,
    first.sessionId,
  ]) {
    if (privateValue !== null) expect(serialized).not.toContain(privateValue);
  }
}, 30000);

it("loads parsers only on demand, shares their instance and preserves input buffers", async ({
  onTestFinished,
}) => {
  await commands.trackLocalRuntimeRequests("start");
  onTestFinished(async () => {
    await commands.trackLocalRuntimeRequests("stop");
  });
  const parserLoads = async () =>
    (await commands.trackLocalRuntimeRequests("read")).filter((url) =>
      new URL(url).pathname.endsWith("/parsers.wasm"),
    );
  const events: SignatureKitEvent[] = [];
  await using client = await openClient({
    createWorker,
    telemetry: { onEvent: (event) => events.push(event), sampleRate: 1, maxEventsPerMinute: 2 },
  });
  await client.prewarm();
  expect(await parserLoads()).toHaveLength(0);
  const [csv, workbook] = await Promise.all([
    client.parsers.writeCsv([["id"], ["private"]]),
    client.writeXlsx({
      sheets: [
        {
          name: "Sheet",
          rows: [{ rowNumber: 1, cells: [{ column: 1, value: { kind: "text", value: "Cell" } }] }],
        },
      ],
    }),
  ]);
  expect((await client.parseCsv(csv)).rows).toEqual([["private"]]);
  expect((await client.parseXlsx(workbook)).sheets[0]?.name).toBe("Sheet");
  expect((await client.extractText(csv, { format: "csv" })).text).toContain("private");
  expect((await client.parseRtf(new Blob(["{\\rtf1 hello}"]))).text).toContain("hello");
  const xml = new TextEncoder().encode(
    "<w:document><w:body><w:p><w:r><w:t>Test</w:t></w:r></w:p></w:body></w:document>",
  );
  expect((await client.scanXml(xml)).events.length).toBeGreaterThan(0);
  const relationships = new TextEncoder().encode(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  const zip = await client.zipCreate([
    { name: "word/document.xml", parts: [xml] },
    { name: "_rels/.rels", parts: [relationships] },
  ]);
  expect((await client.zipList(zip))[0]?.name).toBe("word/document.xml");
  expect(await client.zipReadEntry(zip, "word/document.xml")).toEqual(xml);
  expect((await client.zipExtract(zip))[0]?.bytes).toEqual(xml);
  expect((await client.parseDocx(zip)).blocks).toHaveLength(1);
  expect(await parserLoads()).toHaveLength(1);
  expect(events).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain("private");
}, 20000);

it("adds external rubric widgets and releases aborted or superseded viewer mounts", async () => {
  const controller = new AbortController();
  await using client = await openClient({ createWorker, signal: controller.signal });
  await using source = await client.openPdf(await blob(contractUrl));
  await using withRubric = await source.addRubricFields([
    { name: "rubric-one", page: 0, rect: [60, 60, 106, 82] },
  ]);
  expect((await withRubric.signatureFields()).rubrics[0]?.widgets).toHaveLength(1);
  await using fields = await withRubric.addSignatureFields([
    { name: "signature-one", page: 0, rect: [60, 120, 320, 210] },
  ]);
  await using optimized = await source.optimizeToTarget(100_000);
  expect((await optimized.export()).byteLength).toBeLessThanOrEqual(100_000);
  await using session = await client.openA1(await blob(personUrl), "changeit");
  await using signed = await fields.sign({ session, signatoryId: "one", stamp: "classic" });
  expect((await signed.signatureFields()).rubrics[0]?.stamped).toBe(true);
  expect((await signed.verify()).signatures[0]?.integrity).toBe("valid");
  const container = document.createElement("div");
  const pending = mountPage(container, source);
  const rejected = expect(pending).rejects.toBeDefined();
  const pageAbort = new AbortController();
  await using page = await mountPage(container, source, { signal: pageAbort.signal });
  await rejected;
  expect(page.viewport.width).toBeGreaterThan(0);
  expect(container.querySelectorAll("canvas")).toHaveLength(1);
  pageAbort.abort();
  expect(container.childNodes).toHaveLength(0);
  const canvas = document.createElement("canvas");
  const viewport = await paintPageToCanvas(canvas, source, { rotation: 270 });
  expect(canvas.width).toBe(viewport.width);
  controller.abort();
  await client.close();
  await expect(source.export()).rejects.toMatchObject({ code: "runtimeClosed" });
}, 15000);

it("streams real review events and releases a signing-only worker", async () => {
  const events: SignatureKitEvent[] = [];
  await using client = await openSigningClient({
    createWorker: () =>
      new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" }),
    telemetry: { sampleRate: 0, onEvent: (event) => events.push(event) },
  });
  expect(client.capabilities).toEqual([]);
  await using session = await client.openA1(await blob(personUrl), "changeit");
  await using pdf = await client.openPdf(await blob(contractUrl));
  const batch = await client.prepareBatch({
    session,
    documents: [{ revision: pdf.revision, itemId: "one" }],
    template: {
      policy: "cades",
      field: { kind: "create", name: "Signature", page: 0, rect: [50, 50, 200, 110] },
      appearance: { kind: "none" },
    },
  });
  for await (const event of client.batchEvents(batch.batchId)) {
    if (
      (event._tag === "snapshot" && event.snapshot.state === "reviewing") ||
      (event._tag === "batchStateChanged" && event.state === "reviewing")
    )
      break;
  }
  await client.cancelBatch(batch.batchId);
  await client.releaseBatch(batch.batchId);
  expect(events).toHaveLength(0);
}, 15000);

it("renders an explicit rubric configuration on external widgets without a stamp", async () => {
  await using client = await openClient({ createWorker });
  await using source = await client.openPdf(await blob(contractUrl));
  await using withRubrics = await source.addRubricFields([
    { name: "rubric-one", page: 0, rect: [60, 60, 106, 82] },
    { name: "rubric-one", page: 0, rect: [120, 60, 166, 82] },
    { name: "rubric-one", page: 0, rect: [180, 60, 240, 90] },
  ]);
  await using fields = await withRubrics.addSignatureFields([
    { name: "signature-one", page: 0, rect: [60, 120, 320, 210] },
  ]);
  await using session = await client.openA1(await blob(personUrl), "changeit");
  await using signed = await fields.sign({ session, signatoryId: "one", rubricConfig: "compact" });
  const report = await signed.signatureFields();
  expect(report.rubrics[0]?.widgets).toHaveLength(3);
  expect(report.rubrics[0]?.stamped).toBe(true);
  expect(report.rubrics[0]?.revisionEnd).toBe(report.fields[0]?.signature?.revisionEnd);
  expect((await signed.verify()).signatures[0]?.integrity).toBe("valid");
  await using explicit = await fields.sign({
    session,
    field: { kind: "existing", name: "signature-one" },
    stamp: "classic",
    rubric: {
      kind: "rubricConfig",
      name: "rubric-one",
      config: { layout: "rubric", fields: ["name"] },
      fields: { role: "Gerente" },
    },
  });
  expect((await explicit.signatureFields()).rubrics[0]?.stamped).toBe(true);
}, 20000);

it("mounts custom letterhead artwork without requiring a brand", async () => {
  await using client = await openClient({ createWorker });
  const artwork = new OffscreenCanvas(210, 297);
  const context = artwork.getContext("2d");
  if (context === null) return expect.fail("Canvas unavailable");
  context.fillStyle = "#224466";
  context.fillRect(0, 0, 210, 16);
  const image = new Uint8Array(await (await artwork.convertToBlob()).arrayBuffer());
  await using pdf = await client.composeDocument({
    markdown: "Contrato",
    letterhead: { design: "customImage", image, safeMargins: [72, 36, 72, 36] },
    signatories: [{ id: "ana", name: "Ana" }],
  });
  expect((await pdf.signatureFields()).fields[0]?.name).toBe("signature-ana");
  const canvas = document.createElement("canvas");
  await paintPageToCanvas(canvas, pdf);
  expect(canvas.getContext("2d")?.getImageData(10, 10, 1, 1).data.slice(0, 3)).toEqual(
    new Uint8ClampedArray([34, 68, 102]),
  );
}, 15000);

it("navigates, searches across pages, validates and disposes a DOM viewer", async () => {
  await using client = await openClient({ createWorker });
  await using pdf = await client.composeDocument(
    Document(
      Page([Text("Licitação pública")]),
      Page([Text("Anexo")]),
      Page([Text("LICITAÇÃO e licitação")]),
    ),
  );
  const container = document.createElement("div");
  await using viewer = createViewerController({
    container,
    document: pdf,
    client,
    initialPage: 1,
    devicePixelRatio: 2,
  });
  const seen: number[] = [];
  const unsubscribe = viewer.subscribe((state) => {
    if (state.mounted && !state.rendering) seen.push(state.pageIndex);
  });
  await viewer.mount();
  expect(viewer.getState()).toMatchObject({ pageCount: 3, pageIndex: 1, mounted: true });
  expect(container.textContent).toContain("Anexo");
  await viewer.nextPage();
  await viewer.prevPage();
  expect(seen).toEqual([1, 2, 1]);
  unsubscribe();
  await viewer.goToPage(0);
  await expect(viewer.goToPage(3)).rejects.toMatchObject({ code: "invalidPageIndex" });
  const width = container.querySelector("canvas")?.width ?? 0;
  await viewer.setZoom(1.25);
  expect(container.querySelector("canvas")?.width).toBeGreaterThan(width);
  await viewer.setRotation(90);
  expect(container.querySelector("span")?.style.transform).toContain("rotate(90deg)");
  expect(await viewer.search("licitacao", { accentInsensitive: false })).toHaveLength(0);
  const matches = await viewer.search("licitacao");
  expect(matches.map(({ pageIndex, text }) => [pageIndex, text])).toEqual([
    [0, "Licitação"],
    [2, "LICITAÇÃO"],
    [2, "licitação"],
  ]);
  await viewer.nextMatch();
  expect(viewer.getState()).toMatchObject({ pageIndex: 2, activeMatchIndex: 1 });
  expect(container.querySelectorAll(".sk-search-highlight-active")).toHaveLength(1);
  await viewer.prevMatch();
  await viewer.prevMatch();
  expect(viewer.getState()).toMatchObject({ pageIndex: 2, activeMatchIndex: 2 });
  viewer.clearSearch();
  expect(container.querySelector("mark")).toBeNull();
  const pending = viewer.search("Anexo");
  viewer.clearSearch();
  await pending;
  expect(viewer.getState().matches).toHaveLength(0);
  await Promise.all([viewer.goToPage(0), viewer.goToPage(1)]);
  expect(container.querySelectorAll("canvas")).toHaveLength(1);
  expect(container.textContent).toContain("Anexo");
  const validation = await viewer.validate();
  expect(viewer.getState().validation).toBe(validation);
  await using report = await client.openDocument(
    await viewer.exportValidationReport({ locale: "pt-BR" }),
  );
  expect((await report.inspect()).pageCount).toBeGreaterThan(0);
  await viewer.unmount();
  expect(container.childNodes).toHaveLength(0);
  await viewer.mount();
  expect(container.querySelectorAll("canvas")).toHaveLength(1);
  const last = viewer.nextPage();
  await viewer[Symbol.asyncDispose]();
  await last;
  expect(container.childNodes).toHaveLength(0);
  expect(seen).toEqual([1, 2, 1]);
  await expect(viewer.mount()).rejects.toMatchObject({ code: "runtimeClosed" });
  expect((await pdf.inspect()).pageCount).toBe(3);
}, 30000);

it("shares a single startup, retries failed workers and invalidates disposed clients", async ({
  onTestFinished,
}) => {
  let starts = 0;
  const shared = createSharedClient({
    createWorker: () => {
      starts++;
      return starts === 1 ? new Worker("http://[") : createWorker();
    },
  });
  onTestFinished(shared.dispose);
  await expect(shared.get()).rejects.toMatchObject({ code: "workerUnavailable" });
  const [client, same] = await Promise.all([shared.get(), shared.get()]);
  expect(client).toBe(same);
  expect(starts).toBe(2);
  await client.close();
  const next = await shared.get();
  expect(next.instanceId).not.toBe(client.instanceId);
  await Promise.all([shared.dispose(), shared.dispose()]);
  await expect(next.prewarm()).rejects.toMatchObject({ code: "runtimeClosed" });
  const startup = shared.get();
  const aborted = expect(startup).rejects.toBeDefined();
  await Promise.all([shared.dispose(), shared.dispose(), aborted]);
  expect((await shared.get()).closed).toBe(false);
}, 30000);

it("uses a single worker A1 session for multiple signatures and honors disabled rubrics", async () => {
  const events: SignatureKitEvent[] = [];
  await using client = await openClient({ createWorker, onEvent: (event) => events.push(event) });
  const input = { pfx: await blob(personUrl), password: "changeit", validateValidity: true };
  const details = await client.readA1(input);
  expect(details.cpf).toBeTruthy();
  expect(details).not.toHaveProperty("brazilian");
  const pdf = await client.composePdfBytes(
    Document(
      Page([Rubric("rubric-one", { width: 46 })]),
      Page([SignatureField("signature-one", { width: 208, height: 74 })]),
    ),
  );
  const results = await client.withA1(input, async (signer) => {
    expect(signer.profile.subjectName).toBe(details.subjectName);
    const company = await client.readA1({ ...input, pfx: await blob(companyUrl) });
    expect(company.cnpj).toBeTruthy();
    expect(await signer.details()).toEqual(details);
    const rubrics: ReadonlyArray<false | "auto"> = [false, "auto"];
    return Promise.all(
      rubrics.map((rubric) =>
        signer.signPdf({
          pdf,
          stamp: "classic",
          rubric,
          field: { kind: "auto", fallback: { kind: "lastPage", size: { width: 208, height: 74 } } },
        }),
      ),
    );
  });
  expect(events.filter((event) => event.type === "a1.opened")).toHaveLength(3);
  for (const [index, result] of results.entries()) {
    expect(result.receipt.fieldName).toBe("signature-one");
    await expect(
      client.mergePdfs([{ revision: result.receipt.signedRevision }]),
    ).rejects.toMatchObject({ code: "unknownHandle" });
    await using signed = await client.openPdf(result.pdf);
    expect((await signed.signatureFields()).rubrics[0]?.stamped).toBe(index === 1);
    expect((await signed.verify()).signatures[0]?.integrity).toBe("valid");
  }
  await expect(
    client.withA1(input, (signer) => signer.signPdf({ pdf, signatoryId: "absent" })),
  ).rejects.toMatchObject({ code: "fieldNotFound" });
  const escaped = await client.withA1(input, async (signer) => signer);
  await expect(escaped.details()).rejects.toMatchObject({ code: "staleGeneration" });
}, 30000);

it("mounts owned viewers and closes them on abort, mount failure or disposal", async () => {
  await using client = await openClient({ createWorker });
  const source = await client.composePdfBytes(Document(Page([Text("One")]), Page([Text("Two")])));
  const container = document.createElement("div");
  const controller = new AbortController();
  const closed: boolean[] = [];
  await using viewer = await openViewer({
    client,
    source,
    container,
    initialPage: 1,
    signal: controller.signal,
    onStateChange: (state) => closed.push(state.closed),
  });
  expect(container.textContent).toContain("Two");
  controller.abort();
  await viewer.close();
  expect(closed.filter((value) => value)).toHaveLength(1);
  expect(container.childNodes).toHaveLength(0);
  await expect(viewer.mount()).rejects.toMatchObject({ code: "runtimeClosed" });
  await expect(openViewer({ client, source, container, initialPage: 2 })).rejects.toMatchObject({
    code: "invalidPageIndex",
  });
  await using mounted = await openViewer({ client, source, container });
  await mounted[Symbol.asyncDispose]();
  expect(container.childNodes).toHaveLength(0);
  const canvas = document.createElement("canvas");
  const viewport = await paintThumbnail(canvas, {
    client,
    source,
    pageIndex: 1,
    scale: 0.25,
    rotation: 90,
  });
  expect(canvas.width).toBe(viewport.width);
  expect(canvas.width).toBeGreaterThan(canvas.height);
  await expect(paintThumbnail(canvas, { client, source, pageIndex: 5 })).rejects.toBeDefined();
  const abort = new AbortController();
  const pending = paintThumbnail(canvas, { client, source, signal: abort.signal });
  abort.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
}, 20000);

it("exports composition and byte-budget parts including oversized single pages", async () => {
  await using client = await openClient({ createWorker });
  const source = await client.composePdfBytes(
    Document(Page([Text("First")]), Page([Text("Last")])),
  );
  const fit = await client.fitPdf(source, { maxBytes: source.length * 2, split: true });
  expect(fit.achieved).toBe(true);
  expect(fit.parts).toMatchObject([{ overBudget: false }]);
  const unsplit = await client.fitPdf(source, { maxBytes: 100 });
  expect(unsplit.parts).toMatchObject([{ overBudget: true }]);
  const split = await client.fitPdf(source, { maxBytes: 100, split: true });
  expect(split.achieved).toBe(false);
  expect(split.parts).toHaveLength(2);
  for (const part of split.parts) {
    expect(part.overBudget).toBe(true);
    expect(part.bytes.byteLength).toBeGreaterThan(100);
    await using pdf = await client.openDocument(part.bytes);
    expect((await pdf.inspect()).pageCount).toBe(1);
  }
}, 15000);

it("retains the mounted canvas through an aborted or failed replacement and swaps in one mutation", async ({
  onTestFinished,
}) => {
  await using client = await openClient({ createWorker });
  await using pdf = await client.composeDocument(
    Document(Page([Text("First")]), Page([Text("Last")])),
  );
  const container = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => container.remove());
  container.style.cssText = "overflow:auto;height:100px;width:240px";
  await using first = await mountPage(container, pdf);
  const root = container.firstChild;
  const canvas = container.querySelector("canvas") ?? expect.fail("Missing canvas");
  container.scrollTop = 200;
  const changes: MutationRecord[] = [];
  const observer = new MutationObserver((records) => changes.push(...records));
  onTestFinished(() => observer.disconnect());
  observer.observe(container, { childList: true });
  const controller = new AbortController();
  const aborted = mountPage(container, pdf, { pageIndex: 1, signal: controller.signal });
  const rejection = expect(aborted).rejects.toBeDefined();
  controller.abort();
  await rejection;
  await expect(mountPage(container, pdf, { pageIndex: 2 })).rejects.toBeDefined();
  expect(container.firstChild).toBe(root);
  expect(canvas.width).toBeGreaterThan(0);
  expect(first.search("First")).toHaveLength(1);
  expect(changes).toHaveLength(0);
  const replacing = mountPage(container, pdf, { pageIndex: 1 });
  expect(container.firstChild).toBe(root);
  expect(container.scrollTop).toBe(200);
  await using next = await replacing;
  expect(next.search("Last")).toHaveLength(1);
  expect(container.scrollTop).toBe(200);
  expect(changes).toHaveLength(1);
  expect(changes[0]?.removedNodes[0]).toBe(root);
  expect(changes[0]?.addedNodes[0]).toBe(container.firstChild);
  expect(canvas.width).toBe(0);
  await first.close();
  expect(container.textContent).toContain("Last");
}, 15000);

it("keeps diagnostics and the visible view while redrawing, including after a worker failure", async () => {
  const content = "q 10 0 0 10 0 0 cm BI /W 100000 /H 100000 /CS /G /BPC 8 /F /AHx ID 80> EI Q";
  await using client = await openClient({ createWorker });
  await using pdf = await client.openDocument(
    pdfObjects([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 5 0 R >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
      "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
    ]),
  );
  const container = document.createElement("div");
  await using viewer = createViewerController({ container, document: pdf });
  const mounting = viewer.mount();
  expect(viewer.getState()).toMatchObject({ mounted: false, rendering: true, diagnostics: null });
  await mounting;
  const original = container.firstChild;
  const diagnostics = viewer.getState().diagnostics;
  expect(diagnostics).toEqual({
    truncated: false,
    substitutedImages: 1,
    unsupportedFeatures: expect.any(Array),
  });
  const zoom = viewer.setZoom(2);
  const rotation = viewer.setRotation(90);
  expect(viewer.getState()).toMatchObject({ mounted: true, rendering: true, diagnostics });
  expect(container.firstChild).toBe(original);
  await Promise.all([zoom, rotation]);
  expect(viewer.getState()).toMatchObject({
    mounted: true,
    rendering: false,
    zoom: 2,
    rotation: 90,
  });
  expect(container.firstChild).not.toBe(original);
  await viewer.nextPage();
  expect(viewer.getState().diagnostics?.substitutedImages).toBe(0);
  const last = container.firstChild;
  await pdf.close();
  await expect(viewer.prevPage()).rejects.toMatchObject({ code: "unknownHandle" });
  expect(container.firstChild).toBe(last);
  expect(viewer.getState()).toMatchObject({
    pageIndex: 1,
    mounted: true,
    rendering: false,
    diagnostics: { substitutedImages: 0 },
  });
  await viewer.unmount();
  expect(viewer.getState()).toMatchObject({ mounted: false, rendering: false, diagnostics: null });
  expect(container.childElementCount).toBe(0);
}, 15000);

it("centers the selected result on search and both navigation directions and clears blank queries", async ({
  onTestFinished,
}) => {
  const content = "BT /F 14 Tf 40 700 Td (Target) Tj 0 -500 Td (Target) Tj ET";
  await using client = await openClient({ createWorker });
  await using pdf = await client.openDocument(
    pdfObjects([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 1000] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
    ]),
  );
  const container = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => container.remove());
  container.style.cssText = "overflow:auto;height:120px;width:320px";
  await using viewer = createViewerController({ container, document: pdf });
  await viewer.mount();
  const centered = () =>
    expect
      .poll(() => {
        const active =
          container.querySelector(".sk-search-highlight-active")?.getBoundingClientRect() ??
          expect.fail("Missing active match");
        return Math.abs(
          active.top +
            active.height / 2 -
            container.getBoundingClientRect().top -
            container.clientHeight / 2,
        );
      })
      .toBeLessThan(2);
  expect(await viewer.search("  target  ")).toHaveLength(2);
  expect(viewer.getState().query).toBe("target");
  await centered();
  const first = container.scrollTop;
  await viewer.nextMatch();
  await centered();
  expect(container.scrollTop).toBeGreaterThan(first + 450);
  await viewer.prevMatch();
  await centered();
  expect(await viewer.search("  \t ")).toEqual([]);
  expect(viewer.getState()).toMatchObject({ activeMatchIndex: -1, matches: [], query: "" });
  expect(container.querySelector("mark")).toBeNull();
}, 15000);
