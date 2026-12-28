import type { Browser, Page } from 'puppeteer-core';
import { sample, shuffle } from 'lodash';
import { crawlerUtil, type LogFn } from './utils/crawlerUtil';
import { crawlerService } from './services/crawlerService';
import { imitateService } from './services/imitateService';
import { knowledgeService, type FailedSearchInfo, type FindPagesResult, type RankInfo } from './services/knowledgeService';
import { blogService } from './services/blogService';
import { blogRankService } from './services/blogRankService';
import { cafeService } from './services/cafeService';
import { adbService } from './services/adbService';
import { NAVER_URL } from './constants/urls';
import { getBrowserProfileDirectory } from './config/browserPolicy';
import { getCrawlerFailureCode, getProductDestinationFailureCode, isProductDestinationFailure } from './services/productDestination';
import type { Knowledge, NaverAccount, Settings, CRankKnowledge } from '@shared/types';

const CRAWLER_FAILURE_MESSAGES: Record<string, string> = {
  NAVER_PRODUCT_LOGIN_REDIRECT: '상품 페이지 대신 네이버 로그인 화면으로 넘어갔습니다.',
  PRODUCT_DESTINATION_UNSETTLED: '상품 페이지에 도착하지 못했습니다.',
  BROWSER_START_FAILED: '브라우저를 띄우지 못했습니다.',
};

export function describeCrawlerFailure(error: any): string {
  const code = getCrawlerFailureCode(error);
  const known = code ? CRAWLER_FAILURE_MESSAGES[code] : undefined;
  return known ? `${known} (${code})` : error?.message;
}

/** 같은 상품에서 로그인 화면 전환이 이 횟수만큼 연속되면 그 상품을 포기하고 다음 키워드로 넘어간다. */
const LOGIN_REDIRECT_SKIP_STREAK = 3;

/** 브라우저를 못 띄웠거나 IP 변경에 실패한 오류인지. (작업은 멈추지 않고, 정리 후 다음 키워드로 넘어간다) */
function isBrowserOrIpFailure(error: any): boolean {
  return error?.message === 'NOT OPEN BROWSER' || error?.message === 'IP CHANGE FAIL';
}

/**
 * 가격비교 묶음 상품에서 고를 "판매처 상품번호".
 * 이 프로젝트의 purchaseName 칸에는 화면 표시용 상품명이 들어가므로, 숫자로만 된 값일 때만 판매처 번호로 본다.
 * (상품명이 들어 있으면 판매처 지정이 없는 것으로 보고, 목록에서 누른 상품 페이지에 바로 체류한다)
 */
function getSellerNumber(purchaseName?: string): string | undefined {
  const value = purchaseName?.trim();
  return value && /^\d+$/.test(value) ? value : undefined;
}

/** 로그인 전환으로 같은 상품을 다시 시도할 때 처음 만든 검색어를 그대로 쓰기 위한 보관함. */
interface SearchContext {
  keyword?: string;
}

export interface FailedKeywordInfo {
  knowledgeId: string;
  keyword: string;
  itemName: string;
  purchaseName?: string;
  groupName?: string;
  pagesScanned: number;
  reason: string;
}

export interface RankReportInfo {
  keyword: string;
  itemName: string;
  purchaseName?: string;
  groupName?: string;
  pageNumber: number;
  rankPosition: number;
  /** 광고를 빼고 첫 페이지부터 이어 센 전체 순위. 셀 수 없었으면 0. */
  rankAbsolute?: number;
  found?: boolean;
  /** 키워드의 작업 모드. 블로그 기록은 쇼핑 기록과 다른 메시지로 서버에 보낸다. */
  mode?: 'shopping' | 'blog';
}

export interface CRankReportInfo {
  keyword: string;
  cafeName: string;
  postTitle: string;
  groupName?: string;
  rankPosition: number | null;
  found: boolean;
}

export interface CRankFailedInfo {
  crankKnowledgeId: string;
  keyword: string;
  cafeName: string;
  postTitle: string;
}

export interface CrawlJobParams {
  settings: Settings;
  knowledges: Knowledge[];
  naverAccounts: NaverAccount[];
  logFn: LogFn;
  shouldStop: () => boolean;
  /**
   * 지금까지 끝낸 사이클 수(0부터). 한 사이클의 모든 회차와 공통로직에 같은 값이 쓰이며,
   * 네이버 계정을 순서대로 고를 때의 기준이 된다.
   */
  progressCount?: number;
  /** 50페이지까지 못 찾고 다음 상품으로 넘어간 키워드를 외부에 알리는 콜백. */
  onFailedKeyword?: (info: FailedKeywordInfo) => void;
  /** 상품 발견 시 순위 정보를 서버에 보고하는 콜백. */
  onRankFound?: (info: RankReportInfo) => void;
  /** C랭크 키워드 목록. */
  crankKnowledges?: CRankKnowledge[];
  /** C랭크 설정. */
  crankSettings?: Settings;
  /** C랭크 순위 보고 콜백. */
  onCRankReport?: (info: CRankReportInfo) => void;
  /** C랭크 실패(자동 OFF) 콜백. */
  onCRankFailed?: (info: CRankFailedInfo) => void;
}

class CrawlerController {
  private browser?: Browser;
  private page?: Page;
  private chromePath?: string;
  private setting?: Partial<Settings>;
  private shoppingResultPage?: Page;
  private shoppingDetailPage?: Page;
  private purchaseDetailPage?: Page;
  private totalShoppingDetailPage?: Page;
  private postPage?: Page;

  private onFailedKeyword?: (info: FailedKeywordInfo) => void;
  private onRankFound?: (info: RankReportInfo) => void;
  private onCRankReport?: (info: CRankReportInfo) => void;
  private onCRankFailed?: (info: CRankFailedInfo) => void;

  /** 모바일 상품 페이지는 체류가 끝나면 탭을 순서대로 직접 닫는다. 그 회차는 남은 정리 단계 없이 끝난다. */
  private tabsClosedInCrawl = false;

  /** 페이지 유형이 랜덤인 경우 PC OR MOBILE 둘중 하나로 설정 */
  private setPageType(setting: Partial<Settings>) {
    if (setting?.pageType === 'random') (setting as any).pageType = sample(['pc', 'mobile']);
  }

  /** 테더링 방식인데 휴대폰이 연결돼 있지 않으면 그 회차를 진행하지 않는다. */
  private async validateUsbTethering(setting: Partial<Settings>) {
    if (setting.ipChangeType !== 'phone') return;
    // [프로젝트 고유 동작 유지] 테스트모드는 IP 변경 자체를 건너뛰므로 휴대폰 연결도 요구하지 않는다
    if (setting.testMode === 'Y') return;
    await adbService.init();
    const connected = await adbService.isConnected().catch(() => false);
    if (!connected) {
      crawlerUtil.log('테더링 방식에서는 안드로이드와 PC가 USB테더링으로 연결되어있어야합니다.');
      throw new Error('테더링 방식에서는 안드로이드와 PC가 USB테더링으로 연결되어있어야합니다.');
    }
  }

  /** 로그인 화면을 닫고 같은 상품을 새 프로필과 새 IP로 다시 검색하게 한다 */
  private async _prepareRoundAfterLoginRedirect(setting: Partial<Settings>, streak: number) {
    crawlerUtil.log(`로그인 화면 전환으로 같은 상품 재시도(실패 ${streak}/${LOGIN_REDIRECT_SKIP_STREAK})`);
    await this._resetProfileAfterFailure(setting, '로그인 전환 복구');
  }

  /**
   * 실패한 회차 뒤에 다음 회차를 깨끗한 상태에서 시작하게 한다.
   * 브라우저는 호출 전에 이미 닫혀 있어야 한다. 프로필 유지 설정이어도 캐시·쿠키를 지운다.
   * IP는 다음 회차가 시작될 때 설정된 방식(테더링/VPN)으로 바뀐다.
   */
  private async _resetProfileAfterFailure(setting: Partial<Settings>, label: string) {
    const profileReset = await crawlerUtil.initializeUserDataDir(getBrowserProfileDirectory(setting?.browserType));
    // 초기화에 실패해도 다음 회차는 진행한다
    if (!profileReset) crawlerUtil.log(`[${label}] 브라우저 프로필 초기화 실패: 기존 프로필로 다음 회차를 진행합니다.`);

    const hasNoOwnIpChange = setting.testMode === 'Y' || (setting.ipChangeType !== 'phone' && setting.ipChangeType !== 'vpn');
    if (hasNoOwnIpChange) {
      crawlerUtil.log(`[${label}] 이 설정에서는 IP를 바꿀 수단이 없어 IP 변경 없이 다음 회차를 진행합니다.`);
    } else if (profileReset) {
      crawlerUtil.log(`[${label}] 브라우저 프로필(캐시·쿠키)을 초기화했고 다음 회차는 IP를 바꾼 뒤 진행합니다.`);
    } else {
      crawlerUtil.log(`[${label}] 다음 회차는 IP를 바꾼 뒤 진행합니다.`);
    }
  }

  /**
   * 1사이클을 실행한다.
   * 1사이클 = 상위로직 18~20회(회차마다 키워드 하나를 무작위로 뽑는다) + (C랭크) + 공통로직 1회.
   */
  async run(params: CrawlJobParams): Promise<void> {
    const { settings, knowledges, naverAccounts, logFn, shouldStop } = params;
    const progressCount = params.progressCount ?? 0;
    crawlerUtil.setLogger(logFn);
    this.onFailedKeyword = params.onFailedKeyword;
    this.onRankFound = params.onRankFound;
    this.onCRankReport = params.onCRankReport;
    this.onCRankFailed = params.onCRankFailed;

    const crankList = (params.crankKnowledges ?? []).filter((k) => k.isActive);
    if (!knowledges.length && crankList.length === 0) {
      logFn('작업할 키워드가 없습니다. 키워드를 추가해주세요.');
      return;
    }

    this.chromePath = crawlerUtil.getChromePath(settings.browserType);

    const activeKnowledges = knowledges.filter((k) => (k as any).isActive !== false);

    // 사이클 동안 쓰는 설정 사본. 페이지 유형이 '랜덤'이면 첫 회차에서 PC/모바일 중 하나로 정해져
    // 이 사이클의 모든 회차와 공통로직에 그대로 쓰인다(다음 사이클에서 다시 뽑는다).
    const setting: Settings = { ...settings };

    // 배정된 키워드를 무작위 순서로 섞어 한 바퀴 돈다. 이 한 바퀴가 곧 한 사이클이다.
    // 다음 사이클에서 다시 섞으므로 순서는 매번 달라지지만 빠지는 키워드는 없다.
    const roundQueue = shuffle(activeKnowledges);
    const randomCount = roundQueue.length;
    if (randomCount > 0) {
      logFn(`\n배정된 키워드 "${randomCount}"개를 무작위 순서로 한 번씩 실행하겠습니다.\n`);
    }

    let randomItem: Knowledge | undefined;
    let searchContext: SearchContext = {};
    let completedCount = 0;
    let loginRedirectStreak = 0;

    while (completedCount < randomCount) {
      if (shouldStop()) return;

      // 로그인 전환으로 재시도하는 중이 아니면 섞어둔 순서에서 다음 키워드를 꺼낸다.
      // completedCount 는 한 키워드를 끝냈을 때만 올라가므로 재시도 중에는 같은 키워드가 유지된다.
      if (loginRedirectStreak === 0) {
        randomItem = roundQueue[completedCount];
        searchContext = {};
        this.setPageType(setting);
      }
      const item = randomItem!;

      const modeLabel = (item.mode ?? 'shopping') === 'blog' ? '블로그 ' : '';
      logFn(`\n[${completedCount + 1}/${randomCount} ${modeLabel}상위로직 실행] ${item.keyword}, ${item.itemName}, ${item.purchaseName || ''}\n`);

      try {
        await this._startTopExposureLogic(setting, item, naverAccounts, progressCount, searchContext, shouldStop);
        loginRedirectStreak = 0;
        completedCount++;
      } catch (e: any) {
        await this.close().catch(() => {});
        // [프로젝트 고유 중단 신호] 사용자 정지 / VPN 연결 실패
        if (e.message === 'CANCELLED' || e.message === 'VPN_CONNECTION_FAILED') throw e;

        const failureCode = getProductDestinationFailureCode(e);

        if (failureCode === 'NAVER_PRODUCT_LOGIN_REDIRECT') {
          loginRedirectStreak++;
          if (loginRedirectStreak < LOGIN_REDIRECT_SKIP_STREAK) {
            // 회차 수를 올리지 않고 같은 상품을 새 프로필·새 IP로 다시 시도한다
            await this._prepareRoundAfterLoginRedirect(setting, loginRedirectStreak);
            continue;
          }
          // [프로젝트 고유] 작업을 멈추지 않는다. 이 상품은 포기하고 캐시 삭제 → IP 변경 → 다음 키워드로 넘어간다
          logFn(`로그인 화면 전환이 연속 ${LOGIN_REDIRECT_SKIP_STREAK}회 발생했습니다. 이 키워드는 건너뛰고 다음 키워드로 넘어갑니다.`);
          await this._resetProfileAfterFailure(setting, '실패 복구');
        } else if (isBrowserOrIpFailure(e)) {
          // [프로젝트 고유] 작업을 멈추지 않는다. 캐시 삭제 → IP 변경 → 다음 키워드로 넘어간다
          logFn(`${describeCrawlerFailure(e)} 이 키워드는 건너뛰고 다음 키워드로 넘어갑니다.`);
          await this._resetProfileAfterFailure(setting, '실패 복구');
        } else if (failureCode === 'PRODUCT_DESTINATION_UNSETTLED') {
          // 상품 페이지 이동 미완료는 그 상품 회차만 실패로 두고 작업은 이어 간다
          logFn('상품 페이지 이동이 완료되지 않아 이번 상품은 건너뛰고 다음으로 넘어갑니다.');
        } else {
          logFn('[상위로직에서 오류가 발생했지만 무시하고 계속 진행하겠습니다.]' + e.message);
        }
        // 한 회차로 센 일반 오류는 로그인 전환 연속을 끊는다
        loginRedirectStreak = 0;
        completedCount++;
      } finally {
        if (shouldStop()) return;
      }
    }

    // ── C랭크 카페 크롤링 ──
    if (crankList.length > 0) {
      const shuffledCrank = shuffle(crankList);
      const crankSettings = params.crankSettings ?? settings;
      logFn(`\n[C랭크 카페 크롤링] ${shuffledCrank.length}개 키워드를 실행합니다.\n`);

      for (let ci = 0; ci < shuffledCrank.length; ci++) {
        if (shouldStop()) return;
        const crankItem = shuffledCrank[ci];
        logFn(`\n[C랭크 ${ci + 1}/${shuffledCrank.length}] 키워드="${crankItem.keyword}", 카페="${crankItem.cafeName}", 제목="${crankItem.postTitle}"\n`);

        try {
          await this._crawlCafe(crankItem, crankSettings, naverAccounts, ci + 1, shouldStop);
        } catch (e: any) {
          await this.close().catch(() => {});
          if (e.message === 'CANCELLED' || e.message === 'VPN_CONNECTION_FAILED') throw e;
          logFn(`[C랭크 ${ci + 1}번째 오류] ${e.message}`);
        }
      }
    }

    logFn('\n[공통로직 실행]\n');
    // 상위로직이 한 번도 돌지 않은 사이클(C랭크 전용)에서는 여기서 페이지 유형을 정한다
    this.setPageType(setting);

    try {
      await this._startCommonExposureLogic(setting, naverAccounts, progressCount, shouldStop);
    } catch (e: any) {
      await this.close().catch(() => {});
      if (e.message === 'CANCELLED' || e.message === 'VPN_CONNECTION_FAILED') throw e;
      if (isBrowserOrIpFailure(e)) {
        // [프로젝트 고유] 작업을 멈추지 않는다. 캐시를 지우고 다음 사이클로 넘어간다
        logFn(`[공통로직] ${describeCrawlerFailure(e)} 공통로직을 건너뛰고 다음 사이클로 넘어갑니다.`);
        await this._resetProfileAfterFailure(setting, '실패 복구');
      } else {
        logFn('[공통로직에서 오류가 발생했지만 무시하고 계속 진행하겠습니다.]' + e.message);
      }
    } finally {
      if (shouldStop()) return;
    }
  }

  private async _openBrowser() {
    if (!this.setting || !this.chromePath) {
      crawlerUtil.log('세팅값이 없어서 브라우저를 열지 못했습니다.');
      return;
    }
    const result = await crawlerUtil.createBrowserAndPage(this.setting, this.chromePath);
    if (!result?.browser || !result?.page) {
      crawlerUtil.log('브라우저와 페이지 초기화에 실패했습니다.');
      throw new Error('NOT OPEN BROWSER');
    }
    this.browser = result.browser;
    this.page = result.page;
    this.page.on('dialog', (dialog) => {
      crawlerUtil.log('얼럿창이 닫혔습니다.');
      dialog.dismiss();
    });
  }

  private async _naverLogin(setting: Partial<Settings>, naverAccounts: NaverAccount[], progressCount: number, repeatCount = 0) {
    if (repeatCount >= naverAccounts?.length) return;

    crawlerUtil.log('유저에이전트 변경을 위해 브라우저를 재시작하겠습니다.');
    await this.close();
    const loginBrowserSet = await crawlerService.로그인브라우저갱신(setting as Settings, naverAccounts, progressCount, this.chromePath!, repeatCount);
    const { browser, page, naverId, naverPassword } = loginBrowserSet || {};
    if (!browser || !page) {
      crawlerUtil.log('로그인브라우저갱신 브라우저와 페이지 초기화에 실패했습니다.');
      return;
    }

    this.setting = setting;
    this.browser = browser;
    this.page = page;
    this.page.on('dialog', (dialog) => {
      crawlerUtil.log('얼럿창이 닫혔습니다.');
      dialog.dismiss();
    });

    const result = await crawlerService.네이버로그인(this.page, naverId!, naverPassword!);
    if (!result) {
      crawlerUtil.log('네이버 로그인에 실패했습니다. 다른 계정으로 재시도하겠습니다.');
      await this._naverLogin(setting, naverAccounts, progressCount, repeatCount + 1);
    }
  }

  private async _imitate(shouldStop: () => boolean) {
    if (!this.page) return crawlerUtil.log('페이지가 없습니다.');
    if (!this.setting) return crawlerUtil.log('설정값이 없습니다.');
    if (!this.browser) return;
    const isMobile = this.setting.pageType === 'pc' ? false : true;
    const url = isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN;
    await crawlerUtil.goto(this.page, url);

    await imitateService.closeLayerBanner({ page: this.page, closeButtonSelector: '.lst_btn_close' });
    await imitateService.closeModalBanner({ page: this.page, promotionSelector: '.lm_wrap', modalLayerSelector: '.layer_modal' });

    if (shouldStop()) throw new Error('CANCELLED');

    // 상위로직5: 랜덤 검색 2~3회 (검색 후 2~3초 머물고 뒤로)
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile, minWorkCount: 2, maxWorkCount: 3, minWaitTime: 2, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 상위로직6: 랜덤 메뉴 클릭 → 2~3초 → 끝까지 스크롤 → 4~8초 → 뒤로
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 4, maxWaitTimeAfterScroll: 8 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 상위로직8: 랜덤 검색 1회 (뒤로 가지 않음)
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile, minWorkCount: 1, maxWorkCount: 1, minWaitTime: 1, maxWaitTime: 2, isGoBack: false });
    if (shouldStop()) throw new Error('CANCELLED');

    // 상위로직8-1: 메인의 뉴스 타이틀 클릭
    await imitateService.clickNewsTitle(this.page, this.setting);
    if (shouldStop()) throw new Error('CANCELLED');

    // 상위로직9: 랜덤 뉴스 (끝까지 스크롤 후 8~15초)
    await imitateService.randomClickNews({ browser: this.browser, page: this.page, userMe: this.setting, setting: this.setting, minWaitTimeAfter: 8, maxWaitTimeAfter: 15 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 상위로직10: 랜덤 검색 1회
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile, minWorkCount: 1, maxWorkCount: 1, minWaitTime: 2, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 상위로직13: 랜덤 메뉴 클릭 → 1~3초 → 스크롤 → 1~3초 → 뒤로
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 1, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 1, maxWaitTimeAfterScroll: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 설정에서 "쇼핑랜덤서핑 = 추가함" 일 때만. 상품을 찾으러 가기 직전에 쇼핑을 몇 번 둘러본다.
    await imitateService.searchRandomShopping({ browser: this.browser, page: this.page, setting: this.setting, isMobile });
  }

  /**
   * 키워드 규칙에 따라 검색어를 조합한다.
   *
   * 쉼표로 구분된 형태 "필수어, 후보1, 후보2, ..., N" 을 받아
   * 필수어 + 후보 중 랜덤 (N-1)개를 뽑아 섞은 뒤 공백으로 이어붙인다.
   * 맨 뒤 숫자(N)가 없으면 모든 토큰을 공백으로 잇기만 한다.
   * 쉼표가 없으면 원본 그대로 쓴다.
   */
  private getParsedKeyword(rawKeyword: string): string {
    const trimmed = rawKeyword?.trim() || '';
    if (!trimmed.includes(',')) return trimmed;

    const tokens = trimmed.split(',').map((t) => t.trim()).filter(Boolean);
    if (tokens.length <= 1) return tokens[0] ?? trimmed;

    const count = Number(tokens[tokens.length - 1]);
    const hasCount = Number.isInteger(count) && count > 0;
    if (!hasCount) return tokens.join(' ');

    const requiredKeyword = tokens[0];
    if (count <= 1) return requiredKeyword;

    const candidates = tokens.slice(1, -1);
    const selected = shuffle(candidates).slice(0, Math.min(count - 1, candidates.length));
    const result = shuffle([requiredKeyword, ...selected]).join(' ');

    crawlerUtil.log(`검색어 섞기 완료: "${rawKeyword}" -> "${result}"`);
    return result;
  }

  private async _crawl(knowledge: Knowledge, settings: Partial<Settings>, searchContext: SearchContext, shouldStop: () => boolean) {
    if (!this.page || !this.browser) return false;

    const mode = knowledge.mode ?? 'shopping';

    if (mode === 'blog') {
      return this._crawlBlog(knowledge, settings, searchContext, shouldStop);
    }

    return this._crawlShopping(knowledge, settings, searchContext, shouldStop);
  }

  /** 로그인 전환 재시도에서도 같은 검색어를 쓰도록, 처음 만든 검색어를 보관해 두고 꺼내 쓴다. */
  private _resolveSearchKeyword(knowledge: Knowledge, settings: Partial<Settings>, searchContext: SearchContext): string {
    if (searchContext.keyword === undefined) {
      searchContext.keyword =
        (settings as any).keywordShuffleControlRole === 'Y' ? this.getParsedKeyword(knowledge.keyword) : knowledge.keyword;
    }
    return searchContext.keyword;
  }

  /** [프로젝트 고유] 끝까지 찾지 못한 키워드를 서버에 알린다(실패 키워드 목록 + 순위밖 기록). */
  private _reportNotFound(knowledge: Knowledge, failed: FailedSearchInfo) {
    try {
      this.onFailedKeyword?.({
        knowledgeId: knowledge.id,
        keyword: knowledge.keyword,
        itemName: knowledge.itemName,
        purchaseName: knowledge.purchaseName,
        groupName: knowledge.groupName,
        pagesScanned: failed.pagesScanned,
        reason: failed.reason,
      });
    } catch (e) {
      console.error('[crawler] onFailedKeyword 콜백 오류:', e);
    }
    try {
      this.onRankFound?.({
        keyword: knowledge.keyword,
        itemName: knowledge.itemName,
        purchaseName: knowledge.purchaseName,
        groupName: knowledge.groupName,
        pageNumber: 0,
        rankPosition: 0,
        found: false,
        mode: knowledge.mode === 'blog' ? 'blog' : 'shopping',
      });
    } catch (e) {
      console.error('[crawler] onRankFound(순위밖) 콜백 오류:', e);
    }
  }

  /** [프로젝트 고유] 찾은 상품의 페이지/순위를 서버에 알린다. 이 기록 1건이 클릭 1회로 집계된다. */
  private _reportRank(knowledge: Knowledge, rankInfo: RankInfo) {
    try {
      this.onRankFound?.({
        keyword: knowledge.keyword,
        itemName: knowledge.itemName,
        purchaseName: knowledge.purchaseName,
        groupName: knowledge.groupName,
        pageNumber: rankInfo.pageNumber,
        rankPosition: rankInfo.rankPosition,
        rankAbsolute: rankInfo.rankAbsolute,
        mode: knowledge.mode === 'blog' ? 'blog' : 'shopping',
      });
    } catch (e) {
      console.error('[crawler] onRankFound 콜백 오류:', e);
    }
  }

  private async _findShoppingItem(
    knowledge: Knowledge, settings: Partial<Settings>, searchContext: SearchContext,
  ): Promise<FindPagesResult | null> {
    if (!this.page || !this.browser) {
      crawlerUtil.log('페이지가 없습니다.');
      return null;
    }
    if (!this.setting) {
      crawlerUtil.log('설정이 없습니다.');
      return null;
    }

    const keyword = this._resolveSearchKeyword(knowledge, settings, searchContext);
    const sellerNumber = getSellerNumber(knowledge.purchaseName);

    crawlerUtil.log(`"${keyword}"키워드로 검색하여 상품번호: "${knowledge.itemName}"${sellerNumber ? ', 판매처명: ' + sellerNumber : ''}을 찾겠습니다.`);

    return knowledgeService.findPages(this.browser, this.page, settings, this.setting, keyword, knowledge.itemName, sellerNumber);
  }

  private async _crawlShopping(knowledge: Knowledge, settings: Partial<Settings>, searchContext: SearchContext, shouldStop: () => boolean) {
    if (!this.page || !this.browser) return false;
    if (shouldStop()) throw new Error('CANCELLED');

    const result = await this._findShoppingItem(knowledge, settings, searchContext);
    if (!result) return false;

    const { shoppingResultPage, shoppingDetailPage, purchaseDetailPage, totalShoppingDetailPage } = result;
    this.shoppingResultPage = shoppingResultPage;
    this.shoppingDetailPage = shoppingDetailPage;
    this.purchaseDetailPage = purchaseDetailPage;
    this.totalShoppingDetailPage = totalShoppingDetailPage;

    if (this.shoppingResultPage) crawlerUtil.fileLog(`쇼핑 검색 결과페이지: ${this.shoppingResultPage.url()}`);
    if (this.shoppingDetailPage) crawlerUtil.fileLog(`쇼핑 상세페이지: ${this.shoppingDetailPage.url()}`);
    if (this.purchaseDetailPage) crawlerUtil.fileLog(`판매처 상세페이지: ${this.purchaseDetailPage.url()}`);

    // [프로젝트 고유] 순위/실패 보고
    if (result.failed) this._reportNotFound(knowledge, result.failed);
    if (result.rankInfo) this._reportRank(knowledge, result.rankInfo);

    if (shouldStop()) throw new Error('CANCELLED');

    if (!purchaseDetailPage) {
      crawlerUtil.log('[주의] 타겟 상품 상세 페이지를 열지 못해서 랭킹 로직을 실행하지 못했습니다.');
      return false;
    }

    const purchaseUrl = purchaseDetailPage.url();
    const isMobile = purchaseUrl.includes('m.brand') || purchaseUrl.includes('m.smartstore') ? true : false;

    // [프로젝트 고유] 체류시간 설정이 비어 있으면 기본값을 쓴다
    const logicParams = {
      page: purchaseDetailPage,
      url: purchaseUrl,
      setting: settings,
      isTestMode: this.setting?.testMode === 'Y',
      isMobile,
      minWaitTime1: Number(settings.minWaitTime1) || 10,
      maxWaitTime1: Number(settings.maxWaitTime1) || 30,
      minWaitTime2: Number(settings.minWaitTime2) || 180,
      maxWaitTime2: Number(settings.maxWaitTime2) || 250,
    };

    const dwell = async () => {
      if (settings.logicType === 'clean') {
        await knowledgeService.클린로직(logicParams);
      }
      if (settings.logicType === 'detail') {
        await crawlerUtil.scrollRandom(purchaseDetailPage);
        await knowledgeService.정밀로직(logicParams);
      }
      if (settings.logicType === 'hidden') {
        await knowledgeService.히든로직({ ...logicParams, browser: this.browser!, keyword: knowledge.keyword });
      }
    };

    if (shoppingDetailPage) {
      crawlerUtil.log('\n*** [상품랭킹 상승 로직] CASE 1. 하나의 상품을 여러 업체에서 판매 ***\n');
      await dwell();

      if (isMobile) {
        crawlerUtil.log('\n순서대로 페이지를 닫겠습니다.\n');
        this.tabsClosedInCrawl = true;
        await purchaseDetailPage.close();
        await shoppingDetailPage.bringToFront();
        await crawlerUtil.waitRandom(shoppingDetailPage, 1, 2);
        await shoppingDetailPage.close();
        await shoppingResultPage?.bringToFront();
        if (shoppingResultPage) await crawlerUtil.waitRandom(shoppingResultPage, 1, 2);
        await shoppingResultPage?.close();
        if (totalShoppingDetailPage) {
          await totalShoppingDetailPage.bringToFront();
          await crawlerUtil.waitRandom(totalShoppingDetailPage, 1, 2);
          await totalShoppingDetailPage.close();
        }
      }
      return true;
    }

    if (shoppingResultPage) {
      crawlerUtil.log('\n*** [상품랭킹 상승 로직] CASE 2. 하나의 상품을 하나의 업체에서 판매 ***\n');
      await dwell();

      if (isMobile) {
        this.tabsClosedInCrawl = true;
        await purchaseDetailPage.bringToFront();
        await crawlerUtil.waitRandom(purchaseDetailPage, 1, 2);
        await purchaseDetailPage.close();
        await shoppingResultPage.bringToFront();
        await crawlerUtil.waitRandom(shoppingResultPage, 1, 2);
        await shoppingResultPage.close();
      }
      return true;
    }

    return false;
  }

  private async _crawlBlog(knowledge: Knowledge, settings: Partial<Settings>, searchContext: SearchContext, shouldStop: () => boolean) {
    if (!this.page || !this.browser) return false;

    const siteUrl = knowledge.siteUrl || knowledge.itemName;
    const keyword = this._resolveSearchKeyword(knowledge, settings, searchContext);

    crawlerUtil.log(`"${keyword}"키워드로 검색하여 URL 또는 제목에 "${siteUrl}"가 포함된 사이트를 찾겠습니다.`);

    if (shouldStop()) throw new Error('CANCELLED');

    const result = await blogService.findBlog(this.browser, this.page, settings, keyword, siteUrl);

    if (result.failed) {
      // 실패 키워드 목록 + "못 찾음" 기록(순위 추적 리포트의 미발견 표시)에 함께 남긴다.
      this._reportNotFound(knowledge, result.failed);
      return false;
    }

    this.postPage = result.postPage ?? undefined;
    if (!this.postPage) {
      crawlerUtil.log(`키워드: "${keyword}", 사이트: "${siteUrl}"에 해당하는 포스트를 찾지 못했습니다.`);
      return false;
    }

    // 글을 찾아 열었으면 순위를 서버에 알린다. 이 기록 1건이 클릭 1회로 집계된다(쇼핑과 같은 방식).
    if (result.rankInfo) this._reportRank(knowledge, result.rankInfo);

    if (shouldStop()) throw new Error('CANCELLED');

    const minW1 = Number(settings.minWaitTime1) || 10;
    const maxW1 = Number(settings.maxWaitTime1) || 30;
    const minW2 = Number(settings.minWaitTime2) || 180;
    const maxW2 = Number(settings.maxWaitTime2) || 250;

    crawlerUtil.log('\n*** [블로그 랭킹 상승 로직] ***');
    crawlerUtil.log(`설정값 — 1차 반영: ${minW1}~${maxW1}초, 2차 반영: ${minW2}~${maxW2}초\n`);

    const blogRankParams = {
      page: this.postPage,
      setting: settings,
      isTestMode: settings.testMode === 'Y',
      minWaitTime1: minW1,
      maxWaitTime1: maxW1,
      minWaitTime2: minW2,
      maxWaitTime2: maxW2,
      keyword: knowledge.keyword,
    };

    if (settings.logicType === 'detail') {
      await blogRankService.정밀로직(blogRankParams);
    } else {
      await blogRankService.클린로직(blogRankParams);
    }

    return true;
  }

  private async _startTopExposureLogic(
    setting: Partial<Settings>, knowledge: Knowledge,
    naverAccounts: NaverAccount[], progressCount: number,
    searchContext: SearchContext,
    shouldStop: () => boolean,
  ) {
    this.setting = setting;
    this.tabsClosedInCrawl = false;
    crawlerService.init(setting as Settings);
    await this.validateUsbTethering(setting);

    try {
      await crawlerService.changeIpAndMacAddress({ setting, userMe: setting });
      if (shouldStop()) throw new Error('CANCELLED');

      await this._openBrowser();
      if (shouldStop()) throw new Error('CANCELLED');

      // [프로젝트 고유] 등록된 네이버 계정이 없으면 로그인 단계를 건너뛴다
      if (setting.naverLoginType !== 'no' && naverAccounts.length > 0) {
        await this._naverLogin(setting, naverAccounts, progressCount);
      }
      if (shouldStop()) throw new Error('CANCELLED');

      await this._imitate(shouldStop);
    } catch (e: any) {
      // [프로젝트 고유 중단 신호] 사용자 정지 / VPN 연결 실패
      if (e.message === 'CANCELLED' || e.message === 'VPN_CONNECTION_FAILED') throw e;
      crawlerUtil.log('랜덤 서핑 과정에서 오류가 발생했습니다. ' + e.message);
      if (e.message === 'NOT OPEN BROWSER' || e.message === 'IP CHANGE FAIL') throw e;
      crawlerUtil.log('랜덤 서핑 과정에서의 오류를 무시하고 계속 진행하겠습니다.');
    } finally {
      if (shouldStop()) return;
    }

    try {
      await this._crawl(knowledge, setting, searchContext, shouldStop);
    } catch (e: any) {
      if (e.message === 'CANCELLED') throw e;
      crawlerUtil.log('크롤링 도중 에러 발생' + e.message);
      // [프로젝트 고유] 마지막 페이지까지 넘겼는데도 못 찾은 경우에만 실패 키워드로 알린다
      if (e.failedSearchInfo) this._reportNotFound(knowledge, e.failedSearchInfo as FailedSearchInfo);
      // 상품 페이지 도착 실패(로그인 화면 전환 등)는 바깥에서 재시도할지 건너뛸지 판단한다
      if (isProductDestinationFailure(e)) throw e;
    } finally {
      if (shouldStop()) return;
    }

    // [프로젝트 고유] 블로그 모드: 포스트 페이지 정리
    if (this.postPage) {
      crawlerUtil.log('사이트 페이지를 닫겠습니다.');
      await this.postPage.bringToFront().catch(() => {});
      await crawlerUtil.autoScroll(this.postPage, '', 200, 200, 3000).catch(() => {});
      await crawlerUtil.waitRandom(this.postPage, 2, 4).catch(() => {});
      await this.postPage.close().catch(() => {});
      this.postPage = undefined;
    }

    // 모바일 상품 페이지는 체류 직후 탭을 이미 순서대로 닫았다. 그 회차는 여기서 끝낸다.
    if (this.tabsClosedInCrawl) {
      await this.close();
      return;
    }

    if (!this.purchaseDetailPage) {
      crawlerUtil.log('타겟상품페이지가 없습니다.');
    } else {
      crawlerUtil.log('타겟상품페이지를 닫겠습니다.');
      await this.purchaseDetailPage.bringToFront();
      await this.purchaseDetailPage.close();
    }

    if (!this.shoppingDetailPage) {
      crawlerUtil.log('판매처페이지가 없습니다.');
    } else {
      crawlerUtil.log('판매처페이지를 닫겠습니다.');
      await this.shoppingDetailPage.bringToFront();
      await crawlerUtil.autoScroll(this.shoppingDetailPage, '', 200, 200, 3000);
      await crawlerUtil.waitRandom(this.shoppingDetailPage, 5, 10);
      await this.shoppingDetailPage.close();
    }

    if (!this.shoppingResultPage) {
      crawlerUtil.log('쇼핑검색결과페이지가 없습니다.');
    } else {
      crawlerUtil.log('쇼핑검색결과페이지를 닫겠습니다.');
      await this.shoppingResultPage.bringToFront();
      await crawlerUtil.autoScroll(this.shoppingResultPage, '', 200, 200, 3000);
      await crawlerUtil.waitRandom(this.shoppingResultPage, 5, 10);
      await this.shoppingResultPage.close();
    }

    if (shouldStop()) return;

    if (this.page) {
      await this.page.bringToFront();
      await crawlerUtil.autoScroll(this.page);
      await crawlerUtil.waitRandom(this.page, 5, 10);
      await crawlerService.removeCookie(this.page, this.setting);
    }
    await this.close();
  }

  private async _startCommonExposureLogic(
    setting: Partial<Settings>,
    naverAccounts: NaverAccount[], progressCount: number,
    shouldStop: () => boolean,
  ) {
    this.setting = setting;
    crawlerService.init(setting as Settings);
    await this.validateUsbTethering(setting);

    await crawlerService.changeIpAndMacAddress({ setting, userMe: setting });
    if (shouldStop()) throw new Error('CANCELLED');

    await this._openBrowser();
    if (shouldStop()) throw new Error('CANCELLED');

    if (setting.naverLoginType !== 'no' && naverAccounts.length > 0) {
      await this._naverLogin(setting, naverAccounts, progressCount);
    }
    if (shouldStop()) throw new Error('CANCELLED');

    await this._imitateByCommon(shouldStop);
    if (this.page) await crawlerService.removeCookie(this.page, this.setting);
    await this.close();
  }

  private async _imitateByCommon(shouldStop: () => boolean) {
    if (!this.page || !this.setting || !this.browser) return;
    const isMobile = this.setting.pageType === 'mobile';
    const url = isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN;
    const isTest = this.setting.testMode === 'Y';

    // 1. goto naver main
    await crawlerUtil.goto(this.page, url);
    // 2. closeModalBanner
    await imitateService.closeModalBanner({ page: this.page, promotionSelector: '.lm_wrap', modalLayerSelector: '.layer_modal' });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직5
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 1, maxWorkCount: 3, minWaitTime: 1, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직7
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 4, maxWaitTimeAfterScroll: 8 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직6
    await imitateService.randomClickNews({ browser: this.browser, page: this.page, userMe: this.setting, setting: this.setting, minWaitTimeAfter: 8, maxWaitTimeAfter: 15 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직8
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 1, maxWorkCount: 2, minWaitTime: 1, maxWaitTime: 2 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직9
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 3, maxWaitTimeAfterScroll: 8 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직11
    await crawlerUtil.waitRandom(this.page, 1, 3);
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직12
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 1, maxWorkCount: 1, minWaitTime: 1, maxWaitTime: 2 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직13
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 2, maxWaitTimeAfterScroll: 4 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직15
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 1, maxWorkCount: 1, minWaitTime: 2, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직16
    await imitateService.randomClickMenu({ page: this.page, setting: this.setting, minWaitTime: 1, maxWaitTime: 2 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직17/18
    await imitateService.randomClickNews({ browser: this.browser, page: this.page, userMe: this.setting, setting: this.setting, minWaitTimeBefore: 2, maxWaitTimeBefore: 3, minWaitTimeAfter: isTest ? 1 : 20, maxWaitTimeAfter: isTest ? 2 : 40 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직19
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 2, maxWaitTimeAfterScroll: 4 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직21
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 2, maxWaitTimeAfterScroll: 4 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직23
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 3, maxWorkCount: 3, minWaitTime: 1, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직25
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 2, maxWaitTimeAfterScroll: 4 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직26
    await crawlerUtil.waitRandom(this.page, 1, 3);
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직27
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 1, maxWorkCount: 1, minWaitTime: 1, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직29
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 1, maxWorkCount: 1, minWaitTime: 1, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직30
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 2, maxWaitTimeAfterScroll: 4 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직32
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 1, maxWorkCount: 1, minWaitTime: 2, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직33
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 2, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 2, maxWaitTimeAfterScroll: 4 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직34
    await crawlerUtil.waitRandom(this.page, 1, 3);
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직35
    await imitateService.randomClickNews({ browser: this.browser, page: this.page, userMe: this.setting, setting: this.setting, minWaitTimeAfter: 8, maxWaitTimeAfter: 15 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직37
    await imitateService.randomSearch({ browser: this.browser, page: this.page, isMobile: !!isMobile, minWorkCount: 1, maxWorkCount: 1, minWaitTime: 1, maxWaitTime: 3 });
    if (shouldStop()) throw new Error('CANCELLED');

    // 공통로직38
    await imitateService.randomClickMenuWithScroll({ page: this.page, setting: this.setting, minWaitTimeBeforeScroll: 1, maxWaitTimeBeforeScroll: 3, minWaitTimeAfterScroll: 1, maxWaitTimeAfterScroll: 3 });
  }

  private async _crawlCafe(
    crankItem: CRankKnowledge,
    settings: Partial<Settings>,
    naverAccounts: NaverAccount[],
    progressCount: number,
    shouldStop: () => boolean,
  ) {
    this.setting = settings;
    crawlerService.init(settings as Settings);

    try {
      await crawlerService.changeIpAndMacAddress({ setting: settings, userMe: settings });
      if (shouldStop()) throw new Error('CANCELLED');

      await this._openBrowser();
      if (shouldStop()) throw new Error('CANCELLED');

      if (settings.naverLoginType !== 'no' && naverAccounts.length > 0) {
        await this._naverLogin(settings, naverAccounts, progressCount);
      }
      if (shouldStop()) throw new Error('CANCELLED');

      await this._imitate(shouldStop);
    } catch (e: any) {
      if (e.message === 'CANCELLED' || e.message === 'NOT OPEN BROWSER' || e.message === 'IP CHANGE FAIL' || e.message === 'VPN_CONNECTION_FAILED') throw e;
      crawlerUtil.log('C랭크 랜덤 서핑 오류 (무시): ' + e.message);
    }

    if (shouldStop()) { await this.close(); return; }
    if (!this.page || !this.browser) { await this.close(); return; }

    const maxRank = Number(settings.maxCafeRank) || 100;
    const cafeInternalClicks = Number(settings.cafeInternalClicks) || 3;

    try {
      const result = await cafeService.findCafePost(
        this.browser, this.page, settings,
        crankItem.keyword, crankItem.cafeName, crankItem.postTitle, maxRank,
      );

      this.onCRankReport?.({
        keyword: crankItem.keyword,
        cafeName: crankItem.cafeName,
        postTitle: crankItem.postTitle,
        groupName: crankItem.groupName,
        rankPosition: result.rankPosition,
        found: result.found,
      });

      if (!result.found) {
        this.onCRankFailed?.({
          crankKnowledgeId: crankItem.id,
          keyword: crankItem.keyword,
          cafeName: crankItem.cafeName,
          postTitle: crankItem.postTitle,
        });
      }

      if (result.found && result.postPage) {
        await cafeService.dwellInCafe(result.postPage, settings, cafeInternalClicks);
        if (result.postPage !== this.page) {
          await result.postPage.close().catch(() => {});
        }
      }
    } catch (e: any) {
      if (e.message === 'CANCELLED') throw e;
      crawlerUtil.log('C랭크 크롤링 오류: ' + e.message);
    }

    if (this.page) await crawlerService.removeCookie(this.page, this.setting);
    await this.close();
  }

  async close() {
    try {
      crawlerUtil.log('모든 페이지를 닫겠습니다.');
      const pages = await this.browser?.pages().catch(() => []);
      if (pages) {
        for (const p of pages) {
          await p.close().catch(() => {});
        }
      }

      const browserProcess = this.browser?.process();
      await this.browser?.close().catch(console.error);
      try { this.browser?.disconnect(); } catch { /* ignore */ }

      if (browserProcess && !browserProcess.killed) {
        await crawlerUtil.delay(2000);
        if (!browserProcess.killed) {
          try { browserProcess.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
    } catch (e) {
      console.error(e);
    } finally {
      this.page = undefined;
      this.postPage = undefined;
      this.shoppingDetailPage = undefined;
      this.shoppingResultPage = undefined;
      this.purchaseDetailPage = undefined;
      this.totalShoppingDetailPage = undefined;
      this.browser = undefined;
      await crawlerUtil.delay(5000);
      crawlerUtil.log('모든 페이지를 닫았습니다. 다음 사이클을 준비합니다.');
    }
  }
}

export const crawlerController = new CrawlerController();
