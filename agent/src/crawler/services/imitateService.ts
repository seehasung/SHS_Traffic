import type { Browser, Page, ElementHandle } from 'puppeteer-core';
import { sample, isEmpty, random } from 'lodash';
import { NAVER_URL } from '../constants/urls';
import { crawlerUtil } from '../utils/crawlerUtil';
import WORDS from '../constants/words';
import { findShoppingEntryElement } from './shoppingEntry';

class ImitateService {
  private async _removeLayer({ page }: { page: Page }) {
    try {
      await page.evaluate(() => {
        const layer = document.querySelector('.layer_search_tutorial');
        if (layer) layer.remove();
      });
    } catch (e) {
      console.error(e);
    }
  }

  /**
   * 모바일 메인(m.naver.com)에서 검색한다.
   * 순서는 "검색창에 입력 → 검색 버튼(.sch_btn_search) 클릭" 이다.
   * 다만 지금 m.naver.com 은 가짜 검색창을 눌러야 실제 입력창이 열리고 검색 버튼 클래스도 바뀌어 있어,
   * 그 두 곳만 현재 화면에 맞춘 보정을 둔다(입력창이 이미 보이고 버튼이 있으면 보정은 타지 않는다).
   */
  async searchOnMobileMain(page: Page, keyword: string, typeDelay: number) {
    await this._removeLayer({ page });
    await page.waitForSelector('header #query');

    const isInputVisible = await page
      .$eval('header #query', (el: any) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      })
      .catch(() => false);
    if (!isInputVisible) {
      const fakeSearchInput = await page.$('#MM_SEARCH_FAKE');
      if (fakeSearchInput) {
        await fakeSearchInput.click();
        await page.waitForSelector('header #query', { visible: true }).catch(() => {});
      }
    }

    await page.type('header #query', keyword, { delay: typeDelay });

    const searchBtn = await page.waitForSelector('.sch_btn_search', { timeout: 3000 }).catch(() => null);
    if (searchBtn) {
      await crawlerUtil.clickByElemHandle(page, searchBtn);
      return;
    }

    await Promise.all([
      page.keyboard.press('Enter'),
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 1000 * 60 * 1 }),
    ]).catch(() => {});
    await crawlerUtil.wait(page, 1);
  }

  async randomSearch(params: {
    browser: Browser; page: Page; isMobile: boolean;
    minWaitTime?: number; maxWaitTime?: number;
    minWorkCount?: number; maxWorkCount?: number;
    isGoBack?: boolean;
  }) {
    const { browser, page, isMobile, minWaitTime = 1, maxWaitTime = 1, minWorkCount = 1, maxWorkCount = 1, isGoBack = true } = params;
    try {
      await crawlerUtil.goto(page, isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN);
      const repeatCount = Math.round(Math.random() * (maxWorkCount - minWorkCount) + minWorkCount);
      crawlerUtil.log(`랜덤 검색을 총 "${repeatCount}"회 시작하겠습니다.`);
      await page.waitForSelector('#query');

      for (let i = 0; i < repeatCount; i++) {
        const randomWord = sample(WORDS)!;
        crawlerUtil.log(`"${randomWord}"를 검색하겠습니다.`);

        if (isMobile) {
          await this.searchOnMobileMain(page, randomWord, 300);
        } else {
          await page.waitForSelector('#query');
          await page.type('#query', randomWord, { delay: 300 });
          await page.keyboard.press('Enter');
        }

        await crawlerUtil.waitRandom(page, minWaitTime, maxWaitTime);
        if (isGoBack) await crawlerUtil.goBack(page);
      }
    } catch (e) {
      console.error(e);
      await crawlerUtil.goto(page, isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN);
    }
  }

  /**
   * 아무 말이나 쇼핑에서 검색해보고 목록을 훑다가 닫는다.
   *
   * 예전에는 쇼핑 검색 주소를 그대로 치고 들어갔다. 그러면 "쇼핑 서비스 접속이 일시적으로
   * 제한되었습니다" 를 맞으므로, 상품을 찾을 때와 똑같이 통합검색에서 검색하고 쇼핑 탭을 눌러 들어간다.
   * 쇼핑 탭은 새 탭으로 열리니 다 보고 나면 닫아서 원래 화면으로 돌아온다.
   */
  async searchRandomShopping({ browser, page, setting, isMobile }: { browser: Browser; page: Page; setting: any; isMobile: boolean }) {
    if (setting?.shoppingRandomSearch !== 'Y') return;

    const randomCount = random(1, 3);
    crawlerUtil.log(`쇼핑 랜덤검색을 총 ${randomCount}회 진행하겠습니다.`);

    for (let i = 0; i < randomCount; i++) {
      const randomWord = sample(WORDS)!;
      crawlerUtil.log(`"${randomWord}" 쇼핑 랜덤 검색 시작`);
      let shoppingPage: Page | undefined;
      try {
        await crawlerUtil.goto(page, isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN);
        if (isMobile) {
          await this.searchOnMobileMain(page, randomWord, 100);
        } else {
          await page.type('input[name="query"]', randomWord, { delay: 100 });
          await page.keyboard.press('Enter');
        }
        await crawlerUtil.waitRandom(page, 1, 2);

        const entry = await findShoppingEntryElement(page, isMobile, 10000);
        if (!entry) {
          crawlerUtil.log(`"${randomWord}" 검색 결과에 쇼핑 탭이 없어 건너뜁니다.`);
          continue;
        }

        shoppingPage = await crawlerUtil.getNewPageByClick({ browser, page, linkElement: entry.element });
        if (!shoppingPage) {
          crawlerUtil.log(`"${randomWord}" 쇼핑 탭을 열지 못했습니다.`);
          continue;
        }

        await crawlerUtil.waitTillHTMLRendered(shoppingPage).catch(() => {});
        await crawlerUtil.autoScroll(shoppingPage, '', 200, 200, 3000).catch(() => {});
        await crawlerUtil.waitRandom(shoppingPage, 2, 5);
        crawlerUtil.log(`"${randomWord}" 쇼핑 랜덤 검색 완료`);
      } catch (e: any) {
        crawlerUtil.log(`"${randomWord}" 쇼핑 랜덤 검색 중 문제가 생겨 건너뜁니다: ${e?.message ?? e}`);
      } finally {
        await shoppingPage?.close().catch(() => {});
        await page.bringToFront().catch(() => {});
      }
    }
  }

  async clickRandomNewsInSearchResultPage({ browser, page, setting }: { browser: Browser; page: Page; setting: any }) {
    try {
      const selector = '.lnb_menu li a[href*=news]';
      await page.waitForSelector(selector);
      await crawlerUtil.clickBySelector(page, selector);
      await crawlerUtil.autoScroll(page);
      const randomNewsLink = sample(await page.$$('.list_news .news_tit'));
      if (!isEmpty(randomNewsLink)) {
        const newPage = await crawlerUtil.getNewPageByClick({ browser, page, linkElement: randomNewsLink! });
        if (!newPage) return crawlerUtil.log('clickRandomNewsInSearchResultPage, 새로운페이지를 가져오지 못했습니다.');
        await newPage?.bringToFront();
        await crawlerUtil.autoScroll(newPage);
        await crawlerUtil.waitRandom(newPage, 3, 5);
        await newPage?.close();
        await crawlerUtil.wait(page, 1);
        await crawlerUtil.goBack(page);
      }
      await crawlerUtil.goBack(page);
      await crawlerUtil.goBack(page);
    } catch (e) {
      console.error(e);
    }
  }

  private async _randomClickMenu(page: Page, setting: any) {
    try {
      const url = page.url();
      const isMobile = setting.pageType === 'mobile';
      if (url !== 'https://www.naver.com' && url !== 'https://m.naver.com') {
        await crawlerUtil.goto(page, isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN);
      }
      if (isMobile) await this._removeLayer({ page });

      let selector = isMobile ? 'a.shs_link.ITEM' : 'a.link_service[target*=blank]:not(:has(.ico_ad))';
      // 지금 m.naver.com 에는 'a.shs_link.ITEM' 이 없다. 없을 때만 현재 화면의 메뉴 링크를 쓴다.
      if (isMobile && !(await page.$(selector))) selector = '.chm_menu li a';

      await page.waitForSelector(selector);
      const menuElements = await page.$$(selector);
      let randomMenu: ElementHandle<Element> | undefined = sample(menuElements);
      let randomMenuLink = '';
      // 지도·치지직·웹툰·책 메뉴는 다시 뽑는다
      while (randomMenu) {
        randomMenuLink = (await randomMenu.evaluate((element: any) => element.getAttribute('href'))) as string;
        if (randomMenuLink.includes('map.naver') || randomMenuLink.includes('chzzk') || randomMenuLink.includes('comic') || randomMenuLink.includes('book')) {
          randomMenu = sample(menuElements);
        } else {
          break;
        }
      }
      if (!randomMenu) return crawlerUtil.log('네이버 메인에서 임의의 메뉴를 추출하지 못했습니다.');

      const randomMenuName = await randomMenu.evaluate((node: any) => node.innerText);
      crawlerUtil.log(`"${randomMenuName}" 메뉴를 클릭하겠습니다.`);
      await crawlerUtil.clickByElemHandle(page, randomMenu);
    } catch (e) {
      console.error(e);
    }
  }

  async randomClickMenuWithScroll(params: {
    page: Page; setting: any;
    minWaitTimeBeforeScroll?: number; maxWaitTimeBeforeScroll?: number;
    minWaitTimeAfterScroll?: number; maxWaitTimeAfterScroll?: number;
  }) {
    const { page, setting, minWaitTimeBeforeScroll = 1, maxWaitTimeBeforeScroll = 3,
      minWaitTimeAfterScroll = 4, maxWaitTimeAfterScroll = 8 } = params;
    try {
      crawlerUtil.log('\n[랜덤 카테고리 클릭 후 스크롤]\n');
      await this._randomClickMenu(page, setting);
      await crawlerUtil.waitRandom(page, minWaitTimeBeforeScroll, maxWaitTimeBeforeScroll);
      await crawlerUtil.waitTillHTMLRendered(page, 3000);
      await crawlerUtil.autoScroll(page);
      await crawlerUtil.waitRandom(page, minWaitTimeAfterScroll, maxWaitTimeAfterScroll);
      await crawlerUtil.goBack(page);
    } catch (e: any) {
      console.error(e);
      crawlerUtil.log('\n[랜덤클릭메뉴 후 스크롤 에러]\n' + e.message);
    }
  }

  async randomClickMenu({ page, setting, minWaitTime = 2, maxWaitTime = 3 }: {
    page: Page; setting: any; minWaitTime?: number; maxWaitTime?: number;
  }) {
    try {
      const isMobile = setting.pageType === 'mobile';
      await crawlerUtil.goto(page, isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN);
      crawlerUtil.log('\n[랜덤 메뉴 클릭]\n');
      await this._randomClickMenu(page, setting);
      await crawlerUtil.waitRandom(page, minWaitTime, maxWaitTime);
      await crawlerUtil.goBack(page);
    } catch (e: any) {
      console.error(e);
      crawlerUtil.log('\n[랜덤 메뉴 클릭 에러]\n' + e.message);
    }
  }

  async removeNaverNewsNotice(page: Page) {
    try {
      const selector = '*[href*=ombudsman]';
      const elementHandles = await page.$$(selector);
      await Promise.all(elementHandles.map((x) => x.evaluate((elem: any) => elem.remove())));
    } catch (e) {
      console.error(e);
    }
  }

  async randomClickNews(params: {
    browser: Browser; page: Page; userMe: any; setting: any;
    minWaitTimeAfter: number; maxWaitTimeAfter: number;
    minWaitTimeBefore?: number; maxWaitTimeBefore?: number;
  }) {
    const { browser, page, userMe, setting, minWaitTimeAfter, maxWaitTimeAfter,
      minWaitTimeBefore, maxWaitTimeBefore } = params;

    if (userMe.logicType === 'clean') return;

    try {
      crawlerUtil.log('\n[랜덤 뉴스 클릭]\n');
      const isPc = setting.pageType === 'pc';
      const isMobile = setting.pageType === 'mobile';
      const url = isMobile ? NAVER_URL.MOBILE_NEWS : NAVER_URL.NEWS;
      await crawlerUtil.goto(page, url);

      const pageUrl = page.url();
      const selector = pageUrl?.includes('m.news.naver.com') ? '.r_news_drw' : '._cds_link';

      await page.waitForSelector(selector);
      const randomNews = sample((await page.$$(selector))?.slice(0, 3));

      if (!randomNews) return crawlerUtil.log('랜덤 뉴스를 가져오는데 실패했습니다.');
      const randomNewsTitle = await page.evaluate((news: any) => news.innerText, randomNews);
      await this.removeNaverNewsNotice(page);

      if (isPc) {
        await crawlerUtil.clickByElemHandle(page, randomNews, false);
        crawlerUtil.log(`클릭 된 랜덤 뉴스 타이틀 "${randomNewsTitle}"`);
        if ((minWaitTimeBefore as number) > 0 || (maxWaitTimeBefore as number) > 0) await crawlerUtil.waitRandom(page, minWaitTimeBefore as number, maxWaitTimeBefore as number);
        await crawlerUtil.autoScroll(page);
        if (minWaitTimeAfter > 0 || maxWaitTimeAfter > 0) await crawlerUtil.waitRandom(page, minWaitTimeAfter, maxWaitTimeAfter);
        await crawlerUtil.goBack(page);
        await crawlerUtil.goBack(page);
        return;
      }
      if (isMobile) {
        // 모바일은 뉴스를 새 탭으로 열어 읽고, 닫은 뒤 원래 탭에서 한 번 뒤로 간다
        const newsDetailPage = await crawlerUtil.getNewPageByClick({ browser, page, linkElement: randomNews });
        if (!newsDetailPage) {
          crawlerUtil.log('[랜덤뉴스클릭] 뉴스 상세페이지 열기 실패');
          return;
        }
        await crawlerUtil.waitTillHTMLRendered(newsDetailPage, 3000);
        await crawlerUtil.waitForSelector(newsDetailPage, '.newsct_body');
        await crawlerUtil.delay(2000);
        crawlerUtil.log(`클릭 된 랜덤 뉴스 타이틀 "${randomNewsTitle}"`);
        if ((minWaitTimeBefore as number) > 0 || (maxWaitTimeBefore as number) > 0) await crawlerUtil.waitRandom(newsDetailPage, minWaitTimeBefore as number, maxWaitTimeBefore as number);
        await crawlerUtil.autoScroll(newsDetailPage);
        if (minWaitTimeAfter > 0 || maxWaitTimeAfter > 0) await crawlerUtil.waitRandom(newsDetailPage, minWaitTimeAfter, maxWaitTimeAfter);
        await newsDetailPage.close();
        await page.bringToFront();
        await crawlerUtil.goBack(page);
        return;
      }
    } catch (e: any) {
      console.log(e);
      crawlerUtil.log('\n[랜덤 뉴스 클릭 에러]\n' + e.message);
    }
  }

  async closeModalBanner({ page, promotionSelector, modalLayerSelector }: {
    page: Page; promotionSelector: string; modalLayerSelector: string;
  }) {
    try {
      const promotionBanner = await page.$(promotionSelector);
      const modalLayer = await page.$(modalLayerSelector);
      if (promotionBanner && modalLayer) {
        crawlerUtil.log('프로모션 배너를 닫겠습니다.');
        await modalLayer.evaluate((elem: any) => elem.click());
      }
    } catch (e: any) {
      console.error('프로모션 닫기에 실패하였습니다.: ' + e.message);
    }
  }

  async closeLayerBanner({ page, closeButtonSelector }: { page: Page; closeButtonSelector: string }) {
    try {
      const closeButton = await page.$(closeButtonSelector);
      if (closeButton) {
        crawlerUtil.log('팝업레이어 배너를 닫겠습니다.');
        await closeButton.click();
      }
    } catch (e: any) {
      console.error('팝업레이어 닫기에 실패하였습니다.: ' + e.message);
    }
  }

  async clickNewsTitle(page: Page, setting: any) {
    try {
      const url = page.url();
      const isMobile = setting.pageType === 'mobile';
      if (url !== 'https://www.naver.com' && url !== 'https://m.naver.com') {
        await crawlerUtil.goto(page, isMobile ? NAVER_URL.MOBILE_MAIN : NAVER_URL.MAIN);
      }

      let newsElement;
      if (isMobile) {
        newsElement = await page.$('.cjs_news_a');
      } else {
        newsElement = await page.$('[class*="module__news_box"] a');
      }

      if (newsElement) {
        const newsTitle = await newsElement.evaluate((elem: any) => elem.innerText);
        const newsUrl = await newsElement.evaluate((elem: any) => elem.href);
        crawlerUtil.log(`"${newsTitle}"를 클릭하겠습니다.`);
        await crawlerUtil.goto(page, newsUrl);
        await crawlerUtil.autoScroll(page);
        await crawlerUtil.goBack(page);
      } else {
        crawlerUtil.log('네이버 메인에서 뉴스 타이틀 클릭 실패');
      }
    } catch (e: any) {
      console.error(e);
      crawlerUtil.log('네이버 메인에 있는 뉴스 타이틀 클릭에 실패했습니다.' + e.message);
    }
  }
}

export const imitateService = new ImitateService();
