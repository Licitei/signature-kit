import { Effect, Layer } from "effect";
import { Router } from "@effect/ui";
import { BrowserHost } from "@effect/ui/html";
import { expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { App } from "./App";
import { AppRoute } from "./routes";
import { themeBootScript } from "./theme";

const mount = (url: string) =>
  Effect.gen(function* () {
    const host = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (element) => Effect.sync(() => element.remove()),
    );
    const router = Router.memory({ routes: AppRoute, url });
    const Main = BrowserHost.mount(App, Router.props(AppRoute), host, { head: false }).pipe(
      Layer.provide(router),
    );
    yield* Layer.build(Main);
    return host;
  });

const poll = <A>(read: () => A, check: (value: A) => boolean, message = "condition") =>
  Effect.promise(() =>
    expect.poll(() => check(read()), { timeout: 10000, interval: 50, message }).toBe(true),
  );

const viewport = (width: number, height: number) =>
  Effect.acquireRelease(
    Effect.promise(() => page.viewport(width, height)),
    () => Effect.promise(() => page.viewport(1280, 800)),
  );

const commandInput = (host: HTMLElement) =>
  host.querySelector<HTMLInputElement>('[data-slot="command-menu"] input[role="combobox"]');

it("opens the command menu with the keyboard and returns focus on Escape", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* viewport(1280, 800);
        const host = yield* mount("/docs");
        yield* poll(
          () => host.querySelector<HTMLElement>("[data-theme-toggle]"),
          (node) => node !== null,
        );
        const toggle = host.querySelector<HTMLElement>("[data-theme-toggle]");
        if (toggle === null) return expect.fail("Missing theme toggle");
        toggle.focus();
        yield* Effect.promise(() => userEvent.keyboard("{Control>}k{/Control}"));
        yield* poll(
          () => commandInput(host),
          (input) => input !== null && document.activeElement === input,
          "command input focused",
        );
        yield* Effect.promise(() => userEvent.keyboard("assinatura"));
        yield* poll(
          () => host.querySelectorAll('[data-slot="command-menu-item"]').length,
          (count) => count > 0,
          "results",
        );
        const active = () => commandInput(host)?.getAttribute("aria-activedescendant") ?? "";
        const rows = host.querySelectorAll('[data-slot="command-menu-item"]').length;
        const first = active();
        yield* Effect.promise(() => userEvent.keyboard("{ArrowDown}"));
        yield* poll(
          active,
          (id) => (rows > 1 ? id !== first && id !== "" : id === first),
          `arrow moves from "${first}" over ${rows} rows`,
        );
        yield* Effect.promise(() => userEvent.keyboard("{Escape}"));
        yield* poll(
          () => commandInput(host),
          (input) => input === null,
          "menu closed",
        );
        yield* poll(
          () => document.activeElement,
          (active) => active === toggle,
          "focus returned",
        );
      }),
    ).pipe(Effect.timeout("25 seconds")),
  );
}, 30000);

it("opens the mobile menu without mounting the signer", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* viewport(480, 900);
        const host = yield* mount("/");
        yield* poll(
          () => host.querySelector<HTMLButtonElement>('button[data-overlay="menu"]'),
          (node) => node !== null,
        );
        const trigger = host.querySelector<HTMLButtonElement>('button[data-overlay="menu"]');
        if (trigger === null) return expect.fail("Missing menu trigger");
        yield* Effect.promise(() => userEvent.click(trigger));
        yield* poll(
          () => host.querySelector('[role="dialog"] [data-overlay-panel]'),
          (node) => node !== null,
        );
        expect(host.querySelector("input[name=pfx]")).toBeNull();
        expect(host.querySelector("[data-signing-ready]")).toBeNull();
        yield* Effect.promise(() => userEvent.keyboard("{Escape}"));
        yield* poll(
          () => host.querySelector('[role="dialog"]'),
          (node) => node === null,
        );
      }),
    ).pipe(Effect.timeout("25 seconds")),
  );
}, 30000);

it("closes a navigation dropdown with Escape and keeps its ARIA wiring", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* viewport(1280, 800);
        const host = yield* mount("/docs");
        yield* poll(
          () => host.querySelector<HTMLButtonElement>('[data-nav-menu="tools"]'),
          (node) => node !== null,
        );
        const trigger = host.querySelector<HTMLButtonElement>('[data-nav-menu="tools"]');
        if (trigger === null) return expect.fail("Missing tools trigger");
        expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
        expect(trigger.getAttribute("aria-expanded")).toBe("false");
        yield* Effect.promise(() => userEvent.click(trigger));
        yield* poll(
          () => trigger.getAttribute("aria-expanded"),
          (expanded) => expanded === "true",
        );
        const controls = trigger.getAttribute("aria-controls") ?? "";
        expect(controls).not.toBe("");
        const menu = document.getElementById(controls);
        expect(menu?.getAttribute("role")).toBe("menu");
        expect(menu?.querySelectorAll('[role="menuitem"]').length).toBeGreaterThan(0);
        yield* Effect.promise(() => userEvent.keyboard("{Escape}"));
        yield* poll(
          () => trigger.getAttribute("aria-expanded"),
          (expanded) => expanded === "false",
        );
        yield* poll(
          () => document.activeElement,
          (active) => active === trigger,
        );
      }),
    ).pipe(Effect.timeout("25 seconds")),
  );
}, 30000);

it("applies the stored theme to <html> from the boot script", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = document.documentElement;
        yield* Effect.acquireRelease(
          Effect.sync(() => localStorage.setItem("signaturekit-theme", "dark")),
          () =>
            Effect.sync(() => {
              localStorage.removeItem("signaturekit-theme");
              delete root.dataset.theme;
              root.classList.remove("light", "dark");
              root.style.colorScheme = "";
            }),
        );
        const script = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const element = document.createElement("script");
            element.textContent = themeBootScript;
            document.head.appendChild(element);
            return element;
          }),
          (element) => Effect.sync(() => element.remove()),
        );
        expect(script.isConnected).toBe(true);
        expect(root.dataset.theme).toBe("dark");
        expect(root.classList.contains("dark")).toBe(true);
        expect(root.style.colorScheme).toBe("dark");
      }),
    ),
  );
});
