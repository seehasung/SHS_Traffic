import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  Alert,
  AlertIcon,
  Badge,
  Box,
  Button,
  Heading,
  HStack,
  Input,
  Link,
  OrderedList,
  ListItem,
  Stack,
  Switch,
  Table,
  Tbody,
  Td,
  Text,
  Th,
  Thead,
  Tr,
  useToast,
} from '@chakra-ui/react';
import type { ReportPreview } from '@shared/types';
import { api, type ReportState } from '@/api';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 한국 날짜 "YYYY-MM-DD". offsetDays 로 며칠 전/후를 구한다. */
function kstDateKey(offsetDays = 0): string {
  return new Date(Date.now() + KST_OFFSET_MS + offsetDays * 86400000).toISOString().slice(0, 10);
}

/** 한국 시간 "YYYY-MM-DD HH:mm". 보는 PC 의 시간대·언어 설정과 상관없이 같은 모양으로 적는다. */
function formatDateTime(ms: number): string {
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * 텔레그램으로 나갈 글을 화면에 그대로 보여 준다.
 * 서버가 쓰는 표시는 <b> 뿐이므로 그것만 굵게 바꾸고, 나머지는 글자 그대로 넣는다(HTML 로 해석하지 않는다).
 */
function renderMessage(html: string): ReactNode[] {
  const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const nodes: ReactNode[] = [];
  let bold = false;
  html.split(/(<b>|<\/b>)/).forEach((part, i) => {
    if (part === '<b>') { bold = true; return; }
    if (part === '</b>') { bold = false; return; }
    if (!part) return;
    nodes.push(bold ? <b key={i}>{unescape(part)}</b> : <span key={i}>{unescape(part)}</span>);
  });
  return nodes;
}

export default function ReportPage() {
  const toast = useToast();
  const [state, setState] = useState<ReportState | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [date, setDate] = useState(() => kstDateKey(-1));
  const [preview, setPreview] = useState<ReportPreview | null>(null);

  const refresh = useCallback(async () => {
    setState(await api.report.state());
  }, []);

  useEffect(() => {
    refresh().catch((e: any) => toast({ title: e?.message ?? '불러오기 실패', status: 'error', position: 'top' }));
  }, [refresh, toast]);

  /** 버튼 하나의 작업을 실행한다. 실패하면 서버가 준 안내 문구를 그대로 보여 준다. */
  const run = async (key: string, action: () => Promise<void>, done?: string) => {
    setBusy(key);
    try {
      await action();
      if (done) toast({ title: done, status: 'success', position: 'top' });
    } catch (e: any) {
      toast({ title: e?.message ?? '요청 실패', status: 'error', position: 'top', duration: 8000, isClosable: true });
      refresh().catch(() => undefined);
    } finally {
      setBusy(null);
    }
  };

  const config = state?.config;
  const connected = !!config?.hasToken && !!config?.chatId;

  const saveToken = () => run('token', async () => {
    setState(await api.report.saveToken(token.trim()));
    setToken('');
  }, '봇 토큰을 확인하고 저장했습니다');

  const detectChat = () => run('detect', async () => {
    setState(await api.report.detectChat());
  }, '수신 대화방을 연결했습니다. 텔레그램에서 확인 메시지를 봐 주세요');

  const disconnect = () => {
    if (!confirm('텔레그램 연결을 해제하시겠습니까? 저장된 봇 토큰이 지워지고 자동 발송이 꺼집니다.')) return;
    run('disconnect', async () => { setState(await api.report.disconnect()); }, '연결을 해제했습니다');
  };

  const sendTest = () => run('test', async () => { await api.report.test(); }, '테스트 메시지를 보냈습니다');

  const toggleEnabled = (enabled: boolean) => run('enabled', async () => {
    setState(await api.report.setEnabled(enabled));
  }, enabled ? '자동 발송을 켰습니다' : '자동 발송을 껐습니다');

  const toggleAlert = (alertEnabled: boolean) => run('alert', async () => {
    setState(await api.report.setAlertEnabled(alertEnabled));
  }, alertEnabled ? '중단 알림을 켰습니다' : '중단 알림을 껐습니다');

  const loadPreview = () => run('preview', async () => { setPreview(await api.report.preview(date)); });

  const sendNow = () => {
    if (!confirm(`${date} 일일 리포트를 지금 텔레그램으로 보내시겠습니까?`)) return;
    run('send', async () => {
      const result = await api.report.send(date);
      setState({ config: result.config, runs: result.runs });
    }, '리포트를 보냈습니다');
  };

  if (!state || !config) return <Text color="gray.500">불러오는 중…</Text>;

  return (
    <Stack spacing={6}>
      <HStack>
        <Heading size="md">순위 추적 리포트</Heading>
        <Badge colorScheme={config.enabled ? 'green' : 'gray'} fontSize="sm">
          {config.enabled ? '자동 발송 켜짐' : '자동 발송 꺼짐'}
        </Badge>
      </HStack>

      {/* ── 1. 텔레그램 연결 ── */}
      <Box borderWidth="1px" borderRadius="lg" p={5}>
        <Heading size="sm" mb={3}>1. 텔레그램 연결</Heading>
        {!config.hasToken && (
          <Stack spacing={3}>
            <OrderedList spacing={1} fontSize="sm" color="gray.700">
              <ListItem>텔레그램에서 <b>@BotFather</b> 를 찾아 <b>/newbot</b> 을 보내고 안내대로 봇을 만듭니다.</ListItem>
              <ListItem>BotFather 가 알려 주는 토큰(숫자:영문 형태)을 아래에 붙여 넣고 저장합니다.</ListItem>
            </OrderedList>
            <HStack>
              <Input
                type="password"
                autoComplete="off"
                placeholder="봇 토큰"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && token.trim() && saveToken()}
              />
              <Button colorScheme="blue" flexShrink={0} onClick={saveToken} isLoading={busy === 'token'} isDisabled={!token.trim()}>
                저장
              </Button>
            </HStack>
            <Text fontSize="xs" color="gray.500">토큰은 서버에만 저장되고, 저장한 뒤에는 화면에 다시 표시되지 않습니다.</Text>
          </Stack>
        )}

        {config.hasToken && !config.chatId && (
          <Stack spacing={3}>
            <Text fontSize="sm">
              봇 <b>@{config.botUsername}</b> 을 확인했습니다. 이제 리포트를 받을 대화방을 연결합니다.
            </Text>
            <OrderedList spacing={1} fontSize="sm" color="gray.700">
              <ListItem>
                텔레그램에서{' '}
                <Link href={`https://t.me/${config.botUsername}`} isExternal color="blue.600">@{config.botUsername}</Link>
                {' '}대화방을 열고 <b>시작</b>을 누르거나 아무 메시지나 보냅니다.
              </ListItem>
              <ListItem>아래 버튼을 누르면, 방금 메시지를 보낸 대화방이 수신처로 저장되고 확인 메시지가 도착합니다.</ListItem>
            </OrderedList>
            <HStack>
              <Button colorScheme="blue" onClick={detectChat} isLoading={busy === 'detect'}>수신 대화방 확인</Button>
              <Button variant="ghost" colorScheme="red" onClick={disconnect} isLoading={busy === 'disconnect'}>봇 토큰 지우기</Button>
            </HStack>
          </Stack>
        )}

        {connected && (
          <Stack spacing={3}>
            <Text fontSize="sm">
              봇 <b>@{config.botUsername}</b> → 수신 대화방 <b>{config.chatName || config.chatId}</b>
            </Text>
            <HStack flexWrap="wrap">
              <Button onClick={sendTest} isLoading={busy === 'test'}>테스트 메시지 보내기</Button>
              <Button variant="outline" onClick={detectChat} isLoading={busy === 'detect'}>수신 대화방 다시 확인</Button>
              <Button variant="ghost" colorScheme="red" onClick={disconnect} isLoading={busy === 'disconnect'}>연결 해제</Button>
            </HStack>
          </Stack>
        )}
      </Box>

      {/* ── 2. 자동 발송 ── */}
      <Box borderWidth="1px" borderRadius="lg" p={5}>
        <Heading size="sm" mb={3}>2. 자동 발송</Heading>
        <HStack spacing={4}>
          <Switch
            isChecked={config.enabled}
            isDisabled={!connected || busy === 'enabled'}
            onChange={(e) => toggleEnabled(e.target.checked)}
          />
          <Text fontSize="sm">
            매일 <b>{config.dailySendTime}</b>(한국 시간)에 전날 0시~24시 리포트를 쇼핑·블로그·C랭크 각각 보냅니다.
          </Text>
        </HStack>
        <Text fontSize="sm" color="gray.600" mt={2}>
          {config.nextAutoSend ? `다음 자동 발송: ${config.nextAutoSend}` : connected ? '지금은 꺼져 있습니다.' : '텔레그램 연결을 마치면 켤 수 있습니다.'}
        </Text>
      </Box>

      {/* ── 3. 워커 중단 알림 ── */}
      <Box borderWidth="1px" borderRadius="lg" p={5}>
        <Heading size="sm" mb={3}>3. 워커 중단 알림</Heading>
        <HStack spacing={4}>
          <Switch
            isChecked={config.alertEnabled}
            isDisabled={!connected || busy === 'alert'}
            onChange={(e) => toggleAlert(e.target.checked)}
          />
          <Text fontSize="sm">
            작업 중이던 워커가 멈추면 <b>어느 PC가 무슨 이유로</b> 멈췄는지 바로 보냅니다. 다시 작업을 시작하면 복구도 알립니다.
          </Text>
        </HStack>
        <Text fontSize="sm" color="gray.600" mt={2}>
          {connected
            ? '연결 끊김(PC 꺼짐·인터넷 끊김)은 1분 뒤에도 돌아오지 않을 때만 알립니다. 관리자가 직접 누른 정지는 알리지 않습니다.'
            : '텔레그램 연결을 마치면 켤 수 있습니다.'}
        </Text>
      </Box>

      {/* ── 4. 미리보기 · 지금 발송 ── */}
      <Box borderWidth="1px" borderRadius="lg" p={5}>
        <Heading size="sm" mb={3}>4. 미리보기 · 지금 발송</Heading>
        <HStack flexWrap="wrap" mb={3}>
          <Input
            type="date"
            value={date}
            max={kstDateKey(0)}
            onChange={(e) => { setDate(e.target.value); setPreview(null); }}
            maxW="190px"
          />
          <Button onClick={loadPreview} isLoading={busy === 'preview'} isDisabled={!date}>미리보기</Button>
          <Button colorScheme="blue" onClick={sendNow} isLoading={busy === 'send'} isDisabled={!connected || !date}>
            이 날짜 리포트 지금 발송
          </Button>
        </HStack>
        <Text fontSize="xs" color="gray.500" mb={3}>
          선택한 날짜 하루(한국 시간 0시~24시)의 기록으로 만듭니다. 오늘 날짜를 고르면 지금까지의 기록만 들어갑니다.
        </Text>
        {preview && (
          <Stack spacing={4}>
            {preview.sections.map((section) => (
              <Box key={section.mode}>
                <HStack mb={2}>
                  <Badge colorScheme={section.hasActivity ? 'blue' : 'gray'}>{section.label}</Badge>
                  <Text fontSize="xs" color="gray.500">메시지 {section.messages.length}통</Text>
                </HStack>
                <Stack spacing={2}>
                  {section.messages.map((message, i) => (
                    <Box
                      key={i}
                      bg="gray.50"
                      borderWidth="1px"
                      borderRadius="md"
                      p={3}
                      fontSize="sm"
                      whiteSpace="pre-wrap"
                      wordBreak="break-word"
                      maxW="640px"
                    >
                      {renderMessage(message)}
                    </Box>
                  ))}
                </Stack>
              </Box>
            ))}
          </Stack>
        )}
      </Box>

      {/* ── 4. 발송 기록 ── */}
      <Box borderWidth="1px" borderRadius="lg" p={5}>
        <Heading size="sm" mb={3}>5. 발송 기록</Heading>
        {state.runs.some((r) => r.status === 'failed') && (
          <Alert status="info" fontSize="sm" mb={3} borderRadius="md">
            <AlertIcon />
            자동 발송이 실패하면 10분 간격으로 최대 3번까지 다시 시도합니다.
          </Alert>
        )}
        <Table size="sm">
          <Thead bg="gray.50">
            <Tr>
              <Th>발송 시각</Th>
              <Th>대상 날짜</Th>
              <Th>구분</Th>
              <Th>결과</Th>
              <Th>내용</Th>
            </Tr>
          </Thead>
          <Tbody>
            {state.runs.map((r) => (
              <Tr key={r.id}>
                <Td whiteSpace="nowrap">{formatDateTime(r.createdAt)}</Td>
                <Td whiteSpace="nowrap">{r.periodKey}</Td>
                <Td whiteSpace="nowrap">{r.kind === 'weekly' ? '주간' : '일일'} · {r.trigger === 'auto' ? '자동' : '직접'}</Td>
                <Td>
                  <Badge colorScheme={r.status === 'sent' ? 'green' : 'red'}>{r.status === 'sent' ? '성공' : '실패'}</Badge>
                </Td>
                <Td>{r.detail}</Td>
              </Tr>
            ))}
            {state.runs.length === 0 && (
              <Tr>
                <Td colSpan={5} textAlign="center" color="gray.500" py={6}>아직 보낸 리포트가 없습니다.</Td>
              </Tr>
            )}
          </Tbody>
        </Table>
      </Box>
    </Stack>
  );
}
