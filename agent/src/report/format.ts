// 일일 리포트 데이터를 텔레그램 메시지(HTML 형식 글)로 바꾼다.
// 굵게 표시는 <b> 태그만 쓰고, 상품명·키워드 등 바깥에서 온 글자는 모두 escapeHtml 을 거친다.

import type { ReportMode } from '@shared/types';
import type { DailyReport, GroupStat, KeywordStat, ProductStat } from './aggregate';
import { addDays, kstWeekday, shortDateLabel } from './kst';

/** 텔레그램 메시지 한 통의 한도는 4,096자다. 여유를 두고 자른다. */
export const MESSAGE_LIMIT = 3800;
/** 키워드가 이보다 많으면 키워드별 줄은 빼고 상품 단위로만 적는다. */
const KEYWORD_DETAIL_LIMIT = 120;
const TOP_COUNT = 5;
const NAME_LIST_COUNT = 10;
const WORKER_LINE_COUNT = 30;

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

/** 증감 표시: ▲12 / ▼5 / ― */
function delta(n: number): string {
  if (n > 0) return `▲${num(n)}`;
  if (n < 0) return `▼${num(-n)}`;
  return '―';
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function name(text: string, max = 28): string {
  return escapeHtml(clip(text, max));
}

function rankText(rank: number | null): string {
  return rank === null ? '순위 미확인' : `${num(rank)}위`;
}

function keywordLine(k: KeywordStat, lastWeekLabel: string): string {
  let body: string;
  if (k.status === 'none') {
    body = '기록 없음';
  } else if (k.status === 'missing') {
    body = k.rankPrev !== null ? `미발견 (전일 ${rankText(k.rankPrev)})` : '미발견';
  } else if (k.rank === null) {
    body = '순위 미확인';
  } else {
    body = rankText(k.rank);
    body += k.deltaPrev !== null ? ` ${delta(k.deltaPrev)}` : ' (전일 순위 없음)';
    if (k.deltaLastWeek !== null) body += ` (${lastWeekLabel} ${delta(k.deltaLastWeek)})`;
  }
  const clicks = k.status === 'none' ? '' : ` · 클릭 ${num(k.clicks)}`;
  return `   ${name(k.keyword)}  ${body}${clicks}`;
}

function productLine(p: ProductStat, hasPrev: boolean, withRankCounts: boolean): string {
  let line = `• <b>${name(p.productLabel, 40)}</b> — 클릭 ${num(p.clicks)}`;
  if (hasPrev) line += ` (${delta(p.clicks - p.clicksPrev)})`;
  if (withRankCounts) {
    const up = p.keywords.filter((k) => k.deltaPrev !== null && k.deltaPrev > 0).length;
    const down = p.keywords.filter((k) => k.deltaPrev !== null && k.deltaPrev < 0).length;
    const missing = p.keywords.filter((k) => k.status === 'missing').length;
    const parts = [`키워드 ${p.keywords.length}`];
    if (up) parts.push(`▲${up}`);
    if (down) parts.push(`▼${down}`);
    if (missing) parts.push(`미발견 ${missing}`);
    line += ` · ${parts.join(' ')}`;
  }
  return line;
}

function groupLines(g: GroupStat, report: DailyReport, showKeywords: boolean, lastWeekLabel: string): string[] {
  const { hasPrev } = report.totals;
  let header = `<b>[${name(g.groupName, 40)}]</b> 클릭 ${num(g.clicks)}`;
  if (hasPrev) header += ` (${delta(g.clicks - g.clicksPrev)})`;
  const lines = [header];
  for (const p of g.products) {
    lines.push(productLine(p, hasPrev, !showKeywords));
    if (showKeywords) {
      for (const k of p.keywords) lines.push(keywordLine(k, lastWeekLabel));
    }
  }
  return lines;
}

function moverLine(k: KeywordStat, from: number | null, change: number): string {
  return `  ${name(k.keyword, 22)} · ${name(k.productLabel, 16)}  ${rankText(from)}→${rankText(k.rank)} (${delta(change)})`;
}

/** 상승·하락 TOP. pick 은 비교 기준(전일/지난주)의 변동과 이전 순위를 고른다. */
function moverBlocks(
  report: DailyReport,
  basis: string,
  pick: (k: KeywordStat) => { change: number | null; from: number | null },
): string[] {
  const moved = report.keywords
    .map((k) => ({ k, ...pick(k) }))
    .filter((m): m is { k: KeywordStat; change: number; from: number | null } => m.change !== null && m.change !== 0);
  const risers = moved.filter((m) => m.change > 0).sort((a, b) => b.change - a.change).slice(0, TOP_COUNT);
  const fallers = moved.filter((m) => m.change < 0).sort((a, b) => a.change - b.change).slice(0, TOP_COUNT);
  const blocks: string[] = [];
  if (risers.length > 0) {
    blocks.push([`🔼 <b>상승 TOP ${risers.length}</b> (${basis})`, ...risers.map((m) => moverLine(m.k, m.from, m.change))].join('\n'));
  }
  if (fallers.length > 0) {
    blocks.push([`🔽 <b>하락 TOP ${fallers.length}</b> (${basis})`, ...fallers.map((m) => moverLine(m.k, m.from, m.change))].join('\n'));
  }
  return blocks;
}

function workerBlock(report: DailyReport): string | null {
  const { list, untaggedClicks } = report.workers;
  if (list.length === 0 && untaggedClicks === 0) return null;
  const lines = ['🖥 <b>워커 PC별 클릭</b>'];
  for (const w of list.slice(0, WORKER_LINE_COUNT)) {
    let line = `  ${name(w.workerName, 24)}  ${num(w.clicks)}`;
    if (w.clicksPrev !== null) line += ` (${delta(w.clicks - w.clicksPrev)})`;
    if (w.clicks === 0 && w.expected) line += ' ⚠ 작업 없음';
    lines.push(line);
  }
  if (list.length > WORKER_LINE_COUNT) lines.push(`  외 ${list.length - WORKER_LINE_COUNT}대`);
  if (untaggedClicks > 0) lines.push(`  워커 정보 없는 기록  ${num(untaggedClicks)} (기록 기능 적용 전)`);
  return lines.join('\n');
}

function nameList(items: KeywordStat[]): string {
  const names = items.slice(0, NAME_LIST_COUNT).map((k) => name(k.keyword, 20)).join(', ');
  return items.length > NAME_LIST_COUNT ? `${names} 외 ${items.length - NAME_LIST_COUNT}개` : names;
}

function attentionBlock(report: DailyReport): string | null {
  const lines: string[] = [];
  if (report.missing.length > 0) lines.push(`  미발견 ${report.missing.length}개: ${nameList(report.missing)}`);
  if (report.noRecord.length > 0) lines.push(`  기록 없음 ${report.noRecord.length}개: ${nameList(report.noRecord)}`);
  if (lines.length === 0) return null;
  return ['⚠ <b>확인 필요</b>', ...lines].join('\n');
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
  const lastWeekLabel = `지난주 ${kstWeekday(addDays(report.dateKey, -7))}`;

  const compare: string[] = [];
  if (totals.hasPrev) compare.push(`전일 ${delta(totals.clicks - totals.clicksPrev)}`);
  if (totals.hasLastWeek) compare.push(`${lastWeekLabel} ${delta(totals.clicks - totals.clicksLastWeek)}`);
  const rankParts = [`▲${counts.up}`, `▼${counts.down}`, `―${counts.same}`, `미발견 ${counts.missing}`];
  if (counts.fresh > 0) rankParts.push(`전일 순위 없음 ${counts.fresh}`);
  const workerTotal = workers.list.length;

  const head = [
    title,
    '',
    `<b>총 클릭 ${num(totals.clicks)}</b>${compare.length > 0 ? `  (${compare.join(' / ')})` : '  (비교할 이전 기록 없음)'}`,
    `순위 ${rankParts.join('  ')}`,
    `작업 상품 ${num(counts.products)} · 키워드 ${num(counts.keywords)}${workerTotal > 0 ? ` · 워커 ${workers.workedCount}/${workerTotal}대` : ''}`,
  ].join('\n');

  const showKeywords = report.keywords.length <= KEYWORD_DETAIL_LIMIT;
  const groupBlocks = report.groups.map((g) => groupLines(g, report, showKeywords, lastWeekLabel).join('\n'));

  const tail: string[] = [
    ...moverBlocks(report, '전일 대비', (k) => ({ change: k.deltaPrev, from: k.rankPrev })),
    ...moverBlocks(report, `${lastWeekLabel}요일 대비`, (k) => ({ change: k.deltaLastWeek, from: k.rankLastWeek })),
  ];
  const workerText = workerBlock(report);
  if (workerText) tail.push(workerText);
  const attention = attentionBlock(report);
  if (attention) tail.push(attention);

  const link = options.dashboardUrl ? `🔗 대시보드: ${escapeHtml(options.dashboardUrl)}` : null;

  // 한 통에 다 들어가면 요약 → 그룹·상품 → 상승/하락 → 워커 순으로 한 통에 담는다.
  const single = [head, ...groupBlocks, ...tail, ...(link ? [link] : [])];
  if (single.join('\n\n').length <= MESSAGE_LIMIT) return [single.join('\n\n')];

  // 넘치면 요약(고정 크기)을 먼저 보내고, 그룹·상품 내역은 그룹 단위로 이어서 보낸다.
  const summary = packBlocks([head, ...tail]);
  const detailTitle = `📋 <b>${label} 그룹·상품별 내역 — ${dateLabel}</b>`;
  const detail = packBlocks([detailTitle, ...groupBlocks, ...(link ? [link] : [])]);
  return [...summary, ...detail];
}
