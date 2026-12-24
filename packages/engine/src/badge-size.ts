import type { PlacementSize } from "./contracts/placement.js";

export const badgeSize = (variant: "full" | "compact" = "full"): PlacementSize =>
  variant === "full" ? { width: 220, height: 70 } : { width: 155, height: 48 };
