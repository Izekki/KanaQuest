import { useId } from 'react';
import {
  ENDING_INFO,
  type KanaStrokeItem,
  type StrokeEnding,
  type WritingMode,
} from '../../data/kanaStrokesData';

interface KanaStrokeGuideSvgProps {
  kana: KanaStrokeItem;
  mode: WritingMode;
  visibleCount: number;
  partialFirstStroke: boolean;
  showNumbers?: boolean;
  showEndings?: boolean;
  focusedStroke?: number | null;
  focusedEnding?: StrokeEnding | null;
  isRevealedOverlay?: boolean;
}

function EndingMarker({
  x,
  y,
  angle,
  ending,
  emphasized,
  dimmed,
}: {
  x: number;
  y: number;
  angle: number;
  ending: StrokeEnding;
  emphasized: boolean;
  dimmed: boolean;
}) {
  const color = ENDING_INFO[ending].color;
  const scale = emphasized ? 1.22 : 1;
  const opacity = dimmed ? 0.18 : emphasized ? 1 : 0.9;

  return (
    <g transform={`translate(${x} ${y}) scale(${scale})`} opacity={opacity}>
      {ending === 'tome' && (
        <g>
          <circle r="24" fill="#fdfbf7" fillOpacity="0.9" stroke={color} strokeWidth="6" />
          <circle r="10" fill={color} />
        </g>
      )}
      {ending === 'hane' && (
        <g transform={`rotate(${angle})`}>
          <circle r="24" fill="#fdfbf7" fillOpacity="0.9" stroke={color} strokeWidth="4.5" />
          <path
            d="M -11 6 L 2 6 L 11 -7 M 1 -8 L 12 -8 L 11 3"
            fill="none"
            stroke={color}
            strokeWidth="6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      )}
      {ending === 'harai' && (
        <g transform={`rotate(${angle})`}>
          <circle r="24" fill="#fdfbf7" fillOpacity="0.9" stroke={color} strokeWidth="4.5" />
          <path
            d="M -13 0 L 11 0 M 3 -9 L 13 0 L 3 9"
            fill="none"
            stroke={color}
            strokeWidth="5.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      )}
    </g>
  );
}

export function KanaStrokeGuideSvg({
  kana,
  mode,
  visibleCount,
  partialFirstStroke,
  showNumbers = true,
  showEndings = true,
  focusedStroke = null,
  focusedEnding = null,
  isRevealedOverlay = false,
}: KanaStrokeGuideSvgProps) {
  const uid = useId().replace(/:/g, '');
  if (visibleCount <= 0) return null;

  const baseColor = isRevealedOverlay
    ? '#6b2832'
    : kana.script === 'katakana'
      ? '#1e8289'
      : '#6b2832';

  if (mode === 'normal') {
    const strokes = kana.normal.slice(0, visibleCount);
    return (
      <svg
        viewBox="0 0 109 109"
        className="absolute inset-0 h-full w-full pointer-events-none"
        aria-hidden="true"
      >
        {strokes.map((stroke, idx) => {
          const isPartial = partialFirstStroke && idx === 0;
          const isFocused = focusedStroke === idx;
          const isDimmed = focusedStroke !== null && focusedStroke !== idx;
          const opacity = isRevealedOverlay
            ? isDimmed ? 0.14 : 0.56
            : isFocused ? 0.72 : isDimmed ? 0.12 : 0.36;

          return (
            <path
              key={`n-${idx}`}
              d={stroke.d}
              pathLength={100}
              fill="none"
              stroke={isFocused ? '#6b2832' : baseColor}
              strokeWidth={isFocused ? 5.2 : 4.3}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={isPartial ? '36 100' : undefined}
              opacity={opacity}
            />
          );
        })}

        {showNumbers &&
          strokes.map((stroke, idx) => {
            const isFocused = focusedStroke === idx;
            const isDimmed = focusedStroke !== null && focusedStroke !== idx;
            const cx = Math.min(99, Math.max(10, stroke.numPos[0] + 2));
            const cy = Math.min(99, Math.max(10, stroke.numPos[1] - 2));
            return (
              <g key={`nn-${idx}`} transform={`translate(${cx} ${cy})`} opacity={isDimmed ? 0.2 : 0.94}>
                <circle
                  r={isFocused ? 4.4 : 3.7}
                  fill={isFocused ? '#6b2832' : '#fdfbf7'}
                  stroke={isFocused ? '#6b2832' : baseColor}
                  strokeWidth="0.8"
                />
                <text
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontSize="4.4"
                  fontWeight="700"
                  fill={isFocused ? '#ffffff' : '#2d1c1e'}
                >
                  {idx + 1}
                </text>
              </g>
            );
          })}
      </svg>
    );
  }

  const strokes = kana.shodo.slice(0, visibleCount);
  return (
    <svg
      viewBox="0 0 1024 1024"
      className="absolute inset-0 h-full w-full pointer-events-none"
      aria-hidden="true"
    >
      <defs>
        {strokes.map((stroke, sIdx) =>
          stroke.segments.map((seg, segIdx) => (
            <clipPath key={`cp-${sIdx}-${segIdx}`} id={`${uid}-c-${sIdx}-${segIdx}`}>
              <path d={seg.outline} />
            </clipPath>
          ))
        )}
      </defs>

      {strokes.map((stroke, sIdx) => {
        const isPartial = partialFirstStroke && sIdx === 0;
        const isFocused = focusedStroke === sIdx;
        const endingMatch = focusedEnding !== null && stroke.ending === focusedEnding;
        const isDimmed =
          (focusedStroke !== null && focusedStroke !== sIdx) ||
          (focusedEnding !== null && stroke.ending !== focusedEnding);

        const fill = isFocused || endingMatch ? ENDING_INFO[stroke.ending].color : baseColor;
        const opacity = isRevealedOverlay
          ? isDimmed ? 0.12 : 0.48
          : isFocused || endingMatch ? 0.62 : isDimmed ? 0.1 : 0.3;

        return (
          <g key={`sh-${sIdx}`}>
            {isPartial ? (
              <path
                d={stroke.segments[0].median}
                pathLength={3333}
                clipPath={`url(#${uid}-c-${sIdx}-0)`}
                fill="none"
                stroke={fill}
                strokeWidth={165}
                strokeLinecap="round"
                strokeDasharray="1180 3333"
                opacity={0.44}
              />
            ) : (
              stroke.segments.map((seg, segIdx) => (
                <path key={`g-${sIdx}-${segIdx}`} d={seg.outline} fill={fill} opacity={opacity} />
              ))
            )}
          </g>
        );
      })}

      {showNumbers &&
        strokes.map((stroke, sIdx) => {
          const isFocused = focusedStroke === sIdx;
          const isDimmed =
            (focusedStroke !== null && focusedStroke !== sIdx) ||
            (focusedEnding !== null && stroke.ending !== focusedEnding);
          const rad = (stroke.angleStart * Math.PI) / 180;
          const bx = Math.min(965, Math.max(58, stroke.start[0] - Math.cos(rad) * 44));
          const by = Math.min(965, Math.max(58, stroke.start[1] - Math.sin(rad) * 44));

          return (
            <g key={`sn-${sIdx}`} transform={`translate(${bx} ${by})`} opacity={isDimmed ? 0.2 : 0.95}>
              <circle
                r={isFocused ? 30 : 25}
                fill={isFocused ? '#6b2832' : '#fdfbf7'}
                stroke={isFocused ? '#6b2832' : baseColor}
                strokeWidth="5"
              />
              <text
                textAnchor="middle"
                dominantBaseline="central"
                fontSize="29"
                fontWeight="700"
                fill={isFocused ? '#ffffff' : '#2d1c1e'}
              >
                {sIdx + 1}
              </text>
            </g>
          );
        })}

      {showEndings &&
        strokes.map((stroke, sIdx) => {
          if (partialFirstStroke && sIdx === 0) return null;
          const emphasized = focusedStroke === sIdx || focusedEnding === stroke.ending;
          const dimmed =
            (focusedStroke !== null && focusedStroke !== sIdx) ||
            (focusedEnding !== null && stroke.ending !== focusedEnding);
          return (
            <EndingMarker
              key={`em-${sIdx}`}
              x={stroke.end[0]}
              y={stroke.end[1]}
              angle={stroke.angleEnd}
              ending={stroke.ending}
              emphasized={emphasized}
              dimmed={dimmed}
            />
          );
        })}
    </svg>
  );
}
