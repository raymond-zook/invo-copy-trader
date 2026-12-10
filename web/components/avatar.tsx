'use client';
import { useState } from 'react';

/**
 * A trader's Invo profile photo (served and cached by the API), or, when they have none or it fails
 * to load, their initial on the colour Invo gives them.
 */
export function Avatar({ traderId, name, v, color, size = 32 }: {
  traderId?: string | null; name?: string | null; v?: string | null; color?: string | null; size?: number;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const letter = (name ?? '?').replace(/^@/, '').slice(0, 1).toUpperCase() || '?';
  const box = { width: size, height: size };
  if (traderId && v && failed !== v) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={`/api/traders/${traderId}/avatar?v=${v}`} alt="" width={size} height={size} loading="lazy" decoding="async"
        className="shrink-0 rounded-full bg-line object-cover" style={box} onError={() => setFailed(v)} />
    );
  }
  return (
    <span aria-hidden className="flex shrink-0 items-center justify-center rounded-full font-semibold text-black/80"
      style={{ ...box, background: color ?? '#64748b', fontSize: Math.round(size * 0.42) }}>
      {letter}
    </span>
  );
}
