import type { Particle } from './fluid';

/** Display radius in canvas pixels; LED positions are in fluid units (display radius = 1). */
export const DISPLAY_RADIUS = 158;

// Physical LED counts run from bottom to top. Each layout's spacing keeps all
// cores inside the circular display while retaining the slightly lower placement.
export const LED_LAYOUTS = {
  'layout-A': {
    rows: [4, 8, 10, 12, 12, 14, 14, 14, 14, 12, 12, 10, 8, 4],
    spacingX: 22,
    spacingY: 21,
  },
  'layout-B': {
    rows: [8, 10, 12, 14, 16, 16, 16, 16, 16, 16, 16, 16, 14, 12, 10, 8],
    spacingX: 18,
    spacingY: 17,
  },
};
export type LEDLayoutName = keyof typeof LED_LAYOUTS;

export const LED_OFFSET_Y = 3;
export const LED_ON_DENSITY = 3;
const DENSITY_RADIUS = 0.14;

export interface LEDPosition {
  /** Row from the bottom, starting at 0. */
  row: number;
  x: number;
  y: number;
}

/** LED centres in fluid units, bottom row first, left to right; y grows downward. */
export function ledPositions(name: LEDLayoutName): LEDPosition[] {
  const { rows, spacingX, spacingY } = LED_LAYOUTS[name];
  const leds: LEDPosition[] = [];
  for (const [row, count] of rows.entries()) {
    for (let x = 0; x < count; x++) {
      const dx = x - (count - 1) / 2;
      // Canvas y increases downward, so the first row has the largest y.
      const dy = (rows.length - 1) / 2 - row;
      leds.push({
        row,
        x: dx * spacingX / DISPLAY_RADIUS,
        y: (dy * spacingY + LED_OFFSET_Y) / DISPLAY_RADIUS,
      });
    }
  }
  return leds;
}

/** Liquid occupancy around one LED; the LED is lit at LED_ON_DENSITY or more. */
export function sampleDensity(particles: readonly Particle[], x: number, y: number): number {
  const radiusSquared = DENSITY_RADIUS * DENSITY_RADIUS;
  let density = 0;
  for (const p of particles) {
    const dx = p.x - x;
    const dy = p.y - y;
    const r2 = dx * dx + dy * dy;
    if (r2 >= radiusSquared) continue;
    const q = 1 - r2 / radiusSquared;
    density += q * q;
  }
  return density;
}
