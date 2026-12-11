import type { Page } from 'puppeteer-core';
import { crawlerUtil } from '../utils/crawlerUtil';

/**
 * 상품 상세페이지에서 옵션을 사람처럼 하나씩 골라본다.
 *
 * 네이버 스마트스토어는 옵션 UI의 class 이름이 해시라 고정 셀렉터를 쓸 수 없다.
 * 그래서 네이티브 select -> ARIA 드롭다운 -> 네이버 class 패턴 순서로 훑고,
 * 못 찾으면 조용히 넘어간다. 옵션 선택은 가격 표시만 바꿀 뿐 구매로 이어지지 않지만
 * 구매·장바구니 같은 버튼은 어떤 경우에도 누르지 않도록 따로 걸러낸다.
 *
 * 창이 좁으면(모바일형 화면) 옵션이 페이지에 바로 나오지 않고, 하단의 "구매하기" 버튼을
 * 눌러야 올라오는 "상품 구매 옵션" 창 안에 있다. 이 버튼은 창을 열기만 하고 주문으로
 * 넘어가지 않으므로 유일한 예외로 누른다. 창 안의 "장바구니"·"바로구매"는 누르지 않는다.
 */

const MARKER = 'data-shs-opt-id';

/** 눌리면 안 되는 컨트롤. 옵션처럼 보여도 제외한다. */
const FORBIDDEN_TEXT = /구매하기|장바구니|바로구매|선물하기|정기구독|톡톡|문의|신고|찜|쿠폰|결제|주문/;
/** 고를 수 없는 옵션. */
const SOLD_OUT_TEXT = /품절|재고\s*없|일시\s*품절|sold\s*out|구매\s*불가/i;
/** "옵션을 선택해 주세요" 같은 안내 항목. */
const PLACEHOLDER_TEXT = /선택해|선택하세요|선택 하세요|^[-\s]*\[?필수\]?|^옵션\s*선택|choose|please select/i;

/** 옵션 창을 여는 "구매하기" 버튼. 글자가 아니라 네이버가 붙인 용도 표식(buy_open)으로만 찾는다. */
const BUY_OPEN_SELECTOR = 'button[data-shp-area-id="buy_open"], button[data-nlog-area="flo.buyopen"]';
/** 옵션 창임을 알아보는 내부 요소들. */
const SHEET_CONTENT_SELECTOR =
  '[data-shp-area-id="optselect"], [data-shp-area-id="layerclose"], [data-shp-area-id="buy"], [data-shp-area-id="cart"]';
/** 옵션 창의 닫기 버튼. */
const SHEET_CLOSE_SELECTOR =
  '[role="dialog"] button[data-shp-area-id="layerclose"], [role="dialog"] button[data-nlog-area="pcs.layerclose"]';

interface OptionCandidate {
  id: string;
  kind: 'select' | 'dropdown';
  label: string;
  /** "상품 구매 옵션" 창처럼 화면에 고정된 창 안에 있는지 */
  inSheet: boolean;
}

/** 옵션 후보 컨트롤에 표식을 달고 목록을 돌려준다. */
async function markOptionCandidates(page: Page, handledIds: string[]): Promise<OptionCandidate[]> {
  return page.evaluate(
    (marker: string, forbiddenSource: string, handled: string[]) => {
      const forbidden = new RegExp(forbiddenSource);
      const results: { id: string; kind: 'select' | 'dropdown'; label: string; inSheet: boolean }[] = [];
      let counter = 0;

      // 구매 옵션은 페이지 윗부분에 있다. 아래쪽 리뷰 옵션 필터를 잘못 누르지 않도록 범위를 자른다
      const optionAreaBottom = document.body.scrollHeight * 0.4;

      const isInSheet = (el: Element) => !!el.closest('[role="dialog"]');

      const isVisible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 10) return false;
        // 옵션 창은 화면에 고정돼 있어 스크롤 위치와 무관하므로 범위 제한을 적용하지 않는다
        if (!isInSheet(el) && rect.top + window.scrollY > optionAreaBottom) return false;
        const style = window.getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
      };

      const textOf = (el: Element) => String((el as HTMLElement).innerText || el.textContent || '').trim();

      const register = (el: Element, kind: 'select' | 'dropdown') => {
        const existing = el.getAttribute(marker);
        const id = existing ?? `o${counter++}_${Date.now().toString(36)}`;
        if (!existing) el.setAttribute(marker, id);
        if (handled.includes(id)) return;
        if (results.some((r) => r.id === id)) return;
        results.push({ id, kind, label: textOf(el).slice(0, 40), inSheet: isInSheet(el) });
      };

      // 1) 네이티브 select
      for (const el of Array.from(document.querySelectorAll('select'))) {
        if ((el as HTMLSelectElement).disabled || !isVisible(el)) continue;
        // 수량 선택처럼 숫자만 있는 건 옵션이 아니다
        const texts = Array.from(el.options).map((o) => o.text.trim());
        if (texts.length < 2) continue;
        if (texts.every((t) => /^\d+$/.test(t))) continue;
        register(el, 'select');
      }

      // 2) ARIA 드롭다운 + 네이버 class 패턴
      const dropdownSelectors = [
        '[role="combobox"]',
        '[aria-haspopup="listbox"]',
        '[class*="optionSelect"]',
        '[class*="option_select"]',
        '[class*="_option"] [role="button"]',
      ];
      for (const selector of dropdownSelectors) {
        for (const el of Array.from(document.querySelectorAll(selector))) {
          if (!isVisible(el)) continue;
          const text = textOf(el);
          if (forbidden.test(text)) continue;
          if (el.getAttribute('aria-disabled') === 'true') continue;
          register(el, 'dropdown');
        }
      }

      return results;
    },
    MARKER,
    FORBIDDEN_TEXT.source,
    handledIds,
  );
}

/** 네이티브 select 에서 고를 수 있는 값 하나를 무작위로 선택한다. */
async function chooseFromNativeSelect(page: Page, id: string): Promise<string | null> {
  const selector = `[${MARKER}="${id}"]`;
  const picked = await page.evaluate(
    (sel: string, soldOutSource: string, placeholderSource: string) => {
      const soldOut = new RegExp(soldOutSource, 'i');
      const placeholder = new RegExp(placeholderSource, 'i');
      const el = document.querySelector(sel) as HTMLSelectElement | null;
      if (!el) return null;
      const options = Array.from(el.options).filter(
        (o) => !o.disabled && o.value !== '' && !soldOut.test(o.text) && !placeholder.test(o.text.trim()),
      );
      if (options.length === 0) return null;
      const chosen = options[Math.floor(Math.random() * options.length)];
      return { value: chosen.value, text: chosen.text.trim() };
    },
    selector,
    SOLD_OUT_TEXT.source,
    PLACEHOLDER_TEXT.source,
  );
  if (!picked) return null;

  await page.select(selector, picked.value);
  // 네이버는 change 이벤트로 다음 옵션을 그리므로 직접 쏴준다
  await page.evaluate((sel: string) => {
    const el = document.querySelector(sel);
    el?.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector);
  return picked.text;
}

/** 커스텀 드롭다운을 열고 목록에서 하나를 무작위로 클릭한다. */
async function chooseFromDropdown(page: Page, id: string, inSheet: boolean): Promise<string | null> {
  const triggerSelector = `[${MARKER}="${id}"]`;
  const trigger = await page.$(triggerSelector);
  if (!trigger) return null;

  // 옵션 창 안의 요소는 화면에 고정돼 있어 스크롤로 위치를 맞출 필요가 없다
  if (!inSheet) {
    await crawlerUtil.focus(page, triggerSelector);
    await crawlerUtil.delay(300);
  }

  // 옵션 창은 첫 드롭다운이 펼쳐진 채로 열리기도 한다. 이미 펼쳐져 있으면 다시 누르지 않는다(누르면 접힌다)
  const alreadyExpanded = await trigger
    .evaluate((el: Element) => el.getAttribute('aria-expanded') === 'true')
    .catch(() => false);
  if (!alreadyExpanded) await trigger.click().catch(() => {});
  await crawlerUtil.delay(800);

  const picked = await page.evaluate(
    (sel: string, soldOutSource: string, placeholderSource: string) => {
      const soldOut = new RegExp(soldOutSource, 'i');
      const placeholder = new RegExp(placeholderSource, 'i');
      const isVisible = (el: Element) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 20 && rect.height > 5;
      };
      // 옵션 창 안의 드롭다운이면 그 창 안의 목록만 본다
      const scope: ParentNode = document.querySelector(sel)?.closest('[role="dialog"]') ?? document;
      const items = Array.from(scope.querySelectorAll('[role="option"], [role="listbox"] li'))
        .filter((el) => isVisible(el))
        .filter((el) => el.getAttribute('aria-disabled') !== 'true')
        .map((el) => ({ el, text: String((el as HTMLElement).innerText || '').trim() }))
        .filter((o) => o.text && !soldOut.test(o.text) && !placeholder.test(o.text));
      if (items.length === 0) return null;
      const chosen = items[Math.floor(Math.random() * items.length)];
      chosen.el.setAttribute('data-shs-opt-pick', '1');
      return chosen.text.slice(0, 60);
    },
    triggerSelector,
    SOLD_OUT_TEXT.source,
    PLACEHOLDER_TEXT.source,
  );

  if (!picked) {
    // 목록이 안 열렸으면 열어둔 상태를 되돌린다
    await page.keyboard.press('Escape').catch(() => {});
    return null;
  }

  const item = await page.$('[data-shs-opt-pick="1"]');
  await item?.click().catch(() => {});
  await page.evaluate(() => {
    document.querySelector('[data-shs-opt-pick="1"]')?.removeAttribute('data-shs-opt-pick');
  });
  return picked;
}

/** "상품 구매 옵션" 창이 화면에 떠 있는지 */
async function isPurchaseSheetOpen(page: Page): Promise<boolean> {
  return page
    .evaluate((contentSelector: string) => {
      return Array.from(document.querySelectorAll('[role="dialog"]')).some((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 20) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        return !!el.querySelector(contentSelector) || /상품 구매 옵션/.test(el.textContent || '');
      });
    }, SHEET_CONTENT_SELECTOR)
    .catch(() => false);
}

/**
 * 하단 "구매하기" 버튼을 눌러 "상품 구매 옵션" 창을 연다. 열렸으면 true.
 * 버튼이 없거나(넓은 화면) 창이 안 뜨면 아무것도 하지 않은 것으로 보고 false 를 돌려준다.
 */
async function openPurchaseSheet(page: Page): Promise<boolean> {
  if (await isPurchaseSheetOpen(page)) return true;

  let openButton = null;
  for (const button of await page.$$(BUY_OPEN_SELECTOR)) {
    const usable = await button
      .evaluate((el: Element) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 20 && rect.height > 10 && !(el as HTMLButtonElement).disabled;
      })
      .catch(() => false);
    if (usable) {
      openButton = button;
      break;
    }
  }
  if (!openButton) return false;

  crawlerUtil.log('"구매하기" 버튼을 눌러 옵션 선택 창을 열겠습니다.');
  const urlBefore = page.url().split('#')[0];
  await openButton.click().catch(() => {});

  for (let i = 0; i < 17; i++) {
    await crawlerUtil.delay(300);
    if (await isPurchaseSheetOpen(page)) {
      // 창이 올라오는 애니메이션이 끝날 시간을 준다
      await crawlerUtil.delay(700);
      return true;
    }
  }

  // 창이 뜨지 않고 다른 화면(로그인·주문서 등)으로 넘어갔다면 상품 페이지로 되돌아온다
  if (page.url().split('#')[0] !== urlBefore) {
    crawlerUtil.log('옵션 선택 창 대신 다른 화면으로 이동해 상품 페이지로 되돌아갑니다.');
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
  } else {
    crawlerUtil.log('옵션 선택 창이 열리지 않아 옵션 선택을 건너뜁니다.');
  }
  return false;
}

/** 열어둔 "상품 구매 옵션" 창을 닫는다. 열린 채로 두면 페이지 스크롤이 막혀 이후 체류 동작이 안 된다. */
async function closePurchaseSheet(page: Page) {
  if (!(await isPurchaseSheetOpen(page))) return;
  crawlerUtil.log('옵션 선택 창을 닫겠습니다.');

  // 1) 닫기 버튼을 마우스로 누른다
  const closeButton = await page.$(SHEET_CLOSE_SELECTOR);
  await closeButton?.click().catch(() => {});
  await crawlerUtil.delay(700);
  if (!(await isPurchaseSheetOpen(page))) return;

  // 2) 가려져서 안 눌렸을 수 있으니 닫기 버튼을 직접 실행한다
  await page
    .evaluate((closeSelector: string) => {
      const byMark = document.querySelector(closeSelector) as HTMLElement | null;
      const byText = Array.from(document.querySelectorAll('[role="dialog"] button')).find(
        (el) => String(el.textContent || '').trim() === '닫기',
      ) as HTMLElement | undefined;
      (byMark ?? byText)?.click();
    }, SHEET_CLOSE_SELECTOR)
    .catch(() => {});
  await crawlerUtil.delay(700);
  if (!(await isPurchaseSheetOpen(page))) return;

  // 3) 마지막으로 Esc
  await page.keyboard.press('Escape').catch(() => {});
  await crawlerUtil.delay(700);
  if (await isPurchaseSheetOpen(page)) crawlerUtil.log('옵션 선택 창이 닫히지 않았습니다. 그대로 진행합니다.');
}

/**
 * 옵션 영역 구조를 파일 로그에 남긴다.
 * 셀렉터를 정밀하게 다듬으려면 실제 페이지 구조가 필요해서 첫 시도 때 한 번만 기록한다.
 */
async function captureOptionAreaDiagnostic(page: Page) {
  const summary = await page
    .evaluate((buyOpenSelector: string) => {
      const describe = (el: Element) =>
        [
          el.tagName.toLowerCase(),
          el.getAttribute('role') ? `role=${el.getAttribute('role')}` : '',
          el.getAttribute('data-shp-area') ? `shp=${el.getAttribute('data-shp-area')}` : '',
          el.className ? `class=${String(el.className).slice(0, 80)}` : '',
          `text=${String((el as HTMLElement).innerText || '').trim().slice(0, 30)}`,
        ]
          .filter(Boolean)
          .join(' ');

      const selects = Array.from(document.querySelectorAll('select')).map(describe);
      const combos = Array.from(
        document.querySelectorAll('[role="combobox"], [aria-haspopup="listbox"], [class*="option"]'),
      )
        .slice(0, 12)
        .map(describe);
      const hasBuyOpenButton = !!document.querySelector(buyOpenSelector);
      return { url: location.href, selects, combos, hasBuyOpenButton };
    }, BUY_OPEN_SELECTOR)
    .catch(() => null);
  if (!summary) return;
  crawlerUtil.fileLog(`[옵션 영역 진단] ${JSON.stringify(summary)}`);
}

/**
 * 상세페이지 옵션을 최대 maxSelections 개까지 무작위로 골라본다.
 * 조합형 옵션은 하나를 고르면 다음 드롭다운이 생기므로 매번 다시 훑는다.
 */
export async function selectRandomProductOptions(
  page: Page,
  { maxSelections = 3 }: { maxSelections?: number } = {},
): Promise<number> {
  let selectedCount = 0;
  let sheetOpened = false;
  const handledIds: string[] = [];

  try {
    await captureOptionAreaDiagnostic(page);

    // 좁은 화면에서는 옵션이 페이지에 없고 "구매하기" 버튼 안의 옵션 창에 있다. 그 버튼이 있으면 창부터 연다.
    // (넓은 화면에는 이 버튼이 없어 아무 일도 일어나지 않는다)
    sheetOpened = await openPurchaseSheet(page);

    for (let round = 0; round < maxSelections; round++) {
      const found = await markOptionCandidates(page, handledIds);
      // 옵션 창이 떠 있는 동안에는 창 뒤의 페이지 요소를 누를 수 없으므로 창 안의 것만 고른다
      const candidates = sheetOpened ? found.filter((c) => c.inSheet) : found;
      const next = candidates[0];
      if (!next) break;

      handledIds.push(next.id);
      const chosen =
        next.kind === 'select'
          ? await chooseFromNativeSelect(page, next.id)
          : await chooseFromDropdown(page, next.id, next.inSheet);

      if (!chosen) continue;

      selectedCount++;
      crawlerUtil.log(`상품 옵션 선택: "${chosen}"`);
      // 고른 뒤 가격·재고가 갱신될 시간을 준다
      await crawlerUtil.waitRandom(page, 2, 4);
    }

    if (selectedCount === 0) crawlerUtil.log('선택할 수 있는 상품 옵션이 없어서 건너뜁니다.');
  } catch (e: any) {
    // 옵션 선택은 부가 동작이라 실패해도 사이클을 끊지 않는다
    crawlerUtil.log('상품 옵션 선택 중 문제가 발생해 건너뜁니다: ' + e?.message);
  } finally {
    if (sheetOpened) await closePurchaseSheet(page).catch(() => {});
    await page
      .evaluate((marker: string) => {
        document.querySelectorAll(`[${marker}]`).forEach((el) => el.removeAttribute(marker));
      }, MARKER)
      .catch(() => {});
  }

  return selectedCount;
}
