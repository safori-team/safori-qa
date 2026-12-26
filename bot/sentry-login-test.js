import { signInRejection } from './sentry-query.js';

// 기존 401 본문은 수정하지 않는다. Sentry 이벤트의 메시지나 계정 정보는 삽입하지 않는다.
const before = '  it("400·401 ';
const after = `  it("400 응답(4052)에는 계정 존재 여부를 밝히지 않고 입력 확인을 안내한다", () => {
    const screen = render(<LoginScreen />);
    const error = axiosErrorWithStatus(400);
    error.config = {
      data: { username: "private-login-id" },
    } as NonNullable<AxiosError["config"]>;
    error.response!.data = {
      isSuccess: false,
      code: 4052,
      message: "존재하지 않는 유저입니다.",
      result: null,
    };
    failLogin(error);

    expect(screen.getByText(CREDENTIALS_MESSAGE)).toBeTruthy();
    expect(screen.queryByText(NETWORK_MESSAGE)).toBeNull();
    expect(screen.queryByText(UNAVAILABLE_MESSAGE)).toBeNull();
    expect(JSON.stringify(screen.toJSON())).not.toMatch(
      /존재하지 않는|미등록|4052|private-login-/,
    );
  });

  it("401 `;

// 검토한 단일 Jest 케이스만 지원한다. 발행 시에는 별도로 저장소와 원본 blob도 검증한다.
function isMissing400(source) {
  const title = /^  it\("400·401 [^"\\\n]{1,120}", \(\) => \{$/m.exec(source);
  if (!title || !source.endsWith('\n});\n')) return false;
  if (/400|4052/.test(source.replace(before, '')) || source.split('401').length !== 3) return false;
  if (/\/\*|`|\b(?:it|test|describe)\s*\.|\b[fx](?:it|test|describe)\(/.test(source)) return false;
  const setup = source.slice(0, title.index);
  if (
    !/^describe\("[^"\n]+", \(\) => \{$/m.test(setup) ||
    source.split('describe(').length !== 2 ||
    !/^function failLogin\(error: AxiosError\) \{/m.test(setup) ||
    !/^function axiosErrorWithStatus\(status: number\) \{/m.test(setup) ||
    !['CREDENTIALS_MESSAGE', 'NETWORK_MESSAGE', 'UNAVAILABLE_MESSAGE'].every((name) =>
      setup.includes('\nconst ' + name + ' = '),
    )
  )
    return false;
  const [render, reject, credentials, network, end] = source
    .slice(title.index + title[0].length)
    .split('\n')
    .filter(Boolean);
  const view = /^    const ([a-zA-Z_]\w*) = render\(<LoginScreen \/>\);$/.exec(render)?.[1];
  return (
    view &&
    reject === '    failLogin(axiosErrorWithStatus(401));' &&
    credentials === `    expect(${view}.getByText(CREDENTIALS_MESSAGE)).toBeTruthy();` &&
    network === `    expect(${view}.queryByText(NETWORK_MESSAGE)).toBeNull();` &&
    end === '  });'
  );
}

export function planLoginTest(path, source, details) {
  if (
    path !== 'apps/user/__tests__/login-fail-reason.test.tsx' ||
    details?.code !== '4052' ||
    !signInRejection(details) ||
    typeof source !== 'string' ||
    source.length > 48000
  )
    return;
  const normalized = source.replaceAll('\r\n', '\n');
  if (!isMissing400(normalized)) return;
  return { path, before, after: source === normalized ? after : after.replaceAll('\n', '\r\n') };
}
