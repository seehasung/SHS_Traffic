import type { Browser, Page, ElementHandle } from 'puppeteer-core';
import { isEmpty, random, sample, shuffle } from 'lodash';
import { DEFAULT_MAX_PAGES, DEFAULT_PLUS_MAX_SCROLL } from '@shared/types';
import { crawlerUtil } from '../utils/crawlerUtil';
import { NAVER_URL } from '../constants/urls';
import { imitateService } from './imitateService';
import {
  isNaverProductLoginRedirect,
  isProductDestinationFailure,
  rethrowProductDestinationFailure,
  validateProductDestination,
  validateProductDestinationAfterNavigation,
} from './productDestination';
import { findShoppingEntryElement } from './shoppingEntry';
import { getProductDestinationTargetToken, runWithProductDestinationTrace } from './productDestinationTrace';
import { selectRandomProductOptions } from './productOptionService';

export interface RankInfo {
  pageNumber: number;
  /** 그 페이지 안에서 몇 번째인지. */
  rankPosition: number;
  /** 광고를 빼고 첫 페이지부터 이어 센 전체 순위. 셀 수 없었거나 블로그면 없다. */
  rankAbsolute?: number;
}

export interface FailedSearchInfo {
  pagesScanned: number;
  reason: string;
}

export interface FindPagesResult {
  shoppingResultPage?: Page;
  shoppingDetailPage?: Page;
  purchaseDetailPage?: Page;
  totalShoppingDetailPage?: Page;
  /** 끝까지 찾지 못했을 때만 채워진다. 실패 키워드 보고(자동 OFF)에 쓰인다. */
  failed?: FailedSearchInfo;
  /** 상품을 찾았을 때의 순위. 순위 보고에 쓰인다. */
  rankInfo?: RankInfo;
}

/**
 * 지금 화면에 깔린 상품 목록의 요약.
 *
 * 맨 앞만 보면 뒤에 상품이 덧붙는 방식으로 바뀔 때 눈치채지 못한다.
 * 개수와 앞뒤를 함께 보면 어느 쪽으로 바뀌든 알 수 있다.
 */
interface ListSnapshot {
  /** 광고를 뺀 상품 칸 수. */
  count: number;
  firstIds: string;
  lastIds: string;
  /** 왜 그렇게 읽혔는지 알려주는 짧은 설명. 비교에는 쓰지 않고 로그에만 쓴다. */
  note: string;
}

/** 페이지가 실제로 넘어갔는지 비교할 때 쓰는 값. */
interface PageTurnState {
  pagingIndex: number | null;
  activePage: number | null;
  list: ListSnapshot;
}

interface FindTargetResult {
  /** 이 목록에서 광고를 뺀 타겟의 자리(1부터). 못 찾았으면 없음. */
  adExcludedIndex?: number;
  /** 이 목록의 광고가 아닌 상품 수. 다음 페이지로 넘어갈 때 누적에 쓴다. */
  nonAdCount?: number;
  /** 이 목록에서 광고로 걸러낸 상품 수. 판정이 맞는지 로그로 확인하는 용도. */
  adCount?: number;
  itemLinkElement?: ElementHandle<Element> | null;
  itemElement?: ElementHandle<Element>;
  itemTotalCount?: number;
  itemIndex?: number;
  rankPosition?: number;
}

interface DwellParams {
  page: Page;
  url: string;
  setting: any;
  isTestMode: boolean;
  isMobile: boolean;
  minWaitTime1: number;
  maxWaitTime1: number;
  minWaitTime2: number;
  maxWaitTime2: number;
}

/**
 * 광고 상품을 눌러도 되는지. 설정을 비워 뒀으면 "누르지 않음"이다.
 * (설정 화면의 기본 표시와 반드시 같아야 한다)
 */
const isIncludeAds = (setting: any): boolean => (setting?.isIncludeAds ?? 'N') === 'Y';

/**
 * 다음 페이지로 가는 요소 후보. 앞에서부터 먼저 찾아지는 것을 쓴다.
 *
 * PC 번호 링크에는 data-shp-contents-type="pageNo" 와 갈 페이지 번호가 그대로 박혀 있다.
 * 클래스 이름은 네이버가 수시로 바꾸지만 이 속성은 그대로라서 번호를 콕 집어 누른다.
 * 단, 이전·다음 버튼도 같은 속성을 쓰면서 "지금 보고 있는" 페이지 번호를 달고 있다.
 * 2페이지에 있으면 이전·다음 둘 다 2번이라 그냥 찾으면 엉뚱한 버튼을 누르게 되므로 빼 준다.
 * 현재 페이지는 링크가 아니라 span 이므로 옆 번호를 누르는 방식도 남겨 둔다.
 * PC 는 번호 10개짜리 창이 밀리면서 현재 페이지를 늘 5번째에 두므로(6페이지면 2~11)
 * 오른쪽 번호가 떨어지지 않는다. 결과가 짧아 마지막 페이지에 닿았을 때만 옆 번호가 없다.
 * 그때는 "다음"(모바일은 "다음리스트") 버튼으로 넘어가되, 비활성 버튼은 제외해서
 * 더 갈 곳이 없으면 아무것도 찾지 못하게 한다.
 */
/** 번호 링크 하나를 콕 집는 셀렉터. 이전·다음 버튼은 같은 번호를 달고 있어 제외한다. */
const pageNumberSelector = (pageNumber: number): string =>
  `a[data-shp-contents-type="pageNo"][data-shp-contents-id="${pageNumber}"]` +
  ':not([class*=pagination_prev]):not([class*=pagination_next])';

const getNextPageSelectors = (isPc: boolean, nextPageNumber: number): string[] =>
  isPc
    ? [
        pageNumberSelector(nextPageNumber),
        '[class*="pagination_btn_page"].active + a[class*="pagination_btn_page"]',
        'a[class*="pagination_next"]:not([class*="disabled"])',
      ]
    : [
        '*[class*=paginator] a[class*=paginator_active] + a',
        '*[class*=paginator] button[class*=paginator_btn_next]:not([class*=paginator_disabled])',
      ];

/**
 * 링크 요소에서 상품번호를 꺼낸다. (브라우저 안에서 실행되므로 바깥 변수를 쓰면 안 된다)
 * data-i → data-nclick 의 i:숫자 → data-shp-contents-id 순으로 읽고, 뒤에 읽은 값이 앞의 값을 덮어쓴다.
 */
const extractProductNumberByHtmlElement = (htmlElement: Element): string => {
  let number = '';
  const dataI = htmlElement.getAttribute('data-i');
  if (dataI) {
    const matches = dataI.match(/\d+/g);
    if (matches) number = matches[0];
  }
  const dataNClick = htmlElement.getAttribute('data-nclick');
  if (dataNClick) {
    const matches = dataNClick.match(/i:(\d+)/);
    if (matches && matches[1]) number = matches[1];
  }
  const dataContentId = htmlElement.getAttribute('data-shp-contents-id');
  if (dataContentId) {
    const matches = dataContentId.match(/\d+/g);
    if (matches) number = matches[0];
  }
  return number;
};

/**
 * 쇼핑 검색창이 그려지기를 기다리는 한도.
 *
 * 결과 화면이라면 검색창은 반드시 있는 것이라, 느린 회선에서도 뜰 때까지 기다리는 편이 낫다.
 * 중간에 창이 닫히거나 로그인 화면으로 넘어가면 이 시간을 다 쓰지 않고 바로 그만둔다.
 */
const SEARCH_BOX_WAIT_MS = 60000;

class KnowledgeService {
  /** 상품 페이지를 연 뒤 실제로 그 상품에 도착했는지 확인한다. */
  private async getProductDestination<T extends Page | undefined>(page: T): Promise<T> {
    const targetToken = getProductDestinationTargetToken(page);
    return runWithProductDestinationTrace(
      targetToken,
      (message) => crawlerUtil.fileLog(message),
      () =>
        validateProductDestinationAfterNavigation(
          page,
          async (destinationPage) => {
            await crawlerUtil.waitTillHTMLRendered(destinationPage);
          },
          { log: (message) => crawlerUtil.log(message) },
        ),
    );
  }

  // 상품을 누르기 전(통합 검색·쇼핑 목록)에 로그인 화면으로 넘어가도 상품 클릭 뒤와 같은
  // 로그인 전환 실패로 올려 같은 상품 재시도 경로를 태운다
  private async assertNotLoginRedirectBeforeProductClick(page: Page | undefined, stage: string) {
    if (!page || !isNaverProductLoginRedirect(page.url())) return;
    crawlerUtil.fileLog(`[로그인 전환 감지] ${JSON.stringify({ stage, url: page.url() })}`);
    await validateProductDestination(page);
  }

  // ──────────────── 검색 ────────────────

  private async _searchKeyword(page: Page, keyword: string, setting: any) {
    const isMobile = setting.pageType === 'mobile';
    crawlerUtil.log(`"${keyword}" 검색`);

    if (isMobile) {
      await imitateService.searchOnMobileMain(page, keyword, 100);
    } else {
      await page.type('input[name="query"]', keyword, { delay: 100 });
      await page.keyboard.press('Enter');
    }
  }

  /** 쇼핑(가격비교·플러스스토어) 화면 안의 검색창에서 다시 검색한다. */
  /**
   * 주소가 그 키워드의 쇼핑 검색 결과 화면인지. 쇼핑 홈(/home)은 결과 화면이 아니다.
   *
   * 키워드까지 맞춰 보는 이유가 있다. 가격비교2·+스토어는 "네이버 가격비교" 결과 화면으로 들어와서
   * 거기서 타겟 키워드를 다시 검색한다. 주소에 query 가 있는지만 보면 들어오자마자 통과해 버려서,
   * 재검색이 실제로 됐는지 알 수 없다.
   */
  private _isShoppingSearchResultUrl(url: string | undefined, keyword?: string): boolean {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      if (!/(^|\.)shopping\.naver\.com$/.test(parsed.hostname)) return false;
      if (!parsed.pathname.includes('/search')) return false;
      const query = parsed.searchParams.get('query');
      if (!query) return false;
      return !keyword || query.trim() === keyword.trim();
    } catch {
      return false;
    }
  }

  /**
   * 요소가 나타날 때까지 기다린다. 끝내 없으면 null 이고 예외는 던지지 않는다.
   *
   * 화면이 다 그려지기 전에는 셀렉터가 빗나가므로 넉넉히 기다린다. 다만 그사이 창이 닫혔거나
   * 로그인 화면으로 넘어갔다면 더 기다려 봐야 소용없으니 바로 그만둔다.
   */
  private async _waitForElement(page: Page, selector: string, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (page.isClosed() || isNaverProductLoginRedirect(page.url())) return null;
      const found = await page.$(selector).catch(() => null);
      if (found) return found;
      await crawlerUtil.delay(500);
    }
    return null;
  }

  /**
   * 링크를 눌러 같은 탭에서 이동한다.
   *
   * 이동이 끝내 안 와도 새로고침은 하지 않는다. 쇼핑 화면 새로고침이야말로 네이버가 로그인 화면으로
   * 돌려세우는 동작이라, 멈춘 채로 다음 단계가 판단하게 두는 편이 낫다.
   */
  private async _clickAndWaitNavigation(page: Page, element: ElementHandle<Element>, timeoutMs = 30000) {
    await element.evaluate((el: any) => el?.setAttribute('target', '_self')).catch(() => {});
    await Promise.all([
      element.click(),
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: timeoutMs }),
    ]).catch((e: any) => crawlerUtil.log(`링크를 누른 뒤 이동을 기다리다 멈췄습니다: ${e?.message ?? e}`));
    await crawlerUtil.waitTillHTMLRendered(page).catch(() => {});
  }

  /**
   * 쇼핑 검색 결과 화면 위쪽의 "N+스토어 검색결과 전환" 을 눌러 +스토어 결과로 넘어간다.
   *
   * +스토어도 가격비교 화면으로 들어온 뒤 여기를 거친다. 주소를 직접 치고 들어가면 쇼핑 접속이
   * 일시 제한되므로, 화면에 놓인 이 링크를 누르는 것이 유일한 길이다.
   */
  private async _switchToPlusStoreSearch(page: Page): Promise<void> {
    const selector =
      'a[class*=_gnbContent_link_search],a[href*="search.shopping.naver.com/ns/search?query="]';
    const link = await this._waitForElement(page, selector, 10000);
    if (!link) {
      crawlerUtil.log('플러스스토어 전환 링크를 찾지 못했습니다. 지금 화면 그대로 진행하겠습니다.');
      return;
    }

    await link.evaluate((el: any) => el.scrollIntoView({ block: 'center' })).catch(() => {});
    await crawlerUtil.delay(500);
    await this._clickAndWaitNavigation(page, link);
    crawlerUtil.log(`플러스스토어 검색결과로 넘어왔습니다. (현재: ${page.url()})`);
  }

  /**
   * 엔터를 보낸 뒤 그 키워드의 결과 주소가 될 때까지 기다린다. 끝내 안 되면 false.
   *
   * 로그인 화면으로 넘어갔으면 더 기다릴 것이 없으니 바로 끝낸다.
   */
  private async _waitForSearchResultUrl(page: Page, keyword: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (page.isClosed()) return false;
      const url = page.url();
      if (this._isShoppingSearchResultUrl(url, keyword)) return true;
      if (isNaverProductLoginRedirect(url)) return false;
      await crawlerUtil.delay(500);
    }
    return false;
  }

  /** 지금 초점이 글자를 칠 수 있는 칸에 가 있는지. */
  private async _hasTypingFocus(page: Page): Promise<boolean> {
    return page
      .evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return false;
        const tag = el.tagName.toLowerCase();
        return tag === 'input' || tag === 'textarea' || el.isContentEditable;
      })
      .catch(() => false);
  }

  /**
   * 쇼핑 화면 검색창에 키워드를 넣고 보낸다. 결과 판단은 부른 쪽에서 주소로 한다.
   *
   * 검색창을 누르는 것은 화면 이동이 아니다. 쇼핑 홈은 주소 뒤에 #SEARCH_LAYER 만 붙이고
   * 검색 레이어를 띄운다. 그래서 이동을 기다리는 클릭을 쓰면 1분을 꼬박 기다렸다가 실패로 보고
   * 새로고침까지 해 버리는데, 쇼핑 화면 새로고침이야말로 네이버가 로그인 화면으로 돌려세우는
   * 바로 그 동작이다. 여기서는 누르기만 하고 이동은 엔터 뒤에만 기다린다.
   */
  private async _submitKeywordInShoppingSearchBox(page: Page, keyword: string) {
    const searchInputSelector =
      '[class*="searchInput_has_keyword"] input,#input_text,input[name=query],input[type=search]';

    try {
      // 탭이 막 열린 직후라 아직 안 그려져 있을 때가 많다. 한 번만 찾아보고 포기하면 검색을
      // 아예 보내지 못한 채 "네이버 가격비교" 결과 화면에 그대로 머문다. 느린 회선에서도 뜨도록
      // 넉넉히 기다린다. 검색창은 결과 화면이면 반드시 있는 것이라 기다릴 값어치가 있다.
      const searchBox = await this._waitForElement(page, searchInputSelector, SEARCH_BOX_WAIT_MS);
      if (!searchBox) {
        crawlerUtil.log('쇼핑 화면에서 검색창을 찾지 못했습니다.');
        return;
      }

      await searchBox.evaluate((el: any) => el.scrollIntoView({ block: 'center' })).catch(() => {});
      await searchBox.click();
      await crawlerUtil.waitRandom(page, 1, 2);

      // 레이어가 열리면 그 안의 입력칸으로 초점이 넘어간다. 레이어 쪽 칸을 셀렉터로 집으려 하면
      // 뒤에 가려진 원래 칸을 잡기 쉬우니, 초점이 가 있는 칸에 그대로 친다.
      if (!(await this._hasTypingFocus(page))) {
        await searchBox.focus().catch(() => {});
      }
      if (!(await this._hasTypingFocus(page))) {
        crawlerUtil.log('검색창에 초점이 가지 않았습니다.');
        return;
      }

      // 앞 시도에서 넣은 글자가 남아 있으면 키워드가 두 번 겹쳐 들어간다. 전부 고르고 덮어쓴다.
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyA');
      await page.keyboard.up('Control');
      await page.keyboard.type(keyword, { delay: 100 });
      await crawlerUtil.waitRandom(page, 1, 2);

      // 엔터를 누른 뒤에는 "아무 이동"이 아니라 "그 키워드의 결과 주소"가 될 때까지 기다린다.
      // 검색 레이어는 주소 뒤 #SEARCH_LAYER 를 붙였다 뗐다 하는데, 이것도 이동으로 쳐주기 때문에
      // 이동만 기다리면 검색이 안 갔는데도 갔다고 착각하고 다음 단계로 넘어간다.
      await page.keyboard.press('Enter').catch(() => {});
      await this._waitForSearchResultUrl(page, keyword, 30000);
    } catch (e: any) {
      crawlerUtil.log(`검색창에 키워드를 넣는 중 문제가 발생했습니다: ${e.message}`);
    }

    await crawlerUtil.waitTillHTMLRendered(page).catch(() => {});
  }

  /**
   * 로그인 화면에서 왔던 화면으로 되돌아간다. 돌아갈 데가 없으면 false.
   *
   * 로그인 화면으로 가는 길에 중간 주소를 한 번 더 거칠 때가 있어, 아직 로그인 화면이면 한 번 더 뒤로 간다.
   * 쇼핑 탭이 열리자마자 로그인 화면이었다면 그 탭에는 돌아갈 이력이 아예 없다.
   */
  private async _goBackFromLoginWall(page: Page): Promise<boolean> {
    for (let i = 0; i < 2 && isNaverProductLoginRedirect(page.url()); i++) {
      try {
        await page.goBack({ waitUntil: 'domcontentloaded' });
      } catch (e: any) {
        crawlerUtil.log(`뒤로 가지 못했습니다: ${e?.message ?? e}`);
        return false;
      }
      await crawlerUtil.waitRandom(page, 1, 2).catch(() => {});
      await crawlerUtil.waitTillHTMLRendered(page).catch(() => {});
    }
    return true;
  }

  /** 쇼핑 검색창 검색이 로그인 화면으로 튕겼을 때 되돌아가 다시 해보는 횟수. */
  private static readonly SHOPPING_SEARCH_TRIES = 3;

  /**
   * 쇼핑 화면 안에서 키워드를 다시 검색한다.
   *
   * 가격비교2·+스토어는 네이버 메인에서 서비스 이름을 검색해 들어오기 때문에 도착 지점이
   * 쇼핑 "홈"이고, 여기서 실제 키워드를 한 번 더 검색해야 결과 목록이 나온다.
   * 검색창을 못 찾거나 눌러도 이동하지 않으면 그 뒤 단계가 통째로 헛도므로 여기서 바로 실패로 만든다.
   * 검색 주소를 직접 치고 들어가면 쇼핑 접속이 일시 제한되므로 그 길은 쓰지 않는다.
   *
   * 첫 검색은 로그인 화면으로 튕길 때가 잦다. 손으로 해보면 뒤로 가서 같은 키워드를 다시 치는 것만으로
   * 그대로 통과한다. 왜 두 번째는 통과하는지는 네이버만 알지만 재현되는 길이라 그대로 따라 한다.
   */
  private async _searchResultKeyword(page: Page, keyword: string) {
    await crawlerUtil.waitTillHTMLRendered(page).catch(() => {});

    const tries = KnowledgeService.SHOPPING_SEARCH_TRIES;
    for (let attempt = 1; attempt <= tries; attempt++) {
      crawlerUtil.log(`"${keyword}" 검색${attempt > 1 ? ` (${attempt}번째)` : ''}`);
      await this._submitKeywordInShoppingSearchBox(page, keyword);
      if (this._isShoppingSearchResultUrl(page.url(), keyword)) return;
      if (attempt === tries) break;

      if (isNaverProductLoginRedirect(page.url())) {
        crawlerUtil.log(`로그인 화면으로 넘어갔습니다. 뒤로 가서 다시 검색하겠습니다. (${attempt}/${tries})`);
        // 돌아갈 화면이 없으면 같은 자리에서 다시 쳐 봐야 똑같다. 바깥에서 새 프로필·새 IP 로 다시 하게 둔다.
        if (!(await this._goBackFromLoginWall(page))) break;
      } else {
        // 왜 안 갔는지는 그때 머문 주소가 거의 다 말해준다. 남겨두지 않으면 다음에 또 짐작해야 한다.
        crawlerUtil.log(`검색이 보내지지 않았습니다. 다시 해보겠습니다. (${attempt}/${tries}) (현재: ${page.url()})`);
        await crawlerUtil.waitRandom(page, 1, 2).catch(() => {});
      }
    }

    throw new Error(`쇼핑 검색창으로 결과 화면에 가지 못했습니다. (현재: ${page.url()})`);
  }

  // ──────────────── 상품번호·순위 읽기 ────────────────

  async extractProductRankByElementHandle(elementHandle: ElementHandle<Element> | null | undefined): Promise<string> {
    if (!elementHandle) return '';
    return await elementHandle.evaluate((el: any) => {
      const dataRank = el.getAttribute('data-shp-contents-rank');
      if (dataRank) {
        const matches = dataRank.match(/\d+/g);
        if (matches) return matches[0];
      }
      return '';
    });
  }

  async extractProductNumberByElementHandle(elementHandle: ElementHandle<Element> | null | undefined) {
    return await elementHandle?.evaluate(extractProductNumberByHtmlElement);
  }

  async extractProductNumbersBySelector(page: Page, selector: string): Promise<string[]> {
    const elementHandles = await page.$$(selector);
    return await Promise.all(elementHandles?.map((x) => x.evaluate(extractProductNumberByHtmlElement)));
  }

  /**
   * 이 상품 칸이 광고인지.
   *
   * 네이버는 화면마다 광고 표시를 다르게 넣고 개편 때마다 바뀐다. 한 가지만 보면 놓치므로
   * 알려진 신호를 모두 본다.
   *  - 칸 자신이나 자식의 클래스에 adProduct
   *  - 대표 링크의 상품 id 가 nad- 로 시작 (광고 지면에서 쓰는 번호)
   *  - 대표 링크의 data-shp-contents-grp 가 ad (클래스 이름이 바뀌어도 남는 표시)
   *  - 글자가 "광고" 하나뿐인 작은 표시(화면낭독기용 blind 포함)
   *
   * 링크 주소의 adcr 은 신호로 쓰지 않는다. 가격비교 목록은 일반 상품도 그 주소를 거쳐 나가므로
   * 멀쩡한 상품이 전부 광고로 걸린다.
   */
  async isAdvertiseProduct(productItemElementHandle: ElementHandle<Element>): Promise<boolean> {
    return await productItemElementHandle
      .evaluate((el: any) => {
        if (/adProduct/i.test(String(el.className || ''))) return true;
        if (el.querySelector('*[class*=adProduct]')) return true;

        // 칸 안에서 가장 먼저 나오는 상품 링크가 그 칸의 대표다(광고 칸은 썸네일 링크).
        const mainLink = el.querySelector('a[data-shp-contents-id]');
        const contentsId = mainLink?.getAttribute('data-shp-contents-id') || el.id || '';
        if (String(contentsId).startsWith('nad-')) return true;
        if (mainLink?.getAttribute('data-shp-contents-grp') === 'ad') return true;

        // 글자를 직접 가진 가장 안쪽 요소만 본다. 상품명에 '광고'가 섞여 있어도 걸리지 않는다.
        for (const node of Array.from(el.querySelectorAll('span, em, i, strong')) as any[]) {
          if (node.children.length > 0) continue;
          if ((node.textContent || '').trim() === '광고') return true;
        }
        return false;
      })
      .catch(() => false);
  }

  /**
   * [순위 계산 — 프로젝트 기존 방식 유지]
   * 상품 칸의 id 에 상품번호가 들어 있으면(모바일) 칸 안의 data-shp-contents-rank,
   * 아니면 칸의 data-ap-index-ori + 1, 둘 다 없으면 그 페이지에서 몇 번째 칸인지(광고 포함)를 순위로 쓴다.
   */
  private async _readRankPosition(itemElement: ElementHandle<Element>, targetId: string, index: number): Promise<number> {
    const rank = await itemElement
      .evaluate((el: any, id: string) => {
        if (el.id && String(el.id).includes(id)) {
          const a = el.querySelector('[data-shp-contents-rank]');
          return a ? Number(a.getAttribute('data-shp-contents-rank')) : null;
        }
        const idx = el.getAttribute('data-ap-index-ori');
        return idx != null ? Number(idx) + 1 : null;
      }, targetId)
      .catch(() => null);
    return rank ?? index + 1;
  }

  /** 주소의 pagingIndex. 없으면 null. */
  private _readPagingIndex(url: string | undefined): number | null {
    try {
      const n = Number(new URL(url || '').searchParams.get('pagingIndex'));
      return Number.isInteger(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  }

  /**
   * 목록의 상품 칸을 위에서부터 보며 타겟 상품을 찾는다.
   * 칸마다 "첫 번째 링크" 하나에서만 상품번호를 읽어 타겟과 문자열이 정확히 같은지 비교한다.
   */
  async findTargetInProductList(
    items: ElementHandle<Element>[],
    isMobile: boolean,
    targetProductNumber: string,
    isIncludeAds: boolean,
    isPlus: boolean,
  ): Promise<FindTargetResult> {
    // 광고 여부를 먼저 전부 구한다. 타겟 앞에 광고가 몇 개 있었는지 세야
    // 광고를 뺀 순위를 매길 수 있다.
    const adFlags = await Promise.all((items ?? []).map((item) => this.isAdvertiseProduct(item)));
    const adCount = adFlags.filter(Boolean).length;
    const nonAdCount = adFlags.length - adCount;

    let nonAdSeen = 0;
    for (let i = 0; i < items?.length; i++) {
      const itemElement = items[i];
      const isAdvertiseProduct = adFlags[i];
      if (!isAdvertiseProduct) nonAdSeen++;

      let itemLinkSelector = !isMobile ? 'a[class*=link__]' : 'a[data-i]';
      itemLinkSelector = isPlus ? 'a[data-shp-contents-id]' : itemLinkSelector;
      let itemLinkElement = await itemElement?.$(itemLinkSelector);
      // 지금 모바일 쇼핑 목록에는 a[data-i] 가 없다. 없을 때만 상품번호가 실린 첫 링크를 쓴다.
      if (!itemLinkElement && isMobile && !isPlus) itemLinkElement = await itemElement?.$('a[data-shp-contents-id]');

      const dataI = await this.extractProductNumberByElementHandle(itemLinkElement);
      const isFindTarget = String(dataI) === String(targetProductNumber).trim();

      // 상품을 찾았고, 광고상품 클릭을 허용하지 않은 상태에서, 광고상품을 클릭하고자 하는 경우
      if (isFindTarget && !isIncludeAds && isAdvertiseProduct) {
        crawlerUtil.log(
          `[타겟을 찾았지만 광고상품입니다.] 광고상품을 클릭하지 않도록 설정하여 다른 타겟을 계속 검색하겠습니다. 타겟상품번호: ${targetProductNumber}`,
        );
        continue;
      }

      if (isFindTarget) {
        // 상품 상세페이지를 새창에서 열기
        await itemLinkElement?.evaluate((x: any) => x.setAttribute('target', '_blank'));
        const rankPosition = await this._readRankPosition(itemElement, String(targetProductNumber).trim(), i);
        return {
          itemLinkElement, itemElement, itemTotalCount: items?.length, itemIndex: i + 1, rankPosition,
          // 광고를 눌러도 되는 설정이면 광고 칸이 타겟일 수 있다. 그때는 광고 제외 자리를 매길 수 없다.
          adExcludedIndex: isAdvertiseProduct ? undefined : nonAdSeen,
          nonAdCount, adCount,
        };
      }
    }
    return { nonAdCount, adCount };
  }

  /** 모바일 쇼핑 목록(msearch)의 상품 칸. 기본 셀렉터로 하나도 안 잡힐 때만 쓴다. */
  private async _findMobileProductItems(page: Page): Promise<ElementHandle<Element>[]> {
    const mobileSelectors = [
      'div[class*=product_list_item]',
      'div[id^=_sr_lst_]',
      '*[class*=product_list] > li',
      '*[class*=productList] > li',
    ];
    for (const sel of mobileSelectors) {
      const items = await page.$$(sel);
      if (items.length > 0) return items;
    }
    return [];
  }

  /**
   * 목록을 하나도 못 찾았을 때 화면에 뭐가 있었는지 남긴다.
   *
   * 네이버가 목록 구조를 바꾸면 셀렉터가 통째로 빗나간다. 그때마다 손으로 DevTools 를 열어 보는
   * 대신, 로그만 보고 다음 셀렉터를 맞출 수 있게 한다.
   */
  private async _logMissingListDiagnostics(page: Page | undefined) {
    if (!page) return;
    const summary = await page
      .evaluate(() => {
        const counts = new Map<string, number>();
        for (const el of Array.from(document.querySelectorAll('[class]'))) {
          const raw = typeof el.className === 'string' ? el.className : '';
          for (const cls of raw.split(/\s+/).filter(Boolean)) {
            // 네이버 클래스는 "basicList_list_basis__abc12" 처럼 뒤에 해시가 붙는다. 그 꼬리를 뗀다.
            const name = cls.replace(/__[A-Za-z0-9_-]+$/, '');
            if (!/list|product|item|card/i.test(name)) continue;
            counts.set(name, (counts.get(name) ?? 0) + 1);
          }
        }
        return [...counts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)
          .map(([name, n]) => `${name}×${n}`)
          .join(', ');
      })
      .catch(() => '');
    crawlerUtil.log(`[진단] 목록 후보 클래스: ${summary || '없음'}`);
  }

  // ──────────────── 페이지 넘기기 ────────────────

  /** 지금 화면에서 쓸 수 있는 "다음 페이지" 셀렉터. 없으면 null(= 마지막 페이지). */
  private async _findNextPageSelector(page: Page | undefined, nextPageNumber: number): Promise<string | null> {
    if (!page) return null;
    const isPc = !page.url().includes('msearch');
    for (const selector of getNextPageSelectors(isPc, nextPageNumber)) {
      const element = await page.$(selector).catch(() => null);
      if (element) return selector;
    }
    return null;
  }

  /**
   * 지금 목록 맨 앞 상품 몇 개의 번호. 페이지가 실제로 넘어갔는지 보는 데만 쓴다.
   * 목록 영역 안에서만 읽어야 머리말·추천 영역의 링크에 속지 않는다.
   */
  private async _readListSnapshot(page: Page): Promise<ListSnapshot> {
    return await page
      .evaluate(() => {
        // 목록에서 쓰는 칸 선택자와 같은 것을 같은 순서로 본다.
        const cardSelectors = [
          'ul[class*=imgList_search_list] > li',
          '*[class*=basicList_list_basis] > div > div',
          'div[class*=product_list_item]',
          'div[id^=_sr_lst_]',
          '*[class*=product_list] > li',
          '*[class*=productList] > li',
        ];
        let cards: Element[] = [];
        for (const selector of cardSelectors) {
          cards = Array.from(document.querySelectorAll(selector));
          if (cards.length > 0) break;
        }

        const ids: string[] = [];
        let ads = 0;
        let byLink = 0;
        for (const card of cards) {
          const links = Array.from(card.querySelectorAll('a[href]'));
          // 광고는 끼었다 빠졌다 해서, 같은 페이지인데도 목록이 달라 보이게 만든다. 반드시 뺀다.
          // 광고는 ader.naver.com 으로 나가고 칸 클래스가 adProduct 다. cr.shopping.naver.com/adcr 은
          // 일반 상품도 쓰는 클릭 집계 주소라, 그걸로 가르면 상품이 통째로 사라진다.
          const isAd =
            /adProduct/i.test(String(card.className || '')) ||
            !!card.querySelector('[data-shp-contents-grp="ad"]') ||
            links.some((a) => /ader\.naver\.com/i.test(a.getAttribute('href') || ''));
          if (isAd) {
            ads++;
            continue;
          }

          // 상품번호가 가장 좋다. 보기 방식을 바꿔도 같은 페이지면 같은 번호가 나오기 때문이다.
          // 번호는 클릭 집계 주소 끝의 nvMid 에 실려 온다.
          let id = '';
          for (const a of links) {
            const href = a.getAttribute('href') || '';
            const found =
              href.match(/[?&]nvMid=(\d+)/) || href.match(/\/catalog\/(\d+)/) || href.match(/\/products\/(\d+)/);
            if (found) {
              id = found[1];
              byLink++;
              break;
            }
          }
          if (!id) {
            const marked = card.querySelector('a[data-shp-contents-id]')?.getAttribute('data-shp-contents-id') || '';
            if (/^\d+$/.test(marked)) id = marked;
          }
          // 번호가 전혀 없는 화면도 있어서, 그때만 칸의 글자를 쓴다.
          if (!id) id = card.id || ((card as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30);
          if (!id || String(id).startsWith('nad-')) continue;
          ids.push(String(id));
        }
        return {
          count: ids.length,
          firstIds: ids.slice(0, 3).join('|'),
          lastIds: ids.slice(-3).join('|'),
          note: `칸 ${cards.length}개, 광고 ${ads}개, 번호로 읽은 것 ${byLink}개`,
        };
      })
      .catch(() => ({ count: 0, firstIds: '', lastIds: '', note: '목록을 읽지 못했습니다' }));
  }

  /**
   * 페이지 번호 줄에서 지금 보고 있는 페이지 번호.
   * 현재 페이지 칸은 링크가 아니라 active 가 붙은 칸이고 안에 "현재 페이지" 라는 숨은 글자가 있어서
   * 숫자만 뽑아 쓴다. 주소에 pagingIndex 가 없는 1페이지에서도 읽힌다.
   */
  private async _readActivePageNumber(page: Page): Promise<number | null> {
    return await page
      .evaluate(() => {
        const active = document.querySelector('[class*=pagination_btn_page][class~=active], [class*=paginator_active]');
        const digits = (active?.textContent || '').replace(/[^0-9]/g, '');
        return digits ? Number(digits) : null;
      })
      .catch(() => null);
  }

  /**
   * 페이지가 진짜 넘어갔는지.
   *
   * 번호만 2로 바뀌고 상품은 1페이지 그대로인 경우가 있다. 그걸 넘어갔다고 치면 같은 상품을
   * 또 훑게 되므로, 상품 목록을 읽을 수 있으면 그게 바뀐 것만 인정한다.
   * 목록을 못 읽을 때만 주소와 번호를 대신 본다.
   */
  private _hasTurned(before: PageTurnState, now: PageTurnState): boolean {
    const was = before.list;
    const is = now.list;
    if (was.count > 0 && is.count > 0) {
      return was.count !== is.count || was.firstIds !== is.firstIds || was.lastIds !== is.lastIds;
    }
    if (now.pagingIndex !== before.pagingIndex) return true;
    return now.activePage !== null && now.activePage !== before.activePage;
  }

  private async _waitForPageTurn(page: Page, before: PageTurnState, timeoutMs = 6000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await crawlerUtil.delay(500);
      if (this._hasTurned(before, await this._readPageTurnState(page))) return true;
    }
    return false;
  }

  /** 지금 화면이 몇 페이지인지 알아내는 데 쓰는 값들. 넘기기 전후를 비교한다. */
  private async _readPageTurnState(page: Page): Promise<PageTurnState> {
    return {
      pagingIndex: this._readPagingIndex(page.url()),
      activePage: await this._readActivePageNumber(page),
      list: await this._readListSnapshot(page),
    };
  }

  /** 로그에 찍을 현재 상태 한 줄. 왜 안 넘어가는지 눈으로 보려고 쓴다. */
  private async _describePageState(page: Page): Promise<string> {
    const state = await this._readPageTurnState(page);
    return (
      `주소쪽 페이지=${state.pagingIndex ?? '없음'}, 화면쪽 페이지=${state.activePage ?? '못읽음'}, ` +
      `상품 ${state.list.count}개, 맨앞=${state.list.firstIds || '없음'}, 맨뒤=${state.list.lastIds || '없음'}` +
      (state.list.note ? ` (${state.list.note})` : '')
    );
  }

  /**
   * 버튼 후보 중 화면에 실제로 그려진 것을 고른다.
   *
   * 같은 셀렉터에 걸리는 요소가 여러 개면서 앞쪽 것이 숨어 있으면, 거기를 눌러 봐야 아무 일도
   * 일어나지 않는다. 후보가 여럿이거나 보이는 게 없을 때는 무엇이 있었는지 로그로 남긴다.
   */
  private async _pickVisibleHandle(page: Page, selector: string): Promise<ElementHandle<Element> | null> {
    const handles = await page.$$(selector).catch(() => [] as ElementHandle<Element>[]);
    if (handles.length === 0) return null;

    let picked: ElementHandle<Element> | null = null;
    const notes: string[] = [];
    for (const handle of handles) {
      const box = await handle.boundingBox().catch(() => null);
      const text = await handle.evaluate((el: any) => (el.textContent || '').trim().slice(0, 10)).catch(() => '');
      const visible = !!box && box.width > 0 && box.height > 0;
      notes.push(visible ? `"${text}"(${Math.round(box!.x)},${Math.round(box!.y)})` : `"${text}"(안보임)`);
      if (visible && !picked) picked = handle;
    }
    if (handles.length > 1 || !picked) crawlerUtil.log(`[진단] 버튼 후보 ${handles.length}개: ${notes.join(' / ')}`);
    return picked ?? handles[0];
  }

  /** 그 좌표에 실제로 무엇이 깔려 있는지. 떠 있는 배너가 클릭을 가로채는지 본다. */
  private async _describeElementAt(page: Page, x: number, y: number): Promise<string> {
    return await page
      .evaluate(
        ({ x, y }) => {
          const el = document.elementFromPoint(x, y) as any;
          if (!el) return '없음';
          const cls = String(el.className?.baseVal ?? el.className ?? '').slice(0, 40);
          return `${el.tagName.toLowerCase()}.${cls} "${(el.textContent || '').trim().slice(0, 10)}"`;
        },
        { x, y },
      )
      .catch(() => '확인 실패');
  }

  /**
   * 상품 보기를 "이미지형" 으로 바꾼다.
   *
   * 기본값인 리스트형에서는 2페이지 상품을 받아오는 요청이 418 로 막힌다. 네이버가 봇으로 보는
   * 것이라 눌러도 번호만 바뀌고 목록이 오지 않는다. 이미지형에서는 같은 흐름이 그대로 통한다.
   * 왜 다른지는 네이버만 알지만, 손으로 확인한 결과라 이 길로 간다.
   */
  /** 이미지형 버튼 선택자. 쇼핑 결과 화면 위쪽 "보기 방식" 줄에 있다. */
  private static readonly IMAGE_VIEW_BUTTON =
    'a[class*=subFilter_btn_image],button[class*=subFilter_btn_image]';

  /**
   * 지금 이미지형으로 보고 있는지.
   *
   * 두 가지를 본다. 목록이 이미지형 모양으로 그려졌는지, 그리고 이미지형 버튼에 active 가 붙었는지.
   * 네이버가 목록 쪽 클래스 이름을 바꾸면 앞의 것만으로는 "안 바뀌었다"고 잘못 읽는데, 버튼의
   * active 는 화면에 보이는 선택 표시 그 자체라 함께 보면 덜 틀린다.
   */
  /** 이미지형 목록이 실제로 그려졌는지. 버튼 표시가 아니라 화면에 뭐가 있는지만 본다. */
  private async _isImageListRendered(page: Page): Promise<boolean> {
    return (await page.$('ul[class*=imgList_search_list] > li').catch(() => null)) !== null;
  }

  /** 이미지형으로 바뀔 때까지 기다린다. 누르자마자 바뀌는 게 아니라 상품을 다시 받아와야 한다. */
  private async _waitForImageView(page: Page, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this._isImageViewShown(page)) return true;
      if (page.isClosed()) return false;
      await crawlerUtil.delay(500);
    }
    return false;
  }

  private async _isImageViewShown(page: Page): Promise<boolean> {
    if (await this._isImageListRendered(page)) return true;
    return await page
      .evaluate((selector) => {
        const el = document.querySelector(selector) as HTMLElement | null;
        return !!el && el.className.split(/\s+/).includes('active');
      }, KnowledgeService.IMAGE_VIEW_BUTTON)
      .catch(() => false);
  }

  /** 보기 방식 줄의 상태를 그대로 적는다. 왜 안 바뀌는지 눈으로 보려고 쓴다. */
  private async _describeViewTypeButtons(page: Page): Promise<string> {
    return await page
      .evaluate(() => {
        const row = document.querySelector('*[class*=subFilter_type_choice]');
        if (!row) return '보기 방식 줄이 화면에 없음';
        return Array.from(row.querySelectorAll('a,button'))
          .map((el) => {
            const name = (el.textContent || '').trim().slice(0, 12) || '(이름없음)';
            const on = String(el.className).split(/\s+/).includes('active') ? '선택됨' : '-';
            return `${name}:${on}`;
          })
          .join(' / ');
      })
      .catch(() => '확인 실패');
  }

  /**
   * 상품 보기를 "이미지형" 으로 바꾼다.
   *
   * 리스트형으로 남으면 2페이지 상품을 받아오는 요청이 418 로 막히는 일이 잦다. 이미지형이라고
   * 안 막히는 것은 아니지만(이미지형에서 막힌 기록도 있다) 리스트형보다는 낫다.
   *
   * 한 번 누르고 마는 대신 수단을 바꿔가며 세 번까지 해본다. 버튼은 떠 있는 배너에 가로막히기도
   * 하고, 요소를 직접 누르면 진짜 입력이 아니라고 무시당하기도 한다. 페이지 넘기기에서 쓰는 것과
   * 같은 방식이다.
   */
  private async _switchToImageView(page: Page, timeoutMs = 10000): Promise<void> {
    try {
      if (await this._isImageViewShown(page)) {
        crawlerUtil.log('이미 이미지형으로 보고 있습니다.');
        return;
      }

      // 검색을 막 보낸 뒤에는 보기 방식 줄이 아직 안 그려져 있다. 한 번만 찾아보고 포기하면
      // 리스트형 그대로 남아 2페이지에서 막히므로, 나타날 때까지 잠깐 기다린다.
      const selector = KnowledgeService.IMAGE_VIEW_BUTTON;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await page.$(selector).catch(() => null)) break;
        await crawlerUtil.delay(500);
      }
      if (!(await page.$(selector).catch(() => null))) {
        crawlerUtil.log('보기 방식 버튼을 찾지 못했습니다. 리스트형에서는 2페이지가 오지 않을 수 있습니다.');
        return;
      }

      const ways: [string, (handle: ElementHandle<Element>) => Promise<unknown>][] = [
        ['마우스', (handle) => handle.click()],
        ['키보드 엔터', async (handle) => {
          await handle.focus();
          await crawlerUtil.delay(200);
          await page.keyboard.press('Enter');
        }],
        ['요소 직접', (handle) => handle.evaluate((el: any) => el.click())],
      ];

      for (const [way, run] of ways) {
        const button = await this._pickVisibleHandle(page, selector);
        if (!button) {
          crawlerUtil.log(`이미지형 버튼(${way}): 누를 버튼이 화면에 없습니다.`);
          continue;
        }
        await button.evaluate((el: any) => el.scrollIntoView({ block: 'center' })).catch(() => {});
        await crawlerUtil.delay(500);
        // 버튼 자리에 다른 것이 깔려 있으면 눌러도 그쪽이 먹는다. 페이지 넘기기에서 쓰던 진단을 여기도 쓴다.
        const box = await button.boundingBox().catch(() => null);
        if (box) {
          const x = Math.round(box.x + box.width / 2);
          const y = Math.round(box.y + box.height / 2);
          crawlerUtil.log(`[진단] 이미지형 버튼 자리(${x},${y})에 깔린 요소: ${await this._describeElementAt(page, x, y)}`);
        }
        try {
          await run(button);
        } catch (e: any) {
          crawlerUtil.log(`이미지형 버튼(${way}): 누르지 못했습니다 - ${e?.message ?? e}`);
          continue;
        }
        await crawlerUtil.waitRandom(page, 2, 4).catch(() => {});
        await crawlerUtil.waitTillHTMLRendered(page).catch(() => {});

        // 한 번만 보고 실패로 치면 안 된다. 누른 뒤 상품을 다시 받아오는 데 5초 넘게 걸릴 때가
        // 있어서, 아직 안 바뀐 화면을 보고 실패로 찍은 뒤 또 누르면 오히려 꼬인다.
        if (await this._waitForImageView(page, 10000)) {
          crawlerUtil.log(`상품 보기를 이미지형으로 바꿨습니다. (${way})`);
          return;
        }
        crawlerUtil.log(`이미지형 버튼(${way})을 눌렀지만 목록이 바뀌지 않았습니다.`);
      }

      crawlerUtil.log(`[진단] 보기 방식 줄: ${await this._describeViewTypeButtons(page)}`);
      crawlerUtil.log('이미지형으로 바꾸지 못했습니다. 리스트형 그대로 진행하겠습니다.');
    } catch (e: any) {
      crawlerUtil.log(`보기 방식을 바꾸지 못했습니다. 그대로 진행하겠습니다: ${e?.message ?? e}`);
    }
  }

  /** 목록을 아무 높이로 몇 번 스크롤한다. 맨 아래까지 쭉 내리는 것보다 사람이 훑는 모양에 가깝다. */
  private async _scrollAroundRandomly(page: Page, times = 3): Promise<void> {
    for (let i = 0; i < times; i++) {
      await page
        .evaluate(() => {
          const max = Math.max(0, document.body.scrollHeight - window.innerHeight);
          window.scrollTo({ top: Math.floor(Math.random() * max), behavior: 'smooth' });
        })
        .catch(() => {});
      await crawlerUtil.waitRandom(page, 1, 3).catch(() => {});
    }
  }

  /**
   * 페이지를 넘기는 동안 막힌 통신만 모은다.
   *
   * 번호는 바뀌는데 상품이 안 오는 건 화면이 아니라 통신 문제다. 네이버가 거절했는지,
   * 아예 요청을 안 보냈는지는 눈으로 봐야 알 수 있으므로 넘기는 동안만 붙였다 뗀다.
   */
  private _watchBlockedRequests(page: Page): {
    report: () => Promise<string>;
    /** 상품 목록을 받아오는 통신이 거절당했으면 그 상태 코드. 아니면 null. */
    listApiBlocked: () => number | null;
    stop: () => void;
  } {
    const notes: Promise<string>[] = [];
    // 봇 검사 통행증(x-wtm-ncaptcha-token)을 받아오는 쪽 통신. 성공해도 봐야 하므로 따로 모은다.
    const tokenNotes: string[] = [];
    // 페이지 번호 버튼은 화면을 새로 받지 않고 api/search/all 에 조용히 통신을 건다.
    // 그게 거절당하면 어떻게 눌러도 상품은 오지 않으므로, 따로 기억해 두고 바로 길을 바꾼다.
    let listApiStatus: number | null = null;
    const short = (url: string) => url.replace(/^https?:\/\//, '').slice(0, 80);

    const onResponse = (res: any) => {
      if (/ncpt|ncaptcha|wtm/i.test(res.url())) tokenNotes.push(`${res.status()} ${short(res.url())}`);
      if (res.status() < 400) return;
      if (/\/api\/search\//i.test(res.url())) listApiStatus = res.status();
      notes.push(
        (async () => {
          const headers: Record<string, string> = res.request().headers() ?? {};
          // 네이버가 무엇을 보고 거절했는지는 보낸 머리글에 다 들어 있다.
          // user-agent 와 sec-ch-ua 가 서로 다른 크롬을 가리키거나 Headless 라고 적혀 있으면 그게 이유다.
          const shown = ['user-agent', 'sec-ch-ua', 'referer', 'sec-fetch-site', 'sec-fetch-mode']
            .map((name) => `${name}=${headers[name] ?? '없음'}`)
            .join(' | ');
          // 네이버 스크립트가 직접 붙이는 머리글. 빠져 있으면 스크립트가 제대로 안 돈 것이다.
          const custom = Object.keys(headers).filter((name) => name.startsWith('x-')).join(',') || '없음';
          const body = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 150);
          return (
            `${res.status()} ${short(res.url())}\n  └ 보낸머리글: ${shown}\n  └ x-머리글: ${custom}` +
            `\n  └ 응답본문: ${body || '비어있음'}`
          );
        })(),
      );
    };
    const onFailed = (req: any) => {
      notes.push(Promise.resolve(`끊김(${req.failure()?.errorText ?? '이유모름'}) ${short(req.url())}`));
    };

    page.on('response', onResponse);
    page.on('requestfailed', onFailed);
    const stop = () => {
      page.off('response', onResponse);
      page.off('requestfailed', onFailed);
    };
    return {
      stop,
      listApiBlocked: () => listApiStatus,
      report: async () => {
        stop();
        const lines = await Promise.all(notes.slice(0, 5));
        const token = `\n  └ 통행증 쪽 통신: ${tokenNotes.slice(0, 5).join(' / ') || '한 번도 없음'}`;
        return (lines.length === 0 ? '막힌 통신 없음' : `\n${lines.join('\n')}`) + token;
      },
    };
  }

  /**
   * 보기 방식을 리스트형으로 바꿨다가 이미지형으로 되돌린다. 두 번 다 눌렀을 때만 true.
   *
   * 번호만 넘어가고 상품이 오지 않을 때 쓴다. 보기 방식을 건드리면 네이버가 목록을 처음부터 다시
   * 받아오는데, 주소를 직접 치거나 새로고침하지 않고 목록을 새로 받게 만드는 거의 유일한 길이다.
   * (새로고침은 쇼핑 검색 주소를 다시 요청하는 꼴이라 빈 목록이 돌아온다. 되살리지 말 것.)
   */
  private async _refreshByViewTypeToggle(page: Page): Promise<boolean> {
    const buttons = [
      ['리스트형', 'a[class*=subFilter_btn_list],button[class*=subFilter_btn_list]'],
      ['이미지형', 'a[class*=subFilter_btn_image],button[class*=subFilter_btn_image]'],
    ] as const;

    for (const [label, selector] of buttons) {
      const handle = await this._pickVisibleHandle(page, selector);
      if (!handle) {
        crawlerUtil.log(`보기 방식 ${label} 버튼을 찾지 못했습니다. 보기 방식 되돌리기를 건너뜁니다.`);
        return false;
      }
      await handle.evaluate((el: any) => el.scrollIntoView({ block: 'center' })).catch(() => {});
      await crawlerUtil.delay(400);
      try {
        await handle.click();
      } catch (e: any) {
        crawlerUtil.log(`보기 방식 ${label} 버튼을 누르지 못했습니다: ${e?.message ?? e}`);
        return false;
      }
      crawlerUtil.log(`보기 방식을 ${label}으로 바꿨습니다.`);
      await crawlerUtil.waitRandom(page, 2, 3).catch(() => {});
      await crawlerUtil.waitTillHTMLRendered(page).catch(() => {});
    }

    // 이미지형 목록이 "실제로 그려질" 때까지 기다린다. 버튼의 선택 표시는 누르자마자 바로 붙기
    // 때문에 그걸로 판단하면 리스트형 화면을 읽게 되고, 보기 방식이 달라 목록이 바뀐 것처럼 보인다.
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await this._isImageListRendered(page)) return true;
      await crawlerUtil.delay(500);
    }
    crawlerUtil.log('보기 방식을 되돌렸지만 이미지형 목록이 다시 그려지지 않았습니다. 그대로 더 해보겠습니다.');
    return true;
  }

  /**
   * 주소에 페이지 번호를 직접 적어 그 탭에서 연다.
   *
   * 원칙은 주소를 직접 치지 않는 것이다. 다만 네이버는 지금 주소가 두 갈래로 갈려 있다.
   * 페이지 번호 버튼이 부르는 api/search/all(JSON)은 418로 막아 두고, 화면 주소인
   * search/all(HTML)은 같은 pagingIndex 로도 그냥 열어 준다. 그래서 JSON 쪽이 막힌 게
   * 확인되면 더 눌러 봐야 같은 벽에 부딪힐 뿐이라, 이 길로 돌아간다.
   *
   * 사람이 주소창에 친 것처럼 보이지 않도록, 직전 페이지를 눌러 넘어온 것처럼 referer 를 붙인다.
   * 그래도 "쇼핑 서비스 접속이 일시적으로 제한되었습니다" 가 돌아오면 그대로 실패로 두고 끝낸다.
   */
  private async _openNextPageByUrl(page: Page, pageNumber: number, from: PageTurnState): Promise<boolean> {
    const referer = page.url();
    let target = '';
    try {
      const url = new URL(referer);
      url.searchParams.set('pagingIndex', String(pageNumber));
      if (!url.searchParams.get('pagingSize')) url.searchParams.set('pagingSize', '40');
      url.searchParams.set('viewType', 'image');
      url.hash = '';
      target = url.toString();
    } catch {
      return false;
    }

    crawlerUtil.log(`주소에 ${pageNumber}페이지를 적어 들어가 보겠습니다: ${target}`);
    try {
      await page.goto(target, { waitUntil: 'networkidle2', timeout: 1000 * 60, referer });
    } catch (e: any) {
      crawlerUtil.log(`주소로 들어가지 못했습니다: ${e?.message ?? e}`);
      return false;
    }
    await crawlerUtil.waitTillHTMLRendered(page).catch(() => {});
    await crawlerUtil.waitRandom(page, 2, 3).catch(() => {});

    if ((await page.content().catch(() => '')).includes('일시적으로 제한')) {
      crawlerUtil.log('쇼핑 접속이 일시적으로 제한됐습니다. 여기서 접겠습니다.');
      return false;
    }

    const after = await this._readPageTurnState(page);
    const ok = after.list.firstIds !== '' && after.list.firstIds !== from.list.firstIds;
    crawlerUtil.log(
      `주소로 ${pageNumber}페이지에 ${ok ? '들어가 상품 목록이 새로 왔습니다.' : '들어갔지만 목록이 그대로입니다.'}` +
        ` → ${await this._describePageState(page)}`,
    );
    return ok;
  }

  private async _clickNextPageInShoppingResultPage(page: Page, setting: any) {
    const blockedRequests = this._watchBlockedRequests(page);
    try {
      await crawlerUtil.waitRandom(page, 1, 2);

      const isPc = page.url().includes('msearch') ? false : true;

      await crawlerUtil.waitRandom(page, 2, 3);
      const before = await this._readPageTurnState(page);
      const nextPageNumber = (before.activePage ?? before.pagingIndex ?? 1) + 1;

      const nextPageSelector = await this._findNextPageSelector(page, nextPageNumber);
      if (!nextPageSelector) throw new Error('다음 페이지 버튼이 없습니다. 마지막 페이지로 보입니다.');

      // 쇼핑 목록은 화면을 통째로 다시 받지 않고 주소와 목록만 갈아끼운다. 그래서 "이동 완료" 신호가
      // 오지 않고, 이동을 기다리면 1분을 버리고 실패한다. 눌러만 놓고 목록이 바뀌는지로 확인한다.
      //
      // 수단마다 막히는 지점이 다르다. 마우스는 떠 있는 배너에 가로막히고, 요소 직접 누르기는
      // 진짜 입력이 아니라고 무시당할 수 있다. 그래서 성격이 다른 방법을 차례로 시도하고,
      // 실패하면 그 이유와 그때 화면 상태를 로그에 남긴다.
      /** 요소 하나를 눌러 보고, 기준 상태에서 목록이 바뀌었는지까지 확인한다. */
      const pressAndCheck = async (
        label: string,
        selector: string,
        from: PageTurnState,
        run: (handle: ElementHandle<Element>) => Promise<unknown> = (handle) => handle.click(),
      ) => {
        const handle = await this._pickVisibleHandle(page, selector);
        if (!handle) {
          crawlerUtil.log(`${label}: 누를 버튼이 화면에 없습니다.`);
          return false;
        }
        await handle.evaluate((el: any) => el.scrollIntoView({ block: 'center' })).catch(() => {});
        await crawlerUtil.delay(400);
        try {
          await run(handle);
        } catch (e: any) {
          crawlerUtil.log(`${label}: 누르지 못했습니다 - ${e?.message ?? e}`);
          return false;
        }
        crawlerUtil.log(`${label}: 눌렀습니다.`);
        const turned = await this._waitForPageTurn(page, from);
        if (!turned) crawlerUtil.log(`[진단] ${label} 뒤에도 그대로 → ${await this._describePageState(page)}`);
        return turned;
      };

      const numberSelector = pageNumberSelector;
      const nextButtonSelector = isPc
        ? 'a[class*="pagination_next"]:not([class*="disabled"])'
        : '*[class*=paginator] button[class*=paginator_btn_next]:not([class*=paginator_disabled])';

      /**
       * 목표보다 한 칸 더 갔다가 돌아오기.
       * 같은 번호를 아무리 눌러도 반응이 없을 때, 다른 번호를 한 번 거치면 목록이 새로 그려진다.
       */
      const detourOnePageFurther = async (from: PageTurnState) => {
        const overshoot = nextPageNumber + 1;
        if (!(await pressAndCheck(`${overshoot}페이지로 한 칸 더 가기`, numberSelector(overshoot), from))) return false;
        const middle = await this._readPageTurnState(page);
        await crawlerUtil.waitRandom(page, 1, 2);
        if (await pressAndCheck(`${nextPageNumber}페이지로 되돌아오기`, numberSelector(nextPageNumber), middle)) return true;
        // 한 칸 더 간 채로 남으면 중간 페이지를 통째로 건너뛴 셈이라 광고 제외 순위가 틀어진다.
        // 틀린 순위를 남기느니 여기서 실패로 끝낸다.
        throw new Error(`${overshoot}페이지까지 갔다가 ${nextPageNumber}페이지로 돌아오지 못했습니다.`);
      };

      crawlerUtil.log(`[진단] 넘기기 전 → ${await this._describePageState(page)}`);

      /** 누르는 수단을 차례로 바꿔가며 한 바퀴 시도한다. */
      const attemptTurn = async (from: PageTurnState): Promise<boolean> => {
        let ok = await pressAndCheck(`${nextPageNumber}페이지 버튼(마우스)`, nextPageSelector, from, async (handle) => {
          const box = await handle.boundingBox();
          if (box) {
            const x = box.x + box.width / 2;
            const y = box.y + box.height / 2;
            crawlerUtil.log(`[진단] 누를 자리(${Math.round(x)},${Math.round(y)})에 깔린 요소: ${await this._describeElementAt(page, x, y)}`);
          }
          await handle.click();
        });

        // 번호는 목표 페이지로 넘어갔는데 상품만 그대로인 경우가 있다. 네이버가 그 페이지의 상품을
        // 내려주지 않은 것이라, 여기서 또 누르면 번호만 앞뒤로 왔다 갔다 한다. 기다리기만 한다.
        if (!ok && (await this._readActivePageNumber(page)) === nextPageNumber) {
          crawlerUtil.log(`${nextPageNumber}페이지로 번호는 넘어갔습니다. 상품 목록이 오기를 더 기다리겠습니다.`);
          ok = await this._waitForPageTurn(page, from, 15000);
          // 번호가 이미 목표 페이지면 다른 수단으로 또 눌러 봐야 소용없다. 바깥에서 보기 방식을
          // 되돌려 목록을 새로 받게 한다.
          return ok;
        }

        // 키보드로 누르는 건 사람이 탭으로 옮겨 엔터를 치는 것과 같다. 배너에 가려도 통한다.
        if (!ok)
          ok = await pressAndCheck(`${nextPageNumber}페이지 버튼(키보드 엔터)`, nextPageSelector, from, async (handle) => {
            await handle.focus();
            await crawlerUtil.delay(200);
            await page.keyboard.press('Enter');
          });

        if (!ok)
          ok = await pressAndCheck(`${nextPageNumber}페이지 버튼(요소 직접)`, nextPageSelector, from, (handle) =>
            handle.evaluate((el: any) => el.click()),
          );

        // 번호 대신 "다음" 버튼. 딱 한 페이지만 넘어가므로 목표 페이지와 같다.
        if (!ok) ok = await pressAndCheck('"다음" 버튼', nextButtonSelector, from);

        if (!ok && isPc) ok = await detourOnePageFurther(from);
        return ok;
      };

      let turned = await attemptTurn(before);

      // 버튼은 화면을 새로 받지 않고 api/search/all 에 통신을 걸어 목록만 갈아끼운다. 그 통신이
      // 거절당했다면 누르는 방법을 바꿔 봐야 전부 같은 벽에 부딪힌다. 여기서 몇 분을 버리느니
      // 바로 화면 주소로 들어간다. 화면 주소는 막혀 있지 않다.
      const blockedStatus = turned ? null : blockedRequests.listApiBlocked();
      if (blockedStatus) {
        crawlerUtil.log(
          `${nextPageNumber}페이지 상품을 받아오는 통신이 ${blockedStatus} 로 거절당했습니다. 더 누르지 않고 주소로 들어가겠습니다.`,
        );
        turned = await this._openNextPageByUrl(page, nextPageNumber, before);
        // 주소로도 안 되면 그 통신이 열릴 때까지는 어떤 방법도 통하지 않는다. 여기서 끝낸다.
        if (!turned) throw new Error(`${nextPageNumber}페이지 상품을 받아오는 통신이 ${blockedStatus} 로 막혀 있습니다.`);
      }

      // 두 번째. 한 번 빗나갔다고 바로 포기하기에는 그냥 다시 눌러 되는 때가 적지 않다.
      if (!turned) {
        crawlerUtil.log(`${nextPageNumber}페이지로 넘어가지 못했습니다. 한 번 더 눌러보겠습니다.`);
        await crawlerUtil.waitRandom(page, 1, 2);
        turned = await attemptTurn(await this._readPageTurnState(page));
      }

      // 세 번째. 보기 방식을 리스트형으로 바꿨다가 이미지형으로 되돌려 목록을 새로 받게 한 뒤 다시 누른다.
      if (!turned && isPc && (await this._refreshByViewTypeToggle(page))) {
        const afterToggle = await this._readPageTurnState(page);
        // 보기 방식을 되돌리는 사이에 목표 페이지 상품이 그대로 실려 오기도 한다. 그러면 더 누를 것이 없다.
        // 상품 번호가 실제로 달라졌을 때만 넘어간 것으로 친다. 칸 수만 달라진 것은 보기 방식이
        // 바뀌어 그렇게 보이는 것일 뿐, 같은 페이지를 다르게 그린 것일 때가 많다.
        if (
          afterToggle.activePage === nextPageNumber &&
          afterToggle.list.firstIds !== '' &&
          afterToggle.list.firstIds !== before.list.firstIds
        ) {
          crawlerUtil.log(`보기 방식을 되돌리는 사이에 ${nextPageNumber}페이지 상품이 새로 왔습니다.`);
          turned = true;
        } else {
          turned = await attemptTurn(afterToggle);
        }
      }

      // 마지막 수단: 주소에 페이지 번호를 직접 적어 그 탭에서 연다. 통신이 418 로 막힌 게
      // 확인된 경우에는 위에서 이미 다녀왔으므로 여기까지 오지 않는다.
      if (!turned) turned = await this._openNextPageByUrl(page, nextPageNumber, before);

      // 여기서 새로고침을 하던 때가 있었는데, 새로고침하면 상품 목록이 아예 빈 채로 돌아왔다.
      // 쇼핑 검색 주소를 다시 직접 요청하는 꼴이라 그렇다. 되살리지 말 것.

      if (!turned) throw new Error('다음 페이지를 눌러도 상품 목록이 바뀌지 않습니다.');

      await crawlerUtil.waitTillHTMLRendered(page).catch(() => {});
      await crawlerUtil.waitRandom(page, 2, 3);
      if (!isPc) {
        await page.reload({ waitUntil: 'networkidle2', timeout: 1000 * 60 * 1 });
      }
    } catch (e: any) {
      crawlerUtil.log(`다음페이지 버튼 클릭 실패: ${e?.message ?? e}`);
      crawlerUtil.log(`[진단] 넘기는 동안 막힌 통신: ${await blockedRequests.report()}`);
      await this.assertNotLoginRedirectBeforeProductClick(page, 'shoppingListNextPage');
      throw e;
    } finally {
      blockedRequests.stop();
    }
  }

  // ──────────────── 판매처 찾기 (가격비교 묶음 상품) ────────────────

  private async _findPurchaseItemByPc(browser: Browser, shoppingDetailPage: Page, purchaseName: string, setting: any) {
    for (let i = 0; i < 500; i++) {
      const linkSelector = '[class*=product_link_seller]';
      await shoppingDetailPage.waitForSelector(linkSelector);
      const productNumbers = await this.extractProductNumbersBySelector(shoppingDetailPage, linkSelector);
      // eslint-disable-next-line eqeqeq
      const linkIndex = productNumbers?.findIndex((x) => x == purchaseName);
      const shouldGoNextPage = linkIndex === -1;

      if (shouldGoNextPage) {
        await crawlerUtil.scrollBy(shoppingDetailPage, setting.scrollSpeed, 200, 5, 'down');
        await crawlerUtil.wait(shoppingDetailPage, 1);
        try {
          crawlerUtil.log('다음 페이지 버튼을 찾는중');
          const purchaseNextPageSelector = '*[class*=pagination_next]';
          await shoppingDetailPage.waitForSelector(purchaseNextPageSelector);
          await shoppingDetailPage.click(purchaseNextPageSelector);
        } catch (e) {
          console.error(e);
          crawlerUtil.log(`판매처 "${purchaseName}"를 찾지 못했습니다.`);
          return null;
        }
        // 이전 페이지의 판매처 링크를 지워 다음 페이지 목록이 새로 그려질 때까지 기다리게 한다
        await shoppingDetailPage?.evaluate(
          (sel: string) => Array.from(document.querySelectorAll(sel))?.map((x) => x.remove()),
          linkSelector,
        );
        continue;
      }

      const linkElemHandle = (await shoppingDetailPage.$$(linkSelector))[linkIndex];
      const purchaseDetailPage = await this.getProductDestination(
        await crawlerUtil.getNewPageByClick({ browser, page: shoppingDetailPage, linkElement: linkElemHandle }),
      );
      await purchaseDetailPage?.bringToFront();
      await crawlerUtil.wait(shoppingDetailPage, 3);
      return purchaseDetailPage;
    }
    return undefined;
  }

  private async _findPurchaseItemByMobile(
    browser: Browser, shoppingDetailPage: Page, purchaseName: string, setting: any,
  ): Promise<{ shoppingDetailPage?: Page; purchaseDetailPage?: Page; totalShoppingDetailPage?: Page } | null> {
    crawlerUtil.log('판매처 찾기를 시작합니다.');
    await crawlerUtil.autoScroll(shoppingDetailPage, '', 200, 1200);
    await crawlerUtil.waitRandom(shoppingDetailPage, 4, 8);

    let isExistMoreBtn = false;
    const moreButtonSelector = 'a[class*=main_link_more__]';
    try {
      const moreButton = await shoppingDetailPage.waitForSelector(moreButtonSelector, { timeout: 3000 });
      isExistMoreBtn = !!moreButton;
    } catch {
      isExistMoreBtn = false;
    }

    if (!isExistMoreBtn) {
      crawlerUtil.log('더보기 버튼이 없는 CASE');
      const linkSelector = '*[class*=productPerMall_link_seller__]';
      await shoppingDetailPage?.waitForSelector(linkSelector);
      const productNumbers = await this.extractProductNumbersBySelector(shoppingDetailPage, linkSelector);
      // eslint-disable-next-line eqeqeq
      const linkIndex = productNumbers?.findIndex((x) => x == purchaseName);
      const linkElemHandles = await shoppingDetailPage.$$(linkSelector);

      if (linkIndex === -1) {
        crawlerUtil.log(`총 상품 ${linkElemHandles.length}개 중 판매처 "${purchaseName}"를 찾지 못했습니다.`);
        return null;
      }

      const linkElemHandle = linkElemHandles[linkIndex];
      if (!linkElemHandle) {
        crawlerUtil.log(`총 상품 ${linkElemHandles.length}개 중 ${linkIndex}번째 항목의 판매처 "${purchaseName}"에 대한 링크를 찾지 못했습니다.`);
      }

      const purchaseDetailPage = await this.getProductDestination(
        await crawlerUtil.getNewPageByClick({ browser, page: shoppingDetailPage, linkElement: linkElemHandle }),
      );
      if (!purchaseDetailPage) crawlerUtil.log('판매처 상세 페이지를 얻지 못했습니다.');
      await purchaseDetailPage?.bringToFront();
      await crawlerUtil.wait(shoppingDetailPage, 3);
      return { shoppingDetailPage, purchaseDetailPage };
    }

    crawlerUtil.log('더보기 버튼이 있는 CASE');
    const totalShoppingDetailPage = await crawlerUtil.getNewPageByClick({ browser, page: shoppingDetailPage, selector: moreButtonSelector, setting });
    if (!totalShoppingDetailPage) throw new Error('전체 판매처 목록 페이지로 이동하지 못했습니다.');
    console.log('판매처 전체 목록 페이지로 진입 완료: ' + totalShoppingDetailPage.url());

    await crawlerUtil.waitRandom(totalShoppingDetailPage, 1, 3);
    await crawlerUtil.autoScroll(totalShoppingDetailPage, '', 300, 800);
    await crawlerUtil.waitRandom(totalShoppingDetailPage, 4, 8);

    const linkSelector = 'a[class*=productContent_link_seller__]';
    const productNumbers = await this.extractProductNumbersBySelector(totalShoppingDetailPage, linkSelector);
    // eslint-disable-next-line eqeqeq
    const linkIndex = productNumbers?.findIndex((x) => x == purchaseName);
    const linkElemHandles = await totalShoppingDetailPage.$$(linkSelector);

    if (linkIndex === -1) {
      crawlerUtil.log(`총 상품 ${linkElemHandles.length}개 중 판매처 "${purchaseName}"를 찾지 못했습니다.`);
      return null;
    }

    const linkElemHandle = linkElemHandles[linkIndex];
    const purchaseDetailPage = await this.getProductDestination(
      await crawlerUtil.getNewPageByClick({ browser, page: totalShoppingDetailPage, linkElement: linkElemHandle }),
    );
    await purchaseDetailPage?.bringToFront();
    await crawlerUtil.wait(totalShoppingDetailPage, 3);
    return { totalShoppingDetailPage, purchaseDetailPage };
  }

  // ──────────────── 상품 페이지를 연 직후 처리 ────────────────

  /**
   * 목록에서 상품을 눌러 연 탭을 정리한다.
   * 자사몰 이동 대기(3~5초) → 50px 스크롤 → "서비스 접속 불가"면 닫고 다시 열기 → "상품 미존재"면 캐시 끄고 새로고침.
   */
  private async _settleOpenedProductPage(
    browser: Browser, openedPage: Page | undefined, shoppingResultPage: Page,
    itemLinkElement: ElementHandle<Element> | null | undefined, expectedProductId: string,
  ): Promise<Page | undefined> {
    let purchaseDetailPage = openedPage;

    if (!purchaseDetailPage?.url().includes('cr.shopping.naver.')) {
      crawlerUtil.log('자사몰 스토어로 이동중입니다. 추가 대기하겠습니다.');
      await crawlerUtil.waitRandom(purchaseDetailPage!, 3, 5);
    }

    await crawlerUtil.scrollBy(purchaseDetailPage!, 'normal', 50, 1, 'down');

    const isServiceUnavailable = await purchaseDetailPage
      ?.evaluate(() => document.body.innerText.includes('현재 서비스 접속이 불가합니다'))
      .catch(() => false);
    if (isServiceUnavailable) {
      crawlerUtil.log('서비스 접속이 불가합니다. 페이지 닫기 후 재접속하겠습니다.');
      await purchaseDetailPage?.close();
      await shoppingResultPage?.bringToFront();
      purchaseDetailPage = await this.getProductDestination(
        await crawlerUtil.getNewPageByClick({
          browser, page: shoppingResultPage, linkElement: itemLinkElement,
          requireProductTargetBinding: true, expectedProductId,
        }),
      );
    }

    const isProductNotExist = await purchaseDetailPage
      ?.evaluate(() => document.body.innerText.includes('상품이 존재하지 않습니다'))
      .catch(() => false);
    if (isProductNotExist) {
      crawlerUtil.log('상품 미존재 메시지가 발생했습니다. 캐시 무시 후 새로고침합니다.');
      await purchaseDetailPage!.setCacheEnabled(false);
      await purchaseDetailPage!.reload({ waitUntil: ['networkidle0'] as any });
      await purchaseDetailPage!.setCacheEnabled(true);
      await crawlerUtil.waitTillHTMLRendered(purchaseDetailPage!);
    }

    return purchaseDetailPage;
  }

  // ──────────────── 쇼핑 영역 진입 링크 ────────────────

  // ──────────────── 상품 찾기 본체 ────────────────

  /**
   * 네이버 메인에서 검색 → 쇼핑 탭(새 탭) → 목록에서 상품번호(itemName)를 찾아 상품 탭을 연다.
   *
   * purchaseName 은 가격비교 묶음 상품에서 고를 "판매처 상품번호"다. 값이 있으면 목록의 상품을 열고
   * 그 안의 판매처 목록에서 다시 찾는다. 없으면 목록에서 누른 상품 탭이 곧 체류 대상이다.
   */
  async findPages(
    browser: Browser, page: Page, userMe: any, setting: any,
    keyword: string, itemName: string, purchaseName?: string,
  ): Promise<FindPagesResult> {
    let isPc = setting.pageType === 'pc';
    let isMobile = setting.pageType === 'mobile';
    const url = isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN;
    const isPlus = setting.storeType === 'plus';
    const isSpecial = setting.storeType === 'special';
    // 가격비교2·+스토어는 타겟 키워드를 통합검색에 바로 치지 않는다. 가격비교 화면으로 먼저 들어간 뒤
    // 그 안에서 다시 검색한다. +스토어는 그 사이에 N+스토어 전환을 한 번 더 거친다.
    const searchKeyword = isSpecial || isPlus ? '네이버 가격비교' : keyword;

    try {
      await crawlerUtil.goto(page, url);
      await this._searchKeyword(page, searchKeyword, setting);
    } catch (e) {
      console.error(e);
    }

    await crawlerUtil.waitRandom(page, 1, 2);

    const shoppingEntry = await findShoppingEntryElement(page, isMobile);
    if (!shoppingEntry) {
      await this.assertNotLoginRedirectBeforeProductClick(page, 'searchResult');
      throw new Error('쇼핑탭을 찾지 못했습니다.');
    }
    const shoppingTabElement = shoppingEntry.element;
    crawlerUtil.log(`쇼핑 진입 링크를 찾았습니다. (${shoppingEntry.selector})`);

    let shoppingResultPage = await crawlerUtil.getNewPageByClick({ browser, page, linkElement: shoppingTabElement });
    let shoppingDetailPage: Page | undefined;
    let purchaseDetailPage: Page | undefined;
    let totalShoppingDetailPage: Page | undefined;

    if (!shoppingResultPage) return { shoppingResultPage };

    // 쇼핑 탭을 눌렀는데 로그인 화면이 열렸으면 그 탭에서 할 수 있는 게 없다. 새로 연 탭이라
    // 뒤로 갈 이력도 없다. 여기서 바로 올려 새 프로필·새 IP 로 같은 상품을 다시 하게 한다.
    await this.assertNotLoginRedirectBeforeProductClick(shoppingResultPage, 'shoppingTab');

    // 가격비교 전용: 쇼핑 화면 안에서 실제 키워드로 다시 검색
    if (isSpecial) {
      try {
        await this._searchResultKeyword(shoppingResultPage, keyword);
        await crawlerUtil.waitTillHTMLRendered(shoppingResultPage);
      } catch (e: any) {
        crawlerUtil.log(`쇼핑 화면에서 키워드 재검색에 실패했습니다: ${e?.message ?? e}`);
      }
    }

    crawlerUtil.log('검색 결과 페이지 URL: ' + shoppingResultPage?.url());
    if (!shoppingResultPage?.url().includes('msearch')) {
      isPc = true;
      isMobile = false;
    }

    await crawlerUtil.waitTillHTMLRendered(shoppingResultPage);
    await this.assertNotLoginRedirectBeforeProductClick(shoppingResultPage, 'shoppingList');
    const pageContent = await shoppingResultPage.content();

    // 예전에는 여기서 무조건 새로고침을 했다. 그런데 새로고침은 쇼핑 검색 주소를 다시 직접
    // 요청하는 것이라, 검색창을 거쳐 들어온 흔적이 사라진다. 그 뒤로는 페이지를 넘겨도
    // 번호만 바뀌고 상품 목록이 오지 않는다. 사람이 손으로 할 때는 하지 않는 동작이라 뺐다.

    const isNonSearched = pageContent.includes('검색 결과가 없습니다.');
    const isLimit = pageContent.includes('일시적으로 제한');

    if (isNonSearched) {
      await crawlerUtil.waitTillHTMLRendered(shoppingResultPage);
      await shoppingResultPage.reload({ waitUntil: 'networkidle2', timeout: 1000 * 60 * 1 });
      crawlerUtil.log('검색결과 미노출 에러입니다. 새로고침을 1회 더 진행하겠습니다.');
    }

    if (isLimit) {
      await crawlerUtil.waitTillHTMLRendered(shoppingResultPage);
      crawlerUtil.log('페이지 일시적 제한입니다. 대기 후 진행합니다. ');
      await shoppingResultPage.reload({ waitUntil: 'networkidle2', timeout: 1000 * 60 * 5 });
      await shoppingDetailPage?.close();
      await page.bringToFront();
      await crawlerUtil.autoScroll(page, '', 200, 200, 3000).catch(console.error);
      shoppingResultPage = await crawlerUtil.getNewPageByClick({ browser, page, linkElement: shoppingTabElement });
      await crawlerUtil.waitTillHTMLRendered(shoppingResultPage!);
    }

    // ============================================================
    // 플러스스토어: 스토어 안에서 키워드를 다시 검색한 뒤 아래로 계속 스크롤하며 찾는다
    // ============================================================
    if (isPlus) {
      crawlerUtil.log('플러스스토어 검색으로 진입합니다.');
      try {
        await this._switchToPlusStoreSearch(shoppingResultPage!);
        await this._searchResultKeyword(shoppingResultPage!, keyword);
        await crawlerUtil.waitTillHTMLRendered(shoppingResultPage!);
      } catch (e: any) {
        crawlerUtil.log(`플러스스토어에서 키워드 재검색에 실패했습니다: ${e?.message ?? e}`);
      }
      await crawlerUtil.waitTillHTMLRendered(shoppingResultPage!);

      // 스크롤 횟수: 설정(plusMaxScroll)이 있으면 그 값, 없으면 공용 기본값
      const plusMaxScroll = Number(setting.plusMaxScroll) || DEFAULT_PLUS_MAX_SCROLL;
      let plusScrollsDone = 0;
      // 판매처가 지정되면 아래에서 상품을 눌러도 되지 않으므로 그대로 스크롤을 이어간다.
      // 그래도 "찾기는 했다"는 사실은 남겨서, 루프를 다 돌았을 때 실패로 잘못 보고하지 않게 한다.
      let plusFoundRankInfo: RankInfo | undefined;

      for (let i = 0; i < plusMaxScroll; i++) {
        plusScrollsDone = i + 1;
        await crawlerUtil.autoScroll(shoppingResultPage!, '', 200, 200, 3000).catch(console.error);
        await this.assertNotLoginRedirectBeforeProductClick(shoppingResultPage, 'shoppingList');

        const itemsSelector = '*[class*=basicProductCard_basic_product_card]';
        const items = (await shoppingResultPage?.$$(itemsSelector)) ?? [];
        const { itemLinkElement, itemElement, itemIndex, rankPosition, adExcludedIndex } =
          await this.findTargetInProductList(items, isMobile, itemName, isIncludeAds(setting), isPlus);
        const isFoundTarget = !!itemElement;

        // 상품 못찾음 -> 계속 스크롤
        if (!isFoundTarget) {
          crawlerUtil.log('플러스 스토어에서 상품을 찾지 못하여 계속 스크롤하겠습니다.');
          continue;
        }

        // [순위 보고 유지] 플러스스토어는 페이지를 넘기지 않고 한 목록을 늘려가므로 페이지 번호는 항상 1이다.
        const itemRank = await this.extractProductRankByElementHandle(itemLinkElement);
        plusFoundRankInfo = {
          pageNumber: 1,
          rankPosition: Number(itemRank) || rankPosition || itemIndex || 0,
          // 플러스스토어는 한 목록을 늘려가므로 목록 안에서의 광고 제외 자리가 곧 전체 순위다.
          rankAbsolute: adExcludedIndex ?? 0,
        };

        // 타겟 찾음 & 판매처 없음 (판매처가 지정된 경우 플러스스토어에서는 누르지 않고 계속 스크롤한다)
        if (isFoundTarget && !purchaseName) {
          crawlerUtil.log(`[플러스 스토어에서 타겟상품을 찾았습니다.] ${plusFoundRankInfo.rankPosition}번째 상품입니다.`);
          await crawlerUtil.waitRandom(shoppingResultPage!, 10, 13);
          purchaseDetailPage = await this.getProductDestination(
            await crawlerUtil.getNewPageByClick({
              browser, page: shoppingResultPage!, linkElement: itemLinkElement,
              requireProductTargetBinding: true, expectedProductId: itemName,
            }),
          );
          await purchaseDetailPage?.bringToFront();
          purchaseDetailPage = await this._settleOpenedProductPage(browser, purchaseDetailPage, shoppingResultPage!, itemLinkElement, itemName);
          return { shoppingResultPage, purchaseDetailPage, rankInfo: plusFoundRankInfo };
        }
      }

      // 상품을 보기는 했으면 순위만 남긴다. 한 번도 못 봤을 때만 실패 키워드로 보고한다.
      if (plusFoundRankInfo) return { shoppingResultPage, rankInfo: plusFoundRankInfo };
      return {
        shoppingResultPage,
        failed: {
          pagesScanned: plusScrollsDone,
          reason: `플러스스토어에서 ${plusScrollsDone}회 스크롤까지 상품을 찾지 못함`,
        },
      };
    }

    // ============================================================
    // 일반·가격비교: 페이지를 넘기며 찾는다
    // 최대 페이지 수: 설정(maxPages)이 있으면 그 값, 없으면 공용 기본값
    // ============================================================
    const MAX_PAGES = Number(setting.maxPages) || DEFAULT_MAX_PAGES;
    let pagesScanned = 0;
    // [실패 키워드 추적 유지] 실제로 상품이 보인 "서로 다른 목록"만 센다.
    // - 접속 제한 화면처럼 상품이 하나도 없는 화면은 세지 않는다(잘못된 자동 OFF 방지).
    // - 마지막 페이지를 넘기면 네이버는 오류 대신 같은 목록을 계속 돌려준다. 이미 본 목록이 2번 연달아
    //   다시 나오면 더 볼 페이지가 없는 것으로 보고 찾기를 끝낸다(끝없이 같은 페이지를 도는 것 방지).
    const seenLists = new Set<string>();
    let repeatedListStreak = 0;
    // 앞 페이지들에서 지나온 "광고가 아닌 상품" 수. 광고를 뺀 전체 순위를 매기는 기준이다.
    // 페이지마다 광고 개수가 달라서 "(페이지-1)×40" 같은 계산으로는 맞출 수 없다.
    let nonAdSeenBefore = 0;

    // 보기 방식을 먼저 이미지형으로 바꾼다. 기본값인 리스트형에서는 다음 페이지를 눌러도
    // 상품 목록 요청이 막혀 번호만 바뀐다. 모바일에는 이 버튼이 없다.
    if (!isMobile) await this._switchToImageView(shoppingResultPage!);

    for (let i = 0; i < MAX_PAGES; i++) {
      pagesScanned = i + 1;
      await crawlerUtil.waitRandom(shoppingResultPage!, 5, 10).catch(console.error);
      await crawlerUtil.autoScroll(shoppingResultPage!, '', 200, 200).catch(console.error);
      await crawlerUtil.waitTillHTMLRendered(page);
      await this.assertNotLoginRedirectBeforeProductClick(shoppingResultPage, 'shoppingList');

      // 이미지형 목록이 먼저다. 리스트형에서는 2페이지가 오지 않아 이미지형으로 바꿔 두기 때문이다.
      // 그래도 리스트형으로 남아 있을 때가 있으니 예전 셀렉터도 뒤에 남겨 둔다.
      let items: ElementHandle<Element>[] = [];
      let listKind = '';
      for (const [kind, itemsSelector] of [
        ['이미지형', 'ul[class*=imgList_search_list] > li'],
        ['리스트형', '*[class*=basicList_list_basis] > div > div'],
      ] as const) {
        items = (await shoppingResultPage?.$$(itemsSelector)) ?? [];
        if (items.length > 0) {
          listKind = kind;
          break;
        }
      }
      // 리스트형으로 남아 있으면 다음 페이지에서 418 로 막힌다. 막히고 나서 추측하지 않도록 미리 알린다.
      if (listKind === '리스트형') crawlerUtil.log('[진단] 목록이 리스트형입니다. 다음 페이지가 오지 않을 수 있습니다.');
      // 지금 모바일 쇼핑 목록은 구조가 달라 위 셀렉터로 잡히지 않는다. 하나도 없을 때만 모바일용 셀렉터를 쓴다.
      if (items.length === 0 && isMobile) items = await this._findMobileProductItems(shoppingResultPage!);
      const listSignature = items.length > 0 ? await this._readListSignature(items) : '';
      if (listSignature) {
        repeatedListStreak = seenLists.has(listSignature) ? repeatedListStreak + 1 : 0;
        seenLists.add(listSignature);
        if (repeatedListStreak >= 2) {
          crawlerUtil.log(`페이지를 넘겨도 같은 상품 목록이 계속 나옵니다. ${seenLists.size}페이지가 마지막 페이지로 판단됩니다.`);
          return {
            shoppingResultPage,
            failed: { pagesScanned: seenLists.size, reason: `${seenLists.size}페이지(마지막 페이지)까지 상품을 찾지 못함` },
          };
        }
      }

      const { itemLinkElement, itemElement, itemTotalCount, itemIndex, rankPosition, adExcludedIndex, nonAdCount, adCount } =
        await this.findTargetInProductList(items, isMobile, itemName, isIncludeAds(setting), isPlus);
      const isFoundTarget = !!itemElement;

      // 상품 목록 자체가 없으면 결과 화면이 아니다. 다음 페이지 버튼도 당연히 없으니 여기서 끝낸다.
      if (items.length === 0) {
        crawlerUtil.log(`상품 목록이 보이지 않습니다. 결과 화면이 아닌 것 같습니다. (현재: ${shoppingResultPage?.url()})`);
        await this._logMissingListDiagnostics(shoppingResultPage);
        return { shoppingResultPage };
      }

      // 화면이 알려주는 페이지 번호를 쓴다. 주소에 pagingIndex 가 없는 1페이지도 이걸로 읽힌다.
      const shownPageNumber =
        this._readPagingIndex(shoppingResultPage?.url()) ??
        (await this._readActivePageNumber(shoppingResultPage!)) ??
        pagesScanned;
      crawlerUtil.log(
        `${shownPageNumber}페이지: 상품 ${items.length}개 중 광고 ${adCount ?? 0}개를 순위에서 뺐습니다.`,
      );

      // 상품 못찾음 -> 다음페이지
      if (!isFoundTarget) {
        nonAdSeenBefore += nonAdCount ?? items.length;
        crawlerUtil.log('상품을 찾지 못해서 다음 페이지로 넘어가겠습니다.');
        // 목록만 훑고 바로 넘기는 건 사람이 하는 모양이 아니라, 여기저기 스크롤하다가 넘긴다.
        await this._scrollAroundRandomly(shoppingResultPage!);
        try {
          await this._clickNextPageInShoppingResultPage(shoppingResultPage!, setting);
        } catch (e: any) {
          // [실패 키워드 보고 유지] 상품 목록은 보이는데 다음 페이지 버튼이 없으면 마지막 페이지까지 다 본 것이다.
          // 예외는 그대로 올리되, 컨트롤러가 실패 키워드로 보고할 수 있게 정보만 실어 둔다.
          // (일시적인 클릭·이동 실패, 접속 제한처럼 상품이 하나도 안 보이는 화면은 싣지 않는다
          //  → 키워드가 잘못 자동 OFF 되지 않는다)
          if (e && typeof e === 'object' && !isProductDestinationFailure(e) && items.length > 0) {
            const nextPageSelector = await this._findNextPageSelector(shoppingResultPage, shownPageNumber + 1).catch(
              () => null,
            );
            if (!nextPageSelector) {
              e.failedSearchInfo = { pagesScanned, reason: `${pagesScanned}페이지에서 다음 페이지 없음` } as FailedSearchInfo;
            }
          }
          throw e;
        }
        continue;
      }

      // [순위 보고 유지] 페이지 번호는 주소의 pagingIndex 가 있으면 그 값, 없으면 넘긴 횟수 기준
      const rankInfo: RankInfo = {
        pageNumber: shownPageNumber,
        rankPosition: rankPosition ?? itemIndex ?? 0,
        rankAbsolute: adExcludedIndex ? nonAdSeenBefore + adExcludedIndex : 0,
      };
      if (rankInfo.rankAbsolute) {
        crawlerUtil.log(`[순위] 광고를 빼고 세면 전체 ${rankInfo.rankAbsolute}위입니다.`);
      }

      // 타겟 찾음 & 판매처 없음
      if (isFoundTarget && !purchaseName) {
        crawlerUtil.log(`[타겟상품을 찾았습니다.] ${i + 1}번 페이지의 ${itemTotalCount}개의 상품 중 ${itemIndex}번째 상품입니다.`);
        await crawlerUtil.waitRandom(shoppingResultPage!, 10, 13);
        purchaseDetailPage = await this.getProductDestination(
          await crawlerUtil.getNewPageByClick({
            browser, page: shoppingResultPage!, linkElement: itemLinkElement,
            requireProductTargetBinding: true, expectedProductId: itemName,
          }),
        );
        await purchaseDetailPage?.bringToFront();
        purchaseDetailPage = await this._settleOpenedProductPage(browser, purchaseDetailPage, shoppingResultPage!, itemLinkElement, itemName);
        return { shoppingResultPage, purchaseDetailPage, rankInfo };
      }

      // 타겟 찾음 & 판매처 있음
      if (isFoundTarget && purchaseName) {
        crawlerUtil.log(`[타겟상품을 찾았습니다.] ${i + 1}번 페이지의 ${itemTotalCount}개의 상품 중 ${itemIndex}번째 상품입니다.`);
        await crawlerUtil.waitRandom(shoppingResultPage!, 10, 13);

        try {
          // 클린·히든: 상품 제목 링크 클릭
          if (userMe.logicType === 'clean' || userMe.logicType === 'hidden') {
            shoppingDetailPage = await this.getProductDestination(
              await crawlerUtil.getNewPageByClick({
                browser, page: shoppingResultPage!, linkElement: itemLinkElement,
                requireProductTargetBinding: true, expectedProductId: itemName,
              }),
            );
          }
          // 정밀: 상품 썸네일 클릭
          if (userMe.logicType === 'detail') {
            const thumbnailSelector = isPc ? 'a[class^=thumbnail_thumb__]' : '*[class*=_img_area__] img';
            const thumbnailElement = await itemElement?.$(thumbnailSelector);
            shoppingDetailPage = await this.getProductDestination(
              await crawlerUtil.getNewPageByClick({
                browser, page: shoppingResultPage!, linkElement: thumbnailElement,
                requireProductTargetBinding: true, expectedProductId: itemName,
              }),
            );
          }

          if (isPc) {
            crawlerUtil.log('쇼핑 상세 페이지: ' + shoppingDetailPage?.url());
            purchaseDetailPage = (await this._findPurchaseItemByPc(browser, shoppingDetailPage!, purchaseName, setting)) || undefined;
            if (!purchaseDetailPage) {
              crawlerUtil.log('판매처 상세페이지를 찾지 못했습니다.');
              // 판매처 탭이 없으면 더 진행할 수 없다 → 아래 "판매처 이름이 올바르게…" 오류로 끝난다
              throw new Error('판매처 상세페이지를 찾지 못했습니다.');
            }
            await purchaseDetailPage.bringToFront();

            if (!purchaseDetailPage.url().includes('cr.shopping.naver.')) {
              crawlerUtil.log('자사몰 스토어로 이동중입니다. 추가 대기하겠습니다.');
              await crawlerUtil.waitRandom(purchaseDetailPage, 5, 10);
            }

            await crawlerUtil.waitTillHTMLRendered(purchaseDetailPage);
            await crawlerUtil.scrollBy(purchaseDetailPage, 'normal', 50, 1, 'down');

            // 서비스 접속 불가 처리
            if (await purchaseDetailPage.evaluate(() => document.body.innerText.includes('현재 서비스 접속이 불가합니다'))) {
              crawlerUtil.log('서비스 접속이 불가합니다. 페이지 닫기 후 재접속하겠습니다.');
              await purchaseDetailPage.close();
              await shoppingDetailPage?.bringToFront();
              purchaseDetailPage = (await this._findPurchaseItemByPc(browser, shoppingDetailPage!, purchaseName, setting)) || undefined;
            }

            // 상품 미존재 처리
            if (await purchaseDetailPage?.evaluate(() => document.body.innerText.includes('상품이 존재하지 않습니다'))) {
              crawlerUtil.log('상품 미존재 메시지가 발생했습니다. 캐시 무시 후 새로고침합니다.');
              await purchaseDetailPage!.setCacheEnabled(false);
              await purchaseDetailPage!.reload({ waitUntil: ['networkidle0'] as any });
              await purchaseDetailPage!.setCacheEnabled(true);
              await crawlerUtil.waitTillHTMLRendered(purchaseDetailPage!);
            }

            return { shoppingResultPage, shoppingDetailPage, purchaseDetailPage, rankInfo };
          }

          if (isMobile) {
            const pages = await this._findPurchaseItemByMobile(browser, shoppingDetailPage!, purchaseName, setting);
            purchaseDetailPage = pages?.purchaseDetailPage;
            totalShoppingDetailPage = pages?.totalShoppingDetailPage;
            return { shoppingResultPage, shoppingDetailPage, purchaseDetailPage, totalShoppingDetailPage, rankInfo };
          }

          throw new Error('판매처가 입력 되었으나, 페이지 세팅값(PC/MOBILE)이 제대로 설정되어 있지 않습니다.');
        } catch (e) {
          rethrowProductDestinationFailure(e);
          console.error(e);
        }
        throw new Error('판매처 이름이 올바르게 입력되지 않아서 작동을 중지합니다.');
      }
    }

    // [실패 키워드 보고 유지] 최대 페이지까지 봤는데 없었다.
    // 단, 실제로 서로 다른 상품 목록을 그만큼 본 경우에만 실패로 알린다(잘못된 자동 OFF 방지).
    if (seenLists.size >= MAX_PAGES) {
      return {
        shoppingResultPage,
        failed: { pagesScanned, reason: '상품을 찾지 못함' },
      };
    }
    crawlerUtil.log(
      `${pagesScanned}번 확인했지만 실제로 본 상품 목록은 ${seenLists.size}페이지뿐입니다(페이지가 넘어가지 않았거나 상품이 표시되지 않음). 실패 키워드로 보고하지 않고 이번 회차를 마칩니다.`,
    );
    return { shoppingResultPage };
  }

  /**
   * 지금 보고 있는 상품 목록이 앞에서 본 목록과 같은지 가리기 위한 값.
   * 광고는 같은 것이 여러 페이지에 나오거나 볼 때마다 바뀔 수 있으므로 빼고, 일반 상품의 번호만 이어 붙여 비교한다.
   * 일반 상품이 하나도 없으면 빈 문자열을 돌려준다.
   */
  private async _readListSignature(items: ElementHandle<Element>[]): Promise<string> {
    const ids = await Promise.all(
      items.map((item) =>
        item
          .evaluate((el: any) => {
            if (el.querySelector('*[class*=adProduct]')) return '';
            const link = el.querySelector('a[data-shp-contents-id]');
            const id = link?.getAttribute('data-shp-contents-id') || el.id || (el.innerText || '').slice(0, 30);
            return String(id).startsWith('nad-') ? '' : String(id);
          })
          .catch(() => ''),
      ),
    );
    return ids.filter(Boolean).join(',');
  }

  // ──────────────── 체류 로직 공용 동작 ────────────────

  isSmartStore(page: Page): boolean {
    return !!page.url()?.includes('smartstore.naver.com');
  }

  /** 스마트스토어 상품 탭(상세정보·리뷰·Q&A…)을 무작위 순서로 하나씩 누른다. */
  async 상품상세페이지랜덤메뉴클릭({ page, isMobile, scrollHeight }: { page: Page; isMobile: boolean; scrollHeight: number }) {
    const menuSelector = isMobile
      ? '#_productTabContainer li[role*=presentation] a'
      : '#_productTabContainer *[role*="menubar"] li';
    const menuItems = shuffle(await page.$$(menuSelector));
    for (let i = 0; i < menuItems?.length; i++) {
      const menuItem = menuItems[i];
      const menuItemText = await menuItem.evaluate((elem: any) => elem.innerText);
      await crawlerUtil.scrollBy(page, 'normal', scrollHeight, 1, 'down');
      crawlerUtil.log(`스마트스토어 ${menuItemText} 메뉴 클릭`);
      await menuItem.focus();
      await menuItem.click().catch(console.error);
      await crawlerUtil.delay(500);
    }
  }

  /** 스마트스토어 "상세정보 펼쳐보기" 버튼을 누른다. 이 탭에서 뜨는 얼럿은 이후 자동으로 확인 처리된다. */
  async 스마트스토어더보기버튼클릭({ page }: { page: Page }) {
    try {
      const isSmartStore = page.url()?.includes('smartstore.naver.com');
      page.on('dialog', async (dialog) => {
        console.log(`Dialog type: ${dialog.type()}, message: ${dialog.message()}`);
        // 탭을 열 때 붙은 처리기가 먼저 닫았으면 여기서는 실패한다(그 경우 무시)
        await dialog.accept().catch(() => {});
      });
      if (isSmartStore) {
        const moreButtonSelector = 'button[data-shp-area="detailitm.more"]';
        await crawlerUtil.scrollBySelector(page, moreButtonSelector);
        await crawlerUtil.waitTillHTMLRendered(page);
        await page.waitForSelector(moreButtonSelector);
        await crawlerUtil.focus(page, moreButtonSelector);
        await page.click(moreButtonSelector);
        crawlerUtil.log('상세페이지 펼쳐보기 버튼을 눌렀습니다.');
      }
    } catch (e) {
      console.log('스마트 스토어 더보기 버튼이 없거나 클릭에 실패했습니다.');
      console.error(e);
    }
  }

  async 페이지높이측정({ page, setting, isTestMode = false }: { page: Page; setting: any; isTestMode?: boolean }) {
    crawlerUtil.log('[페이지 높이 측정 시작]');
    const { distance, delay } = crawlerUtil.getScrollValue(setting.scrollSpeed);
    await crawlerUtil.waitTillHTMLRendered(page, 5 * 1000);
    await crawlerUtil.scrollTo(page, 'top');
    await crawlerUtil.autoScroll(page, '', delay, isTestMode ? 1200 : distance);
    await crawlerUtil.waitTillHTMLRendered(page, 5 * 1000);
    await crawlerUtil.scrollTo(page, 'bottom');
    await crawlerUtil.scrollTo(page, 'top');
    const totalScrollHeight = Math.round(await page.evaluate(() => document.body.scrollHeight));
    const oneHalfScrollHeight = Math.round(totalScrollHeight / 2);
    const oneThirdScrollHeight = Math.round(totalScrollHeight / 3);
    crawlerUtil.log(`[페이지 높이 측정 완료] 전체: ${totalScrollHeight}px, 1/2: ${oneHalfScrollHeight}px, 1/3: ${oneThirdScrollHeight}px`);
    return { totalScrollHeight, oneHalfScrollHeight, oneThirdScrollHeight };
  }

  /** [프로젝트 고유 기능 유지] 상품 옵션을 무작위로 골라 본다. 설정에서 끄면 건너뛴다. */
  private async _selectProductOptionRandom(page: Page, setting: any) {
    if (setting?.selectProductOption === 'N') return;
    await selectRandomProductOptions(page);
  }

  // ──────────────── 클린로직 ────────────────

  async 클린로직({ page, setting, isTestMode, isMobile, minWaitTime1, maxWaitTime1, minWaitTime2, maxWaitTime2 }: DwellParams) {
    const isSmartStore = page.url()?.includes('smartstore.naver.com');
    crawlerUtil.log('[클린로직실행]');
    await page.bringToFront();

    await this.스마트스토어더보기버튼클릭({ page });
    const { totalScrollHeight, oneHalfScrollHeight } = await this.페이지높이측정({ page, setting, isTestMode });

    crawlerUtil.log('0. 페이지 중간 지점으로 스크롤');
    await crawlerUtil.scrollBy(page, 'normal', oneHalfScrollHeight, 1, 'down');

    crawlerUtil.log('1. [스크롤을 위, 아래로 랜덤 자연스럽게 진행 + 3-5초 랜덤대기시간 ] * 4회');
    await crawlerUtil.scrollRandom(page, totalScrollHeight, 4, 3, 5);

    crawlerUtil.log(`2. [1차 반영] ${minWaitTime1}~${maxWaitTime1}초 랜덤체류 및 랜덤클릭 진행하겠습니다.`);
    if (isTestMode) await crawlerUtil.waitRandom(page, 0, 2);
    else await crawlerUtil.waitRandom(page, minWaitTime1, maxWaitTime1);

    if (isSmartStore) {
      crawlerUtil.log('2. 스마트스토어 메뉴를 하나씩 클릭하겠습니다.');
      await this.상품상세페이지랜덤메뉴클릭({ page, scrollHeight: oneHalfScrollHeight, isMobile });
    }

    crawlerUtil.log(`3. [2차반영] ${minWaitTime2}~${maxWaitTime2}초 랜덤체류 진행하겠습니다.`);
    if (isTestMode) await crawlerUtil.waitRandom(page, 0, 2);
    else await crawlerUtil.waitRandom(page, minWaitTime2, maxWaitTime2);

    crawlerUtil.log('4. [스크롤을 위, 아래로 랜덤 자연스럽게 진행 + 3-5초 랜덤대기시간 ] * 2회');
    await crawlerUtil.scrollRandom(page, totalScrollHeight, 2, 3, 5);

    crawlerUtil.log('5. 처음부터 끝까지 스크롤하겠습니다. + 2~3초 체류');
    await crawlerUtil.scrollTo(page, 'top');
    const { delay, distance } = crawlerUtil.getScrollValue(setting.scrollSpeed);
    await crawlerUtil.autoScroll(page, '', delay, isTestMode ? 1200 : distance);
    await crawlerUtil.waitRandom(page, 2, 3);

    crawlerUtil.log('[클린로직실행 완료]');
  }

  // ──────────────── 정밀로직 ────────────────

  async 정밀로직({ page, setting, isTestMode, isMobile, minWaitTime1, maxWaitTime1, minWaitTime2, maxWaitTime2 }: DwellParams) {
    crawlerUtil.log('[정밀로직실행]');
    await page.bringToFront();

    const { delay, distance } = crawlerUtil.getScrollValue(setting.scrollSpeed);
    const step = isTestMode ? 1200 : distance;

    await this.스마트스토어더보기버튼클릭({ page });
    const { oneHalfScrollHeight, oneThirdScrollHeight } = await this.페이지높이측정({ page, setting, isTestMode });

    // [프로젝트 고유 기능 유지] 옵션 선택. 바로 뒤 단계가 맨 위로 올라가 다시 훑으므로 스크롤 위치에 영향이 없다.
    await this._selectProductOptionRandom(page, setting);

    crawlerUtil.log(`1. [1차반영] ${minWaitTime1}~${maxWaitTime1}초 랜덤체류 진행하겠습니다.`);
    if (isTestMode) await crawlerUtil.waitRandom(page, 0, 2);
    else await crawlerUtil.waitRandom(page, minWaitTime1, maxWaitTime1);

    crawlerUtil.log('2. 처음부터 끝까지 스크롤하겠습니다.');
    await crawlerUtil.scrollTo(page, 'top');
    await crawlerUtil.autoScroll(page, '', delay, step);

    const randomCount1 = random(2, 4);
    crawlerUtil.log(`3. 총 ${randomCount1}회 페이지 절반까지 스크롤하겠습니다.`);
    for (let i = 0; i < randomCount1; i++) {
      await crawlerUtil.scrollTo(page, 'top');
      await crawlerUtil.autoScroll(page, '', delay, step, oneHalfScrollHeight);
    }

    crawlerUtil.log('4. 처음부터 끝까지 스크롤하겠습니다.');
    await crawlerUtil.scrollTo(page, 'top');
    await crawlerUtil.autoScroll(page, '', delay, step);

    const randomCount2 = random(2, 4);
    crawlerUtil.log(`5. 총 ${randomCount2}회 페이지 1/3까지 스크롤하겠습니다.`);
    for (let i = 0; i < randomCount2; i++) {
      await crawlerUtil.scrollTo(page, 'top');
      await crawlerUtil.autoScroll(page, '', delay, step, oneThirdScrollHeight);
    }

    crawlerUtil.log('6. 10~20초 랜덤체류 및 랜덤클릭 진행하겠습니다.');
    if (isTestMode) await crawlerUtil.waitRandom(page, 0, 2);
    else await crawlerUtil.waitRandom(page, 10, 20);

    crawlerUtil.log(`7. [2차반영] ${minWaitTime2}~${maxWaitTime2}초 랜덤체류 진행하겠습니다.`);
    if (isTestMode) await crawlerUtil.waitRandom(page, 0, 2);
    else await crawlerUtil.waitRandom(page, minWaitTime2, maxWaitTime2);

    const randomCount3 = random(1, 2);
    crawlerUtil.log(`8. 총 ${randomCount3}회 페이지 절반까지 스크롤하겠습니다.`);
    for (let i = 0; i < randomCount3; i++) {
      await crawlerUtil.scrollTo(page, 'top');
      await crawlerUtil.autoScroll(page, '', delay, step, oneHalfScrollHeight);
    }

    crawlerUtil.log('9. 처음부터 끝까지 스크롤하겠습니다.');
    await crawlerUtil.scrollTo(page, 'top');
    await crawlerUtil.autoScroll(page, '', delay, step);

    if (this.isSmartStore(page)) {
      crawlerUtil.log('2. 스마트스토어 메뉴를 하나씩 클릭하겠습니다.');
      await this.상품상세페이지랜덤메뉴클릭({ page, scrollHeight: oneHalfScrollHeight, isMobile });
    }

    const randomCount4 = random(1, 2);
    crawlerUtil.log(`8. 총 ${randomCount4}회 페이지 1/3까지 스크롤하겠습니다.`);
    for (let i = 0; i < randomCount4; i++) {
      await crawlerUtil.scrollTo(page, 'top');
      await crawlerUtil.autoScroll(page, '', delay, step, oneThirdScrollHeight);
    }

    crawlerUtil.log('[정밀로직실행 완료]');
  }

  // ──────────────── 히든로직과 그 하위 동작 ────────────────
  // 하위 동작은 모두 스마트스토어 주소일 때만 움직이고, 실패해도 로그만 남기고 다음 단계로 넘어간다.

  async 타겟스토어의다른상품클릭({ page, minWaitTime, maxWaitTime }: {
    browser: Browser; page: Page; minWaitTime: number; maxWaitTime: number; setting: any;
  }) {
    try {
      if (!this.isSmartStore(page)) return;
      crawlerUtil.log('[타겟스토어의다른상품클릭] 시작');
      const elements = await page.$$('a[href*="/products/"]');
      if (isEmpty(elements)) {
        return crawlerUtil.log('타겟스토어에 다른 상품 섹션이 없습니다.');
      }
      const randomElement = sample(elements)!;
      await crawlerUtil.clickByElemHandle(page, randomElement);
      await crawlerUtil.waitRandom(page, minWaitTime, maxWaitTime);
      crawlerUtil.log('[타겟스토어의다른상품클릭] 완료');
    } catch (e: any) {
      crawlerUtil.log(`[타겟스토어의다른상품클릭] 에러: ${e.message}`);
    }
  }

  /**
   * 화면에 다시 말을 걸 수 있을 때까지 기다린다.
   *
   * 장바구니처럼 다른 주소로 넘어가는 버튼을 누르고 나면 잠깐 프레임이 떨어져 나가는데, 그 틈에
   * 무엇을 물어보면 "detached Frame" 오류가 난다. 금방 새 프레임이 붙으니 그때까지만 기다린다.
   */
  private async _waitPageUsable(page: Page, timeoutMs = 15000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (page.isClosed()) return false;
      if (await page.evaluate(() => true).catch(() => false)) return true;
      await crawlerUtil.delay(500);
    }
    return false;
  }

  async 타겟스토어랜덤상품클릭({ page, minWaitTime, maxWaitTime }: { page: Page; setting: any; minWaitTime: number; maxWaitTime: number }) {
    try {
      if (!this.isSmartStore(page)) return;
      crawlerUtil.log('[타겟스토어랜덤상품클릭] 시작');

      // 예전에는 클릭 집계 코드(lst.product)를 클래스처럼 찾았다. 그런 클래스는 없어서 늘 빗나갔고,
      // 셀렉터를 30초 기다리다 실패하는 바람에 체류 시간만 버렸다. 스토어 어느 화면이든 상품 링크는
      // /products/ 를 달고 있으니 그걸로 고른다.
      const here = page.url().split('?')[0];
      const candidates: ElementHandle<Element>[] = [];
      for (const link of await page.$$('a[href*="/products/"]')) {
        const href = await link.evaluate((el: any) => el.href).catch(() => '');
        if (href && href.split('?')[0] !== here) candidates.push(link);
      }

      const randomElement = sample(candidates);
      if (!randomElement) {
        return crawlerUtil.log('[타겟스토어랜덤상품클릭] 실패: 지금 보고 있는 상품 말고는 고를 게 없습니다.');
      }

      // 주소를 직접 치고 들어가면 눌러서 왔다는 흔적이 남지 않는다. 링크를 눌러 들어간다.
      await randomElement.evaluate((el: any) => el.scrollIntoView({ block: 'center' })).catch(() => {});
      await crawlerUtil.delay(500);
      await this._clickAndWaitNavigation(page, randomElement);
      await crawlerUtil.waitRandom(page, minWaitTime, maxWaitTime);
      crawlerUtil.log(`[타겟스토어랜덤상품클릭] 완료 (현재: ${page.url()})`);
    } catch (e: any) {
      crawlerUtil.log(`[타겟스토어랜덤상품클릭] 에러: ${e.message}`);
    }
  }

  async 히든로직({
    browser, page, keyword, isTestMode, minWaitTime1, maxWaitTime1, minWaitTime2, maxWaitTime2, setting,
  }: DwellParams & { browser: Browser; keyword: string }) {
    await page.bringToFront();
    crawlerUtil.log('[히든로직실행]');

    crawlerUtil.log('[01. 하단 끝까지 스크롤]');
    const { delay, distance } = crawlerUtil.getScrollValue(setting.scrollSpeed);
    await crawlerUtil.scrollTo(page, 'top');
    await crawlerUtil.autoScroll(page, '', delay, isTestMode ? 1200 : distance);

    crawlerUtil.log('[02. 상세정보 펼쳐보기 클릭]');
    await this.스마트스토어더보기버튼클릭({ page });

    crawlerUtil.log('[03. 1차반영]');
    await crawlerUtil.waitRandom(page, minWaitTime1, maxWaitTime1);

    crawlerUtil.log('[04. 페이지 전체 높이 측정]');
    const { oneHalfScrollHeight, oneThirdScrollHeight } = await this.페이지높이측정({ page, setting, isTestMode });

    crawlerUtil.log('[05. 검색 키워드 위치까지 스크롤]');
    await crawlerUtil.키워드위치로포커스이동(page, keyword);

    // [프로젝트 고유 기능 유지] 옵션 선택. 뒤의 07 단계가 맨 위에서 다시 시작하므로 스크롤 위치에 영향이 없다.
    await this._selectProductOptionRandom(page, setting);

    crawlerUtil.log('[06. 2차 반영]');
    if (isTestMode) await crawlerUtil.waitRandom(page, 0, 2);
    else await crawlerUtil.waitRandom(page, minWaitTime2, maxWaitTime2);

    crawlerUtil.log('[07. (1/2, 1/3 스크롤 중 랜덤 스크롤 + 1~3초 랜덤체류] * 2회 반복');
    await crawlerUtil.페이지랜덤높이까지스크롤({
      page, heights: [oneHalfScrollHeight, oneThirdScrollHeight],
      minRepeatCount: 2, maxRepeatCount: 2, minWaitTime: 1, maxWaitTime: 3, setting,
    });

    crawlerUtil.log('[08. 타겟 스토어의 다른 제품 랜덤클릭 + 5~10초 체류]');
    await this.타겟스토어의다른상품클릭({ browser, page, minWaitTime: 5, maxWaitTime: 10, setting });

    // (구) 전체상품 메뉴 클릭 단계는 뺐다. 스마트스토어에 li[class*=all] 메뉴가 더 이상 없어
    // 매번 셀렉터 오류로 끝났고, 실패하면 체류 시간도 생기지 않아 하는 일이 없었다.

    crawlerUtil.log('[09. 랜덤상품 클릭 + 5~10초 체류]');
    await this.타겟스토어랜덤상품클릭({ page, setting, minWaitTime: 5, maxWaitTime: 10 });

    // (구) 10. 장바구니 클릭 단계는 뺐다. 로그인하지 않은 채로 장바구니를 누르면 네이버가 로그인
    // 화면을 띄운다. 체류는 얻지 못하면서 화면만 스토어 밖으로 끌려 나갔다.
    // (구) 11. 로그인 클릭 단계도 뺐다. 로그인 화면으로 넘어가 봐야 체류로 쳐주지 않는다.

    // 히든로직은 체류를 흉내 내는 곁다리다. 마지막 이동이 어긋났다고 사이클 전체를 접을 일은 아니다.
    crawlerUtil.log('[12. 네이버 홈으로 이동]');
    await this._waitPageUsable(page);
    await crawlerUtil
      .goto(page, setting.pageType === 'pc' ? NAVER_URL.MAIN : NAVER_URL.MOBILE_MAIN)
      .catch((e: any) => crawlerUtil.log(`[12. 네이버 홈으로 이동] 실패: ${e?.message ?? e}`));

    crawlerUtil.log('[히든로직실행 완료]');
  }
}

export const knowledgeService = new KnowledgeService();
