// 리포트의 날짜 계산. 서버 시간대와 상관없이 항상 한국 시간(UTC+9, 서머타임 없음)으로 계산한다.

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

/** 시각(ms) → 한국 날짜 "YYYY-MM-DD" */
export function kstDateKey(ms: number): string {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 한국 날짜 "YYYY-MM-DD" 의 0시(한국 시간)를 ms 로. */
export function kstDayStart(dateKey: string): number {
  return Date.parse(`${dateKey}T00:00:00.000Z`) - KST_OFFSET_MS;
}

/** 한국 날짜에 n일을 더한 날짜. */
export function addDays(dateKey: string, days: number): string {
  return kstDateKey(kstDayStart(dateKey) + days * DAY_MS);
}

/** 한국 날짜의 요일 번호(0=일 … 6=토). */
export function kstWeekdayIndex(dateKey: string): number {
  return new Date(Date.parse(`${dateKey}T00:00:00.000Z`)).getUTCDay();
}

/** 한국 날짜의 요일 한 글자(일~토). */
export function kstWeekday(dateKey: string): string {
  return WEEKDAYS[kstWeekdayIndex(dateKey)];
}

/** "12/15(화)" 형태. */
export function shortDateLabel(dateKey: string): string {
  const [, m, d] = dateKey.split('-');
  return `${Number(m)}/${Number(d)}(${kstWeekday(dateKey)})`;
}

/** "12/15(화) 22:31" 형태. 알림에 찍는 시각. */
export function kstTimeLabel(ms: number): string {
  const kst = new Date(ms + KST_OFFSET_MS);
  const hh = String(kst.getUTCHours()).padStart(2, '0');
  const mm = String(kst.getUTCMinutes()).padStart(2, '0');
  return `${shortDateLabel(kstDateKey(ms))} ${hh}:${mm}`;
}

/** "YYYY-MM-DD" 형식이고 실제로 있는 날짜인지. */
export function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}
