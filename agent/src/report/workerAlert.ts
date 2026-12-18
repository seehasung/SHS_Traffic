// 워커가 멈추면 텔레그램으로 알린다. 발송 수단과 수신 대화방은 일일 리포트와 같은 것을 쓴다.
//
// 알림은 반드시 서버가 보낸다. PC 가 꺼지거나 인터넷이 끊기면 워커 자신은 아무것도
// 보낼 수 없기 때문이다. 서버가 중단을 아는 경로는 두 가지다.
//  - 연결이 끊겼다 (소켓 close / 하트비트 두절)
//  - 연결은 살아 있는데 작업 루프가 멈췄다 (runnerStatus 가 running -> idle)

import type { RunnerStatus } from '@shared/types';
import { reportConfigRepo } from '../repos';
import { kstTimeLabel } from './kst';
import { sendHtmlMessage } from './telegram';

/** 끊김을 알리기 전에 기다리는 시간. 잠깐 끊겼다 바로 돌아오는 경우까지 알리면 시끄럽다. */
const DISCONNECT_GRACE_MS = 60 * 1000;

/** 중단 사유로 삼을 로그의 유효 시간. 이보다 오래된 오류는 이번 중단과 무관하다고 본다. */
const REASON_MAX_AGE_MS = 3 * 60 * 1000;

/** 관리자가 직접 멈춘 직후의 중단은 알리지 않는다. */
const MANUAL_STOP_GRACE_MS = 2 * 60 * 1000;

interface WorkerAlertState {
  /** 마지막으로 받은 오류/경고 로그. 중단 사유로 쓴다. */
  lastErrorMessage: string;
  lastErrorAt: number;
  /** 관리자가 정지를 누른 시각(ms). */
  manualStopAt: number;
  /** 중단 알림을 이미 보냈는지. 복구를 알리면 다시 false 로 돌아간다. */
  alerted: boolean;
  /** 예약해 둔 끊김 알림. 유예 시간 안에 돌아오면 취소한다. */
  pendingDisconnect?: NodeJS.Timeout;
}

const states = new Map<string, WorkerAlertState>();

function stateOf(workerId: string): WorkerAlertState {
  let state = states.get(workerId);
  if (!state) {
    state = { lastErrorMessage: '', lastErrorAt: 0, manualStopAt: 0, alerted: false };
    states.set(workerId, state);
  }
  return state;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 로그 한 줄을 알림에 넣기 좋게 다듬는다. 줄바꿈과 장식용 구분선을 걷어낸다. */
function tidyReason(message: string): string {
  const line = message.replace(/[=*\-]{3,}/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

async function send(html: string): Promise<void> {
  const config = reportConfigRepo.get();
  if (!config.alertEnabled) return;
  if (!config.botToken || !config.chatId) return;
  try {
    await sendHtmlMessage(config.botToken, config.chatId, html);
  } catch (e: any) {
    // 알림 발송 실패가 서버 동작에 영향을 주면 안 된다. 콘솔에만 남긴다.
    console.error('[알림] 텔레그램 발송 실패:', e?.message ?? e);
  }
}

/** 워커가 보낸 로그를 기억해 둔다. 중단이 일어났을 때 사유로 쓴다. */
export function recordWorkerLog(workerId: string, level: string, message: string): void {
  if (level !== 'error' && level !== 'warn') return;
  const state = stateOf(workerId);
  state.lastErrorMessage = message;
  state.lastErrorAt = Date.now();
}

/** 관리자가 정지를 눌렀다. 이 직후의 중단은 고장이 아니므로 알리지 않는다. */
export function markManualStop(workerId: string): void {
  stateOf(workerId).manualStopAt = Date.now();
}

/** 이번 중단의 사유. 최근 오류 로그가 없으면 넘겨받은 기본 문구를 쓴다. */
function reasonFor(state: WorkerAlertState, fallback: string): string {
  const fresh = state.lastErrorAt > 0 && Date.now() - state.lastErrorAt < REASON_MAX_AGE_MS;
  return fresh ? tidyReason(state.lastErrorMessage) : fallback;
}

function isManualStopRecent(state: WorkerAlertState): boolean {
  return state.manualStopAt > 0 && Date.now() - state.manualStopAt < MANUAL_STOP_GRACE_MS;
}

function alertBody(workerName: string, reason: string, extra?: string): string {
  const lines = [
    '🚨 <b>워커가 멈췄습니다</b>',
    '',
    `PC: <b>${escapeHtml(workerName)}</b>`,
    `사유: ${escapeHtml(reason)}`,
  ];
  if (extra) lines.push(extra);
  lines.push(`시각: ${kstTimeLabel(Date.now())}`);
  return lines.join('\n');
}

/**
 * 연결이 끊겼다. 바로 알리지 않고 유예 시간을 둔 뒤에 알린다.
 * 유예 시간 안에 다시 연결되면 noteWorkerOnline 이 예약을 취소한다.
 *
 * 작업 중이 아니었다면 알리지 않는다. 작업을 멈추지 않은 워커의 종료는 고장이 아니다.
 */
export function noteWorkerDisconnected(
  workerId: string,
  workerName: string,
  runnerStatusBefore: RunnerStatus,
): void {
  if (runnerStatusBefore === 'idle') return;

  const state = stateOf(workerId);
  if (state.alerted || state.pendingDisconnect) return;
  if (isManualStopRecent(state)) return;

  state.pendingDisconnect = setTimeout(() => {
    state.pendingDisconnect = undefined;
    state.alerted = true;
    const reason = reasonFor(state, '서버와 연결이 끊어졌습니다. PC 전원·인터넷·프로그램 상태를 확인해주세요.');
    void send(alertBody(workerName, reason, '상태: 작업 중 연결 끊김'));
  }, DISCONNECT_GRACE_MS);

  // 서버가 내려가는 중이라면 타이머가 프로세스를 붙잡고 있을 이유가 없다.
  state.pendingDisconnect.unref?.();
}

/** 작업 루프가 멈췄다(연결은 살아 있음). 사유를 붙여 바로 알린다. */
export function noteWorkerStopped(workerId: string, workerName: string): void {
  const state = stateOf(workerId);
  if (state.alerted) return;
  if (isManualStopRecent(state)) return;

  state.alerted = true;
  const reason = reasonFor(state, '작업 루프가 멈췄습니다.');
  void send(alertBody(workerName, reason, '상태: 연결은 유지, 작업만 중단'));
}

/**
 * 워커가 다시 작업을 시작했다.
 * 끊김 알림이 예약만 되어 있었다면 취소하고, 이미 보냈다면 복구를 알린다.
 */
export function noteWorkerRunning(workerId: string, workerName: string): void {
  const state = stateOf(workerId);

  if (state.pendingDisconnect) {
    clearTimeout(state.pendingDisconnect);
    state.pendingDisconnect = undefined;
  }
  if (!state.alerted) return;

  state.alerted = false;
  state.lastErrorMessage = '';
  state.lastErrorAt = 0;
  void send(
    [
      '✅ <b>워커가 다시 작업을 시작했습니다</b>',
      '',
      `PC: <b>${escapeHtml(workerName)}</b>`,
      `시각: ${kstTimeLabel(Date.now())}`,
    ].join('\n'),
  );
}

/** 서버를 내릴 때 예약된 알림을 정리한다. */
export function clearWorkerAlerts(): void {
  for (const state of states.values()) {
    if (state.pendingDisconnect) clearTimeout(state.pendingDisconnect);
  }
  states.clear();
}
