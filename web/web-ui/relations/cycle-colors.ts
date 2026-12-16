const CYCLE_COLORS = [
  "#d93025",
  "#e8710a",
  "#c2185b",
  "#8e24aa",
  "#00897b",
  "#1a73e8",
  "#6d4c41",
  "#ad1457",
  "#558b2f",
  "#5e35b1",
  "#b06000",
  "#3949ab",
];

/** The first cycle is red; every following cycle gets its own deterministic color. */
export function cycleColor(index: number) {
  if (index < CYCLE_COLORS.length) return CYCLE_COLORS[index];
  return `hsl(${(index * 137.508) % 360} 68% 44%)`;
}
