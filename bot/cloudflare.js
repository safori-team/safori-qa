const slug = /(?:cloud\s*flare|클라우드\s*플레어|\bcf\b)/iu;
const lookup = /상태|확인|점검|조회|알려|잘\s*돼|정상|살아|어때|보여|status|check|health/iu;

export function isCloudflareCheck(text) {
  return (
    slug.test(text) &&
    lookup.test(text) &&
    !/변경|삭제|수정|추가|등록|생성|배포|재시작|설정해|\b(?:add|update|delete|create|remove)\b/iu.test(text)
  );
}

const validHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const tunnelLabels = new Map([
  ['healthy', '정상'],
  ['degraded', '일부 연결 장애'],
  ['down', '연결 끊김'],
  ['inactive', '비활성'],
]);

export function cloudflareReader(env) {
  const hosts = [
    ...new Set(
      (env.CLOUDFLARE_CHECK_HOSTS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (hosts.length > 5 || hosts.some((h) => h.length > 253 || !validHost.test(h)))
    throw new Error('CLOUDFLARE_CHECK_HOSTS');
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_TUNNEL_ID: tunnel,
    CLOUDFLARE_TUNNEL_READ_TOKEN: token,
  } = env;
  if (
    token &&
    (!/^[0-9a-f]{32}$/i.test(account) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(tunnel))
  )
    throw new Error('Cloudflare tunnel configuration');
  return async function read(signal) {
    if (!hosts.length && !token) return 'Cloudflare 조회 대상이 설정되지 않았습니다.';
    const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), redirect: 'manual' };
    async function dns(host) {
      const response = await fetch('https://cloudflare-dns.com/dns-query?type=A&name=' + host, {
        ...options,
        headers: { accept: 'application/dns-json' },
      });
      if (!response.ok) return '조회 실패';
      const data = await response.json();
      if (data.Status === 3) return '도메인 없음';
      if (data.Status !== 0) return '응답 오류';
      return data.Answer?.some((item) => item.type === 1) ? '확인' : 'A 레코드 없음';
    }
    async function edge(host) {
      const response = await fetch('https://' + host + '/', { ...options, method: 'HEAD' });
      return String(response.status) + (response.headers.has('cf-ray') ? ' · CF-Ray 확인' : ' · CF-Ray 없음');
    }
    async function tunnelStatus() {
      const response = await fetch(
        'https://api.cloudflare.com/client/v4/accounts/' + account + '/cfd_tunnel/' + tunnel,
        {
          ...options,
          headers: { authorization: 'Bearer ' + token },
        },
      );
      if (!response.ok) return '조회 실패 (HTTP ' + response.status + ')';
      const data = await response.json();
      return (data.success && tunnelLabels.get(data.result?.status)) || '상태 미확인';
    }
    const lines = await Promise.all([
      ...hosts.map(async (host) => {
        const [a, http] = await Promise.all([
          dns(host).catch(() => '조회 실패'),
          edge(host).catch(() => '연결 실패'),
        ]);
        return host + ' · DNS ' + a + ' · HTTPS / ' + http;
      }),
      token
        ? tunnelStatus()
            .then((s) => '터널 · ' + s)
            .catch(() => '터널 · 조회 실패')
        : '터널 내부 상태 · 읽기 전용 토큰 미설정',
    ]);
    return [
      'Cloudflare · 등록된 대상 조회',
      ...lines,
      '루트 경로의 HTTP 응답만으로 서비스 장애를 판단할 수 없습니다.',
    ].join('\n');
  };
}
