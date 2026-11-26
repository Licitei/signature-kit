import { homePath } from "./routes";

export const prerenderPaths = (): ReadonlyArray<string> => [
  homePath("en-US"),
  homePath("pt-BR"),
];
