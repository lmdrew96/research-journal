import { useId, type JSX } from 'react';
import type { ConnectionRelation } from '../../types';

/**
 * A hand-drawn line between two points on the board: chalk at night, marker by
 * day (the medium comes from the theme, via CSS). The relation sets colour AND
 * shape, so the meaning survives without colour:
 *
 *   connects_to   plain          evidenced_by  solid, thicker
 *   tension_with  wavy           contradicts   zigzag
 *   instance_of   chunky dashes
 *
 * Render inside an <svg> that also contains <DrawnLineDefs /> once.
 */

export interface Point {
  x: number;
  y: number;
}

interface DrawnLineProps {
  from: Point;
  to: Point;
  relation: ConnectionRelation;
  /** Stable seed (e.g. the connection id) so the wobble doesn't shift between renders. */
  seed: string;
  /** Draw the line in once when it first appears (skipped under reduced motion). */
  drawIn?: boolean;
}

// Small deterministic PRNG (mulberry32) seeded from a string hash.
const rng = (seed: string): (() => number) => {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Perpendicular offset added at fraction t along the line, in px. */
const shapeOffset = (relation: ConnectionRelation, distance: number): number => {
  if (relation === 'tension_with') return 5 * Math.sin((distance / 46) * Math.PI * 2);
  if (relation === 'contradicts') {
    const period = 30;
    const phase = (distance % period) / period;
    return 7 * (phase < 0.5 ? phase * 4 - 1 : 3 - phase * 4);
  }
  return 0;
};

/** Builds the path: a gentle bow, the relation's shape, and a slight hand wobble. */
const drawnLinePath = (from: Point, to: Point, relation: ConnectionRelation, seed: string): string => {
  const rand = rng(seed);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const nx = -dy / length;
  const ny = dx / length;
  // Gentle curve: bow up to ~6% of the length, to a side chosen by the seed.
  const bow = length * (0.03 + rand() * 0.03) * (rand() < 0.5 ? -1 : 1);
  // Zigzags need a sample at each corner; everything else is smooth at 6px.
  const step = relation === 'contradicts' ? 7.5 : 6;
  const samples = Math.max(2, Math.ceil(length / step));
  // Wobble drifts slowly rather than jittering every sample.
  let wobble = 0;
  const points: string[] = [];
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    wobble = wobble * 0.85 + (rand() - 0.5) * 0.6;
    const offset = 4 * t * (1 - t) * bow + shapeOffset(relation, t * length) + wobble;
    const x = from.x + dx * t + nx * offset;
    const y = from.y + dy * t + ny * offset;
    points.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return points.join(' ');
};

export default function DrawnLine({ from, to, relation, seed, drawIn = false }: DrawnLineProps): JSX.Element {
  const maskId = `drawn-line-mask-${useId().replace(/:/g, '')}`;
  const d = drawnLinePath(from, to, relation, seed);
  const lineClass = `drawn-line drawn-line--${relation}`;

  if (!drawIn) return <path className={lineClass} d={d} />;

  // Drawing in reveals the line through a mask stroked along the same path, so
  // dashed lines keep their dashes while the reveal runs.
  return (
    <g>
      <mask id={maskId} maskUnits="userSpaceOnUse">
        <path className="drawn-line-reveal" d={d} pathLength={1} />
      </mask>
      <path className={lineClass} d={d} mask={`url(#${maskId})`} />
    </g>
  );
}

/** The chalk and marker texture filters. Render once per board <svg>. */
export const DrawnLineDefs = (): JSX.Element => (
  <defs>
    {/* Chalk: solid core, crisp ragged edges, streaky gaps where the chalk
        skips the board's grain, and a little dust. No soft spray halo. */}
    <filter id="tn-chalk" x="-5%" y="-20%" width="110%" height="140%">
      <feTurbulence type="fractalNoise" baseFrequency="0.7" numOctaves="2" seed="3" result="edge" />
      <feDisplacementMap in="SourceGraphic" in2="edge" scale="2.2" xChannelSelector="R" yChannelSelector="G" result="ragged" />
      <feTurbulence type="fractalNoise" baseFrequency="0.035 0.9" numOctaves="2" seed="8" result="grain" />
      <feColorMatrix in="grain" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -4.5 3.1" result="streaks" />
      <feComposite in="ragged" in2="streaks" operator="in" />
    </filter>
    {/* Marker: thick, slightly uneven, a little translucent. */}
    <filter id="tn-marker" x="-5%" y="-20%" width="110%" height="140%">
      <feTurbulence type="fractalNoise" baseFrequency="0.05" numOctaves="1" seed="5" result="uneven" />
      <feDisplacementMap in="SourceGraphic" in2="uneven" scale="1.6" xChannelSelector="R" yChannelSelector="G" />
    </filter>
  </defs>
);
