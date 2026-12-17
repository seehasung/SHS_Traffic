import { execFile } from 'child_process';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';

/**
 * Windows 전용 보조 유틸.
 *
 * VPN(아이피 변경) 프로그램은 대부분 Alt+P 같은 핫키로 IP 를 바꾼다.
 * 그런데 nut-js 가 보내는 합성(synthetic) 키 입력은 아래 이유로 무시되는 경우가 많다.
 *  - VPN 창이 포그라운드가 아니라서 (핫키가 전역 등록이 아닌 경우)
 *  - Chromium/Electron 창이 Alt 조합을 메뉴 가속키로 먼저 삼켜버리는 경우
 *
 * 그래서 (1) VPN 창을 먼저 포그라운드로 올리고, (2) nut-js 가 실패하면
 * Windows 네이티브 SendKeys 로 한 번 더 시도하는 경로를 제공한다.
 */

const IS_WINDOWS = process.platform === 'win32';

/**
 * PowerShell 스크립트를 임시 .ps1 파일로 떨어뜨려 실행한다.
 *
 * -Command 로 긴 스크립트를 넘기면 따옴표와 여기문서(@"..."@)가 명령줄 인용 과정에서
 * 깨져 통째로 실패할 수 있다. 파일로 넘기면 그 위험이 없다.
 */
async function runPowerShell(script: string, timeoutMs = 15000): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'shs-ps-'));
  const file = path.join(dir, 'run.ps1');
  // BOM 을 붙여야 PowerShell 5.1 이 스크립트를 UTF-8 로 읽어 한글이 깨지지 않는다.
  await writeFile(file, '\ufeff' + script, 'utf8');

  try {
    return await new Promise<string>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            reject(new Error(stderr?.toString().trim() || err.message));
            return;
          }
          resolve(stdout.toString().trim());
        },
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 창 목록 조회와 포그라운드 전환을 담당하는 Win32 래퍼.
 *
 * .NET 의 Process.MainWindowTitle 은 창을 하나밖에 못 보고, 소유자가 있거나
 * 권한이 다른 프로세스의 창은 아예 놓친다. EnumWindows 로 직접 훑으면
 * 화면에 떠 있는 창은 전부 보인다.
 */
const WIN32_HELPER = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class VpnWin {
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(int a, int b, bool attach);
  [DllImport("user32.dll")] static extern bool SystemParametersInfo(int action, int param, ref int value, int flags);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, int flags, IntPtr extra);
  [DllImport("kernel32.dll")] public static extern int GetCurrentThreadId();
  delegate bool EnumProc(IntPtr h, IntPtr l);

  const int SPI_GETFOREGROUNDLOCKTIMEOUT = 0x2000;
  const int SPI_SETFOREGROUNDLOCKTIMEOUT = 0x2001;
  const int SPIF_SENDCHANGE = 0x02;
  const byte VK_MENU = 0x12;
  const int KEYEVENTF_KEYUP = 0x02;

  public static List<string> List() {
    var rows = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      var title = sb.ToString().Trim();
      if (title.Length == 0) return true;
      int pid;
      GetWindowThreadProcessId(h, out pid);
      rows.Add(h.ToInt64() + "\t" + pid + "\t" + title);
      return true;
    }, IntPtr.Zero);
    return rows;
  }

  // 백그라운드 프로세스가 창을 앞으로 끌어오는 걸 윈도우가 기본적으로 막는다.
  // 그래서 (1) 포그라운드 잠금 시간을 잠시 0 으로 두고, (2) 현재 포그라운드 창의
  // 입력 큐에 붙고, (3) Alt 를 한 번 눌러 "사용자 입력이 있었다"고 알린 뒤에 올린다.
  // 셋 중 하나만 빠져도 SetForegroundWindow 가 조용히 무시된다.
  public static bool Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);

    int ignored;
    int target = GetWindowThreadProcessId(h, out ignored);
    int self = GetCurrentThreadId();
    IntPtr fg = GetForegroundWindow();
    int fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out ignored);

    int savedTimeout = 0;
    SystemParametersInfo(SPI_GETFOREGROUNDLOCKTIMEOUT, 0, ref savedTimeout, 0);
    int zero = 0;
    SystemParametersInfo(SPI_SETFOREGROUNDLOCKTIMEOUT, 0, ref zero, SPIF_SENDCHANGE);

    if (fgThread != 0 && fgThread != self) AttachThreadInput(self, fgThread, true);
    if (target != 0 && target != self) AttachThreadInput(self, target, true);

    keybd_event(VK_MENU, 0, 0, IntPtr.Zero);
    keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, IntPtr.Zero);

    bool ok = false;
    for (int i = 0; i < 5 && !ok; i++) {
      ShowWindow(h, 9);
      BringWindowToTop(h);
      SetForegroundWindow(h);
      SetActiveWindow(h);
      System.Threading.Thread.Sleep(120);
      ok = GetForegroundWindow() == h;
    }

    if (target != 0 && target != self) AttachThreadInput(self, target, false);
    if (fgThread != 0 && fgThread != self) AttachThreadInput(self, fgThread, false);
    SystemParametersInfo(SPI_SETFOREGROUNDLOCKTIMEOUT, 0, ref savedTimeout, SPIF_SENDCHANGE);

    return ok;
  }
}
"@

function Get-WindowRows {
  $names = @{}
  Get-Process | ForEach-Object { $names[$_.Id] = $_.ProcessName }
  foreach ($row in [VpnWin]::List()) {
    $p = $row -split "\`t", 3
    [PSCustomObject]@{
      Handle = [IntPtr][int64]$p[0]
      Name   = $(if ($names.ContainsKey([int]$p[1])) { $names[[int]$p[1]] } else { '' })
      Title  = $p[2]
    }
  }
}
`;

/** 창 목록에 늘 끼어드는 시스템 창. 진단 로그를 읽기 어렵게만 만든다. */
const NOISE_TITLES = ['program manager', 'default ime', 'msctfime ui', 'gdi+ window'];

/**
 * 명백히 VPN 이 아닌 것들. 프로세스 이름으로만 거른다.
 * 창 제목까지 같이 보면 "Chrome 으로 띄운 어떤 페이지" 같은 제목 때문에
 * 정작 VPN 창이 엉뚱하게 탈락한다.
 */
const EXCLUDED = [
  'chrome', 'msedge', 'firefox', 'electron', 'explorer', 'code',
  'powershell', 'cmd', 'windowsterminal', 'shs_traffic', 'knowledge-shopping-top',
];

/**
 * 프로그램 이름이 확실한 키워드. 'ip' 같은 조각보다 먼저 본다.
 * (느슨한 조각만 쓰면 엉뚱한 창이 먼저 걸리는 일이 생긴다)
 */
const STRONG_KEYWORDS = ['haiip', 'hai-ip', 'coolip', 'cool-ip', 'momoip', 'momo-ip', '아이피', 'vpn', 'proxy'];
const WEAK_KEYWORDS = ['hai', 'cool', 'momo', 'ip'];

function toPsArray(values: string[]): string {
  return `@(${values.map((v) => `'${v.replace(/'/g, "''")}'`).join(',')})`;
}

/** 현재 떠 있는 창들의 "프로세스명|창제목" 목록. 진단용. */
export async function listTopLevelWindows(): Promise<string[]> {
  if (!IS_WINDOWS) return [];
  const script = `${WIN32_HELPER}
$noise = ${toPsArray(NOISE_TITLES)}
Get-WindowRows | ForEach-Object {
  $t = $_.Title.ToLower()
  $skip = $false
  foreach ($n in $noise) { if ($t -eq $n) { $skip = $true; break } }
  if (-not $skip) { "$($_.Name)|$($_.Title)" }
}
`;
  try {
    const out = await runPowerShell(script);
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export interface VpnWindowFocusResult {
  /** 찾은 창의 "프로세스명|창제목" */
  label: string;
  /** 실제로 포그라운드로 올라왔는지. false 면 키 입력이 다른 창으로 샐 수 있다. */
  foreground: boolean;
}

/**
 * 크롤러가 띄운 브라우저/워커 자신을 제외한 창 중에서 VPN 프로그램으로 보이는 창을
 * 찾아 포그라운드로 올린다.
 *
 * @returns 찾은 창 정보, 못 찾으면 null
 */
export async function focusVpnWindow(extraKeywords: string[] = []): Promise<VpnWindowFocusResult | null> {
  if (!IS_WINDOWS) return null;

  const strong = [...extraKeywords.map((k) => k.toLowerCase()), ...STRONG_KEYWORDS];
  const script = `${WIN32_HELPER}
$strong = ${toPsArray(strong)}
$weak = ${toPsArray(WEAK_KEYWORDS)}
$excluded = ${toPsArray(EXCLUDED)}

$best = $null
$bestScore = 0
foreach ($w in Get-WindowRows) {
  $hay = ($w.Name + ' ' + $w.Title).ToLower()
  $proc = $w.Name.ToLower()

  $skip = $false
  foreach ($e in $excluded) { if ($proc.Contains($e)) { $skip = $true; break } }
  if ($skip) { continue }

  $score = 0
  foreach ($k in $strong) { if ($hay.Contains($k)) { $score = 2; break } }
  if ($score -eq 0) { foreach ($k in $weak) { if ($hay.Contains($k)) { $score = 1; break } } }

  if ($score -gt $bestScore) { $bestScore = $score; $best = $w }
}

if ($best) {
  $ok = [VpnWin]::Focus($best.Handle)
  "FOUND\`t$($best.Name)|$($best.Title)\`t$ok"
}
`;

  try {
    const out = await runPowerShell(script);
    const line = out.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('FOUND\t'));
    if (!line) return null;
    const [, label, ok] = line.split('\t');
    return { label, foreground: ok === 'True' };
  } catch {
    return null;
  }
}

/**
 * Windows 네이티브 SendKeys 로 Alt+P 를 보낸다.
 * nut-js(libnut) 가 보낸 입력이 먹히지 않을 때의 2차 경로.
 *
 * SendKeys 는 "지금 포커스를 가진 창"으로 간다. 그래서 반드시 focusVpnWindow 로
 * VPN 창을 올린 뒤에 불러야 한다.
 */
export async function sendHotkeyAltP(): Promise<boolean> {
  if (!IS_WINDOWS) return false;
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Start-Sleep -Milliseconds 150
[System.Windows.Forms.SendKeys]::SendWait('%p')
Start-Sleep -Milliseconds 150
'OK'
`;
  try {
    const out = await runPowerShell(script);
    return out.includes('OK');
  } catch {
    return false;
  }
}
