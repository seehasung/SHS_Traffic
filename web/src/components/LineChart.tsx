import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, Text } from '@chakra-ui/react';

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  /** labels 와 길이가 같다. 값이 없는 날은 null 이고, 그 자리에서 선이 끊긴다. */
  values: (number | null)[];
  /**
   * 오른쪽 눈금으로 그린다. 순위와 클릭처럼 단위가 전혀 다른 값을 한 그래프에 겹쳐 볼 때 쓴다.
   * 오른쪽 눈금은 늘 0부터 시작하고 뒤집지 않는다.
   */
  axis?: 'right';
  /** 점선으로 흐리게 그린다. 곁들여 보는 값이라는 표시다. */
  muted?: boolean;
}

interface LineChartProps {
  /** 가로축 눈금 글자. 보통 "12-17" 같은 날짜. */
  labels: string[];
  series: ChartSeries[];
  /** 순위처럼 작을수록 좋은 값은 켜 둔다. 1위가 맨 위로 간다. 왼쪽 눈금에만 걸린다. */
  invertY?: boolean;
  /** 툴팁에 붙일 단위. 예: "위", "번" */
  unit?: string;
  /** 오른쪽 눈금을 쓰는 값의 단위. */
  rightUnit?: string;
  height?: number;
  emptyText?: string;
}

const PAD = { top: 14, right: 14, bottom: 26, left: 46 };
/** 오른쪽 눈금 글자가 들어갈 자리. 오른쪽 눈금을 쓸 때만 넓힌다. */
const RIGHT_AXIS_PAD = 44;

/** 눈금 값. 0 또는 최솟값에서 시작해 보기 좋은 간격으로 올라가고, 맨 위는 최댓값으로 닫는다. */
function buildTicks(min: number, max: number): number[] {
  if (!(max > min)) return [min];
  const rough = (max - min) / 4;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= rough) ?? magnitude * 10;
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step) * step; v < max; v += step) ticks.push(Math.round(v * 100) / 100);
  if (ticks[0] !== min) ticks.unshift(min);
  ticks.push(max);
  return [...new Set(ticks)];
}

/** 컨테이너 너비를 재서 돌려준다. SVG 는 늘려 그리면 글자까지 늘어나므로 실제 픽셀로 그린다. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

export default function LineChart({
  labels, series, invertY = false, unit = '', rightUnit = '', height = 240,
  emptyText = '표시할 기록이 없습니다.',
}: LineChartProps) {
  const { ref, width } = useWidth();
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [tooltipWidth, setTooltipWidth] = useState(0);

  const numbersOf = (list: ChartSeries[]) =>
    list.flatMap((s) => s.values).filter((v): v is number => v != null);
  const leftValues = numbersOf(series.filter((s) => s.axis !== 'right'));
  const rightValues = numbersOf(series.filter((s) => s.axis === 'right'));
  const hasRightAxis = series.some((s) => s.axis === 'right');
  const hasData = leftValues.length + rightValues.length > 0;

  // 순위는 1위부터, 클릭 수는 0부터 본다. 한 점뿐이면 위아래로 여백을 줘서 선이 테두리에 붙지 않게 한다.
  const low = invertY && leftValues.length > 0 ? Math.min(1, ...leftValues) : 0;
  let high = leftValues.length > 0 ? Math.max(...leftValues) : 1;
  if (high <= low) high = low + 1;

  let rightHigh = rightValues.length > 0 ? Math.max(...rightValues) : 1;
  if (rightHigh <= 0) rightHigh = 1;

  const padRight = hasRightAxis ? RIGHT_AXIS_PAD : PAD.right;
  const plotWidth = Math.max(width - PAD.left - padRight, 10);
  const plotHeight = Math.max(height - PAD.top - PAD.bottom, 10);
  const ticks = buildTicks(low, high);
  const rightTicks = hasRightAxis ? buildTicks(0, rightHigh) : [];

  const xAt = (index: number) =>
    PAD.left + (labels.length <= 1 ? plotWidth / 2 : (plotWidth * index) / (labels.length - 1));
  const yAt = (value: number) => {
    const ratio = (value - low) / (high - low);
    return PAD.top + (invertY ? ratio : 1 - ratio) * plotHeight;
  };
  const yAtRight = (value: number) => PAD.top + (1 - value / rightHigh) * plotHeight;
  const yOf = (s: ChartSeries) => (s.axis === 'right' ? yAtRight : yAt);

  // 값이 없는 날에서 선을 끊는다. 이어진 구간마다 선을 따로 그린다.
  const segmentsOf = (s: ChartSeries) => {
    const toY = yOf(s);
    const segments: { x: number; y: number }[][] = [];
    let current: { x: number; y: number }[] = [];
    s.values.forEach((value, index) => {
      if (value == null) {
        if (current.length > 0) segments.push(current);
        current = [];
        return;
      }
      current.push({ x: xAt(index), y: toY(value) });
    });
    if (current.length > 0) segments.push(current);
    return segments;
  };

  // 가로축 글자가 겹치지 않을 만큼만 띄워 보여준다.
  const labelStep = Math.max(1, Math.ceil((labels.length * 42) / Math.max(plotWidth, 1)));

  const onMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (labels.length === 0) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const ratio = (x - PAD.left) / plotWidth;
    const index = Math.round(ratio * Math.max(labels.length - 1, 1));
    setHoverIndex(Math.min(Math.max(index, 0), labels.length - 1));
  };

  const hovered = hoverIndex == null
    ? []
    : series
        .map((s) => ({
          label: s.label, color: s.color, muted: !!s.muted,
          value: s.values[hoverIndex], unit: s.axis === 'right' ? rightUnit : unit,
        }))
        .filter((s) => s.value != null);

  // 말풍선은 마우스를 올린 날 바로 위에 띄운다. 폭은 적힌 내용에 따라 달라지므로 그려본 뒤 재서
  // 가운데를 그 날짜에 맞추고, 양쪽 끝에서는 그래프 밖으로 나가지 않게 안쪽으로 당긴다.
  useLayoutEffect(() => {
    if (tooltipRef.current) setTooltipWidth(tooltipRef.current.offsetWidth);
  }, [hoverIndex, series]);
  const tooltipLeft = hoverIndex == null
    ? 0
    : Math.min(Math.max(xAt(hoverIndex) - tooltipWidth / 2, 0), Math.max(width - tooltipWidth, 0));

  return (
    <Box ref={ref} position="relative" width="100%">
      {width > 0 && (
        <svg
          width={width}
          height={height}
          onMouseMove={onMove}
          onMouseLeave={() => setHoverIndex(null)}
          style={{ display: 'block' }}
        >
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={PAD.left} x2={width - padRight} y1={yAt(tick)} y2={yAt(tick)} stroke="#EDF2F7" strokeWidth={1} />
              <text x={PAD.left - 8} y={yAt(tick) + 4} textAnchor="end" fontSize={11} fill="#A0AEC0">
                {tick}
              </text>
            </g>
          ))}

          {/* 오른쪽 눈금. 가로줄은 왼쪽 눈금 것만 그리고, 여기는 숫자만 둔다. */}
          {rightTicks.map((tick) => (
            <text
              key={`right-${tick}`}
              x={width - padRight + 8}
              y={yAtRight(tick) + 4}
              textAnchor="start"
              fontSize={11}
              fill="#A0AEC0"
            >
              {tick}
            </text>
          ))}

          {labels.map((label, index) =>
            index % labelStep === 0 ? (
              <text key={label} x={xAt(index)} y={height - 8} textAnchor="middle" fontSize={11} fill="#A0AEC0">
                {label}
              </text>
            ) : null,
          )}

          {hoverIndex != null && hovered.length > 0 && (
            <line
              x1={xAt(hoverIndex)} x2={xAt(hoverIndex)} y1={PAD.top} y2={height - PAD.bottom}
              stroke="#CBD5E0" strokeWidth={1} strokeDasharray="3 3"
            />
          )}

          {/* 흐린 선을 먼저 깔아야 진한 선이 위로 온다. */}
          {[...series].sort((a, b) => Number(!!b.muted) - Number(!!a.muted)).map((s) => (
            <g key={s.key} opacity={s.muted ? 0.5 : 1}>
              {segmentsOf(s).map((points, index) => (
                <polyline
                  key={index}
                  points={points.map((p) => `${p.x},${p.y}`).join(' ')}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={s.muted ? 1.5 : 2}
                  strokeDasharray={s.muted ? '5 4' : undefined}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}
              {s.values.map((value, index) =>
                value == null ? null : (
                  <circle
                    key={index}
                    cx={xAt(index)}
                    cy={yOf(s)(value)}
                    r={(s.muted ? 2.5 : 3.5) + (hoverIndex === index ? 1 : 0)}
                    fill="#FFFFFF"
                    stroke={s.color}
                    strokeWidth={s.muted ? 1.5 : 2}
                  />
                ),
              )}
            </g>
          ))}
        </svg>
      )}

      {!hasData && (
        <Box position="absolute" inset={0} display="flex" alignItems="center" justifyContent="center">
          <Text fontSize="sm" color="gray.400">{emptyText}</Text>
        </Box>
      )}

      {hoverIndex != null && hovered.length > 0 && (
        <Box
          ref={tooltipRef}
          position="absolute"
          top={0}
          left={`${tooltipLeft}px`}
          bg="white"
          borderWidth="1px"
          borderRadius="md"
          shadow="sm"
          px={3}
          py={2}
          pointerEvents="none"
          maxW="60%"
        >
          <Text fontSize="xs" color="gray.500" mb={1}>{labels[hoverIndex]}</Text>
          {hovered.slice(0, 12).map((s) => (
            <Text key={s.label} fontSize="xs" noOfLines={1} opacity={s.muted ? 0.7 : 1}>
              <Box
                as="span"
                display="inline-block"
                w="8px"
                h="8px"
                borderRadius="full"
                bg={s.muted ? 'transparent' : s.color}
                border={s.muted ? '2px solid' : undefined}
                borderColor={s.color}
                mr={2}
              />
              {s.label} — <b>{s.value}{s.unit}</b>
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
}

/** 키워드마다 다른 색을 주려고 돌려 쓰는 색표. */
export const SERIES_COLORS = [
  '#E53E3E', '#3182CE', '#38A169', '#D69E2E', '#805AD5',
  '#DD6B20', '#319795', '#D53F8C', '#2B6CB0', '#718096',
];

export function colorOf(index: number): string {
  return SERIES_COLORS[index % SERIES_COLORS.length];
}
