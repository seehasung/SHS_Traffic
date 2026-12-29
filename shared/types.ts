// 웹과 에이전트가 공유하는 도메인 타입 정의 (외부 서비스 의존 없음).
// 기존 vscode_project 의 모델과 호환되는 형태로 작성한다.

export type WorkType = 'pc' | 'mobile';
export type LogicType = 'clean' | 'detail' | 'hidden';
export type YN = 'Y' | 'N';
export type PageType = 'pc' | 'mobile' | 'random';
/** 키워드 동작 모드: 쇼핑 상위노출 vs 블로그/사이트 상위노출 vs C랭크 카페. */
export type KnowledgeMode = 'shopping' | 'blog' | 'crank';
/** 설정 모드 (쇼핑/블로그/C랭크). */
export type SettingsMode = 'shopping' | 'blog' | 'crank';

/** 로컬 사용자. 단일 사용자가 일반적이지만 멀티유저도 지원. */
export interface UserAccount {
  id: number;
  email: string;
  isAdmin: boolean;
  role: 'admin' | 'worker';
  workerId?: string;
  assignedGroupNames?: string[];
  createdAt: number;
}

/** 키워드 그룹. 기존 KeywordGroupModel 과 호환. */
export interface KeywordGroup {
  id: string;
  groupName: string;
  createdAt: number;
}

/** 한 줄짜리 상품 행. 기존 KnowledgeModel 과 호환. */
export interface Knowledge {
  id: string;
  keyword: string;
  /** 쇼핑 모드: 상품번호, 블로그 모드: 블로그 글 URL 또는 제목 일부. */
  itemName: string;
  purchaseName?: string;
  groupName?: string;
  /** shopping = 쇼핑 상위노출, blog = 블로그/사이트 상위노출. 기본 shopping. */
  mode: KnowledgeMode;
  /** 블로그 모드 전용: 검색 결과에서 매칭할 사이트 URL 또는 제목 부분문자열. */
  siteUrl?: string;
  /** 활성 여부. false 면 워커가 이 키워드를 작업하지 않는다. 기본 true. */
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 네이버 자동 로그인 계정. 기존 NaverAccountModel 과 호환. */
export interface NaverAccount {
  id: string;
  naverId: string;
  naverPassword: string;
  userAgent?: string;
}

export type BrowserType = 'chrome' | 'edge';
/** 'new' = --headless=new, 'old' = 구 헤드리스, 'visible' = 항상 표시. */
export type HeadlessMode = 'new' | 'old' | 'visible';
/** 'fresh' = 매번 초기화, 'keep' = 쿠키·캐시 유지. */
export type BrowserProfilePolicy = 'fresh' | 'keep';

/** 작업 설정. 기존 SettingModel 의 핵심 필드를 단순화. */
export interface Settings {
  pageType: PageType;
  testMode: YN;
  ipChangeType: 'phone' | 'vpn' | 'none';
  naverLoginType: 'no' | 'random' | 'inOrder' | 'fixed';
  logType: 'save-init' | 'no-save';
  logicType: LogicType;
  minWaitTime1: number;
  maxWaitTime1: number;
  minWaitTime2: number;
  maxWaitTime2: number;
  keywordShuffleControlRole: YN;
  scrollSpeed?: 'slow' | 'normal' | 'fast';
  showBrowser?: YN;
  showImage?: YN;
  /** 사용할 브라우저. 비우면 크롬. */
  browserType?: BrowserType;
  /** 헤드리스 방식. 비우면 showBrowser 설정을 따른다. */
  headlessMode?: HeadlessMode;
  /** 브라우저 프로필(쿠키·캐시) 처리. 비우면 테스트모드 설정을 따른다. */
  browserProfilePolicy?: BrowserProfilePolicy;
  macAddressChange?: YN;
  storeType?: 'normal' | 'plus' | 'special';
  isIncludeAds?: YN;
  /** 상세페이지에서 상품 옵션을 랜덤으로 선택할지. 비우면 선택함. */
  selectProductOption?: YN;
  shoppingRandomSearch?: YN;
  vpnType?: 'hi' | 'cool' | 'momo';
  /** 일반·가격비교: 최대 페이지 수. 비우면 DEFAULT_MAX_PAGES. */
  maxPages?: number;
  /** +스토어: 최대 스크롤 횟수. 비우면 DEFAULT_PLUS_MAX_SCROLL. */
  plusMaxScroll?: number;
  /**
   * 공통로직을 몇 사이클에 한 번 돌릴지. 0이면 아예 돌리지 않는다. 비우면 DEFAULT_COMMON_LOGIC_INTERVAL.
   *
   * 공통로직은 클릭을 만들지 않고 흔적만 남기는 워밍업이라 한 번에 10분 안팎이 든다. 배정 키워드가
   * 적으면 사이클 시간의 절반 넘게 여기에 쓰이므로, 몇 사이클에 한 번으로 띄워서 돌린다.
   */
  commonLogicInterval?: number;
  /** C랭크: 최대 검색 순위 (기본 100) */
  maxCafeRank?: number;
  /** C랭크: 카페 내 게시판 진입 수 (기본 3) */
  cafeInternalClicks?: number;
  서비스번호?: number;
  상품번호?: number;
}

/**
 * 설정을 비워 뒀을 때 크롤러가 쓰는 값. 설정 화면과 크롤러가 반드시 같은 값을 보게 한다.
 * (한쪽에만 적어 두면 화면에 보이는 숫자와 실제 동작이 어긋난다)
 */
export const DEFAULT_MAX_PAGES = 100;
export const DEFAULT_PLUS_MAX_SCROLL = 100;
export const DEFAULT_COMMON_LOGIC_INTERVAL = 5;

export const DEFAULT_SETTINGS: Settings = {
  pageType: 'pc',
  testMode: 'N',
  ipChangeType: 'none',
  naverLoginType: 'no',
  logType: 'no-save',
  logicType: 'clean',
  minWaitTime1: 10,
  maxWaitTime1: 30,
  minWaitTime2: 180,
  maxWaitTime2: 250,
  keywordShuffleControlRole: 'N',
  // 광고 상품은 누르지도, 순위로 세지도 않는다.
  isIncludeAds: 'N',
};

/** 상품 관리용. */
export interface Product {
  id: string;
  productName: string;
  productNumber: string;
  createdAt: number;
}

/** 워커 PC 등록 정보. */
export interface Worker {
  id: string;
  name: string;
  loginId: string;
  loginPassword: string;
  /** 이 워커가 작업할 모드. shopping = 쇼핑 상위노출, blog = 블로그/사이트 상위노출. */
  mode: KnowledgeMode;
  assignedGroupNames: string[];
  createdAt: number;
}

/** 워커 PC 실시간 상태 (WebSocket으로 수신). */
export type WorkerConnectionStatus = 'online' | 'offline';

export interface WorkerStatus {
  workerId: string;
  workerName: string;
  connectionStatus: WorkerConnectionStatus;
  ipAddress: string | null;
  cpuUsage: number | null;
  ramUsage: number | null;
  currentTask: string | null;
  currentKeyword: string | null;
  currentProductId: string | null;
  progressCount: number;
  runnerStatus: RunnerStatus;
  lastHeartbeat: number | null;
  /** 그 워커 PC에 깔린 프로그램 버전. 접속한 적이 없거나 옛 버전이면 비어 있다. */
  appVersion: string | null;
}

export const INITIAL_WORKER_STATUS: Omit<WorkerStatus, 'workerId' | 'workerName'> = {
  connectionStatus: 'offline',
  ipAddress: null,
  cpuUsage: null,
  ramUsage: null,
  currentTask: null,
  currentKeyword: null,
  currentProductId: null,
  progressCount: 0,
  runnerStatus: 'idle',
  lastHeartbeat: null,
  appVersion: null,
};

/** 작업 실행 상태. */
export type RunnerStatus = 'idle' | 'running' | 'stopping';

/** 작업 시작 페이로드. */
export interface StartJobPayload {
  selectedKnowledgeIds: string[];
  selectedNaverAccountIds: string[];
}

/** 작업 진행 정보(스냅샷). */
export interface RunnerSnapshot {
  status: RunnerStatus;
  progressCount: number;
  startedAt: number | null;
  lastError: string | null;
  /** 현재 처리 중 단계의 사람이 읽을 수 있는 설명. */
  currentStep: string | null;
}

export const INITIAL_SNAPSHOT: RunnerSnapshot = {
  status: 'idle',
  progressCount: 0,
  startedAt: null,
  lastError: null,
  currentStep: null,
};

/** 로그 한 줄. */
export type LogLevel = 'info' | 'warn' | 'error' | 'success';
export interface LogEntry {
  id: number;
  message: string;
  level: LogLevel;
  progressCount: number;
  createdAt: number;
}

/** 50페이지까지 찾았는데 못 찾고 다음 상품으로 넘어간 키워드 기록. */
export interface FailedKeyword {
  id: number;
  workerId: string;
  workerName: string;
  /** 실패한 키워드의 knowledge.id (워커가 보고할 때 함께 전달). 자동 비활성화에 사용. */
  knowledgeId?: string;
  keyword: string;
  itemName: string;
  purchaseName?: string;
  groupName?: string;
  pagesScanned: number;
  reason: string;
  createdAt: number;
}

/** WebSocket 으로 흐르는 메시지 종류. */
export type ServerMessage =
  | { type: 'log'; entry: LogEntry }
  | { type: 'snapshot'; snapshot: RunnerSnapshot }
  | { type: 'log:cleared' }
  | { type: 'worker:status'; status: WorkerStatus }
  | { type: 'worker:status:all'; statuses: WorkerStatus[] }
  | { type: 'worker:log'; workerId: string; workerName: string; entry: LogEntry }
  | { type: 'worker:failed-keyword'; failed: FailedKeyword };

export type ClientMessage = { type: 'subscribe' };

/** 워커 → 서버 WebSocket 메시지. */
export type WorkerMessage =
  | { type: 'worker:auth'; loginId: string; loginPassword: string }
  | { type: 'worker:heartbeat'; ipAddress: string; cpuUsage: number; ramUsage: number; currentTask: string | null; currentKeyword: string | null; currentProductId: string | null; progressCount: number; runnerStatus: RunnerStatus; appVersion?: string }
  | { type: 'worker:log'; message: string; level: LogLevel }
  | { type: 'worker:request-start' }
  | { type: 'worker:request-stop' }
  | {
      type: 'worker:failed-keyword';
      knowledgeId?: string;
      keyword: string;
      itemName: string;
      purchaseName?: string;
      groupName?: string;
      pagesScanned: number;
      reason: string;
    };

/** 카페 관리 마스터 데이터. */
export interface CafeEntry {
  id: string;
  cafeName: string;
  createdAt: number;
}

/** C랭크 키워드 그룹. */
export interface CRankGroup {
  id: string;
  groupName: string;
  createdAt: number;
}

/** C랭크 키워드 행. */
export interface CRankKnowledge {
  id: string;
  keyword: string;
  cafeName: string;
  postTitle: string;
  groupName?: string;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
}

/** C랭크 순위 조회 결과 */
export interface CRankCheck {
  id: number;
  keyword: string;
  cafeName: string;
  postTitle: string;
  groupName?: string;
  rankPosition: number | null;
  found: boolean;
  checkedAt: number;
  /** 이 기록을 보낸 워커. 워커 기록 기능이 생기기 전의 기록에는 없다. */
  workerId?: string;
  workerName?: string;
}

/** 순위 조회 결과 */
export interface RankCheck {
  id: number;
  keyword: string;
  itemName: string;
  purchaseName?: string;
  groupName?: string;
  /** 그 페이지 안에서의 노출 순위. 미발견 시 null. */
  rankPosition: number | null;
  /** 발견된 페이지 번호. 미발견 시 null. */
  pageNumber: number | null;
  /**
   * 광고를 빼고 1페이지부터 이어 센 전체 순위.
   * 이 값을 보내기 전의 기록과, 광고 칸을 눌러 순위를 셀 수 없었던 기록에는 없다.
   * 없을 때는 (페이지-1)×40 + 순위 로 어림잡는다.
   */
  rankAbsolute?: number | null;
  /** 발견 여부 */
  found: boolean;
  checkedAt: number;
  /** 이 기록을 보낸 워커. 워커 기록 기능이 생기기 전의 기록에는 없다. */
  workerId?: string;
  workerName?: string;
  /** 기록을 보낸 워커의 작업 모드. 없으면 쇼핑으로 본다. */
  mode?: 'shopping' | 'blog';
}

/** 쇼핑 검색 결과 한 페이지의 상품 수. 광고 제외 순위가 없는 기록을 어림잡을 때만 쓴다. */
export const SHOPPING_PAGE_SIZE = 40;

/**
 * 기록 한 건의 전체 순위.
 * 워커가 광고를 빼고 센 값이 있으면 그걸 쓰고, 없으면 페이지와 자리로 어림잡는다.
 */
export function totalRankOf(
  check: Pick<RankCheck, 'rankAbsolute' | 'pageNumber' | 'rankPosition'>,
): number | null {
  if (check.rankAbsolute && check.rankAbsolute > 0) return check.rankAbsolute;
  const position = check.rankPosition ?? 0;
  if (position <= 0) return null;
  return ((check.pageNumber ?? 1) - 1) * SHOPPING_PAGE_SIZE + position;
}

// ──────────────── 순위 통계 (그래프용) ────────────────

/** 하루치 순위와 클릭. 날짜는 서버 기준 YYYY-MM-DD. */
export interface RankDailyPoint {
  date: string;
  /**
   * 그날 마지막 기록의 전체 순위. 리포트와 같은 기준이다.
   * 기록이 없거나 마지막 기록이 "못 찾음" 이면 없다 — 그래프에서는 선이 끊긴다.
   */
  totalRank: number | null;
  /** 그날 "찾음" 으로 남은 기록 수. 이 수가 곧 클릭 수다. */
  clicks: number;
  /** 기록은 있는데 마지막이 "못 찾음" 인 날. 순위가 없는 이유를 구분하려고 둔다. */
  missed: boolean;
}

/** 상품+키워드 하나의 날짜별 흐름. points 는 응답의 dates 와 길이·순서가 같다. */
export interface RankDailySeries {
  itemName: string;
  keyword: string;
  purchaseName?: string;
  groupName?: string;
  points: RankDailyPoint[];
}

/** 순위 통계 화면이 한 번에 받아가는 응답. */
export interface RankDailyStats {
  dates: string[];
  items: RankDailySeries[];
}

// ──────────────── 순위 추적 리포트 ────────────────

/** 리포트 구분. 쇼핑·블로그·C랭크를 각각 따로 보낸다. */
export type ReportMode = 'shopping' | 'blog' | 'crank';

/** 대시보드에 보여 주는 리포트 설정. 봇 토큰은 서버 밖으로 내보내지 않는다. */
export interface ReportConfigView {
  enabled: boolean;
  hasToken: boolean;
  botUsername: string;
  chatId: string;
  chatName: string;
  /** 일일 리포트 발송 시각(한국 시간), 예: "09:00" */
  dailySendTime: string;
  /** 다음 자동 발송 예정, 예: "12/17(목) 09:00". 꺼져 있으면 null. */
  nextAutoSend: string | null;
  /** 워커가 멈췄을 때 바로 알릴지. */
  alertEnabled: boolean;
}

/** 리포트 발송 기록 한 줄. */
export interface ReportRun {
  id: number;
  kind: 'daily' | 'weekly';
  /** 리포트 대상 날짜(한국 날짜, YYYY-MM-DD) */
  periodKey: string;
  trigger: 'auto' | 'manual';
  status: 'sent' | 'failed';
  detail: string;
  createdAt: number;
}

/** 리포트 미리보기. messages 는 텔레그램으로 나갈 글 그대로(굵게 표시는 <b> 태그)다. */
export interface ReportPreview {
  dateKey: string;
  sections: { mode: ReportMode; label: string; hasActivity: boolean; messages: string[] }[];
}

/** 서버 → 워커 WebSocket 메시지. */
export type ServerToWorkerMessage =
  | { type: 'auth:ok'; workerId: string; settings: Settings; knowledges: Knowledge[]; naverAccounts: NaverAccount[]; crankKnowledges?: CRankKnowledge[]; crankSettings?: Settings }
  | { type: 'auth:fail'; reason: string }
  | { type: 'command:start' }
  | { type: 'command:stop' }
  | { type: 'config:update'; settings: Settings; knowledges: Knowledge[]; naverAccounts: NaverAccount[]; crankKnowledges?: CRankKnowledge[]; crankSettings?: Settings };
