// 텔레그램 봇 API 호출.
// 주소에 봇 토큰이 들어가므로, 오류 메시지나 로그에 주소·토큰이 섞여 나가지 않게 한다.

const API_BASE = 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 15000;
const MAX_ATTEMPTS = 3;

export class TelegramError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
    this.name = 'TelegramError';
  }
}

export interface TelegramChat {
  id: string;
  name: string;
  type: string;
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/** 봇 토큰 형식(숫자:영숫자)인지. 형식만 보고, 실제 유효 여부는 getMe 로 확인한다. */
export function looksLikeBotToken(token: string): boolean {
  return /^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token);
}

/** 토큰이 섞여 있을 수 있는 글에서 토큰을 지운다. */
function scrub(text: string, token: string): string {
  return token ? text.split(token).join('***') : text;
}

async function call<T>(token: string, method: string, body?: Record<string, unknown>): Promise<T> {
  if (typeof fetch !== 'function') {
    throw new TelegramError('서버의 Node 버전이 낮아 텔레그램에 접속할 수 없습니다(Node 18 이상 필요).');
  }
  let lastError: TelegramError | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response: Response;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      response = await fetch(`${API_BASE}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      });
    } catch (e: any) {
      // 네트워크 오류·시간 초과. 원래 오류에는 주소가 들어 있을 수 있어 그대로 내보내지 않는다.
      const reason = controller.signal.aborted ? '응답 시간 초과' : '연결 실패';
      lastError = new TelegramError(`텔레그램 서버 ${reason}`);
      if (attempt < MAX_ATTEMPTS) await sleep(1500 * attempt);
      continue;
    } finally {
      clearTimeout(timer);
    }

    let data: any = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (response.ok && data?.ok) return data.result as T;

    const description = scrub(String(data?.description ?? `HTTP ${response.status}`), token);
    lastError = new TelegramError(description, response.status);
    const retryAfter = Number(data?.parameters?.retry_after);
    if (response.status === 429 && Number.isFinite(retryAfter) && retryAfter <= 30 && attempt < MAX_ATTEMPTS) {
      await sleep((retryAfter + 1) * 1000);
      continue;
    }
    if (response.status >= 500 && attempt < MAX_ATTEMPTS) {
      await sleep(1500 * attempt);
      continue;
    }
    break;
  }
  throw lastError ?? new TelegramError('텔레그램 요청 실패');
}

/** 토큰이 유효한지 확인하고 봇의 사용자 이름을 돌려준다. */
export async function getBotUsername(token: string): Promise<string> {
  const me = await call<{ username?: string; first_name?: string }>(token, 'getMe');
  return me.username ?? me.first_name ?? '';
}

function chatName(chat: any): string {
  if (chat?.title) return String(chat.title);
  const full = [chat?.first_name, chat?.last_name].filter(Boolean).join(' ');
  if (full && chat?.username) return `${full} (@${chat.username})`;
  return full || (chat?.username ? `@${chat.username}` : String(chat?.id ?? ''));
}

/**
 * 봇에게 가장 최근에 말을 건 대화방을 찾는다.
 * 1:1 대화를 먼저 찾고, 없으면 그룹 대화를 돌려준다. 받은 메시지가 없으면 null.
 */
export async function findRecentChat(token: string): Promise<TelegramChat | null> {
  const updates = await call<any[]>(token, 'getUpdates', { limit: 100, timeout: 0, allowed_updates: ['message'] });
  const chats = (Array.isArray(updates) ? updates : [])
    .map((u) => u?.message?.chat)
    .filter((c) => c && c.id !== undefined);
  const pick = [...chats].reverse().find((c) => c.type === 'private') ?? chats[chats.length - 1];
  if (!pick) return null;
  return { id: String(pick.id), name: chatName(pick), type: String(pick.type ?? '') };
}

/** HTML 형식(<b> 등)의 글 메시지를 보낸다. */
export async function sendHtmlMessage(token: string, chatId: string, html: string): Promise<void> {
  await call(token, 'sendMessage', {
    chat_id: chatId,
    text: html,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  });
}
