// 순위 추적 리포트의 집계.
// 하루치 기록(rank_checks / crank_checks)을 "그룹 → 상품 → 키워드"로 묶어
// 어제·그저께·지난주 같은 요일의 클릭 수와 순위를 비교한다.
//
// - 클릭 수: 그날 "찾음"으로 기록된 횟수
// - 그날의 순위: 그날 마지막으로 기록된 순위. 마지막 기록이 "못 찾음"이면 미발견으로 본다.

import type { ReportMode, RankCheck, CRankCheck } from '@shared/types';
import { rankChecksRepo, crankChecksRepo, knowledgesRepo, crankKnowledgesRepo, productsRepo, workersRepo } from '../repos';
import { addDays, kstDayStart, DAY_MS } from './kst';

const NO_GROUP = '(그룹 없음)';
/** 쇼핑 검색 결과 한 페이지의 상품 수. 대시보드 순위추적 화면과 같은 기준이다. */
const SHOPPING_PAGE_SIZE = 40;
const SEP = '\u0001';

/** 모드와 상관없이 같은 모양으로 맞춘 기록 한 줄. */
interface NormRow {
  groupName: string;
  productKey: string;
  productLabel: string;
  keyword: string;
  /** 전체 순위(1부터). 못 찾았거나 순위를 모르면 null. */
  rank: number | null;
  found: boolean;
  workerId?: string;
  workerName?: string;
}

/** 키워드 하나의 하루치 집계. */
interface DayStat {
  groupName: string;
  productKey: string;
  productLabel: string;
  keyword: string;
  clicks: number;
  /** 그날 마지막 기록이 "찾음"인지 */
  lastFound: boolean;
  /** 그날 마지막 기록의 순위 */
  rank: number | null;
}

export type KeywordStatus = 'found' | 'missing' | 'none';

export interface KeywordStat {
  groupName: string;
  productKey: string;
  productLabel: string;
  keyword: string;
  clicks: number;
  clicksPrev: number;
  clicksLastWeek: number;
  /** found = 순위 확인됨, missing = 마지막 기록이 못 찾음, none = 기록 없음 */
  status: KeywordStatus;
  rank: number | null;
  rankPrev: number | null;
  rankLastWeek: number | null;
  /** 전일 대비 순위 변동. 양수 = 상승(순위 숫자가 작아짐). 비교할 수 없으면 null. */
  deltaPrev: number | null;
  /** 지난주 같은 요일 대비 순위 변동. */
  deltaLastWeek: number | null;
  /** 지금 워커에 연결된 그룹에서 켜져 있는 키워드인지 */
  active: boolean;
}

export interface ProductStat {
  productKey: string;
  productLabel: string;
  clicks: number;
  clicksPrev: number;
  keywords: KeywordStat[];
}

export interface GroupStat {
  groupName: string;
  clicks: number;
  clicksPrev: number;
  products: ProductStat[];
}

export interface WorkerStat {
  workerId: string;
  workerName: string;
  clicks: number;
  /** 전일 클릭 수. 전일에 워커 기록이 없으면 null. */
  clicksPrev: number | null;
  /** 이 모드의 작업이 배정되어 있는 워커인지 */
  expected: boolean;
}

export interface DailyReport {
  mode: ReportMode;
  dateKey: string;
  /** 어제 기록이 한 건이라도 있는지 */
  hasActivity: boolean;
  /** 지금 워커에 연결되어 켜져 있는 키워드 수 */
  activeKeywordCount: number;
  totals: {
    clicks: number;
    clicksPrev: number;
    clicksLastWeek: number;
    /** 전일·지난주 기록이 아예 없으면 비교하지 않는다. */
    hasPrev: boolean;
    hasLastWeek: boolean;
  };
  counts: {
    up: number;
    down: number;
    same: number;
    missing: number;
    /** 전일 순위가 없어 비교할 수 없는(새로 잡힌) 키워드 */
    fresh: number;
    /** 어제 작업한 상품 수·키워드 수 */
    products: number;
    keywords: number;
  };
  groups: GroupStat[];
  workers: {
    list: WorkerStat[];
    /** 워커 정보 없이 기록된 클릭 수(워커 기록 기능 배포 전) */
    untaggedClicks: number;
    workedCount: number;
    expectedCount: number;
  };
  /** 마지막 기록이 "못 찾음"인 키워드 */
  missing: KeywordStat[];
  /** 켜져 있는데 어제 기록이 없는 키워드 */
  noRecord: KeywordStat[];
  /** 모든 키워드(그룹·상품 순) */
  keywords: KeywordStat[];
}

function entryKey(groupName: string, productKey: string, keyword: string): string {
  return [groupName, productKey, keyword].join(SEP);
}

function positiveInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function normalizeRankRow(r: RankCheck, productNames: Map<string, string>): NormRow {
  const pos = positiveInt(r.rankPosition);
  let rank: number | null = null;
  if (r.found && pos !== null) {
    if (r.mode === 'blog') {
      // 블로그: 워커가 여러 페이지를 통틀어 센 순번을 보낸다.
      rank = pos;
    } else {
      // 쇼핑: 워커가 광고를 빼고 센 값이 있으면 그걸 쓰고,
      // 없는 예전 기록만 "(페이지-1)×40 + 자리" 로 어림잡는다.
      const page = positiveInt(r.pageNumber) ?? 1;
      rank = positiveInt(r.rankAbsolute) ?? (page - 1) * SHOPPING_PAGE_SIZE + pos;
    }
  }
  const label = r.mode === 'blog'
    ? r.itemName
    : (r.purchaseName?.trim() || productNames.get(r.itemName) || r.itemName);
  return {
    groupName: r.groupName?.trim() || NO_GROUP,
    productKey: r.itemName,
    productLabel: label,
    keyword: r.keyword,
    rank,
    found: r.found,
    workerId: r.workerId,
    workerName: r.workerName,
  };
}

function normalizeCrankRow(r: CRankCheck): NormRow {
  return {
    groupName: r.groupName?.trim() || NO_GROUP,
    productKey: [r.cafeName, r.postTitle].join(SEP),
    productLabel: `${r.cafeName} · ${r.postTitle}`,
    keyword: r.keyword,
    rank: r.found ? positiveInt(r.rankPosition) : null,
    found: r.found,
    workerId: r.workerId,
    workerName: r.workerName,
  };
}

/** 하루치 기록(시간순)을 키워드별로 묶는다. */
function summarizeDay(rows: NormRow[]): Map<string, DayStat> {
  const out = new Map<string, DayStat>();
  for (const r of rows) {
    const key = entryKey(r.groupName, r.productKey, r.keyword);
    let stat = out.get(key);
    if (!stat) {
      stat = {
        groupName: r.groupName, productKey: r.productKey, productLabel: r.productLabel, keyword: r.keyword,
        clicks: 0, lastFound: false, rank: null,
      };
      out.set(key, stat);
    }
    if (r.found) stat.clicks += 1;
    // rows 는 시간순이므로 마지막에 덮어쓴 값이 그날의 마지막 기록이다.
    stat.lastFound = r.found;
    stat.rank = r.found ? r.rank : null;
    stat.productLabel = r.productLabel;
  }
  return out;
}

function sumClicks(day: Map<string, DayStat>): number {
  let total = 0;
  for (const s of day.values()) total += s.clicks;
  return total;
}

/** 한 날짜의 기록을 한 번만 읽어 세 모드가 나눠 쓰게 하는 읽기 도우미. */
export interface ReportSource {
  rows(mode: ReportMode, dateKey: string): NormRow[];
}

export function createReportSource(): ReportSource {
  const rankCache = new Map<string, RankCheck[]>();
  const crankCache = new Map<string, CRankCheck[]>();
  let productNames: Map<string, string> | null = null;

  const range = (dateKey: string): [number, number] => {
    const start = kstDayStart(dateKey);
    return [start, start + DAY_MS];
  };

  return {
    rows(mode, dateKey) {
      if (mode === 'crank') {
        let list = crankCache.get(dateKey);
        if (!list) {
          list = crankChecksRepo.listByRange(...range(dateKey));
          crankCache.set(dateKey, list);
        }
        return list.map(normalizeCrankRow);
      }
      let list = rankCache.get(dateKey);
      if (!list) {
        list = rankChecksRepo.listByRange(...range(dateKey));
        rankCache.set(dateKey, list);
      }
      if (!productNames) {
        productNames = new Map(productsRepo.list().map((p) => [p.productNumber, p.productName]));
      }
      const names = productNames;
      return list.filter((r) => (r.mode ?? 'shopping') === mode).map((r) => normalizeRankRow(r, names));
    },
  };
}

interface ActiveEntry {
  groupName: string;
  productKey: string;
  productLabel: string;
  keyword: string;
}

/** 지금 워커에 연결된 그룹에서 켜져 있는 키워드와, 그 작업이 배정된 워커. */
function loadActive(mode: ReportMode): { entries: ActiveEntry[]; expectedWorkerIds: Set<string> } {
  const workers = workersRepo.list();
  const entries: ActiveEntry[] = [];
  const expectedWorkerIds = new Set<string>();

  if (mode === 'crank') {
    const assigned = new Set(workers.flatMap((w) => w.assignedGroupNames));
    const groupsWithWork = new Set<string>();
    for (const k of crankKnowledgesRepo.findAll()) {
      if (!k.isActive || !k.groupName || !assigned.has(k.groupName)) continue;
      groupsWithWork.add(k.groupName);
      entries.push({
        groupName: k.groupName,
        productKey: [k.cafeName, k.postTitle].join(SEP),
        productLabel: `${k.cafeName} · ${k.postTitle}`,
        keyword: k.keyword,
      });
    }
    for (const w of workers) {
      if (w.assignedGroupNames.some((g) => groupsWithWork.has(g))) expectedWorkerIds.add(w.id);
    }
    return { entries, expectedWorkerIds };
  }

  const modeWorkers = workers.filter((w) => (w.mode ?? 'shopping') === mode);
  const assigned = new Set(modeWorkers.flatMap((w) => w.assignedGroupNames));
  const productNames = new Map(productsRepo.list().map((p) => [p.productNumber, p.productName]));
  const groupsWithWork = new Set<string>();
  for (const k of knowledgesRepo.list()) {
    if (k.isActive === false || (k.mode ?? 'shopping') !== mode) continue;
    if (!k.groupName || !assigned.has(k.groupName)) continue;
    groupsWithWork.add(k.groupName);
    entries.push({
      groupName: k.groupName,
      productKey: k.itemName,
      productLabel: mode === 'blog' ? k.itemName : (k.purchaseName?.trim() || productNames.get(k.itemName) || k.itemName),
      keyword: k.keyword,
    });
  }
  for (const w of modeWorkers) {
    if (w.assignedGroupNames.some((g) => groupsWithWork.has(g))) expectedWorkerIds.add(w.id);
  }
  return { entries, expectedWorkerIds };
}

function workerClicks(rows: NormRow[]): { byWorker: Map<string, { name: string; clicks: number }>; untagged: number; tagged: number } {
  const byWorker = new Map<string, { name: string; clicks: number }>();
  let untagged = 0;
  let tagged = 0;
  for (const r of rows) {
    if (!r.workerId) {
      if (r.found) untagged += 1;
      continue;
    }
    tagged += 1;
    let w = byWorker.get(r.workerId);
    if (!w) {
      w = { name: r.workerName || r.workerId, clicks: 0 };
      byWorker.set(r.workerId, w);
    }
    if (r.found) w.clicks += 1;
  }
  return { byWorker, untagged, tagged };
}

/** 한 모드의 일일 리포트 데이터를 만든다. dateKey 는 리포트 대상 날짜(한국 날짜)다. */
export function buildDailyReport(mode: ReportMode, dateKey: string, source: ReportSource = createReportSource()): DailyReport {
  const rowsToday = source.rows(mode, dateKey);
  const rowsPrev = source.rows(mode, addDays(dateKey, -1));
  const rowsLastWeek = source.rows(mode, addDays(dateKey, -7));

  const today = summarizeDay(rowsToday);
  const prev = summarizeDay(rowsPrev);
  const lastWeek = summarizeDay(rowsLastWeek);
  const { entries: activeEntries, expectedWorkerIds } = loadActive(mode);

  // 리포트 대상: 어제 기록이 있는 키워드 + 지금 켜져 있는 키워드
  const stats = new Map<string, KeywordStat>();
  const makeStat = (base: ActiveEntry, key: string, active: boolean): KeywordStat => {
    const t = today.get(key);
    const p = prev.get(key);
    const w = lastWeek.get(key);
    const status: KeywordStatus = !t ? 'none' : t.lastFound ? 'found' : 'missing';
    const rank = t && t.lastFound ? t.rank : null;
    const rankPrev = p && p.lastFound ? p.rank : null;
    const rankLastWeek = w && w.lastFound ? w.rank : null;
    return {
      groupName: base.groupName,
      productKey: base.productKey,
      productLabel: base.productLabel,
      keyword: base.keyword,
      clicks: t?.clicks ?? 0,
      clicksPrev: p?.clicks ?? 0,
      clicksLastWeek: w?.clicks ?? 0,
      status,
      rank,
      rankPrev,
      rankLastWeek,
      deltaPrev: rank !== null && rankPrev !== null ? rankPrev - rank : null,
      deltaLastWeek: rank !== null && rankLastWeek !== null ? rankLastWeek - rank : null,
      active,
    };
  };

  for (const [key, t] of today) stats.set(key, makeStat(t, key, false));
  for (const e of activeEntries) {
    const key = entryKey(e.groupName, e.productKey, e.keyword);
    const existing = stats.get(key);
    if (existing) {
      existing.active = true;
      existing.productLabel = e.productLabel;
    } else {
      stats.set(key, makeStat(e, key, true));
    }
  }

  // 그룹 → 상품 → 키워드로 묶기
  const groupMap = new Map<string, Map<string, ProductStat>>();
  for (const s of stats.values()) {
    let products = groupMap.get(s.groupName);
    if (!products) {
      products = new Map();
      groupMap.set(s.groupName, products);
    }
    let product = products.get(s.productKey);
    if (!product) {
      product = { productKey: s.productKey, productLabel: s.productLabel, clicks: 0, clicksPrev: 0, keywords: [] };
      products.set(s.productKey, product);
    }
    product.clicks += s.clicks;
    product.clicksPrev += s.clicksPrev;
    product.keywords.push(s);
  }

  const byName = (a: string, b: string) => a.localeCompare(b, 'ko');
  const groups: GroupStat[] = [...groupMap.entries()]
    .sort(([a], [b]) => byName(a, b))
    .map(([groupName, products]) => {
      const list = [...products.values()].sort((a, b) => b.clicks - a.clicks || byName(a.productLabel, b.productLabel));
      for (const p of list) {
        p.keywords.sort((a, b) => b.clicks - a.clicks || byName(a.keyword, b.keyword));
      }
      return {
        groupName,
        clicks: list.reduce((sum, p) => sum + p.clicks, 0),
        clicksPrev: list.reduce((sum, p) => sum + p.clicksPrev, 0),
        products: list,
      };
    });

  const keywords = groups.flatMap((g) => g.products.flatMap((p) => p.keywords));
  const worked = keywords.filter((k) => k.status !== 'none');

  // 워커별 클릭 수
  const todayWorkers = workerClicks(rowsToday);
  const prevWorkers = workerClicks(rowsPrev);
  const currentNames = new Map(workersRepo.list().map((w) => [w.id, w.name]));
  const workerIds = new Set<string>([...todayWorkers.byWorker.keys(), ...expectedWorkerIds]);
  const workerList: WorkerStat[] = [...workerIds].map((id) => ({
    workerId: id,
    workerName: currentNames.get(id) ?? todayWorkers.byWorker.get(id)?.name ?? id,
    clicks: todayWorkers.byWorker.get(id)?.clicks ?? 0,
    clicksPrev: prevWorkers.tagged > 0 ? (prevWorkers.byWorker.get(id)?.clicks ?? 0) : null,
    expected: expectedWorkerIds.has(id),
  })).sort((a, b) => b.clicks - a.clicks || byName(a.workerName, b.workerName));

  return {
    mode,
    dateKey,
    hasActivity: rowsToday.length > 0,
    activeKeywordCount: activeEntries.length,
    totals: {
      clicks: sumClicks(today),
      clicksPrev: sumClicks(prev),
      clicksLastWeek: sumClicks(lastWeek),
      hasPrev: rowsPrev.length > 0,
      hasLastWeek: rowsLastWeek.length > 0,
    },
    counts: {
      up: worked.filter((k) => k.deltaPrev !== null && k.deltaPrev > 0).length,
      down: worked.filter((k) => k.deltaPrev !== null && k.deltaPrev < 0).length,
      same: worked.filter((k) => k.deltaPrev === 0).length,
      missing: worked.filter((k) => k.status === 'missing').length,
      fresh: worked.filter((k) => k.status === 'found' && k.rank !== null && k.rankPrev === null).length,
      products: new Set(worked.map((k) => entryKey(k.groupName, k.productKey, ''))).size,
      keywords: worked.length,
    },
    groups,
    workers: {
      list: workerList,
      untaggedClicks: todayWorkers.untagged,
      workedCount: workerList.filter((w) => w.clicks > 0).length,
      expectedCount: expectedWorkerIds.size,
    },
    missing: keywords.filter((k) => k.status === 'missing'),
    noRecord: keywords.filter((k) => k.status === 'none'),
    keywords,
  };
}
