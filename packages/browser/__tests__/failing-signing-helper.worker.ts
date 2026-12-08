import "../src/signing-helper.ts";

const [mode, after] = self.name.split(":");
let signs = 0;

self.addEventListener("message", ({ data }) => {
  if (
    Array.isArray(data) &&
    typeof data[1] === "object" &&
    data[1] !== null &&
    data[1].tag === "HelperSign"
  ) {
    signs += 1;
    if (signs !== Number(after)) return;
    if (mode === "close") self.close();
    if (mode === "error") reportError(new Error("signing helper failure"));
  }
});
