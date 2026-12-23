import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  ButtonGroup,
  Collapse,
  Divider,
  Flex,
  HStack,
  Heading,
  Icon,
  Input,
  InputGroup,
  InputLeftElement,
  SimpleGrid,
  Spinner,
  Stack,
  Stat,
  StatLabel,
  StatNumber,
  Table,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tr,
  Wrap,
  WrapItem,
} from '@chakra-ui/react';
import {
  FiChevronDown,
  FiChevronRight,
  FiMinus,
  FiRefreshCw,
  FiSearch,
  FiTrendingDown,
  FiTrendingUp,
} from 'react-icons/fi';
import type { Knowledge, RankDailySeries, RankDailyStats } from '@shared/types';
import LineChart, { colorOf, type ChartSeries } from '@/components/LineChart';
import { api } from '@/api';

/** 한 상품에 묶인 키워드들. 그래프 하나에 이 키워드들을 색만 달리해서 겹쳐 그린다. */
interface ProductStats {
  itemName: string;
  purchaseName?: string;
  groupName: string;
  keywords: RankDailySeries[];
}

interface GroupStats {
  groupName: string;
  products: ProductStats[];
}

const NO_GROUP = '그룹 없음';
const PERIODS = [7, 14, 30];

/** 상품 그래프에 무엇을 그릴지. 기본은 둘을 겹쳐 보는 것이다. */
type Metric = 'both' | 'rank' | 'clicks';
/**
 * "지금 상태" 를 볼 때 거슬러 보는 날 수.
 *
 * 어제 하루 거르는 일이 흔해서 오늘 것만 보면 멀쩡한 상품이 빠진다. 반대로 기간 전체를 보면
 * 2주 전에 10위였던 상품이 지금도 10위인 것처럼 보인다. 사흘이 그 사이다.
 */
const RECENT_DAYS = 3;

/** 가로축에 쓸 짧은 날짜. "2026-12-17" → "12-17" */
const shortDate = (date: string) => date.slice(5);

/** 그 키워드의 가장 최근 순위. 기간 안에 한 번도 못 찾았으면 없다. */
function latestRankOf(series: RankDailySeries): number | null {
  for (let i = series.points.length - 1; i >= 0; i--) {
    if (series.points[i].totalRank != null) return series.points[i].totalRank;
  }
  return null;
}

/** 최근 RECENT_DAYS 일 안에서의 가장 최근 순위. 그 안에 못 찾았으면 없다. */
function recentRankOf(series: RankDailySeries): number | null {
  const from = Math.max(series.points.length - RECENT_DAYS, 0);
  for (let i = series.points.length - 1; i >= from; i--) {
    if (series.points[i].totalRank != null) return series.points[i].totalRank;
  }
  return null;
}

/** 최근 RECENT_DAYS 일 안에 기록이 있었는지. 그룹 차례를 정할 때 쓴다. */
function hasRecentRecord(series: RankDailySeries): boolean {
  const from = Math.max(series.points.length - RECENT_DAYS, 0);
  for (let i = series.points.length - 1; i >= from; i--) {
    const point = series.points[i];
    if (point.totalRank != null || point.missed || point.clicks > 0) return true;
  }
  return false;
}

/** 기간 안에서 기록이 한 번이라도 있었는지. 없으면 "아직 안 돌린" 키워드다. */
function hasAnyRecord(series: RankDailySeries): boolean {
  return series.points.some((p) => p.totalRank != null || p.missed || p.clicks > 0);
}

/** 마지막 기록이 "못 찾음" 인지. 카드의 "찾을 수 없는 키워드" 기준이다. */
function isMissing(series: RankDailySeries): boolean {
  for (let i = series.points.length - 1; i >= 0; i--) {
    const point = series.points[i];
    if (point.totalRank != null) return false;
    if (point.missed) return true;
  }
  return false;
}

function RankText({ rank }: { rank: number | null }) {
  if (rank == null) return <Text as="span" fontSize="xs" color="orange.500">못 찾음</Text>;
  return (
    <Text as="span" fontSize="xs" color={rank <= 10 ? 'green.600' : 'gray.600'} fontWeight={rank <= 10 ? 'bold' : 'normal'}>
      {rank}위
    </Text>
  );
}

/** 상품 하나의 그래프 + 키워드 범례. 키워드를 눌러 선을 켜고 끈다. */
function ProductChart({ product, dates }: { product: ProductStats; dates: string[] }) {
  const [metric, setMetric] = useState<Metric>('both');
  const [hidden, setHidden] = useState<Set<string>>(new Set());

  const toggle = (keyword: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(keyword)) next.delete(keyword);
      else next.add(keyword);
      return next;
    });

  const shown = product.keywords
    .map((k, index) => ({ keyword: k, color: colorOf(index) }))
    .filter(({ keyword }) => !hidden.has(keyword.keyword));

  // 함께 보기에서는 순위를 진한 실선, 클릭을 같은 색 연한 점선으로 깐다. 눈금이 아예 다른 값이라
  // 클릭은 오른쪽 눈금을 쓴다. 클릭이 늘 때 순위가 따라 오르는지 한눈에 보려는 것이다.
  const series: ChartSeries[] = shown.flatMap(({ keyword, color }) => {
    const rank: ChartSeries = {
      key: `${keyword.keyword}:rank`,
      label: keyword.keyword,
      color,
      values: keyword.points.map((p) => p.totalRank),
    };
    const clicks: ChartSeries = {
      key: `${keyword.keyword}:clicks`,
      label: `${keyword.keyword} 클릭`,
      color,
      values: keyword.points.map((p) => p.clicks),
      axis: metric === 'both' ? 'right' : undefined,
      muted: metric === 'both',
    };
    if (metric === 'rank') return [rank];
    if (metric === 'clicks') return [clicks];
    return [rank, clicks];
  });

  const bestRank = product.keywords
    .map(latestRankOf)
    .filter((r): r is number => r != null)
    .sort((a, b) => a - b)[0];
  const totalClicks = product.keywords.reduce(
    (sum, k) => sum + k.points.reduce((s, p) => s + p.clicks, 0),
    0,
  );

  return (
    <Box borderWidth="1px" borderRadius="lg" p={4} bg="white">
      <Flex align="center" mb={3} gap={3} wrap="wrap">
        <Box flex="1" minW="200px">
          <Text fontWeight="bold">{product.purchaseName || product.itemName}</Text>
          <HStack spacing={2} mt={1}>
            <Badge colorScheme="gray" fontSize="2xs">상품번호: {product.itemName}</Badge>
            <Text fontSize="xs" color="gray.500">키워드 {product.keywords.length}개</Text>
            {bestRank != null && <Badge colorScheme="blue" fontSize="2xs">최고 {bestRank}위</Badge>}
            {totalClicks > 0 && <Badge colorScheme="teal" fontSize="2xs">기간 내 {totalClicks}클릭</Badge>}
          </HStack>
        </Box>
        <ButtonGroup size="xs" isAttached variant="outline">
          <Button onClick={() => setMetric('both')} colorScheme={metric === 'both' ? 'purple' : 'gray'} variant={metric === 'both' ? 'solid' : 'outline'}>
            순위+클릭
          </Button>
          <Button onClick={() => setMetric('rank')} colorScheme={metric === 'rank' ? 'blue' : 'gray'} variant={metric === 'rank' ? 'solid' : 'outline'}>
            순위
          </Button>
          <Button onClick={() => setMetric('clicks')} colorScheme={metric === 'clicks' ? 'teal' : 'gray'} variant={metric === 'clicks' ? 'solid' : 'outline'}>
            클릭
          </Button>
        </ButtonGroup>
      </Flex>

      <LineChart
        labels={dates.map(shortDate)}
        series={series}
        invertY={metric !== 'clicks'}
        unit={metric === 'clicks' ? '번' : '위'}
        rightUnit="번"
        emptyText={metric === 'clicks' ? '기간 안에 클릭이 없습니다.' : '기간 안에 잡힌 순위가 없습니다.'}
      />
      <Text fontSize="2xs" color="gray.400" mt={1} textAlign="right">
        {metric === 'clicks'
          ? '왼쪽 눈금은 클릭 수입니다.'
          : metric === 'rank'
            ? '위로 갈수록 높은 순위입니다. 못 찾은 날은 선이 끊깁니다.'
            : '진한 실선은 순위(왼쪽 눈금, 위로 갈수록 높음), 연한 점선은 클릭 수(오른쪽 눈금)입니다.'}
      </Text>

      <Wrap spacing={2} mt={3}>
        {product.keywords.map((k, index) => {
          const off = hidden.has(k.keyword);
          const clicks = k.points.reduce((s, p) => s + p.clicks, 0);
          return (
            <WrapItem key={k.keyword}>
              <Button
                size="xs"
                variant="outline"
                onClick={() => toggle(k.keyword)}
                opacity={off ? 0.4 : 1}
                borderColor={off ? 'gray.200' : colorOf(index)}
                leftIcon={
                  <Box w="10px" h="10px" borderRadius="full" bg={off ? 'gray.300' : colorOf(index)} />
                }
                fontWeight="normal"
              >
                <HStack spacing={2}>
                  <Text>{k.keyword}</Text>
                  <RankText rank={latestRankOf(k)} />
                  <Text fontSize="xs" color="teal.600">{clicks}클릭</Text>
                </HStack>
              </Button>
            </WrapItem>
          );
        })}
      </Wrap>
    </Box>
  );
}

function GroupPanel({ group, dates, open, onToggle }: {
  group: GroupStats;
  dates: string[];
  open: boolean;
  onToggle: () => void;
}) {
  const keywordCount = group.products.reduce((s, p) => s + p.keywords.length, 0);
  const clicks = group.products.reduce(
    (sum, p) => sum + p.keywords.reduce((s, k) => s + k.points.reduce((a, b) => a + b.clicks, 0), 0),
    0,
  );

  return (
    <Box borderWidth="1px" borderRadius="lg" bg="white" mb={3}>
      <Flex px={4} py={3} align="center" cursor="pointer" onClick={onToggle} _hover={{ bg: 'gray.50' }} borderBottomWidth={open ? '1px' : 0}>
        <Icon as={open ? FiChevronDown : FiChevronRight} mr={2} />
        <Badge colorScheme="purple" mr={3}>{group.groupName}</Badge>
        <Text fontSize="sm" color="gray.600">상품 {group.products.length}개 · 키워드 {keywordCount}개</Text>
        <Box flex="1" />
        {clicks > 0 && <Badge colorScheme="teal">기간 내 {clicks}클릭</Badge>}
      </Flex>
      <Collapse in={open} unmountOnExit>
        <Stack spacing={3} p={3} bg="gray.50">
          {group.products.map((p) => (
            <ProductChart key={p.itemName} product={p} dates={dates} />
          ))}
        </Stack>
      </Collapse>
    </Box>
  );
}

export default function RankStatsPage() {
  const [knowledges, setKnowledges] = useState<Knowledge[]>([]);
  const [stats, setStats] = useState<RankDailyStats>({ dates: [], items: [] });
  const [days, setDays] = useState(14);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
  const [openPanel, setOpenPanel] = useState<'top10' | 'missing' | null>(null);
  const [dayIndex, setDayIndex] = useState<number | null>(null);
  const reloadTimer = useRef<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [items, daily] = await Promise.all([api.knowledges.list(), api.rankStats.daily(days)]);
      setKnowledges(items.filter((k) => k.mode === 'shopping' && k.isActive));
      setStats(daily);
    } catch { /* 화면은 빈 상태로 둔다 */ }
    setLoading(false);
  }, [days]);

  useEffect(() => { load(); }, [load]);

  // 워커가 순위를 보고하면 다시 받아온다. 보고가 몰릴 때 과하게 조회하지 않도록 잠깐 모았다가 한 번만 부른다.
  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
    ws.onmessage = (ev) => {
      try {
        if (JSON.parse(ev.data).type !== 'rank:update') return;
        if (reloadTimer.current) window.clearTimeout(reloadTimer.current);
        reloadTimer.current = window.setTimeout(load, 5000);
      } catch { /* 형식이 다른 메시지는 넘긴다 */ }
    };
    return () => {
      if (reloadTimer.current) window.clearTimeout(reloadTimer.current);
      ws.close();
    };
  }, [load]);

  const { dates, items } = stats;

  // 등록된 키워드를 기준으로 묶는다. 기록이 아직 없는 키워드도 빈 선으로 자리를 잡아야 해서다.
  const groups = useMemo<GroupStats[]>(() => {
    const seriesMap = new Map<string, RankDailySeries>();
    for (const series of items) seriesMap.set(`${series.itemName}::${series.keyword}`, series);

    const empty = (k: Knowledge): RankDailySeries => ({
      itemName: k.itemName,
      keyword: k.keyword,
      purchaseName: k.purchaseName,
      groupName: k.groupName,
      points: dates.map((date) => ({ date, totalRank: null, clicks: 0, missed: false })),
    });

    const byGroup = new Map<string, Map<string, ProductStats>>();
    for (const k of knowledges) {
      const groupName = k.groupName || NO_GROUP;
      let products = byGroup.get(groupName);
      if (!products) { products = new Map(); byGroup.set(groupName, products); }
      let product = products.get(k.itemName);
      if (!product) {
        product = { itemName: k.itemName, purchaseName: k.purchaseName, groupName, keywords: [] };
        products.set(k.itemName, product);
      }
      product.keywords.push(seriesMap.get(`${k.itemName}::${k.keyword}`) ?? empty(k));
    }

    // 요즘 돌고 있는 그룹을 위로 올린다. 한참 전에 끝난 그룹이 위에 있으면 매번 스크롤해야 한다.
    const isRecent = (group: GroupStats) =>
      group.products.some((p) => p.keywords.some(hasRecentRecord));

    return [...byGroup.entries()]
      .map(([groupName, products]) => ({ groupName, products: [...products.values()] }))
      .sort((a, b) => {
        const recentA = isRecent(a);
        const recentB = isRecent(b);
        if (recentA !== recentB) return recentA ? -1 : 1;
        return a.groupName.localeCompare(b.groupName, 'ko');
      });
  }, [knowledges, items, dates]);

  const allProducts = useMemo(() => groups.flatMap((g) => g.products), [groups]);

  // ── 상단 통계 ──
  const top10Products = useMemo(
    () => allProducts.filter((p) => p.keywords.some((k) => {
      const rank = recentRankOf(k);
      return rank != null && rank <= 10;
    })),
    [allProducts],
  );

  const missingKeywords = useMemo(
    () => allProducts.flatMap((p) => p.keywords.filter(isMissing).map((k) => ({ product: p, keyword: k.keyword }))),
    [allProducts],
  );

  const neverCheckedKeywords = useMemo(
    () => allProducts.flatMap((p) => p.keywords.filter((k) => !hasAnyRecord(k)).map((k) => ({ product: p, keyword: k.keyword }))),
    [allProducts],
  );

  // ── 하루치 요약 (텔레그램 리포트와 같은 기준) ──
  const selectedDay = dayIndex ?? Math.max(dates.length - 1, 0);
  const daily = useMemo(() => {
    let clicks = 0, up = 0, down = 0, same = 0, fresh = 0, missed = 0;
    const workedProducts = new Set<string>();
    let workedKeywords = 0;
    for (const series of items) {
      const point = series.points[selectedDay];
      const before = selectedDay > 0 ? series.points[selectedDay - 1] : undefined;
      if (!point) continue;
      clicks += point.clicks;
      const worked = point.clicks > 0 || point.missed || point.totalRank != null;
      if (worked) { workedProducts.add(series.itemName); workedKeywords++; }
      if (point.totalRank != null) {
        if (before?.totalRank == null) fresh++;
        else if (point.totalRank < before.totalRank) up++;
        else if (point.totalRank > before.totalRank) down++;
        else same++;
      } else if (point.missed) missed++;
    }
    const beforeClicks = selectedDay > 0
      ? items.reduce((sum, s) => sum + (s.points[selectedDay - 1]?.clicks ?? 0), 0)
      : null;
    return { clicks, beforeClicks, up, down, same, fresh, missed, products: workedProducts.size, keywords: workedKeywords };
  }, [items, selectedDay]);

  const clickTrendSeries: ChartSeries[] = useMemo(() => [{
    key: 'clicks',
    label: '전체 클릭',
    color: '#319795',
    values: dates.map((_, index) => items.reduce((sum, s) => sum + (s.points[index]?.clicks ?? 0), 0)),
  }], [dates, items]);

  // ── 검색 ──
  const needle = search.trim().toLowerCase();
  const visibleGroups = useMemo(() => {
    if (!needle) return groups;
    return groups
      .map((g) => ({
        groupName: g.groupName,
        products: g.products.filter((p) =>
          (p.purchaseName || '').toLowerCase().includes(needle) ||
          p.itemName.toLowerCase().includes(needle) ||
          g.groupName.toLowerCase().includes(needle) ||
          p.keywords.some((k) => k.keyword.toLowerCase().includes(needle)),
        ),
      }))
      .filter((g) => g.products.length > 0);
  }, [groups, needle]);

  const toggleGroup = (name: string) =>
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const togglePanel = (panel: 'top10' | 'missing') =>
    setOpenPanel((prev) => (prev === panel ? null : panel));

  const cardStyle = (active: boolean, color: string) => ({
    bg: active ? `${color}.50` : 'white',
    borderWidth: active ? '2px' : '1px',
    borderColor: active ? `${color}.400` : 'gray.200',
    borderRadius: 'lg', p: 4, cursor: 'pointer' as const,
    transition: 'all 0.2s', _hover: { borderColor: `${color}.300`, shadow: 'sm' },
  });

  const clickDiff = daily.beforeClicks == null ? null : daily.clicks - daily.beforeClicks;

  return (
    <Stack spacing={5}>
      <Flex justify="space-between" align="center" wrap="wrap" gap={3}>
        <Heading size="md">순위 통계</Heading>
        <HStack>
          <ButtonGroup size="sm" isAttached variant="outline">
            {PERIODS.map((d) => (
              <Button key={d} onClick={() => { setDays(d); setDayIndex(null); }} colorScheme={days === d ? 'blue' : 'gray'} variant={days === d ? 'solid' : 'outline'}>
                {d}일
              </Button>
            ))}
          </ButtonGroup>
          <Button size="sm" variant="outline" leftIcon={<FiRefreshCw />} onClick={load} isLoading={loading}>
            새로고침
          </Button>
        </HStack>
      </Flex>

      {/* ── 상단 통계 ── */}
      <SimpleGrid columns={{ base: 1, md: 3 }} spacing={4}>
        <Stat bg="white" borderWidth="1px" borderRadius="lg" p={4} borderLeftWidth="4px" borderLeftColor="blue.400">
          <StatLabel>배정된 상품</StatLabel>
          <StatNumber>{allProducts.length}</StatNumber>
          <Text fontSize="xs" color="gray.500">키워드 {allProducts.reduce((s, p) => s + p.keywords.length, 0)}개</Text>
        </Stat>
        <Stat {...cardStyle(openPanel === 'top10', 'green')} onClick={() => togglePanel('top10')}>
          <StatLabel>10위권 안에 든 상품</StatLabel>
          <StatNumber color="green.600">{top10Products.length}</StatNumber>
          <Text fontSize="xs" color="gray.500">최근 {RECENT_DAYS}일 기준 · 키워드 하나라도 10위 안이면 포함 · 눌러서 보기</Text>
        </Stat>
        <Stat {...cardStyle(openPanel === 'missing', 'orange')} onClick={() => togglePanel('missing')}>
          <StatLabel>찾을 수 없는 키워드</StatLabel>
          <StatNumber color="orange.500">{missingKeywords.length}</StatNumber>
          <Text fontSize="xs" color="gray.500">마지막 기록이 "못 찾음" · 눌러서 보기</Text>
        </Stat>
      </SimpleGrid>

      <Collapse in={openPanel === 'top10'} unmountOnExit>
        <Box borderWidth="1px" borderRadius="lg" bg="white" p={4}>
          <Text fontWeight="bold" mb={2} fontSize="sm">10위권 안에 든 상품 (최근 {RECENT_DAYS}일)</Text>
          {top10Products.length === 0 ? (
            <Text fontSize="sm" color="gray.500">아직 10위 안에 든 상품이 없습니다.</Text>
          ) : (
            <Table size="sm">
              <Thead bg="gray.50"><Tr><Th>그룹</Th><Th>상품</Th><Th>10위 안 키워드</Th></Tr></Thead>
              <Tbody>
                {top10Products.map((p) => (
                  <Tr key={p.itemName}>
                    <Td><Badge colorScheme="purple" fontSize="2xs">{p.groupName}</Badge></Td>
                    <Td>
                      <Text fontSize="sm">{p.purchaseName || p.itemName}</Text>
                      <Text fontSize="2xs" color="gray.500">{p.itemName}</Text>
                    </Td>
                    <Td>
                      <Wrap spacing={1}>
                        {p.keywords
                          .map((k) => ({ keyword: k.keyword, rank: recentRankOf(k) }))
                          .filter((k) => k.rank != null && k.rank <= 10)
                          .map((k) => (
                            <WrapItem key={k.keyword}>
                              <Badge colorScheme="green" fontSize="2xs">{k.keyword} {k.rank}위</Badge>
                            </WrapItem>
                          ))}
                      </Wrap>
                    </Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          )}
        </Box>
      </Collapse>

      <Collapse in={openPanel === 'missing'} unmountOnExit>
        <Box borderWidth="1px" borderRadius="lg" bg="white" p={4}>
          <Text fontWeight="bold" mb={2} fontSize="sm">찾을 수 없는 키워드</Text>
          {missingKeywords.length === 0 ? (
            <Text fontSize="sm" color="gray.500">못 찾은 키워드가 없습니다.</Text>
          ) : (
            <Table size="sm">
              <Thead bg="gray.50"><Tr><Th>그룹</Th><Th>상품</Th><Th>키워드</Th></Tr></Thead>
              <Tbody>
                {missingKeywords.map(({ product, keyword }) => (
                  <Tr key={`${product.itemName}::${keyword}`}>
                    <Td><Badge colorScheme="purple" fontSize="2xs">{product.groupName}</Badge></Td>
                    <Td>
                      <Text fontSize="sm">{product.purchaseName || product.itemName}</Text>
                      <Text fontSize="2xs" color="gray.500">{product.itemName}</Text>
                    </Td>
                    <Td><Badge colorScheme="orange" fontSize="2xs">{keyword}</Badge></Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          )}
          {neverCheckedKeywords.length > 0 && (
            <Text fontSize="xs" color="gray.500" mt={3}>
              이 기간에 아직 한 번도 돌리지 않은 키워드 {neverCheckedKeywords.length}개는 따로입니다:{' '}
              {neverCheckedKeywords.slice(0, 20).map((k) => `${k.product.purchaseName || k.product.itemName}·${k.keyword}`).join(', ')}
              {neverCheckedKeywords.length > 20 ? ' 외' : ''}
            </Text>
          )}
        </Box>
      </Collapse>

      <Divider />

      {/* ── 데일리 통계 ── */}
      <Box borderWidth="1px" borderRadius="lg" bg="white" p={4}>
        <Flex align="center" mb={3} gap={3} wrap="wrap">
          <Text fontWeight="bold">데일리 통계</Text>
          <Text fontSize="sm" color="gray.500">{dates[selectedDay] ?? '-'}</Text>
          <Box flex="1" />
          <ButtonGroup size="xs" isAttached variant="outline">
            <Button
              onClick={() => setDayIndex(dates.length - 2)}
              isDisabled={dates.length < 2}
              colorScheme={selectedDay === dates.length - 2 ? 'blue' : 'gray'}
              variant={selectedDay === dates.length - 2 ? 'solid' : 'outline'}
            >
              어제
            </Button>
            <Button
              onClick={() => setDayIndex(dates.length - 1)}
              isDisabled={dates.length < 1}
              colorScheme={selectedDay === dates.length - 1 ? 'blue' : 'gray'}
              variant={selectedDay === dates.length - 1 ? 'solid' : 'outline'}
            >
              오늘
            </Button>
          </ButtonGroup>
        </Flex>

        <SimpleGrid columns={{ base: 2, md: 4 }} spacing={3} mb={4}>
          <Stat borderWidth="1px" borderRadius="md" p={3} borderLeftWidth="4px" borderLeftColor="teal.400">
            <StatLabel fontSize="xs">클릭</StatLabel>
            <StatNumber fontSize="xl" color="teal.600">{daily.clicks}</StatNumber>
            {clickDiff != null && (
              <Text fontSize="xs" color={clickDiff >= 0 ? 'teal.600' : 'gray.500'}>
                전날보다 {Math.abs(clickDiff)}번 {clickDiff >= 0 ? '많음' : '적음'}
              </Text>
            )}
          </Stat>
          <Stat borderWidth="1px" borderRadius="md" p={3}>
            <StatLabel fontSize="xs"><HStack spacing={1}><Icon as={FiTrendingUp} color="red.500" /><Text>올라감</Text></HStack></StatLabel>
            <StatNumber fontSize="xl" color="red.500">{daily.up}</StatNumber>
            <Text fontSize="xs" color="gray.500">새로 잡힘 {daily.fresh}개</Text>
          </Stat>
          <Stat borderWidth="1px" borderRadius="md" p={3}>
            <StatLabel fontSize="xs"><HStack spacing={1}><Icon as={FiTrendingDown} color="blue.500" /><Text>내려감</Text></HStack></StatLabel>
            <StatNumber fontSize="xl" color="blue.500">{daily.down}</StatNumber>
            <Text fontSize="xs" color="gray.500">
              <Icon as={FiMinus} verticalAlign="middle" /> 그대로 {daily.same}개
            </Text>
          </Stat>
          <Stat borderWidth="1px" borderRadius="md" p={3}>
            <StatLabel fontSize="xs">못 찾음</StatLabel>
            <StatNumber fontSize="xl" color="orange.500">{daily.missed}</StatNumber>
            <Text fontSize="xs" color="gray.500">상품 {daily.products}개 · 키워드 {daily.keywords}개 작업</Text>
          </Stat>
        </SimpleGrid>

        <Text fontSize="sm" color="gray.600" mb={1}>날짜별 전체 클릭</Text>
        <LineChart labels={dates.map(shortDate)} series={clickTrendSeries} unit="번" height={200} emptyText="기간 안에 클릭 기록이 없습니다." />
      </Box>

      <Divider />

      {/* ── 그룹별 그래프 ── */}
      <InputGroup size="sm" maxW="420px">
        <InputLeftElement pointerEvents="none"><Icon as={FiSearch} color="gray.400" /></InputLeftElement>
        <Input placeholder="상품명 · 상품번호 · 키워드로 찾기" value={search} onChange={(e) => setSearch(e.target.value)} />
      </InputGroup>

      {loading && items.length === 0 ? (
        <Flex justify="center" py={10}><Spinner /></Flex>
      ) : visibleGroups.length === 0 ? (
        <Box borderWidth="1px" borderRadius="lg" p={8} textAlign="center">
          <Text color="gray.500">{needle ? '찾는 상품이 없습니다.' : '등록된 키워드가 없습니다.'}</Text>
        </Box>
      ) : (
        <Box>
          {visibleGroups.map((g) => (
            <GroupPanel
              key={g.groupName}
              group={g}
              dates={dates}
              // 검색 중에는 찾은 그룹을 바로 펼쳐 보여준다.
              open={!!needle || openGroups.has(g.groupName)}
              onToggle={() => toggleGroup(g.groupName)}
            />
          ))}
        </Box>
      )}
    </Stack>
  );
}
