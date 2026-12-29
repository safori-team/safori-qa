const repoName = 'safori-team/SAFORI-Front';
const api = 'https://api.github.com/repos/' + repoName + '/actions/';
// Front 작업의 302 응답에서 확인한 저장소만 허용한다. Azure 전체에 대한 와일드카드는 쓰지 않는다.
const logOrigin = 'https://productionresultssa11.blob.core.windows.net';
const workflowPath = '.github/workflows/e2e.yml';
const states = new Set(['active', 'disabled_manually', 'disabled_inactivity', 'disabled_fork', 'deleted']);

async function readText(response, limit, signal) {
  if (
    response.status !== 200 ||
    response.redirected ||
    Number(response.headers.get('content-length')) > limit
  ) {
    await response.body?.cancel();
    throw new Error();
  }
  // 압축 또는 길이 헤더가 없는 응답에도 압축 해제 후 한도를 적용한다. 잘린 로그는 집계하지 않는다.
  const bytes = new Uint8Array(limit);
  let size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    if (size + chunk.byteLength > limit) throw new Error();
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
}

// 토큰 발급을 포함한 전체 조회에 기한을 적용한다. 서명 URL·응답·하위 오류는 호출자에게 전달하지 않는다.
async function bounded(signal, read) {
  const timeout = AbortSignal.timeout(5000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const stopped = Promise.withResolvers();
  const stop = () => stopped.reject();
  try {
    deadline.throwIfAborted();
    deadline.addEventListener('abort', stop, { once: true });
    return await Promise.race([read(deadline), stopped.promise]);
  } catch {
    if (signal?.aborted) throw new DOMException('actions cancelled', 'AbortError');
    if (timeout.aborted) throw new DOMException('actions timeout', 'TimeoutError');
    throw new Error('actions unavailable');
  } finally {
    deadline.removeEventListener('abort', stop);
  }
}

export function actionsReader({ repo, getToken }) {
  async function request(path, signal) {
    if (typeof repo !== 'string' || repo.toLowerCase() !== repoName.toLowerCase()) throw new Error();
    const token = await getToken(signal);
    signal.throwIfAborted();
    if (typeof token !== 'string' || !token || /\s/.test(token)) throw new Error();
    return fetch(api + path, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json' },
      redirect: 'manual',
      credentials: 'omit',
      signal,
    });
  }

  return {
    readJob(run, signal) {
      return bounded(signal, async (deadline) => {
        const id = run?.id;
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error();
        const response = await request('jobs/' + id + '/logs', deadline);
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (
          response.status !== 302 ||
          response.redirected ||
          !location?.startsWith(logOrigin + '/') ||
          /[\s\\#]/.test(location)
        )
          throw new Error();
        deadline.throwIfAborted();
        // GitHub 인증 헤더를 재사용하지 않는다. 서명된 주소에 대한 단 한 번의 GET만 허용한다.
        const log = await fetch(location, {
          method: 'GET',
          redirect: 'error',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-store',
          signal: deadline,
        });
        return readText(log, 2_000_000, deadline);
      });
    },
    readWorkflow(signal) {
      return bounded(signal, async (deadline) => {
        const response = await request('workflows/e2e.yml', deadline);
        const { state, path } = JSON.parse(await readText(response, 65536, deadline));
        if (path !== workflowPath || !states.has(state)) throw new Error();
        return { state, path };
      });
    },
  };
}
