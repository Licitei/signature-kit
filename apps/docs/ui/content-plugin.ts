import { readFile } from "node:fs/promises";
import type { Plugin } from "vite";
import { parseContent } from "./content-compile";

const compiledId = /\.mdx\?(meta|nodes)$/;
const docsDirectory = "/content/docs/";

export const contentPlugin = (): Plugin => ({
  name: "signaturekit-docs-content",
  enforce: "pre",
  async load(id) {
    const match = compiledId.exec(id);
    if (match === null) return undefined;
    const file = id.slice(0, id.indexOf("?"));
    this.addWatchFile(file);
    const { nodes, sections, ...meta } = parseContent(await readFile(file, "utf8"));
    const data =
      match[1] === "nodes"
        ? nodes
        : { ...meta, sections: file.includes(docsDirectory) ? sections : [] };
    return { code: `export default ${JSON.stringify(data)};`, map: null };
  },
});
