import { screen, mouse, keyboard, imageResource, centerOf, sleep, Key } from '@nut-tree-fork/nut-js';
import path from 'path';
import { isEmpty } from 'lodash';
import { crawlerUtil } from '../utils/crawlerUtil';
import { getPublicIp } from '../utils/ipUtil';
import { focusVpnWindow, listTopLevelWindows, sendHotkeyAltP } from '../utils/win32Util';

export type VpnType = 'hi' | 'cool' | 'momo';

interface VpnConnectParams {
  vpnType: VpnType;
  userMe: any;
  서비스번호: number;
  상품번호: number;
}

/** 창 찾기에 쓸, 프로그램마다 확실한 이름 조각. */
const VPN_WINDOW_KEYWORDS: Record<VpnType, string[]> = {
  hi: ['haiip', 'hai-ip', 'hai'],
  cool: ['coolip', 'cool-ip', 'cool'],
  momo: ['momoip', 'momo-ip', 'momo'],
};

class VpnService {
  currentIp = '';

  /** 마지막으로 선택된 아이피 변경 프로그램. 창을 찾을 때 이름 힌트로 쓴다. */
  private currentVpnType: VpnType | undefined;

  // 조회가 길어지면 IP 변경 재시도 주기가 통째로 밀리므로 전체 시한을 둔다.
  //
  // 실패해도 던지지 않고 빈 문자열을 돌려준다. 이 방식의 아이피 변경 프로그램은
  // 회선의 IP 자체를 갈아치우기 때문에 변경 도중 인터넷이 몇 초간 실제로 끊긴다.
  // 여기서 예외를 던지면 아래 재시도 루프를 빠져나가 버려서, 몇 초 뒤면 돌아올
  // 회선 때문에 사이클 전체가 중단된다.
  private getIp = async (): Promise<string> => {
    let deadline: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        getPublicIp(5000),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('PUBLIC IP LOOKUP TIMEOUT')), 7000);
        }),
      ]);
    } catch (e: any) {
      crawlerUtil.log(`[VPN] 공인 IP 조회 실패: ${e?.message || e}`);
      return '';
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  };

  checkReady(): boolean {
    crawlerUtil.log('VPN 프로그램을 확인하겠습니다.');
    return true;
  }

  이미지디렉토리설정(vpnType: VpnType): void {
    this.currentVpnType = vpnType;
    const isPackaged = !!(process as any).resourcesPath && process.env.AGENT_DEV !== '1';

    if (isPackaged) {
      screen.config.resourceDirectory = path.join((process as any).resourcesPath, vpnType);
    } else {
      screen.config.resourceDirectory = path.join(__dirname, '..', '..', '..', '..', '..', 'resources', vpnType);
    }
    crawlerUtil.log(
      `[VPN] 이미지 리소스 디렉토리: ${screen.config.resourceDirectory}`,
    );
  }

  // ---------------------------------------------------------------------------
  //  모모아이피
  // ---------------------------------------------------------------------------

  async 모모아이피접속(userMe: any): Promise<string> {
    await screen.waitFor(imageResource('login.png'), 10000, 500, { confidence: 0.95 });
    await mouse.setPosition(await centerOf(screen.find(imageResource('login.png'), { confidence: 0.95 })));
    await mouse.leftClick();
    crawlerUtil.log('VPN 프로그램 로그인 버튼을 클릭했습니다.');

    try {
      await screen.waitFor(imageResource('already-login.png'), 3000, 500, { confidence: 0.95 });
      await screen.waitFor(imageResource('already-login-yes.png'), 10000, 500, { confidence: 0.95 });
      await mouse.setPosition(
        await centerOf(screen.find(imageResource('already-login-yes.png'), { confidence: 0.95 })),
      );
      await mouse.leftClick();
      crawlerUtil.log('VPN 프로그램 로그인 버튼을 클릭했습니다.');
    } catch (e) {
      console.error(e);
    }

    await screen.waitFor(imageResource('wait-after-enter.png'), 10000, 500, { confidence: 0.95 });
    crawlerUtil.log('VPN 프로그램 상품에 완전히 접속할때까지 기다렸습니다.');

    try {
      await screen.waitFor(imageResource('all-check.png'), 3000, 500, { confidence: 0.99 });
      const position = await centerOf(screen.find(imageResource('all-check.png'), { confidence: 0.99 }));
      await mouse.setPosition({ x: position.x - 5, y: position.y });
      await sleep(500);
      await mouse.leftClick();
      await sleep(500);
    } catch (e) {
      console.error(e);
    }

    crawlerUtil.log('VPN 프로그램에서 IP목록을 전체 체크했습니다.');
    return await this.핫키로IP변경(userMe);
  }

  async 모모아이피접속해제(): Promise<void> {
    try {
      await screen.waitFor(imageResource('logout-after.png'), 2000, 500, { confidence: 0.95 });
      crawlerUtil.log('이미 VPN 접속 해제 되어 있습니다.');
      return;
    } catch (e) {
      console.error(e);
    }

    await screen.waitFor(imageResource('logout.png'), 10000, 500, { confidence: 0.95 });
    await mouse.setPosition(await centerOf(screen.find(imageResource('logout.png'), { confidence: 0.95 })));
    await mouse.leftClick();
    crawlerUtil.log('VPN 프로그램의 로그아웃 버튼을 클릭했습니다.');

    await screen.waitFor(imageResource('logout-after.png'), 10000, 500, { confidence: 0.95 });
    crawlerUtil.log('VPN 프로그램의 로그인 화면으로 이동되었습니다.');
  }

  // ---------------------------------------------------------------------------
  //  쿨아이피
  // ---------------------------------------------------------------------------

  async 쿨아이피접속(userMe: any): Promise<string> {
    await screen.waitFor(imageResource('login.png'), 10000, 500, { confidence: 0.95 });
    await mouse.setPosition(await centerOf(screen.find(imageResource('login.png'), { confidence: 0.95 })));
    await mouse.leftClick();
    crawlerUtil.log('VPN 프로그램 로그인 버튼을 클릭했습니다.');

    try {
      await screen.waitFor(imageResource('caution-after-login.png'), 3000, 500, { confidence: 0.95 });
      await mouse.setPosition(
        await centerOf(screen.find(imageResource('caution-ok.png'), { confidence: 0.95 })),
      );
      await mouse.leftClick();
    } catch (e) {
      console.error(e);
    }

    try {
      await screen.waitFor(imageResource('error-after-login.png'), 3000, 500, { confidence: 0.95 });
      await mouse.setPosition(
        await centerOf(screen.find(imageResource('caution-ok.png'), { confidence: 0.95 })),
      );
      await mouse.leftClick();
      return await this.쿨아이피접속(userMe);
    } catch (e) {
      console.error(e);
    }

    await screen.waitFor(imageResource('wait-after-enter.png'), 10000, 500, { confidence: 0.95 });
    crawlerUtil.log('VPN 프로그램 상품에 완전히 접속할때까지 기다렸습니다.');

    try {
      await screen.waitFor(imageResource('all-check.png'), 3000, 500, { confidence: 0.99 });
      const position = await centerOf(screen.find(imageResource('all-check.png'), { confidence: 0.99 }));
      await mouse.setPosition({ x: position.x - 5, y: position.y });
      await sleep(500);
      await mouse.leftClick();
      await sleep(500);
    } catch (e) {
      console.error(e);
    }

    crawlerUtil.log('VPN 프로그램에서 IP목록을 전체 체크했습니다.');
    return await this.핫키로IP변경(userMe);
  }

  async 쿨아이피접속해제(): Promise<void> {
    try {
      await screen.waitFor(imageResource('logout-after.png'), 3000, 500, { confidence: 0.95 });
      crawlerUtil.log('이미 VPN 접속 해제 되어 있습니다.');
      return;
    } catch (e) {
      console.error(e);
    }

    await screen.waitFor(imageResource('logout.png'), 10000, 500, { confidence: 0.95 });
    await mouse.setPosition(await centerOf(screen.find(imageResource('logout.png'), { confidence: 0.95 })));
    await mouse.leftClick();
    crawlerUtil.log('VPN 프로그램의 로그아웃 버튼을 클릭했습니다.');

    try {
      await screen.waitFor(imageResource('error-after-login.png'), 3000, 500, { confidence: 0.95 });
      await mouse.setPosition(
        await centerOf(screen.find(imageResource('caution-ok.png'), { confidence: 0.95 })),
      );
      await mouse.leftClick();
    } catch (e) {
      console.error(e);
    }

    await screen.waitFor(imageResource('logout-after.png'), 10000, 500, { confidence: 0.95 });
    crawlerUtil.log('VPN 프로그램의 로그인 화면으로 이동되었습니다.');
  }

  // ---------------------------------------------------------------------------
  //  하이아이피 helpers
  // ---------------------------------------------------------------------------

  async 하이아이피예아니오클릭(): Promise<void> {
    try {
      await screen.waitFor(imageResource('yes.png'), 3000, 500, { confidence: 0.98 });
      await mouse.setPosition(await centerOf(screen.find(imageResource('yes.png'), { confidence: 0.98 })));
      await mouse.leftClick();
      crawlerUtil.log('VPN 프로그램의 알림 창에서 "예"를 클릭했습니다.');
    } catch (e) {
      console.error(e);
    }
  }

  async 하이아이피확인알림클릭(): Promise<void> {
    try {
      await screen.waitFor(imageResource('ok.png'), 3000, 500, { confidence: 0.98 });
      await mouse.setPosition(await centerOf(screen.find(imageResource('ok.png'), { confidence: 0.98 })));
      await mouse.leftClick();
      crawlerUtil.log('VPN 프로그램의 알림 창에서 확인 버튼을 클릭했습니다.');
    } catch (e) {
      console.error(e);
    }
  }

  // ---------------------------------------------------------------------------
  //  하이아이피 접속 / 접속해제
  // ---------------------------------------------------------------------------

  async 하이아이피접속({ 서비스번호, 상품번호, userMe }: { 서비스번호: number; 상품번호: number; userMe: any }): Promise<string> {
    await screen.waitFor(imageResource('chat.png'), 10000, 500, { confidence: 0.95 });
    const chatPosition = await centerOf(screen.find(imageResource('chat.png'), { confidence: 0.95 }));

    await mouse.setPosition({ x: chatPosition.x, y: chatPosition.y + 80 });
    await mouse.leftClick();
    await sleep(1000);

    await mouse.setPosition({ x: chatPosition.x, y: chatPosition.y + 90 });
    let position = await mouse.getPosition();
    position = { x: position.x, y: position.y + 서비스번호 * 15 };
    await mouse.setPosition(position);
    await sleep(500);
    await mouse.leftClick();
    await sleep(500);

    if (상품번호 > 11) {
      crawlerUtil.log('상품번호는 최대 11번째 까지만 선택 가능합니다.');
      throw new Error('상품번호 초과');
    }

    await screen.waitFor(imageResource('option.png'), 10000, 500, { confidence: 0.95 });
    const optionPosition = await centerOf(screen.find(imageResource('option.png'), { confidence: 0.95 }));
    position = { x: optionPosition.x, y: optionPosition.y + 110 };

    if (!isEmpty(position)) {
      position.y = position.y + 25 * 상품번호;
      await mouse.setPosition(position);
      await sleep(1000);
      await mouse.leftClick();
      crawlerUtil.log('VPN 프로그램의 상품 접속하기 버튼을 클릭했습니다.');
    }

    try {
      await screen.waitFor(imageResource('error.png'), 3000, 500, { confidence: 0.95 });
      const errPos = await centerOf(screen.find(imageResource('error.png'), { confidence: 0.95 }));
      await mouse.setPosition({ x: errPos.x + 60, y: errPos.y + 60 });
      await mouse.leftClick();
      crawlerUtil.log('VPN 프로그램에서 오류가 발생해서 확인버튼을 눌렀습니다.');
    } catch (e) {
      console.error(e);
    }

    await screen.waitFor(imageResource('wait-after-enter.png'), 10000, 500, { confidence: 0.95 });
    crawlerUtil.log('VPN 프로그램 상품에 완전히 접속할때까지 기다렸습니다.');

    await screen.waitFor(imageResource('check.png'), 10000, 500, { confidence: 0.95 });
    await mouse.setPosition(await centerOf(screen.find(imageResource('check.png'), { confidence: 0.95 })));
    await mouse.leftClick();
    crawlerUtil.log('VPN 프로그램에서 IP목록을 전체 체크했습니다.');

    return await this.핫키로IP변경(userMe);
  }

  async 하이아이피접속해제(): Promise<void> {
    try {
      await screen.waitFor(imageResource('logout.png'), 2000, 500, { confidence: 0.95 });
      crawlerUtil.log('이미 VPN 접속 해제 되어 있습니다.');
      return;
    } catch (e) {
      console.error(e);
    }

    await screen.waitFor(imageResource('close.png'), 10000, 500, { confidence: 0.95 });
    await mouse.setPosition(await centerOf(screen.find(imageResource('close.png'), { confidence: 0.95 })));
    await mouse.leftClick();
    crawlerUtil.log('VPN 프로그램 연결해제 버튼을 클릭했습니다.');

    await screen.waitFor(imageResource('close-ok.png'), 10000, 500, { confidence: 0.95 });
    const closeOkPos = await centerOf(screen.find(imageResource('close-ok.png'), { confidence: 0.95 }));
    await mouse.setPosition({ x: closeOkPos.x + 60, y: closeOkPos.y + 60 });
    await mouse.leftClick();
    crawlerUtil.log('VPN 프로그램 연결해제 확인버튼을 클릭했습니다.');

    await screen.waitFor(imageResource('logout.png'), 10000, 500, { confidence: 0.95 });
    crawlerUtil.log('VPN 프로그램 상품 선택창으로 돌아왔습니다.');
  }

  // ---------------------------------------------------------------------------
  //  VPN 프로그램 썸네일 클릭 (Alt+Tab)
  // ---------------------------------------------------------------------------

  async VPN프로그램썸네일클릭(vpnType: VpnType): Promise<void> {
    this.이미지디렉토리설정(vpnType);

    await keyboard.pressKey(Key.LeftAlt, Key.Tab);
    try {
      await screen.waitFor(imageResource('thumbnail.png'), 10000, 500, { confidence: 0.95 });
      const position = await centerOf(screen.find(imageResource('thumbnail.png'), { confidence: 0.95 }));
      await mouse.setPosition({ x: position.x + 50, y: position.y + 50 });
      await sleep(1000);
      await mouse.leftClick();
    } finally {
      await keyboard.releaseKey(Key.LeftAlt, Key.Tab);
    }

    crawlerUtil.log('VPN 프로그램 썸네일을 클릭했습니다.');
  }

  // ---------------------------------------------------------------------------
  //  VPN 접속 / 접속해제 (디스패처)
  // ---------------------------------------------------------------------------

  async VPN접속해제(vpnType: VpnType): Promise<void> {
    this.이미지디렉토리설정(vpnType);
    crawlerUtil.log('VPN 접속을 해제하겠습니다. 키보드나 마우스를 건드리지 마세요.');

    await this.VPN프로그램썸네일클릭(vpnType);

    if (vpnType === 'hi') return await this.하이아이피접속해제();
    if (vpnType === 'cool') return await this.쿨아이피접속해제();
    if (vpnType === 'momo') return await this.모모아이피접속해제();
  }

  async VPN접속({ vpnType, userMe, 서비스번호, 상품번호 }: VpnConnectParams): Promise<string | void> {
    this.이미지디렉토리설정(vpnType);

    const 프로그램이름 =
      vpnType === 'hi' ? '하이아이피' : vpnType === 'cool' ? '쿨아이피' : vpnType === 'momo' ? '모모아이피' : '알수없음';

    crawlerUtil.log('VPN 프로그램에 접속하겠습니다.');
    if (프로그램이름 === '하이아이피') {
      crawlerUtil.log(`${프로그램이름}의 ${서비스번호}번째 서비스의 ${상품번호}번째 상품에 접속하겠습니다.`);
    }

    await this.VPN프로그램썸네일클릭(vpnType);

    if (vpnType === 'hi') return await this.하이아이피접속({ 서비스번호, 상품번호, userMe });
    if (vpnType === 'cool') return await this.쿨아이피접속(userMe);
    if (vpnType === 'momo') return await this.모모아이피접속(userMe);
  }

  // ---------------------------------------------------------------------------
  //  핫키로 IP 변경 (Alt + P)
  // ---------------------------------------------------------------------------

  /**
   * nut-js 로 Alt+P 를 보낸다.
   *
   * 주의할 점:
   *  - Alt 를 누른 상태로 최소 수십 ms 는 유지해야 프로그램이 조합키로 인식한다.
   *  - 뗄 때는 반드시 P → Alt 순서여야 한다. Alt 를 먼저 떼면 조합이 깨진다.
   *  - 이전 실행에서 Alt 가 눌린 채로 남아 있을 수 있어 먼저 정리한다.
   */
  private async sendAltPViaNut(): Promise<void> {
    try {
      await keyboard.releaseKey(Key.P);
      await keyboard.releaseKey(Key.LeftAlt);
    } catch { /* 눌려있지 않았다면 무시 */ }

    await keyboard.pressKey(Key.LeftAlt);
    await sleep(80);
    await keyboard.pressKey(Key.P);
    await sleep(120);
    await keyboard.releaseKey(Key.P);
    await sleep(80);
    await keyboard.releaseKey(Key.LeftAlt);
  }

  /**
   * VPN 창을 포그라운드로 올린다.
   *
   * 핫키가 전역 등록이 아니거나 Chromium/Electron 창이 Alt 조합을 먼저 삼키는 경우,
   * 이 과정이 없으면 핫키가 VPN 프로그램에 영영 도달하지 않는다.
   * SendKeys 도 "포커스를 가진 창"으로만 가므로 매 시도 전에 다시 올려야 한다.
   *
   * @returns 포그라운드 전환까지 성공했는지
   */
  private async VPN창활성화(quiet = false): Promise<boolean> {
    const keywords = this.currentVpnType ? VPN_WINDOW_KEYWORDS[this.currentVpnType] : [];
    const found = await focusVpnWindow(keywords);

    if (!found) {
      crawlerUtil.log('[VPN] 아이피 변경 프로그램 창을 찾지 못했습니다. 핫키가 전달되지 않습니다.');
      const windows = await listTopLevelWindows();
      if (windows.length > 0) crawlerUtil.log(`[VPN] 현재 열린 창 목록: ${windows.join(' / ')}`);
      return false;
    }

    if (!found.foreground) {
      // 창은 찾았는데 앞으로 못 끌어왔다. 대개 VPN 쪽이 관리자 권한으로 떠 있어
      // 권한이 낮은 워커의 입력을 윈도우가 막는 경우다.
      crawlerUtil.log(
        `[VPN] 창(${found.label})을 찾았지만 맨 앞으로 올리지 못했습니다. ` +
          'SHS_Traffic 을 관리자 권한으로 실행하면 해결되는 경우가 많습니다.',
      );
      return false;
    }

    if (!quiet) crawlerUtil.log(`[VPN] 아이피 변경 프로그램 창을 활성화했습니다: ${found.label}`);
    await crawlerUtil.delay(500);
    return true;
  }

  async 핫키로IP변경(_userMe: any): Promise<string> {
    const MAX_TRY = 10;

    let focusOk = await this.VPN창활성화();
    let lookupFailCount = 0;

    for (let i = 0; i < MAX_TRY; i++) {
      crawlerUtil.log('아이피를 변경중입니다.');

      const prevIp = await this.getIp();
      if (isEmpty(prevIp)) {
        lookupFailCount++;
        crawlerUtil.log(
          `현재 IP를 읽지 못했습니다. 인터넷이 돌아올 때까지 기다렸다 다시 시도하겠습니다. (${i + 1}/${MAX_TRY})`,
        );
        await crawlerUtil.delay(Math.min(3000 + i * 1000, 8000));
        continue;
      }
      crawlerUtil.log(`[디버그] 변경 전 IP: ${prevIp}`);

      // 1~2회차는 nut-js, 3회차부터는 Windows 네이티브 SendKeys 도 함께 시도한다.
      // 두 방식은 입력 주입 경로가 달라서, 한쪽이 막혀도 다른 쪽이 통하는 경우가 있다.
      await this.sendAltPViaNut();
      if (i >= 2) {
        const sent = await sendHotkeyAltP();
        crawlerUtil.log(`[VPN] SendKeys 보조 핫키 전송 ${sent ? '성공' : '실패'}`);
      }

      // VPN 프로그램이 새 IP 로 라우팅을 완전히 전환할 때까지 대기.
      // 초기 5초 대기 후, IP 가 아직 안 바뀐 것 같으면 추가로 2초씩 4번까지 더 기다리며 재확인.
      // (IP 자체는 바뀌었지만 ipify 응답이 옛 라우팅으로 잡혔을 때 회복하기 위한 보조 로직)
      await crawlerUtil.delay(5000);

      let newIp = await this.getIp();
      crawlerUtil.log(`[디버그] 변경 후 IP: ${newIp}`);

      for (let sub = 0; sub < 4 && (isEmpty(newIp) || prevIp === newIp); sub++) {
        await crawlerUtil.delay(2000);
        newIp = await this.getIp();
        crawlerUtil.log(`[디버그] 변경 후 IP 재확인 ${sub + 1}: ${newIp}`);
      }

      console.log(`prevIP: ${prevIp} -> newIP: ${newIp}`);

      if (!isEmpty(newIp) && prevIp !== newIp) {
        crawlerUtil.log(`아이피 변경 완료: ${prevIp} -> ${newIp}`);
        this.currentIp = newIp;
        return newIp;
      }

      crawlerUtil.log(`아이피 변경 재시도 횟수: ${i + 1}회`);

      // 핫키를 쉬지 않고 연타하면 VPN 프로그램이 "변경 중" 상태에서 입력을 무시한다.
      // 재시도 간격을 점점 늘려 프로그램이 이전 요청을 마칠 시간을 준다.
      await crawlerUtil.delay(Math.min(2000 + i * 1000, 8000));

      // IP 조회 중에 다른 창이 포커스를 가져갔을 수 있으므로 매번 다시 올린다.
      focusOk = await this.VPN창활성화(true);
    }

    // 한 번도 IP 를 읽지 못했다면 핫키가 아니라 회선 쪽 문제다. 엉뚱한 곳을
    // 보게 만들지 않도록 원인에 맞는 안내를 내보낸다.
    if (lookupFailCount >= MAX_TRY) {
      crawlerUtil.log(
        '현재 IP를 끝까지 읽지 못했습니다. 인터넷 연결이 불안정한지 확인해주세요. (유선 연결을 권장합니다)',
      );
    } else if (!focusOk) {
      // 핫키 설정을 의심하게 만들면 안 된다. 창을 앞으로 못 올린 게 먼저다.
      crawlerUtil.log(
        '아이피 변경 프로그램 창을 끝까지 활성화하지 못해 핫키가 전달되지 않았습니다. ' +
          '프로그램 창이 트레이에만 있지 않은지, 그리고 SHS_Traffic 과 권한이 같은지 확인해주세요.',
      );
    } else {
      crawlerUtil.log(
        '아이피 변경에 실패했습니다. 아이피 변경 프로그램의 핫키 설정과 IP목록의 선택이 잘 되어있는지 확인해주세요. 핫키는 Alt + P로 설정해주세요.',
      );
    }
    throw new Error('IP CHANGE FAIL');
  }
}

export const vpnService = new VpnService();
