self.addEventListener("message", ({ data }) => {
  fetch(String(data)).then(
    () => self.postMessage(true),
    () => self.postMessage(false),
  );
});
