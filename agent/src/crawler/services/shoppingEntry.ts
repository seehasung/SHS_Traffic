/**
 * 통합검색 결과에서 쇼핑으로 들어가는 길.
 *
 * 상품을 찾을 때도, 아무 말이나 검색해보는 랜덤 서핑에서도 같은 길로 들어가야 해서 따로 뺐다.
 * 쇼핑 검색 주소를 직접 치고 들어가면 "쇼핑 서비스 접속이 일시적으로 제한되었습니다" 를 맞으므로,
 * 어느 쪽이든 반드시 이 탭을 눌러서 들어간다.
 */

import type { ElementHandle, Page } from 'puppeteer-core';
import { crawlerUtil } from '../utils/crawlerUtil';

/**
 * 통합검색 결과에서 쇼핑 영역으로 들어가는 링크 후보를 우선순위대로 만든다.
 *
 * 탭 바의 "쇼핑" 탭이다. 이 탭의 href 는 /p/crd/rd 로 시작하는 클릭 추적 링크이고
 * 진짜 목적지는 u= 파라미터 안에 퍼센트 인코딩되어 들어있다. 평문 주소는 cru 속성에만 있다.
 *
 * 가격비교2/+스토어는 예전에 결과 최상단의 서비스 바로가기 카드로 들어갔다. 그 카드는 쇼핑 "홈"
 * 으로 떨어지는데, 홈 검색창은 누르면 화면 이동 없이 검색 레이어만 열려서 키워드를 넣기가 까다롭다.
 * 쇼핑 탭으로 들어가면 도착한 자리가 이미 검색 결과 화면이라 검색창이 그대로 놓여 있다.
 */
export const shoppingEntrySelectors = (isMobile: boolean): string[] => {
  // "//" 를 붙여야 search 가 msearch 에 섞여 걸리지 않는다.
  const host = isMobile ? 'msearch.shopping.naver.com' : 'search.shopping.naver.com';
  return [
    `a[role=tab][cru*="//${host}/search"]`,
    `a[role=tab][href*="%2F%2F${host}%2Fsearch"]`,
    `a[role=tab][href*="//${host}/search"]`,
  ];
};

/** 탭 바에서 글자가 "쇼핑"인 탭을 집는다. 주소 기반 셀렉터가 전부 빗나갔을 때만 쓴다. */
export const findShoppingTabByLabel = async (page: Page): Promise<ElementHandle<Element> | null> => {
  const handle = await page.evaluateHandle(() => {
    const tabs = Array.from(document.querySelectorAll('a[role=tab], .tab_menu a'));
    return tabs.find((a) => (a.textContent || '').replace('새 창 열림', '').trim() === '쇼핑') ?? null;
  });
  const element = handle.asElement() as ElementHandle<Element> | null;
  if (!element) await handle.dispose();
  return element;
};

/** 쇼핑 진입 링크를 찾을 때까지 후보 셀렉터를 번갈아 확인한다. */
export const findShoppingEntryElement = async (
  page: Page,
  isMobile: boolean,
  timeoutMs = 30000,
): Promise<{ element: ElementHandle<Element>; selector: string } | null> => {
  const selectors = shoppingEntrySelectors(isMobile);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const element = await page.$(selector).catch(() => null);
      if (element) return { element, selector };
    }
    const byLabel = await findShoppingTabByLabel(page).catch(() => null);
    if (byLabel) return { element: byLabel, selector: 'a[role=tab] (텍스트 "쇼핑")' };
    await crawlerUtil.delay(500);
  }
  return null;
};
