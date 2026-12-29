import http from 'node:http';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import { WebSocketServer, WebSocket } from 'ws';

import { API, WS_PATH, WS_WORKER_PATH, DEFAULT_AGENT_PORT } from '@shared/api';
import type { ServerMessage, WorkerStatus, WorkerMessage, ServerToWorkerMessage, RankDailySeries, RankDailyStats } from '@shared/types';
import { INITIAL_WORKER_STATUS, totalRankOf } from '@shared/types';

import { db } from './db';
import {
  clearSessionCookie,
  createUser,
  isFirstRun,
  issueSessionCookie,
  readSession,
  requireAuth,
  requireAdmin,
  verifyLogin,
  verifyWorkerLogin,
} from './auth';
import type { SessionPayload } from './auth';
import { keywordGroupsRepo, knowledgesRepo, naverAccountsRepo, settingsRepo, logsRepo, workersRepo, productsRepo, workerLogsRepo, failedKeywordsRepo, rankChecksRepo, cafeEntriesRepo, crankGroupsRepo, crankKnowledgesRepo, crankChecksRepo, reportConfigRepo, reportRunsRepo, cleanupDatabase } from './repos';
import { buildDailyPreview, reportConfigView, sendDailyReport, startReportScheduler, yesterdayKey } from './report/service';
import { findRecentChat, getBotUsername, looksLikeBotToken, sendHtmlMessage } from './report/telegram';
import { clearWorkerAlerts, markManualStop, noteWorkerDisconnected, noteWorkerRunning, noteWorkerStopped, recordWorkerLog } from './report/workerAlert';
import { isValidDateKey, kstDateKey } from './report/kst';
import { runner } from './runner';
import { staticWebDir } from './paths';

declare module 'express-serve-static-core' {
  interface Request {
    session?: SessionPayload;
  }
}

function parseCookies(req: Request, _res: Response, next: () => void) {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (header) {
    for (const pair of header.split(';')) {
      const idx = pair.indexOf('=');
      if (idx === -1) continue;
      const k = pair.slice(0, idx).trim();
      const v = decodeURIComponent(pair.slice(idx + 1).trim());
      out[k] = v;
    }
  }
  (req as any).cookies = out;
  next();
}

export interface StartServerOptions {
  port?: number;
  host?: string;
}

export interface StartedServer {
  port: number;
  close: () => Promise<void>;
}

// ──────────────── 워커 상태 관리 ────────────────
const workerSockets = new Map<string, WebSocket>();
const workerStatuses = new Map<string, WorkerStatus>();

function getWorkerStatusList(): WorkerStatus[] {
  const workers = workersRepo.list();
  return workers.map((w) => {
    const live = workerStatuses.get(w.id);
    if (live) return live;
    return { ...INITIAL_WORKER_STATUS, workerId: w.id, workerName: w.name };
  });
}

/**
 * 연결된 모든 워커에게 본인 그룹에 해당하는 최신 설정/키워드/계정을 push.
 * 호스트에서 키워드/그룹/네이버계정/설정이 변경된 직후 호출.
 */
/** 일괄 처리 본문의 id 목록을 검사한다. 비었거나 배열이 아니면 null. */
function readIdList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = value.map((v) => String(v ?? '').trim()).filter(Boolean);
  return ids.length > 0 ? ids : null;
}

function broadcastConfigToAllWorkers() {
  const allKnowledges = knowledgesRepo.list().filter((k) => k.isActive !== false);
  const naverAccounts = naverAccountsRepo.list();
  const allCrankKnowledges = crankKnowledgesRepo.findAll().filter((k) => k.isActive);
  const crankSettings = settingsRepo.getByMode('crank');
  for (const worker of workersRepo.list()) {
    const ws = workerSockets.get(worker.id);
    if (!ws || ws.readyState !== WebSocket.OPEN) continue;
    const workerMode = worker.mode ?? 'shopping';
    const workerSettings = workersRepo.getSettings(worker.id) ?? settingsRepo.getByMode(workerMode);
    const modeFiltered = allKnowledges.filter((k) => (k.mode ?? 'shopping') === workerMode);
    const assignedKnowledges = worker.assignedGroupNames.length > 0
      ? modeFiltered.filter((k) => k.groupName && worker.assignedGroupNames.includes(k.groupName))
      : [];
    const assignedCrank = worker.assignedGroupNames.length > 0
      ? allCrankKnowledges.filter((k) => k.groupName && worker.assignedGroupNames.includes(k.groupName))
      : [];
    const update: ServerToWorkerMessage = {
      type: 'config:update',
      settings: workerSettings,
      knowledges: assignedKnowledges,
      naverAccounts,
      crankKnowledges: assignedCrank,
      crankSettings,
    };
    try {
      ws.send(JSON.stringify(update));
    } catch {
      // ignore send failure
    }
  }
}

export async function startServer(options: StartServerOptions = {}): Promise<StartedServer> {
  db();

  // DB 정리를 가장 먼저 실행 (SQLITE_FULL 방지)
  cleanupDatabase();

  // 존재하지 않는 그룹명을 워커 배정에서 정리
  const existingGroupNames = new Set(keywordGroupsRepo.list().map((g) => g.groupName));
  for (const w of workersRepo.list()) {
    const cleaned = w.assignedGroupNames.filter((n) => existingGroupNames.has(n));
    if (cleaned.length !== w.assignedGroupNames.length) {
      workersRepo.update(w.id, { assignedGroupNames: cleaned });
    }
  }

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(parseCookies);

  app.use(
    cors({
      origin: (origin, cb) => cb(null, true),
      credentials: true,
    }),
  );

  // ──────────────── auth ────────────────
  app.get(API.setupStatus, (_req, res) => {
    res.json({ firstRun: isFirstRun() });
  });

  app.post(API.setup, async (req, res) => {
    if (!isFirstRun()) return res.status(409).json({ error: 'ALREADY_INITIALIZED' });
    const { email, password } = req.body ?? {};
    if (!email || !password || password.length < 4) {
      return res.status(400).json({ error: 'INVALID_INPUT' });
    }
    createUser(email, password, true);
    const session = verifyLogin(email, password)!;
    await issueSessionCookie(res, session);
    res.json({ ok: true, user: session });
  });

  app.post(API.login, async (req, res) => {
    const { email, password } = req.body ?? {};
    const session = verifyLogin(email, password) ?? verifyWorkerLogin(email, password);
    if (!session) return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
    await issueSessionCookie(res, session);
    res.json({ ok: true, user: session });
  });

  app.post(API.logout, (_req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get(API.me, async (req, res) => {
    const session = await readSession(req);
    if (!session) return res.status(401).json({ error: 'UNAUTHORIZED' });
    if (session.role === 'worker' && session.workerId) {
      const worker = workersRepo.list().find((w) => w.id === session.workerId);
      if (worker) {
        session.assignedGroupNames = worker.assignedGroupNames;
      }
    }
    res.json({ user: session });
  });

  app.use('/api', requireAuth);

  // ──────────────── products ────────────────
  app.get(`${API.products}/search`, (req, res) => {
    const q = (req.query.q as string) ?? '';
    res.json({ items: productsRepo.search(q) });
  });
  app.get(API.products, requireAdmin, (_req, res) => res.json({ items: productsRepo.list() }));
  app.post(API.products, requireAdmin, (req, res) => {
    const { productName, productNumber } = req.body;
    if (!productName || !productNumber) return res.status(400).json({ error: 'INVALID_INPUT' });
    res.json({ item: productsRepo.create(productName, productNumber) });
  });
  app.put('/api/products/:id', requireAdmin, (req, res) => {
    try {
      res.json({ item: productsRepo.update(req.params.id, req.body) });
    } catch (e: any) {
      res.status(404).json({ error: 'NOT_FOUND' });
    }
  });
  app.delete('/api/products/:id', requireAdmin, (req, res) => {
    productsRepo.remove(req.params.id);
    res.json({ ok: true });
  });
  app.post(`${API.products}/bulk`, requireAdmin, (req, res) => {
    const { items } = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: 'INVALID_INPUT' });
    let created = 0;
    for (const item of items) {
      const name = String(item.productName ?? '').trim();
      const number = String(item.productNumber ?? '').trim();
      if (name && number) {
        productsRepo.create(name, number);
        created++;
      }
    }
    res.json({ ok: true, created });
  });

  // ──────────────── workers (관리자 전용) ────────────────
  app.get(API.workers, requireAdmin, (_req, res) => res.json({ items: workersRepo.list() }));
  app.get(API.workerStatuses, requireAdmin, (_req, res) => res.json({ statuses: getWorkerStatusList() }));
  app.post(API.workers, requireAdmin, (req, res) => {
    const { name, loginId, loginPassword, mode } = req.body;
    if (!name || !loginId || !loginPassword) return res.status(400).json({ error: 'INVALID_INPUT' });
    try {
      res.json({ item: workersRepo.create({ name, loginId, loginPassword, mode }) });
    } catch (e: any) {
      res.status(409).json({ error: 'DUPLICATE_LOGIN_ID' });
    }
  });
  app.put('/api/workers/:id', requireAdmin, (req, res) => {
    try {
      const updated = workersRepo.update(req.params.id, req.body);
      // 그룹 배정이나 모드가 바뀌었을 수 있으니 연결된 워커에게 새 키워드/설정 push
      const ws = workerSockets.get(req.params.id);
      if (ws && ws.readyState === WebSocket.OPEN) {
        const workerMode = updated.mode ?? 'shopping';
        const allKnowledges = knowledgesRepo.list().filter((k) => k.isActive !== false && (k.mode ?? 'shopping') === workerMode);
        const assignedKnowledges = updated.assignedGroupNames.length > 0
          ? allKnowledges.filter((k) => k.groupName && updated.assignedGroupNames.includes(k.groupName))
          : [];
        const allCrankActive = crankKnowledgesRepo.findAll().filter((k) => k.isActive);
        const assignedCrank = updated.assignedGroupNames.length > 0
          ? allCrankActive.filter((k) => k.groupName && updated.assignedGroupNames.includes(k.groupName))
          : [];
        const update: ServerToWorkerMessage = {
          type: 'config:update',
          settings: workersRepo.getSettings(updated.id) ?? settingsRepo.getByMode(workerMode),
          knowledges: assignedKnowledges,
          naverAccounts: naverAccountsRepo.list(),
          crankKnowledges: assignedCrank,
          crankSettings: settingsRepo.getByMode('crank'),
        };
        ws.send(JSON.stringify(update));
      }
      res.json({ item: updated });
    } catch (e: any) {
      res.status(404).json({ error: 'NOT_FOUND' });
    }
  });
  app.delete('/api/workers/:id', requireAdmin, (req, res) => {
    const ws = workerSockets.get(req.params.id);
    if (ws) ws.close(4000, 'DELETED');
    workerSockets.delete(req.params.id);
    workerStatuses.delete(req.params.id);
    workersRepo.remove(req.params.id);
    res.json({ ok: true });
  });

  // 워커에 시작/중지 명령 전송
  app.post('/api/workers/:id/start', requireAdmin, (req, res) => {
    const ws = workerSockets.get(req.params.id);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return res.status(400).json({ error: 'WORKER_OFFLINE' });
    }
    const msg: ServerToWorkerMessage = { type: 'command:start' };
    ws.send(JSON.stringify(msg));
    res.json({ ok: true });
  });
  app.post('/api/workers/:id/stop', requireAdmin, (req, res) => {
    const ws = workerSockets.get(req.params.id);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return res.status(400).json({ error: 'WORKER_OFFLINE' });
    }
    // 사람이 누른 정지다. 곧 이어질 작업 중단을 고장으로 알리지 않는다.
    markManualStop(req.params.id);
    const msg: ServerToWorkerMessage = { type: 'command:stop' };
    ws.send(JSON.stringify(msg));
    res.json({ ok: true });
  });

  // ──────────────── keyword groups ────────────────
  app.get(API.keywordGroups, (req, res) => {
    const session = req.session!;
    let items = keywordGroupsRepo.list();
    if (session.role === 'worker' && session.assignedGroupNames && session.assignedGroupNames.length > 0) {
      items = items.filter((g) => session.assignedGroupNames!.includes(g.groupName));
    }
    res.json({ items });
  });
  app.post(API.keywordGroups, (req, res) => {
    const { groupName } = req.body;
    if (!groupName) return res.status(400).json({ error: 'INVALID_INPUT' });
    const item = keywordGroupsRepo.create(groupName);
    broadcastConfigToAllWorkers();
    res.json({ item });
  });
  app.put('/api/keyword-groups/:id', (req, res) => {
    const { groupName } = req.body;
    if (!groupName) return res.status(400).json({ error: 'INVALID_INPUT' });
    const item = keywordGroupsRepo.update(req.params.id, groupName);
    broadcastConfigToAllWorkers();
    res.json({ item });
  });
  app.delete('/api/keyword-groups/:id', (req, res) => {
    const group = keywordGroupsRepo.list().find((g) => g.id === req.params.id);
    keywordGroupsRepo.remove(req.params.id);
    if (group) {
      for (const w of workersRepo.list()) {
        if (w.assignedGroupNames.includes(group.groupName)) {
          workersRepo.update(w.id, {
            assignedGroupNames: w.assignedGroupNames.filter((n) => n !== group.groupName),
          });
        }
      }
    }
    broadcastConfigToAllWorkers();
    res.json({ ok: true });
  });

  // ──────────────── knowledges ────────────────
  app.get(API.knowledges, (req, res) => {
    const session = req.session!;
    let items = knowledgesRepo.list();
    if (session.role === 'worker') {
      // 워커 HTTP 세션도 활성 + 배정된 그룹만
      items = items.filter((k) => k.isActive !== false);
      if (session.assignedGroupNames && session.assignedGroupNames.length > 0) {
        items = items.filter((k) => k.groupName && session.assignedGroupNames!.includes(k.groupName));
      } else {
        items = [];
      }
    }
    // admin 은 isActive 포함한 전체 목록을 받아 스위치 UI 에서 사용
    res.json({ items });
  });
  app.post(API.knowledges, (req, res) => {
    const item = knowledgesRepo.upsert(req.body);
    broadcastConfigToAllWorkers();
    res.json({ item });
  });
  app.put('/api/knowledges/:id', (req, res) => {
    const item = knowledgesRepo.upsert({ ...req.body, id: req.params.id });
    broadcastConfigToAllWorkers();
    res.json({ item });
  });
  // 스위치 전용 빠른 토글 (다른 필드는 건드리지 않음)
  app.patch('/api/knowledges/:id/active', (req, res) => {
    const active = !!req.body?.isActive;
    const item = knowledgesRepo.setActive(req.params.id, active);
    if (!item) return res.status(404).json({ error: 'NOT_FOUND' });
    broadcastConfigToAllWorkers();
    res.json({ item });
  });
  app.patch('/api/knowledges/group-active', (req, res) => {
    const { groupName, isActive } = req.body;
    if (!groupName) return res.status(400).json({ error: 'INVALID_INPUT' });
    const all = knowledgesRepo.list().filter((k) => k.groupName === groupName);
    let updated = 0;
    for (const k of all) {
      if ((k.isActive ?? true) !== !!isActive) {
        knowledgesRepo.setActive(k.id, !!isActive);
        updated++;
      }
    }
    broadcastConfigToAllWorkers();
    res.json({ ok: true, updated });
  });
  // 체크한 항목 일괄 ON/OFF. 한 건씩 보내면 워커 설정 브로드캐스트가 그만큼 반복되므로 묶어서 처리한다.
  app.patch('/api/knowledges/bulk-active', (req, res) => {
    const ids = readIdList(req.body?.ids);
    if (!ids) return res.status(400).json({ error: 'INVALID_INPUT' });
    const updated = knowledgesRepo.setActiveMany(ids, !!req.body?.isActive);
    broadcastConfigToAllWorkers();
    res.json({ ok: true, updated });
  });
  // 본문에 목록을 실어야 해서 DELETE 가 아니라 POST 를 쓴다.
  app.post('/api/knowledges/bulk-delete', (req, res) => {
    const ids = readIdList(req.body?.ids);
    if (!ids) return res.status(400).json({ error: 'INVALID_INPUT' });
    const deleted = knowledgesRepo.removeMany(ids);
    broadcastConfigToAllWorkers();
    res.json({ ok: true, deleted });
  });
  app.delete('/api/knowledges/:id', (req, res) => {
    knowledgesRepo.remove(req.params.id);
    broadcastConfigToAllWorkers();
    res.json({ ok: true });
  });

  // ──────────────── naver accounts ────────────────
  app.get(API.naverAccounts, (_req, res) => res.json({ items: naverAccountsRepo.list() }));
  app.post(API.naverAccounts, (req, res) => {
    const item = naverAccountsRepo.upsert(req.body);
    broadcastConfigToAllWorkers();
    res.json({ item });
  });
  app.put('/api/naver-accounts/:id', (req, res) => {
    const item = naverAccountsRepo.upsert({ ...req.body, id: req.params.id });
    broadcastConfigToAllWorkers();
    res.json({ item });
  });
  app.delete('/api/naver-accounts/:id', (req, res) => {
    naverAccountsRepo.remove(req.params.id);
    broadcastConfigToAllWorkers();
    res.json({ ok: true });
  });

  // ──────────────── settings ────────────────
  // mode 쿼리 파라미터로 설정 모드 구분: ?mode=shopping|blog|crank
  app.get(API.settings, (req, res) => {
    const session = req.session!;
    const qm = req.query.mode as string;
    const mode = qm === 'blog' ? 'blog' : qm === 'crank' ? 'crank' : 'shopping';
    const hostSettings = settingsRepo.getByMode(mode);
    if (session.role === 'worker' && session.workerId) {
      const workerOverride = workersRepo.getSettings(session.workerId);
      return res.json({ settings: workerOverride ?? hostSettings, isDefault: !workerOverride });
    }
    res.json({ settings: hostSettings });
  });
  app.put(API.settings, (req, res) => {
    const session = req.session!;
    const qm = req.query.mode as string;
    const mode = qm === 'blog' ? 'blog' : qm === 'crank' ? 'crank' : 'shopping';
    if (session.role === 'worker' && session.workerId) {
      workersRepo.saveSettings(session.workerId, req.body);
      return res.json({ settings: req.body });
    }
    const saved = settingsRepo.saveByMode(mode, req.body);
    // 관리자 저장은 항상 모든 계정에 적용한다. 워커가 따로 저장해 둔 개별 설정을 지워야
    // 그 워커도 호스트 설정을 따른다.
    const clearedWorkerCount = workersRepo.clearAllSettings();
    broadcastConfigToAllWorkers();
    res.json({ settings: saved, clearedWorkerCount });
  });

  // ──────────────── runner (로컬 실행용, 호환 유지) ────────────────
  app.get(API.runnerStatus, (_req, res) => res.json({ snapshot: runner.snapshot() }));
  app.post(API.runnerStart, async (req, res) => {
    const payload = {
      selectedKnowledgeIds: Array.isArray(req.body?.selectedKnowledgeIds) ? req.body.selectedKnowledgeIds : [],
      selectedNaverAccountIds: Array.isArray(req.body?.selectedNaverAccountIds) ? req.body.selectedNaverAccountIds : [],
    };
    runner.start(payload).catch(() => {});
    res.json({ ok: true, snapshot: runner.snapshot() });
  });
  app.post(API.runnerStop, async (_req, res) => {
    await runner.stop();
    res.json({ ok: true, snapshot: runner.snapshot() });
  });

  // ──────────────── logs ────────────────
  app.get(API.logs, (_req, res) => res.json({ items: logsRepo.list() }));
  app.delete(API.logs, (_req, res) => {
    runner.clearLogs();
    res.json({ ok: true });
  });

  // ──────────────── rank checks (순위 추적 — 워커가 크롤링 중 자동 보고) ────────────────
  app.get(API.rankChecks, (_req, res) => {
    res.json({ items: rankChecksRepo.latestPerKeyword() });
  });
  // 특정 상품+키워드의 전체 이력
  app.get('/api/rank-checks/history', (req, res) => {
    const itemName = req.query.itemName as string;
    const keyword = req.query.keyword as string;
    if (!itemName || !keyword) return res.status(400).json({ error: 'INVALID_INPUT' });
    const items = rankChecksRepo.history(itemName, keyword);
    res.json({ items });
  });
  app.delete(API.rankChecks, (_req, res) => {
    rankChecksRepo.clearAll();
    res.json({ ok: true });
  });

  // 순위 통계 화면: 상품+키워드별 날짜별 순위·클릭.
  // 기록이 없는 날도 빈 점으로 채워서 보낸다. 그래야 화면이 날짜 축을 따로 맞출 필요가 없다.
  app.get(API.rankStatsDaily, (req, res) => {
    const days = Math.min(Math.max(parseInt((req.query.days as string) || '14', 10) || 14, 1), 90);
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startMs = todayStart - (days - 1) * 86400000;
    const endMs = todayStart + 86400000;

    const dates: string[] = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(startMs + i * 86400000);
      dates.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
    }

    const bySeries = new Map<string, RankDailySeries>();
    for (const row of rankChecksRepo.dailySeries(startMs, endMs)) {
      const key = `${row.itemName}::${row.keyword}`;
      let series = bySeries.get(key);
      if (!series) {
        series = {
          itemName: row.itemName, keyword: row.keyword,
          purchaseName: row.purchaseName ?? undefined, groupName: row.groupName ?? undefined,
          points: dates.map((date) => ({ date, totalRank: null, clicks: 0, missed: false })),
        };
        bySeries.set(key, series);
      }
      const index = dates.indexOf(row.date);
      if (index < 0) continue;
      series.points[index] = {
        date: row.date,
        totalRank: row.found ? totalRankOf(row) : null,
        clicks: row.clicks,
        missed: !row.found,
      };
    }

    res.json({ dates, items: [...bySeries.values()] } satisfies RankDailyStats);
  });

  // ──────────────── click stats (클릭 통계) ────────────────
  app.get('/api/click-stats', (_req, res) => {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const tomorrowStart = todayStart + 86400000;
    const yesterdayStart = todayStart - 86400000;
    const dayBeforeStart = todayStart - 2 * 86400000;
    const dayOfWeek = now.getDay();
    const mondayOffset = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const weekStart = todayStart - mondayOffset * 86400000;

    const today = rankChecksRepo.clickCountByRange(todayStart, tomorrowStart);
    const yesterday = rankChecksRepo.clickCountByRange(yesterdayStart, todayStart);
    const dayBefore = rankChecksRepo.clickCountByRange(dayBeforeStart, yesterdayStart);
    const thisWeek = rankChecksRepo.clickCountByRange(weekStart, tomorrowStart);
    const todayPerKeyword = rankChecksRepo.clickTodayPerKeyword(todayStart, tomorrowStart);

    res.json({ today, yesterday, dayBefore, thisWeek, todayPerKeyword });
  });
  app.get('/api/click-stats/history', (req, res) => {
    const itemName = req.query.itemName as string;
    const keyword = req.query.keyword as string;
    if (!itemName || !keyword) return res.status(400).json({ error: 'INVALID_INPUT' });
    const items = rankChecksRepo.clickHistory(itemName, keyword);
    res.json({ items });
  });

  // ──────────────── worker logs (영구 저장) ────────────────
  app.get('/api/worker-logs', (req, res) => {
    const workerId = (req.query.workerId as string | undefined) || undefined;
    const limit = Math.min(parseInt((req.query.limit as string) || '1000', 10) || 1000, 5000);
    const items = workerLogsRepo.list(limit, workerId);
    res.json({ items });
  });
  app.delete('/api/worker-logs', (req, res) => {
    const workerId = (req.query.workerId as string | undefined) || undefined;
    workerLogsRepo.clear(workerId);
    res.json({ ok: true });
  });

  // ──────────────── cafe entries (카페 관리) ────────────────
  app.get(API.cafeEntries, (_req, res) => res.json({ items: cafeEntriesRepo.findAll() }));
  app.post(API.cafeEntries, requireAdmin, (req, res) => {
    const { cafeName } = req.body;
    if (!cafeName) return res.status(400).json({ error: 'INVALID_INPUT' });
    res.json({ item: cafeEntriesRepo.create({ cafeName }) });
  });
  app.delete('/api/cafe-entries/:id', requireAdmin, (req, res) => {
    cafeEntriesRepo.delete(req.params.id);
    res.json({ ok: true });
  });

  // ──────────────── crank groups (C랭크 그룹) ────────────────
  app.get(API.crankGroups, (_req, res) => res.json({ items: crankGroupsRepo.findAll() }));
  app.post(API.crankGroups, requireAdmin, (req, res) => {
    const { groupName } = req.body;
    if (!groupName) return res.status(400).json({ error: 'INVALID_INPUT' });
    res.json({ item: crankGroupsRepo.create(groupName) });
  });
  app.delete('/api/crank-groups/:id', requireAdmin, (req, res) => {
    crankGroupsRepo.delete(req.params.id);
    broadcastConfigToAllWorkers();
    res.json({ ok: true });
  });

  // ──────────────── crank knowledges (C랭크 키워드) ────────────────
  app.get(API.crankKnowledges, (req, res) => {
    const groupName = req.query.groupName as string | undefined;
    const items = groupName ? crankKnowledgesRepo.findByGroup(groupName) : crankKnowledgesRepo.findAll();
    res.json({ items });
  });
  app.post(API.crankKnowledges, requireAdmin, (req, res) => {
    const { keyword, cafeName, postTitle, groupName } = req.body;
    if (!keyword || !cafeName || !postTitle) return res.status(400).json({ error: 'INVALID_INPUT' });
    const item = crankKnowledgesRepo.create({ keyword, cafeName, postTitle, groupName });
    broadcastConfigToAllWorkers();
    res.json({ item });
  });
  app.patch('/api/crank-knowledges/:id/active', requireAdmin, (req, res) => {
    const isActive = !!req.body?.isActive;
    crankKnowledgesRepo.update(req.params.id, { isActive });
    broadcastConfigToAllWorkers();
    res.json({ ok: true });
  });
  app.patch('/api/crank-knowledges/group-active', requireAdmin, (req, res) => {
    const { groupName, isActive } = req.body;
    if (!groupName) return res.status(400).json({ error: 'INVALID_INPUT' });
    crankKnowledgesRepo.setGroupActive(groupName, !!isActive);
    broadcastConfigToAllWorkers();
    res.json({ ok: true });
  });
  app.post(`${API.crankKnowledges}/bulk`, requireAdmin, (req, res) => {
    const { items } = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: 'INVALID_INPUT' });
    let created = 0;
    for (const item of items) {
      const groupName = String(item.groupName ?? '').trim();
      const cafeName = String(item.cafeName ?? '').trim();
      const keyword = String(item.keyword ?? '').trim();
      const postTitle = String(item.postTitle ?? '').trim();
      if (!groupName || !cafeName || !keyword || !postTitle) continue;
      // 그룹 자동 생성
      if (!crankGroupsRepo.findAll().some((g) => g.groupName === groupName)) {
        crankGroupsRepo.create(groupName);
      }
      // 카페 자동 생성
      cafeEntriesRepo.ensureCafe(cafeName);
      crankKnowledgesRepo.create({ keyword, cafeName, postTitle, groupName });
      created++;
    }
    broadcastConfigToAllWorkers();
    res.json({ ok: true, created });
  });
  app.delete('/api/crank-knowledges/:id', requireAdmin, (req, res) => {
    crankKnowledgesRepo.delete(req.params.id);
    broadcastConfigToAllWorkers();
    res.json({ ok: true });
  });

  // ──────────────── crank checks (C랭크 순위 추적) ────────────────
  app.get(API.crankChecks, (_req, res) => {
    res.json({ items: crankChecksRepo.latest() });
  });
  app.get('/api/crank-checks/history', (req, res) => {
    const keyword = req.query.keyword as string;
    const cafeName = req.query.cafeName as string;
    const postTitle = req.query.postTitle as string;
    if (!keyword || !cafeName || !postTitle) return res.status(400).json({ error: 'INVALID_INPUT' });
    res.json({ items: crankChecksRepo.history(keyword, cafeName, postTitle) });
  });
  app.get('/api/crank-click-stats', (_req, res) => {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const tomorrowStart = todayStart + 86400000;
    const yesterdayStart = todayStart - 86400000;
    const dayBeforeStart = todayStart - 2 * 86400000;
    const dayOfWeek = now.getDay();
    const mondayOffset = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const weekStart = todayStart - mondayOffset * 86400000;

    const today = crankChecksRepo.clickCountByRange(todayStart, tomorrowStart);
    const yesterday = crankChecksRepo.clickCountByRange(yesterdayStart, todayStart);
    const dayBefore = crankChecksRepo.clickCountByRange(dayBeforeStart, yesterdayStart);
    const thisWeek = crankChecksRepo.clickCountByRange(weekStart, tomorrowStart);
    const todayPerKeyword = crankChecksRepo.clickTodayPerKeyword(todayStart, tomorrowStart);

    res.json({ today, yesterday, dayBefore, thisWeek, todayPerKeyword });
  });
  app.get('/api/crank-click-stats/history', (req, res) => {
    const keyword = req.query.keyword as string;
    const cafeName = req.query.cafeName as string;
    const postTitle = req.query.postTitle as string;
    if (!keyword || !cafeName || !postTitle) return res.status(400).json({ error: 'INVALID_INPUT' });
    res.json({ items: crankChecksRepo.clickHistory(keyword, cafeName, postTitle) });
  });

  // ──────────────── failed keywords (50페이지까지 못 찾은 키워드 영구 저장) ────────────────
  app.get(API.workerFailedKeywords, (req, res) => {
    const workerId = (req.query.workerId as string | undefined) || undefined;
    const limit = Math.min(parseInt((req.query.limit as string) || '2000', 10) || 2000, 5000);
    const items = failedKeywordsRepo.list(limit, workerId);
    res.json({ items });
  });
  app.delete(API.workerFailedKeywords, (req, res) => {
    const workerId = (req.query.workerId as string | undefined) || undefined;
    failedKeywordsRepo.clear(workerId);
    res.json({ ok: true });
  });
  app.delete(`${API.workerFailedKeywords}/:id`, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'INVALID_ID' });
    failedKeywordsRepo.remove(id);
    res.json({ ok: true });
  });

  // ──────────────── 순위 추적 리포트 (텔레그램 발송, 관리자 전용) ────────────────
  // 봇 토큰은 저장만 하고 응답·로그에는 싣지 않는다.
  const reportState = () => ({ config: reportConfigView(), runs: reportRunsRepo.recent(30) });

  app.get(API.reportConfig, requireAdmin, (_req, res) => res.json(reportState()));

  app.put(API.reportConfig, requireAdmin, async (req, res) => {
    const body = req.body ?? {};
    const current = reportConfigRepo.get();
    const next = { ...current };
    try {
      if (body.disconnect === true) {
        // 연결 해제: 토큰·수신 대화방을 지우고 자동 발송도 끈다.
        Object.assign(next, { botToken: '', botUsername: '', chatId: '', chatName: '', enabled: false, enabledAt: 0 });
      } else if (typeof body.botToken === 'string' && body.botToken.trim()) {
        const token = body.botToken.trim();
        if (!looksLikeBotToken(token)) return res.status(400).json({ error: '봇 토큰 형식이 아닙니다. BotFather 가 준 토큰을 그대로 붙여 넣어 주세요.' });
        const username = await getBotUsername(token);
        if (token !== current.botToken) {
          // 다른 봇으로 바꾸면 수신 대화방을 다시 확인해야 한다.
          Object.assign(next, { chatId: '', chatName: '', enabled: false, enabledAt: 0 });
        }
        next.botToken = token;
        next.botUsername = username;
      }
      if (typeof body.alertEnabled === 'boolean' && body.disconnect !== true) {
        next.alertEnabled = body.alertEnabled;
      }
      if (typeof body.enabled === 'boolean' && body.disconnect !== true) {
        if (body.enabled && (!next.botToken || !next.chatId)) {
          return res.status(400).json({ error: '먼저 텔레그램 연결을 마쳐 주세요.' });
        }
        if (body.enabled !== next.enabled) {
          next.enabled = body.enabled;
          next.enabledAt = body.enabled ? Date.now() : 0;
        }
      }
      reportConfigRepo.save(next);
      res.json(reportState());
    } catch (e: any) {
      res.status(400).json({ error: `텔레그램 확인 실패: ${e?.message ?? '알 수 없는 오류'}` });
    }
  });

  // 봇에게 가장 최근에 말을 건 대화방을 찾아 수신처로 저장한다.
  app.post(API.reportDetectChat, requireAdmin, async (_req, res) => {
    const current = reportConfigRepo.get();
    if (!current.botToken) return res.status(400).json({ error: '먼저 봇 토큰을 저장해 주세요.' });
    try {
      const chat = await findRecentChat(current.botToken);
      if (!chat) {
        return res.status(404).json({ error: '봇이 받은 메시지가 없습니다. 텔레그램에서 봇에게 아무 메시지나 보낸 뒤 다시 눌러 주세요.' });
      }
      await sendHtmlMessage(current.botToken, chat.id, '✅ <b>SHS Traffic 리포트</b> 수신 대화방으로 연결되었습니다.');
      reportConfigRepo.save({ ...current, chatId: chat.id, chatName: chat.name });
      res.json(reportState());
    } catch (e: any) {
      res.status(400).json({ error: `텔레그램 확인 실패: ${e?.message ?? '알 수 없는 오류'}` });
    }
  });

  app.post(API.reportTest, requireAdmin, async (_req, res) => {
    const current = reportConfigRepo.get();
    if (!current.botToken || !current.chatId) return res.status(400).json({ error: '먼저 텔레그램 연결을 마쳐 주세요.' });
    try {
      await sendHtmlMessage(current.botToken, current.chatId, '🔔 <b>SHS Traffic 리포트</b> 테스트 메시지입니다. 이 메시지가 보이면 연결이 정상입니다.');
      res.json({ ok: true });
    } catch (e: any) {
      res.status(400).json({ error: `발송 실패: ${e?.message ?? '알 수 없는 오류'}` });
    }
  });

  // 리포트 대상 날짜(한국 날짜). 비어 있으면 어제. 오늘 이후 날짜는 받지 않는다.
  const reportDate = (value: unknown): string | null => {
    if (value === undefined || value === null || value === '') return yesterdayKey();
    if (!isValidDateKey(value) || value > kstDateKey(Date.now())) return null;
    return value;
  };

  app.get(API.reportPreview, requireAdmin, (req, res) => {
    const dateKey = reportDate(req.query.date);
    if (!dateKey) return res.status(400).json({ error: '날짜가 올바르지 않습니다.' });
    res.json({ preview: buildDailyPreview(dateKey) });
  });

  app.post(API.reportSend, requireAdmin, async (req, res) => {
    const dateKey = reportDate(req.body?.date);
    if (!dateKey) return res.status(400).json({ error: '날짜가 올바르지 않습니다.' });
    try {
      const run = await sendDailyReport(dateKey, 'manual');
      res.json({ ok: true, run, ...reportState() });
    } catch (e: any) {
      res.status(400).json({ error: e?.message ?? '발송 실패', ...reportState() });
    }
  });

  // ──────────────── 정적 파일 서빙 ────────────────
  const webDir = staticWebDir();
  if (webDir) {
    app.use(express.static(webDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
      res.sendFile(path.join(webDir, 'index.html'));
    });
  }

  // ──────────────── 서버 시작 ────────────────
  const server = http.createServer(app);

  // 대시보드 WebSocket (브라우저 → 서버)
  const wss = new WebSocketServer({ noServer: true });
  // 워커 WebSocket (워커 PC → 서버)
  const wssWorker = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const { pathname } = new URL(request.url || '', `http://${request.headers.host}`);
    if (pathname === WS_PATH) {
      wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
    } else if (pathname === WS_WORKER_PATH) {
      wssWorker.handleUpgrade(request, socket, head, (ws) => wssWorker.emit('connection', ws, request));
    } else {
      socket.destroy();
    }
  });

  // 대시보드 WebSocket
  wss.on('connection', async (socket, req) => {
    const fakeReq = { headers: req.headers, cookies: {} } as unknown as Request;
    parseCookies(fakeReq, {} as any, () => undefined);
    const session = await readSession(fakeReq);
    if (!session) {
      socket.close(4401, 'UNAUTHORIZED');
      return;
    }
    safeSend(socket, { type: 'snapshot', snapshot: runner.snapshot() });
    safeSend(socket, { type: 'worker:status:all', statuses: getWorkerStatusList() });
  });

  function broadcastDashboard(msg: ServerMessage) {
    const payload = JSON.stringify(msg);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(payload);
        } catch { /* ignore dead dashboard socket */ }
      }
    }
  }

  runner.on('log', (entry) => broadcastDashboard({ type: 'log', entry }));
  runner.on('snapshot', (snapshot) => broadcastDashboard({ type: 'snapshot', snapshot }));
  runner.on('cleared', () => broadcastDashboard({ type: 'log:cleared' }));

  // ──────────────── 워커 WebSocket ────────────────
  wssWorker.on('connection', (socket) => {
    let authenticatedWorkerId: string | null = null;

    // ping/pong 기반 keep-alive: 워커가 비정상 종료되어도 서버가 30초 안에 감지하여 socket 정리.
    (socket as any).isAlive = true;
    socket.on('pong', () => {
      (socket as any).isAlive = true;
    });

    socket.on('error', (err) => {
      console.warn('[Worker WS] socket error:', err?.message ?? err);
    });

    socket.on('message', (raw) => {
      try {
        const msg: WorkerMessage = JSON.parse(raw.toString());

        if (msg.type === 'worker:auth') {
          const worker = workersRepo.findByLoginId(msg.loginId);
          if (!worker || worker.loginPassword !== msg.loginPassword) {
            const fail: ServerToWorkerMessage = { type: 'auth:fail', reason: 'INVALID_CREDENTIALS' };
            socket.send(JSON.stringify(fail));
            socket.close(4401, 'AUTH_FAILED');
            return;
          }
          authenticatedWorkerId = worker.id;

          // 기존 연결 즉시 정리 (terminate로 강제 종료하여 재연결 루프 방지)
          const oldSocket = workerSockets.get(worker.id);
          if (oldSocket && oldSocket !== socket) {
            console.warn(`[Worker WS] 워커 "${worker.name}" (${worker.id}): 기존 소켓 정리 (새 연결로 교체).`);
            oldSocket.removeAllListeners();
            try { oldSocket.terminate(); } catch {}
          }
          workerSockets.set(worker.id, socket);

          // 초기 상태 설정. 버전은 끊기기 전에 알던 값을 그대로 들고 간다(곧 올 하트비트가 덮어쓴다).
          workerStatuses.set(worker.id, {
            ...INITIAL_WORKER_STATUS,
            workerId: worker.id,
            workerName: worker.name,
            connectionStatus: 'online',
            lastHeartbeat: Date.now(),
            appVersion: workerStatuses.get(worker.id)?.appVersion ?? null,
          });

          const workerMode = worker.mode ?? 'shopping';
          const allKnowledges = knowledgesRepo.list().filter((k) => k.isActive !== false && (k.mode ?? 'shopping') === workerMode);
          const assignedKnowledges = worker.assignedGroupNames.length > 0
            ? allKnowledges.filter((k) => k.groupName && worker.assignedGroupNames.includes(k.groupName))
            : [];
          const allCrank = crankKnowledgesRepo.findAll().filter((k) => k.isActive);
          const assignedCrank = worker.assignedGroupNames.length > 0
            ? allCrank.filter((k) => k.groupName && worker.assignedGroupNames.includes(k.groupName))
            : [];

          const ok: ServerToWorkerMessage = {
            type: 'auth:ok',
            workerId: worker.id,
            settings: workersRepo.getSettings(worker.id) ?? settingsRepo.getByMode(workerMode),
            knowledges: assignedKnowledges,
            naverAccounts: naverAccountsRepo.list(),
            crankKnowledges: assignedCrank,
            crankSettings: settingsRepo.getByMode('crank'),
          };
          socket.send(JSON.stringify(ok));

          broadcastDashboard({ type: 'worker:status', status: workerStatuses.get(worker.id)! });
          return;
        }

        if (!authenticatedWorkerId) {
          socket.close(4401, 'NOT_AUTHENTICATED');
          return;
        }

        if (msg.type === 'worker:heartbeat') {
          const worker = workersRepo.list().find((w) => w.id === authenticatedWorkerId);
          const workerName = worker?.name ?? 'Unknown';
          const prev = workerStatuses.get(authenticatedWorkerId);
          const status: WorkerStatus = {
            workerId: authenticatedWorkerId,
            workerName,
            connectionStatus: 'online',
            ipAddress: msg.ipAddress,
            cpuUsage: msg.cpuUsage,
            ramUsage: msg.ramUsage,
            currentTask: msg.currentTask,
            currentKeyword: msg.currentKeyword,
            currentProductId: msg.currentProductId,
            progressCount: msg.progressCount,
            runnerStatus: msg.runnerStatus,
            lastHeartbeat: Date.now(),
            // 옛 버전 워커는 버전을 보내지 않는다. 그때 null 로 덮어쓰면 화면에서 값이 깜빡이므로
            // 받은 게 없으면 앞서 알고 있던 값을 그대로 둔다.
            appVersion: msg.appVersion ?? prev?.appVersion ?? null,
          };
          workerStatuses.set(authenticatedWorkerId, status);
          broadcastDashboard({ type: 'worker:status', status });

          // 작업이 돌다가 멈췄는지(=중단), 멈춰 있다 다시 돌기 시작했는지(=복구) 본다.
          // 하트비트는 연결이 살아 있을 때만 오므로, 여기서 잡히는 건 "작업만 멈춘" 경우다.
          if (prev?.runnerStatus === 'running' && msg.runnerStatus === 'idle') {
            noteWorkerStopped(authenticatedWorkerId, workerName);
          } else if (msg.runnerStatus === 'running') {
            noteWorkerRunning(authenticatedWorkerId, workerName);
          }
        }

        if (msg.type === 'worker:log') {
          const worker = workersRepo.list().find((w) => w.id === authenticatedWorkerId);
          const workerName = worker?.name ?? 'Unknown';
          const entry = logsRepo.append(`[워커:${authenticatedWorkerId}] ${msg.message}`, msg.level, 0);
          workerLogsRepo.append(authenticatedWorkerId, workerName, msg.message, msg.level);
          // 중단 알림에 붙일 사유는 멈추기 직전에 찍힌 오류 로그에서 가져온다.
          recordWorkerLog(authenticatedWorkerId, msg.level, msg.message);
          broadcastDashboard({ type: 'log', entry });
          broadcastDashboard({
            type: 'worker:log',
            workerId: authenticatedWorkerId,
            workerName,
            entry,
          });
        }

        if (msg.type === 'worker:failed-keyword') {
          const worker = workersRepo.list().find((w) => w.id === authenticatedWorkerId);
          const workerName = worker?.name ?? 'Unknown';
          const failed = failedKeywordsRepo.append(
            authenticatedWorkerId,
            workerName,
            msg.knowledgeId,
            msg.keyword,
            msg.itemName,
            msg.purchaseName,
            msg.groupName,
            msg.pagesScanned,
            msg.reason,
          );
          // 50페이지까지 못 찾은 키워드는 자동으로 OFF 처리하여 다음 사이클부터 워커가 작업하지 않음
          let autoDisabled = false;
          if (msg.knowledgeId) {
            const updated = knowledgesRepo.setActive(msg.knowledgeId, false);
            if (updated) {
              autoDisabled = true;
              // 모든 워커에 새 active 목록을 즉시 push
              broadcastConfigToAllWorkers();
              // 대시보드에도 자동 off 로그 한 줄 남김
              const noteMsg = `[자동 OFF] 키워드 "${msg.keyword}" 상품번호 "${msg.itemName}" — ${msg.reason} (${msg.pagesScanned}페이지 검색)`;
              const note = logsRepo.append(`[워커:${authenticatedWorkerId}] ${noteMsg}`, 'warn', 0);
              workerLogsRepo.append(authenticatedWorkerId, workerName, noteMsg, 'warn');
              broadcastDashboard({ type: 'log', entry: note });
              broadcastDashboard({
                type: 'worker:log',
                workerId: authenticatedWorkerId,
                workerName,
                entry: note,
              });
            }
          }
          broadcastDashboard({ type: 'worker:failed-keyword', failed });
          if (autoDisabled) {
            console.log(`[server] knowledge ${msg.knowledgeId} 를 50페이지 실패로 자동 비활성화함`);
          }
        }

        // worker:rank-report = 쇼핑, worker:blog-rank-report = 블로그(0.1.57 이상 워커가 보낸다).
        if ((msg as any).type === 'worker:rank-report' || (msg as any).type === 'worker:blog-rank-report') {
          const rm = msg as any;
          // 리포트의 워커별 클릭 수를 위해 "어느 워커가, 어떤 모드로" 했는지 함께 남긴다.
          const worker = workersRepo.list().find((w) => w.id === authenticatedWorkerId);
          const mode = rm.type === 'worker:blog-rank-report' || worker?.mode === 'blog' ? 'blog' : 'shopping';
          const saved = rankChecksRepo.save({
            keyword: rm.keyword,
            itemName: rm.itemName,
            purchaseName: rm.purchaseName,
            groupName: rm.groupName,
            rankPosition: rm.rankPosition ?? 0,
            pageNumber: rm.pageNumber ?? 0,
            // 예전 워커는 이 값을 보내지 않는다. 그때는 비워 두고 화면에서 어림잡는다.
            rankAbsolute: rm.rankAbsolute ?? null,
            found: rm.found !== false,
            checkedAt: Date.now(),
            workerId: authenticatedWorkerId,
            workerName: worker?.name,
            mode,
          });
          // 쇼핑 순위추적 화면에는 쇼핑 기록만 실시간으로 보낸다.
          if (mode === 'shopping') broadcastDashboard({ type: 'rank:update', rank: saved } as any);
        }

        if ((msg as any).type === 'worker:crank-report') {
          const rm = msg as any;
          const worker = workersRepo.list().find((w) => w.id === authenticatedWorkerId);
          const saved = crankChecksRepo.save({
            keyword: rm.keyword,
            cafeName: rm.cafeName,
            postTitle: rm.postTitle,
            groupName: rm.groupName,
            rankPosition: rm.rankPosition ?? null,
            found: rm.found !== false,
            checkedAt: Date.now(),
            workerId: authenticatedWorkerId,
            workerName: worker?.name,
          });
          broadcastDashboard({ type: 'crank:update', rank: saved } as any);
        }

        if ((msg as any).type === 'worker:crank-failed') {
          const rm = msg as any;
          if (rm.crankKnowledgeId) {
            crankKnowledgesRepo.update(rm.crankKnowledgeId, { isActive: false });
            broadcastConfigToAllWorkers();
            const worker = workersRepo.list().find((w) => w.id === authenticatedWorkerId);
            const workerName = worker?.name ?? 'Unknown';
            const noteMsg = `[C랭크 자동 OFF] 키워드 "${rm.keyword}" 카페 "${rm.cafeName}" — 순위 밖`;
            const note = logsRepo.append(`[워커:${authenticatedWorkerId}] ${noteMsg}`, 'warn', 0);
            workerLogsRepo.append(authenticatedWorkerId!, workerName, noteMsg, 'warn');
            broadcastDashboard({ type: 'log', entry: note });
          }
        }

        if (msg.type === 'worker:request-start') {
          const ws = workerSockets.get(authenticatedWorkerId);
          if (ws && ws.readyState === WebSocket.OPEN) {
            const cmd: ServerToWorkerMessage = { type: 'command:start' };
            ws.send(JSON.stringify(cmd));
          }
        }

        if (msg.type === 'worker:request-stop') {
          // 워커 화면에서 사람이 누른 정지다. 고장으로 알리지 않는다.
          markManualStop(authenticatedWorkerId);
          const ws = workerSockets.get(authenticatedWorkerId);
          if (ws && ws.readyState === WebSocket.OPEN) {
            const cmd: ServerToWorkerMessage = { type: 'command:stop' };
            ws.send(JSON.stringify(cmd));
          }
        }
      } catch (e) {
        console.error('워커 메시지 파싱 에러:', e);
      }
    });

    socket.on('close', (code, reason) => {
      console.log(`[Worker WS] 소켓 닫힘 workerId=${authenticatedWorkerId ?? '(미인증)'} code=${code} reason=${reason?.toString?.() ?? ''}`);
      if (authenticatedWorkerId) {
        // 같은 워커가 새 소켓으로 다시 붙어 옛 소켓만 닫힌 경우라면 끊긴 게 아니다.
        const isCurrentSocket = workerSockets.get(authenticatedWorkerId) === socket;
        const existing = workerStatuses.get(authenticatedWorkerId);
        if (existing && isCurrentSocket) {
          const runnerStatusBefore = existing.runnerStatus;
          existing.connectionStatus = 'offline';
          existing.runnerStatus = 'idle';
          workerStatuses.set(authenticatedWorkerId, existing);
          broadcastDashboard({ type: 'worker:status', status: existing });
          noteWorkerDisconnected(authenticatedWorkerId, existing.workerName, runnerStatusBefore);
        }
        if (isCurrentSocket) {
          workerSockets.delete(authenticatedWorkerId);
        }
      }
    });
  });

  // ─── WS keep-alive: 30초마다 모든 워커 소켓에 ping → 30초 안에 pong 없으면 terminate ───
  // Render 등 reverse proxy 환경에서 한쪽이 끊겨도 close 이벤트가 한참 동안 안 오는 stale 문제 방지.
  const wsPingInterval = setInterval(() => {
    wssWorker.clients.forEach((client) => {
      const c = client as WebSocket & { isAlive?: boolean };
      if (c.isAlive === false) {
        try {
          c.terminate();
        } catch {}
        return;
      }
      c.isAlive = false;
      try {
        c.ping();
      } catch {}
    });
  }, 30000);

  // 하트비트 타임아웃 감시 (45초 내 application heartbeat 없으면 오프라인 + socket 강제 정리)
  const staleInterval = setInterval(() => {
    const now = Date.now();
    for (const [workerId, status] of workerStatuses) {
      if (
        status.connectionStatus === 'online' &&
        status.lastHeartbeat &&
        now - status.lastHeartbeat > 45000
      ) {
        const runnerStatusBefore = status.runnerStatus;
        status.connectionStatus = 'offline';
        status.runnerStatus = 'idle';
        workerStatuses.set(workerId, status);
        broadcastDashboard({ type: 'worker:status', status });
        // PC 전원이 끊기거나 멈춰버린 경우는 소켓 close 가 오지 않는다. 여기서만 잡힌다.
        noteWorkerDisconnected(workerId, status.workerName, runnerStatusBefore);

        // stale socket 도 정리해서 다음 재연결을 깨끗하게.
        const sock = workerSockets.get(workerId);
        if (sock) {
          try {
            sock.terminate();
          } catch {}
          workerSockets.delete(workerId);
        }
      }
    }
  }, 10000);

  // 매일 9시(한국 시간) 리포트 자동 발송. 대시보드에서 켜기 전에는 아무 일도 하지 않는다.
  const reportScheduler = startReportScheduler();

  const port = options.port ?? DEFAULT_AGENT_PORT;
  const host = options.host ?? '0.0.0.0';
  await new Promise<void>((resolve, reject) => {
    server.listen(port, host, () => resolve());
    server.once('error', reject);
  });

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(wsPingInterval);
        clearInterval(staleInterval);
        clearWorkerAlerts();
        reportScheduler.stop();
        wss.close();
        wssWorker.close();
        server.close(() => resolve());
      }),
  };
}

function safeSend(socket: WebSocket, msg: ServerMessage) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}
