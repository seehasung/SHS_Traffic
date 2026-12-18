// 순위 추적 리포트: 만들기 · 텔레그램 발송 · 매일 9시(한국 시간) 자동 발송.

import type { ReportConfigView, ReportMode, ReportPreview, ReportRun } from '@shared/types';
import { reportConfigRepo, reportRunsRepo } from '../repos';
import type { ReportConfig } from '../repos';
import { buildDailyReport, createReportSource } from './aggregate';
import { formatDailyReport, MODE_LABEL } from './format';
import { addDays, DAY_MS, kstDateKey, kstDayStart, shortDateLabel } from './kst';
import { sendHtmlMessage } from './telegram';

const MODES: ReportMode[] = ['shopping', 'blog', 'crank'];
/** 일일 리포트 발송 시각(한국 시간). */
const DAILY_SEND_HOUR = 9;
const HOUR_MS = 60 * 60 * 1000;
/** 자동 발송이 실패했을 때: 최대 시도 횟수와 다시 시도하기까지의 간격. */
const MAX_AUTO_ATTEMPTS = 3;
const RETRY_INTERVAL_MS = 10 * 60 * 1000;
const TICK_INTERVAL_MS = 60 * 1000;
/** 메시지 사이 간격. 텔레그램의 같은 대화방 연속 발송 제한을 피한다. */
const SEND_GAP_MS = 400;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 리포트에 붙일 대시보드 주소. Render 가 넣어 주는 주소를 쓰고, 없으면 붙이지 않는다. */
function dashboardUrl(): string | undefined {
  const base = (process.env.REPORT_DASHBOARD_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(base) ? `${base}/reports` : undefined;
}

/** 오늘(한국 날짜) 기준 어제. 일일 리포트의 기본 대상 날짜다. */
export function yesterdayKey(now = Date.now()): string {
  return addDays(kstDateKey(now), -1);
}

/** 다음 자동 발송 시각. 꺼져 있거나 연결이 안 되어 있으면 null. */
function nextAutoSendAt(config: ReportConfig, now: number): number | null {
  if (!config.enabled || !config.botToken || !config.chatId) return null;
  const dueToday = kstDayStart(kstDateKey(now)) + DAILY_SEND_HOUR * HOUR_MS;
  if (now < dueToday) return dueToday;
  const pendingToday = config.enabledAt <= dueToday && reportRunsRepo.autoCounts('daily', yesterdayKey(now)).sent === 0;
  return pendingToday ? dueToday : dueToday + DAY_MS;
}

export function reportConfigView(now = Date.now()): ReportConfigView {
  const config = reportConfigRepo.get();
  const next = nextAutoSendAt(config, now);
  return {
    enabled: config.enabled,
    hasToken: !!config.botToken,
    botUsername: config.botUsername,
    chatId: config.chatId,
    chatName: config.chatName,
    dailySendTime: `${pad2(DAILY_SEND_HOUR)}:00`,
    nextAutoSend: next === null ? null : `${shortDateLabel(kstDateKey(next))} ${pad2(DAILY_SEND_HOUR)}:00`,
    alertEnabled: config.alertEnabled,
  };
}

/** 대상 날짜의 일일 리포트(쇼핑·블로그·C랭크 각각)를 메시지로 만든다. */
export function buildDailyPreview(dateKey: string): ReportPreview {
  const source = createReportSource();
  const url = dashboardUrl();
  return {
    dateKey,
    sections: MODES.map((mode) => {
      const report = buildDailyReport(mode, dateKey, source);
      return {
        mode,
        label: MODE_LABEL[mode],
        hasActivity: report.hasActivity,
        messages: formatDailyReport(report, { dashboardUrl: url }),
      };
    }),
  };
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

let sending = false;

/**
 * 일일 리포트를 만들어 텔레그램으로 보내고 발송 기록을 남긴다.
 * 동시에 두 번 보내지 않도록, 이미 보내는 중이면 오류를 낸다.
 */
export async function sendDailyReport(dateKey: string, trigger: ReportRun['trigger']): Promise<ReportRun> {
  const config = reportConfigRepo.get();
  if (!config.botToken || !config.chatId) throw new Error('텔레그램이 연결되어 있지 않습니다.');
  if (sending) throw new Error('이미 리포트를 보내는 중입니다.');
  sending = true;
  let sentCount = 0;
  let total = 0;
  try {
    const preview = buildDailyPreview(dateKey);
    const messages = preview.sections.flatMap((s) => s.messages);
    total = messages.length;
    for (const message of messages) {
      if (sentCount > 0) await sleep(SEND_GAP_MS);
      await sendHtmlMessage(config.botToken, config.chatId, message);
      sentCount += 1;
    }
    const worked = preview.sections.filter((s) => s.hasActivity).map((s) => s.label);
    const detail = `메시지 ${total}통 · ${worked.length > 0 ? `작업 내역: ${worked.join(', ')}` : '작업 내역 없음'}`;
    return reportRunsRepo.add({ kind: 'daily', periodKey: dateKey, trigger, status: 'sent', detail });
  } catch (e: any) {
    const reason = String(e?.message ?? e).slice(0, 300);
    const detail = total > 0 ? `${total}통 중 ${sentCount}통 보낸 뒤 실패: ${reason}` : `실패: ${reason}`;
    reportRunsRepo.add({ kind: 'daily', periodKey: dateKey, trigger, status: 'failed', detail });
    throw new Error(detail);
  } finally {
    sending = false;
  }
}

/**
 * 자동 발송 판단. 지금 보내야 할 일일 리포트의 대상 날짜를 돌려주고, 보낼 것이 없으면 null.
 * - 한국 시간 9시가 지났고
 * - 그 9시 이전부터 자동 발송이 켜져 있었고(낮에 켜면 다음 날 아침부터 보낸다)
 * - 그 날짜 리포트를 아직 자동으로 보낸 적이 없고, 실패가 3번 미만일 때
 */
export function dueDailyReport(now: number, config: ReportConfig = reportConfigRepo.get()): string | null {
  if (!config.enabled || !config.botToken || !config.chatId) return null;
  const dueAt = kstDayStart(kstDateKey(now)) + DAILY_SEND_HOUR * HOUR_MS;
  if (now < dueAt) return null;
  if (config.enabledAt > dueAt) return null;
  const target = yesterdayKey(now);
  const counts = reportRunsRepo.autoCounts('daily', target);
  if (counts.sent > 0 || counts.failed >= MAX_AUTO_ATTEMPTS) return null;
  return target;
}

export interface ReportScheduler {
  stop(): void;
}

/** 1분마다 시각을 확인해 일일 리포트를 자동 발송한다. 설정이 꺼져 있으면 아무 일도 하지 않는다. */
export function startReportScheduler(): ReportScheduler {
  let lastAttemptAt = 0;
  let running = false;

  const tick = async () => {
    if (running) return;
    const now = Date.now();
    if (now - lastAttemptAt < RETRY_INTERVAL_MS) return;
    let target: string | null = null;
    try {
      target = dueDailyReport(now);
    } catch (e: any) {
      console.error('[리포트] 자동 발송 확인 실패:', e?.message ?? e);
      return;
    }
    if (!target) return;
    running = true;
    lastAttemptAt = now;
    try {
      const run = await sendDailyReport(target, 'auto');
      console.log(`[리포트] ${target} 일일 리포트 자동 발송 완료 (${run.detail})`);
    } catch (e: any) {
      console.error(`[리포트] ${target} 일일 리포트 자동 발송 실패:`, e?.message ?? e);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => { void tick(); }, TICK_INTERVAL_MS);
  // 서버가 9시 직후에 다시 시작된 경우를 위해 시작 직후에도 한 번 확인한다.
  const first = setTimeout(() => { void tick(); }, 15000);
  return {
    stop() {
      clearInterval(timer);
      clearTimeout(first);
    },
  };
}
