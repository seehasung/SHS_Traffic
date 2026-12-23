// 단일 fetch 래퍼. 항상 같은 출처(에이전트)에 쿠키와 함께 요청한다.
import { API } from '@shared/api';
import type {
  Knowledge,
  KeywordGroup,
  NaverAccount,
  Settings,
  RunnerSnapshot,
  StartJobPayload,
  LogEntry,
  UserAccount,
  Worker,
  WorkerStatus,
  Product,
} from '@shared/types';

class ApiError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message ?? code);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    try {
      const j = await res.json();
      code = j?.error ?? code;
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const api = {
  // ─── auth ───
  setupStatus: () => call<{ firstRun: boolean }>('GET', API.setupStatus),
  setup: (email: string, password: string) =>
    call<{ ok: true; user: UserAccount }>('POST', API.setup, { email, password }),
  login: (email: string, password: string) =>
    call<{ ok: true; user: UserAccount }>('POST', API.login, { email, password }),
  logout: () => call<{ ok: true }>('POST', API.logout),
  me: () => call<{ user: UserAccount }>('GET', API.me),

  // ─── workers ───
  workers: {
    list: () => call<{ items: Worker[] }>('GET', API.workers).then((r) => r.items),
    statuses: () => call<{ statuses: WorkerStatus[] }>('GET', API.workerStatuses).then((r) => r.statuses),
    create: (input: { name: string; loginId: string; loginPassword: string }) =>
      call<{ item: Worker }>('POST', API.workers, input).then((r) => r.item),
    update: (id: string, input: Partial<{ name: string; loginId: string; loginPassword: string; assignedGroupNames: string[] }>) =>
      call<{ item: Worker }>('PUT', API.worker(id), input).then((r) => r.item),
    remove: (id: string) => call<{ ok: true }>('DELETE', API.worker(id)),
    start: (id: string) => call<{ ok: true }>('POST', `/api/workers/${encodeURIComponent(id)}/start`),
    stop: (id: string) => call<{ ok: true }>('POST', `/api/workers/${encodeURIComponent(id)}/stop`),
  },

  // ─── data ───
  keywordGroups: {
    list: () => call<{ items: KeywordGroup[] }>('GET', API.keywordGroups).then((r) => r.items),
    create: (groupName: string) =>
      call<{ item: KeywordGroup }>('POST', API.keywordGroups, { groupName }).then((r) => r.item),
    update: (id: string, groupName: string) =>
      call<{ item: KeywordGroup }>('PUT', API.keywordGroup(id), { groupName }).then((r) => r.item),
    remove: (id: string) => call<{ ok: true }>('DELETE', API.keywordGroup(id)),
  },
  knowledges: {
    list: () => call<{ items: Knowledge[] }>('GET', API.knowledges).then((r) => r.items),
    upsert: (k: Partial<Knowledge> & { keyword: string; itemName: string }) =>
      call<{ item: Knowledge }>(k.id ? 'PUT' : 'POST', k.id ? API.knowledge(k.id) : API.knowledges, k).then(
        (r) => r.item,
      ),
    remove: (id: string) => call<{ ok: true }>('DELETE', API.knowledge(id)),
    removeMany: (ids: string[]) =>
      call<{ ok: true; deleted: number }>('POST', '/api/knowledges/bulk-delete', { ids }),
  },
  naverAccounts: {
    list: () => call<{ items: NaverAccount[] }>('GET', API.naverAccounts).then((r) => r.items),
    upsert: (a: Partial<NaverAccount> & { naverId: string; naverPassword: string }) =>
      call<{ item: NaverAccount }>(a.id ? 'PUT' : 'POST', a.id ? API.naverAccount(a.id) : API.naverAccounts, a).then(
        (r) => r.item,
      ),
    remove: (id: string) => call<{ ok: true }>('DELETE', API.naverAccount(id)),
  },
  settings: {
    get: (mode?: 'shopping' | 'blog' | 'crank') => call<{ settings: Settings }>('GET', `${API.settings}${mode ? `?mode=${mode}` : ''}`).then((r) => r.settings),
    save: (s: Settings, mode?: 'shopping' | 'blog' | 'crank') =>
      call<{ settings: Settings; clearedWorkerCount?: number }>('PUT', `${API.settings}${mode ? `?mode=${mode}` : ''}`, s),
  },
  runner: {
    status: () => call<{ snapshot: RunnerSnapshot }>('GET', API.runnerStatus).then((r) => r.snapshot),
    start: (payload: StartJobPayload) =>
      call<{ ok: true; snapshot: RunnerSnapshot }>('POST', API.runnerStart, payload),
    stop: () => call<{ ok: true; snapshot: RunnerSnapshot }>('POST', API.runnerStop),
  },
  products: {
    list: () => call<{ items: Product[] }>('GET', '/api/products').then((r) => r.items),
    search: (q: string) => call<{ items: Product[] }>('GET', `/api/products/search?q=${encodeURIComponent(q)}`).then((r) => r.items),
    create: (productName: string, productNumber: string) => call<{ item: Product }>('POST', '/api/products', { productName, productNumber }).then((r) => r.item),
    update: (id: string, data: Partial<{ productName: string; productNumber: string }>) => call<{ item: Product }>('PUT', `/api/products/${id}`, data).then((r) => r.item),
    remove: (id: string) => call('DELETE', `/api/products/${id}`),
    bulk: (items: { productName: string; productNumber: string }[]) =>
      call<{ ok: true; created: number }>('POST', '/api/products/bulk', { items }),
  },
  logs: {
    list: () => call<{ items: LogEntry[] }>('GET', API.logs).then((r) => r.items),
    clear: () => call<{ ok: true }>('DELETE', API.logs),
  },
  workerLogs: {
    list: (workerId?: string, limit = 1000) => {
      const qs = new URLSearchParams();
      if (workerId) qs.set('workerId', workerId);
      qs.set('limit', String(limit));
      return call<{ items: { id: number; workerId: string; workerName: string; message: string; level: 'info' | 'warn' | 'error' | 'success'; createdAt: number }[] }>(
        'GET', `/api/worker-logs?${qs.toString()}`,
      ).then((r) => r.items);
    },
    clear: (workerId?: string) => {
      const qs = workerId ? `?workerId=${encodeURIComponent(workerId)}` : '';
      return call<{ ok: true }>('DELETE', `/api/worker-logs${qs}`);
    },
  },
  knowledgesActive: {
    set: (id: string, isActive: boolean) =>
      call<{ item: import('@shared/types').Knowledge }>('PATCH', `/api/knowledges/${encodeURIComponent(id)}/active`, { isActive }).then((r) => r.item),
    setGroup: (groupName: string, isActive: boolean) =>
      call<{ ok: true; updated: number }>('PATCH', '/api/knowledges/group-active', { groupName, isActive }),
    setMany: (ids: string[], isActive: boolean) =>
      call<{ ok: true; updated: number }>('PATCH', '/api/knowledges/bulk-active', { ids, isActive }),
  },
  workerFailedKeywords: {
    list: (workerId?: string, limit = 2000) => {
      const qs = new URLSearchParams();
      if (workerId) qs.set('workerId', workerId);
      qs.set('limit', String(limit));
      return call<{
        items: {
          id: number;
          workerId: string;
          workerName: string;
          keyword: string;
          itemName: string;
          purchaseName?: string;
          groupName?: string;
          pagesScanned: number;
          reason: string;
          createdAt: number;
        }[];
      }>('GET', `/api/worker-failed-keywords?${qs.toString()}`).then((r) => r.items);
    },
    clear: (workerId?: string) => {
      const qs = workerId ? `?workerId=${encodeURIComponent(workerId)}` : '';
      return call<{ ok: true }>('DELETE', `/api/worker-failed-keywords${qs}`);
    },
    remove: (id: number) => call<{ ok: true }>('DELETE', `/api/worker-failed-keywords/${id}`),
  },
  rankChecks: {
    list: () => call<{ items: import('@shared/types').RankCheck[] }>('GET', API.rankChecks).then((r) => r.items),
    history: (itemName: string, keyword: string) =>
      call<{ items: import('@shared/types').RankCheck[] }>('GET', `/api/rank-checks/history?itemName=${encodeURIComponent(itemName)}&keyword=${encodeURIComponent(keyword)}`).then((r) => r.items),
    clear: () => call<{ ok: true }>('DELETE', API.rankChecks),
  },
  rankStats: {
    daily: (days: number) =>
      call<import('@shared/types').RankDailyStats>('GET', `${API.rankStatsDaily}?days=${days}`),
  },

  // ─── C랭크 (카페) ───
  cafeEntries: {
    list: () => call<{ items: import('@shared/types').CafeEntry[] }>('GET', API.cafeEntries).then((r) => r.items),
    create: (data: { cafeName: string }) =>
      call<{ item: import('@shared/types').CafeEntry }>('POST', API.cafeEntries, data).then((r) => r.item),
    remove: (id: string) => call<{ ok: true }>('DELETE', API.cafeEntry(id)),
  },
  crankGroups: {
    list: () => call<{ items: import('@shared/types').CRankGroup[] }>('GET', API.crankGroups).then((r) => r.items),
    create: (groupName: string) =>
      call<{ item: import('@shared/types').CRankGroup }>('POST', API.crankGroups, { groupName }).then((r) => r.item),
    remove: (id: string) => call<{ ok: true }>('DELETE', API.crankGroup(id)),
  },
  crankKnowledges: {
    list: (groupName?: string) => {
      const qs = groupName ? `?groupName=${encodeURIComponent(groupName)}` : '';
      return call<{ items: import('@shared/types').CRankKnowledge[] }>('GET', `${API.crankKnowledges}${qs}`).then((r) => r.items);
    },
    create: (data: { keyword: string; cafeName: string; postTitle: string; groupName?: string }) =>
      call<{ item: import('@shared/types').CRankKnowledge }>('POST', API.crankKnowledges, data).then((r) => r.item),
    setActive: (id: string, isActive: boolean) =>
      call<{ ok: true }>('PATCH', `/api/crank-knowledges/${encodeURIComponent(id)}/active`, { isActive }),
    setGroupActive: (groupName: string, isActive: boolean) =>
      call<{ ok: true }>('PATCH', '/api/crank-knowledges/group-active', { groupName, isActive }),
    bulk: (items: { groupName: string; cafeName: string; keyword: string; postTitle: string }[]) =>
      call<{ ok: true; created: number }>('POST', `${API.crankKnowledges}/bulk`, { items }),
    remove: (id: string) => call<{ ok: true }>('DELETE', API.crankKnowledge(id)),
  },
  crankChecks: {
    list: () => call<{ items: import('@shared/types').CRankCheck[] }>('GET', API.crankChecks).then((r) => r.items),
    history: (keyword: string, cafeName: string, postTitle: string) =>
      call<{ items: import('@shared/types').CRankCheck[] }>('GET',
        `/api/crank-checks/history?keyword=${encodeURIComponent(keyword)}&cafeName=${encodeURIComponent(cafeName)}&postTitle=${encodeURIComponent(postTitle)}`
      ).then((r) => r.items),
  },
  crankClickStats: {
    get: () => call<{ today: number; yesterday: number; dayBefore: number; thisWeek: number; todayPerKeyword: { keyword: string; cafeName: string; postTitle: string; count: number }[] }>('GET', '/api/crank-click-stats'),
    history: (keyword: string, cafeName: string, postTitle: string) =>
      call<{ items: { date: string; count: number }[] }>('GET',
        `/api/crank-click-stats/history?keyword=${encodeURIComponent(keyword)}&cafeName=${encodeURIComponent(cafeName)}&postTitle=${encodeURIComponent(postTitle)}`
      ).then((r) => r.items),
  },

  // ─── 순위 추적 리포트 (텔레그램) ───
  report: {
    state: () => call<ReportState>('GET', API.reportConfig),
    saveToken: (botToken: string) => call<ReportState>('PUT', API.reportConfig, { botToken }),
    setEnabled: (enabled: boolean) => call<ReportState>('PUT', API.reportConfig, { enabled }),
    setAlertEnabled: (alertEnabled: boolean) => call<ReportState>('PUT', API.reportConfig, { alertEnabled }),
    disconnect: () => call<ReportState>('PUT', API.reportConfig, { disconnect: true }),
    detectChat: () => call<ReportState>('POST', API.reportDetectChat),
    test: () => call<{ ok: true }>('POST', API.reportTest),
    preview: (date?: string) =>
      call<{ preview: import('@shared/types').ReportPreview }>('GET', `${API.reportPreview}${date ? `?date=${encodeURIComponent(date)}` : ''}`).then((r) => r.preview),
    send: (date?: string) => call<ReportState & { ok: true }>('POST', API.reportSend, { date }),
  },
};

export interface ReportState {
  config: import('@shared/types').ReportConfigView;
  runs: import('@shared/types').ReportRun[];
}

export { ApiError };
