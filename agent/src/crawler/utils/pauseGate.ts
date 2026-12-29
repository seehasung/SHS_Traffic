/**
 * 작업을 "그 자리에서" 멈췄다가 이어서 하기 위한 문지기.
 *
 * 정지(stop)는 브라우저를 닫고 사이클을 끝낸다. 그래서 한 번 정지하면 보던 화면이 사라지고
 * 다음에는 처음부터 다시 돈다. 눈으로 지켜보며 손볼 때는 그게 아니라, 브라우저를 그대로 둔 채
 * 다음 동작만 붙잡아두는 쪽이 필요하다. 이 문지기가 그 역할을 한다.
 *
 * 붙잡는 자리는 사람이 쉬는 흉내를 내는 대기(crawlerUtil.wait / waitRandom)다. 동작 하나하나의
 * 한가운데가 아니라 동작과 동작 사이라서, 멈춰도 클릭이 반쯤 걸친 상태로 남지 않는다.
 */
class PauseGate {
  private paused = false;
  private notify: ((paused: boolean) => void) | null = null;

  /** 멈춤·재개가 실제로 일어난 순간을 바깥(워커 화면·로그)에 알릴 자리. */
  setNotifier(notify: ((paused: boolean) => void) | null) {
    this.notify = notify;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.notify?.(true);
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.notify?.(false);
  }

  /** 정지 때는 멈춤이 남아 있으면 안 된다. 풀어두되 알림은 보내지 않는다. */
  reset() {
    this.paused = false;
  }

  /** 멈춤이 풀릴 때까지 붙잡아 둔다. 멈춤 상태가 아니면 곧바로 지나간다. */
  async wait(): Promise<void> {
    while (this.paused) {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

export const pauseGate = new PauseGate();
