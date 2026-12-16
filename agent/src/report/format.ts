// 일일 리포트 데이터를 텔레그램 메시지(HTML 형식 글)로 바꾼다.
// 굵게 표시는 <b> 태그만 쓰고, 상품명·키워드 등 바깥에서 온 글자는 모두 escapeHtml 을 거친다.
//
// 읽는 순서: ① 요약(클릭 수, 순위가 오르내린 키워드 수) → ② 상품별로 키워드마다 순위·클릭 수
// 키워드 한 줄은 맨 앞 그림 하나로 상태를 알 수 있게 한다.
//   🔺 올라감  🔽 내려감  ➖ 그대로  🆕 새로 잡힘  ❌ 못 찾음  ⚪ 기록 없음

import type { ReportMode } from '@shared/types';
import type { DailyReport, GroupStat, KeywordStat, ProductStat } from './aggregate';
import { addDays, kstWeekday, shortDateLabel } from './kst';

/** 텔레그램 메시지 한 통의 한도는 4,096자다. 여유를 두고 자른다. */
export const MESSAGE_LIMIT = 3800;
/** 키워드가 이보다 많으면 키워드별 줄은 빼고 상품 단위로만 적는다(메시지가 수십 통이 되는 것을 막는다). */
const KEYWORD_DETAIL_LIMIT = 400;
const TOP_COUNT = 5;
const NAME_LIST_COUNT = 10;
const WORKER_LINE_COUNT = 30;
const DIVIDER = '━━━━━━━━━━━━';

export const MODE_LABEL: Record<ReportMode, string> = {
  shopping: '쇼핑',
  blog: '블로그',
  crank: 'C랭크',
};

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function num(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function name(text: string, max = 28): string {
  return escapeHtml(clip(text, max));
}

function rankText(rank: number | null): string {
  return rank === null ? '순위 모름' : `${num(rank)}위`;
}

/** 클릭 수 비교를 말로 적는다: "전날보다 6번 많음" */
function clickCompare(diff: number, basis: string): string {
  if (diff > 0) return `${basis}보다 ${num(diff)}번 많음`;
  if (diff < 0) return `${basis}보다 ${num(-diff)}번 적음`;
  return `${basis}과 같음`;
}

/** 순위 변동을 말로 적는다: "11칸 ↑" */
function stepText(change: number): string {
  return change > 0 ? `${num(change)}칸 ↑` : `${num(-change)}칸 ↓`;
}

type Trend = 'up' | 'down' | 'same' | 'fresh' | 'unknown' | 'missing' | 'none';

const TREND_ICON: Record<Trend, string> = {
  up: '🔺',
  down: '🔽',
  same: '➖',
  fresh: '🆕',
  unknown: '❔',
  missing: '❌',
  none: '⚪',
};
/** 상품 안에서 키워드를 적는 순서: 올라간 것부터. */
const TREND_ORDER: Trend[] = ['up', 'down', 'same', 'fresh', 'unknown', 'missing', 'none'];

/** 전날과 비교한 키워드의 상태. */
function trendOf(k: KeywordStat): Trend {
  if (k.status === 'none') return 'none';
  if (k.status === 'missing') return 'missing';
  if (k.rank === null) return 'unknown';
  if (k.deltaPrev === null) return 'fresh';
  if (k.deltaPrev > 0) return 'up';
  return k.deltaPrev < 0 ? 'down' : 'same';
}

/**
 * 키워드 한 줄: "🔺 캠핑 의자 — 19위 → 8위 (11칸 ↑) · 클릭 3번"
 * 지난주 같은 요일 순위가 있으면 바로 아래 줄에 "지난주 화요일 43위 (35칸 ↑)"를 붙인다.
 */
function keywordLine(k: KeywordStat, lastWeekDay: string): string {
  const trend = trendOf(k);
  const clicks = ` · 클릭 ${num(k.clicks)}번`;
  let body: string;
  switch (trend) {
    case 'up':
    case 'down':
      body = `${rankText(k.rankPrev)} → <b>${rankText(k.rank)}</b> (${stepText(k.deltaPrev ?? 0)})${clicks}`;
      break;
    case 'same':
      body = `<b>${rankText(k.rank)}</b> (그대로)${clicks}`;
      break;
    case 'fresh':
      body = `<b>${rankText(k.rank)}</b> (전날 기록 없음)${clicks}`;
      break;
    case 'unknown':
      body = `순위 모름${clicks}`;
      break;
    case 'missing':
      body = `<b>못 찾음</b>${k.rankPrev !== null ? ` (전날 ${rankText(k.rankPrev)})` : ''}${k.clicks > 0 ? clicks : ''}`;
      break;
    default:
      body = '작업 기록 없음';
  }
  const line = `  ${TREND_ICON[trend]} ${name(k.keyword)} — ${body}`;
  if (k.rank === null || k.rankLastWeek === null || k.deltaLastWeek === null) return line;
  const change = k.deltaLastWeek === 0 ? '그대로' : stepText(k.deltaLastWeek);
  return `${line}\n        ${lastWeekDay} ${rankText(k.rankLastWeek)} (${change})`;
}

/** 상품 안의 키워드를 올라간 것(많이 오른 순) → 내려간 것(많이 내린 순) → 나머지 순으로 놓는다. */
function sortKeywords(keywords: KeywordStat[]): KeywordStat[] {
  return [...keywords].sort((a, b) => {
    const ta = trendOf(a);
    const tb = trendOf(b);
    if (ta !== tb) return TREND_ORDER.indexOf(ta) - TREND_ORDER.indexOf(tb);
    if (ta === 'up') return (b.deltaPrev ?? 0) - (a.deltaPrev ?? 0);
    if (ta === 'down') return (a.deltaPrev ?? 0) - (b.deltaPrev ?? 0);
    return b.clicks - a.clicks;
  });
}

/** 상품 한 덩어리: 상품명·클릭 수, 그 아래 키워드별 순위와 클릭 수. */
function productBlock(p: ProductStat, hasPrev: boolean, showKeywords: boolean, lastWeekDay: string): string {
  const up = p.keywords.filter((k) => trendOf(k) === 'up').length;
  const down = p.keywords.filter((k) => trendOf(k) === 'down').length;
  const missing = p.keywords.filter((k) => trendOf(k) === 'missing').length;

  let summary = `   클릭 ${num(p.clicks)}번`;
  if (hasPrev) summary += ` (${clickCompare(p.clicks - p.clicksPrev, '전날')})`;
  const lines = [`📦 <b>${name(p.productLabel, 40)}</b>`, summary];

  if (showKeywords) {
    for (const k of sortKeywords(p.keywords)) lines.push(keywordLine(k, lastWeekDay));
  } else {
    const parts = [`키워드 ${p.keywords.length}개`, `🔺 ${up}`, `🔽 ${down}`];
    if (missing > 0) parts.push(`❌ ${missing}`);
    lines.push(`   ${parts.join(' · ')}`);
  }
  return lines.join('\n');
}

/** 그룹 한 묶음을 블록 목록으로. 메시지가 길어지면 상품 단위로 나뉘도록 상품마다 블록을 따로 둔다. */
function groupBlocks(g: GroupStat, report: DailyReport, showKeywords: boolean, lastWeekDay: string): string[] {
  const { hasPrev } = report.totals;
  let header = `${DIVIDER}\n📁 <b>${name(g.groupName, 40)}</b> · 클릭 ${num(g.clicks)}번`;
  if (hasPrev) header += ` (${clickCompare(g.clicks - g.clicksPrev, '전날')})`;
  return g.products.map((p, i) => {
    const block = productBlock(p, hasPrev, showKeywords, lastWeekDay);
    return i === 0 ? `${header}\n\n${block}` : block;
  });
}

interface Mover {
  k: KeywordStat;
  change: number;
  from: number | null;
}

function moverLine(m: Mover, index: number): string {
  return `   ${index + 1}. ${name(m.k.keyword, 22)} (${name(m.k.productLabel, 16)}) — ${rankText(m.from)} → <b>${rankText(m.k.rank)}</b> (${stepText(m.change)})`;
}

/** 가장 많이 오른·내린 키워드. pick 은 비교 기준(전날/지난주)의 변동과 이전 순위를 고른다. */
function moverBlocks(
  report: DailyReport,
  basis: string,
  count: number,
  pick: (k: KeywordStat) => { change: number | null; from: number | null },
): string[] {
  const moved: Mover[] = [];
  for (const k of report.keywords) {
    const { change, from } = pick(k);
    if (change !== null && change !== 0) moved.push({ k, change, from });
  }
  const risers = moved.filter((m) => m.change > 0).sort((a, b) => b.change - a.change).slice(0, count);
  const fallers = moved.filter((m) => m.change < 0).sort((a, b) => a.change - b.change).slice(0, count);
  const blocks: string[] = [];
  if (risers.length > 0) {
    blocks.push([`🔺 <b>가장 많이 올라간 키워드</b> (${basis})`, ...risers.map(moverLine)].join('\n'));
  }
  if (fallers.length > 0) {
    blocks.push([`🔽 <b>가장 많이 내려간 키워드</b> (${basis})`, ...fallers.map(moverLine)].join('\n'));
  }
  return blocks;
}

function workerBlock(report: DailyReport): string | null {
  const { list, untaggedClicks } = report.workers;
  if (list.length === 0 && untaggedClicks === 0) return null;
  const lines = ['🖥 <b>워커 PC별 클릭</b>'];
  for (const w of list.slice(0, WORKER_LINE_COUNT)) {
    let line = `   ${name(w.workerName, 24)} — ${num(w.clicks)}번`;
    if (w.clicks === 0 && w.expected) line += ' ⚠️ 작업 없음';
    else if (w.clicksPrev !== null) line += ` (${clickCompare(w.clicks - w.clicksPrev, '전날')})`;
    lines.push(line);
  }
  if (list.length > WORKER_LINE_COUNT) lines.push(`   외 ${list.length - WORKER_LINE_COUNT}대`);
  if (untaggedClicks > 0) lines.push(`   워커를 모르는 기록 — ${num(untaggedClicks)}번 (워커 기록 기능 적용 전)`);
  return lines.join('\n');
}

function nameList(items: KeywordStat[]): string {
  const names = items.slice(0, NAME_LIST_COUNT).map((k) => name(k.keyword, 20)).join(', ');
  return items.length > NAME_LIST_COUNT ? `${names} 외 ${items.length - NAME_LIST_COUNT}개` : names;
}

function attentionBlock(report: DailyReport): string | null {
  const lines: string[] = [];
  if (report.missing.length > 0) lines.push(`   ❌ 못 찾은 키워드 ${report.missing.length}개: ${nameList(report.missing)}`);
  if (report.noRecord.length > 0) lines.push(`   ⚪ 작업 기록이 없는 키워드 ${report.noRecord.length}개: ${nameList(report.noRecord)}`);
  if (lines.length === 0) return null;
  return ['⚠️ <b>확인 필요</b>', ...lines].join('\n');
}

/** 블록(빈 줄로 구분되는 덩어리)을 한도 안에서 메시지 여러 통으로 나눠 담는다. */
export function packBlocks(blocks: string[], limit = MESSAGE_LIMIT): string[] {
  const messages: string[] = [];
  let current = '';
  const flush = () => {
    if (current) messages.push(current);
    current = '';
  };
  for (const block of blocks) {
    if (block.length > limit) {
      // 한 덩어리가 한도보다 크면 줄 단위로 나눈다.
      flush();
      for (const line of block.split('\n')) {
        const piece = line.length > limit ? line.slice(0, limit) : line;
        if (current && current.length + 1 + piece.length > limit) flush();
        current = current ? `${current}\n${piece}` : piece;
      }
      flush();
      continue;
    }
    if (current && current.length + 2 + block.length > limit) flush();
    current = current ? `${current}\n\n${block}` : block;
  }
  flush();
  return messages;
}

export interface FormatOptions {
  /** 대시보드 주소. 있으면 리포트 끝에 링크를 붙인다. */
  dashboardUrl?: string;
}

/** 한 모드의 일일 리포트를 텔레그램 메시지 목록으로 만든다. */
export function formatDailyReport(report: DailyReport, options: FormatOptions = {}): string[] {
  const label = MODE_LABEL[report.mode];
  const dateLabel = shortDateLabel(report.dateKey);
  const title = `📊 <b>${label} 일일 리포트 — ${dateLabel}</b>`;

  if (!report.hasActivity) {
    const lines = [title, '작업 내역 없음'];
    if (report.activeKeywordCount > 0) {
      lines.push(`(켜져 있는 키워드 ${num(report.activeKeywordCount)}개 — 기록이 한 건도 없습니다)`);
    }
    return [lines.join('\n')];
  }

  const { totals, counts, workers } = report;
  const lastWeekDay = `지난주 ${kstWeekday(addDays(report.dateKey, -7))}요일`;

  // ① 요약: 클릭 수와 순위가 오르내린 키워드 수
  const clickLines = [`👆 <b>클릭 ${num(totals.clicks)}번</b>`];
  if (totals.hasPrev) clickLines.push(`   · ${clickCompare(totals.clicks - totals.clicksPrev, '전날')}`);
  if (totals.hasLastWeek) clickLines.push(`   · ${clickCompare(totals.clicks - totals.clicksLastWeek, lastWeekDay)}`);
  if (!totals.hasPrev && !totals.hasLastWeek) clickLines.push('   · 비교할 이전 기록 없음');

  const rankLines = [
    '🏁 <b>순위 변화</b> (전날과 비교)',
    `   🔺 올라간 키워드 ${num(counts.up)}개`,
    `   🔽 내려간 키워드 ${num(counts.down)}개`,
    `   ➖ 그대로인 키워드 ${num(counts.same)}개`,
  ];
  if (counts.fresh > 0) rankLines.push(`   🆕 새로 잡힌 키워드 ${num(counts.fresh)}개`);
  if (counts.missing > 0) rankLines.push(`   ❌ 못 찾은 키워드 ${num(counts.missing)}개`);

  let scope = `📦 작업한 상품 ${num(counts.products)}개 · 키워드 ${num(counts.keywords)}개`;
  if (workers.list.length > 0) scope += `\n🖥 일한 워커 ${workers.workedCount}대 (전체 ${workers.list.length}대)`;

  const head = [title, clickLines.join('\n'), rankLines.join('\n'), scope].join('\n\n');

  // ② 상품별: 키워드마다 순위와 클릭 수
  const showKeywords = report.keywords.length <= KEYWORD_DETAIL_LIMIT;
  const detailBlocks = report.groups.flatMap((g) => groupBlocks(g, report, showKeywords, lastWeekDay));

  // ③ 한눈에 보는 순위: 많이 오르내린 키워드, 워커별 클릭, 확인할 것
  const tail: string[] = [
    ...moverBlocks(report, '전날과 비교', TOP_COUNT, (k) => ({ change: k.deltaPrev, from: k.rankPrev })),
    ...moverBlocks(report, `${lastWeekDay}과 비교`, TOP_COUNT, (k) => ({ change: k.deltaLastWeek, from: k.rankLastWeek })),
  ];
  const workerText = workerBlock(report);
  if (workerText) tail.push(workerText);
  const attention = attentionBlock(report);
  if (attention) tail.push(attention);

  const link = options.dashboardUrl ? `🔗 대시보드: ${escapeHtml(options.dashboardUrl)}` : null;

  // 한 통에 다 들어가면 요약 → 상품별 → 많이 오르내린 키워드 → 워커 순으로 한 통에 담는다.
  const single = [head, ...detailBlocks, DIVIDER, ...tail, ...(link ? [link] : [])];
  if (single.join('\n\n').length <= MESSAGE_LIMIT) return [single.join('\n\n')];

  // 넘치면 요약(고정 크기)을 먼저 보내고, 상품별 내역은 상품 단위로 나눠 이어서 보낸다.
  const summary = packBlocks([head, ...tail]);
  const detailTitle = `📋 <b>${label} 상품별 키워드 순위 — ${dateLabel}</b>`;
  const detail = packBlocks([detailTitle, ...detailBlocks, ...(link ? [link] : [])]);
  return [...summary, ...detail];
}
