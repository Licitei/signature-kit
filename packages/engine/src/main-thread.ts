export const isBrowserMainThread = (scope: object = globalThis): boolean =>
  "window" in scope && "document" in scope;
