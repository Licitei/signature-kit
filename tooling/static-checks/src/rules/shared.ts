import { adapterOrPackagePathPrefixes } from "../config";

export const isLibraryFile = (path: string): boolean =>
  adapterOrPackagePathPrefixes.some((prefix) => path.startsWith(prefix));

export const isCatalogFile = (path: string): boolean =>
  path.endsWith("/config.ts") ||
  path.endsWith("/manifest.ts") ||
  path.endsWith("/observability.ts") ||
  path.endsWith("/schemas.ts");
