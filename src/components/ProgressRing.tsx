import React from 'react';
import { View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { hexToRgba } from '@/theme';

/**
 * Тонкое кольцо прогресса ВПЛОТНУЮ вокруг круглого содержимого (лого банка):
 * трек — бледный тон того же цвета, заливка — сам цвет, между кольцом и
 * содержимым узкий зазор. Образец — круги категорий в Cointy.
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
  gap = 2.5,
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

  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} style={{ position: 'absolute', top: 0, left: 0 }}>
        <Circle cx={mid} cy={mid} r={r} stroke={hexToRgba(color, 0.22)} strokeWidth={stroke} fill="none" />
        {p > 0 ? (
          <Circle
            cx={mid}
            cy={mid}
            r={r}
            stroke={color}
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
