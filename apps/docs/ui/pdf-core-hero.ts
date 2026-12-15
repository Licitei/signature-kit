import { domMount } from "./fluid/components/dom-mount";

const columns = 96;
const rows = 66;
const colors = ["#284453", "#52616a", "#996348", "#d78253", "#ffc394"];
const motionDuration = 4.8;
const sheets = [2, 1, 0];
const rowIndices = Array.from({ length: rows }, (_, row) => row);
const columnIndices = Array.from({ length: columns }, (_, column) => column);

const paint = (
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  time: number,
  rim: CanvasGradient,
) => {
  context.clearRect(0, 0, width, height);
  const scale = Math.min(width * 0.79, height * 1.21);
  const centerX = width * (width < 680 ? 0.73 : 0.75);
  const centerY = height * 0.48;
  const phase = time * 0.95;
  const firstRow = 0.5 / rows;

  for (const sheet of sheets) {
    context.globalAlpha = sheet === 0 ? 0.94 : 0.32 - sheet * 0.07;
    for (const row of rowIndices) {
      const v = (row + 0.5) / rows;
      const perspective = 0.57 + v * 0.56;
      const scan = Math.exp(-38 * (v - time / motionDuration) ** 2);
      for (const column of columnIndices) {
        const edge = row === 0 || row === rows - 1 || column === 0 || column === columns - 1;
        if (sheet > 0 && !edge && (row % 3 !== 0 || column % 3 !== 0)) continue;
        const u = (column + 0.5) / columns;
        const x = u - 0.5;
        const curl = Math.sin(u * 4.7 - v * 5.3 + phase * 0.36);
        const px = centerX + (x * perspective + (v - 0.5) * 0.59) * scale;
        const py = centerY + (v * 0.65 + x * 0.26 - 0.39 - curl * 0.14) * scale + sheet * 13;
        const rule = row % 5 === 1 && u > 0.09 && u < (row % 3 === 1 ? 0.62 : 0.88);
        const tone = Math.min(4, Math.floor((curl + 1) * 1.15 + scan * 0.8 + (rule ? 1 : 0)));
        context.fillStyle = edge ? colors[4] : colors[tone];
        const size = (edge ? 2.3 : 1.25 + tone * 0.32) * perspective;
        context.fillRect(px, py, size, size);
      }
    }

    context.beginPath();
    context.strokeStyle = rim;
    context.lineWidth = sheet === 0 ? 1.25 : 0.8;
    for (const column of columnIndices) {
      const u = (column + 0.5) / columns;
      const x = u - 0.5;
      const px = centerX + (x * (0.57 + firstRow * 0.56) + (firstRow - 0.5) * 0.59) * scale;
      const curl = Math.sin(u * 4.7 - firstRow * 5.3 + phase * 0.36);
      const py = centerY + (firstRow * 0.65 + x * 0.26 - 0.39 - curl * 0.14) * scale + sheet * 13;
      if (column === 0) context.moveTo(px, py);
      else context.lineTo(px, py);
    }
    context.stroke();
  }
  context.globalAlpha = 1;
};

const mount = (canvas: HTMLCanvasElement) => {
  const context = canvas.getContext("2d");
  if (context === null) return () => {};
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const state: {
    width: number;
    height: number;
    rim: CanvasGradient | undefined;
    visible: boolean;
    frame: number;
    previous: number;
    time: number;
  } = { width: 0, height: 0, rim: undefined, visible: false, frame: 0, previous: 0, time: 0 };

  const draw = () => {
    if (state.rim === undefined) return;
    paint(
      context,
      state.width,
      state.height,
      motion.matches ? motionDuration : state.time,
      state.rim,
    );
    if (canvas.dataset.painted !== "true") canvas.dataset.painted = "true";
  };
  const animate = (now: number) => {
    state.frame = 0;
    if (state.previous > 0) {
      state.time = Math.min(motionDuration, state.time + (now - state.previous) / 1000);
    }
    state.previous = now;
    draw();
    schedule();
  };
  const schedule = () => {
    if (state.visible && !document.hidden && !motion.matches && state.time < motionDuration) {
      if (state.frame === 0) state.frame = window.requestAnimationFrame(animate);
    } else {
      window.cancelAnimationFrame(state.frame);
      state.frame = 0;
      state.previous = 0;
    }
  };
  const resize = new ResizeObserver(([entry]) => {
    if (entry === undefined) return;
    const { width, height } = entry.contentRect;
    state.width = width;
    state.height = height;
    const ratio = Math.min(1.5, window.devicePixelRatio);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    const rim = context.createLinearGradient(width * 0.44, 0, width, 0);
    rim.addColorStop(0, "#d7825300");
    rim.addColorStop(0.56, "#f49465");
    rim.addColorStop(1, "#ffc394");
    state.rim = rim;
    draw();
  });
  const intersection = new IntersectionObserver(([entry]) => {
    state.visible = entry?.isIntersecting === true;
    schedule();
  });
  const motionChanged = () => {
    draw();
    schedule();
  };

  resize.observe(canvas);
  intersection.observe(canvas);
  document.addEventListener("visibilitychange", schedule);
  motion.addEventListener("change", motionChanged);
  return () => {
    window.cancelAnimationFrame(state.frame);
    resize.disconnect();
    intersection.disconnect();
    document.removeEventListener("visibilitychange", schedule);
    motion.removeEventListener("change", motionChanged);
  };
};

export const PdfCoreHeroMount = domMount<"PdfCoreHeroMount", HTMLCanvasElement>(
  "PdfCoreHeroMount",
  mount,
);
