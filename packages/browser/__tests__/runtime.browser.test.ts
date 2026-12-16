import { Document, Page, Rubric, SignatureField, Text } from "@signature-kit/engine/compose";
import { expect, it } from "vitest";
import { commands } from "vitest/browser";
import {
  createViewerController,
  openViewer,
  paintThumbnail,
  mountPage,
  PageMounts,
  paintPage,
} from "@signature-kit/browser/viewer";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import type { RegisteredFont } from "@signature-kit/browser";
import { SignatureKitEvents } from "@signature-kit/engine/events";
import { observed } from "./record.js";
import { observe, scoped } from "./scoped.js";
import type { SignatureKitEvent } from "@signature-kit/engine/events";
import { signingOptions, LocalError } from "@signature-kit/engine/rpc";
import type {
  A1SignDocument,
  A1SessionBinding,
  RevisionRef,
  PdfComposeDocumentInput,
} from "@signature-kit/engine/rpc";
import {
  Cause,
  Duration,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Redacted,
  Scope,
  Stream,
} from "effect";
import { pdfObjects } from "../../../tooling/testing/fixtures/local/pdf.js";
import personUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?inline";
import companyUrl from "../../../tooling/testing/fixtures/cosign/ecnpj.p12?inline";
import contractUrl from "../../../tooling/testing/fixtures/cosign/contract.pdf?url";
import fontUrl from "pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf?url";

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
const fixtureBytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const credentials = (pfx: Uint8Array<ArrayBuffer>, password = "changeit") => ({
  pfx: Redacted.make(pfx),
  password: Redacted.make(password),
});
const prepare = (
  client: LocalClient["Service"],
  revision: RevisionRef,
  { session, ...input }: Omit<A1SignDocument, "pdf"> & { session: A1SessionBinding },
) => {
  const options = signingOptions(input, session);
  return options === undefined
    ? Effect.fail(new LocalError({ code: "fieldNotFound" }))
    : client.preparePdf(revision, options);
};
const sign = Effect.fn(function* (...args: Parameters<typeof prepare>) {
  const [client] = args;
  const prepared = yield* Effect.acquireRelease(
    prepare(...args),
    ({ preparationId, previewRevision }) =>
      Effect.all(
        [client.releasePdf(preparationId), client.releaseDocument(previewRevision.handle)],
        { discard: true },
      ).pipe(Effect.orDie),
  );
  return (yield* client.confirmPdf(prepared.preparationId)).signedRevision;
}, Effect.scoped);
const composeBytes = Effect.fn(function* (
  client: LocalClient["Service"],
  input: PdfComposeDocumentInput,
) {
  const revision = yield* Effect.acquireRelease(client.composeDocument(input), ({ handle }) =>
    client.releaseDocument(handle).pipe(Effect.orDie),
  );
  return yield* client.exportDocument(revision.handle);
}, Effect.scoped);
it("composes, mounts, signs, co-signs and validates on the default worker without exposing the document in events", async () => {
  const events: SignatureKitEvent[] = [];
  const subscribed: SignatureKitEvent[] = [];
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(createWorker, { prewarmOnIdle: true }), {
      events,
      config: { sampleRate: 1, appVersion: "1.2.3" },
      lifecycle: (event) => lifecycle.push(event.type),
    }).pipe(Layer.merge(PageMounts.layer)),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  expect(await runtime.runPromise(client.offscreenCanvas)).toBe(true);
  expect(await runtime.runPromise(client.onlineValidation)).toBe(false);
  const subscription = await runtime.runPromise(Scope.fork(runtime.scope));
  await runtime.runPromise(
    SignatureKitEvents.use((api) => api.subscribe).pipe(
      Effect.flatMap((stream) =>
        Stream.runForEach(stream, (event) => Effect.sync(() => subscribed.push(event))).pipe(
          Effect.forkIn(subscription),
        ),
      ),
      Scope.provide(subscription),
    ),
  );
  const person = new File([await fixtureBytes(personUrl)], "confidential.p12");
  const pfx = new Uint8Array(await person.arrayBuffer());
  await expect(
    runtime.runPromise(client.openA1(credentials(pfx.slice(), "wrong"))),
  ).rejects.toMatchObject({
    code: "wrongPassword",
  });
  const first = await runtime.runPromise(
    client.openA1({ ...credentials(pfx), validateValidity: true }),
  );
  const details = await runtime.runPromise(client.a1Details(first));
  expect(details.serialNumber).toBeTruthy();
  expect(details.cpf).toBeTruthy();
  expect(details).not.toHaveProperty("key");
  const secondPfx = await fixtureBytes(companyUrl);
  const pdf = await runtime.runPromise(
    client.composeDocument({
      markdown: "Licitação confidencial\n\n[Detalhes](https://example.org/)",
      letterhead: {
        design: "minimal",
        brand: { name: "Exemplo", typography: { body: "Plex Serif" } },
      },
      signatories: [
        { id: "one", name: "Primeiro" },
        { id: "two", name: "Segundo" },
      ],
    }),
  );
  expect((await runtime.runPromise(client.inspectPdf(pdf.handle))).pageCount).toBeGreaterThan(0);
  const container = document.createElement("div");
  const mountedScope = scoped(runtime);
  const mounted = await mountedScope.run(
    mountPage(container, pdf, { pageIndex: 0, rotation: 90, zoom: 1.5, devicePixelRatio: 2 }),
  );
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
  await mountedScope.close();
  expect(container.childNodes).toHaveLength(0);
  const preparation = await runtime.runPromise(
    prepare(client, pdf, {
      session: first,
      signatoryId: "one",
      appearance: {
        kind: "stampConfig",
        config: { layout: "horizontal", fields: ["name", "time", "document"] },
      },
    }),
  );
  expect(
    (await runtime.runPromise(client.exportDocument(preparation.previewRevision.handle))).length,
  ).toBeGreaterThan(pdf.byteLength);
  const { signedRevision: signed } = await runtime.runPromise(
    client.confirmPdf(preparation.preparationId),
  );
  const second = await runtime.runPromise(client.openA1(credentials(secondPfx)));
  await runtime.runPromise(client.closeA1(first.generation));
  expect((await runtime.runPromise(client.a1Details(second))).cnpj).toBeTruthy();
  await expect(runtime.runPromise(client.a1Details(first))).rejects.toMatchObject({
    code: "staleGeneration",
  });
  const cosigned = await runtime.runPromise(
    sign(client, signed, {
      session: second,
      signatoryId: "two",
      stamp: "classic",
    }),
  );
  const verified = await runtime.runPromise(client.verifyPdf(cosigned));
  expect(verified.signatures.map((s) => s.integrity)).toEqual(["valid", "valid"]);
  const report = await runtime.runPromise(client.validatePdf(cosigned, { mode: "offline" }));
  expect(report.signatures).toHaveLength(2);
  const bytes = await runtime.runPromise(client.validationReportPdf(report, { locale: "pt-BR" }));
  const reportPdf = await runtime.runPromise(client.openDocument(bytes));
  expect((await runtime.runPromise(client.inspectPdf(reportPdf.handle))).pageCount).toBeGreaterThan(
    0,
  );
  await expect.poll(() => subscribed.length).toBeGreaterThan(0);
  await runtime.runPromise(Scope.close(subscription, Exit.void));
  const count = subscribed.length;
  expect(
    (
      await runtime.runPromise(
        client.extractText(await runtime.runPromise(client.exportDocument(pdf.handle))),
      )
    ).text,
  ).toContain("Licitação");
  expect(subscribed).toHaveLength(count);
  expect(lifecycle).toContain("worker.ready");
  await expect
    .poll(() => events.map((e) => e.type))
    .toEqual(
      expect.arrayContaining([
        "a1.failed",
        "a1.opened",
        "pdf.composed",
        "pdf.rendered",
        "pdf.signed",
        "pdf.validated",
        "parser.parsed",
      ]),
    );
  expect(events.map((e) => e.type)).not.toContain("worker.ready");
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
    pdf.handle,
    first.sessionId,
  ]) {
    if (privateValue !== null) expect(serialized).not.toContain(privateValue);
  }
}, 30000);

it("loads parsers only on demand, shares their instance and transfers dedicated buffers", async ({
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
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(createWorker), {
      events,
      config: { sampleRate: 1, maxEventsPerMinute: 2 },
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await runtime.runPromise(client.prewarm());
  expect(await parserLoads()).toHaveLength(0);
  const [csv, workbook] = await Promise.all([
    runtime.runPromise(client.writeCsv([["id"], ["private"]])),
    runtime.runPromise(
      client.writeXlsx({
        sheets: [
          {
            name: "Sheet",
            rows: [
              { rowNumber: 1, cells: [{ column: 1, value: { kind: "text", value: "Cell" } }] },
            ],
          },
        ],
      }),
    ),
  ]);
  expect((await runtime.runPromise(client.parseCsv(csv.slice()))).rows).toEqual([["private"]]);
  expect((await runtime.runPromise(client.parseXlsx(workbook))).sheets[0]?.name).toBe("Sheet");
  expect(workbook.byteLength).toBe(0);
  expect((await runtime.runPromise(client.extractText(csv, { format: "csv" }))).text).toContain(
    "private",
  );
  expect(
    (
      await runtime.runPromise(
        client.parseRtf(new Uint8Array(await new Blob(["{\\rtf1 hello}"]).arrayBuffer())),
      )
    ).text,
  ).toContain("hello");
  const xml = new TextEncoder().encode(
    "<w:document><w:body><w:p><w:r><w:t>Test</w:t></w:r></w:p></w:body></w:document>",
  );
  expect((await runtime.runPromise(client.scanXml(xml.slice()))).events.length).toBeGreaterThan(0);
  const relationships = new TextEncoder().encode(
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  const zip = await runtime.runPromise(
    client.zipCreate([
      { name: "word/document.xml", parts: [xml.slice()] },
      { name: "_rels/.rels", parts: [relationships] },
    ]),
  );
  expect((await runtime.runPromise(client.zipList(zip.slice())))[0]?.name).toBe(
    "word/document.xml",
  );
  expect(await runtime.runPromise(client.zipReadEntry(zip.slice(), "word/document.xml"))).toEqual(
    xml,
  );
  expect((await runtime.runPromise(client.zipExtract(zip.slice())))[0]?.bytes).toEqual(xml);
  expect((await runtime.runPromise(client.parseDocx(zip))).blocks).toHaveLength(1);
  expect(await parserLoads()).toHaveLength(1);
  await expect.poll(() => events).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain("private");
}, 20000);

it("adds external rubric widgets and releases aborted or superseded viewer mounts", async () => {
  const controller = new AbortController();
  await using runtime = ManagedRuntime.make(
    Layer.merge(localClientLayer(createWorker), PageMounts.layer),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  controller.signal.addEventListener(
    "abort",
    () => {
      void runtime.dispose();
    },
    { once: true },
  );
  const source = await runtime.runPromise(client.openDocument(await fixtureBytes(contractUrl)));
  const withRubric = await runtime.runPromise(
    client.addPdfRubricFields(source, [{ name: "rubric-one", page: 0, rect: [60, 60, 106, 82] }]),
  );
  expect(
    (await runtime.runPromise(client.pdfSignatureFields(withRubric))).rubrics[0]?.widgets,
  ).toHaveLength(1);
  const fields = await runtime.runPromise(
    client.addPdfSignatureFields(withRubric, [
      { name: "signature-one", page: 0, rect: [60, 120, 320, 210] },
    ]),
  );
  const { revision: optimized } = await runtime.runPromise(
    client.optimizePdfToTarget(source, 100_000),
  );
  expect(
    (await runtime.runPromise(client.exportDocument(optimized.handle))).byteLength,
  ).toBeLessThanOrEqual(100_000);
  const session = await runtime.runPromise(
    client.openA1(credentials(await fixtureBytes(personUrl))),
  );
  const signed = await runtime.runPromise(
    sign(client, fields, { session, signatoryId: "one", stamp: "classic" }),
  );
  expect((await runtime.runPromise(client.pdfSignatureFields(signed))).rubrics[0]?.stamped).toBe(
    true,
  );
  expect((await runtime.runPromise(client.verifyPdf(signed))).signatures[0]?.integrity).toBe(
    "valid",
  );
  const container = document.createElement("div");
  const pageAbort = new AbortController();
  const aborted = runtime.runPromiseExit(
    Effect.scoped(Effect.andThen(mountPage(container, source), Effect.never)),
    { signal: pageAbort.signal },
  );
  await expect.poll(() => container.querySelectorAll("canvas").length).toBe(1);
  pageAbort.abort();
  const exit = await aborted;
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(container.childNodes).toHaveLength(0);
  const olderScope = scoped(runtime);
  const pageScope = scoped(runtime);
  const older = olderScope.run(mountPage(container, source));
  const superseded = expect(older).rejects.toBeDefined();
  const page = await pageScope.run(mountPage(container, source, { rotation: 90 }));
  await superseded;
  expect(page.viewport.rotation).toBe(90);
  expect(container.querySelectorAll("canvas")).toHaveLength(1);
  await olderScope.close();
  expect(container.querySelectorAll("canvas")).toHaveLength(1);
  await pageScope.close();
  expect(container.childNodes).toHaveLength(0);
  const canvas = document.createElement("canvas");
  const viewport = await runtime.runPromise(
    paintPage(canvas, { handle: source.handle, pageIndex: 0, scale: 1, rotation: 270 }),
  );
  expect(canvas.width).toBe(viewport.width);
  controller.abort();
  await runtime.dispose();
  await expect(Effect.runPromise(client.exportDocument(source.handle))).rejects.toMatchObject({
    code: "runtimeClosed",
  });
}, 15000);

it("streams real review events and releases a signing-only worker", async () => {
  const events: SignatureKitEvent[] = [];
  await using runtime = ManagedRuntime.make(
    observed(
      localClientLayer(
        () => new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" }),
      ),
      { events, config: { sampleRate: 0 } },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  expect(await runtime.runPromise(client.capabilities)).toEqual([]);
  const session = await runtime.runPromise(
    client.openA1(credentials(await fixtureBytes(personUrl))),
  );
  const pdf = await runtime.runPromise(client.openDocument(await fixtureBytes(contractUrl)));
  const batch = await runtime.runPromise(
    client.prepareBatch({
      session,
      documents: [{ revision: pdf, itemId: "one" }],
      template: {
        policy: "cades",
        field: { kind: "create", name: "Signature", page: 0, rect: [50, 50, 200, 110] },
        appearance: { kind: "none" },
      },
    }),
  );
  for await (const event of Stream.toAsyncIterable(client.batchEvents(batch.batchId))) {
    if (
      (event._tag === "snapshot" && event.snapshot.state === "reviewing") ||
      (event._tag === "batchStateChanged" && event.state === "reviewing")
    )
      break;
  }
  await runtime.runPromise(client.cancelBatch(batch.batchId));
  await runtime.runPromise(client.releaseBatch(batch.batchId));
  expect(events).toHaveLength(0);
}, 15000);

it("renders an explicit rubric configuration on external widgets without a stamp", async () => {
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const source = await runtime.runPromise(client.openDocument(await fixtureBytes(contractUrl)));
  const withRubrics = await runtime.runPromise(
    client.addPdfRubricFields(source, [
      { name: "rubric-one", page: 0, rect: [60, 60, 106, 82] },
      { name: "rubric-one", page: 0, rect: [120, 60, 166, 82] },
      { name: "rubric-one", page: 0, rect: [180, 60, 240, 90] },
    ]),
  );
  const fields = await runtime.runPromise(
    client.addPdfSignatureFields(withRubrics, [
      { name: "signature-one", page: 0, rect: [60, 120, 320, 210] },
    ]),
  );
  const session = await runtime.runPromise(
    client.openA1(credentials(await fixtureBytes(personUrl))),
  );
  const signed = await runtime.runPromise(
    sign(client, fields, { session, signatoryId: "one", rubricConfig: "compact" }),
  );
  const report = await runtime.runPromise(client.pdfSignatureFields(signed));
  expect(report.rubrics[0]?.widgets).toHaveLength(3);
  expect(report.rubrics[0]?.stamped).toBe(true);
  expect(report.rubrics[0]?.revisionEnd).toBe(report.fields[0]?.signature?.revisionEnd);
  expect((await runtime.runPromise(client.verifyPdf(signed))).signatures[0]?.integrity).toBe(
    "valid",
  );
  const explicit = await runtime.runPromise(
    sign(client, fields, {
      session,
      field: { kind: "existing", name: "signature-one" },
      stamp: "classic",
      rubric: {
        kind: "rubricConfig",
        name: "rubric-one",
        config: { layout: "rubric", fields: ["name"] },
        fields: { role: "Gerente" },
      },
    }),
  );
  expect((await runtime.runPromise(client.pdfSignatureFields(explicit))).rubrics[0]?.stamped).toBe(
    true,
  );
}, 20000);

it("mounts custom letterhead artwork without requiring a brand", async () => {
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const artwork = new OffscreenCanvas(210, 297);
  const context = artwork.getContext("2d");
  if (context === null) return expect.fail("Canvas unavailable");
  context.fillStyle = "#224466";
  context.fillRect(0, 0, 210, 16);
  const image = new Uint8Array(await (await artwork.convertToBlob()).arrayBuffer());
  const pdf = await runtime.runPromise(
    client.composeDocument({
      markdown: "Contrato",
      letterhead: { design: "customImage", image, safeMargins: [72, 36, 72, 36] },
      signatories: [{ id: "ana", name: "Ana" }],
    }),
  );
  expect((await runtime.runPromise(client.pdfSignatureFields(pdf))).fields[0]?.name).toBe(
    "signature-ana",
  );
  const canvas = document.createElement("canvas");
  await runtime.runPromise(paintPage(canvas, { handle: pdf.handle, pageIndex: 0, scale: 1 }));
  expect(canvas.getContext("2d")?.getImageData(10, 10, 1, 1).data.slice(0, 3)).toEqual(
    new Uint8ClampedArray([34, 68, 102]),
  );
}, 15000);

it("navigates, searches across pages, validates and disposes a DOM viewer", async () => {
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pdf = await runtime.runPromise(
    client.composeDocument(
      Document(
        Page([Text("Licitação pública")]),
        Page([Text("Anexo")]),
        Page([Text("LICITAÇÃO e licitação")]),
      ),
    ),
  );
  const container = document.createElement("div");
  const owner = scoped(runtime);
  const run = owner.run;
  const viewer = await run(
    createViewerController({ container, revision: pdf, initialPage: 1, devicePixelRatio: 2 }),
  );
  const seen = observe(runtime, viewer.changes);
  const settled = () =>
    seen
      .filter((state) => state.mounted && !state.rendering)
      .map(({ pageIndex }) => pageIndex)
      .filter((pageIndex, index, all) => index === 0 || all[index - 1] !== pageIndex);
  await run(viewer.open);
  expect(await run(viewer.state)).toMatchObject({ pageCount: 3, pageIndex: 1, mounted: true });
  expect(container.textContent).toContain("Anexo");
  await run(viewer.nextPage);
  await run(viewer.prevPage);
  await expect.poll(settled).toEqual([1, 2, 1]);
  await run(viewer.goToPage(0));
  await expect(run(viewer.goToPage(3))).rejects.toMatchObject({ code: "invalidPageIndex" });
  const width = container.querySelector("canvas")?.width ?? 0;
  await run(viewer.setZoom(1.25));
  expect(container.querySelector("canvas")?.width).toBeGreaterThan(width);
  await run(viewer.setRotation(90));
  expect(container.querySelector("span")?.style.transform).toContain("rotate(90deg)");
  expect(await run(viewer.search("licitacao", { accentInsensitive: false }))).toHaveLength(0);
  const matches = await run(viewer.search("licitacao"));
  expect(matches.map(({ pageIndex, text }) => [pageIndex, text])).toEqual([
    [0, "Licitação"],
    [2, "LICITAÇÃO"],
    [2, "licitação"],
  ]);
  await run(viewer.nextMatch);
  expect(await run(viewer.state)).toMatchObject({ pageIndex: 2, activeMatchIndex: 1 });
  expect(container.querySelectorAll(".sk-search-highlight-active")).toHaveLength(1);
  await run(viewer.prevMatch);
  await run(viewer.prevMatch);
  expect(await run(viewer.state)).toMatchObject({ pageIndex: 2, activeMatchIndex: 2 });
  await run(viewer.clearSearch);
  expect(container.querySelector("mark")).toBeNull();
  const pending = run(viewer.search("Anexo"));
  await run(viewer.clearSearch);
  await pending;
  expect((await run(viewer.state)).matches).toHaveLength(0);
  await Promise.all([run(viewer.goToPage(0)), run(viewer.goToPage(1))]);
  expect(container.querySelectorAll("canvas")).toHaveLength(1);
  expect(container.textContent).toContain("Anexo");
  const validation = await run(viewer.validate());
  const validationState = (await run(viewer.state)).validation;
  expect(validationState.status).toBe("ready");
  expect(validationState.status === "ready" && validationState.report).toBe(validation);
  const report = await runtime.runPromise(
    client.openDocument(await run(viewer.exportValidationReport({ locale: "pt-BR" }))),
  );
  expect((await runtime.runPromise(client.inspectPdf(report.handle))).pageCount).toBeGreaterThan(0);
  await run(viewer.detach);
  expect(container.childNodes).toHaveLength(0);
  await run(viewer.attach(container));
  expect(container.querySelectorAll("canvas")).toHaveLength(1);
  const last = run(viewer.nextPage);
  await owner.close();
  await last;
  expect(container.childNodes).toHaveLength(0);
  await expect(run(viewer.open)).rejects.toMatchObject({ code: "runtimeClosed" });
  expect((await runtime.runPromise(client.inspectPdf(pdf.handle))).pageCount).toBe(3);
}, 30000);

it("shares startup and supports retry and disposal at the runtime boundary", async () => {
  const starts: Array<number> = [];
  const layer = localClientLayer(() => {
    starts.push(starts.length + 1);
    return starts.length === 1 ? new Worker("http://[") : createWorker();
  });
  await using failed = ManagedRuntime.make(layer);
  await expect(failed.runPromise(LocalClient.use((api) => api.instanceId))).rejects.toMatchObject({
    code: "workerUnavailable",
  });
  await using shared = ManagedRuntime.make(layer);
  const [client, same] = await Promise.all([
    shared.runPromise(Effect.service(LocalClient)),
    shared.runPromise(Effect.service(LocalClient)),
  ]);
  expect(client).toBe(same);
  expect(starts).toHaveLength(1);
  const [id, sameId] = await Promise.all([
    shared.runPromise(client.instanceId),
    shared.runPromise(same.instanceId),
  ]);
  expect(sameId).toBe(id);
  expect(starts).toHaveLength(2);
  await shared.dispose();
  await using replacement = ManagedRuntime.make(layer);
  const next = await replacement.runPromise(Effect.service(LocalClient));
  expect(await replacement.runPromise(next.instanceId)).not.toBe(id);
  await Promise.all([replacement.dispose(), replacement.dispose()]);
  await expect(Effect.runPromise(next.prewarm())).rejects.toMatchObject({ code: "runtimeClosed" });
  await using startup = ManagedRuntime.make(layer);
  const controller = new AbortController();
  const aborted = expect(
    startup.runPromise(
      LocalClient.use((api) => api.instanceId),
      { signal: controller.signal },
    ),
  ).rejects.toBeDefined();
  controller.abort();
  await Promise.all([startup.dispose(), startup.dispose(), aborted]);
  await using last = ManagedRuntime.make(layer);
  await last.runPromise(LocalClient.use((api) => api.prewarm()));
}, 30000);

it("uses a single worker A1 session for multiple signatures and honors disabled rubrics", async () => {
  const events: SignatureKitEvent[] = [];
  await using runtime = ManagedRuntime.make(
    observed(localClientLayer(createWorker), { events, config: { sampleRate: 1 } }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const bytes = await fixtureBytes(personUrl);
  const input = () => ({ ...credentials(bytes.slice()), validateValidity: true });
  const details = await runtime.runPromise(client.readA1(input()));
  expect(details.cpf).toBeTruthy();
  expect(details).not.toHaveProperty("brazilian");
  const pdf = await runtime.runPromise(
    composeBytes(
      client,
      Document(
        Page([Rubric("rubric-one", { width: 46 })]),
        Page([SignatureField("signature-one", { width: 208, height: 74 })]),
      ),
    ),
  );
  const companyInput = credentials(await fixtureBytes(companyUrl));
  const results = await runtime.runPromise(
    client.withA1(input(), (signer) =>
      Effect.gen(function* () {
        expect(signer.profile.subjectName).toBe(details.subjectName);
        const company = yield* client.readA1(companyInput);
        expect(company.cnpj).toBeTruthy();
        expect(yield* signer.details()).toEqual(details);
        const rubrics: ReadonlyArray<false | "auto"> = [false, "auto"];
        return yield* Effect.forEach(
          rubrics,
          (rubric) =>
            signer.signPdf({
              pdf,
              stamp: "classic",
              rubric,
              field: {
                kind: "auto",
                fallback: { kind: "lastPage", size: { width: 208, height: 74 } },
              },
            }),
          { concurrency: "unbounded" },
        );
      }),
    ),
  );
  await expect.poll(() => events.filter((event) => event.type === "a1.opened")).toHaveLength(3);
  for (const [index, result] of results.entries()) {
    expect(result.receipt.fieldName).toBe("signature-one");
    await expect(
      runtime.runPromise(client.mergePdfs([{ revision: result.receipt.signedRevision }])),
    ).rejects.toMatchObject({ code: "unknownHandle" });
    const signed = await runtime.runPromise(client.openDocument(result.pdf));
    expect((await runtime.runPromise(client.pdfSignatureFields(signed))).rubrics[0]?.stamped).toBe(
      index === 1,
    );
    expect((await runtime.runPromise(client.verifyPdf(signed))).signatures[0]?.integrity).toBe(
      "valid",
    );
  }
  await expect(
    runtime.runPromise(
      client.withA1(input(), (signer) => signer.signPdf({ pdf, signatoryId: "absent" })),
    ),
  ).rejects.toMatchObject({ code: "fieldNotFound" });
  const escaped = await runtime.runPromise(client.withA1(input(), Effect.succeed));
  await expect(runtime.runPromise(escaped.details())).rejects.toMatchObject({
    code: "staleGeneration",
  });
}, 30000);

it("mounts owned viewers and closes them on abort, mount failure or disposal", async () => {
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const source = await runtime.runPromise(
    composeBytes(client, Document(Page([Text("One")]), Page([Text("Two")]))),
  );
  const container = document.createElement("div");
  const owner = scoped(runtime);
  const viewer = await owner.run(openViewer({ source, container, initialPage: 1 }));
  expect(container.textContent).toContain("Two");
  await owner.close();
  expect((await runtime.runPromise(viewer.state)).closed).toBe(true);
  expect(container.childNodes).toHaveLength(0);
  await expect(runtime.runPromise(viewer.open)).rejects.toMatchObject({ code: "runtimeClosed" });
  const failing = scoped(runtime);
  await expect(
    failing.run(openViewer({ source, container, initialPage: 2 })),
  ).rejects.toMatchObject({ code: "invalidPageIndex" });
  expect(container.childNodes).toHaveLength(0);
  await failing.close();
  const mountedScope = scoped(runtime);
  await mountedScope.run(openViewer({ source, container }));
  expect(container.childNodes).toHaveLength(1);
  await mountedScope.close();
  expect(container.childNodes).toHaveLength(0);
  const canvas = document.createElement("canvas");
  const viewport = await runtime.runPromise(
    paintThumbnail(canvas, {
      source,
      pageIndex: 1,
      scale: 0.25,
      rotation: 90,
    }),
  );
  expect(canvas.width).toBe(viewport.width);
  expect(canvas.width).toBeGreaterThan(canvas.height);
  await expect(
    runtime.runPromise(paintThumbnail(canvas, { source, pageIndex: 5 })),
  ).rejects.toBeDefined();
  const abort = new AbortController();
  const pending = runtime.runPromiseExit(paintThumbnail(canvas, { source }), {
    signal: abort.signal,
  });
  abort.abort();
  const interrupted = await pending;
  expect(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause)).toBe(true);
}, 20000);

it("exports composition and byte-budget parts including oversized single pages", async () => {
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const source = await runtime.runPromise(
    composeBytes(client, Document(Page([Text("First")]), Page([Text("Last")]))),
  );
  const fit = await runtime.runPromise(
    client.fitPdf(source, { maxBytes: source.length * 2, split: true }),
  );
  expect(fit.achieved).toBe(true);
  expect(fit.parts).toMatchObject([{ overBudget: false }]);
  const unsplit = await runtime.runPromise(client.fitPdf(source, { maxBytes: 100 }));
  expect(unsplit.parts).toMatchObject([{ overBudget: true }]);
  const split = await runtime.runPromise(client.fitPdf(source, { maxBytes: 100, split: true }));
  expect(split.achieved).toBe(false);
  expect(split.parts).toHaveLength(2);
  for (const part of split.parts) {
    expect(part.overBudget).toBe(true);
    expect(part.bytes.byteLength).toBeGreaterThan(100);
    const pdf = await runtime.runPromise(client.openDocument(part.bytes));
    expect((await runtime.runPromise(client.inspectPdf(pdf.handle))).pageCount).toBe(1);
  }
}, 15000);

it("retains the mounted canvas through an aborted or failed replacement and swaps in one mutation", async ({
  onTestFinished,
}) => {
  await using runtime = ManagedRuntime.make(
    Layer.merge(localClientLayer(createWorker), PageMounts.layer),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pdf = await runtime.runPromise(
    client.composeDocument(Document(Page([Text("First")]), Page([Text("Last")]))),
  );
  const container = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => container.remove());
  container.style.cssText = "overflow:auto;height:100px;width:240px";
  const firstScope = scoped(runtime);
  const first = await firstScope.run(mountPage(container, pdf));
  const root = container.firstChild;
  const canvas = container.querySelector("canvas") ?? expect.fail("Missing canvas");
  container.scrollTop = 200;
  const changes: MutationRecord[] = [];
  const observer = new MutationObserver((records) => changes.push(...records));
  onTestFinished(() => observer.disconnect());
  observer.observe(container, { childList: true });
  const controller = new AbortController();
  const aborted = runtime.runPromiseExit(
    Effect.scoped(mountPage(container, pdf, { pageIndex: 1 })),
    {
      signal: controller.signal,
    },
  );
  controller.abort();
  await aborted;
  await expect(
    runtime.runPromise(Effect.scoped(mountPage(container, pdf, { pageIndex: 2 }))),
  ).rejects.toBeDefined();
  expect(container.firstChild).toBe(root);
  expect(canvas.width).toBeGreaterThan(0);
  expect(first.search("First")).toHaveLength(1);
  expect(changes).toHaveLength(0);
  const nextScope = scoped(runtime);
  const replacing = nextScope.run(mountPage(container, pdf, { pageIndex: 1 }));
  expect(container.firstChild).toBe(root);
  expect(container.scrollTop).toBe(200);
  const next = await replacing;
  expect(next.search("Last")).toHaveLength(1);
  expect(canvas.width).toBe(0);
  expect(container.scrollTop).toBe(200);
  expect(changes).toHaveLength(1);
  expect(changes[0]?.removedNodes[0]).toBe(root);
  expect(changes[0]?.addedNodes[0]).toBe(container.firstChild);
  await firstScope.close();
  expect(canvas.width).toBe(0);
  expect(container.textContent).toContain("Last");
  await nextScope.close();
  expect(container.childNodes).toHaveLength(0);
}, 15000);

it("keeps diagnostics and the visible view while redrawing, including after a worker failure", async () => {
  const content = "q 10 0 0 10 0 0 cm BI /W 100000 /H 100000 /CS /G /BPC 8 /F /AHx ID 80> EI Q";
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pdf = await runtime.runPromise(
    client.openDocument(
      pdfObjects([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 5 0 R >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
        "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
      ]),
    ),
  );
  const container = document.createElement("div");
  await using owner = scoped(runtime);
  const run = owner.run;
  const viewer = await run(createViewerController({ container, revision: pdf }));
  const mounting = run(viewer.open);
  await expect
    .poll(() => run(viewer.state))
    .toMatchObject({ mounted: false, rendering: true, diagnostics: null });
  await mounting;
  const original = container.firstChild;
  const diagnostics = (await run(viewer.state)).diagnostics;
  expect(diagnostics).toEqual({
    truncated: false,
    substitutedImages: 1,
    unsupportedFeatures: expect.any(Array),
  });
  const zoom = run(viewer.setZoom(2));
  const rotation = run(viewer.setRotation(90));
  await expect
    .poll(() => run(viewer.state))
    .toMatchObject({ mounted: true, rendering: true, diagnostics });
  expect(container.firstChild).toBe(original);
  await Promise.all([zoom, rotation]);
  expect(await run(viewer.state)).toMatchObject({
    mounted: true,
    rendering: false,
    zoom: 2,
    rotation: 90,
  });
  expect(container.firstChild).not.toBe(original);
  await run(viewer.nextPage);
  expect((await run(viewer.state)).diagnostics?.substitutedImages).toBe(0);
  const last = container.firstChild;
  await runtime.runPromise(client.releaseDocument(pdf.handle));
  await expect(run(viewer.prevPage)).rejects.toMatchObject({ code: "unknownHandle" });
  expect(container.firstChild).toBe(last);
  expect(await run(viewer.state)).toMatchObject({
    pageIndex: 1,
    mounted: true,
    rendering: false,
    diagnostics: { substitutedImages: 0 },
  });
  await run(viewer.detach);
  expect(await run(viewer.state)).toMatchObject({
    mounted: false,
    rendering: false,
    diagnostics: null,
  });
  expect(container.childElementCount).toBe(0);
}, 15000);

it("centers the selected result on search and both navigation directions and clears blank queries", async ({
  onTestFinished,
}) => {
  const content = "BT /F 14 Tf 40 700 Td (Target) Tj 0 -500 Td (Target) Tj ET";
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const pdf = await runtime.runPromise(
    client.openDocument(
      pdfObjects([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 1000] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
      ]),
    ),
  );
  const container = document.body.appendChild(document.createElement("div"));
  onTestFinished(() => container.remove());
  container.style.cssText = "overflow:auto;height:120px;width:320px";
  await using owner = scoped(runtime);
  const run = owner.run;
  const viewer = await run(createViewerController({ container, revision: pdf }));
  await run(viewer.open);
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
  expect(await run(viewer.search("  target  "))).toHaveLength(2);
  expect((await run(viewer.state)).query).toBe("target");
  await centered();
  const first = container.scrollTop;
  await run(viewer.nextMatch);
  await centered();
  expect(container.scrollTop).toBeGreaterThan(first + 450);
  await run(viewer.prevMatch);
  await centered();
  expect(await run(viewer.search("  \t "))).toEqual([]);
  expect(await run(viewer.state)).toMatchObject({ activeMatchIndex: -1, matches: [], query: "" });
  expect(container.querySelector("mark")).toBeNull();
}, 15000);

it("streams Blob search results and renders a thumbnail through the tools worker", async ({
  onTestFinished,
}) => {
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const bytes = await runtime.runPromise(
    composeBytes(client, Document(Page([Text("First")]), Page([Text("Last LAST")]))),
  );
  const { handle } = await runtime.runPromise(client.openDocument(new Blob([bytes])));
  expect((await runtime.runPromise(client.inspectPdf(handle))).pageCount).toBe(2);
  expect(
    (await runtime.runPromise(client.readPage({ handle, pageIndex: 1 }))).runs
      .map((run) => run.text)
      .join(""),
  ).toContain("Last");
  const results = client.findText({ handle, query: "last", caseInsensitive: true });
  expect(await runtime.runPromise(Stream.runCollect(results))).toEqual([
    { pageIndex: 0, pageCount: 2, matches: [] },
    { pageIndex: 1, pageCount: 2, matches: ["Last", "LAST"] },
  ]);
  expect(await runtime.runPromise(Stream.runCollect(results.pipe(Stream.take(1))))).toHaveLength(1);
  const { bitmap } = await runtime.runPromise(
    client.thumbnail({ handle, pageIndex: 0, scale: 0.2 }),
  );
  onTestFinished(() => bitmap.close());
  expect(bitmap.width).toBeGreaterThan(0);
  await runtime.runPromise(client.releaseDocument(handle));
  await expect(runtime.runPromise(Stream.runDrain(results))).rejects.toMatchObject({
    code: "unknownHandle",
  });
});

it("keeps the signer session through a tools timeout and signs a configured batch", async () => {
  const toolsWorkers: Array<Worker> = [];
  await using runtime = ManagedRuntime.make(
    localClientLayer(
      {
        createSignerWorker: () =>
          new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" }),
        createToolsWorker: () => {
          const worker = createWorker();
          toolsWorkers.push(worker);
          return worker;
        },
      },
      { timeouts: { interactive: Duration.seconds(1) } },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const session = await runtime.runPromise(
    client.openA1(credentials(await fixtureBytes(personUrl))),
  );
  const old = await runtime.runPromise(client.openDocument(await fixtureBytes(contractUrl)));
  toolsWorkers[0]?.terminate();
  await expect(runtime.runPromise(client.inspectPdf(old.handle))).rejects.toMatchObject({
    code: "workerTimeout",
    detail: "interactive",
  });
  expect((await runtime.runPromise(client.a1Details(session))).cpf).toBeTruthy();
  const source = await runtime.runPromise(
    client.composeDocument(
      Document(
        Page([Rubric("rubric-one", { width: 46 })]),
        Page([SignatureField("signature-one", { width: 208, height: 74 })]),
      ),
    ),
  );
  expect(toolsWorkers).toHaveLength(2);
  const batch = await runtime.runPromise(
    client.prepareBatch({
      session,
      documents: [{ itemId: "one", revision: source }],
      template: {
        field: { kind: "existing", name: "signature-one" },
        policy: "cades",
        stampConfig: "classic",
        rubricConfig: "compact",
      },
    }),
  );
  const prepared = batch.items[0]?.preparation ?? expect.fail(JSON.stringify(batch.items));
  await runtime.runPromise(
    client.confirmBatch(batch.batchId, [{ itemId: "one", preparationId: prepared.preparationId }]),
  );
  await runtime.runPromise(Stream.runDrain(client.batchEvents(batch.batchId)));
  const completed = await runtime.runPromise(client.batchSnapshot(batch.batchId));
  const signed =
    completed.items[0]?.receipt?.signedRevision ?? expect.fail(JSON.stringify(completed.items));
  expect((await runtime.runPromise(client.pdfSignatureFields(signed))).rubrics[0]?.stamped).toBe(
    true,
  );
  expect((await runtime.runPromise(client.verifyPdf(signed))).signatures[0]?.integrity).toBe(
    "valid",
  );
  await runtime.runPromise(client.releaseBatch(batch.batchId));
  await runtime.runPromise(client.releaseDocument(source.handle));
}, 30000);

it("carries one stamp render failure across the worker boundary as that item's outcome", async () => {
  await using runtime = ManagedRuntime.make(
    localClientLayer({
      createSignerWorker: () =>
        new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" }),
      createToolsWorker: createWorker,
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const session = await runtime.runPromise(
    client.openA1(credentials(await fixtureBytes(personUrl))),
  );
  const ready = await runtime.runPromise(
    client.composeDocument(
      Document(Page([SignatureField("signature-one", { width: 208, height: 74 })])),
    ),
  );
  const missing = await runtime.runPromise(client.openDocument(await fixtureBytes(contractUrl)));
  const batch = await runtime.runPromise(
    client.prepareBatch({
      session,
      documents: [
        { itemId: "ready", revision: ready },
        { itemId: "missing", revision: missing },
      ],
      template: {
        field: { kind: "existing", name: "signature-one" },
        policy: "cades",
        stampConfig: "classic",
      },
    }),
  );
  const items = new Map(batch.items.map((item) => [item.itemId, item]));
  expect(items.get("ready")).toMatchObject({ state: "ready" });
  expect(items.get("ready")?.preparation).toBeDefined();
  expect(items.get("missing")).toMatchObject({ state: "needsAttention", reason: "fieldNotFound" });
  await runtime.runPromise(client.cancelBatch(batch.batchId));
  await runtime.runPromise(client.releaseBatch(batch.batchId));
  await runtime.runPromise(client.releaseDocument(ready.handle));
  await runtime.runPromise(client.releaseDocument(missing.handle));
}, 30000);

it("invalidates tools-side copies of batch previews when the batch is released", async () => {
  await using runtime = ManagedRuntime.make(
    localClientLayer({
      createSignerWorker: () =>
        new Worker(new URL("../src/signing-worker.ts", import.meta.url), { type: "module" }),
      createToolsWorker: createWorker,
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const session = await runtime.runPromise(
    client.openA1(credentials(await fixtureBytes(personUrl))),
  );
  const source = await runtime.runPromise(client.openDocument(await fixtureBytes(contractUrl)));
  const batch = await runtime.runPromise(
    client.prepareBatch({
      session,
      documents: [{ itemId: "one", revision: source }],
      template: {
        field: { kind: "create", name: "Batch", page: 0, rect: [32, 28, 192, 76] },
        appearance: { kind: "badge" },
        policy: "cades",
      },
    }),
  );
  const prepared = batch.items[0]?.preparation ?? expect.fail(JSON.stringify(batch.items));
  const preview = prepared.previewRevision;
  expect((await runtime.runPromise(client.inspectPdf(preview.handle))).pageCount).toBeGreaterThan(
    0,
  );
  await runtime.runPromise(
    client.confirmBatch(batch.batchId, [{ itemId: "one", preparationId: prepared.preparationId }]),
  );
  await runtime.runPromise(Stream.runDrain(client.batchEvents(batch.batchId)));
  const completed = await runtime.runPromise(client.batchSnapshot(batch.batchId));
  expect(completed.items[0]?.receipt).toBeDefined();
  await runtime.runPromise(client.releaseBatch(batch.batchId));
  await expect(runtime.runPromise(client.inspectPdf(preview.handle))).rejects.toMatchObject({
    _tag: "LocalError",
  });
  await runtime.runPromise(client.releaseDocument(source.handle));
}, 30000);

it("replaces a crashed idle worker before the next request", async () => {
  const workers: Array<Worker> = [];
  const crashing = () => {
    const worker = new Worker(new URL("./crash-worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("error", (error) => error.preventDefault());
    return worker;
  };
  const lifecycle: string[] = [];
  await using runtime = ManagedRuntime.make(
    observed(
      localClientLayer(() => {
        const worker = workers.length === 0 ? crashing() : createWorker();
        workers.push(worker);
        return worker;
      }),
      {
        lifecycle: (event) => lifecycle.push(event.type),
      },
    ),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = await runtime.runPromise(client.instanceId);
  workers[0]?.postMessage("crash");
  await expect.poll(() => runtime.runPromise(client.instanceId), { timeout: 8000 }).not.toBe(id);
  expect(workers).toHaveLength(2);
  await expect.poll(() => lifecycle).toContain("worker.respawned");
  expect(lifecycle).toContain("worker.crashed");
  const pdf = await runtime.runPromise(client.openDocument(await fixtureBytes(contractUrl)));
  expect((await runtime.runPromise(client.inspectPdf(pdf.handle))).pageCount).toBeGreaterThan(0);
  await runtime.runPromise(client.releaseDocument(pdf.handle));
}, 15000);

it("replays concurrently registered fonts after a worker restart and keeps the replay limit", async () => {
  const workers: Array<Worker> = [];
  const crashing = () => {
    const worker = new Worker(new URL("./crash-worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("error", (error) => error.preventDefault());
    return worker;
  };
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker = workers.length === 0 ? crashing() : createWorker();
      workers.push(worker);
      return worker;
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const bytes = await fixtureBytes(fontUrl);
  const font = (index: number) => ({
    family: `Family ${index}`,
    weight: 400,
    style: "normal" as const,
    bytes: bytes.slice(),
  });
  const batch = (from: number) => Array.from({ length: 30 }, (_, index) => font(from + index));
  const bounds = async (fontFamily: string, fonts: ReadonlyArray<RegisteredFont> = []) =>
    new TextDecoder()
      .decode(
        await runtime.runPromise(
          composeBytes(client, {
            document: Document(Page([Text("Hello")])),
            options: { theme: { fontFamily }, fonts },
          }),
        ),
      )
      .match(/\/FontBBox \[[^\]]+\]/)?.[0];
  const expected = await bounds("Inline", [{ ...font(0), family: "Inline" }]);
  expect(expected).toBeDefined();
  await Promise.all([
    runtime.runPromise(client.registerFonts(batch(0))),
    runtime.runPromise(client.registerFonts(batch(30))),
  ]);
  await expect(runtime.runPromise(client.registerFonts([font(60)]))).rejects.toMatchObject({
    code: "pdfComposeFailed",
    composeCode: "invalidFont",
  });
  const families = ["Family 0", "Family 29", "Family 30", "Family 59"];
  const before = await Promise.all(families.map((family) => bounds(family)));
  expect(before).toEqual(families.map(() => expected));
  const id = await runtime.runPromise(client.instanceId);
  workers[0]?.postMessage("crash");
  await expect.poll(() => runtime.runPromise(client.instanceId), { timeout: 8000 }).not.toBe(id);
  expect(await Promise.all(families.map((family) => bounds(family)))).toEqual(before);
  await expect(runtime.runPromise(client.registerFonts([font(60)]))).rejects.toMatchObject({
    code: "pdfComposeFailed",
    composeCode: "invalidFont",
  });
}, 30000);

it("keeps the font replay in step with the worker when registrations are interrupted", async () => {
  const workers: Array<Worker> = [];
  const crashing = () => {
    const worker = new Worker(new URL("./crash-worker.ts", import.meta.url), { type: "module" });
    worker.addEventListener("error", (error) => error.preventDefault());
    return worker;
  };
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker = workers.length === 0 ? crashing() : createWorker();
      workers.push(worker);
      return worker;
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const bytes = await fixtureBytes(fontUrl);
  const id = await runtime.runPromise(client.instanceId);
  const families = Array.from({ length: 40 }, (_, index) => `Probe ${index}`);
  for (const [index, family] of families.entries()) {
    const controller = new AbortController();
    const pending = runtime.runPromiseExit(
      client.registerFonts([{ family, weight: 400, style: "normal", bytes: bytes.slice() }]),
      { signal: controller.signal },
    );
    await (index < 10
      ? Array.from({ length: index }).reduce<Promise<void>>(
          (chain) => chain.then(() => undefined),
          Promise.resolve(),
        )
      : new Promise((resolve) => setTimeout(resolve, index - 10)));
    controller.abort();
    await pending;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  const available = () =>
    Promise.all(
      families.map((fontFamily) =>
        runtime
          .runPromiseExit(
            composeBytes(client, {
              document: Document(Page([Text("Hello")])),
              options: { theme: { fontFamily } },
            }),
          )
          .then(Exit.isSuccess),
      ),
    );
  const before = await available();
  expect(before).toContain(true);
  workers[0]?.postMessage("crash");
  await expect.poll(() => runtime.runPromise(client.instanceId), { timeout: 8000 }).not.toBe(id);
  expect(await available()).toEqual(before);
}, 30000);

it("replaces a non-responsive tools worker after interruption within the grace period", async ({
  onTestFinished,
}) => {
  const workers: Array<Worker> = [];
  await using runtime = ManagedRuntime.make(
    localClientLayer(() => {
      const worker = createWorker();
      workers.push(worker);
      return worker;
    }),
  );
  const client = await runtime.runPromise(Effect.service(LocalClient));
  const id = await runtime.runPromise(client.instanceId);
  workers[0]?.terminate();
  const controller = new AbortController();
  const bytes = Uint8Array.of(1);
  const pending = runtime.runPromiseExit(client.openDocument(bytes), { signal: controller.signal });
  onTestFinished(() => controller.abort());
  await expect.poll(() => bytes.byteLength).toBe(0);
  controller.abort();
  expect(Exit.hasInterrupts(await pending)).toBe(true);
  await expect.poll(() => runtime.runPromise(client.instanceId), { timeout: 12000 }).not.toBe(id);
  expect(workers).toHaveLength(2);
}, 20000);
