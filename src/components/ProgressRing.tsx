import React from 'react';
import { View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { hexToRgba } from '@/theme';

/**
 * Тонкое кольцо прогресса ВПЛОТНУЮ вокруг круглого содержимого (лого банка),
 * без зазора: заливка — цвет банка, осветлённый на тон (чтобы кольцо читалось
 * отдельно от плашки лого того же цвета), трек — совсем бледный тон.
 * Образец — круги категорий в Cointy.
 *
 * Не через Donut: тот рисует трек отдельным сегментом, и при прогрессе около
 * 100% на стыке оставался белый «зуб», а толстая заливка в цвет банка рядом с
 * такой же плашкой лого сливалась в бесформенное пятно.
 *
 * `progress` ≥ 1 — состояние «завершено»: кольцо замкнуто целиком.
 */
export function ProgressRing({
  progress,
  color,
  innerSize,
  stroke = 3,
  gap = 0,
  children,
}: {
  progress: number;
  color: string;
  /** Диаметр содержимого в центре. */
  innerSize: number;
  stroke?: number;
  gap?: number;
  children?: React.ReactNode;
}) {
  const size = innerSize + 2 * (gap + stroke);
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(1, progress));
  const mid = size / 2;
  const fill = lighten(color, 0.35);

  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} style={{ position: 'absolute', top: 0, left: 0 }}>
        <Circle cx={mid} cy={mid} r={r} stroke={hexToRgba(color, 0.18)} strokeWidth={stroke} fill="none" />
        {p > 0 ? (
          <Circle
            cx={mid}
            cy={mid}
            r={r}
            stroke={fill}
            strokeWidth={stroke}
            fill="none"
            // Старт с 12 часов, по часовой. Скругление концов — только пока дуга
            // не замкнута: у полного кольца круглые концы дали бы бугорок сверху.
            strokeDasharray={p >= 1 ? undefined : `${p * c} ${c}`}
            strokeLinecap={p >= 1 ? 'butt' : 'round'}
            transform={`rotate(-90 ${mid} ${mid})`}
          />
        ) : null}
      </Svg>
      {children}
    </View>
  );
}

/** Смешивает hex-цвет с белым: amount 0 — исходный, 1 — белый. */
function lighten(hex: string, amount: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const mix = (v: number) => Math.round(v + (255 - v) * amount);
  const r = mix((n >> 16) & 255), g = mix((n >> 8) & 255), b = mix(n & 255);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}
